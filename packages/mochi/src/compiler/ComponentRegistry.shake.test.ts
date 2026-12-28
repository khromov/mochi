import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { MarkdownConfig, MochiSvelteShakerOptions } from '../types';
import { initExtensions } from '../extensions';
import { MochiCookieJar } from '../runtime/cookies';
import { requestContext, type MochiRequestContext } from '../runtime/requestContext';
import { logger } from '../utils/log';
import type { ShakeModule } from './svelteShaker';

// The real engine is tested in `@mochi-framework/svelte-shaker`, which owns it. Under test here is what the framework does
// around it, so a stub that records its input and removes a fixed piece of markup is the better fixture.
let received: ShakeModule[] = [];
mock.module('./svelteShaker', () => ({
  resolveSvelteShaker: async () => ({
    name: 'stub-shaker',
    version: '0.0.0-test',
    shakeModules: async (modules: ShakeModule[]) => {
      received = modules;
      return new Map(modules.filter((m) => m.kind === 'svelte').map((m) => [m.id, m.code.replace('{#if badge}<b>BADGE</b>{/if}', '')]));
    },
  }),
}));

const { ComponentRegistry } = await import('./ComponentRegistry');

const CHILD = `<script>let { badge = false, label } = $props();</script>\n{#if badge}<b>BADGE</b>{/if}<i>{label}</i>`;

const dirs: string[] = [];

afterEach(() => {
  received = [];
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Inside the package, because the compiled modules resolve `svelte` from their own directory.
function writeApp(files: Record<string, string>): (file: string) => string {
  const dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-shake-'));
  dirs.push(dir);
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), source);
  }
  return (file) => path.join(dir, file);
}

function makeRegistry(at: (file: string) => string, optimize: boolean | MochiSvelteShakerOptions = true, markdown?: MarkdownConfig): InstanceType<typeof ComponentRegistry> {
  return new ComponentRegistry({ development: false, optimize, markdown, outDir: at('.mochi') });
}

function shakenSources(registry: InstanceType<typeof ComponentRegistry>): Map<string, string> {
  return (registry as unknown as { shakenSources: Map<string, string> }).shakenSources;
}

function moduleAt(file: string): ShakeModule | undefined {
  return received.find((m) => m.id === file);
}

async function render(registry: InstanceType<typeof ComponentRegistry>, file: string): Promise<string> {
  const ctx: MochiRequestContext = {
    requestId: 'test',
    request: new Request('http://localhost/'),
    url: new URL('http://localhost/'),
    route: null,
    params: {},
    locals: {},
    isWarmup: false,
    cookies: new MochiCookieJar(null),
    islandProps: new Map(),
    getClientAddress: () => null,
  };
  return (await requestContext.run(ctx, () => registry.renderComponent(file))).body;
}

