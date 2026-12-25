import type { Server } from 'bun';
import type { BunRouteValue } from '../types';

type RouteHandler = (this: unknown, req: Request, server: Server<undefined>) => Response | Promise<Response>;

/** The answer a shape gives to a request, or `undefined` when the search goes on. */
type PickAnswer = (values: BunRouteValue[]) => unknown;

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

// Bun registers handlers first, then `false`, then static values, and a later registration replaces an earlier one.
const registrationRank = (answer: unknown): number => (typeof answer === 'function' ? 0 : answer === false ? 1 : 2);
const lastRegistered = (answers: unknown[]): unknown =>
  answers.reduce((last, answer) => (last !== undefined && registrationRank(last) > registrationRank(answer) ? last : answer), undefined);

/** What Bun tries for a method among the values of one shape: the answer for that method, then the one for any method. */
function answersFor(values: BunRouteValue[], method: string): unknown[] {
  const forMethod: unknown[] = [];
  const forAny: unknown[] = [];
  for (const value of values) {
    if (isMethodMap(value)) {
      const answer = value[method] || (method === 'HEAD' && value.GET);
      if (answer) {
        forMethod.push(answer);
      }
      continue;
    }
    forAny.push(value);
    if (method === 'HEAD' && typeof value !== 'function') {
      forMethod.push(value);
    }
  }
  return [lastRegistered(forMethod), lastRegistered(forAny)].filter((answer) => answer !== undefined);
}

/** Mirrors Bun's router: per segment a literal beats a param beats a wildcard, and a dead end or a shape that is not accepted backtracks. */
function findRoute(node: RouteNode, segments: string[], index: number, accepts: (values: BunRouteValue[]) => boolean): BunRouteValue[] | undefined {
  if (index === segments.length) {
    return accepts(node.exact) ? node.exact : undefined;
  }
  const segment = segments[index]!;
  const literal = node.literals.get(segment);
  return (
    (literal && findRoute(literal, segments, index + 1, accepts)) ??
    (node.param && segment !== '' ? findRoute(node.param, segments, index + 1, accepts) : undefined) ??
    (accepts(node.wildcard) ? node.wildcard : undefined)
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

// Bun upgrades only when the first key header is 24 characters long; a comma means `headers.get()` joined several.
const WEBSOCKET_KEY = /^[\x21-\x2B\x2D-\x7E]{24}$/;

// The URL parser escapes these and Bun's router does not, so a route key containing one matches only the unescaped spelling.
const ESCAPED_BY_PARSER = /["<>^`{}]/;
const unescapeLiteral = (segment: string): string => segment.replace(/%(?:22|3C|3E|5E|60|7B|7D)/g, decodeURIComponent);

/** Without a usable Host header `req.url` is only the raw request target, which must not be read as relative: `//a/b` would lose `a` to the host. */
export const parseRequestUrl = (req: Request): URL | null => URL.parse(req.url) ?? URL.parse(`http://localhost${req.url}`);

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

    const route = (segments: string[], pick: PickAnswer): BunRouteValue[] | undefined => {
      const found = findRoute(root, segments, 0, (values) => values.length > 0 && pick(values) !== undefined);
      // A route set to `false` hands its requests to `fetch`.
      return found && pick(found) === false ? undefined : found;
    };
    const agrees = (segments: string[], pick: PickAnswer): boolean =>
      route(segments, pick) === expected || (hasEscapedLiteral && route(segments.map(unescapeLiteral), pick) === expected);

    // Bun passes a request over a file route whose file it cannot open, on to the next match.
    const agreesPastMissingFiles = async (segments: string[], method: string): Promise<boolean> => {
      const missing = new Set<unknown>();
      const pick: PickAnswer = (values) => answersFor(values, method).find((answer) => !missing.has(answer));
      while (!agrees(segments, pick)) {
        const found = route(segments, pick);
        const file = found && pick(found);
        // A file set directly on `/*` takes the place of `fetch`, so Bun answers a missing one with its own 404.
        if (!(file instanceof Response || file instanceof Blob) || file === rootWildcard || (await isReadable(file))) {
          return false;
        }
        missing.add(file);
      }
      return true;
    };

    return function (req, server) {
      const url = parseRequestUrl(req);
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
      // Bun looks only at the key, but not over HTTP/2 or HTTP/3, where `Upgrade` is forbidden and so tells them apart.
      if (websocket && method === 'GET' && req.headers.has('upgrade') && WEBSOCKET_KEY.test(req.headers.get('sec-websocket-key') ?? '')) {
        // Bun offers an upgrade only to handlers, and to `fetch` before a method map on `/*`.
        const pickHandler: PickAnswer = (values) =>
          values.find((value) => typeof value === 'function' || (isMethodMap(value) && typeof value.GET === 'function' && value !== rootWildcard));
        return agrees(segments, pickHandler) ? handler.call(this, req, server) : reject(req);
      }
      if (route(segments, (values) => answersFor(values, method)[0]) === expected) {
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
