import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import fc from 'fast-check';
import type { BunRouteValue } from '../types';
import { rawRequest } from '../__fixtures__/rawRequest';
import { guardRoutePaths } from './routePathGuard';

const RUNS = { numRuns: 400 };
const REJECTED = 'rejected';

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
    guarded = serve(guardRoutePaths(routes, echo('fetch'), () => new Response(REJECTED, { status: 400 })));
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
  const target = (segment: fc.Arbitrary<string>) => fc.tuple(join(segment, '/', 5), fc.constantFrom('', '/'), query).map(([path, slash, search]) => `/${path}${slash}${search}`);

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
