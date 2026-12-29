import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compile } from 'svelte/compiler';
import { keepRunesMode, ShakeCapture } from './shakeGraph';
import type { ShakeModule } from './svelteShaker';

type Metafile = Parameters<ShakeCapture['recordBuild']>[0];
type Import = Metafile['inputs'][string]['imports'][number];

const metafile = (inputs: Record<string, Partial<Import>[]>, outputs: Record<string, { entryPoint?: string }> = {}): Metafile =>
  ({ inputs: Object.fromEntries(Object.entries(inputs).map(([file, imports]) => [file, { bytes: 0, imports }])), outputs }) as unknown as Metafile;

const importOf = (specifier: string, target: string): Partial<Import> => ({ path: target, kind: 'import-statement', original: specifier });

describe('keepRunesMode', () => {
  const original = `<script>let { label = 'L' } = $props(); let n = 0;</script><button onclick={() => { n += 1; }}>{label}{n}</button>`;
  const folded = `<script>let n = 0;</script><button onclick={() => { n += 1; }}>{"L"}{n}</button>`;
  const runesIn = (source: string): boolean => compile(source, { generate: false }).metadata.runes;

  test('keeps a component in runes mode once its last rune is gone', () => {
    expect(runesIn(folded)).toBe(false);
    expect(runesIn(keepRunesMode(original, folded, {}))).toBe(true);
  });

  test('extends the options a component already has', () => {
    const options = '<svelte:options namespace="svg" />';
    const kept = keepRunesMode(options + original, options + folded, {});
    expect(kept).toContain('namespace="svg"');
    expect(runesIn(kept)).toBe(true);
  });

  test('changes nothing for a legacy component, or one that still has a rune', () => {
    const legacy = '<script>export let label; let n = 0;</script>{label}{n}';
    expect(keepRunesMode(legacy, folded, {})).toBe(folded);
    expect(keepRunesMode(original, original, {})).toBe(original);
  });

  test('rejects output that does not compile', () => {
    expect(() => keepRunesMode(original, '{#if}', {})).toThrow();
  });
});

