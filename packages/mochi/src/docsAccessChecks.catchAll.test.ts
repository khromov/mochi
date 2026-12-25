import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import type { Handle } from './runtime/hooks';
import type { MochiProtectionOptions } from './protection/types';
import { error } from './utils';
import { docsBlocks } from './__fixtures__/docsBlocks';
import { rawRequest } from './__fixtures__/rawRequest';

// An app with a '/*' route needs its own file, because that route answers what the `fetch` function gets in the other one.
let server: Server<undefined>;
let dir: string;
const OLD_PAGE = ['/admin/old-page', '/%61dmin/old-page'];
const status = async (check: string, target: string): Promise<number> => (await rawRequest(server.port!, target, { headers: { 'x-check': check } })).status;

beforeAll(async () => {
  dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-docs-catch-all-'));
  Object.assign(globalThis, { isAdmin: () => false });
  const file = path.join(dir, 'adminOnly.ts');
  await Bun.write(file, (await docsBlocks('120-middleware.md', 'const adminOnly: Handle'))[0]!);
  const handles: Record<string, Handle> = {
    adminOnly: ((await import(file)) as { adminOnly: Handle }).adminOnly,
    route: ({ event, resolve }) => (event.route === '/*' ? new Response('Forbidden', { status: 403 }) : resolve(event)),
  };
  const [protectBlock] = await docsBlocks('152-protection.md', `'/members'`);
  const documentedProtect = (new Function(`return { ${protectBlock} }`)() as { protection: MochiProtectionOptions }).protection.protect!;
  server = await Mochi.serve({
    port: 0,
    development: false,
    logger: { enabled: false },
    outDir: path.join(dir, 'out'),
    protection: { enabled: true, protect: (ctx) => ctx.request.headers.get('x-check') === 'protect' && documentedProtect(ctx) },
    handle: (input) => (handles[input.event.request.headers.get('x-check') ?? ''] ?? (({ event, resolve }) => resolve(event)))(input),
    routes: {
      '/open': Mochi.api(() => new Response('open')),
      '/*': Mochi.api(({ url, request }) => {
        const page = decodeURIComponent(url.pathname);
        if (page.startsWith('/admin/') && request.headers.get('x-check') === 'inside') {
          error(403);
        }
        return new Response(page);
      }),
    },
  });
}, 30_000);

afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("the documented area check misses another spelling in a '/*' route, so the check belongs inside the route", async () => {
  expect(await Promise.all(OLD_PAGE.map((target) => status('adminOnly', target)))).toEqual([403, 200]);
  expect(await Promise.all(OLD_PAGE.map((target) => status('inside', target)))).toEqual([403, 403]);
  expect(await status('inside', '/other')).toBe(200);
});

test.each(['route', 'protect'])("the documented check on the '/*' route blocks everything that it answers: %s", async (check) => {
  expect(await Promise.all([...OLD_PAGE, '/%6Dembers/x', '/other'].map((target) => status(check, target)))).toEqual([403, 403, 403, 403]);
  expect(await status(check, '/open')).toBe(200);
});
