import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { build } from './cli/build';
import { Mochi } from './Mochi';

const ORIGINAL_CWD = process.cwd();

describe('a manifest boot without a svelteConfigPath', () => {
  let root: string;
  let server: Server<undefined>;

  beforeAll(async () => {
    root = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-miss-default-svelteconfig-'));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'Page.svelte'), '<p class="c">page</p>\n<style>.c { color: red; }</style>\n');
    writeFileSync(path.join(root, 'src', 'Late.svelte'), '<p class="c">late</p>\n<style>.c { color: red; }</style>\n');
    writeFileSync(path.join(root, 'svelte.config.js'), "export default { compilerOptions: { cssHash: () => 'hash-default' } };\n");
    process.chdir(root);
    const outDir = path.join(root, '.mochi');
    await build({ routes: { '/': Mochi.page('./src/Page.svelte') }, outDir, publicDir: './public', resources: false });
    server = await Mochi.serve({
      port: 0,
      development: false,
      warmup: false,
      logger: { enabled: false },
      outDir,
      publicDir: './public',
      routes: { '/': Mochi.page('./src/Page.svelte'), '/late': Mochi.page('./src/Late.svelte') },
    });
  });

  afterAll(() => {
    server?.stop(true);
    process.chdir(ORIGINAL_CWD);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('compiles a miss with ./svelte.config.js, like the build', async () => {
    for (const route of ['/', '/late']) {
      expect(await (await fetch(`http://localhost:${server.port}${route}`)).text()).toContain('class="c hash-default"');
    }
  });
});
