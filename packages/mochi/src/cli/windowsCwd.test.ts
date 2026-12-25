// Windows keeps the cwd as typed (`c:\github\…`, a `subst` drive, a junction) while Bun resolves modules to the real
// path, which failed `mochi-framework build` ("Svelte SSR build produced no output") and loaded a second Svelte under
// `Mochi.serve()`, whose islands then failed SSR with `lifecycle_outside_component`.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { MochiManifest } from '../types';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const REPO_ROOT = realpathSync.native(path.join(PKG_ROOT, '..', '..'));
// Spawned through its real path, as the `mochi-framework` bin is once Bun follows the workspace junction.
const CLI = realpathSync.native(path.join(import.meta.dir, 'cli.js'));
const RM_OPTS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;

const ENTRY = `import { Mochi } from 'mochi-framework';

await Mochi.serve({ port: 0, routes: { '/': Mochi.page('./src/Page.svelte') } });
`;

const PAGE = `<script>
  import Counter from './Counter.svelte';
</script>

<h1>page</h1>
<Counter mochi:hydrate />
`;

const COUNTER = `<script>
  let count = $state(0);
</script>

<button onclick={() => count++}>{count}</button>

<style>
  button {
    color: tomato;
  }
</style>
`;

// The public build() never passes through the CLI, and its page is resolved before build() moves to the real cwd.
const BUILD_SCRIPT = `import path from 'node:path';
import { Mochi } from 'mochi-framework';
import { build } from 'mochi-framework/build';

await build({ routes: { '/': Mochi.page(path.resolve('./src/Page.svelte')) } });
`;

// Bypasses the CLI, so `Mochi.serve()` has to move to the real cwd itself; `/early` is resolved before it does.
const SERVE_CHECK = `import path from 'node:path';
import { Mochi } from 'mochi-framework';

const early = path.resolve('./src/Page.svelte');
const routes = { '/': Mochi.page('./src/Page.svelte'), '/early': Mochi.page(early) };
const server = await Mochi.serve({ port: 0, development: process.env.CHECK_DEV === '1', debugBar: false, liveReload: false, routes });
const get = async (p) => {
  const res = await fetch(new URL(p, server.url));
  return { status: res.status, html: await res.text() };
};
console.log('RESULT ' + JSON.stringify({ cwd: process.cwd(), home: await get('/'), early: await get('/early'), missing: await get('/missing') }));
server.stop(true);
process.exit(0);
`;

type Shape = 'case' | 'subst' | 'junction';
type Page = { status: number; html: string };

const cleanups: (() => void)[] = [];

afterAll(() => {
  for (const cleanup of cleanups.reverse()) {
    cleanup();
  }
});

function swapCase(p: string): string {
  return [...p].map((c) => (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase())).join('');
}

function freeDriveLetter(): string {
  for (const letter of 'MNOPQRSTUVWXY') {
    const probe = Bun.spawnSync(['cmd', '/c', `if exist ${letter}:\\ (exit 1) else (exit 0)`]);
    if (probe.exitCode === 0) {
      return letter;
    }
  }
  throw new Error('No free drive letter for subst.');
}

/** The cwd typed as `shape` reaches `root` by; the repo root, not the app, is remapped, so `node_modules` is reached through it too. */
function typedCwd(shape: Shape, root: string): string {
  const rel = path.relative(REPO_ROOT, root);
  if (shape === 'case') {
    const typed = swapCase(root);
    expect(typed.slice(2, REPO_ROOT.length)).not.toBe(REPO_ROOT.slice(2));
    return typed;
  }
  if (shape === 'subst') {
    const drive = `${freeDriveLetter()}:`;
    expect(Bun.spawnSync(['subst', drive, REPO_ROOT]).exitCode).toBe(0);
    cleanups.push(() => {
      Bun.spawnSync(['subst', drive, '/D']);
    });
    return path.join(`${drive}\\`, rel);
  }
  const link = path.join(realpathSync.native(os.tmpdir()), `mochi-junction-${path.basename(root)}`);
  symlinkSync(REPO_ROOT, link, 'junction');
  cleanups.push(() => rmSync(link, { force: true }));
  return path.join(link, rel);
}

