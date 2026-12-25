import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import type { Handle } from './runtime/hooks';
import type { MochiProtectionOptions } from './protection/types';
import { getRequestContext } from './runtime/requestContext';
import { error } from './utils';
import { rawRequest } from './__fixtures__/rawRequest';

const FIXTURE_PAGE = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
const DOCS_DIR = path.join(import.meta.dir, '..', '..', 'docs');

/** The code that readers copy, so an edit to a documented check is tested here. */
async function docsBlocks(page: string, marker: string): Promise<string[]> {
  const markdown = await Bun.file(path.join(DOCS_DIR, page)).text();
  const blocks = [...markdown.matchAll(/```ts\r?\n([\s\S]*?)```/g)].map((match) => match[1]!).filter((block) => block.includes(marker));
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
    const [paramCheck] = await docsBlocks('120-middleware.md', `startsWith('/:section/')`);
    const runParamCheck = new Function('event', 'getRequestContext', 'isAdmin', `return (async () => { ${paramCheck} })()`);
    handles.paramCheck = async ({ event, resolve }) => (await runParamCheck(event, getRequestContext, allowed)) ?? resolve(event);
    handles.fallbackOnly = ({ event, resolve }) => (event.kind === 'fallback' && !allowed(event.request) ? new Response('Forbidden', { status: 403 }) : resolve(event));

    const protects: Record<string, NonNullable<MochiProtectionOptions['protect']>> = {};
    for (const [index, block] of (await docsBlocks('152-protection.md', '/members')).entries()) {
      protects[`protect${index}`] = (new Function(`return { ${block} }`)() as { protection: MochiProtectionOptions }).protection.protect!;
    }
    expect(Object.keys(protects)).toEqual(['protect0', 'protect1']);

    const [filesRoute] = await docsBlocks('120-middleware.md', `'/files/*': Mochi.api`);
    const documentedRoutes = new Function('Mochi', 'error', 'canRead', 'storage', `return { ${filesRoute} }`)(Mochi, error, allowed, { get: (key: string) => `file ${key}` });

    const page = Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'CONTENT' } });
    const api = Mochi.api(({ route }) => new Response(`CONTENT ${route}`));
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
        protect: (ctx) => !allowed(ctx.request) && (protects[ctx.request.headers.get(CHECK) ?? '']?.(ctx) ?? false),
      },
      handle: (input) => (handles[input.event.request.headers.get(CHECK) ?? ''] ?? (({ event, resolve }) => resolve(event)))(input),
      fetch: () => new Response('CONTENT fallback'),
      routes: {
        ...area('/admin'),
        ...area('/members'),
        ...documentedRoutes,
        '/open': page,
        '/:section/settings': api,
        '/:section/item/:id': api,
        '/:section/all/*': api,
        '/cat/*': api,
      },
    });
  }, 30_000);

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const checks: Array<[check: string, area: string]> = [
    ['adminOnly', '/admin'],
    ['membersOnly', '/members'],
    ['protect0', '/members'],
    ['protect1', '/members'],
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
      ['GET', `${area}/item/1`],
      ['GET', `${area}/all/a`],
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
      ['GET', '/cat/../admin/login/'],
      ['GET', '/x/../admin/login/'],
      ['POST', '/admin/login/'],
    ] as const) {
      expect({ target, status: (await send('adminOnly', target, { method })).status }).toEqual({ target, status: 403 });
    }
  });

  test('a route that starts with a param needs the documented param check', async () => {
    for (const target of ['/%61dmin/settings', '/%61dmin/item/1', '/admin/item/x\\..\\..\\..\\open', '/admin/all/../../open']) {
      expect({ target, status: (await send('adminOnly', target)).status }).toEqual({ target, status: 200 });
      expect({ target, status: (await send('paramCheck', target)).status }).toEqual({ target, status: 403 });
    }
    expect((await send('paramCheck', '/other/settings')).status).toBe(200);
    expect((await send('paramCheck', '/unknown')).status).toBe(200);
  });

  test('a fallback path keeps its percent-encoding, and blocking on the kind leaves client assets alone', async () => {
    expect((await send('adminOnly', '/%61dmin/unknown')).body).toBe('CONTENT fallback');
    for (const check of ['fallbackOnly', 'protect0', 'protect1']) {
      expect((await send(check, '/%61dmin/unknown')).status).toBe(403);
    }
    const interstitial = (await send('protect0', '/members/')).body;
    const asset = interstitial.match(/src="(\/_mochi\/client\/[^"]+\.js)"/)![1]!;
    for (const check of ['fallbackOnly', 'protect0', 'adminOnly']) {
      expect((await send(check, asset)).status).toBe(200);
    }
  });

  test('the documented wildcard handler refuses a pathname outside its prefix', async () => {
    expect((await send('', '/files/a/b', { allowed: true })).body).toBe('file a/b');
    expect((await send('', '/files/a/b')).status).toBe(403);
    expect((await send('', '/files/../admin/unknown', { allowed: true })).status).toBe(404);
  });
});
