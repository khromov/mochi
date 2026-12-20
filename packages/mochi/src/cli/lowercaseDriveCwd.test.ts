// Windows keeps a cwd typed as `c:\github\…` while Bun and `import.meta` report `C:\GitHub\…`, which failed `mochi-framework
// build` ("Svelte SSR build produced no output for …DefaultError.svelte") and loaded a second Svelte under `Mochi.serve()`.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { MochiManifest } from '../types';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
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

// Bypasses the CLI, so `Mochi.serve()` has to move to the real cwd itself before the framework's `C:\…` error page, its
// BackLink island and the user's islands compile against it.
const SERVE_CHECK = `import { Mochi } from 'mochi-framework';

const server = await Mochi.serve({ port: 0, development: true, debugBar: false, liveReload: false, routes: { '/': Mochi.page('./src/Page.svelte') } });
const get = async (p) => {
  const res = await fetch(new URL(p, server.url));
  return { status: res.status, html: await res.text() };
};
console.log('RESULT ' + JSON.stringify({ cwd: process.cwd(), home: await get('/'), missing: await get('/missing') }));
server.stop(true);
process.exit(0);
`;

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, RM_OPTS);
  }
});

/** Writes the app under the package (its SSR modules resolve `node_modules` from there) and returns its root typed in lowercase. */
function lowercaseCwdApp(): string {
  const root = realpathSync.native(mkdtempSync(path.join(PKG_ROOT, '.mochi-lowercase-drive-')));
  roots.push(root);
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'index.ts'), ENTRY);
  writeFileSync(path.join(root, 'src', 'Page.svelte'), PAGE);
  writeFileSync(path.join(root, 'src', 'Counter.svelte'), COUNTER);
  writeFileSync(path.join(root, 'svelte.config.js'), 'export default {};\n');
  const lowered = root.toLowerCase();
  expect(lowered).not.toBe(root);
  return lowered;
}

async function run(cmd: string[], cwd: string): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe' });
  const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { exitCode, stdout, stderr };
}

describe.skipIf(process.platform !== 'win32')('a working directory typed in lowercase (Windows)', () => {
  test('mochi-framework build succeeds and attributes the framework error page its island and CSS', async () => {
    const cwd = lowercaseCwdApp();
    const result = await run([process.execPath, CLI, 'build'], cwd);
    expect(result.exitCode, result.stderr || result.stdout).toBe(0);

    const manifest = (await Bun.file(path.join(cwd, '.mochi', 'manifest.json')).json()) as MochiManifest;
    expect(Object.keys(manifest.components)).toContain('src/Page.svelte');
    const errorPage = manifest.components['$mochi/templates/DefaultError.svelte'];
    expect(errorPage?.hydratables.map((h) => h.displayName)).toEqual(['BackLink']);
    expect(errorPage?.cssComponents).toContain('$mochi/templates/DefaultError.svelte');
    expect(manifest.bootstrapUrl).not.toBeNull();
    expect(Object.keys(manifest.componentEntryUrls).some((name) => name.startsWith('Counter_'))).toBe(true);
  }, 180_000);

  test('Mochi.serve() in development renders the framework error page and user islands without the CLI', async () => {
    const cwd = lowercaseCwdApp();
    writeFileSync(path.join(cwd, 'check.js'), SERVE_CHECK);
    const result = await run([process.execPath, 'check.js'], cwd);
    expect(result.exitCode, result.stderr || result.stdout).toBe(0);
    const line = result.stdout.split('\n').find((l) => l.startsWith('RESULT '));
    expect(line, result.stdout).toBeDefined();
    const {
      cwd: childCwd,
      home,
      missing,
    } = JSON.parse(line!.slice('RESULT '.length)) as { cwd: string; home: { status: number; html: string }; missing: { status: number; html: string } };

    expect(childCwd).toBe(realpathSync.native(cwd));
    expect(missing.status).toBe(404);
    expect(missing.html).toContain('/_mochi/css/DefaultError-');
    expect(missing.html).toContain('component-url="/_mochi/client/_hydrate-BackLink');
    expect(missing.html).toContain('/_mochi/client/HydratableIsland-');
    expect(home.status).toBe(200);
    expect(home.html).toContain('component-url="/_mochi/client/_hydrate-Counter');
    expect(home.html).toContain('/_mochi/css/Counter-');
    // A second copy of Svelte, loaded through the cwd as typed, still emits the island wrapper but fails its SSR.
    expect(home.html).toMatch(/<button[^>]*>0<\/button>/);
    expect(result.stdout + result.stderr).not.toContain('Island SSR error');
  }, 180_000);
});
