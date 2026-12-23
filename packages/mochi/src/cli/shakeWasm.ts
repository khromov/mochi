import { relForDisplay } from '../utils';

// Bits of `ws_shake`'s flags argument, from wasmshake's `src/wasm_api/wasm_entry.odin`. Only passes that preserve
// behaviour for every input are on; its profile-guided ones replace functions a sample run missed with traps.
const SHAKE_FLAGS =
  (1 << 0) | // prune table entries no live call_indirect signature can reach
  (1 << 2) | // trim zero runs from data segments
  (1 << 7) | // strip custom sections
  (1 << 9) | // fold identical functions
  (1 << 11) | // fail on an unknown export
  (1 << 14) | // peephole optimizer
  (1 << 15); // reorder functions

interface WasmshakeEngine {
  memory: WebAssembly.Memory;
  ws_alloc_in(length: number): number;
  ws_alloc_exports(length: number): number;
  ws_shake(inputLength: number, exportsLength: number, flags: number): number;
  ws_out_ptr(): number;
  ws_out_len(): number;
}

/**
 * Experimental: tree-shake `wasm` with a `wasmshake.wasm` engine, dropping `unusedExports` and what only they reach.
 * The engine runs without its npm package: its one import is a log callback, so it can't touch files or the network.
 */
export async function shakeWasm(enginePath: string, wasm: Uint8Array<ArrayBuffer>, unusedExports: string[] = []): Promise<Uint8Array<ArrayBuffer>> {
  const { instance } = await WebAssembly.instantiate(await Bun.file(enginePath).arrayBuffer(), { odin_env: { write: () => {} } });
  const engine = instance.exports as unknown as WasmshakeEngine;
  const kept = WebAssembly.Module.exports(new WebAssembly.Module(wasm))
    .map((e) => e.name)
    .filter((name) => !unusedExports.includes(name));
  const names = new TextEncoder().encode(kept.join(','));
  // Each allocation can grow the engine's memory and detach the previous buffer, so the view is taken after it.
  const input = engine.ws_alloc_in(wasm.length);
  new Uint8Array(engine.memory.buffer, input, wasm.length).set(wasm);
  const list = engine.ws_alloc_exports(names.length);
  new Uint8Array(engine.memory.buffer, list, names.length).set(names);

  const status = engine.ws_shake(wasm.length, names.length, SHAKE_FLAGS);
  if (status !== 0) {
    throw new Error(`[mochi:compile] wasmshake (${relForDisplay(enginePath)}) failed with code ${status}.`);
  }
  const shaken = new Uint8Array(engine.memory.buffer, engine.ws_out_ptr(), engine.ws_out_len()).slice();
  if (!WebAssembly.validate(shaken)) {
    throw new Error(`[mochi:compile] wasmshake (${relForDisplay(enginePath)}) produced an invalid module.`);
  }
  return shaken;
}

/** Exports of `@css-inline/css-inline-wasm` that `email/render.ts` never calls. */
export const UNUSED_CSS_INLINE_EXPORTS = ['inlineFragment', 'version'];
