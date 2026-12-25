import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { mochiEvents, type MochiRequestEvent } from './events';
import { getRequestContext } from './runtime/requestContext';
import { rawRequest, WS_UPGRADE_HEADERS } from './__fixtures__/rawRequest';

const FIXTURE_PAGE = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
const VERIFY = '_mochi/protection/verify';

describe('a request whose routed path differs from its parsed path', () => {
  let server: Server<undefined>;
  let dir: string;
  const get = (target: string, init?: Parameters<typeof rawRequest>[2]) => rawRequest(server.port!, target, init);

  beforeAll(async () => {
    dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-route-path-'));
    const publicDir = path.join(dir, 'public');
    mkdirSync(path.join(publicDir, 'open'), { recursive: true });
    writeFileSync(path.join(publicDir, 'secret.txt'), 'SECRET file');
    writeFileSync(path.join(publicDir, 'open', 'a b.txt'), 'spaced file');
    const secret = Mochi.api(() => Response.json({ secret: 'SECRET', params: getRequestContext().params }));
    const secretSse = Mochi.sse((stream) => {
      stream.send('SECRET');
      stream.close();
    });
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir: path.join(dir, 'out'),
      publicDir,
      proxy: { hostHeader: 'host' },
      captcha: { bits: 8 },
      protection: { enabled: true, protect: ({ path: p }) => !/^\/(open|mw)(\/|$)/.test(p) },
      handle: ({ event, resolve }) => (event.url.pathname.startsWith('/mw/') ? new Response('denied by middleware', { status: 401 }) : resolve(event)),
      fetch: (req) => new Response(`user fetch SECRET ${new URL(req.url).pathname}`),
      routes: {
        '/page/:id': Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'SECRET' } }),
        '/pages/*': Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'SECRET' } }),
        '/api/:id': secret,
        '/apis/*': secret,
        '/sse/:id': secretSse,
        '/sses/*': secretSse,
        '/ws/:id': Mochi.ws({ message() {} }),
        '/wss/*': Mochi.ws({ message() {} }),
        '/file/:id': Mochi.file(path.join(publicDir, 'secret.txt')),
        '/files/*': Mochi.file(path.join(publicDir, 'secret.txt')),
        '/mw/:id': secret,
        '/mws/*': secret,
        '/open': Mochi.api(() => Response.json({ open: true })),
        '/open/param/:id': Mochi.api(() => Response.json({ params: getRequestContext().params, path: getRequestContext().url.pathname })),
        '/open/param/:id/tail': Mochi.api(() => Response.json({ params: getRequestContext().params })),
        '/open/any/*': Mochi.api(() => Response.json({ path: getRequestContext().url.pathname, search: getRequestContext().url.search })),
        '/open/any/special': Mochi.api(() => Response.json({ special: true })),
        '/open/page/:id': Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'open page' } }),
        '/open/ws/:id': Mochi.ws({ message() {} }),
        '//open/slashes': (req: Request) => new Response(req.url),
        '/open/raw': (req: Request) => new Response(`raw ${req.url}`),
      },
    });
  }, 30_000);

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const paramRoutes = ['/page', '/api', '/sse', '/ws', '/file', '/_mochi/island'];
  const wildcardRoutes = ['/pages', '/apis', '/sses', '/wss', '/files'];
  const headersFor = (route: string) => (route.startsWith('/ws') ? WS_UPGRADE_HEADERS : undefined);

  test.each([...paramRoutes, ...wildcardRoutes])('%s is blocked by protection when requested directly', async (route) => {
    expect((await get(`${route}/x`, { headers: headersFor(route) })).status).toBe(403);
  });

  test.each(paramRoutes)('%s/:param is rejected when its parsed path is an open or exempt one', async (route) => {
    const up = '\\..'.repeat(route.split('/').length);
    for (const target of [`${route}/x${up}\\open`, `${route}/x${up}\\${VERIFY.replaceAll('/', '\\')}`]) {
      const res = await get(target, { headers: headersFor(route) });
      expect({ target, status: res.status }).toEqual({ target, status: 400 });
      expect(res.body).not.toContain('SECRET');
    }
  });

  test.each(wildcardRoutes)('%s/* is rejected when its parsed path is an open or exempt one', async (route) => {
    for (const up of ['/..', '/%2e%2e', '/.%2E', '/x/../..', '/x\\..\\..', '/./..', '/x/%2e%2e\\..']) {
      for (const to of ['open', VERIFY]) {
        const target = `${route}${up}/${to}`;
        const res = await get(target, { headers: headersFor(route) });
        expect({ target, status: res.status }).toEqual({ target, status: 400 });
        expect(res.body).not.toContain('SECRET');
      }
    }
  });

  test('the fetch fallback is rejected when the parsed path belongs to a route', async () => {
    for (const target of ['/./open', '/nope/../open', '/nope\\..\\open', '/open#x', `/nope/%2e%2e/${VERIFY}`]) {
      const res = await get(target);
      expect({ target, status: res.status }).toEqual({ target, status: 400 });
    }
  });

  test('a CONNECT target without a path is rejected instead of being resolved to an open one', async () => {
    for (const target of ['x:./open', 'x:open', 'x:/open', 'localhost:80']) {
      const res = await get(target, { method: 'CONNECT' });
      expect({ target, status: res.status }).toEqual({ target, status: 400 });
    }
  });

  test('handle middleware never sees a different path than the one routed', async () => {
    expect((await get('/mw/x')).status).toBe(401);
    expect((await get('/mw/x\\..\\..\\open')).status).toBe(400);
    expect((await get('/mws/../mw/x')).status).toBe(400);
    expect((await get('/mws/../open')).status).toBe(400);
  });

  test('a wildcard route is rejected when the parsed path has a more specific route', async () => {
    expect((await get('/open/any/special')).body).toContain('"special":true');
    expect((await get('/open/any/./special')).status).toBe(400);
    expect((await get('/open/any/x\\..\\special')).status).toBe(400);
  });

  test('a param is rejected when the parsed path carries another value for it', async () => {
    expect((await get('/open/param/a\\..\\b/tail')).status).toBe(400);
    expect((await get('/open/param/%2e%2e')).status).toBe(400);
    expect((await get('/open/param/a#b')).status).toBe(400);
  });

  test('a rejection is plain text, carries the security headers and emits a request event', async () => {
    const events: MochiRequestEvent[] = [];
    const onRequest = (event: MochiRequestEvent) => events.push(event);
    mochiEvents.on('request', onRequest);
    const res = await get('/open/param/a\\b');
    await get('//open/x\\..\\slashes', { httpVersion: '1.0' });
    mochiEvents.off('request', onRequest);
    expect(res.status).toBe(400);
    expect(res.head).toMatch(/content-type: text\/plain/i);
    expect(res.head).toMatch(/x-content-type-options: nosniff/i);
    expect(events.map(({ kind, method, status, path: p }) => ({ kind, method, status, path: p }))).toEqual([
      { kind: 'error', method: 'GET', status: 400, path: '/open/param/a/b' },
      { kind: 'error', method: 'GET', status: 400, path: '//open/slashes' },
    ]);
  });

  test('encoded, non-ASCII and malformed characters in a param keep working', async () => {
    // Bun 1.4 replaces a malformed escape with U+FFFD, which 1.5 keeps verbatim.
    const cases: [target: string, id: string, onBun14?: string][] = [
      ['%5C', '\\'],
      ['a%5c..%5c..%5cb', 'a\\..\\..\\b'],
      ['a%2Fb', 'a/b'],
      ['..%2F..%2Fopen', '../../open'],
      ['caf%C3%A9', 'café'],
      ['caf\xc3\xa9', 'café'],
      ['a%20b', 'a b'],
      ['a"b<c>{d}`^|', 'a"b<c>{d}`^|'],
      ['100%', '100%', '100\uFFFD'],
      ['%zz', '%zz', '\uFFFD'],
      ['%FF', '\uFFFD'],
      ['%255C', '%5C'],
      ['...', '...'],
      ['.a', '.a'],
      ['a%23b%3Fc', 'a#b?c'],
    ];
    for (const [target, id, onBun14 = id] of cases) {
      const res = await get(`/open/param/${target}`);
      expect({ target, status: res.status }).toEqual({ target, status: 200 });
      expect([id, onBun14]).toContain(JSON.parse(Buffer.from(res.body, 'latin1').toString()).params.id);
    }
  });

  test('queries, wildcards, files, pages, upgrades and unmatched paths keep working', async () => {
    expect(JSON.parse((await get('/open/any/a//b/%5C/c%2F..?q=\\..\\..\\x&r=/../..#/..')).body)).toEqual({ path: '/open/any/a//b/%5C/c%2F..', search: '?q=\\..\\..\\x&r=/../..' });
    expect((await get('/open/any/')).status).toBe(200);
    expect((await get('/open/any/a/./b')).status).toBe(200);
    expect((await get('/open/a%20b.txt')).body).toContain('spaced file');
    expect((await get('/open/page/caf%C3%A9?x=..')).body).toContain('open page');
    expect((await get('/open/page/x', { method: 'HEAD' })).status).toBe(200);
    expect((await get('/open/ws/a%5Cb', { headers: WS_UPGRADE_HEADERS })).status).toBe(101);
    expect((await get('/open/unmatched//x')).body).toContain('user fetch');
    expect((await get('//open')).status).toBe(403);
  });

  test('a request without a Host header still reaches a plain Bun handler', async () => {
    expect((await get('/open/raw', { httpVersion: '1.0' })).body).toContain('raw /open/raw');
  });
});
