import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT = path.join(import.meta.dir, 'site-health.ts');

// A stand-in for Chrome that records the flags it was launched with and then exits, so no real browser is needed.
describe.skipIf(process.platform === 'win32')('site-health Chrome flags', () => {
  let dir: string;
  let fakeChrome: string;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'site-health-'));
    fakeChrome = path.join(dir, 'chrome');
    writeFileSync(fakeChrome, '#!/bin/sh\nprintf \'%s\\n\' "$@" > "$FAKE_CHROME_LOG"\nexit 1\n');
    chmodSync(fakeChrome, 0o755);
    server = Bun.serve({
      port: 0,
      fetch: () => new Response('<urlset><url><loc>https://mochi.fast/</loc></url></urlset>'),
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  const chromeArgv = async (ci: string | undefined) => {
    const log = path.join(dir, `argv-${ci ?? 'local'}.log`);
    const env: Record<string, string | undefined> = { ...process.env, BUN_CHROME_PATH: fakeChrome, FAKE_CHROME_LOG: log, CI: ci };
    if (ci === undefined) {
      delete env.CI;
    }
    const proc = Bun.spawn(['bun', SCRIPT, `http://127.0.0.1:${server.port}`, '--report', path.join(dir, 'REPORT.md')], {
      env,
      stdout: 'ignore',
      stderr: 'ignore',
    });
    expect(await proc.exited).toBe(2);
    return (await Bun.file(log).text()).split('\n');
  };

  test('keeps the Chrome sandbox on outside CI', async () => {
    expect(await chromeArgv(undefined)).not.toContain('--no-sandbox');
  });

  test('keeps the Chrome sandbox on when CI is explicitly off', async () => {
    expect(await chromeArgv('false')).not.toContain('--no-sandbox');
    expect(await chromeArgv('0')).not.toContain('--no-sandbox');
  });

  test('disables the Chrome sandbox under CI, where runners cannot initialize it', async () => {
    expect(await chromeArgv('true')).toContain('--no-sandbox');
  });
});

const CHROME = process.env.BUN_CHROME_PATH ?? ['google-chrome', 'chromium', 'chromium-browser'].map((name) => Bun.which(name)).find(Boolean);

// Reading the rendered DOM needs a real browser, so this runs wherever one is on the PATH.
describe.skipIf(!CHROME || process.platform === 'win32')('site-health island failures', () => {
  let dir: string;
  let server: ReturnType<typeof Bun.serve>;

  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'site-health-islands-'));
    const stub = '<mochi-island-failure data-component="Broken"></mochi-island-failure>';
    server = Bun.serve({
      port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === '/sitemap.xml') {
          return new Response(['/broken/', '/fine/', '/demos/island-depth/'].map((page) => `<url><loc>https://mochi.fast${page}</loc></url>`).join(''));
        }
        return new Response(`<!doctype html><title>page</title><p>content</p>${pathname === '/fine/' ? '' : stub}`, { headers: { 'Content-Type': 'text/html' } });
      },
    });
  });

  afterAll(() => {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  });

  test('a page showing a failure stub fails, unless its islands fail on purpose', async () => {
    const report = path.join(dir, 'REPORT.md');
    const proc = Bun.spawn(['bun', SCRIPT, `http://127.0.0.1:${server.port}`, '--report', report], {
      env: { ...process.env, BUN_CHROME_PATH: CHROME },
      stdout: 'ignore',
      stderr: 'ignore',
    });
    expect(await proc.exited).toBe(1);
    const failures = (await Bun.file(report).text()).split('## ✅ Passed')[0]!;
    expect(failures).toContain('/broken/');
    expect(failures).toContain('Island "Broken" failed and rendered its failure stub');
    expect(failures).not.toContain('/fine/');
    expect(failures).not.toContain('/demos/island-depth/');
  }, 120_000);
});
