// TEMPORARY: Windows-only facts for the PR #460 review; removed before merge.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const CLI = realpathSync.native(path.join(import.meta.dir, 'cli.js'));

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

const FACTS = `import fs from 'node:fs';
import path from 'node:path';
import { dir } from './src/dir.js';
const cwd = process.cwd();
const tryit = (f) => { try { return f(); } catch (e) { return 'ERR ' + e.code + ' ' + String(e.message).slice(0, 160); } };
const rpn = tryit(() => fs.realpathSync.native(cwd));
let cmdCd = null;
if (typeof rpn === 'string' && rpn.startsWith('\\\\\\\\')) {
  const p = Bun.spawnSync(['cmd', '/c', 'cd'], { cwd: rpn });
  cmdCd = p.stdout.toString().trim() + ' | ' + p.stderr.toString().trim();
}
console.log('FACTS ' + JSON.stringify({
  cwd, rp: tryit(() => fs.realpathSync(cwd)), rpn, dotdot: path.resolve('..'), rooted: path.resolve('/data'),
  entryDir: import.meta.dir, moduleDir: dir,
  svelte: tryit(() => Bun.resolveSync('svelte', cwd)),
  svelteFromReal: typeof rpn === 'string' ? tryit(() => Bun.resolveSync('svelte', rpn)) : null,
  mochi: tryit(() => Bun.resolveSync('mochi-framework', cwd)),
  cmdCd,
}));
`;

const SERVE = `import { Mochi } from 'mochi-framework';
import path from 'node:path';
const early = path.resolve('./src/Page.svelte');
const earlyCwd = process.cwd();
const server = await Mochi.serve({ port: 0, development: process.env.PROBE_DEV === '1', debugBar: false, liveReload: false, warmup: false,
  routes: { '/': Mochi.page('./src/Page.svelte'), ...(process.env.PROBE_EARLY === '1' ? { '/early': Mochi.page(early) } : {}) } });
const get = async (p) => {
  try {
    const res = await fetch(new URL(p, server.url));
    const html = await res.text();
    return { status: res.status, button: html.includes('>0</button>'), island: html.includes('_hydrate-Counter'), css: html.includes('/_mochi/css/Counter-'),
      errCss: html.includes('/_mochi/css/DefaultError-'), backlink: html.includes('_hydrate-BackLink'), snippet: res.status >= 500 ? html.slice(0, 300) : undefined };
  } catch (e) { return { error: String(e) }; }
};
console.log('RESULT ' + JSON.stringify({ earlyCwd, cwd: process.cwd(), early, home: await get('/'), earlyPage: await get('/early'), missing: await get('/missing') }));
server.stop(true);
process.exit(0);
`;

export type Variant = 'upper' | 'substRepo' | 'junctionRepo';
const REPO = path.join(PKG_ROOT, '..', '..');

const cleanups: (() => void)[] = [];

export function cleanup(): void {
  for (const fn of cleanups.reverse()) {
    try {
      fn();
    } catch {
      // best effort
    }
  }
}

