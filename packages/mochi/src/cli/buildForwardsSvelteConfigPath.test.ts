// A manifest miss compiles with the server's `svelteConfigPath`, so the CLI build must honour the same file: otherwise a
// miss that recompiles a shared child relinks its CSS under a hash the restored pages don't render.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RegistryCore } from '../runtime/registryCore';
import { build } from './build';
import { Mochi } from '../Mochi';

const CLI = path.join(import.meta.dir, 'cli.ts');
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
const ORIGINAL_CWD = process.cwd();

const ENTRY_SRC = `import { Mochi } from 'mochi-framework';

await Mochi.serve({
  port: 0,
  routes: { '/': Mochi.page('./src/PageA.svelte') },
  svelteConfigPath: './cfg/svelte.config.js',
});
`;

describe('mochi-framework build forwards svelteConfigPath off the entry (subprocess)', () => {
  let root: string;
  let result: { exitCode: number; stdout: string; stderr: string };

  beforeAll(async () => {
    root = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-cli-svelteconfig-'));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    mkdirSync(path.join(root, 'cfg'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'index.ts'), ENTRY_SRC);
    writeFileSync(path.join(root, 'src', 'Child.svelte'), '<p class="c">child</p>\n<style>.c { color: red; }</style>\n');
    writeFileSync(path.join(root, 'src', 'PageA.svelte'), "<script>import Child from './Child.svelte';</script>\n<h1>a</h1><Child />\n");
    writeFileSync(path.join(root, 'src', 'PageB.svelte'), "<script>import Child from './Child.svelte';</script>\n<h1>b</h1><Child />\n");
    writeFileSync(path.join(root, 'cfg', 'svelte.config.js'), "export default { compilerOptions: { cssHash: () => 'mochi-custom-hash' } };\n");

    const proc = Bun.spawn([process.execPath, CLI, 'build'], { cwd: root, stdout: 'pipe', stderr: 'pipe' });
    const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    result = { exitCode, stdout, stderr };
    process.chdir(root);
  });

  afterAll(() => {
    process.chdir(ORIGINAL_CWD);
    rmSync(root, RM_OPTS);
  });

  test('the build compiles with the configured file', async () => {
    expect(result.exitCode, result.stderr || result.stdout).toBe(0);
    const registry = await RegistryCore.fromManifest(path.join(root, '.mochi', 'manifest.json'));
    expect((await registry.renderComponent('./src/PageA.svelte')).body).toContain('class="c mochi-custom-hash"');
  });

  test('a manifest miss on a shared child keeps the restored page styled', async () => {
    expect(result.exitCode, result.stderr || result.stdout).toBe(0);
    const registry = await RegistryCore.fromManifest(path.join(root, '.mochi', 'manifest.json'), false, { svelteConfigPath: './cfg/svelte.config.js' });

    await registry.renderComponent('./src/PageB.svelte');

    const page = await registry.renderComponent('./src/PageA.svelte');
    expect(page.body).toContain('class="c mochi-custom-hash"');
    const linked = page.cssUrls.map((url) => registry.getClientFile(url) ?? '').join('\n');
    expect(linked).toContain('.c.mochi-custom-hash');
  });
});

describe('build() without a svelteConfigPath', () => {
  test('compiles with ./svelte.config.js, the file a manifest miss would read', async () => {
    const dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-build-default-svelteconfig-'));
    const previous = process.cwd();
    try {
      mkdirSync(path.join(dir, 'src'));
      writeFileSync(path.join(dir, 'src', 'Page.svelte'), '<p class="c">page</p>\n<style>.c { color: red; }</style>\n');
      writeFileSync(path.join(dir, 'svelte.config.js'), "export default { compilerOptions: { cssHash: () => 'mochi-default-path-hash' } };\n");
      process.chdir(dir);
      await build({ routes: { '/': Mochi.page('./src/Page.svelte') }, outDir: path.join(dir, '.mochi'), publicDir: './public', resources: false });
      const registry = await RegistryCore.fromManifest(path.join(dir, '.mochi', 'manifest.json'));
      expect((await registry.renderComponent('./src/Page.svelte')).body).toContain('class="c mochi-default-path-hash"');
    } finally {
      process.chdir(previous);
      rmSync(dir, RM_OPTS);
    }
  });
});
