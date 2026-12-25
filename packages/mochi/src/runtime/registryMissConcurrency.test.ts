import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RegistryCore } from './registryCore';
import { build } from '../cli/build';
import { Mochi } from '../Mochi';
import { mochiEvents } from '../events';
import { logger } from '../utils/log';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const ORIGINAL_CWD = process.cwd();
const island = (label: string) => `<script>let n = $state(0);</script>\n<button onclick={() => n++}>${label} {n}</button>\n`;
const page = (name: string) => `<script>import ${name} from './${name}.svelte';</script>\n<${name} mochi:hydrate />\n`;

let root: string;
let manifestPath: string;

beforeAll(async () => {
  root = mkdtempSync(path.join(PKG_ROOT, '.mochi-miss-concurrency-'));
  mkdirSync(path.join(root, 'src'), { recursive: true });
  for (const name of ['Restored', 'IslandA', 'IslandB']) {
    writeFileSync(path.join(root, 'src', `${name}.svelte`), island(name));
  }
  writeFileSync(path.join(root, 'src', 'Page.svelte'), page('Restored'));
  writeFileSync(path.join(root, 'src', 'A.svelte'), page('IslandA'));
  writeFileSync(path.join(root, 'src', 'B.svelte'), page('IslandB'));
  writeFileSync(path.join(root, 'src', 'Again.svelte'), page('Restored'));
  writeFileSync(path.join(root, 'src', 'Late.svelte'), '<p>late</p>\n');
  process.chdir(root);
  const outDir = path.join(root, '.mochi-manifest');
  await build({ routes: { '/': Mochi.page('./src/Page.svelte') }, outDir, publicDir: './public', resources: false });
  manifestPath = path.join(outDir, 'manifest.json');
});

afterAll(() => {
  process.chdir(ORIGINAL_CWD);
  rmSync(root, { recursive: true, force: true });
});

/** The island script URL a render points the browser at, and whether the registry serves it. */
async function islandScript(registry: RegistryCore, file: string): Promise<{ url: string; served: boolean }> {
  const { body } = await registry.renderComponent(file);
  const url = /component-url="([^"]*)"/.exec(body)?.[1] ?? '';
  return { url, served: url !== '' && registry.getClientFile(url) !== undefined };
}

describe('manifest misses', () => {
  test('overlapping misses on two pages with islands both keep their island', async () => {
    const registry = await RegistryCore.fromManifest(manifestPath);
    const realBuild = Bun.build;
    let stalled = false;
    // Holds back the first client build so, unserialised, its older island set would land last and replace the other's.
    const spy = spyOn(Bun, 'build').mockImplementation(async (config) => {
      const result = await realBuild(config);
      if (config.target === 'browser' && !stalled) {
        stalled = true;
        await Bun.sleep(1500);
      }
      return result;
    });
    try {
      await Promise.all([registry.compile('./src/A.svelte'), registry.compile('./src/B.svelte')]);
    } finally {
      spy.mockRestore();
    }
    expect(stalled).toBe(true);
    expect(await islandScript(registry, './src/A.svelte')).toMatchObject({ served: true });
    expect(await islandScript(registry, './src/B.svelte')).toMatchObject({ served: true });
    expect(await islandScript(registry, './src/Page.svelte')).toMatchObject({ served: true });
  });

  test('overlapping misses on one file compile it once and warn once', async () => {
    const registry = await RegistryCore.fromManifest(manifestPath);
    const late = path.join(root, 'src', 'Late.svelte');
    const starts: string[] = [];
    const onStart = ({ path: p }: { path: string }) => starts.push(p);
    mochiEvents.on('compile:start', onStart);
    const warn = spyOn(logger, 'warn');
    try {
      await Promise.all([registry.compile('./src/Late.svelte'), registry.compile(late), registry.renderComponent('./src/Late.svelte')]);
      expect(starts.filter((p) => p === late)).toHaveLength(1);
      expect(warn.mock.calls.filter(([message]) => String(message).includes('missing from the prebuilt manifest'))).toHaveLength(1);
    } finally {
      mochiEvents.off('compile:start', onStart);
      warn.mockRestore();
    }
  });

  test('a miss that adds an island keeps every restored client file served', async () => {
    const registry = await RegistryCore.fromManifest(manifestPath);
    const restored = [...registry.getClientFiles().keys()];
    const before = await islandScript(registry, './src/Page.svelte');
    expect(before.served).toBe(true);

    await registry.compile('./src/A.svelte');

    expect(restored.filter((url) => registry.getClientFile(url) === undefined)).toEqual([]);
    expect(await islandScript(registry, './src/A.svelte')).toMatchObject({ served: true });
    expect(await islandScript(registry, './src/Page.svelte')).toMatchObject({ served: true });
  });

  test('a miss whose islands are all in the manifest reuses the restored client bundle', async () => {
    const registry = await RegistryCore.fromManifest(manifestPath);
    const restoredUrl = (await islandScript(registry, './src/Page.svelte')).url;
    let bundles = 0;
    const onBundle = () => bundles++;
    mochiEvents.on('client-bundle:complete', onBundle);
    try {
      await registry.compile('./src/Again.svelte');
    } finally {
      mochiEvents.off('client-bundle:complete', onBundle);
    }
    expect(bundles).toBe(0);
    expect(await islandScript(registry, './src/Again.svelte')).toEqual({ url: restoredUrl, served: true });
  });
});
