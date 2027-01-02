import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { Subprocess } from 'bun';
import { mergeFindings, renderReport, summarizeTrace, type TargetResult } from './report.ts';
import { APPS, TARGETS, type Target } from './targets.ts';

const PACKAGE_DIR = path.join(import.meta.dir, '..');
const REPO_DIR = path.join(PACKAGE_DIR, '..', '..');
const OUT_DIR = path.join(PACKAGE_DIR, 'out');
const BOOT_TIMEOUT_MS = 120_000;
const EXIT_VIOLATIONS = 2;

const { values: flags, positionals } = parseArgs({
  args: Bun.argv.slice(2),
  allowPositionals: true,
  options: {
    time: { type: 'string', default: '30s' },
    'run-time': { type: 'string', default: '30s' },
    parallelism: { type: 'string', default: '2' },
    'no-sandbox': { type: 'boolean', default: false },
    list: { type: 'boolean', default: false },
  },
});

if (flags.list) {
  for (const target of TARGETS) {
    console.log(`${target.name}\t${target.app} (${target.mode})\t${target.path}\t${target.spec}`);
  }
  process.exit(0);
}

const unknown = positionals.filter((name) => !TARGETS.some((target) => target.name === name));
if (unknown.length > 0) {
  console.error(`Unknown target(s): ${unknown.join(', ')}. Known: ${TARGETS.map((target) => target.name).join(', ')}`);
  process.exit(1);
}
const selected = positionals.length > 0 ? TARGETS.filter((target) => positionals.includes(target.name)) : TARGETS;

// The shim's shebang asks for node; running it with Bun keeps the fuzzer working where node is not installed.
const shim = Bun.which('bombadil', { PATH: [path.join(PACKAGE_DIR, 'node_modules', '.bin'), path.join(REPO_DIR, 'node_modules', '.bin')].join(path.delimiter) });
if (!shim) {
  console.error('bombadil is not installed. Run `bun install` first.');
  process.exit(1);
}
const bombadil = (...args: string[]) => [process.execPath, shim, ...args];

const originOf = (target: Target) => `http://localhost:${APPS[target.app].port}`;

async function isUp(origin: string): Promise<boolean> {
  try {
    return (await fetch(`${origin}/health`, { signal: AbortSignal.timeout(2000) })).ok;
  } catch {
    return false;
  }
}

async function startApp(target: Target): Promise<Subprocess> {
  const app: (typeof APPS)[keyof typeof APPS] & { env?: Record<string, string> } = APPS[target.app];
  const origin = originOf(target);
  if (await isUp(origin)) {
    throw new Error(`${origin} is already serving. Stop that server first: the fuzzer builds and boots its own.`);
  }
  const cwd = path.join(REPO_DIR, app.dir);
  const env = { ...process.env, ...app.env, NODE_ENV: target.mode };
  const log = Bun.file(path.join(OUT_DIR, `${target.app}-${target.mode}.log`));
  if (target.mode === 'production') {
    const build = Bun.spawn(['bun', 'run', 'build'], { cwd, env, stdout: log, stderr: log });
    if ((await build.exited) !== 0) {
      throw new Error(`Building ${app.dir} failed. See ${log.name}`);
    }
  }
  const server = Bun.spawn(['bun', 'src/index.ts'], { cwd, env, stdout: log, stderr: log });
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  while (!(await isUp(origin))) {
    if (server.exitCode !== null || Date.now() > deadline) {
      server.kill();
      throw new Error(`${app.dir} did not come up on ${origin}. See ${log.name}`);
    }
    await Bun.sleep(500);
  }
  return server;
}

async function runTarget(target: Target): Promise<TargetResult> {
  const url = originOf(target) + target.path;
  const result: TargetResult = { target: target.name, url, spec: target.spec, states: 0, findings: [] };
  const targetDir = path.join(OUT_DIR, target.name);
  mkdirSync(targetDir, { recursive: true });
  const log = Bun.file(path.join(targetDir, 'bombadil.log'));
  const args = [
    'browser',
    'fuzz',
    '--headless',
    '--no-screenshots',
    '--parallelism',
    flags.parallelism,
    '--time-limit-fuzz',
    flags.time,
    '--time-limit-run',
    target.runTime ?? flags['run-time'],
  ];
  if (flags['no-sandbox']) {
    args.push('--no-sandbox');
  }
  const fuzz = Bun.spawn(bombadil(...args, '--output-path', path.join(targetDir, 'run.bin'), url, target.spec), { cwd: PACKAGE_DIR, stdout: log, stderr: log });
  const exitCode = await fuzz.exited;
  if (exitCode !== 0 && exitCode !== EXIT_VIOLATIONS) {
    result.error = `bombadil exited with ${exitCode}, see ${path.relative(PACKAGE_DIR, log.name!)}`;
  }

  const perTrace = [];
  for (const file of readdirSync(targetDir).filter((name) => name.endsWith('.bin'))) {
    const trace = Bun.spawn(bombadil('trace', path.join(targetDir, file), '--json'), { stdout: 'pipe', stderr: 'ignore' });
    const summary = summarizeTrace(await new Response(trace.stdout).text(), target.name, path.posix.join('out', target.name, file));
    result.states += summary.states;
    perTrace.push(summary.findings);
  }
  result.findings = mergeFindings(perTrace);
  if (!result.error && exitCode === EXIT_VIOLATIONS && result.findings.length === 0) {
    result.error = 'bombadil reported violations that the traces do not show';
  }
  return result;
}

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

const results: TargetResult[] = [];
let server: Subprocess | undefined;
process.on('exit', () => server?.kill());
process.on('SIGINT', () => process.exit(130));

// One boot per app and mode: targets that share both run back to back against the same server.
const groups = Map.groupBy(selected, (target) => `${target.app}:${target.mode}`);
for (const targets of groups.values()) {
  try {
    server = await startApp(targets[0]!);
    for (const target of targets) {
      console.log(`fuzzing ${target.name}: ${target.spec} against ${originOf(target)}${target.path} for ${flags.time}`);
      const result = await runTarget(target);
      console.log(`  ${result.states} states, ${result.findings.length} finding(s)${result.error ? `, ${result.error}` : ''}`);
      results.push(result);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    for (const target of targets.filter((candidate) => !results.some((result) => result.target === candidate.name))) {
      results.push({ target: target.name, url: originOf(target) + target.path, spec: target.spec, states: 0, findings: [], error: message });
    }
  } finally {
    server?.kill();
    await server?.exited;
    server = undefined;
  }
}

const report = renderReport(results);
await Bun.write(path.join(OUT_DIR, 'REPORT.md'), report);
console.log(`\n${report}`);

if (results.some((result) => result.findings.length > 0)) {
  process.exit(EXIT_VIOLATIONS);
}
process.exit(results.some((result) => result.error) ? 1 : 0);
