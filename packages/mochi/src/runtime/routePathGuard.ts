import type { Server } from 'bun';
import type { BunRouteValue } from '../types';

type RouteHandler = (this: unknown, req: Request, server: Server<undefined>) => Response | Promise<Response>;

interface RouteNode {
  literals: Map<string, RouteNode>;
  param?: RouteNode;
  exact: BunRouteValue[];
  wildcard: BunRouteValue[];
}

export interface GuardedRouting {
  routes: Record<string, BunRouteValue>;
  fetch: RouteHandler;
}

const createNode = (): RouteNode => ({ literals: new Map(), exact: [], wildcard: [] });

const segmentsOf = (path: string): string[] => path.slice(1).split('/');

/** The values registered for a pattern's shape: Bun treats `/a/:x` and `/a/:y` as one route, so they share a list. */
function valuesFor(root: RouteNode, pattern: string): BunRouteValue[] {
  let node = root;
  const segments = segmentsOf(pattern);
  for (const [index, segment] of segments.entries()) {
    if (segment.startsWith('*')) {
      // Bun accepts a `*` before the last segment but never matches it.
      return index === segments.length - 1 ? node.wildcard : [];
    }
    if (segment.startsWith(':')) {
      node = node.param ??= createNode();
      continue;
    }
    let next = node.literals.get(segment);
    if (!next) {
      next = createNode();
      node.literals.set(segment, next);
    }
    node = next;
  }
  return node.exact;
}

const isMethodMap = (value: BunRouteValue): value is Record<string, RouteHandler> => typeof value === 'object' && Object.keys(value).some((key) => key === key.toUpperCase());

const answerFor = (value: BunRouteValue, method: string): unknown => (isMethodMap(value) ? value[method] || (method === 'HEAD' && value.GET) || undefined : value);

/** Mirrors Bun's router: per segment a literal beats a param beats a wildcard, and a dead end or a value that is not accepted backtracks. */
function findRoute(node: RouteNode, segments: string[], index: number, accepts: (value: BunRouteValue) => boolean): BunRouteValue[] | undefined {
  if (index === segments.length) {
    return node.exact.some(accepts) ? node.exact : undefined;
  }
  const segment = segments[index]!;
  const literal = node.literals.get(segment);
  return (
    (literal && findRoute(literal, segments, index + 1, accepts)) ??
    (node.param && segment !== '' ? findRoute(node.param, segments, index + 1, accepts) : undefined) ??
    (node.wildcard.some(accepts) ? node.wildcard : undefined)
  );
}

function paramSegments(pattern: string): { name: string; index: number }[] {
  return segmentsOf(pattern)
    .map((segment, index) => ({ name: segment.startsWith(':') ? segment.slice(segment.lastIndexOf(':') + 1) : '', index }))
    .filter(({ name }) => name !== '');
}

// `decodeURIComponent` throws on a malformed escape, which Bun 1.5 keeps verbatim and Bun 1.4 replaces with U+FFFD, up to three characters at a time.
const ESCAPES = [/%([0-9a-f]{2})/gi, /%(?:([0-9a-f]{2})|..|)/gi];

function decodesTo(segment: string, param: string | undefined): boolean {
  if (segment === param) {
    return true;
  }
  // Bun and `Buffer` emit a different number of U+FFFD for the same invalid bytes.
  const mergeInvalid = (text: string) => text.replace(/\uFFFD+/g, '\uFFFD');
  return ESCAPES.some((escape) => {
    const bytes = segment.replace(escape, (_, hex?: string) => String.fromCharCode(hex ? parseInt(hex, 16) : 0xff));
    return mergeInvalid(Buffer.from(bytes, 'latin1').toString()) === mergeInvalid(param ?? '');
  });
}

// Bun upgrades only when the first key header is 24 characters long, which two shorter ones joined by `headers.get()` can also be.
const WEBSOCKET_KEY = /^[A-Za-z0-9+/]{22}==$/;

