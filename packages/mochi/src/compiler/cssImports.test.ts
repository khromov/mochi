import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { RegistryCore } from '../runtime/registryCore';
import type { RegistryCompiler } from './RegistryCompiler';
import { encodeSourcePath } from './manifestPaths';

const FIXTURE_DIR = path.join(import.meta.dir, '..', '__fixtures__', 'css-imports');
const FIXTURE_PAGE = path.join(FIXTURE_DIR, 'Page.svelte');
const FIXTURE_CSS = path.join(FIXTURE_DIR, 'styles.css');
const FIXTURE_MISSING_PAGE = path.join(FIXTURE_DIR, 'MissingPage.svelte');
const FIXTURE_BAD_CSS_PAGE = path.join(FIXTURE_DIR, 'BadCssPage.svelte');

describe('CSS imports — happy path', () => {
  let outDir: string;
  let registry: RegistryCore;
  let compiler: RegistryCompiler;

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-css-import-test-'));
    registry = new RegistryCore({ development: true, outDir });
    await registry.compile(FIXTURE_PAGE);
    compiler = await registry.compiler();
  });

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  test('strips the CSS import from the SSR JS bundle', () => {
    // SSR outputs are hashed, so resolve the on-disk path via the manifest
    // rather than reconstructing it from the source basename.
    const ssrModulePath = compiler.toManifest().components[encodeSourcePath(FIXTURE_PAGE)]!.ssrModule;
    const ssrSource = readFileSync(path.resolve(outDir, ssrModulePath), 'utf8');
    expect(ssrSource).not.toContain('color: red');
    expect(ssrSource).not.toContain('styles.css');
  });

  test('records the CSS path in entryImportedCss for the page', () => {
    const manifest = compiler.toManifest();
    const entryCss = manifest.entryImportedCss?.[encodeSourcePath(FIXTURE_PAGE)];
    expect(entryCss).toBeDefined();
    expect(entryCss).toContain(encodeSourcePath(FIXTURE_CSS));
  });

  test('getClientStats() includes the bundled CSS as an output', () => {
    const stats = registry.getClientStats();
    expect(stats).not.toBeNull();
    const cssOutput = stats?.outputs.find((o) => o.name.startsWith('styles-'));
    expect(cssOutput).toBeDefined();
    expect(cssOutput?.size).toBeGreaterThan(0);
  });

  test('minifies the bundled CSS', () => {
    const cssOutput = registry.getClientStats()?.outputs.find((o) => o.name.startsWith('styles-'));
    expect(cssOutput).toBeDefined();
    const cssText = registry.getClientFile(`/_mochi/import-css/${cssOutput!.name}`);
    expect(cssText).toBeDefined();
    // Minified output drops the source-path banner comment and all indentation.
    expect(cssText).not.toContain('/*');
    expect(cssText).not.toMatch(/\n\s{2,}/);
    expect(cssText!.trim()).toContain('body{color:red}');
  });

  test('renderComponent links the bundled CSS URL', async () => {
    const { requestContext } = await import('../runtime/requestContext');
    const { MochiCookieJar } = await import('../runtime/cookies');
    const ctx = {
      requestId: 'test',
      request: new Request('http://localhost/'),
      url: new URL('http://localhost/'),
      params: {},
      locals: {},
      isWarmup: false,
      cookies: new MochiCookieJar(null),
      islandProps: new Map(),
      getClientAddress: () => null,
    };
    const result = await requestContext.run(ctx, () => registry.renderComponent(FIXTURE_PAGE));
    const cssOutput = registry.getClientStats()?.outputs.find((o) => o.name.startsWith('styles-'));
    expect(cssOutput).toBeDefined();
    const importCssUrls = result.cssUrls.filter((u) => u.includes('/import-css/styles-'));
    expect(importCssUrls).toEqual([`/_mochi/import-css/${cssOutput!.name}`]);
  });

  // Also the idempotence check for the source-path codec: a manifest that
  // survives encode → decode → encode unchanged proves the two halves agree.
  test('manifest round-trip preserves importedCssUrls and entryImportedCss', async () => {
    const manifest = compiler.toManifest();
    const json = JSON.parse(JSON.stringify(manifest));
    const manifestPath = path.join(outDir, 'manifest.json');
    await Bun.write(manifestPath, JSON.stringify(json));
    const restored = await RegistryCore.fromManifest(manifestPath, false);
    const restoredManifest = (await restored.compiler()).toManifest();
    expect(restoredManifest.importedCssUrls).toEqual(manifest.importedCssUrls);
    expect(restoredManifest.entryImportedCss).toEqual(manifest.entryImportedCss);
  });
});

describe('CSS imports — variable-font format() preservation', () => {
  let outDir: string;
  let registry: RegistryCore;
  const FIXTURE_FONT_PAGE = path.join(FIXTURE_DIR, 'FontPage.svelte');

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-css-import-font-'));
    registry = new RegistryCore({ development: true, outDir });
    await registry.compile(FIXTURE_FONT_PAGE);
  });

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  // Bun >=1.4.0's CSS bundler keeps `format('woff2-variations')` quoted; the bare
  // unquoted form `format(woff2-variations)` is invalid CSS and makes the browser
  // silently drop the @font-face src, so guard against a regression back to it.
  test('preserves quoted format() value for woff2-variations', () => {
    const stats = registry.getClientStats();
    const cssOutput = stats?.outputs.find((o) => o.name.startsWith('font-'));
    expect(cssOutput).toBeDefined();
    const cssUrl = `/_mochi/import-css/${cssOutput!.name}`;
    const cssText = registry.getClientFile(cssUrl);
    expect(cssText).toBeDefined();
    // Either quote style is valid CSS — the bare unquoted form is the real bug.
    expect(cssText).toMatch(/\bformat\((['"])woff2-variations\1\)/);
    expect(cssText).not.toMatch(/\bformat\(woff2-variations\)/);
  });
});

describe('CSS imports — error path', () => {
  let outDir: string;
  let registry: RegistryCore;

  beforeAll(() => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-css-import-err-'));
    registry = new RegistryCore({ development: true, outDir });
  });

  afterAll(() => {
    rmSync(outDir, { recursive: true, force: true });
  });

  test('a missing CSS import causes the SSR build to throw', async () => {
    await expect(registry.compile(FIXTURE_MISSING_PAGE)).rejects.toThrow(/Could not resolve.*missing\.css/);
  });

  test('a bundle-failed CSS import is recorded as a css-bundle-failed error', async () => {
    await registry.compile(FIXTURE_BAD_CSS_PAGE);
    const cssErrors = registry.getErrors().filter((e) => e.kind === 'css-bundle-failed');
    expect(cssErrors.length).toBe(1);
    expect(cssErrors[0]!.cssPath).toContain('bad.css');
    expect(cssErrors[0]!.message).toContain('nonexistent-bad-target.css');
  });
});
