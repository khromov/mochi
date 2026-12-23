import path from 'node:path';
import { UNUSED_CSS_INLINE_EXPORTS, shakeWasm } from '../../src/cli/shakeWasm';

const PINNED_COMMIT = '54c1deaa14e05fc937713dc7eac9b37c375a5e09';
const ENGINE_URL = `https://raw.githubusercontent.com/sudo-kw/wasmshake/${PINNED_COMMIT}/packages/wasmshake-plugin/wasmshake.wasm`;
const ENGINE_SHA256 = 'c7db875f040ca2886b9267ae4b458571334abdc12ddc7bb045a240b7d3544f0a';

const NODE_MODULES = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules');

export interface WasmModule {
  name: string;
  /** Path under `node_modules`; a `.js` file carries the module as base64. */
  file: string;
  unusedExports?: string[];
}

// Exports `subset-font` never calls; the table export goes too, which lets the engine treat the table as private.
const UNUSED_HB_SUBSET_EXPORTS = [
  '__indirect_function_table',
  '_emscripten_stack_restore',
  '_initialize',
  'emscripten_stack_get_current',
  'hb_face_get_empty',
  'hb_set_create',
  'hb_set_del',
  'hb_set_destroy',
  'hb_set_union',
  'hb_subset_input_get_user_data',
  'hb_subset_input_glyph_set',
  'hb_subset_input_keep_everything',
  'hb_subset_input_pin_all_axes_to_default',
  'hb_subset_input_pin_axis_to_default',
  'hb_subset_input_reference',
  'hb_subset_input_set_user_data',
  'hb_subset_preprocess',
];

/** Every module Mochi instantiates. The wawoff2 ones keep all exports, since Emscripten's glue binds each by name. */
export const LOADED_MODULES: WasmModule[] = [
  { name: 'css-inline', file: '@css-inline/css-inline-wasm/index_bg.wasm', unusedExports: UNUSED_CSS_INLINE_EXPORTS },
  { name: 'hb-subset', file: 'harfbuzzjs/hb-subset.wasm', unusedExports: UNUSED_HB_SUBSET_EXPORTS },
  { name: 'wawoff2 compress', file: 'wawoff2/build/compress_binding.js' },
  { name: 'wawoff2 decompress', file: 'wawoff2/build/decompress_binding.js' },
];

export async function readModule(module: WasmModule): Promise<Uint8Array<ArrayBuffer>> {
  const source = Bun.file(path.join(NODE_MODULES, module.file));
  if (!module.file.endsWith('.js')) {
    return source.bytes();
  }
  const base64 = /AGFzbQ[A-Za-z0-9+/=]*/.exec(await source.text())?.[0];
  if (!base64) {
    throw new Error(`No embedded WebAssembly found in ${module.file}`);
  }
  return new Uint8Array(Buffer.from(base64, 'base64'));
}

/** `MOCHI_WASMSHAKE`, or the pinned engine downloaded next to `dir`'s other output. */
export async function resolveEngine(dir: string): Promise<string> {
  if (process.env.MOCHI_WASMSHAKE) {
    return process.env.MOCHI_WASMSHAKE;
  }
  const response = await fetch(ENGINE_URL);
  if (!response.ok) {
    throw new Error(`Downloading ${ENGINE_URL} failed with ${response.status}`);
  }
  const bytes = await response.bytes();
  const digest = new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  if (digest !== ENGINE_SHA256) {
    throw new Error(`${ENGINE_URL} has sha256 ${digest}, expected ${ENGINE_SHA256}`);
  }
  const file = path.join(dir, 'wasmshake.wasm');
  await Bun.write(file, bytes);
  return file;
}

export async function shakeModule(engine: string, module: WasmModule): Promise<{ original: Uint8Array<ArrayBuffer>; shaken: Uint8Array<ArrayBuffer> }> {
  const original = await readModule(module);
  return { original, shaken: await shakeWasm(engine, original, module.unusedExports) };
}
