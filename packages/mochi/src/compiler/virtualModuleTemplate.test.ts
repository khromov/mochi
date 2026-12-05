import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { renderMochiEnvClient, renderMochiEnvServer } from './virtualModuleTemplate';
import { clientBuildDefine, registerEsmEnvStrip, registerMochiEnvClient, registerSvelteModuleLoader } from './clientBuildLoaders';
import { serverOnlyModuleGuard } from './serverOnlyModuleGuard';
import { officialBackend } from './svelteCompilerBackend';
import { CACHE_TABLE, CAPTCHA_NONCES_TABLE, INTERNAL_MIGRATIONS } from '../migrations/internal';

const outDir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-virtual-env-'));

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

describe('rendered virtual module bodies', () => {
  test('bake isDev as a literal, not a reference', () => {
    expect(renderMochiEnvServer(true)).toContain('export const isDev = true');
    expect(renderMochiEnvServer(false)).toContain('export const isDev = false');
    expect(renderMochiEnvServer(true)).not.toContain('__MOCHI_DEV__');
  });

  test('mirror the render target per build', () => {
    expect(renderMochiEnvServer(false)).toContain('export const isServer = true; export const isBrowser = false;');
    expect(renderMochiEnvClient(false, 'cookies.ts', 'enhance.ts')).toContain('export const isServer = false; export const isBrowser = true;');
  });
});

describe('virtual module exports track the package', () => {
  // Names only the virtual module provides: request-scoped proxies, devalue, and helpers for framework components or the preprocessor.
  const VIRTUAL_ONLY = ['DEV', 'cachedImageDimensions', 'cookies', 'devWarn', 'emitIslandProps', 'locals', 'markRenderedCss', 'params', 'parse', 'stringify', 'url'];
  const exportNames = (code: string) => new Bun.Transpiler({ loader: 'ts' }).scan(code).exports.sort();
  const server = exportNames(renderMochiEnvServer(false));
  const client = exportNames(renderMochiEnvClient(false, 'cookies.ts', 'enhance.ts'));

  test('server and client export the same names', () => {
    expect(client).toEqual(server);
  });

  // A rename in index.ts leaves the old name here, and the build reports the new one as a missing export of mochi-env.
  test('every name is a package export or virtual-only', async () => {
    const pkg = exportNames(await Bun.file(path.join(import.meta.dir, '..', 'index.ts')).text());
    expect(server.filter((name) => !pkg.includes(name) && !VIRTUAL_ONLY.includes(name))).toEqual([]);
  });
});

// The reason the virtual module exists: a client bundle must not fall through to the real utils/env.ts.
describe('client bundles resolve the virtual module, not utils/env.ts', () => {
  async function buildProbe(name: string, development: boolean, source: string): Promise<string> {
    const entry = path.join(outDir, `${name}.ts`);
    await Bun.write(entry, source);
    // Same plugin order and define as the island build, so a new plugin claiming `mochi-framework` first is caught.
    const result = await Bun.build({
      entrypoints: [entry],
      plugins: [
        serverOnlyModuleGuard,
        {
          name: 'svelte-client',
          setup(build) {
            registerMochiEnvClient(build, development);
            registerEsmEnvStrip(build);
            registerSvelteModuleLoader(build, officialBackend, { generate: 'client', dev: development });
          },
        },
      ],
      target: 'browser',
      define: clientBuildDefine(development),
      throw: false,
    });
    expect(result.success).toBe(true);
    return result.outputs[0]!.text();
  }

  const probe = `import { isBrowser, isDev, isServer } from 'mochi-framework';\nglobalThis.__probe = [isDev, isServer, isBrowser];\n`;

  test('isDev carries the build mode into the bundle', async () => {
    expect(await buildProbe('dev', true, probe)).toContain('var isDev = true');
    expect(await buildProbe('prod', false, probe)).toContain('var isDev = false');
  });

  test('the render target flips to the browser', async () => {
    const out = await buildProbe('target', false, probe);
    expect(out).toContain('var isServer = false');
    expect(out).toContain('var isBrowser = true');
  });

  test('client bundles stub SqliteStorage and PostgresStorage without pulling server modules', async () => {
    const out = await buildProbe(
      'sql-cache-stubs',
      false,
      `import { SqliteStorage, PostgresStorage } from 'mochi-framework';\nglobalThis.__sqlCacheStubs = [SqliteStorage, PostgresStorage];\n`,
    );
    expect(out).toContain('SqliteStorage');
    expect(out).toContain('PostgresStorage');
    // Taken from the server modules themselves, so these cannot go stale and pass for nothing.
    expect(INTERNAL_MIGRATIONS.sqlite[0]!.contents).toContain(CACHE_TABLE);
    expect(out).not.toContain(CACHE_TABLE);
    expect(out).not.toContain(CAPTCHA_NONCES_TABLE);
  });
});
