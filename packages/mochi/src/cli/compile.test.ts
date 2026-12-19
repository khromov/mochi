import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compile, expandAssets, manifestArtifacts, renderEmbeddedApp, renderStandaloneEntry } from './compile';
import { featureDefines, parseCompileFeatures } from './compileFeatures';
import type { MochiManifest } from '../types';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');

const manifest = {
  version: 5,
  assetPrefix: '/_mochi',
  minifier: 'bun',
  bootstrapUrl: null,
  componentEntryUrls: {},
  cssFileUrls: {},
  clientFiles: { '/_mochi/client/a.js': 'svelte-client/a.js', '/_mochi/css/b.css': 'svelte-css/b.css' },
  components: {
    'src/Home.svelte': { ssrModule: 'svelte-compile/Home-x.server.js', hydratables: [], cssComponents: [] },
    'src/Other.svelte': { ssrModule: 'svelte-compile/Other-y.server.js', hydratables: [], cssComponents: [] },
  },
  stats: { outputs: [{ name: 'a.js', size: 1, inputs: [], imports: [] }] },
  fontAssets: { '/_mochi/fonts/f.woff2': { diskPath: 'fonts/f.woff2', contentType: 'font/woff2' } },
  localImageAssets: { '/_mochi/asset/i.png': { diskPath: 'assets/i.png', contentType: 'image/png', width: 1, height: 1, format: 'png' } },
  serverIslandScript: 'server-island.js',
} as unknown as MochiManifest;

let root: string;

beforeEach(() => {
  root = mkdtempSync(path.join(PKG_ROOT, '.mochi-compile-unit-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('manifestArtifacts', () => {
  test('groups every artifact the runtime opens by how the binary embeds it', () => {
    expect(manifestArtifacts(manifest)).toEqual({
      ssrModules: ['svelte-compile/Home-x.server.js', 'svelte-compile/Other-y.server.js'],
      text: ['server-island.js', 'svelte-client/a.js', 'svelte-css/b.css'],
      files: ['assets/i.png', 'fonts/f.woff2'],
    });
  });
});

describe('renderStandaloneEntry', () => {
  const render = (overrides: Partial<Parameters<typeof renderStandaloneEntry>[0]> = {}) =>
    renderStandaloneEntry({
      manifest,
      outDir: path.join(root, '.mochi'),
      frameworkSrc: path.join(PKG_ROOT, 'src'),
      entry: path.join(root, 'src', 'index.ts'),
      port: 3000,
      ...overrides,
    });

  test('imports every artifact and the entry by a literal specifier', () => {
    const source = render();
    const { imports } = new Bun.Transpiler({ loader: 'js' }).scan(source);
    const specifiers = imports.map((i) => i.path);
    expect(specifiers.filter((s) => s.endsWith('runtime/standalone.ts'))).toHaveLength(1);
    expect(specifiers.filter((s) => !s.endsWith('runtime/standalone.ts')).sort()).toEqual(
      [
        '../src/index.ts',
        './assets/i.png',
        './fonts/f.woff2',
        './server-island.js',
        './svelte-client/a.js',
        './svelte-compile/Home-x.server.js',
        './svelte-compile/Other-y.server.js',
        './svelte-css/b.css',
      ].sort(),
    );
    expect(source).not.toContain('"stats":{');
    expect(source).toContain('port: 3000,');
    expect(source).not.toContain('\\');
  });

  test('refuses an artifact outside the out-dir', () => {
    const escaping = { ...manifest, serverIslandScript: '../elsewhere.js' } as MochiManifest;
    expect(() => render({ manifest: escaping })).toThrow('outside the out-dir');
  });
});

describe('renderEmbeddedApp', () => {
  test('imports each app file relative to the framework module and keeps publicDir', () => {
    const source = renderEmbeddedApp({
      moduleDir: path.join(root, 'node_modules', 'mochi-framework', 'src', 'runtime'),
      projectRoot: root,
      appFiles: ['public/robots.txt'],
      publicDir: 'public',
    });
    const { imports, exports } = new Bun.Transpiler({ loader: 'ts' }).scan(source);
    expect(imports.map((i) => i.path)).toEqual(['../../../../public/robots.txt']);
    expect(exports).toEqual(['EMBEDDED_APP']);
    expect(source).toContain('"public/robots.txt": a0,');
    expect(source).toContain('publicDir: "public",');
  });
});

describe('expandAssets', () => {
  test('expands directories into their files, project-relative and sorted', async () => {
    mkdirSync(path.join(root, 'content', 'posts'), { recursive: true });
    writeFileSync(path.join(root, 'content', 'posts', 'b.md'), 'b');
    writeFileSync(path.join(root, 'content', 'posts', 'a.md'), 'a');
    writeFileSync(path.join(root, 'note.txt'), 'n');
    expect(await expandAssets(['content', './note.txt'], root)).toEqual(['content/posts/a.md', 'content/posts/b.md', 'note.txt']);
  });

  test('refuses paths outside the project and missing ones', async () => {
    await expect(expandAssets(['../outside'], root)).rejects.toThrow('outside the project');
    await expect(expandAssets(['nope'], root)).rejects.toThrow('does not exist');
  });
});

describe('compile options', () => {
  test('--aot with --bytecode is refused before Bun is asked', async () => {
    await expect(compile({ entry: 'x.ts', outDir: root, aot: true, bytecode: true, publicDir: null })).rejects.toThrow('--aot and --bytecode cannot be combined');
  });

  test('a missing build is reported', async () => {
    await expect(compile({ entry: 'x.ts', outDir: path.join(root, 'none'), publicDir: null })).rejects.toThrow('No production build');
  });
});

describe('compile features', () => {
  test('parses known features and rejects typos', () => {
    expect(parseCompileFeatures(['email', 'queues', 'email'], 'test')).toEqual(['email', 'queues']);
    expect(() => parseCompileFeatures(['mail'], 'test')).toThrow('Unknown feature "mail"');
  });

  test('each feature becomes a process.env define', () => {
    expect(featureDefines(['queues', 'email'])).toEqual({ 'process.env.MOCHI_EXCLUDE_QUEUES': '"1"', 'process.env.MOCHI_EXCLUDE_EMAIL': '"1"' });
  });
});
