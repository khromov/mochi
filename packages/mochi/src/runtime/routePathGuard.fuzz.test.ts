import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import fc from 'fast-check';
import type { BunRouteValue } from '../types';
import { rawRequest, WS_UPGRADE_HEADERS } from '../__fixtures__/rawRequest';
import { guardRoutePaths } from './routePathGuard';

const RUNS = { numRuns: 400 };
const REJECTED = 'rejected';
const BUN_1_4 = Bun.semver.order(Bun.version, '1.5.0') < 0;

// Echoes which route Bun picked and the params it decoded; runs of U+FFFD merge because Bun counts them differently.
const echo = (route: string) => (req: Request) =>
  new Response(JSON.stringify({ route, params: (req as Request & { params?: unknown }).params ?? {} }).replace(/\uFFFD+/g, '\uFFFD'));

const routes = {
  '/': echo('/'),
  '/a': echo('/a'),
  '/a/': echo('/a/'),
  '/a/:x': echo('/a/:x'),
  '/a/b': echo('/a/b'),
  '/a/:x/': echo('/a/:x/'),
  '/a/:x/b': echo('/a/:x/b'),
  '/a/:x/:y': { GET: echo('GET /a/:x/:y') },
  '/a/:p/:q': { POST: echo('POST /a/:p/:q') },
  '/a/b/*': echo('/a/b/*'),
  '/b/*': echo('/b/*'),
  '/b/a': { POST: echo('POST /b/a') },
  '/b/:x/a': { GET: echo('GET /b/:x/a') },
  '/b/b/a/b': echo('/b/b/a/b'),
  '/b/off': false as unknown as BunRouteValue,
  '/b/off/*': false as unknown as BunRouteValue,
  '/c/*/a': echo('/c/*/a'),
  '/c/:x:y': echo('/c/:x:y'),
  '/c/:x.json/a': echo('/c/:x.json/a'),
  '/c/:': echo('/c/:'),
  '/%C3%A9/:x': echo('/%C3%A9/:x'),
  '/static': new Response('static'),
} as Record<string, BunRouteValue>;

