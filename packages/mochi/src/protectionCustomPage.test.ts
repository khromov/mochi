import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Mochi } from './Mochi';
import { Visitor } from './__fixtures__/protection/visitor';

const FIXTURES = path.join(import.meta.dir, '__fixtures__', 'protection');

test('a custom page that passes only the original five props keeps solving on its own', async () => {
  const outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-protection-custom-'));
  const server = await Mochi.serve({
    port: 0,
    development: false,
    logger: { enabled: false },
    outDir,
    proxy: { hostHeader: 'host' },
    captcha: { bits: 8 },
    protection: { enabled: true, page: path.join(FIXTURES, 'FivePropsInterstitial.svelte') },
    routes: { '/members': Mochi.page(path.join(FIXTURES, 'Page.svelte')) },
  });
  const base = `http://localhost:${server.port}`;
  const visitor = new Visitor(base);
  try {
    expect(await (await fetch(`${base}/members`)).text()).toContain('Custom check');
    await visitor.open(`${base}/members`);
    await visitor.waitForText('[data-testid="protected-page"]', 'cleared: members');
    expect(visitor.verifyPosts).toBe(1);
  } finally {
    await visitor.close();
    server.stop(true);
    rmSync(outDir, { recursive: true, force: true });
  }
}, 30_000);