describe('ShakeCapture', () => {
  let dir: string;
  let page: string;
  let child: string;
  let other: string;
  let script: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'shake-graph-'));
    [page, child, other, script] = ['Page.svelte', 'Child.svelte', 'Other.svelte', 'open.ts'].map((f) => path.join(dir, f)) as [string, string, string, string];
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const included = (): boolean => false;

  test('links components and the modules that lead to them, and nulls everything else', async () => {
    writeFileSync(script, `import type { T } from './types';\nexport type { U } from './types';\nimport Child from './Child.svelte';\nexport { Child };`);
    const capture = new ShakeCapture();
    const source = `<script>import { Child } from './open'; import './a.css'; const lazy = () => import('./Lazy.svelte');</script><Child />`;
    capture.recordComponent(page, source);
    capture.recordComponent(child, '<i></i>');
    const css = path.join(dir, 'a.css');
    capture.recordBuild(metafile({ [page]: [importOf('./open', script), importOf('./a.css', css)], [script]: [importOf('./Child.svelte', child)], [child]: [], [css]: [] }));

    const { modules } = await capture.toGraph([page], included);

    const expected: Record<string, ShakeModule['imports']> = {
      [page]: { './open': script, './a.css': null, './Lazy.svelte': null },
      [script]: { './Child.svelte': child },
      [child]: {},
    };
    expect(Object.fromEntries(modules.map((m) => [m.id, m.imports]))).toEqual(expected);
    expect(modules.filter((m) => m.entry).map((m) => m.id)).toEqual([page]);
    expect(modules.find((m) => m.id === page)!.code).toBe(source);
  });

  test('hands the imports of an excluded component on to the outside', async () => {
    const capture = new ShakeCapture();
    capture.recordComponent(page, `<script>import Child from './Child.svelte';</script><Child a />`);
    capture.recordComponent(child, '<i></i>');
    capture.recordBuild(metafile({ [page]: [importOf('./Child.svelte', child)], [child]: [] }));

    const { modules } = await capture.toGraph([], (id) => id === page);

    expect(modules.find((m) => m.id === page)).toEqual({ id: page, kind: 'js', code: 'export * as m0 from "./Child.svelte";', imports: { './Child.svelte': child }, entry: true });
  });

  test('leaves out a component that Bun loaded but did not bundle', async () => {
    const capture = new ShakeCapture();
    capture.recordComponent(page, `<script>import { Child } from 'lib';</script>`);
    capture.recordComponent(child, '<i></i>');
    capture.recordComponent(other, '<i></i>');
    capture.recordBuild(metafile({ [page]: [importOf('lib', script)], [script]: [importOf('./Child.svelte', child), importOf('./Other.svelte', other)], [child]: [] }));
    writeFileSync(script, `export { default as Child } from './Child.svelte'; export { default as Other } from './Other.svelte';`);

    const { modules } = await capture.toGraph([page], included);

    expect(modules.map((m) => m.id).toSorted()).toEqual([child, page, script].toSorted());
    expect(modules.find((m) => m.id === script)!.imports).toEqual({ './Child.svelte': child, './Other.svelte': null });
  });

  test('finds the source of a dynamic import that points at an output chunk', async () => {
    const capture = new ShakeCapture();
    capture.recordComponent(page, `<script>const lazy = () => import('./Child.svelte');</script>`);
    capture.recordComponent(child, '<i></i>');
    const inputs = { [page]: [{ path: './chunk-1.js', kind: 'dynamic-import' as const, original: './Child.svelte' }], [child]: [] };
    capture.recordBuild(metafile(inputs, { './chunk-1.js': { entryPoint: child } }));

    const { modules } = await capture.toGraph([page], included);
    expect(modules.find((m) => m.id === page)!.imports).toEqual({ './Child.svelte': child });

    expect(() => new ShakeCapture().recordBuild(metafile(inputs))).toThrow('./Child.svelte');
  });

  test('follows an import() or require() that Bun split into a chunk and marked external', async () => {
    writeFileSync(script, `export const load = () => import('./Child.svelte'); export const now = () => require('./Other.svelte'); export { mount } from 'svelte';`);
    const capture = new ShakeCapture();
    capture.recordComponent(child, '<i></i>');
    capture.recordComponent(other, '<i></i>');
    const inputs = {
      [script]: [
        { path: './chunk-1.js', kind: 'dynamic-import' as const, original: './Child.svelte', external: true },
        { path: './chunk-2.js', kind: 'require-call' as const, original: './Other.svelte', external: true, entryPoint: other },
        { path: 'svelte', kind: 'import-statement' as const, external: true },
      ],
      [child]: [],
      [other]: [],
    };
    capture.recordBuild(metafile(inputs as Parameters<typeof metafile>[0], { './chunk-1.js': { entryPoint: child }, './chunk-2.js': {} }));

    const { modules } = await capture.toGraph([], included);

    expect(modules.find((m) => m.id === script)!.imports).toEqual({ './Child.svelte': child, './Other.svelte': other, svelte: null });
    expect(() => new ShakeCapture().recordBuild(metafile(inputs as Parameters<typeof metafile>[0], { './chunk-1.js': {} }))).toThrow('./Child.svelte');
  });

  test('hands the shaker plain JavaScript for a .tsx module', async () => {
    const tsx = path.join(dir, 'open.tsx');
    writeFileSync(tsx, `import Child from './Child.svelte';\nexport const open = (target: HTMLElement): unknown => [Child, target, <b>x</b>];`);
    const capture = new ShakeCapture();
    capture.recordComponent(child, '<i></i>');
    capture.recordBuild(metafile({ [tsx]: [importOf('./Child.svelte', child)], [child]: [] }));

    const { modules } = await capture.toGraph([], included);

    const { code } = modules.find((m) => m.id === tsx)!;
    expect(code).not.toContain('HTMLElement');
    expect(code).not.toContain('<b>');
  });

  test('leaves the props of an island as written', async () => {
    const capture = new ShakeCapture();
    capture.recordComponent(page, `<script>import Child from './Child.svelte';</script><Child mochi:defer a />`);
    capture.recordComponent(child, '<i></i>');
    capture.recordIslands([child]);
    capture.recordBuild(metafile({ [page]: [importOf('./Child.svelte', child)], [child]: [] }));

    const { modules } = await capture.toGraph([page], included);

    expect(modules.find((m) => m.id === child)!.entry).toBe(true);
  });

  test('refuses what one graph cannot describe', async () => {
    const differs = new ShakeCapture();
    differs.recordComponent(page, 'server');
    differs.recordComponent(page, 'client');
    differs.recordBuild(metafile({ [page]: [] }));
    await expect(differs.toGraph([page], included)).rejects.toThrow('preprocess these components differently');

    const conditions = new ShakeCapture();
    for (const file of [page, child, other]) {
      conditions.recordComponent(file, '');
    }
    conditions.recordBuild(metafile({ [page]: [importOf('lib', child)], [child]: [], [other]: [] }));
    conditions.recordBuild(metafile({ [page]: [importOf('lib', other)] }));
    await expect(conditions.toGraph([page], included)).rejects.toThrow('resolves to different components');

    const unseen = new ShakeCapture();
    unseen.recordBuild(metafile({}));
    await expect(unseen.toGraph([page], included)).rejects.toThrow('Page.svelte');
  });

  test('rejects a later build that uses a component in a new place', () => {
    const capture = new ShakeCapture();
    capture.recordComponent(child, '');
    capture.recordBuild(metafile({ [page]: [importOf('./Child.svelte', child)], [script]: [], [child]: [] }));

    expect(() => capture.assertCovers(metafile({ [page]: [importOf('./Child.svelte', child)], [child]: [] }))).not.toThrow();
    expect(() => capture.assertCovers(metafile({ [page]: [], [child]: [] }))).not.toThrow();
    expect(() => capture.assertCovers(metafile({ [script]: [importOf('./Child.svelte', child)], [child]: [] }))).toThrow('open.ts uses');
    expect(() => capture.assertCovers(metafile({ [page]: [importOf('./Other.svelte', other)], [other]: [] }))).toThrow('Other.svelte');
  });
});