describe('guardRoutePaths against the real Bun router', () => {
  let plain: Server<undefined>;
  let guarded: Server<undefined>;

  beforeAll(() => {
    const serve = (options: object) => Bun.serve({ port: 0, development: false, ...options } as unknown as Parameters<typeof Bun.serve>[0]) as Server<undefined>;
    plain = serve({ routes, fetch: echo('fetch') });
    guarded = serve(guardRoutePaths(routes, echo('fetch'), { reject: () => new Response(REJECTED, { status: 400 }), websocket: false }));
  });

  afterAll(() => {
    plain.stop(true);
    guarded.stop(true);
  });

  const word = fc.constantFrom('a', 'b', 'c', 'off', 'static', '%C3%A9', 'x');
  const legitPiece = fc.constantFrom(
    '%5C',
    '%5c..',
    '%2F',
    '%2f..%2f',
    '%FF',
    '%F0%80',
    '%ED%A0',
    '%zz',
    '%',
    '%25',
    '%2541',
    '\xc3\xa9',
    '\xff',
    '"',
    '<',
    '{',
    '|',
    '^',
    "'",
    '+',
    ':',
    '*',
    ';',
    '...',
    '~',
  );
  const oddPiece = fc.constantFrom('.', '..', '%2e', '%2E%2e', '.%2e', '\\', '\\..\\', '#', '/', '/../', '/./');
  const join = (pieces: fc.Arbitrary<string>, separator: string, maxLength: number) => fc.array(pieces, { minLength: 1, maxLength }).map((parts) => parts.join(separator));
  const legitSegment = fc.oneof({ weight: 3, arbitrary: word }, { weight: 1, arbitrary: join(fc.oneof(word, legitPiece), '', 4) });
  const anySegment = fc.oneof({ weight: 3, arbitrary: word }, { weight: 2, arbitrary: join(fc.oneof(word, legitPiece, oddPiece), '', 5) });
  const query = fc.constantFrom('', '?', '?q=\\..\\..', '?a=/../b#/..');
  const method = fc.constantFrom('GET', 'POST');
  const target = (segment: fc.Arbitrary<string>) =>
    fc
      .tuple(join(segment, '/', 5), fc.constantFrom('', '/'), query)
      .map(([path, slash, search]) => `/${path}${slash}${search}`)
      // Bun 1.4 swallows up to two characters after a malformed escape, and the URL parser has already escaped some of them.
      .filter((raw) => !(BUN_1_4 && /%.?[\x80-\xff"<>^`{}]/.test(raw)));

  test('a request is rejected exactly when Bun routes the parsed path differently', async () => {
    await fc.assert(
      fc.asyncProperty(target(anySegment), method, async (raw, verb) => {
        const parsed = new URL(`http://localhost${raw}`.replace(/[\x80-\xff]+/g, (bytes) => encodeURIComponent(Buffer.from(bytes, 'latin1').toString()))).pathname;
        const [asSent, asParsed, actual] = await Promise.all([
          rawRequest(plain.port!, raw, { method: verb }),
          rawRequest(plain.port!, parsed, { method: verb }),
          rawRequest(guarded.port!, raw, { method: verb }),
        ]);
        expect(actual.body).toBe(asSent.body === asParsed.body ? asSent.body : REJECTED);
      }),
      RUNS,
    );
  }, 60_000);

  test('a path the URL parser only re-encodes is never rejected', async () => {
    await fc.assert(
      fc.asyncProperty(target(legitSegment), method, async (raw, verb) => {
        // Raw UTF-8 never matches a route's encoded literal in Bun, so this one is a mismatch rather than a legitimate request.
        fc.pre(!raw.startsWith('/\xc3\xa9/'));
        const [asSent, actual] = await Promise.all([rawRequest(plain.port!, raw, { method: verb }), rawRequest(guarded.port!, raw, { method: verb })]);
        expect(actual.body).toBe(asSent.body);
      }),
      RUNS,
    );
  }, 60_000);

  test('HEAD on a GET-only route and a request without a Host header pass', async () => {
    expect((await rawRequest(guarded.port!, '/a/x/y', { method: 'HEAD' })).status).toBe(200);
    expect((await rawRequest(guarded.port!, '/a/x', { httpVersion: '1.0' })).body).toContain('/a/:x');
    expect((await rawRequest(guarded.port!, '/a/x\\..\\b', { httpVersion: '1.0' })).status).toBe(400);
  });
});

describe('guardRoutePaths against the real Bun router, with random route tables', () => {
  const HANDLER = 'handler ';
  const label = (route: string) => ({ headers: { 'X-Route': encodeURIComponent(route) } });
  const answer = (route: string) => (req: Request) =>
    new Response('', label(HANDLER + route + JSON.stringify((req as Request & { params?: unknown }).params ?? {}).replace(/\uFFFD+/g, '\uFFFD')));
  const valueKinds: Record<string, (route: string) => unknown> = {
    any: answer,
    get: (route) => ({ GET: answer(route) }),
    post: (route) => ({ POST: answer(route) }),
    getPost: (route) => ({ GET: answer(route), POST: answer(route) }),
    static: (route) => new Response('static', label(route)),
    getStatic: (route) => ({ GET: new Response('static', label(route)) }),
    file: (route) => new Response(Bun.file(import.meta.path), label(route)),
    missingFile: (route) => new Response(Bun.file(import.meta.path + '.missing'), label(route)),
    head: (route) => ({ HEAD: answer(route) }),
    getHead: (route) => ({ GET: answer(route), HEAD: answer(route) }),
    getMissingFile: (route) => ({ GET: new Response(Bun.file(import.meta.path + '.missing'), label(route)) }),
    off: () => false,
  };

  const patternSegment = fc.constantFrom('a', 'b', 'c', ':p');
  const pattern = fc
    .tuple(fc.array(patternSegment, { maxLength: 3 }), fc.constantFrom('', '/', '/*'))
    .map(([segments, end]) => segments.map((segment, index) => `/${segment.startsWith(':') ? segment + index : segment}`).join('') + end || '/');
  const kind = fc.constantFrom(...Object.keys(valueKinds));
  const table = fc
    .uniqueArray(fc.tuple(pattern, kind, kind), { selector: ([route]) => route, minLength: 2, maxLength: 10 })
    // Every pattern with a param gets a twin of the same shape, because Bun resolves the two per method.
    .map((entries) =>
      entries.flatMap(
        ([route, first, second]) =>
          (route.includes(':p')
            ? [
                [route, first],
                [route.replaceAll(':p', ':q'), second],
              ]
            : [[route, first]]) as [string, string][],
      ),
    )
    // Under a static `GET` on `/*`, Bun 1.4 hands `HEAD` to `fetch` and drops the connection when the file is missing.
    .filter((entries) => !(BUN_1_4 && entries.some(([route, kind]) => route === '/*' && (kind === 'getStatic' || kind === 'getMissingFile'))));
  const piece = fc.constantFrom('a', 'b', 'c', 'x', '%5C', '100%');
  const odd = fc.constantFrom('..', '.', '%2e%2e', 'a\\b', 'x\\..\\b', '', 'c#');
  const target = fc
    .tuple(fc.array(fc.oneof({ weight: 5, arbitrary: piece }, { weight: 2, arbitrary: odd }), { minLength: 1, maxLength: 5 }), fc.constantFrom('', '/'))
    .map(([segments, end]) => `/${segments.join('/')}${end}`);
  const request = fc.record({ raw: target, verb: fc.constantFrom('GET', 'GET', 'POST', 'HEAD', 'upgrade') });

  test('a request is rejected exactly when Bun routes the parsed path differently', async () => {
    await fc.assert(
      fc.asyncProperty(table, fc.boolean(), fc.array(request, { minLength: 12, maxLength: 16 }), async (entries, websocket, requests) => {
        const routes = Object.fromEntries(entries.map(([route, kind]) => [route, valuesOf(kind, route)])) as Record<string, BunRouteValue>;
        const serve = (options: object) =>
          Bun.serve({ port: 0, development: false, ...options, ...(websocket ? { websocket: { message() {} } } : {}) } as unknown as Parameters<typeof Bun.serve>[0]);
        const plain = serve({ routes, fetch: answer('fetch') });
        const guarded = serve(guardRoutePaths(routes, answer('fetch'), { reject: () => new Response('', label(REJECTED)), websocket }));
        try {
          await Promise.all(
            requests.map(async ({ raw, verb }) => {
              const init = verb === 'upgrade' ? { headers: WS_UPGRADE_HEADERS } : { method: verb };
              const routed = async (server: { port?: number }, path: string) => /x-route: (.*)/i.exec((await rawRequest(server.port!, path, init)).head)?.[1] ?? 'none';
              const parsed = new URL(`http://localhost${raw}`).pathname;
              const [asSent, asParsed, actual] = await Promise.all([routed(plain, raw), routed(plain, parsed), routed(guarded, raw)]);
              // Bun answers static values, and a missing file on `/*` with its own 404, without running the guard.
              const runsHandler = asSent.startsWith(encodeURIComponent(HANDLER));
              expect({ raw, verb, route: actual }).toEqual({ raw, verb, route: asSent === asParsed || !runsHandler ? asSent : REJECTED });
            }),
          );
        } finally {
          await Promise.all([plain.stop(true), guarded.stop(true)]);
        }
      }),
      { numRuns: 100 },
    );
  }, 60_000);

  const valuesOf = (kind: string, route: string) => valueKinds[kind]!(route);
});
