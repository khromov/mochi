// Two checkouts of one monorepo at different paths must build byte-identical output. The framework sits outside the
// app's working directory, as in a workspace or a linked package, which is where its absolute path used to leak into
// Svelte's scoped class names and `<svelte:head>` keys.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const FIXTURE = path.join(import.meta.dir, '..', '__fixtures__', 'compile-app');

let workDir: string;

beforeAll(() => {
  workDir = mkdtempSync(path.join(PKG_ROOT, '.mochi-repro-'));
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function checkout(name: string): string {
  const root = path.join(workDir, name);
  const framework = path.join(root, 'framework');
  cpSync(path.join(PKG_ROOT, 'package.json'), path.join(framework, 'package.json'));
  cpSync(path.join(PKG_ROOT, 'src'), path.join(framework, 'src'), {
    recursive: true,
    filter: (src) => !src.endsWith('.test.ts') && !src.includes(`${path.sep}__fixtures__`),
  });
  const app = path.join(root, 'app');
  cpSync(FIXTURE, app, { recursive: true });
  writeFileSync(path.join(app, 'public', 'media.bin'), 'media');
  mkdirSync(path.join(app, 'node_modules'));
  symlinkSync(framework, path.join(app, 'node_modules', 'mochi-framework'), 'junction');
  return app;
}

async function buildIn(app: string): Promise<Map<string, Uint8Array>> {
  const proc = Bun.spawn([process.execPath, path.join(app, 'node_modules', 'mochi-framework', 'src', 'cli', 'cli.js'), 'build'], { cwd: app, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    throw new Error(`build in ${app} exited ${code}:\n${stdout}\n${stderr}`);
  }
  const outDir = path.join(app, '.mochi');
  const files = new Map<string, Uint8Array>();
  for (const rel of readdirSync(outDir, { recursive: true, withFileTypes: true })) {
    if (rel.isFile()) {
      const abs = path.join(rel.parentPath, rel.name);
      files.set(path.relative(outDir, abs).replaceAll('\\', '/'), await Bun.file(abs).bytes());
    }
  }
  return files;
}

test('the same app built in two directories emits identical asset URLs and bytes', async () => {
  const a = await buildIn(checkout('a'));
  const b = await buildIn(checkout('checkout-with-a-longer-name'));

  expect([...b.keys()].sort()).toEqual([...a.keys()].sort());
  for (const [rel, bytes] of a) {
    expect({ rel, same: Buffer.compare(bytes, b.get(rel)!) === 0 }).toEqual({ rel, same: true });
  }
  // Guards against a vacuous pass: the framework's own styled components are what used to differ.
  expect([...a.keys()].some((rel) => rel.startsWith('svelte-css/DefaultError-'))).toBe(true);
  expect([...a.keys()].some((rel) => rel.startsWith('fonts/'))).toBe(true);
}, 120_000);
