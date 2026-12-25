import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from '../Mochi';

const ORIGINAL_CWD = process.cwd();

describe('the dev server without a svelteConfigPath', () => {
  let root: string;
  let server: Server<undefined>;

  beforeAll(async () => {
    root = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-dev-default-svelteconfig-'));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'Page.svelte'), '<p class="c">page</p>\n<style>.c { color: red; }</style>\n');
    writeFileSync(path.join(root, 'svelte.config.js'), "export default { compilerOptions: { cssHash: () => 'hash-default' } };\n");
    process.chdir(root);
    server = await Mochi.serve({
      port: 0,
      development: true,
      logger: { enabled: false },
      outDir: path.join(root, '.mochi'),
      routes: { '/': Mochi.page('./src/Page.svelte') },
    });
  });

  afterAll(() => {
    server?.stop(true);
    process.chdir(ORIGINAL_CWD);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('compiles with ./svelte.config.js', async () => {
    expect(await (await fetch(`http://localhost:${server.port}/`)).text()).toContain('class="c hash-default"');
  });
});
