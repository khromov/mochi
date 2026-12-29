import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// mochi-framework discovers this package through an unanalysable dynamic `import('@mochi-framework/svelte-shaker')`, so
// nothing else in either package's test suite proves the two actually meet. These drive a real `mochi-framework build`
// end to end. The fixture lives inside the package tree because the SSR modules a build emits resolve their deps (the
// framework runtime, @noble/ciphers) relative to the output directory — a /tmp outDir has no node_modules chain back to
// the repo. The build runs in a subprocess so the routes' cwd-relative paths can be pointed at the fixture without a
// `process.chdir()` that would leak across this package's test files.
describe('mochi-framework build with optimize enabled', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  async function build(files: Record<string, string>, options = 'optimize: true', setup = ''): Promise<{ exitCode: number; output: string; ssr: string; client: string }> {
    dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-shaker-e2e-'));
    mkdirSync(path.join(dir, 'public'));
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(dir, 'src', name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, source);
    }
    writeFileSync(
      path.join(dir, 'build.ts'),
      `import { Mochi } from 'mochi-framework';
import { build } from 'mochi-framework/build';
${setup}
await build({ routes: { '/': Mochi.page('./src/Home.svelte') }, ${options} });`,
    );
    const proc = Bun.spawn(['bun', 'run', 'build.ts'], { cwd: dir, stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    const read = (sub: string): string => {
      const out = path.join(dir!, '.mochi', sub);
      return readdirSync(out)
        .map((name) => readFileSync(path.join(out, name), 'utf8'))
        .join('\n');
    };
    return { exitCode, output: `${stdout}\n${stderr}`, ssr: read('svelte-compile'), client: read('svelte-client') };
  }

  function expectShaken({ exitCode, output }: { exitCode: number; output: string }): void {
    expect(output).not.toContain('could not be loaded');
    expect(output).not.toContain('optimization skipped');
    expect(output).toMatch(/svelte-shaker: slimmed [1-9]\d* of \d+ component\(s\)/);
    expect(exitCode).toBe(0);
  }

  const widget = (marker: string) => `<script>let { extra = false, label } = $props();</script>
{#if extra}<b>${marker}</b>{/if}<i>{label}</i>`;

  test('loads this package and slims the app', async () => {
    const result = await build({
      'Child.svelte': widget('FOLDED'),
      'Home.svelte': `<script>import Child from './Child.svelte';</script>
<Child label="hello" />
<Child label="world" />`,
    });
    expectShaken(result);
    // Proves the optional peer resolved rather than silently degrading to unshaken sources.
    expect(result.output).toContain('svelte-shaker: svelte-shaker@');
    expect(result.ssr).toContain('hello');
    expect(result.ssr).not.toContain('FOLDED');
  }, 120_000);

  // Every one of these is a use that `.svelte` files alone do not show, or show only in the browser build.
  test('keeps what a use outside the markup needs', async () => {
    const result = await build(
      {
        'Folded.svelte': widget('FOLDED'),
        'Mounted.svelte': widget('MOUNTED'),
        'Lazy.svelte': widget('LAZY'),
        'InMarkdown.svelte': widget('IN_MARKDOWN'),
        'Excluded.svelte': `<script>import Below from './Below.svelte'; let { extra = false } = $props();</script>
{#if extra}<b>EXCLUDED</b>{/if}<Below extra={true} label="b" />`,
        'Below.svelte': `<script>let { extra = false, label } = $props();</script>
{#if extra}<b>BELOW</b>{:else}<b>NOT_BELOW</b>{/if}<i>{label}</i>`,
        'open.ts': `import { mount } from 'svelte';
import type { Component } from 'svelte';
import Mounted from './Mounted.svelte';
export const open = (target: HTMLElement): unknown => mount(Mounted as Component<{ extra: boolean; label: string }>, { target, props: { extra: true, label: 'm' } });`,
        'Island.svelte': `<script lang="ts">
  import { open } from './open';
  import Mounted from './Mounted.svelte';
  import Folded from './Folded.svelte';
  import Lazy from './Lazy.svelte';
  let { start }: { start: number } = $props();
  let Shown = $state<typeof Lazy | null>(null);
  $effect(() => { import('./Lazy.svelte').then((m) => { Shown = m.default; }); });
</script>
<button onclick={(e) => open(e.currentTarget)}>{start}</button>
<Mounted label="x" /><Folded label="y" /><Lazy label="z" />
{#if Shown}<Shown extra={true} label="lazy" />{/if}`,
        'Doc.md': `<InMarkdown extra label="d" />`,
        'Home.svelte': `<script>
  import Island from './Island.svelte';
  import InMarkdown from './InMarkdown.svelte';
  import Excluded from './Excluded.svelte';
  import Doc from './Doc.md';
</script>
<Island mochi:hydrate start={1} /><InMarkdown label="h" /><Excluded /><Doc />`,
      },
      `optimize: { enabled: true, exclude: ['src/Excluded.svelte'] },
       markdown: { compile: async (source) => ({ code: "<script>import InMarkdown from './InMarkdown.svelte';</script>" + source }) }`,
    );
    expectShaken(result);
    expect(result.output).toContain('1 excluded');
    expect(result.client).toContain('MOUNTED');
    expect(result.client).toContain('LAZY');
    expect(result.client).not.toContain('FOLDED');
    expect(result.ssr).toContain('IN_MARKDOWN');
    expect(result.ssr).toContain('EXCLUDED');
    // `Below` is always passed `extra={true}`, but by a component that keeps its original source.
    expect(result.ssr).toContain('NOT_BELOW');
    expect(result.ssr).not.toContain('FOLDED');
  }, 120_000);

  // Bun splits these into chunks of their own, and then no longer names the component as the import's target.
  test('keeps what only an import() or a require() needs', async () => {
    const result = await build(
      {
        'Folded.svelte': widget('FOLDED'),
        'Imported.svelte': widget('IMPORTED'),
        'Required.svelte': widget('REQUIRED'),
        'Mounted.svelte': widget('MOUNTED'),
        'BelowExcluded.svelte': widget('BELOW_EXCLUDED'),
        'load.ts': `declare const require: (id: string) => { default: unknown };
export const imported = () => import('./Imported.svelte');
export const required = () => require('./Required.svelte').default;`,
        'Excluded.svelte': `<script>const below = import('./BelowExcluded.svelte');</script>
{#await below then m}<m.default extra={true} label="e" />{/await}`,
        'Island.svelte': `<script>
  import { mount } from 'svelte';
  async function open(target) { mount((await import('./Mounted.svelte')).default, { target, props: { extra: true, label: 'm' } }); }
</script>
<button onclick={(e) => open(e.currentTarget)}>open</button>`,
        'Home.svelte': `<script>
  import Folded from './Folded.svelte';
  import Imported from './Imported.svelte';
  import Required from './Required.svelte';
  import Mounted from './Mounted.svelte';
  import BelowExcluded from './BelowExcluded.svelte';
  import Excluded from './Excluded.svelte';
  import Island from './Island.svelte';
  import { imported, required } from './load';
  const Now = required();
</script>
<Folded label="a" /><Imported label="b" /><Required label="c" /><Mounted label="d" /><BelowExcluded label="e" />
{#await imported() then m}<m.default extra={true} label="f" />{/await}
<Now extra={true} label="g" /><Excluded /><Island mochi:hydrate />`,
      },
      `optimize: { enabled: true, exclude: ['src/Excluded.svelte'] }`,
    );
    expectShaken(result);
    expect(result.ssr).toContain('IMPORTED');
    expect(result.ssr).toContain('REQUIRED');
    expect(result.ssr).toContain('BELOW_EXCLUDED');
    expect(result.client).toContain('MOUNTED');
    expect(result.ssr).not.toContain('FOLDED');
  }, 120_000);

  // An email can render a server island by path, and a manifest miss rebuilds every island's browser code unshaken.
  test('leaves the props of islands as written, and still slims what they render', async () => {
    const result = await build({
      'Child.svelte': widget('FOLDED'),
      'Deferred.svelte': `<script>import Child from './Child.svelte'; let { extra = false } = $props();</script>{#if extra}<b>DEFERRED</b>{/if}<Child label="d" />`,
      'Hydrated.svelte': `<script>import Child from './Child.svelte'; let { extra = false } = $props();</script>{#if extra}<b>HYDRATED</b>{/if}<Child label="h" />`,
      'Home.svelte': `<script>import Deferred from './Deferred.svelte'; import Hydrated from './Hydrated.svelte';</script><Deferred mochi:defer /><Hydrated mochi:hydrate />`,
    });
    expectShaken(result);
    expect(result.ssr).toContain('DEFERRED');
    expect(result.client).toContain('HYDRATED');
    expect(result.ssr).not.toContain('FOLDED');
    expect(result.client).not.toContain('FOLDED');
  }, 120_000);

  test('does not blame the engine for an app that one graph cannot describe', async () => {
    const result = await build(
      {
        'App.svelte': `<button>x</button>`,
        'Home.svelte': `<script>import App from './App.svelte';</script><App mochi:hydrate />`,
      },
      'optimize: true',
      `import { initExtensions } from '../../mochi/src/extensions';
initExtensions({ filters: { 'compile:preprocessors': (_, { target }) => [{ markup: ({ content }) => ({ code: content + '<i>' + target + '</i>' }) }] } });`,
    );
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('optimization skipped');
    expect(result.output).toContain('src/App.svelte');
    expect(result.output).not.toContain('github.com/baseballyama');
  }, 120_000);

  test('announces an imported image once, at the path that ships', async () => {
    const result = await build(
      {
        'Pic.svelte': `<script>import dot from './dot.png';</script><img src={dot.src} alt="" />`,
        'Home.svelte': `<script>import Pic from './Pic.svelte';</script><Pic mochi:hydrate />`,
      },
      'optimize: true',
      `import { existsSync, writeFileSync } from 'node:fs';
import { initExtensions } from '../../mochi/src/extensions';
writeFileSync('src/dot.png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
const emitted = new Set();
initExtensions({ eventHooks: { 'image:localAssetEmitted': ({ diskPath }) => { emitted.add(diskPath); } } });
process.on('exit', () => console.log('emitted', emitted.size, 'missing', [...emitted].filter((p) => !existsSync(p)).length));`,
    );
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('emitted 1 missing 0');
  }, 120_000);

  // Mochi renders the children of these islands as their placeholder, which the island itself knows nothing about.
  test('keeps the fallback of an island', async () => {
    const result = await build({
      'Child.svelte': widget('FOLDED'),
      'Deferred.svelte': `<script>let { a } = $props();</script><i>{a}</i>`,
      'ClientOnly.svelte': `<script>let { a } = $props();</script><i>{a}</i>`,
      'Home.svelte': `<script>
  import Child from './Child.svelte';
  import Deferred from './Deferred.svelte';
  import ClientOnly from './ClientOnly.svelte';
</script>
<Child label="x" />
<Deferred mochi:defer a="1"><p>WAITING</p></Deferred>
<ClientOnly mochi:clientOnly a="2"><p>LOADING</p></ClientOnly>`,
    });
    expectShaken(result);
    expect(result.ssr).toContain('WAITING');
    expect(result.ssr).toContain('LOADING');
    expect(result.ssr).not.toContain('FOLDED');
  }, 120_000);

  test('leaves it to the real build to report an app that does not build', async () => {
    const result = await build({
      'Child.server.svelte': widget('CHILD'),
      'Home.svelte': `<script>import Child from './Child.server.svelte';</script><Child mochi:hydrate label="x" />`,
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toContain('[mochi:build]');
    expect(result.output).not.toContain('github.com/baseballyama');
  }, 120_000);

  test('sees the markup a preprocessor emits', async () => {
    const result = await build(
      {
        'Child.svelte': widget('EMITTED'),
        'Other.svelte': widget('FOLDED'),
        'Home.svelte': `<script>import Child from './Child.svelte'; import Other from './Other.svelte';</script>
<Child label="a" /><Other label="b" />__EMIT__`,
      },
      'optimize: true',
      `import { initExtensions } from '../../mochi/src/extensions';
initExtensions({ filters: { 'compile:preprocessors': () => [{ markup: ({ content }) => ({ code: content.replace('__EMIT__', '<Child extra label="c" />') }) }] } });`,
    );
    expectShaken(result);
    expect(result.ssr).toContain('EMITTED');
    expect(result.ssr).not.toContain('FOLDED');
  }, 120_000);
});
