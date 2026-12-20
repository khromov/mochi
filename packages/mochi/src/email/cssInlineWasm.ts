// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../css-inline-wasm.d.ts" />

/**
 * Path of the CSS inliner's wasm. `mochi-framework build --compile` swaps this module for one importing a copy inside the
 * out-dir: a workspace hoists the package above the project, and Bun under `--aot` can't open an embedded file from there.
 */
export async function cssInlineWasmPath(): Promise<string> {
  // A literal file import, not `import.meta.resolve()`, so a compiled binary embeds the module.
  return (await import('@css-inline/css-inline-wasm/index_bg.wasm', { with: { type: 'file' } })).default;
}
