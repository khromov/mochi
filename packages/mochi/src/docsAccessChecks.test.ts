import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import type { Handle } from './runtime/hooks';
import type { MochiProtectionOptions } from './protection/types';
import { error } from './utils';
import { rawRequest } from './__fixtures__/rawRequest';

const FIXTURE_PAGE = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
const DOCS_DIR = path.join(import.meta.dir, '..', '..', 'docs');

/** The code that readers copy, so an edit to a documented check is tested here. */
async function docsBlocks(page: string, marker: string): Promise<string[]> {
  const markdown = await Bun.file(path.join(DOCS_DIR, page)).text();
  const blocks = [...markdown.matchAll(/^ *```ts\r?\n([\s\S]*?)^ *```/gm)].map((match) => match[1]!).filter((block) => block.includes(marker));
  if (blocks.length === 0) {
    throw new Error(`${page} has no code block with "${marker}". Update this test together with the documented check.`);
  }
  return blocks;
}

const allowed = (request: Request): boolean => request.headers.has('x-allowed');
const CHECK = 'x-check';

describe('the documented access checks', () => {
  let server: Server<undefined>;
  let dir: string;
  const checkedKeys: string[] = [];

  /** `check` picks which documented check guards the request, so each one is tested alone. */
  const send = (check: string, target: string, init: { method?: string; allowed?: boolean } = {}) => {
    const form: Record<string, string> = init.method === 'POST' ? { Origin: `http://localhost:${server.port}`, 'Content-Type': 'text/plain', 'Content-Length': '0' } : {};
    return rawRequest(server.port!, target, { method: init.method, headers: { ...form, [CHECK]: check, ...(init.allowed ? { 'x-allowed': '1' } : {}) } });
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

    const [filesRoute] = await docsBlocks('120-middleware.md', `'/files/*': Mochi.api`);
    const documentedRoutes = new Function('Mochi', 'error', 'canRead', 'storage', `return { ${filesRoute} }`)(
      Mochi,
      error,
      (request: Request, key: string) => {
        checkedKeys.push(key);
        return allowed(request);
      },
      { get: (key: string) => `file ${key}` },
    );

    const page = Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'CONTENT' } });
    const api = Mochi.api(({ route }) => new Response(`CONTENT ${route}`));
    const echo = Mochi.api(({ route, url }) => Response.json({ route, pathname: url.pathname }));
    const area = (prefix: string) => ({
      [prefix]: page,
      [`${prefix}/login`]: page,
      [`${prefix}/users/:id`]: page,
      [`${prefix}/files/*`]: api,
      [`${prefix}-public`]: api,
    });
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir: path.join(dir, 'out'),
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

  test('the documented decoding gives the real file name and refuses to leave the folder', async () => {
    const [block] = await docsBlocks('120-middleware.md', 'decodeURIComponent(key)');
    const load = new Function('key', 'error', 'canRead', 'storage', 'request', `return (async () => { ${block} })()`);
    const checked: string[] = [];
    const canRead = (_request: unknown, name: string): boolean => checked.push(name) > 0;
    const open = (key: string): Promise<Response> => load(key, error, canRead, { get: (name: string) => `file ${name}` }, null);
    expect(await (await open('my%20file.txt')).text()).toBe('file my file.txt');
    expect(checked).toEqual(['my file.txt']);
    for (const key of ['..%2Fsecret', 'a%2F..%2F..%2Fsecret', '%2e%2e%2Fsecret']) {
      await expect(open(key)).rejects.toThrow('Not Found');
    }
    expect(checked).toHaveLength(1);
  });

  test('the documented file handler checks the same key that it loads', async () => {
    for (const [target, key] of [
      ['/files/a/b.txt', 'a/b.txt'],
      ['/files/my%20file.txt', 'my%20file.txt'],
      ['/files/a/../b.txt', 'b.txt'],
      ['/files/..%2Fsecret', '..%2Fsecret'],
    ] as const) {
      checkedKeys.length = 0;
      expect((await send('', target, { allowed: true })).body).toBe(`file ${key}`);
      expect(checkedKeys).toEqual([key]);
      expect((await send('', target)).status).toBe(403);
    }
    for (const target of ['/files/', '/files/../secret', '/files/../admin/unknown']) {
      expect({ target, status: (await send('', target, { allowed: true })).status }).toEqual({ target, status: 404 });
    }
  });
});
