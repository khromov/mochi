import type { Server } from 'bun';
import type { BunRouteValue } from '../types';

type RouteHandler = (req: Request, server: Server<undefined>) => Response | Promise<Response>;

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

const answers = (value: BunRouteValue, method: string): boolean => !isMethodMap(value) || Boolean(value[method] ?? (method === 'HEAD' && value.GET));

/** Mirrors Bun's router: per segment a literal beats a param beats a wildcard, and a dead end or an unlisted method backtracks. */
function findRoute(node: RouteNode, segments: string[], index: number, method: string): BunRouteValue[] | undefined {
  const answered = (values: BunRouteValue[]) => (values.some((value) => answers(value, method)) ? values : undefined);
  if (index === segments.length) {
    return answered(node.exact);
  }
  const segment = segments[index]!;
  const literal = node.literals.get(segment);
  return (
    (literal && findRoute(literal, segments, index + 1, method)) ??
    (node.param && segment !== '' ? findRoute(node.param, segments, index + 1, method) : undefined) ??
    answered(node.wildcard)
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

/**
 * Bun routes on the raw request path, but `req.url` is already normalised (`\` becomes `/`, dot segments resolve), so a
 * handler can run under a pathname that belongs to another route and pass that route's access checks. Bun does not expose
 * the raw path, so each handler re-routes the normalised one and rejects the request unless it gets the same route and params.
 */
export function guardRoutePaths(routes: Record<string, BunRouteValue>, fetch: RouteHandler, reject: (req: Request) => Response): GuardedRouting {
  const root = createNode();
  for (const [pattern, value] of Object.entries(routes)) {
    valuesFor(root, pattern).push(value);
  }

  const guard = (handler: RouteHandler, pattern?: string): RouteHandler => {
    const expected = pattern === undefined ? undefined : valuesFor(root, pattern);
    const params = pattern === undefined ? [] : paramSegments(pattern);
    return (req, server) => {
      // Without a usable Host header `req.url` is only the raw request target.
      const url = URL.parse(req.url) ?? URL.parse(`http://localhost${req.url}`);
      if (!url) {
        return reject(req);
      }
      const segments = segmentsOf(url.pathname);
      const found = findRoute(root, segments, 0, req.method);
      // A route set to `false` hands its requests to `fetch`.
      const routed = found?.includes(false as unknown as BunRouteValue) ? undefined : found;
      const values = (req as Request & { params?: Record<string, string> }).params;
      const agrees = routed === expected && params.every(({ name, index }) => decodesTo(segments[index]!, values?.[name]));
      return agrees ? handler(req, server) : reject(req);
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
