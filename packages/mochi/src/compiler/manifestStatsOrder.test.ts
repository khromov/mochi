import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ComponentRegistry } from './ComponentRegistry';

const outDir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-stats-order-'));

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

test('toManifest orders stats outputs and their inputs and imports, without touching the live stats', () => {
  const registry = new ComponentRegistry({ development: false, outDir });
  const live = {
    outputs: [
      { name: 'b.js', size: 1, inputs: [], imports: [] },
      {
        name: 'a.js',
        size: 2,
        inputs: [
          { path: 'src/z.ts', size: 1 },
          { path: 'src/y.ts', size: 1 },
          { path: 'src/big.ts', size: 9 },
        ],
        imports: ['c.js', 'b.js'],
      },
    ],
  };
  (registry as unknown as { clientStats: typeof live }).clientStats = live;
  expect(registry.toManifest().stats).toEqual({
    outputs: [
      {
        name: 'a.js',
        size: 2,
        inputs: [
          { path: 'src/big.ts', size: 9 },
          { path: 'src/y.ts', size: 1 },
          { path: 'src/z.ts', size: 1 },
        ],
        imports: ['b.js', 'c.js'],
      },
      { name: 'b.js', size: 1, inputs: [], imports: [] },
    ],
  });
  expect(live.outputs[1]!.inputs[0]!.path).toBe('src/z.ts');
});
