import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// mochi-framework discovers this package through an unanalysable dynamic `import('@mochi-framework/svelte-shaker')`, so
// nothing else in either package's test suite proves the two actually meet. This drives a real `mochi-framework build`
// end to end with the real engine. The fixture lives inside the package tree because the SSR modules a build emits
// resolve their deps (the framework runtime, @noble/ciphers) relative to the output directory — a /tmp outDir has no
// node_modules chain back to the repo. The build runs in a subprocess because `exclude` globs are cwd-relative, and a
// `process.chdir()` would leak across this package's test files.
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

interface BuiltApp {
  /** What the build printed. */
  output: string;
  /** Every server module, concatenated. */
  server: string;
  /** Every browser chunk, concatenated. */
  client: string;
}

/** Build an app whose only page is `Home.svelte`, and require that the shake ran. */
async function buildApp(files: Record<string, string>, exclude: string[] = []): Promise<BuiltApp> {
  const dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-shaker-e2e-'));
  dirs.push(dir);
  mkdirSync(path.join(dir, 'src'));
  mkdirSync(path.join(dir, 'public'));
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(path.join(dir, 'src', name), source);
  }
  writeFileSync(
    path.join(dir, 'build.ts'),
    `import { Mochi } from 'mochi-framework';
import { build } from 'mochi-framework/build';

await build({
  routes: { '/': Mochi.page('./src/Home.svelte') },
  markdown: { compile: async (code) => ({ code }) },
  optimize: { enabled: true, exclude: ${JSON.stringify(exclude)} },
});`,
  );

  const proc = Bun.spawn(['bun', 'run', 'build.ts'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  const output = `${stdout}\n${stderr}`;

  expect(exitCode).toBe(0);
  // Proves the optional peer resolved and the engine ran, rather than silently degrading to unshaken sources.
  expect(output).toContain('svelte-shaker: svelte-shaker@');
  expect(output).not.toContain('building from original sources');
  expect(output).not.toContain('optimization skipped');
  // Every fixture has a component to slim, so an engine that returned its input would not pass for a safe one.
  expect(output).toMatch(/svelte-shaker: slimmed [1-9]\d* of \d+ component\(s\)/);
  const read = async (sub: string) =>
    (await Promise.all([...new Bun.Glob('*.js').scanSync(path.join(dir, '.mochi', sub))].map((f) => Bun.file(path.join(dir, '.mochi', sub, f)).text()))).join('\n');
  return { output, server: await read('svelte-compile'), client: await read('svelte-client') };
}

const SLIMMABLE = `<script>let { never = false } = $props();</script>\n{#if never}<b>NEVER-PASSED</b>{/if}<i>slim</i>`;

describe('mochi-framework build with optimize enabled', () => {
  test('slims a component on the server and in the browser', async () => {
    const { server, client } = await buildApp({
      'Slim.svelte': SLIMMABLE,
      'App.svelte': `<script>import Slim from './Slim.svelte'; let n = $state(0);</script>\n<Slim /><button onclick={() => n++}>{n}</button>`,
      'Home.svelte': `<script>import App from './App.svelte'; import Slim from './Slim.svelte';</script>\n<Slim /><App mochi:hydrate />`,
    });
    expect(server).not.toContain('NEVER-PASSED');
    expect(client).not.toContain('NEVER-PASSED');
  }, 120_000);

  // https://github.com/khromov/mochi/issues/471: a scan for `.svelte` files cannot see this call site.
  test('keeps the markup behind a prop that only mount() in a .ts file passes', async () => {
    const { client } = await buildApp({
      'Slim.svelte': SLIMMABLE,
      'Widget.svelte': `<script>let { p = false } = $props();</script>\n<i>always</i>{#if p}<b>BEHIND-P</b>{/if}`,
      'open.ts': `import { mount } from 'svelte';\nimport Widget from './Widget.svelte';\nexport function open(target: HTMLElement): void {\n  mount(Widget, { target, props: { p: true } });\n}`,
      'App.svelte': `<script>import Widget from './Widget.svelte'; import { open } from './open';</script>\n<Widget /><button onclick={() => open(document.body)}>open</button>`,
      'Home.svelte': `<script>import App from './App.svelte'; import Slim from './Slim.svelte';</script>\n<Slim /><App mochi:hydrate />`,
    });
    expect(client).toContain('BEHIND-P');
  }, 120_000);

  test('keeps the markup behind a prop that only markdown passes', async () => {
    const { server } = await buildApp({
      'Slim.svelte': SLIMMABLE,
      'Note.svelte': `<script>let { urgent = false } = $props();</script>\n{#if urgent}<b>URGENT</b>{/if}<i>note</i>`,
      'Doc.md': `<script>import Note from './Note.svelte';</script>\n<Note urgent />`,
      'Home.svelte': `<script>import Doc from './Doc.md'; import Note from './Note.svelte'; import Slim from './Slim.svelte';</script>\n<Slim /><Note /><Doc />`,
    });
    expect(server).toContain('URGENT');
  }, 120_000);

  // An island's children are its placeholder, which Mochi renders itself, so to the engine they look like an unread prop.
  test('keeps islands, and the placeholder of each', async () => {
    const { server, client } = await buildApp({
      'Slim.svelte': SLIMMABLE,
      'Slow.svelte': `<script>let { label } = $props();</script>\n<b>{label}</b>`,
      'Canvas.svelte': `<script>let n = $state(0);</script>\n<button onclick={() => n++}>CANVAS {n}</button>`,
      'Home.svelte': `<script>import Canvas from './Canvas.svelte'; import Slim from './Slim.svelte'; import Slow from './Slow.svelte';</script>
<Slim /><Slow mochi:defer label="a"><p>DEFER-PLACEHOLDER</p></Slow><Canvas mochi:clientOnly><p>CLIENT-PLACEHOLDER</p></Canvas>`,
    });
    expect(server).toContain('<mochi-server-island');
    expect(server).toContain('DEFER-PLACEHOLDER');
    expect(server).toContain('CLIENT-PLACEHOLDER');
    expect(client).toContain('CANVAS');
  }, 120_000);

  test('an excluded component still gets the props it is passed, and passes only props that are still declared', async () => {
    const { output, server } = await buildApp(
      {
        'Slim.svelte': SLIMMABLE,
        'Button.svelte': `<script>let { variant = 'fallback' } = $props();</script>\n<button class={variant}>x</button>`,
        'Card.svelte': `<script>import Box from './Box.svelte';</script>\n<Box tone="loud" />`,
        'Box.svelte': `<script>let { tone = 'quiet', ...rest } = $props();</script>\n{#if tone === 'loud'}<p {...rest}>box</p>{/if}`,
        'Home.svelte': `<script>import Button from './Button.svelte'; import Card from './Card.svelte'; import Slim from './Slim.svelte';</script>\n<Slim /><Button variant="primary" /><Card />`,
      },
      ['src/Button.svelte', 'src/Card.svelte'],
    );
    expect(output).toContain('2 excluded');
    // Without the attribute, the untouched Button would render its fallback.
    expect(server).toMatch(/variant: ?"primary"/);
    // Were `tone` folded out of Box, the untouched Card would still pass it, and it would land in `...rest`.
    expect(server).toMatch(/tone = "quiet"|tone: ?tone/);
  }, 120_000);
});
