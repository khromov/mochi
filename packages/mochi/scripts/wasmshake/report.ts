// Shakes every WebAssembly module Mochi loads, prints before/after sizes as Markdown, and checks that the shaken modules
// answer like the originals: `bun packages/mochi/scripts/wasmshake/report.ts`.
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { LOADED_MODULES, resolveEngine, shakeModule } from './modules';

const COLUMNS = [
  { label: 'raw', size: (b: Uint8Array) => b.length },
  { label: 'gzip -9', size: (b: Uint8Array) => gzipSync(b, { level: 9 }).length },
  { label: 'brotli 11', size: (b: Uint8Array) => brotliCompressSync(b).length },
];

function cell(before: number, after: number): string {
  const delta = after - before;
  const sign = delta > 0 ? '+' : '';
  return `${before} → ${after} (${sign}${delta}, ${sign}${((delta / before) * 100).toFixed(2)}%)`;
}

async function runCases(args: string[], env: Record<string, string> = {}): Promise<Record<string, string>> {
  const proc = Bun.spawn([process.execPath, ...args, path.join(import.meta.dir, 'cases.ts')], { env: { ...process.env, ...env }, stderr: 'inherit' });
  const out = await new Response(proc.stdout).text();
  if ((await proc.exited) !== 0) {
    throw new Error(`cases.ts exited with ${proc.exitCode}`);
  }
  return JSON.parse(out) as Record<string, string>;
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'mochi-wasmshake-'));
try {
  const engine = await resolveEngine(dir);
  const totals = COLUMNS.map(() => ({ before: 0, after: 0 }));
  console.log(`| module | ${COLUMNS.map((c) => c.label).join(' | ')} |\n| --- | ${COLUMNS.map(() => '---').join(' | ')} |`);
  for (const module of LOADED_MODULES) {
    const { original, shaken } = await shakeModule(engine, module);
    const cells = COLUMNS.map(({ size }, i) => {
      const [before, after] = [size(original), size(shaken)];
      totals[i]!.before += before;
      totals[i]!.after += after;
      return cell(before, after);
    });
    console.log(`| ${module.name} | ${cells.join(' | ')} |`);
  }
  console.log(`| **total** | ${totals.map((t) => cell(t.before, t.after)).join(' | ')} |\n`);

  const log = path.join(dir, 'swaps.log');
  const [expected, actual] = await Promise.all([runCases([]), runCases(['--preload', path.join(import.meta.dir, 'preload.ts')], { MOCHI_WASMSHAKE: engine, WASMSHAKE_LOG: log })]);
  const names = Object.keys(expected);
  const different = names.filter((name) => expected[name] !== actual[name]);
  const swaps = new Set((await Bun.file(log).text()).trim().split('\n'));
  const notSwapped = LOADED_MODULES.filter((m) => !swaps.has(`shaken ${m.name}`));
  const threw = names.filter((name) => expected[name]!.startsWith('threw')).length;
  console.log(`${names.length - different.length} of ${names.length} cases identical (${threw} throw the same error on both sides).`);
  if (different.length > 0 || notSwapped.length > 0) {
    console.error(`Different: ${different.join(', ') || 'none'}. Never loaded shaken: ${notSwapped.map((m) => m.name).join(', ') || 'none'}.`);
    process.exitCode = 1;
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}
