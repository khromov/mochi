import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RegistryCore } from './registryCore';
import type { StandaloneBuild } from './standalone';
import { RegistryCompiler } from '../compiler/RegistryCompiler';
import { resetSvelteCompilerCache } from '../compiler/svelteCompilerBackend';
import { manifestArtifacts } from '../cli/compile';
import { build } from '../cli/build';
import { Mochi } from '../Mochi';
import { logger } from '../utils/log';
import type { MochiManifest } from '../types';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const ORIGINAL_CWD = process.cwd();

let root: string;
let manifestPath: string;

beforeAll(async () => {
  root = mkdtempSync(path.join(PKG_ROOT, '.mochi-registry-core-'));
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'Page.svelte'), '<script>let { name } = $props();</script>\n<h1>hello {name}</h1>\n<style>h1 { color: red; }</style>\n');
  writeFileSync(path.join(root, 'src', 'Late.svelte'), '<p>late</p>\n');
  writeFileSync(path.join(root, 'src', 'Styled.svelte'), '<p class="styled">styled</p>\n<style>.styled { color: blue; }</style>\n');
  // Not at the default path, so only a registry told about it can pick it up.
  writeFileSync(path.join(root, 'custom.svelte.config.js'), "export default { compilerOptions: { cssHash: () => 'mochi-custom-hash' } };\n");
  process.chdir(root);
  const outDir = path.join(root, '.mochi-manifest');
  await build({ routes: { '/': Mochi.page('./src/Page.svelte') }, outDir, publicDir: './public', resources: false });
  manifestPath = path.join(outDir, 'manifest.json');
});

afterAll(() => {
  process.chdir(ORIGINAL_CWD);
  rmSync(root, { recursive: true, force: true });
});

