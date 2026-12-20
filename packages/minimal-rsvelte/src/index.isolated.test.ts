import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { svelteCompilerBackend } from '@mochi-framework/rsvelte';
import { Mochi } from 'mochi-framework';

const routes = {
  '/': Mochi.page('./src/HelloWorld.svelte'),
};

describe('minimal-rsvelte app', () => {
  let server: Server<undefined>;
  let outDir: string;
  let base: string;

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-minimal-rsvelte-test-'));
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      svelteCompiler: 'rsvelte',
      outDir,
      htmlShell: './src/shell.html',
      routes,
    });
    base = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    rmSync(outDir, { recursive: true, force: true });
  });

  // The framework falls back to svelte/compiler without failing, so the binding loading at all is worth asserting on each CI platform.
  test('the rsvelte binding loads on this platform', () => {
    expect(svelteCompilerBackend.name).toBe('rsvelte');
    expect(svelteCompilerBackend.compile('<p>x</p>', { generate: 'server' }).js.code).toContain('$$renderer.push(`<p>x</p>`)');
  });

  test('GET / renders Hello world', async () => {
    const res = await fetch(base);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('Hello Mochi via rsvelte!');
  });
});

interface ParityExchange {
  key: string;
  status: number;
  body: string;
}
interface Parity {
  checkParity(options: { app: string; modes: string[]; requests: { path: string; follow?: boolean; revalidate?: boolean }[] }): Promise<{
    binaries: Record<string, ParityExchange[]>;
    differences: Record<string, unknown[]>;
  }>;
  embeddedValidator(key: string): unknown;
}

// A scaffold of this template installs the latest mochi-framework release, which may predate the parity helper.
const PARITY_MODULE = 'mochi-framework/parity';
const parity = (await import(PARITY_MODULE).catch(() => undefined)) as Parity | undefined;
const MODES = process.env.MOCHI_TEST_AOT === '0' ? ['bytecode'] : ['bytecode', 'aot'];

describe.skipIf(!parity)('minimal app compiled with build --compile', () => {
  let result: Awaited<ReturnType<Parity['checkParity']>>;
  const answer = (mode: string, key: string) => result.binaries[mode]!.find((exchange) => exchange.key === key)!;

  beforeAll(async () => {
    result = await parity!.checkParity({
      app: path.join(import.meta.dir, '..'),
      modes: MODES,
      requests: [{ path: '/', follow: true }, { path: '/favicon.ico', revalidate: true }, { path: '/missing/' }],
    });
  }, 300_000);

  test.each(MODES)('the %s binary answers like the production server', (mode) => {
    expect(result.differences[mode]).toEqual(['/ → /favicon.ico', '/favicon.ico', '/favicon.ico revalidated'].map((key) => parity!.embeddedValidator(key)));
  });

  test.each(MODES)('the %s binary renders Hello world', (mode) => {
    expect(answer(mode, '/').status).toBe(200);
    expect(answer(mode, '/').body).toContain('Hello Mochi via rsvelte!');
  });
});
