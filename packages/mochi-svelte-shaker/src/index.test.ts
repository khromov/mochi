import { describe, expect, test } from 'bun:test';
import type { ShakeGraph } from 'mochi-framework';
import { svelteShakerBackend } from './index';

const child = `<script>let { showBadge = false, label } = $props();</script>
{#if showBadge}<span class="badge">★</span>{/if}
<strong>{label}</strong>
<style>.badge { color: gold; } .unused { color: red; }</style>`;

function graph(parent: string): ShakeGraph {
  return {
    modules: [
      { id: '/app/Child.svelte', kind: 'svelte', code: child, imports: {}, entry: false },
      { id: '/app/Parent.svelte', kind: 'svelte', code: parent, imports: { './Child.svelte': '/app/Child.svelte' }, entry: true },
    ],
    preserve: [],
  };
}

describe('svelteShakerBackend', () => {
  test('identifies itself with the resolved engine version', () => {
    expect(svelteShakerBackend.name).toBe('svelte-shaker');
    expect(svelteShakerBackend.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('folds a never-varying prop, drops its dead branch and unused CSS', async () => {
    const files = await svelteShakerBackend.shake(
      graph(`<script>import Child from './Child.svelte';</script>
<Child label="hello" />
<Child label="world" />`),
    );
    const slimmed = files['/app/Child.svelte'];
    expect(slimmed).toBeDefined();
    expect(slimmed).not.toContain('showBadge');
    expect(slimmed).not.toContain('{#if');
    expect(slimmed).not.toContain('.unused');
    expect(slimmed).toContain('label'); // genuinely varying prop kept
  });

  // A stripped directive is invisible downstream: the shaken source feeds the mochi preprocessor, which
  // early-returns when no `mochi:` directive remains, so the island silently degrades to a plain component.
  test('preserves mochi: directives on call sites', async () => {
    const files = await svelteShakerBackend.shake(
      graph(`<script>import Child from './Child.svelte';</script>
<Child mochi:hydrate label="hello" />
<Child mochi:defer:visible label="world" />`),
    );
    // Folding through the island call sites proves the shake really ran — without it an engine that
    // returned every source verbatim would satisfy the directive assertions below.
    expect(files['/app/Child.svelte']).not.toContain('showBadge');

    const slimmed = files['/app/Parent.svelte'];
    expect(slimmed).toContain('mochi:hydrate');
    expect(slimmed).toContain('mochi:defer:visible');
    // Regular attributes survive too — distinguishes a directive-only drop from an all-attribute drop.
    expect(slimmed).toContain('label="hello"');
    expect(slimmed).toContain('label="world"');
  });
});