describe('RegistryCore', () => {
  test('a miss creates the compiler, which writes into the core state', async () => {
    const registry = new RegistryCore({ development: false, outDir: path.join(root, '.mochi-miss-compiles') });
    await registry.compile('./src/Late.svelte');
    const compiler = await registry.compiler();
    expect(compiler).toBeInstanceOf(RegistryCompiler);
    expect(compiler.core).toBe(registry);
    expect(compiler.state).toBe(registry.state);
    expect((await registry.renderComponent('./src/Late.svelte')).body).toContain('<p>late</p>');
  });

  test('concurrent misses share one compiler load', async () => {
    const create = spyOn(RegistryCompiler, 'create');
    try {
      const registry = new RegistryCore({ development: false, outDir: path.join(root, '.mochi-concurrent') });
      const [first, second] = await Promise.all([registry.compiler(), registry.compiler(), registry.compile('./src/Late.svelte'), registry.compile('./src/Styled.svelte')]);
      expect(create).toHaveBeenCalledTimes(1);
      expect(first).toBe(second);
      expect(registry.isCompiled('./src/Late.svelte') && registry.isCompiled('./src/Styled.svelte')).toBe(true);
    } finally {
      create.mockRestore();
    }
  });

  test('a failed compiler load fails every waiting miss, and the next miss retries', async () => {
    const create = spyOn(RegistryCompiler, 'create');
    try {
      create.mockImplementationOnce(() => Promise.reject(new Error('compiler load failed')));
      const registry = new RegistryCore({ development: false, outDir: path.join(root, '.mochi-load-failure') });
      const settled = await Promise.allSettled([registry.compile('./src/Late.svelte'), registry.compile('./src/Styled.svelte')]);
      expect(settled.map((s) => (s.status === 'rejected' ? String(s.reason) : s.status))).toEqual(['Error: compiler load failed', 'Error: compiler load failed']);
      expect(create).toHaveBeenCalledTimes(1);
      await registry.compile('./src/Late.svelte');
      expect(create).toHaveBeenCalledTimes(2);
      expect((await registry.renderComponent('./src/Late.svelte')).body).toContain('<p>late</p>');
    } finally {
      create.mockRestore();
    }
  });

  test('a manifest miss names the missing component even when the compiler fails to load', async () => {
    const create = spyOn(RegistryCompiler, 'create').mockImplementation(() => Promise.reject(new Error('compiler load failed')));
    const warn = spyOn(logger, 'warn');
    try {
      const registry = await RegistryCore.fromManifest(manifestPath);
      await expect(registry.compile('./src/Late.svelte')).rejects.toThrow('compiler load failed');
      const warned = warn.mock.calls.map(([message]) => String(message)).find((m) => m.includes('missing from the prebuilt manifest'));
      expect(warned).toContain('src/Late.svelte');
    } finally {
      create.mockRestore();
      warn.mockRestore();
    }
  });

  test('a compiled binary refuses a miss instead of compiling', async () => {
    const create = spyOn(RegistryCompiler, 'create');
    const registry = await RegistryCore.fromManifest(manifestPath);
    (globalThis as { MOCHI_STANDALONE?: true }).MOCHI_STANDALONE = true;
    try {
      await expect(registry.compile('./src/Late.svelte')).rejects.toThrow("is not in this binary's prebuilt manifest, and a compiled binary has no Svelte compiler");
      await expect(registry.compiler()).rejects.toThrow('The Svelte compiler is not part of a compiled binary');
      expect(create).not.toHaveBeenCalled();
    } finally {
      delete (globalThis as { MOCHI_STANDALONE?: true }).MOCHI_STANDALONE;
      create.mockRestore();
    }
  });

  test('fromStandalone serves a build from embedded tables without reading the out-dir', async () => {
    const outDir = path.join(root, '.mochi-standalone');
    await build({ routes: { '/': Mochi.page('./src/Page.svelte') }, outDir, publicDir: './public', resources: false });
    const manifest = (await Bun.file(path.join(outDir, 'manifest.json')).json()) as MochiManifest;
    const { ssrModules, text, files } = manifestArtifacts(manifest);
    const embedded: StandaloneBuild = {
      manifest,
      ssrModules: Object.fromEntries(ssrModules.map((p) => [p, () => import(Bun.pathToFileURL(path.join(outDir, p)).href)])),
      text: Object.fromEntries(await Promise.all(text.map(async (p) => [p, await Bun.file(path.join(outDir, p)).text()] as const))),
      files: Object.fromEntries(files.map((p) => [p, path.join(outDir, p)])),
    };
    rmSync(path.join(outDir, 'svelte-css'), { recursive: true, force: true });

    const registry = await RegistryCore.fromStandalone(embedded);
    expect(registry.loadedFromManifest).toBe(true);
    const result = await registry.renderComponent('./src/Page.svelte', { name: 'binary' });
    expect(result.body).toContain('hello binary');
    expect(result.cssUrls).toHaveLength(1);
    expect(registry.getClientFile(result.cssUrls[0]!)).toContain('color');
    expect(registry.state.serverIslandClientJs).toBe(embedded.text['server-island.js']!);
  });

  test('a manifest-restored registry compiles a miss and keeps serving what it restored', async () => {
    const registry = await RegistryCore.fromManifest(manifestPath);
    const restoredFiles = [...registry.getClientFiles().keys()];
    const serverIslandJs = registry.state.serverIslandClientJs;
    const before = await registry.renderComponent('./src/Page.svelte', { name: 'before' });

    await registry.compile('./src/Late.svelte');

    expect((await registry.renderComponent('./src/Late.svelte')).body).toContain('<p>late</p>');
    const after = await registry.renderComponent('./src/Page.svelte', { name: 'still' });
    expect(after.body).toContain('hello still');
    expect(after.cssUrls).toEqual(before.cssUrls);
    expect(registry.getClientFile(after.cssUrls[0]!)).toContain('color');
    expect(restoredFiles.filter((url) => registry.getClientFile(url) === undefined)).toEqual([]);
    expect(registry.state.serverIslandClientJs).toBe(serverIslandJs!);
    expect(registry.loadedFromManifest).toBe(true);
  });

  test('a manifest miss honours the svelte.config.js the server was given', async () => {
    const plain = await RegistryCore.fromManifest(manifestPath);
    expect((await plain.renderComponent('./src/Styled.svelte')).body).not.toContain('mochi-custom-hash');

    const configured = await RegistryCore.fromManifest(manifestPath, false, { svelteConfigPath: path.join(root, 'custom.svelte.config.js') });
    expect((await configured.renderComponent('./src/Styled.svelte')).body).toContain('class="styled mochi-custom-hash"');
  });

  test('a manifest miss whose svelte.config.js fails to load compiles with default settings and says so once', async () => {
    const broken = path.join(root, 'broken.svelte.config.js');
    writeFileSync(broken, "import 'mochi-dev-only-preprocessor';\nexport default { compilerOptions: { cssHash: () => 'never-applied' } };\n");
    const error = spyOn(logger, 'error');
    try {
      const registry = await RegistryCore.fromManifest(manifestPath, false, { svelteConfigPath: broken });
      await Promise.all([registry.compile('./src/Late.svelte'), registry.compile('./src/Styled.svelte')]);
      expect((await registry.renderComponent('./src/Styled.svelte')).body).not.toContain('never-applied');
      const logged = error.mock.calls.map(([message]) => String(message)).filter((m) => m.includes('broken.svelte.config.js'));
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain('mochi-dev-only-preprocessor');
    } finally {
      error.mockRestore();
    }

    // Only a manifest miss falls back; a registry that compiles everything still refuses a config it can't load.
    const compiling = new RegistryCore({ development: false, outDir: path.join(root, '.mochi-broken-config'), svelteConfigPath: broken });
    await expect(compiling.compile('./src/Late.svelte')).rejects.toThrow('mochi-dev-only-preprocessor');
  });

  test('a manifest miss compiles with the configured compiler backend', async () => {
    resetSvelteCompilerCache();
    const info = spyOn(logger, 'info');
    try {
      const registry = await RegistryCore.fromManifest(manifestPath, false, { svelteCompiler: 'rsvelte' });
      expect((await registry.renderComponent('./src/Late.svelte')).body).toContain('<p>late</p>');
      expect(info.mock.calls.some(([message]) => String(message).startsWith('Svelte compiler: rsvelte@'))).toBe(true);
    } finally {
      info.mockRestore();
      resetSvelteCompilerCache();
    }
  });

  test('fromStandalone names an artifact the binary is missing', async () => {
    const manifest = {
      version: 5,
      assetPrefix: '/_mochi',
      minifier: 'bun',
      clientFiles: { '/_mochi/x.js': 'svelte-client/x.js' },
      componentEntryUrls: {},
      cssFileUrls: {},
      components: {},
      stats: null,
      bootstrapUrl: null,
    } as unknown as MochiManifest;
    await expect(RegistryCore.fromStandalone({ manifest, ssrModules: {}, text: {}, files: {} })).rejects.toThrow('svelte-client/x.js, which the binary does not embed');
    const inherited = { ...manifest, clientFiles: { '/_mochi/x.js': 'toString' } } as MochiManifest;
    await expect(RegistryCore.fromStandalone({ manifest: inherited, ssrModules: {}, text: {}, files: {} })).rejects.toThrow('toString, which the binary does not embed');
  });
});
