import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from '../Mochi';
import { mochiEvents } from '../events';
import type { MochiRecompileCompleteEvent } from '../events';

const ORIGINAL_CWD = process.cwd();
const configSource = (hash: string) => `export default { compilerOptions: { cssHash: () => '${hash}' } };\n`;

describe('the dev watcher reloads the configured svelteConfigPath', () => {
  let root: string;
  let configPath: string;
  let server: Server<undefined>;

  beforeAll(async () => {
    root = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-dev-svelteconfig-'));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    mkdirSync(path.join(root, 'cfg'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'Page.svelte'), '<p class="c">page</p>\n<style>.c { color: red; }</style>\n');
    configPath = path.join(root, 'cfg', 'svelte.config.js');
    writeFileSync(configPath, configSource('hash-one'));
    // A default-path config that must be ignored, since the app names another one.
    writeFileSync(path.join(root, 'svelte.config.js'), configSource('hash-default'));
    process.chdir(root);
    server = await Mochi.serve({
      port: 0,
      development: true,
      logger: { enabled: false },
      outDir: path.join(root, '.mochi'),
      svelteConfigPath: './cfg/svelte.config.js',
      routes: { '/': Mochi.page('./src/Page.svelte') },
    });
  });

  afterAll(() => {
    server.stop(true);
    process.chdir(ORIGINAL_CWD);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('editing the configured file recompiles with it', async () => {
    expect(await (await fetch(`http://localhost:${server.port}/`)).text()).toContain('class="c hash-one"');

    let reloaded = false;
    const done = new Promise<void>((resolve) => {
      const handler = (e: MochiRecompileCompleteEvent) => {
        if (e.trigger === 'svelte-config') {
          mochiEvents.off('recompile:complete', handler);
          reloaded = true;
          resolve();
        }
      };
      mochiEvents.on('recompile:complete', handler);
    });
    // Rewritten until seen, because a watcher created moments ago can miss the first edit on macOS.
    for (let i = 0; !reloaded; i++) {
      writeFileSync(configPath, configSource(`hash-two-${i}`));
      await Promise.race([done, Bun.sleep(1000)]);
    }

    const body = await (await fetch(`http://localhost:${server.port}/`)).text();
    expect(body).toContain('class="c hash-two-');
    expect(body).not.toContain('hash-default');
  }, 30_000);
});
