import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RegistryCore } from './registryCore';
import type { StandaloneBuild } from './standalone';
import { ComponentRegistry } from '../compiler/ComponentRegistry';
import { manifestArtifacts } from '../cli/compile';
import { build } from '../cli/build';
import { Mochi } from '../Mochi';
import type { MochiManifest } from '../types';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const ORIGINAL_CWD = process.cwd();

let root: string;

beforeAll(() => {
  root = mkdtempSync(path.join(PKG_ROOT, '.mochi-registry-core-'));
  mkdirSync(path.join(root, 'src'), { recursive: true });
  writeFileSync(path.join(root, 'src', 'Page.svelte'), '<script>let { name } = $props();</script>\n<h1>hello {name}</h1>\n<style>h1 { color: red; }</style>\n');
  writeFileSync(path.join(root, 'src', 'Late.svelte'), '<p>late</p>\n');
  process.chdir(root);
});

afterAll(() => {
  process.chdir(ORIGINAL_CWD);
  rmSync(root, { recursive: true, force: true });
});

describe('RegistryCore', () => {
  // A manifest-restored registry becomes a ComponentRegistry in place on a miss, which is only sound while the subclass
  // adds methods and no instance state.
  test('ComponentRegistry declares no instance fields of its own', async () => {
    const core = Object.keys(new RegistryCore({ development: false, outDir: path.join(root, '.mochi-core') })).sort();
    const full = Object.keys(new ComponentRegistry({ development: false, outDir: path.join(root, '.mochi-core') })).sort();
    expect(full).toEqual(core);
    // `#private` members are invisible to `Object.keys`, and a swapped-in object lacks their brand.
    const source = await Bun.file(path.join(import.meta.dir, '..', 'compiler', 'ComponentRegistry.ts')).text();
    expect(source).not.toMatch(/^\s+(?:async\s+|get\s+|set\s+|\*\s*)?#\w+/m);
  });

  test('a miss loads the compiler and upgrades the registry in place', async () => {
    const registry = new RegistryCore({ development: false, outDir: path.join(root, '.mochi-upgrade') });
    expect(registry).not.toBeInstanceOf(ComponentRegistry);
    await registry.compile('./src/Late.svelte');
    expect(registry).toBeInstanceOf(ComponentRegistry);
    expect((await registry.renderComponent('./src/Late.svelte')).body).toContain('<p>late</p>');
  });

  test('a compiled binary reports a miss instead of compiling', async () => {
    const registry = new RegistryCore({ development: false, outDir: path.join(root, '.mochi-miss') });
    (globalThis as { MOCHI_STANDALONE?: true }).MOCHI_STANDALONE = true;
    try {
      await expect(registry.compile('./src/Late.svelte')).rejects.toThrow("is not in this binary's prebuilt manifest");
    } finally {
      delete (globalThis as { MOCHI_STANDALONE?: true }).MOCHI_STANDALONE;
    }
    expect(registry).not.toBeInstanceOf(ComponentRegistry);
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
    expect(registry.serverIslandClientJs).toBe(embedded.text['server-island.js']!);
  });

  test('a manifest-restored registry compiles a miss and keeps serving what it restored', async () => {
    const outDir = path.join(root, '.mochi-restored');
    await build({ routes: { '/': Mochi.page('./src/Page.svelte') }, outDir, publicDir: './public', resources: false });
    const registry = await RegistryCore.fromManifest(path.join(outDir, 'manifest.json'));
    expect(registry).not.toBeInstanceOf(ComponentRegistry);
    await registry.compile('./src/Late.svelte');
    expect(registry).toBeInstanceOf(ComponentRegistry);
    expect((await registry.renderComponent('./src/Late.svelte')).body).toContain('<p>late</p>');
    expect((await registry.renderComponent('./src/Page.svelte', { name: 'still' })).body).toContain('hello still');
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
