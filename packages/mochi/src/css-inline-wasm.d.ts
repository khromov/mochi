// A `.wasm` import with `type: 'file'` resolves to the file's path, which Bun embeds in a compiled binary; TypeScript has
// no typing for that subpath, so it is pinned here. A *script*, referenced from `email/render.ts`.
declare module '@css-inline/css-inline-wasm/index_bg.wasm' {
  const path: string;
  export default path;
}
