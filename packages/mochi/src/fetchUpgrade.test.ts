import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import type { MochiServeOptions } from './types';
import { rawRequest, WS_UPGRADE_HEADERS } from './__fixtures__/rawRequest';

let server: Server<undefined>;
let outDir: string;

beforeAll(async () => {
  outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-fetch-upgrade-'));
  server = await Mochi.serve({
    port: 0,
    development: false,
    logger: { enabled: false },
    outDir,
    websocket: { message() {} } as MochiServeOptions['websocket'],
    fetch: () => new Response('user fetch'),
    routes: { '/*': Mochi.page(path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte')) },
  });
}, 30_000);

afterAll(() => {
  server.stop(true);
  rmSync(outDir, { recursive: true, force: true });
});

test('an upgrade request next to a catch-all page reaches the user fetch', async () => {
  expect((await rawRequest(server.port!, '/socket', { headers: WS_UPGRADE_HEADERS })).body).toBe('user fetch');
  expect((await rawRequest(server.port!, '/socket')).body).toContain('data-testid="protected-page"');
});