// The URL parser escapes these and Bun's router does not, so a route key containing one matches only the unescaped spelling.
const ESCAPED_BY_PARSER = /["<>^`{}]/;
const unescapeLiteral = (segment: string): string => segment.replace(/%(?:22|3C|3E|5E|60|7B|7D)/g, decodeURIComponent);

async function isReadable(value: Response | Blob): Promise<boolean> {
  const blob = value instanceof Response ? await value.clone().blob() : value;
  try {
    await blob.slice(0, 1).arrayBuffer();
    return true;
  } catch {
    return false;
  }
}

/**
 * Bun routes on the raw request path, but `req.url` is already normalised (`\` becomes `/`, dot segments resolve), so a
 * handler can run under a pathname that belongs to another route and pass that route's access checks. Bun does not expose
 * the raw path, so each handler re-routes the normalised one and rejects the request unless it gets the same route and params.
 */
export function guardRoutePaths(
  routes: Record<string, BunRouteValue>,
  fetch: RouteHandler,
  { reject, websocket }: { reject: (req: Request) => Response; websocket: boolean },
): GuardedRouting {
  const root = createNode();
  for (const [pattern, value] of Object.entries(routes)) {
    valuesFor(root, pattern).push(value);
  }
  const rootWildcard = routes['/*'];

  const guard = (handler: RouteHandler, pattern?: string): RouteHandler => {
    const expected = pattern === undefined ? undefined : valuesFor(root, pattern);
    const params = pattern === undefined ? [] : paramSegments(pattern);
    const hasEscapedLiteral = pattern !== undefined && ESCAPED_BY_PARSER.test(pattern);

    const route = (segments: string[], accepts: (value: BunRouteValue) => boolean): BunRouteValue[] | undefined => {
      const found = findRoute(root, segments, 0, accepts);
      // A route set to `false` hands its requests to `fetch`.
      return found?.includes(false as unknown as BunRouteValue) ? undefined : found;
    };
    const agrees = (segments: string[], accepts: (value: BunRouteValue) => boolean): boolean =>
      route(segments, accepts) === expected || (hasEscapedLiteral && route(segments.map(unescapeLiteral), accepts) === expected);

    // Bun passes a request over a file route whose file it cannot open, on to the next match.
    const agreesPastMissingFiles = async (segments: string[], method: string): Promise<boolean> => {
      const missing = new Set<unknown>();
      const accepts = (value: BunRouteValue): boolean => {
        const answer = answerFor(value, method);
        return answer !== undefined && !missing.has(answer);
      };
      while (!agrees(segments, accepts)) {
        const found = route(segments, accepts);
        const file = found?.map((value) => answerFor(value, method)).find((answer) => (answer instanceof Response || answer instanceof Blob) && !missing.has(answer));
        // Nothing comes after `/*`, where Bun answers a missing file with its own 404.
        if (!file || found === root.wildcard || (await isReadable(file as Response | Blob))) {
          return false;
        }
        missing.add(file);
      }
      return true;
    };

    return function (req, server) {
      // Without a usable Host header `req.url` is only the raw request target.
      const url = URL.parse(req.url) ?? URL.parse(`http://localhost${req.url}`);
      // A `CONNECT` target can parse to a pathname without the leading slash, which is no path at all.
      if (!url?.pathname.startsWith('/')) {
        return reject(req);
      }
      const segments = segmentsOf(url.pathname);
      const values = (req as Request & { params?: Record<string, string> }).params;
      if (!params.every(({ name, index }) => decodesTo(segments[index] ?? '', values?.[name]))) {
        return reject(req);
      }
      const { method } = req;
      if (websocket && method === 'GET' && WEBSOCKET_KEY.test(req.headers.get('sec-websocket-key') ?? '')) {
        // Bun offers an upgrade only to handlers, and to `fetch` before a method map on `/*`.
        const upgrades = (value: BunRouteValue): boolean => typeof answerFor(value, method) === 'function' && !(value === rootWildcard && isMethodMap(value));
        return agrees(segments, upgrades) ? handler.call(this, req, server) : reject(req);
      }
      if (route(segments, (value) => answerFor(value, method) !== undefined) === expected) {
        return handler.call(this, req, server);
      }
      return agreesPastMissingFiles(segments, method).then((agreed) => (agreed ? handler.call(this, req, server) : reject(req)));
    };
  };

  const guardValue = (value: BunRouteValue, pattern: string): BunRouteValue => {
    if (typeof value === 'function') {
      return guard(value, pattern);
    }
    if (isMethodMap(value)) {
      return Object.fromEntries(Object.entries(value).map(([method, handler]) => [method, typeof handler === 'function' ? guard(handler, pattern) : handler]));
    }
    return value;
  };

  return {
    routes: Object.fromEntries(Object.entries(routes).map(([pattern, value]) => [pattern, guardValue(value, pattern)])),
    fetch: guard(fetch),
  };
}
