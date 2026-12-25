import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { compareVersions } from './checkEnvironment';
import { MIN_COMPILE_BUN_VERSION } from './compileFeatures';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const CLI = path.join(import.meta.dir, 'cli.js');
// A canary has no released Windows runtime to download, so off Windows it can only build for its own platform.
const CROSS_COMPILES = process.platform === 'win32' || !Bun.version_with_sha.includes('-canary');
let root: string | undefined;

afterAll(() => {
  if (root) {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// Cross-compiles off Windows, so every host checks the name Bun really writes rather than its own copy of Bun's rule.
describe.skipIf(!compareVersions(Bun.version, MIN_COMPILE_BUN_VERSION) || !CROSS_COMPILES)('build --compile for a Windows target', () => {
  test('writes --outfile Server.EXE under exactly that name and reports its real size', async () => {
    root = mkdtempSync(path.join(PKG_ROOT, '.mochi-compile-windows-'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(
      path.join(root, 'src', 'index.ts'),
      `import { Mochi } from 'mochi-framework';\n\nawait Mochi.serve({ port: 0, routes: { '/': Mochi.page('./src/Page.svelte') } });\n`,
    );
    writeFileSync(path.join(root, 'src', 'Page.svelte'), '<h1>page</h1>\n');
    writeFileSync(path.join(root, 'svelte.config.js'), 'export default {};\n');

    const proc = Bun.spawn([process.execPath, CLI, 'build', '--compile', '--target', 'bun-windows-x64', '--outfile', path.join('bin', 'Server.EXE')], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    expect(exitCode, stderr || stdout).toBe(0);

    expect(readdirSync(path.join(root, 'bin'))).toEqual(['Server.EXE']);
    expect(statSync(path.join(root, 'bin', 'Server.EXE')).size).toBeGreaterThan(1_000_000);
    const line = (stdout + stderr).split('\n').find((l) => l.includes('compile: '));
    expect(line).toContain('bin/Server.EXE');
    expect(line).toContain(' MB ');
  }, 120_000);
});
