import { describe, expect, test } from 'bun:test';
import type { ShakeModule } from 'mochi-framework';
import { svelteShakerBackend } from './index';

const CHILD = `<script>let { showBadge = false, label } = $props();</script>
{#if showBadge}<span class="badge">★</span>{/if}
<strong>{label}</strong>
<style>.badge { color: gold; } .unused { color: red; }</style>`;

function component(id: string, code: string, imports: ShakeModule['imports'] = {}, entry = false): ShakeModule {
  return { id, kind: 'svelte', code, imports, entry };
}

describe('svelteShakerBackend', () => {
  test('identifies itself with the resolved engine version', () => {
    expect(svelteShakerBackend.name).toBe('svelte-shaker');
    expect(svelteShakerBackend.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('folds a never-varying prop, drops its dead branch and unused CSS', async () => {
    const shaken = await svelteShakerBackend.shakeModules([
      component('/Child.svelte', CHILD),
      component(
        '/Page.svelte',
        `<script>import Child from './Child.svelte';</script>\n<Child label="hello" /><Child label="world" />`,
        { './Child.svelte': '/Child.svelte' },
        true,
      ),
    ]);

    expect([...shaken.keys()].sort()).toEqual(['/Child.svelte', '/Page.svelte']);
    const slimmed = shaken.get('/Child.svelte');
    expect(slimmed).not.toContain('showBadge'); // folded — never varies
    expect(slimmed).not.toContain('{#if'); // dead branch removed
    expect(slimmed).not.toContain('.unused'); // CSS narrowed
    expect(slimmed).toContain('label'); // genuinely varying prop kept
  });

  test('leaves the props of an entry as written', async () => {
    const shaken = await svelteShakerBackend.shakeModules([component('/Child.svelte', CHILD, {}, true)]);
    expect(shaken.get('/Child.svelte')).toContain('{#if showBadge}');
  });

  // A stripped directive is invisible downstream: the shaken source feeds the mochi preprocessor, which
  // early-returns when no `mochi:` directive remains, so the island silently degrades to a plain component.
  test('preserves mochi: directives on call sites', async () => {
    const shaken = await svelteShakerBackend.shakeModules([
      component('/Child.svelte', CHILD),
      component(
        '/Page.svelte',
        `<script>import Child from './Child.svelte'; let { off = false } = $props();</script>
<Child mochi:hydrate label="hello" />
<Child mochi:defer:visible={{ rootMargin: '10px' }} label="world" />`,
        { './Child.svelte': '/Child.svelte' },
      ),
      component('/Root.svelte', `<script>import Page from './Page.svelte';</script>\n<Page />`, { './Page.svelte': '/Page.svelte' }, true),
    ]);

    // Both components are rewritten, so an engine that returned every source verbatim would not pass.
    expect(shaken.get('/Child.svelte')).not.toContain('showBadge');
    const page = shaken.get('/Page.svelte');
    expect(page).not.toContain('off');
    expect(page).toContain('mochi:hydrate label="hello"');
    expect(page).toContain(`mochi:defer:visible={{ rootMargin: '10px' }} label="world"`);
  });

  test('returns an empty map for a graph with no components', async () => {
    expect((await svelteShakerBackend.shakeModules([])).size).toBe(0);
  });
});