describe('prepareShake', () => {
  test('caches the components the engine changed and compiles from them', async () => {
    const at = writeApp({ 'Child.svelte': CHILD, 'Page.svelte': `<script>import Child from './Child.svelte';</script>\n<Child label="a" badge />` });
    const registry = makeRegistry(at);

    await registry.prepareShake([at('Page.svelte')]);

    expect([...shakenSources(registry).keys()]).toEqual([at('Child.svelte')]);
    // The stub removes the markup whatever the page passes, so its absence proves which source was compiled.
    expect(await render(registry, at('Page.svelte'))).not.toContain('BADGE');
  });

  test('reports how many components changed, and by how much', async () => {
    const at = writeApp({ 'Child.svelte': CHILD, 'Page.svelte': `<script>import Child from './Child.svelte';</script>\n<Child label="a" />` });
    const info = spyOn(logger, 'info').mockImplementation(() => {});

    await makeRegistry(at).prepareShake([at('Page.svelte')]);

    const lines = info.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('slimmed 1 of 2 component'))).toBe(true);
    expect(lines.some((l) => l.includes('Child.svelte') && l.includes('→'))).toBe(true);
    info.mockRestore();
  });

  test('does nothing with enabled: false', async () => {
    const at = writeApp({ 'Page.svelte': CHILD });
    await makeRegistry(at, { enabled: false }).prepareShake([at('Page.svelte')]);
    expect(received).toEqual([]);
  });

  test('skips the shake, without blaming the engine, when the app does not build', async () => {
    const at = writeApp({ 'Page.svelte': `<script>import Gone from './Gone.svelte';</script>\n<Gone />` });
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    const registry = makeRegistry(at);

    await registry.prepareShake([at('Page.svelte')]);

    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('optimization skipped') && l.includes('Gone.svelte'))).toBe(true);
    expect(lines.some((l) => l.includes('baseballyama'))).toBe(false);
    expect(shakenSources(registry).size).toBe(0);
    warn.mockRestore();
  });

  test('compiles from original sources again once an entrypoint outside the shake turns up', async () => {
    const at = writeApp({
      'Child.svelte': CHILD,
      'Page.svelte': `<script>import Child from './Child.svelte';</script>\n<Child label="a" />`,
      'Late.svelte': `<script>import Child from './Child.svelte';</script>\n<Child label="b" badge />`,
    });
    const registry = makeRegistry(at);
    await registry.prepareShake([at('Page.svelte')]);

    expect(await render(registry, at('Page.svelte'))).not.toContain('BADGE');
    expect(await render(registry, at('Late.svelte'))).toContain('BADGE');
  });

  test('does not run the user preprocessors a second time on shaken source', async () => {
    const at = writeApp({ 'Page.svelte': `<script>let { badge } = $props();</script>\n{#if badge}<b>BADGE</b>{/if}<i>x</i>` });
    initExtensions({
      filters: { 'compile:preprocessors': (list) => [...list, { markup: ({ content }) => ({ code: `${content}<u>once</u>` }) }] },
    });
    const registry = makeRegistry(at);

    await registry.prepareShake([at('Page.svelte')]);
    const html = await render(registry, at('Page.svelte'));

    expect(shakenSources(registry).has(at('Page.svelte'))).toBe(true);
    expect(html.match(/<u>once<\/u>/g)).toHaveLength(1);
    initExtensions({});
  });
});

describe('the module graph', () => {
  test('covers a component used from a .ts file and from markdown', async () => {
    const at = writeApp({
      'Child.svelte': CHILD,
      'open.ts': `import { mount } from 'svelte';\nimport Child from './Child.svelte';\nexport const open = (target: HTMLElement): unknown => mount(Child, { target, props: { badge: true } });`,
      'Doc.md': `<script>import Child from './Child.svelte';</script>\n<Child badge label="doc" />`,
      'App.svelte': `<script>import { open } from './open';</script>\n<button onclick={() => open(document.body)}>open</button>`,
      'Page.svelte': `<script>import App from './App.svelte'; import Doc from './Doc.md';</script>\n<App mochi:hydrate /><Doc />`,
    });

    await makeRegistry(at, true, { compile: async (code) => ({ code }) } as MarkdownConfig).prepareShake([at('Page.svelte')]);

    expect(moduleAt(at('open.ts'))).toMatchObject({ kind: 'js', imports: { './Child.svelte': at('Child.svelte'), svelte: null } });
    expect(moduleAt(at('Doc.md'))).toMatchObject({ kind: 'svelte', imports: { './Child.svelte': at('Child.svelte') } });
  });

  test('marks pages and every kind of island as entries, and keeps their directives', async () => {
    const names = ['Hydrated', 'Visible', 'Deferred', 'ClientOnly', 'Plain'];
    const at = writeApp({
      ...Object.fromEntries(names.map((name) => [`${name}.svelte`, CHILD])),
      'Page.svelte': `<script>${names.map((name) => `import ${name} from './${name}.svelte';`).join(' ')}</script>
<Hydrated mochi:hydrate /><Visible mochi:hydrate:visible /><Deferred mochi:defer><p>wait</p></Deferred><ClientOnly mochi:clientOnly /><Plain />`,
    });

    await makeRegistry(at).prepareShake([at('Page.svelte')]);

    expect(Object.fromEntries(names.map((name) => [name, moduleAt(at(`${name}.svelte`))?.entry]))).toEqual({
      Hydrated: true,
      Visible: true,
      Deferred: true,
      ClientOnly: true,
      Plain: false,
    });
    expect(moduleAt(at('Page.svelte'))?.entry).toBe(true);
    expect(moduleAt(at('Page.svelte'))?.code).toContain('<Deferred mochi:defer><p>wait</p></Deferred>');
  });

  test('covers a server island whose import the compiled page leaves unused', async () => {
    const at = writeApp({
      'package.json': '{ "type": "module", "sideEffects": false }',
      'Child.svelte': CHILD,
      'Slow.svelte': `<script>import Child from './Child.svelte';</script>\n<Child badge />`,
      'Page.svelte': `<script>import Slow from './Slow.svelte';</script>\n<Slow mochi:defer:visible />`,
    });

    await makeRegistry(at).prepareShake([at('Page.svelte')]);

    expect(moduleAt(at('Slow.svelte'))).toMatchObject({ entry: true, imports: { './Child.svelte': at('Child.svelte') } });
  });

  test('gives every specifier an entry, also one Bun dropped', async () => {
    const at = writeApp({
      'Child.svelte': CHILD,
      'types.ts': 'export type Size = 1;',
      'index.ts': `import { Size } from './types';\nexport type { Size as Alias } from './types';\nexport { default as Child } from './Child.svelte';\nexport const size: Size = 1; // </script>\nif (false) { import('./dead'); }`,
      'dead.ts': 'export {};',
      'Page.svelte': `<script>import { Child } from './index';</script>\n<Child />`,
    });

    await makeRegistry(at).prepareShake([at('Page.svelte')]);

    expect(moduleAt(at('index.ts'))?.imports).toEqual({ './types': null, './Child.svelte': at('Child.svelte'), './dead': null });
  });

  test('leaves an excluded component out and makes what it renders an entry', async () => {
    const at = writeApp({
      'Child.svelte': CHILD,
      'Excluded.svelte': `<script>import Child from './Child.svelte';</script>\n<Child badge />`,
      'Page.svelte': `<script>import Excluded from './Excluded.svelte';</script>\n<Excluded />`,
    });
    const info = spyOn(logger, 'info').mockImplementation(() => {});

    await makeRegistry(at, { enabled: true, exclude: ['**/Excluded.svelte'] }).prepareShake([at('Page.svelte')]);

    expect(moduleAt(at('Excluded.svelte'))).toBeUndefined();
    expect(moduleAt(at('Page.svelte'))?.imports).toEqual({ './Excluded.svelte': null });
    expect(moduleAt(at('Child.svelte'))?.entry).toBe(true);
    expect(info.mock.calls.some((c) => String(c[0]).includes('1 excluded'))).toBe(true);
    info.mockRestore();
  });

  test('makes entries of components a require() links', async () => {
    const at = writeApp({
      'Child.svelte': CHILD,
      'load.cjs': `exports.Child = require('./Child.svelte').default;`,
      'Page.svelte': `<script>import { Child } from './load.cjs';</script>\n<Child />`,
    });

    await makeRegistry(at).prepareShake([at('Page.svelte')]);

    expect(moduleAt(at('Child.svelte'))?.entry).toBe(true);
  });
});

