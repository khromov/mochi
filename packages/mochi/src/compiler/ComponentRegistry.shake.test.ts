import { afterEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { MochiSvelteShakerOptions } from '../types';
import { logger } from '../utils/log';
import type { ShakeGraph } from './svelteShaker';

// The engine now lives in the optional `@mochi-framework/svelte-shaker` add-on, which owns its own real-engine tests.
// What's under test here is the framework's plumbing around it — gating, exclude globs, the cache, the size report — so
// a deterministic stub is a better fixture than the engine, whose exact output can shift on a version bump.
// Per-file process isolation keeps this module mock from leaking into other tests.
mock.module('./svelteShaker', () => ({
  resolveSvelteShaker: async () => ({
    name: 'stub-shaker',
    version: '0.0.0-test',
    // Only Child and Label are slimmed; the rest comes back verbatim, as from the engine, which returns every component.
    shake: async ({ modules }: ShakeGraph) =>
      Object.fromEntries(
        modules
          .filter((m) => m.kind === 'svelte')
          .map((m) => [
            m.id,
            m.id.endsWith('Child.svelte') ? m.code.replace(/showBadge/g, 'x').replace('.unused { color: red; }', '') : m.code.replace("let { label = 'L' } = $props(); ", ''),
          ]),
      ),
  }),
}));

const { ComponentRegistry } = await import('./ComponentRegistry');

/** Read the registry's private slimmed-source cache for assertions. */
function shakenSources(registry: InstanceType<typeof ComponentRegistry>): Map<string, string> {
  return (registry as unknown as { shakenSources: Map<string, string> }).shakenSources;
}

function makeRegistry(opt: boolean | MochiSvelteShakerOptions): InstanceType<typeof ComponentRegistry> {
  return new ComponentRegistry({ development: false, optimize: opt });
}

/** A two-component app where `Child`'s `showBadge` prop never varies (foldable). */
function writeFoldableApp(): { dir: string; child: string; parent: string } {
  const dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-shake-reg-'));
  const child = path.join(dir, 'Child.svelte');
  const parent = path.join(dir, 'Parent.svelte');
  writeFileSync(
    child,
    `<script>let { showBadge = false, label } = $props();</script>
{#if showBadge}<span class="badge">★</span>{/if}
<strong>{label}</strong>
<style>.badge { color: gold; } .unused { color: red; }</style>`,
  );
  writeFileSync(
    parent,
    `<script>import Child from './Child.svelte';</script>
<Child label="hello" />
<Child label="world" />`,
  );
  return { dir, child, parent };
}

describe('ComponentRegistry.prepareShake', () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  test('keeps a component in runes mode when the shaker removed its last rune', async () => {
    dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-shake-reg-'));
    const label = path.join(dir, 'Label.svelte');
    const page = path.join(dir, 'Page.svelte');
    writeFileSync(label, `<script>let { label = 'L' } = $props(); let n = 0;</script><button onclick={() => { n += 1; }}>{n}</button>`);
    writeFileSync(page, `<script>import Label from './Label.svelte';</script><Label />`);
    const registry = makeRegistry(true);

    await registry.prepareShake([page]);

    expect(shakenSources(registry).get(label)).toStartWith('<svelte:options runes={true} /><script>let n = 0;');
  });

  test('slims a component and caches its source by absolute path', async () => {
    const app = writeFoldableApp();
    dir = app.dir;
    const registry = makeRegistry(true);

    await registry.prepareShake([app.parent]);

    const cache = shakenSources(registry);
    // Unchanged, so it compiles from disk...
    expect(cache.has(app.parent)).toBe(false);
    const slimmedChild = cache.get(app.child);
    // ...while Child's entry is the slimmed output: prop folded, CSS gone.
    expect(slimmedChild).toBeDefined();
    expect(slimmedChild).not.toContain('showBadge');
    expect(slimmedChild).not.toContain('.unused');
  });

  test('exclude leaves the matched component out of the cache (compiles from disk)', async () => {
    const app = writeFoldableApp();
    dir = app.dir;
    const registry = makeRegistry({ enabled: true, exclude: ['**/Child.svelte'] });

    await registry.prepareShake([app.parent]);

    // Absent from the cache, so the onLoad handler falls back to disk.
    expect(shakenSources(registry).has(app.child)).toBe(false);
  });

  test('logs a per-component before → after breakdown', async () => {
    const app = writeFoldableApp();
    dir = app.dir;
    const info = spyOn(logger, 'info');
    const registry = makeRegistry({ enabled: true });

    await registry.prepareShake([app.parent]);

    const lines = info.mock.calls.map((c) => String(c[0]));
    // One of the two scanned components changed, so the count distinguishes changed from scanned.
    expect(lines.some((l) => /slimmed 1 of 2 component/.test(l))).toBe(true);
    expect(lines.some((l) => l.includes('→'))).toBe(true);
    info.mockRestore();
  });

  test('enabled: false skips shaking even when options object is present', async () => {
    const app = writeFoldableApp();
    dir = app.dir;
    const registry = makeRegistry({ enabled: false });

    await registry.prepareShake([app.parent]);

    expect(shakenSources(registry).size).toBe(0);
  });
});
