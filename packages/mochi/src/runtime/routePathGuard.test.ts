import { afterEach, describe, expect, test } from 'bun:test';
import type { Server } from 'bun';
import path from 'node:path';
import type { BunRouteValue } from '../types';
import { rawRequest, WS_UPGRADE_HEADERS } from '../__fixtures__/rawRequest';
import { guardRoutePaths } from './routePathGuard';

const MISSING = path.join(import.meta.dir, 'no-such-file.txt');
const named = (name: string) => () => new Response(name);

describe('guardRoutePaths', () => {
  let server: Server<undefined>;

  function serve(routes: Record<string, unknown>, websocket = false) {
    const guarded = guardRoutePaths(routes as Record<string, BunRouteValue>, named('fetch'), { reject: () => new Response('rejected', { status: 400 }), websocket });
    server = Bun.serve({ port: 0, development: false, ...guarded, ...(websocket ? { websocket: { message() {} } } : {}) } as unknown as Parameters<
      typeof Bun.serve
    >[0]) as Server<undefined>;
    return async (target: string, init?: Parameters<typeof rawRequest>[2]) => (await rawRequest(server.port!, target, init)).body;
  }

  afterEach(() => server.stop(true));

  test('a file route whose file is missing or a directory passes its requests on, like Bun does', async () => {
    const get = serve({
      '/bare.txt': Bun.file(MISSING),
      '/response.txt': new Response(Bun.file(MISSING)),
      '/directory': Bun.file(import.meta.dir),
      '/method.txt': { GET: new Response(Bun.file(MISSING)) },
      '/w/missing.txt': Bun.file(MISSING),
      '/w/:id': Bun.file(MISSING),
      '/w/*': named('wildcard'),
    });
    for (const target of ['/bare.txt', '/response.txt', '/directory', '/method.txt']) {
      expect({ target, body: await get(target) }).toEqual({ target, body: 'fetch' });
    }
    expect(await get('/w/missing.txt')).toBe('wildcard');
    expect(await get('/x/../w/missing.txt')).toBe('rejected');
  });

  test('a file or static route that can answer still rejects a raw path that only parses to it', async () => {
    const get = serve({ '/w/file.ts': new Response(Bun.file(import.meta.path)), '/w/static': new Response('static'), '/w/empty': new Response(null), '/w/*': named('wildcard') });
    for (const name of ['file.ts', 'static', 'empty']) {
      expect({ name, body: await get(`/w/./${name}`) }).toEqual({ name, body: 'rejected' });
      expect({ name, body: await get(`/x/../w/${name}`) }).toEqual({ name, body: 'rejected' });
    }
  });

  test('an upgrade request follows the routing Bun uses for upgrades', async () => {
    const get = serve({ '/*': { GET: named('page') }, '/static': new Response('static'), '/w/static': new Response('static'), '/w/*': { GET: named('wildcard') } }, true);
    const upgrade = { headers: WS_UPGRADE_HEADERS };
    expect(await get('/socket', upgrade)).toBe('fetch');
    expect(await get('/static', upgrade)).toBe('fetch');
    expect(await get('/w/static', upgrade)).toBe('wildcard');
    expect(await get('/x/../w/y', upgrade)).toBe('rejected');
    expect(await get('/socket')).toBe('page');
    // Bun ignores a key of the wrong length, so the request keeps its ordinary route and its ordinary check.
    expect(await get('/w/./static', { headers: { ...WS_UPGRADE_HEADERS, 'Sec-WebSocket-Key': 'short' } })).toBe('rejected');
    expect(await get('/w/./static', { headers: { ...WS_UPGRADE_HEADERS, 'Sec-WebSocket-Key': 'a'.repeat(11), 'sec-websocket-key': 'b'.repeat(11) } })).toBe('rejected');
  });

  test('an upgrade header without a websocket option changes nothing', async () => {
    const get = serve({ '/static': new Response('static'), '/*': { GET: named('page') } });
    expect(await get('/socket', { headers: WS_UPGRADE_HEADERS })).toBe('page');
    expect(await get('/./static', { headers: WS_UPGRADE_HEADERS })).toBe('rejected');
  });

  test('a route key with a character the URL parser escapes keeps matching its unescaped spelling', async () => {
    const get = serve({ '/a^b/:id': named('caret'), '/{x}': named('braces'), '/w/%7Bx%7D': named('escaped'), '/w/*': named('wildcard') });
    expect(await get('/a^b/1')).toBe('caret');
    expect(await get('/{x}')).toBe('braces');
    expect(await get('/%7Bx%7D')).toBe('fetch');
    expect(await get('/w/%7Bx%7D')).toBe('escaped');
    expect(await get('/w/{x}')).toBe('rejected');
  });

  test('handlers keep the server as `this`', async () => {
    const get = serve({
      '/:id': function (this: Server<undefined>) {
        return new Response(String(this === server));
      },
    });
    expect(await get('/x')).toBe('true');
  });
});
