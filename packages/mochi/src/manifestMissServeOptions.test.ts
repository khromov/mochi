// A manifest miss must compile with the settings `Mochi.serve()` was given, as the build did, or a missed page renders
// classes and CSS the restored pages don't share. Exercised through `Mochi.serve()`, which is what forwards them.
import { afterAll, beforeAll, describe, expect, mock, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import type { MarkdownConfig } from './types';

// A deterministic stand-in for the svelte-shaker add-on: it recolours Child, so its CSS shows whether a compile shook.
mock.module('./compiler/svelteShaker', () => ({
  resolveSvelteShaker: async () => ({
    name: 'stub-shaker',
    version: '0.0.0-test',
    shakeApp: (appRoot: string) => {
      const shaken = new Map<string, string>();
      const originals = new Map<string, string>();
      for (const name of readdirSync(appRoot).filter((n) => n.endsWith('.svelte'))) {
        const abs = path.join(appRoot, name);
        const source = readFileSync(abs, 'utf8');
        originals.set(abs, source);
        shaken.set(abs, name === 'Child.svelte' ? source.replace('color: blue', 'color: green') : source);
      }
      return Promise.resolve({ shaken, originals });
    },
  }),
}));

const { build } = await import('./cli/build');
const { Mochi } = await import('./Mochi');

const ORIGINAL_CWD = process.cwd();
const markdown: MarkdownConfig = { compile: async (source) => ({ code: `<article class="md">${source.trim()}</article>` }) };

describe('Mochi.serve() forwards its compile settings to manifest misses', () => {
  let root: string;
  let server: Server<undefined>;
  let base: string;

  beforeAll(async () => {
    root = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-miss-serve-options-'));
    mkdirSync(path.join(root, 'src'), { recursive: true });
    mkdirSync(path.join(root, 'cfg'), { recursive: true });
    writeFileSync(path.join(root, 'src', 'Child.svelte'), '<p class="child">child</p>\n<style>.child { color: blue; }</style>\n');
    writeFileSync(path.join(root, 'src', 'Echo.svelte'), '<p class="echo">echo</p>\n<style>.echo { color: red; }</style>\n');
    writeFileSync(path.join(root, 'src', 'Page.svelte'), "<script>import Child from './Child.svelte';</script>\n<h1>home</h1>\n<Child />\n");
    writeFileSync(
      path.join(root, 'src', 'Late.svelte'),
      "<script>import Child from './Child.svelte';\nimport Echo from './Echo.svelte';</script>\n<h1>late</h1>\n<Child />\n<Echo mochi:defer />\n",
    );
    writeFileSync(path.join(root, 'src', 'Doc.md'), 'markdown-body\n');
    writeFileSync(path.join(root, 'cfg', 'svelte.config.js'), 'export default { compilerOptions: { cssHash: ({ name }) => `cfg-${name.toLowerCase()}` } };\n');
    process.chdir(root);

    const settings = { svelteConfigPath: './cfg/svelte.config.js', optimize: true, markdown } as const;
    const outDir = path.join(root, '.mochi');
    await build({ routes: { '/': Mochi.page('./src/Page.svelte') }, outDir, publicDir: './public', resources: false, ...settings });
    server = await Mochi.serve({
      port: 0,
      development: false,
      warmup: false,
      logger: { enabled: false },
      outDir,
      publicDir: './public',
      routes: { '/': Mochi.page('./src/Page.svelte'), '/late': Mochi.page('./src/Late.svelte'), '/doc': Mochi.page('./src/Doc.md') },
      ...settings,
    });
    base = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
    process.chdir(ORIGINAL_CWD);
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  /** The page's HTML and the text of every stylesheet it links. */
  async function load(route: string): Promise<{ html: string; css: string }> {
    const res = await fetch(`${base}${route}`);
    expect(res.status).toBe(200);
    const html = await res.text();
    const hrefs = [...html.matchAll(/<link[^>]+href="([^"]+\.css)"/g)].map((m) => m[1]!);
    const css = await Promise.all(hrefs.map(async (href) => (await fetch(`${base}${href}`)).text()));
    return { html, css: css.join('\n') };
  }

  test('a missed page shares the restored page classes and shaken CSS', async () => {
    const home = await load('/');
    const late = await load('/late');
    for (const page of [home, late]) {
      expect(page.html).toContain('class="child cfg-child"');
      expect(page.css).toMatch(/\.child\.cfg-child\{color:(green|#008000)\}/);
    }
  });

  test('a missed server island compiles with the configured svelte.config.js', async () => {
    const { html } = await load('/late');
    const name = /component-name="([^"]+)"/.exec(html)?.[1];
    const props = /signed-props="([^"]+)"/.exec(html)?.[1];
    expect(name).toStartWith('Echo_');
    const res = await fetch(`${base}/_mochi/island/${name}?props=${encodeURIComponent(props ?? '')}`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('class="echo cfg-echo"');
  });

  test('a missed markdown page compiles with the configured markdown', async () => {
    expect((await load('/doc')).html).toContain('<article class="md">markdown-body</article>');
  });
});
