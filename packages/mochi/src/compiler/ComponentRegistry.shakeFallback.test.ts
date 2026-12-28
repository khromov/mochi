import { afterAll, beforeAll, expect, mock, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { logger } from '../utils/log';

// Force the engine wrapper to throw so we exercise prepareShake's catch branch.
// Per-file process isolation keeps this module mock from leaking into other tests.
mock.module('./svelteShaker', () => ({
  resolveSvelteShaker: async () => ({
    name: 'svelte-shaker',
    version: '0.0.0-test',
    shakeModules: () => {
      throw new Error('boom');
    },
  }),
}));

const { ComponentRegistry } = await import('./ComponentRegistry');

function shakenSources(registry: InstanceType<typeof ComponentRegistry>): Map<string, string> {
  return (registry as unknown as { shakenSources: Map<string, string> }).shakenSources;
}

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-shake-fallback-'));
  writeFileSync(path.join(dir, 'Page.svelte'), '<p>page</p>');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

test('an engine failure falls back to an empty cache, warns, and surfaces the error for reporting', async () => {
  const warn = spyOn(logger, 'warn').mockImplementation(() => {});
  const error = spyOn(logger, 'error').mockImplementation(() => {});
  const registry = new ComponentRegistry({ development: false, optimize: true, outDir: path.join(dir, '.mochi') });
  // Pre-seed so we can prove stale source does not survive.
  shakenSources(registry).set('/stale.svelte', 'stale');

  // Resolves (does not throw) despite the engine error.
  await registry.prepareShake([path.join(dir, 'Page.svelte')]);

  // Empty cache -> every onLoad reads the original on-disk source (unshaken).
  expect(shakenSources(registry).size).toBe(0);
  expect(warn.mock.calls.some((c) => String(c[0]).includes('skipped'))).toBe(true);
  // The user is pointed at svelte-shaker's tracker so the bug can be reported,
  // and the underlying error itself is dumped so that report can be actionable.
  expect(warn.mock.calls.some((c) => String(c[0]).includes('github.com/baseballyama/svelte-shaker/issues'))).toBe(true);
  // The engine is a version range, so a regressed release can reach users — the report has to name the version.
  expect(warn.mock.calls.some((c) => String(c[0]).includes('svelte-shaker@0.0.0-test'))).toBe(true);
  expect(error.mock.calls.some((c) => c[0] instanceof Error && c[0].message === 'boom')).toBe(true);

  warn.mockRestore();
  error.mockRestore();
});
