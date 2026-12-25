import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Mochi } from './Mochi';
import { Visitor } from './__fixtures__/protection/visitor';

const FIXTURES = path.join(import.meta.dir, '__fixtures__', 'protection');

test('a custom page that spreads its props gets the slider, with its own label', async () => {
  const outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-protection-slide-custom-'));
  const server = await Mochi.serve({
    port: 0,
    development: false,
    logger: { enabled: false },
    outDir,
    proxy: { hostHeader: 'host' },
    captcha: { bits: 8 },
    protection: { enabled: true, mode: 'slide', page: path.join(FIXTURES, 'SpreadInterstitial.svelte') },
    routes: { '/members': Mochi.page(path.join(FIXTURES, 'Page.svelte')) },
  });
  const base = `http://localhost:${server.port}`;
  const visitor = new Visitor(base);
  try {
    await visitor.open(`${base}/members`);
    await visitor.waitForText('.captcha-hint', 'Custom label');
    expect(visitor.text('h1')).toBe('Custom check');
    expect(visitor.verifyPosts).toBe(0);
    visitor.slideWithPointer('mouse');
    await visitor.waitForText('[data-testid="protected-page"]', 'cleared: members');
  } finally {
    await visitor.close();
    server.stop(true);
    rmSync(outDir, { recursive: true, force: true });
  }
}, 30_000);
