import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { getRequestContext } from './runtime/requestContext';
import { success } from './runtime/forms';
import { rawRequest, WS_UPGRADE_HEADERS } from './__fixtures__/rawRequest';

const FIXTURE_PAGE = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
const ISLAND_PAGE = path.join(import.meta.dir, '__fixtures__', 'server-island-middleware', 'Page.svelte');
const isOpen = (route: string | null): boolean => route !== null && /^\/(open|embed|hook)(\/|$)/.test(route);

/** Raw targets that Bun routes to `prefix` while `event.url.pathname` reads as `to`. */
const mismatched = (prefix: string, wildcard: boolean, to: string): string[] => {
  const up = '\\..'.repeat(prefix.split('/').length);
  return wildcard ? ['/..', '/%2e%2e', '/x\\..\\..'].map((dots) => prefix + dots + to) : [`${prefix}/x${up}${to.replaceAll('/', '\\').replace(/\\$/, '/')}`];
};

describe('access decided on the matched route', () => {
  let server: Server<undefined>;
  let dir: string;
  const protectSeen: Array<{ kind: string; route: string | null }> = [];
  const csrfSeen: Array<Record<string, string>> = [];
  let protectParams: Record<string, string> | undefined;
  const get = (target: string, init?: Parameters<typeof rawRequest>[2]) => rawRequest(server.port!, target, init);
  const originHeader = (origin = `http://localhost:${server.port}`) => ({ Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': '0' });

  beforeAll(async () => {
    dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-event-route-'));
    const publicDir = path.join(dir, 'public');
    mkdirSync(path.join(publicDir, 'open'), { recursive: true });
    writeFileSync(path.join(publicDir, 'secret.txt'), 'SECRET');
    writeFileSync(path.join(publicDir, 'open', 'a b.txt'), 'open file');
    const page = Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'SECRET' }, actions: { default: () => success() } });
    const api = Mochi.api(() => new Response('SECRET'));
    const sse = Mochi.sse((stream) => {
      stream.send('SECRET');
      stream.close();
    });
    const ws = Mochi.ws({ message() {} });
    const file = Mochi.file(path.join(publicDir, 'secret.txt'));
    const echo = Mochi.api(({ route, params }) => Response.json({ route, params, context: { route: getRequestContext().route, params: getRequestContext().params } }));
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir: path.join(dir, 'out'),
      publicDir,
      trailingSlash: 'always',
      proxy: { hostHeader: 'host' },
      captcha: { bits: 8 },
      // The header hands the decision from protection to middleware, so the same routes test each check alone.
      protection: {
        enabled: true,
        protect: ({ kind, route, params, request }) => {
          protectSeen.push({ kind, route });
          protectParams = params;
          return !request.headers.has('x-skip-protection') && !isOpen(route);
        },
        blockedMessage: ({ kind, route, params }) => `blocked ${kind} ${route} ${JSON.stringify(params)}`,
      },
      handle: async ({ event, resolve }) => {
        const allowed = event.kind === 'asset' || !event.request.headers.has('x-skip-protection') || isOpen(event.route);
        const response = allowed ? await resolve(event) : new Response('denied by middleware', { status: 401 });
        response.headers.set('x-route', String(event.route));
        response.headers.set('x-params', JSON.stringify(event.params));
        return response;
      },
      filters: {
        'csrf:check': (decision, { route, params }) => {
          csrfSeen.push(params);
          return route === '/hook/:id' ? null : decision;
        },
        'trailingSlash:redirect': (redirect, { route }) => (route === '/embed/:id' ? null : redirect),
      },
      fetch: () => new Response('SECRET fallback'),
      routes: {
        '/page/:id': page,
        '/pages/*': page,
        '/api/:id': api,
        '/apis/*': api,
        '/sse/:id': sse,
        '/sses/*': sse,
        '/ws/:id': ws,
        '/wss/*': ws,
        '/file/:id': file,
        '/files/*': file,
        '/open': Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'open' } }),
        '/open/page/:id': Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'open' }, actions: { default: () => success() } }),
        '/open/slashed/:id/': Mochi.page(FIXTURE_PAGE),
        '/open/island': Mochi.page(ISLAND_PAGE),
        '/open/api/:id': echo,
        '/open/any/*': echo,
        '/open/any/special': echo,
        '/open/ws/:id': Mochi.ws({ message() {} }),
        '/embed/:id': Mochi.page(FIXTURE_PAGE),
        '/hook/:id': Mochi.page(FIXTURE_PAGE, { actions: { default: () => success() } }),
      },
    });
  }, 30_000);

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const kinds: Array<[prefix: string, pattern: string, kind: string]> = [
    ['/page', '/page/:id', 'page'],
    ['/pages', '/pages/*', 'page'],
    ['/api', '/api/:id', 'api'],
    ['/apis', '/apis/*', 'api'],
    ['/sse', '/sse/:id', 'sse'],
    ['/sses', '/sses/*', 'sse'],
    ['/ws', '/ws/:id', 'ws'],
    ['/wss', '/wss/*', 'ws'],
    ['/file', '/file/:id', 'file'],
    ['/files', '/files/*', 'file'],
    ['/_mochi/island', '/_mochi/island/:componentName', 'island'],
  ];
  const headersFor = (kind: string): Record<string, string> => (kind === 'ws' ? WS_UPGRADE_HEADERS : {});

  test.each(kinds)('protect() holds for raw paths to %s', async (prefix, pattern, kind) => {
    // A page redirects its slashless form before the gate runs, and every other kind matches only that form.
    const slash = kind === 'page' ? '/' : '';
    const targets = ['/open', '/open/api/x'].flatMap((to) => mismatched(prefix, pattern.endsWith('*'), to + slash));
    for (const target of [`${prefix}/x${slash}`, ...targets]) {
      protectSeen.length = 0;
      const res = await get(target, { headers: headersFor(kind) });
      expect({ target, status: res.status }).toEqual({ target, status: 403 });
      expect(res.body).not.toContain('SECRET');
      expect(protectSeen).toEqual([{ kind, route: pattern }]);
      if (kind === 'api') {
        expect(res.body).toContain(`blocked api ${pattern}`);
        expect(res.body).toContain(pattern.endsWith('*') ? '{}' : String.raw`{\"id\":\"x`);
      }
    }
  });

  test.each(kinds.filter(([, , kind]) => ['page', 'api'].includes(kind)))('a middleware check on event.route holds for raw paths to %s', async (prefix, pattern, kind) => {
    for (const target of mismatched(prefix, pattern.endsWith('*'), kind === 'page' ? '/open/' : '/open')) {
      const res = await get(target, { headers: { 'x-skip-protection': '1' } });
      expect({ target, status: res.status, route: res.headers.get('x-route') }).toEqual({ target, status: 401, route: pattern });
      expect(res.body).not.toContain('SECRET');
    }
  });

  test('both checks hold for HEAD and POST', async () => {
    for (const [prefix, pattern, to] of [
      ['/page', '/page/:id', '/open/'],
      ['/pages', '/pages/*', '/open/'],
      ['/api', '/api/:id', '/open/api/x'],
      ['/apis', '/apis/*', '/open/api/x'],
    ] as const) {
      for (const target of mismatched(prefix, pattern.endsWith('*'), to)) {
        for (const init of [{ method: 'HEAD' }, { method: 'POST', headers: originHeader() }]) {
          const blocked = await get(target, init);
          expect({ target, method: init.method, status: blocked.status }).toEqual({ target, method: init.method, status: 403 });
          const denied = await get(target, { ...init, headers: { ...init.headers, 'x-skip-protection': '1' } });
          expect({ target, status: denied.status, route: denied.headers.get('x-route') }).toEqual({ target, status: 401, route: pattern });
        }
      }
    }
  });

  test('the fetch fallback has no route, whatever its pathname names', async () => {
    for (const target of ['/nope', '/nope/../open/', '/nope\\..\\open/', '/./open/api/x']) {
      protectSeen.length = 0;
      const blocked = await get(target);
      expect({ target, status: blocked.status }).toEqual({ target, status: 403 });
      expect(blocked.body).not.toContain('SECRET');
      expect(protectSeen).toEqual([{ kind: 'fallback', route: null }]);
      const denied = await get(target, { headers: { 'x-skip-protection': '1' } });
      expect({ target, status: denied.status, route: denied.headers.get('x-route') }).toEqual({ target, status: 401, route: 'null' });
    }
  });

  test('a public file reports its own URL as the route', async () => {
    protectSeen.length = 0;
    expect((await get('/secret.txt')).status).toBe(403);
    expect((await get('/open/a%20b.txt')).body).toContain('open file');
    expect(protectSeen).toEqual([
      { kind: 'file', route: '/secret.txt' },
      { kind: 'file', route: '/open/a%20b.txt' },
    ]);
  });

  test('csrf:check decides on the route', async () => {
    const crossSite = { headers: originHeader('https://evil.example'), method: 'POST' };
    csrfSeen.length = 0;
    expect((await get('/hook/x/', crossSite)).status).toBe(200);
    expect(csrfSeen).toEqual([{ id: 'x' }]);
    for (const target of mismatched('/open/page', false, '/hook/x/')) {
      expect((await get(target, crossSite)).status).toBe(403);
    }
  });

  test('trailingSlash:redirect decides on the declared route', async () => {
    expect((await get('/embed/x')).status).toBe(200);
    for (const target of mismatched('/open/page', false, '/embed/x')) {
      expect((await get(target)).status).toBe(301);
    }
  });

  test('event.route is the declared pattern for both trailing-slash forms and every method', async () => {
    for (const [target, route] of [
      ['/open/', '/open'],
      ['/open/page/x/', '/open/page/:id'],
      ['/open/slashed/x/', '/open/slashed/:id/'],
      ['/open/api/x', '/open/api/:id'],
      ['/open/any/a/b', '/open/any/*'],
      ['/open/any/special', '/open/any/special'],
      // The filter keeps the slashless form, so both forms reach the same page.
      ['/embed/x', '/embed/:id'],
      ['/embed/x/', '/embed/:id'],
    ] as const) {
      for (const method of ['GET', 'HEAD']) {
        const res = await get(target, { method });
        expect({ target, method, status: res.status, route: res.headers.get('x-route') }).toEqual({ target, method, status: 200, route });
      }
    }
    const posted = await get('/open/page/x/', { method: 'POST', headers: originHeader() });
    expect([posted.status, posted.headers.get('x-route')]).toEqual([200, '/open/page/:id']);
  });

  test('protect(), middleware and the handler get the same route and params, also for a raw path', async () => {
    for (const [target, id] of [
      ['/open/api/42', '42'],
      ['/open/api/a%20b', 'a b'],
      ['/open/api/%34%32', '42'],
      ['/open/api/a\\..\\b', 'a\\..\\b'],
      ['/open/api/..', '..'],
    ] as const) {
      const res = await get(target);
      expect(protectParams).toEqual({ id });
      expect([res.headers.get('x-route'), JSON.parse(res.headers.get('x-params')!)]).toEqual(['/open/api/:id', { id }]);
      expect(JSON.parse(res.body)).toEqual({ route: '/open/api/:id', params: { id }, context: { route: '/open/api/:id', params: { id } } });
    }
    expect((await get('/open/ws/x', { headers: WS_UPGRADE_HEADERS })).status).toBe(101);
    expect(protectParams).toEqual({ id: 'x' });
  });

  test('params are empty when the route has none and when no route matched', async () => {
    for (const target of ['/open/', '/open/any/a/b', '/nope']) {
      const res = await get(target);
      expect({ target, protectParams, params: res.headers.get('x-params') }).toEqual({ target, protectParams: {}, params: '{}' });
    }
  });

  test('islands report the endpoint pattern and client assets report null', async () => {
    const html = (await get('/open/island/')).body;
    const name = html.match(/component-name="([^"]+)"/)![1]!;
    const token = html.match(/signed-props="([^"]+)"/)![1]!;
    const encoded = `%${name.charCodeAt(0).toString(16)}${name.slice(1)}`;
    for (const spelling of [name, encoded]) {
      const target = `/_mochi/island/${spelling}?props=${encodeURIComponent(token)}`;
      const blocked = await get(target);
      expect([blocked.status, blocked.body]).toEqual([403, `blocked island /_mochi/island/:componentName {"componentName":"${name}"}`]);
      expect(protectParams).toEqual({ componentName: name });
      const denied = await get(target, { headers: { 'x-skip-protection': '1' } });
      expect([denied.status, denied.headers.get('x-route'), denied.headers.get('x-params')]).toEqual([
        401,
        '/_mochi/island/:componentName',
        JSON.stringify({ componentName: name }),
      ]);
    }

    const interstitial = (await get('/page/x/')).body;
    const asset = await get(interstitial.match(/src="(\/_mochi\/client\/[^"]+\.js)"/)![1]!);
    expect([asset.status, asset.headers.get('x-route')]).toEqual([200, 'null']);
  });
});
