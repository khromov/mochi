// Runs the calls Mochi makes into each module over a fixed corpus and prints one digest per case. `report.ts` runs it
// on the original modules and again under `preload.ts`, then compares the two.
import path from 'node:path';
import subsetFont from 'subset-font';
import { inline, initWasm } from '@css-inline/css-inline-wasm';

const NODE_MODULES = path.join(import.meta.dir, '..', '..', '..', '..', 'node_modules');
const results: Record<string, string> = {};

async function record(name: string, run: () => Promise<Uint8Array | string> | string): Promise<void> {
  try {
    results[name] = `ok ${new Bun.CryptoHasher('sha256').update(await run()).digest('hex')}`;
  } catch (error) {
    results[name] = `threw ${String(error)}`;
  }
}

const STYLES = [
  'h1 { color: red } .a { padding: 24px } #b { margin: 0 auto }',
  '@media (max-width: 600px) { .a { padding: 0 } } a:hover { color: blue } p::before { content: "x" }',
  'td { color: red !important } table > tbody > tr:nth-child(2n + 1) td + td { border: 1px solid rgb(0 0 0 / 50%) }',
  'a[href^="https"] { color: #6b46c1 } p:not(.a):first-child, ul li:last-of-type { font: 700 16px/1.5 "Public Sans", serif }',
  ':root { --brand: teal } .a { color: var(--brand); background: url("https://example.com/a.png?x=1&y=2") no-repeat }',
  'p { color: red }}} @@ .a { : } h1 { color: ; }',
  '@supports (display: grid) { .a { display: grid } } @font-face { font-family: X; src: url(x.woff2) }',
  '',
];
const BODIES = [
  '<div class="a" id="b"><h1>Hello Ada</h1><p>Body &amp; soul &nbsp; ✓ é 🎉</p></div>',
  '<table><tr><td style="color: blue">1</td><td>2</td></tr><tr><td>3</td><td>4</td></tr></table>',
  '<p>First<p class="a">Unclosed <b>bold<ul><li>1<li>2</ul><a href="https://example.com/?a=1&b=2">link</a><br><img src=x>',
  '<!-- comment --><svg viewBox="0 0 1 1"><path d="M0 0"/></svg><pre>\n  keep\n</pre><template><p>t</p></template>',
  `<div class="a">${'<p style="margin:0">row <span>cell</span></p>'.repeat(500)}</div>`,
  '',
];
await initWasm({ module_or_path: await Bun.file(path.join(NODE_MODULES, '@css-inline/css-inline-wasm/index_bg.wasm')).arrayBuffer() } as never);
for (const [s, style] of STYLES.entries()) {
  for (const [b, body] of BODIES.entries()) {
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>${style}</style></head><body>${body}</body></html>`;
    await record(`css-inline style ${s} body ${b}`, () => inline(html, { keepStyleTags: true }));
  }
}

const FONTS = {
  ttf: 'fontverter/testdata/Roboto-400.ttf',
  'arabic variable ttf': 'harfbuzzjs/test/fonts/noto/NotoSansArabic-Variable.ttf',
  woff2: '@fontsource/public-sans/files/public-sans-latin-400-normal.woff2',
  woff: '@fontsource/public-sans/files/public-sans-latin-700-normal.woff',
  'variable woff2': '@fontsource-variable/fraunces/files/fraunces-latin-wght-normal.woff2',
};
const TEXTS = { ascii: 'Hello, Ada 0123', ligatures: 'office fi fl ffi', arabic: 'مرحبا بالعالم', none: '' };
for (const [font, file] of Object.entries(FONTS)) {
  const bytes = Buffer.from(await Bun.file(path.join(NODE_MODULES, file)).bytes());
  for (const [label, text] of Object.entries(TEXTS)) {
    for (const targetFormat of ['woff2', 'woff', 'sfnt'] as const) {
      for (const noLayoutClosure of [true, false]) {
        const variationAxes = font.includes('variable') && noLayoutClosure ? { wght: 600 } : undefined;
        await record(`subset ${font} ${label} ${targetFormat} closure ${!noLayoutClosure}`, () => subsetFont(bytes, text, { targetFormat, noLayoutClosure, variationAxes }));
      }
    }
  }
}
await record('subset corrupt woff2', () => subsetFont(Buffer.from('wOF2 not really a font'), 'a', { targetFormat: 'woff2' }));

console.log(JSON.stringify(results));
