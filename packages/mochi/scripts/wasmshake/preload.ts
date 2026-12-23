// Preload that makes a process run the shaken copy of each module Mochi loads, so the existing suites test it unchanged:
//   MOCHI_WASMSHAKE=/abs/wasmshake.wasm BUN_OPTIONS="--preload=/abs/preload.ts" bun test <file>
// WASMSHAKE_LOG names a file that gets one line per module instantiated, which shows the swap happened.
import { appendFileSync } from 'node:fs';
import { LOADED_MODULES, shakeModule } from './modules';

const engine = process.env.MOCHI_WASMSHAKE;
if (!engine) {
  throw new Error('Set MOCHI_WASMSHAKE to a wasmshake.wasm engine.');
}
const digest = (bytes: Uint8Array) => Bun.hash(bytes).toString();
const shakenByDigest = new Map<string, { name: string; shaken: Uint8Array<ArrayBuffer> }>();
for (const module of LOADED_MODULES) {
  const { original, shaken } = await shakeModule(engine, module);
  shakenByDigest.set(digest(original), { name: module.name, shaken });
}

const instantiate = WebAssembly.instantiate as (source: unknown, imports?: WebAssembly.Imports) => Promise<unknown>;
const swapped = (source: unknown, imports?: WebAssembly.Imports) => {
  if (!(source instanceof ArrayBuffer) && !ArrayBuffer.isView(source)) {
    return instantiate(source, imports);
  }
  const bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  const match = shakenByDigest.get(digest(bytes));
  if (process.env.WASMSHAKE_LOG) {
    appendFileSync(process.env.WASMSHAKE_LOG, `${match ? `shaken ${match.name}` : `unknown module of ${bytes.length} bytes`}\n`);
  }
  return instantiate(match?.shaken ?? source, imports);
};
WebAssembly.instantiate = swapped as typeof WebAssembly.instantiate;