/** Writes the app under the package (its SSR modules resolve `node_modules` from there). */
function app(): string {
  const root = realpathSync.native(mkdtempSync(path.join(PKG_ROOT, '.mochi-windows-cwd-')));
  cleanups.push(() => rmSync(root, RM_OPTS));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'index.ts'), ENTRY);
  writeFileSync(path.join(root, 'src', 'Page.svelte'), PAGE);
  writeFileSync(path.join(root, 'src', 'Counter.svelte'), COUNTER);
  writeFileSync(path.join(root, 'svelte.config.js'), 'export default {};\n');
  writeFileSync(path.join(root, 'build.js'), BUILD_SCRIPT);
  writeFileSync(path.join(root, 'check.js'), SERVE_CHECK);
  return root;
}

async function run(cmd: string[], cwd: string, env: Record<string, string> = {}): Promise<{ exitCode: number; output: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, output: stdout + stderr };
}

function expectIslandPage(page: Page): void {
  expect(page.status).toBe(200);
  expect(page.html).toContain('component-url="/_mochi/client/_hydrate-Counter');
  expect(page.html).toContain('/_mochi/css/Counter-');
  // A second copy of Svelte still emits the island wrapper but fails its SSR.
  expect(page.html).toContain('>0</button>');
}

const SHAPES: { shape: Shape; via: string; build: (cwd: string) => Promise<{ exitCode: number; output: string }> }[] = [
  { shape: 'case', via: 'a cwd typed in another case', build: (cwd) => run([process.execPath, CLI, 'build'], cwd) },
  { shape: 'subst', via: 'a subst drive', build: (cwd) => run([process.execPath, 'build.js'], cwd) },
  { shape: 'junction', via: 'a junction', build: (cwd) => run([process.execPath, 'build.js'], cwd) },
];

describe.skipIf(process.platform !== 'win32')('a working directory reached through another path (Windows)', () => {
  test.each(SHAPES)(
    'from $via, the build and Mochi.serve() render islands and pages resolved before the move',
    async ({ shape, build }) => {
      const root = app();
      const cwd = typedCwd(shape, root);

      const built = await build(cwd);
      expect(built.exitCode, built.output).toBe(0);
      expect(built.output).not.toContain('different drive');
      const manifest = (await Bun.file(path.join(root, '.mochi', 'manifest.json')).json()) as MochiManifest;
      expect(Object.keys(manifest.components)).toContain('src/Page.svelte');
      const errorPage = manifest.components['$mochi/templates/DefaultError.svelte'];
      expect(errorPage?.hydratables.map((h) => h.displayName)).toEqual(['BackLink']);
      expect(errorPage?.cssComponents).toContain('$mochi/templates/DefaultError.svelte');
      expect(Object.keys(manifest.componentEntryUrls).some((name) => name.startsWith('Counter_'))).toBe(true);

      for (const development of [true, false]) {
        const result = await run([process.execPath, 'check.js'], cwd, { CHECK_DEV: development ? '1' : '0' });
        expect(result.exitCode, result.output).toBe(0);
        const line = result.output.split('\n').find((l) => l.startsWith('RESULT '));
        expect(line, result.output).toBeDefined();
        const checked = JSON.parse(line!.slice('RESULT '.length)) as { cwd: string; home: Page; early: Page; missing: Page };

        expect(checked.cwd).toBe(root);
        expectIslandPage(checked.home);
        expectIslandPage(checked.early);
        expect(checked.missing.status).toBe(404);
        expect(checked.missing.html).toContain('/_mochi/css/DefaultError-');
        expect(checked.missing.html).toContain('component-url="/_mochi/client/_hydrate-BackLink');
        expect(result.output).not.toContain('Island SSR error');
        expect(result.output).not.toContain('different drive');
        expect(result.output).not.toContain('missing from the prebuilt manifest');
        // Only a move that changes more than case changes what `..` means, so only that one is announced.
        expect(result.output.includes('Moved the working directory')).toBe(shape !== 'case');
      }
    },
    60_000,
  );
});