// The engine takes one source and one resolution per module, so where the two builds disagree it must not decide at all.
describe('a module the server and the browser build differently', () => {
  test('a specifier that resolves to two files makes both entries', async () => {
    const at = writeApp({
      'node_modules/split/package.json': '{ "name": "split", "exports": { "browser": "./Browser.svelte", "default": "./Server.svelte" } }',
      'node_modules/split/Browser.svelte': CHILD,
      'node_modules/split/Server.svelte': CHILD,
      'App.svelte': `<script>import Split from 'split';</script>\n<Split label="a" />`,
      'Page.svelte': `<script>import App from './App.svelte';</script>\n<App mochi:hydrate />`,
    });

    await makeRegistry(at).prepareShake([at('Page.svelte')]);

    expect(moduleAt(at('App.svelte'))?.imports).toEqual({ split: null });
    expect(moduleAt(at('node_modules/split/Browser.svelte'))?.entry).toBe(true);
    expect(moduleAt(at('node_modules/split/Server.svelte'))?.entry).toBe(true);
  });

  test('a component preprocessed per target is left out, and what it renders becomes an entry', async () => {
    const at = writeApp({
      'Child.svelte': CHILD,
      'App.svelte': `<script>import Child from './Child.svelte';</script>\n<Child label="TARGET" />`,
      'Page.svelte': `<script>import App from './App.svelte';</script>\n<App mochi:hydrate />`,
    });
    initExtensions({
      filters: { 'compile:preprocessors': (list, { target }) => [...list, { markup: ({ content }) => ({ code: content.replace('TARGET', target) }) }] },
    });

    await makeRegistry(at).prepareShake([at('Page.svelte')]);

    expect(moduleAt(at('App.svelte'))).toBeUndefined();
    expect(moduleAt(at('Child.svelte'))?.entry).toBe(true);
    initExtensions({});
  });
});
