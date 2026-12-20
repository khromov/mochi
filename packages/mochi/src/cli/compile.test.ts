import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bunOutfile, compile, compilePlugin, expandAssets, manifestArtifacts, renderEmbeddedApp, renderStandaloneEntry, resolveOutfile, specifierFrom } from './compile';
import { js } from './jsTemplate';
import { logger } from '../utils/log';
import { relForDisplay } from '../utils';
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
    expect(source).toContain('["public/robots.txt"]: a0,');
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

  test('each feature becomes a global define', () => {
    expect(featureDefines(['queues', 'email'])).toEqual({ MOCHI_EXCLUDE_QUEUES: 'true', MOCHI_EXCLUDE_EMAIL: 'true' });
  });
});

describe('specifierFrom', () => {
  test('keeps a target on another Windows drive absolute, as a literal Bun can scan', () => {
    const specifier = specifierFrom('Q:\\proj\\.mochi', 'C:\\mochi\\src\\runtime\\standalone.ts', path.win32);
    expect(specifier).toBe('C:/mochi/src/runtime/standalone.ts');
    expect(specifier).not.toContain('./C:');
    const { imports } = new Bun.Transpiler({ loader: 'js' }).scan(js`import { runStandalone } from ${specifier};`.source);
    expect(imports.map((i) => i.path)).toEqual(['C:/mochi/src/runtime/standalone.ts']);
  });

  test('makes a target on the same drive relative', () => {
    expect(specifierFrom('C:\\proj\\.mochi', 'C:\\proj\\src\\index.ts', path.win32)).toBe('../src/index.ts');
    expect(specifierFrom('C:\\proj\\.mochi', 'C:\\proj\\.mochi\\server-island.js', path.win32)).toBe('./server-island.js');
    expect(specifierFrom('/proj/.mochi', '/proj/src/index.ts', path.posix)).toBe('../src/index.ts');
    expect(specifierFrom('/proj', '/proj/.hidden/a.txt', path.posix)).toBe('./.hidden/a.txt');
  });
});

describe('resolveOutfile', () => {
  test('adds .exe for a Windows target unless the name already ends in it, in any case', () => {
    expect(resolveOutfile(undefined, root, true)).toBe(path.join(root, 'server.exe'));
    expect(resolveOutfile(path.join(root, 'server'), root, true)).toBe(path.join(root, 'server.exe'));
    expect(resolveOutfile(path.join(root, 'Server.EXE'), root, true)).toBe(path.join(root, 'Server.EXE'));
    expect(resolveOutfile(path.join(root, 'server.exe'), root, true)).toBe(path.join(root, 'server.exe'));
  });

  test('hands Bun the one spelling it does not append .exe to', () => {
    expect(bunOutfile(path.join(root, 'Server.EXE'), true)).toBe(path.join(root, 'Server.exe'));
    expect(bunOutfile(path.join(root, 'server.exe'), true)).toBe(path.join(root, 'server.exe'));
    expect(bunOutfile(path.join(root, 'server'), false)).toBe(path.join(root, 'server'));
  });

  test('leaves the name alone for other targets', () => {
    expect(resolveOutfile(undefined, root, false)).toBe(path.join(root, 'server'));
    expect(resolveOutfile(path.join(root, 'server'), root, false)).toBe(path.join(root, 'server'));
  });
});

describe('compilePlugin', () => {
  const write = (rel: string, source: string) => {
    const file = path.join(root, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, source);
  };

  test.each([
    ['bytecode', '/$bunfs/root'],
    ['--aot', null],
  ])('%s: warns once about a module outside the project that reads its own location', async (_mode, binaryRoot) => {
    write('shared/located.ts', "export const page = Bun.file(new URL('./page.html', import.meta.url));");
    write('shared/plain.ts', '// Not a read beside import.meta.url.\nexport const plain = 1;');
    write('framework/src/runtime.ts', 'export const frameworkDir = import.meta.dir;');
    write('app/node_modules/dep/package.json', JSON.stringify({ name: 'dep', type: 'module', main: 'index.js' }));
    write('app/node_modules/dep/index.js', 'export const depDir = import.meta.dirname;');
    write('node_modules/hoisted/package.json', JSON.stringify({ name: 'hoisted', type: 'module', main: 'index.js' }));
    write('node_modules/hoisted/index.js', 'export const hoistedUrl = import.meta.url;');
    write('app/src/local.ts', "export { page } from '../../shared/located.ts';\nexport const localPath = import.meta.path;");
    write(
      'app/src/index.ts',
      [
        "import { page } from '../../shared/located.ts';",
        "import { plain } from '../../shared/plain.ts';",
        "import { frameworkDir } from '../../framework/src/runtime.ts';",
        "import { depDir } from 'dep';",
        "import { hoistedUrl } from 'hoisted';",
        "import { localPath } from './local.ts';",
        'console.log(page, plain, frameworkDir, depDir, hoistedUrl, localPath);',
      ].join('\n'),
    );
    const app = path.join(root, 'app');
    const plugin = compilePlugin({
      projectRoot: app,
      outDir: path.join(app, '.mochi'),
      frameworkSrc: path.join(root, 'framework', 'src'),
      embedded: new Set(),
      root: binaryRoot,
      windows: false,
    });
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const build = () => Bun.build({ entrypoints: [path.join(app, 'src', 'index.ts')], root: app, target: 'bun', plugins: [plugin], throw: false });
      const result = await build();
      expect(result.success).toBe(true);
      expect(await build()).toHaveProperty('success', true);
      const messages = warn.mock.calls.map((call) => String(call[0]));
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain(`${relForDisplay(path.join(root, 'shared', 'located.ts'))} is outside the project`);
      expect(messages[0]).not.toContain('\\');
      expect((await result.outputs[0]!.text()).includes('/$bunfs/root/src/local.ts')).toBe(binaryRoot !== null);
    } finally {
      warn.mockRestore();
    }
  });
});