function app(): string {
  const root = realpathSync.native(mkdtempSync(path.join(PKG_ROOT, '.Mochi-Probe-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  mkdirSync(path.join(root, 'src'));
  writeFileSync(path.join(root, 'src', 'Page.svelte'), PAGE);
  writeFileSync(path.join(root, 'src', 'Counter.svelte'), COUNTER);
  writeFileSync(path.join(root, 'src', 'dir.js'), 'export const dir = import.meta.dir;\n');
  writeFileSync(path.join(root, 'svelte.config.js'), 'export default {};\n');
  writeFileSync(path.join(root, 'facts.js'), FACTS);
  writeFileSync(path.join(root, 'serve.js'), SERVE);
  writeFileSync(
    path.join(root, 'src', 'index.ts'),
    "import { Mochi } from 'mochi-framework';\n\nawait Mochi.serve({ port: 0, routes: { '/': Mochi.page('./src/Page.svelte') } });\n",
  );
  return root;
}

function sh(cmd: string[]): string {
  const p = Bun.spawnSync(cmd);
  return `${p.exitCode} ${p.stdout.toString().trim()} ${p.stderr.toString().trim()}`;
}

function freeLetter(taken: string): string {
  for (const l of taken) {
    if (sh(['cmd', '/c', `if exist ${l}:\\ (echo yes) else (echo no)`]).includes('no')) {
      return l;
    }
  }
  throw new Error('no free drive letter');
}

function cwdFor(variant: Variant, root: string, letters: string): { cwd: string; note: string } {
  const rel = path.relative(REPO, root);
  if (variant === 'upper') {
    return { cwd: root.toUpperCase(), note: '' };
  }
  if (variant === 'substRepo') {
    const l = freeLetter(letters);
    const note = sh(['subst', `${l}:`, REPO]);
    cleanups.push(() => sh(['subst', `${l}:`, '/D']));
    return { cwd: `${l}:\\${rel}`, note };
  }
  const link = mkdtempSync(path.join(os.tmpdir(), 'mochi-junction-'));
  rmSync(link, { recursive: true });
  symlinkSync(REPO, link, 'junction');
  cleanups.push(() => rmSync(link, { force: true, recursive: false }));
  return { cwd: path.join(link, rel), note: link };
}

async function run(cmd: string[], cwd: string, env: Record<string, string>) {
  const started = performance.now();
  try {
    const proc = Bun.spawn(cmd, { cwd, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, ...env } });
    const timer = setTimeout(() => proc.kill(), 40_000);
    const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    clearTimeout(timer);
    const out = stdout + stderr;
    const line = (tag: string) =>
      out
        .split('\n')
        .find((l) => l.startsWith(tag))
        ?.slice(tag.length);
    return {
      exitCode,
      ms: Math.round(performance.now() - started),
      facts: line('FACTS ') ? JSON.parse(line('FACTS ')!) : undefined,
      result: line('RESULT ') ? JSON.parse(line('RESULT ')!) : undefined,
      islandSsrError: out.includes('Island SSR error'),
      differentDrive: out.includes('different drive'),
      notInBinary: out.includes('prebuilt manifest'),
      tail: out
        .split('\n')
        .filter((l) => ['error', 'warn', 'fail'].some((w) => l.toLowerCase().includes(w)))
        .slice(0, 6)
        .join(' / ')
        .slice(0, 700),
    };
  } catch (e) {
    return { spawnError: String(e) };
  }
}

async function scenario(variant: Variant, keep: boolean, letters: string) {
  const root = app();
  const { cwd, note } = cwdFor(variant, root, letters);
  const env: Record<string, string> = keep ? { MOCHI_PROBE_KEEP_CWD: '1' } : {};
  const facts = await run([process.execPath, 'facts.js'], cwd, env);
  const dev = await run([process.execPath, 'serve.js'], cwd, { ...env, PROBE_DEV: '1' });
  const devEarly = await run([process.execPath, 'serve.js'], cwd, { ...env, PROBE_DEV: '1', PROBE_EARLY: '1' });
  const build = await run([process.execPath, CLI, 'build'], cwd, env);
  const prod = await run([process.execPath, 'serve.js'], cwd, env);
  const prodEarly = await run([process.execPath, 'serve.js'], cwd, { ...env, PROBE_EARLY: '1' });
  return { variant, keep, root, cwd, note, facts, dev, devEarly, build, prod, prodEarly };
}

export async function probe(variant: Variant): Promise<void> {
  const extra: Record<string, unknown> = {};
  if (variant === 'upper') {
    const root = app();
    const lower = root.toLowerCase();
    extra.lowerRealpath = realpathSync(lower);
    extra.lowerRealpathNative = realpathSync.native(lower);
    let deep = root;
    for (let i = 0; i < 6; i++) {
      deep = path.join(deep, `Segment-${i}-${'x'.repeat(40)}`);
    }
    try {
      mkdirSync(deep, { recursive: true });
      extra.longLen = deep.length;
      extra.longNative = realpathSync.native(deep.toLowerCase()).slice(0, 12);
      extra.longPlain = realpathSync(deep.toLowerCase()).slice(0, 12);
    } catch (e) {
      extra.longError = String(e);
    }
  }
  const letters = ['MN', 'OP'];
  const results = await Promise.all([scenario(variant, true, letters[0]!), scenario(variant, false, letters[1]!)]);
  console.log(`PROBE ${variant} ${JSON.stringify({ extra, results })}`);
}
