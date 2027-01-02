import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi, MochiHttpError } from './index';

let server: Server<undefined>;
let tmp: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-debug-error-'));
  writeFileSync(path.join(tmp, 'Page.svelte'), `<p>never rendered</p>\n`);
  server = await Mochi.serve({
    port: 0,
    development: true,
    logger: { enabled: false },
    outDir: path.join(tmp, 'out'),
    routes: {
      '/items/:id': Mochi.page(path.join(tmp, 'Page.svelte'), {
        serverProps: () => {
          throw new MochiHttpError(404, 'No such item');
        },
      }),
    },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(tmp, { recursive: true, force: true });
});

// The tail script only adds headers and cookies, so without this seed the request panel reads `params` off an object that has none.
test('a page-route error page seeds the debug bar with the request it failed on', async () => {
  const res = await fetch(`http://localhost:${server.port}/items/42`);
  expect(res.status).toBe(404);
  const html = await res.text();
  expect(html).toContain('Object.assign((window.__mochi_debug');
  const seed = /window\.__mochi_debug=(\{.*?\})<\/script>/s.exec(html)?.[1];
  expect(seed).toBeDefined();
  expect(JSON.parse(seed!)).toMatchObject({ route: '/items/:id', pathname: '/items/42', params: { id: '42' } });
});
