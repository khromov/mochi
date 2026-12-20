// Imported stylesheets link in the order the page imports them, depth first: a child component's stylesheet sits between
// the parent's imports before and after it, so the later parent import still wins the cascade.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { ComponentRegistry } from './ComponentRegistry';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
let root: string;

beforeAll(() => {
  root = mkdtempSync(path.join(PKG_ROOT, '.mochi-css-order-'));
  mkdirSync(path.join(root, 'src'));
  for (const name of ['a', 'b', 'c']) {
    writeFileSync(path.join(root, 'src', `${name}.css`), `.${name} { color: red; }\n`);
  }
  writeFileSync(path.join(root, 'src', 'Child.svelte'), `<script>\n  import './b.css';\n</script>\n\n<p>child</p>\n`);
  writeFileSync(
    path.join(root, 'src', 'Page.svelte'),
    `<script>\n  import './a.css';\n  import Child from './Child.svelte';\n  import './c.css';\n</script>\n\n<Child />\n`,
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

test('imported stylesheets link in depth-first import order', async () => {
  const registry = new ComponentRegistry({ development: false, outDir: path.join(root, '.mochi') });
  const page = path.join(root, 'src', 'Page.svelte');
  await registry.compile(page);
  const { cssUrls } = await registry.renderComponent(page);
  const names = cssUrls.map((url) => path.basename(url).split('-')[0]);
  expect(names).toEqual(['a', 'b', 'c']);
});
