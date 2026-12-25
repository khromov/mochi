import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import type { Handle } from './runtime/hooks';
import type { MochiProtectionOptions } from './protection/types';
import type { MochiRouteValue } from './types';
import { error } from './utils';
import { docsBlocks } from './__fixtures__/docsBlocks';
import { rawRequest, WS_UPGRADE_HEADERS } from './__fixtures__/rawRequest';

const FIXTURE_PAGE = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
// `Mochi.file` refuses a folder whose name starts with a dot, so the files cannot live in the temp dir.
const FILES_DIR = path.join(import.meta.dir, '__fixtures__', 'protection', 'public');
const FILE = path.join(FILES_DIR, 'hello.txt');

const allowed = (request: Request): boolean => request.headers.has('x-allowed');
const CHECK = 'x-check';

describe('the documented access checks', () => {
  let server: Server<undefined>;
  let dir: string;
  const checkedFiles: string[] = [];

  /** `check` picks which documented check guards the request, so each one is tested alone. */
  const send = (check: string, target: string, init: { method?: string; allowed?: boolean; ws?: boolean } = {}) => {
    const form: Record<string, string> = init.method === 'POST' ? { Origin: `http://localhost:${server.port}`, 'Content-Type': 'text/plain', 'Content-Length': '0' } : {};
    return rawRequest(server.port!, target, {
      method: init.method,
      headers: { ...form, ...(init.ws ? WS_UPGRADE_HEADERS : {}), [CHECK]: check, ...(init.allowed ? { 'x-allowed': '1' } : {}) },
    });
  };

  beforeAll(async () => {
    dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-docs-access-'));
    const handles: Record<string, Handle> = {};
    // The examples leave these two to the reader.
    Object.assign(globalThis, { isAdmin: allowed, isMember: allowed });
    for (const [page, name] of [
      ['120-middleware.md', 'adminOnly'],
      ['195-security.md', 'membersOnly'],
    ] as const) {
      const file = path.join(dir, `${name}.ts`);
      await Bun.write(file, (await docsBlocks(page, `const ${name}: Handle`))[0]!);
      handles[name] = ((await import(file)) as Record<string, Handle>)[name]!;
    }
    const [paramCheck] = await docsBlocks('120-middleware.md', 'event.params.section');
    const [adminOnly] = await docsBlocks('120-middleware.md', 'const adminOnly: Handle');
    const withParam = path.join(dir, 'withParam.ts');
    await Bun.write(
      withParam,
      adminOnly!.replace(/^ *const isInside = .*$/m, () => paramCheck!),
    );
    handles.paramCheck = ((await import(withParam)) as Record<string, Handle>).adminOnly!;
    const [userCheck] = await docsBlocks('120-middleware.md', `event.route === '/user/:id'`);
    const runUserCheck = new Function('event', `return (async () => { ${userCheck} })()`);
    handles.userCheck = async ({ event, resolve }) => {
      event.locals.userId = '1';
      return (await runUserCheck(event)) ?? resolve(event);
    };
    handles.fallbackOnly = ({ event, resolve }) => (event.kind === 'fallback' && !allowed(event.request) ? new Response('Forbidden', { status: 403 }) : resolve(event));

    const [protectBlock] = await docsBlocks('152-protection.md', `'/members'`);
    const documentedProtect = (new Function(`return { ${protectBlock} }`)() as { protection: MochiProtectionOptions }).protection.protect!;

    const canRead = (request: Request, file: string): boolean => {
      checkedFiles.push(file);
      return allowed(request);
    };
    const runRoutes = (block: string): Record<string, MochiRouteValue> =>
      new Function('Mochi', 'error', 'path', 'isAdmin', 'canRead', `${block}; return routes;`)(Mochi, error, path, allowed, canRead);
    const [insideRoutes] = await docsBlocks('120-middleware.md', `'/admin/events': Mochi.sse`);
    const [fileRoute] = await docsBlocks('120-middleware.md', `'/files/*': Mochi.file`);
    const inFixtures = fileRoute!.replace("'./private-files'", () => JSON.stringify(FILES_DIR));
    const documentedRoutes = {
      ...runRoutes(insideRoutes!.replace("'./private-files/export.csv'", () => JSON.stringify(FILE))),
      ...runRoutes(inFixtures),
      '/decoded/*': runRoutes(inFixtures.replaceAll('/files/', '/decoded/').replace('path.resolve(root, name)', 'path.resolve(root, decodeURIComponent(name))'))['/decoded/*']!,
    };

    const page = Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'CONTENT' } });
    const api = Mochi.api(({ route }) => new Response(`CONTENT ${route}`));
    const echo = Mochi.api(({ route, url }) => Response.json({ route, pathname: url.pathname }));
    const area = (prefix: string) => ({
      [prefix]: page,
      [`${prefix}/login`]: page,
      [`${prefix}/users/:id`]: page,
      [`${prefix}/files/*`]: api,
      [`${prefix}-public`]: api,
      [`${prefix}/unseen/events`]: Mochi.sse((stream) => {
        stream.send('CONTENT');
        stream.close();
      }),
      [`${prefix}/unseen/live`]: Mochi.ws({ message() {} }),
      [`${prefix}/unseen/export`]: Mochi.file(FILE),
      [`${prefix}/unseen/plain`]: () => new Response('CONTENT'),
    });
    const publicDir = path.join(dir, 'public');
    const staticDir = path.join(dir, 'static');
    for (const folder of [staticDir, path.join(publicDir, 'admin'), path.join(publicDir, 'members')]) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, 'report.txt'), 'CONTENT');
    }
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir: path.join(dir, 'out'),
      publicDir,
      staticDirs: { '/admin/static': staticDir, '/members/static': staticDir },
      trailingSlash: 'always',
      proxy: { hostHeader: 'host' },
      captcha: { bits: 8 },
      protection: {
        enabled: true,
        protect: (ctx) => ctx.request.headers.get(CHECK) === 'protect' && !allowed(ctx.request) && documentedProtect(ctx),
      },
      handle: (input) => (handles[input.event.request.headers.get(CHECK) ?? ''] ?? (({ event, resolve }) => resolve(event)))(input),
      fetch: () => new Response('CONTENT fallback'),
      routes: {
        ...area('/admin'),
        ...area('/members'),
        ...documentedRoutes,
        '/open': page,
        '/user/:id': api,
        '/:section/settings': api,
        '/cat/*': echo,
        '/dog/:id': echo,
      },
    });
  }, 30_000);

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const checks: Array<[check: string, area: string]> = [
    ['adminOnly', '/admin'],
    ['paramCheck', '/admin'],
    ['membersOnly', '/members'],
    ['protect', '/members'],
  ];

  test.each(checks)('%s blocks every request that runs or names a path inside %s', async (check, area) => {
    for (const [method, target] of [
      ['GET', `${area}/`],
      ['GET', `${area}/users/1/`],
      ['HEAD', `${area}/users/1/`],
      ['GET', `${area}/users/x\\..\\..\\..\\open/`],
      ['GET', `${area}/files/../../open`],
      ['GET', `${area}/files/%2e%2e/%2e%2e/open`],
      ['POST', `${area}/users/1/`],
      ['GET', `${area}/unknown`],
      ['GET', `/x/..${area}/unknown`],
      ['GET', `${area}/settings`],
      ['GET', `/cat/..${area}/unknown`],
    ] as const) {
      const blocked = await send(check, target, { method });
      expect({ method, target, status: blocked.status }).toEqual({ method, target, status: 403 });
      expect(blocked.body).not.toContain('CONTENT');
      expect({ method, target, status: (await send(check, target, { method, allowed: true })).status }).toEqual({ method, target, status: 200 });
    }
  });

  test.each(checks)('%s leaves requests outside %s alone', async (check, area) => {
    for (const target of ['/open/', `${area}-public`, '/cat/a', '/other/settings']) {
      expect({ target, status: (await send(check, target)).status }).toEqual({ target, status: 200 });
    }
  });

  test('a page exempted by its route opens for that route only', async () => {
    expect((await send('adminOnly', '/admin/login/')).status).toBe(200);
    for (const [method, target] of [
      ['GET', '/admin/users/x\\..\\..\\login/'],
      ['GET', '/admin/files/../login/'],
      ['GET', '/cat/../admin/login/'],
      ['GET', '/x/../admin/login/'],
      ['POST', '/admin/login/'],
    ] as const) {
      expect({ target, status: (await send('adminOnly', target, { method })).status }).toEqual({ target, status: 403 });
    }
  });

  test('the example request runs a route that its pathname does not name', async () => {
    expect(JSON.parse((await send('', '/cat/../open')).body)).toEqual({ route: '/cat/*', pathname: '/open' });
    expect(JSON.parse((await send('', '/dog/..')).body)).toEqual({ route: '/dog/:id', pathname: '/' });
  });

  test('a check per item compares the id that the page gets', async () => {
    for (const [target, status] of [
      ['/user/1', 200],
      ['/user/%31', 200],
      ['/user/2', 403],
      ['/user/%32', 403],
      ['/user/2\\..\\1', 403],
      ['/user/..', 403],
    ] as const) {
      expect({ target, status: (await send('userCheck', target)).status }).toEqual({ target, status });
    }
  });

  test('a route that starts with a param needs the check on its param', async () => {
    expect((await send('adminOnly', '/%61dmin/settings')).status).toBe(200);
    expect((await send('paramCheck', '/%61dmin/settings')).status).toBe(403);
    expect((await send('paramCheck', '/admin/settings')).status).toBe(403);
    expect((await send('paramCheck', '/other/settings')).status).toBe(200);
    expect((await send('paramCheck', '/unknown')).status).toBe(200);
  });

  test('the island check goes by the name of the island', async () => {
    for (const [name, message] of [
      ['MemberList_ab12cd34', 'Browser verification required'],
      ['%4DemberList_ab12cd34', 'Browser verification required'],
      ['Clock_ab12cd34', 'Invalid props'],
    ] as const) {
      expect({ name, body: (await send('protect', `/_mochi/island/${name}`)).body }).toEqual({ name, body: message });
    }
  });

  test('a fallback path keeps its percent-encoding, and blocking on the kind leaves client assets alone', async () => {
    expect((await send('adminOnly', '/%61dmin/unknown')).body).toBe('CONTENT fallback');
    for (const check of ['fallbackOnly', 'protect']) {
      expect((await send(check, '/%61dmin/unknown')).status).toBe(403);
    }
    const interstitial = (await send('protect', '/members/')).body;
    const asset = interstitial.match(/src="(\/_mochi\/client\/[^"]+\.js)"/)![1]!;
    for (const check of ['fallbackOnly', 'protect', 'adminOnly']) {
      expect((await send(check, asset)).status).toBe(200);
    }
  });

  // The docs name these as open, so a kind that middleware starts to see must be removed from that list.
  test.each([
    ['events', 200, true],
    ['live', 101, true],
    ['export', 200, true],
    ['plain', 200, false],
  ] as const)('middleware does not see %s, and protection covers it as documented', async (name, status, isProtected) => {
    const ws = name === 'live';
    expect((await send('adminOnly', `/admin/unseen/${name}`, { ws })).status).toBe(status);
    expect((await send('membersOnly', `/members/unseen/${name}`, { ws })).status).toBe(status);
    expect((await send('protect', `/members/unseen/${name}`, { ws })).status).toBe(isProtected ? 403 : status);
  });

  test('middleware does not see publicDir and staticDirs, and protection covers publicDir only', async () => {
    expect((await send('adminOnly', '/admin/report.txt')).body).toBe('CONTENT');
    expect((await send('adminOnly', '/admin/static/report.txt')).body).toBe('CONTENT');
    expect((await send('protect', '/members/report.txt')).status).toBe(403);
    expect((await send('protect', '/members/static/report.txt')).body).toBe('CONTENT');
  });

  test('the documented checks inside a route refuse everyone but an admin', async () => {
    const events = await send('', '/admin/events');
    expect([events.status, events.body]).toEqual([200, '']);
    expect((await send('', '/admin/live', { ws: true })).status).toBe(400);
    const exported = await send('', '/admin/export');
    expect([exported.status, exported.body]).toEqual([403, 'Forbidden']);
    // The documented stream stays open for an admin, so its first bytes are read here instead of the whole body.
    const controller = new AbortController();
    const stream = await fetch(`http://localhost:${server.port}/admin/events`, { headers: { 'x-allowed': '1' }, signal: controller.signal });
    const { value } = await stream.body!.getReader().read();
    controller.abort();
    expect(new TextDecoder().decode(value)).toContain('data: a new order');
    expect((await send('', '/admin/live', { ws: true, allowed: true })).status).toBe(101);
    expect((await send('', '/admin/export', { allowed: true })).body).toContain('hello from publicDir');
  });

  const outside = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
  const leavesTheFolder = ['../secret', '/etc/passwd', '', encodeURI(outside), encodeURIComponent(outside).replaceAll('.', '%2E')];

  test('the documented file route checks the file that it sends, and only sends files from its folder', async () => {
    checkedFiles.length = 0;
    expect((await send('', '/files/hello.txt')).status).toBe(403);
    expect((await send('', '/files/hello.txt', { allowed: true })).body).toContain('hello from publicDir');
    expect((await send('', '/files/x/../hello.txt', { allowed: true })).body).toContain('hello from publicDir');
    expect(checkedFiles).toEqual([FILE, FILE, FILE]);
    // Without decoding, an encoded or broken name is only the name of a file that does not exist.
    for (const name of [...leavesTheFolder, 'h%65llo.txt', '..%2FPage.svelte', '100%', 'missing.txt']) {
      const res = await send('', `/files/${name}`, { allowed: true });
      expect({ name, status: res.status, body: res.body }).toEqual({ name, status: 404, body: 'Not Found' });
    }
  });

  test('the folder check still holds when the name is decoded where the docs say', async () => {
    checkedFiles.length = 0;
    expect((await send('', '/decoded/h%65llo.txt', { allowed: true })).body).toContain('hello from publicDir');
    expect(checkedFiles).toEqual([FILE]);
    for (const name of [...leavesTheFolder, '..%2FPage.svelte', 'x%2F..%2F..%2FPage.svelte']) {
      expect({ name, status: (await send('', `/decoded/${name}`, { allowed: true })).status }).toEqual({ name, status: 404 });
    }
    expect(checkedFiles).toEqual([FILE]);
    const broken = await send('', '/decoded/100%', { allowed: true });
    expect([broken.status, broken.body]).toEqual([500, 'Internal Server Error']);
  });
});
