import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Mochi } from './Mochi';
import { getImageRuntime } from './image/config';
import { resetStartupMilestones } from './lifecycle';
import { json } from './utils';

const projectDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-serve-storage-overrides-'));
const dbFile = path.join(projectDir, 'app.db');

afterAll(async () => {
  await Mochi.stop();
  resetStartupMilestones();
  rmSync(projectDir, { recursive: true, force: true });
});

test("a feature given its own storage keeps out of the app's storage database", async () => {
  let processed!: (n: number) => void;
  const done = new Promise<number>((resolve) => {
    processed = resolve;
  });
  const jobs = Mochi.queue<{ n: number }>('overrides', {
    process: async (job) => {
      processed(job.data.n);
    },
  });
  const server = await Mochi.serve({
    port: 0,
    development: false,
    logger: { enabled: false },
    outDir: path.join(projectDir, '.mochi'),
    storage: { type: 'sqlite', path: dbFile },
    queue: { queues: [jobs], storage: 'memory' },
    cron: { jobs: [Mochi.cron('nightly', '0 3 * * *', async () => {})], storage: 'memory' },
    rateLimit: { limit: 100, window: '1m', storage: 'memory' },
    image: { storage: 'file', cacheDir: path.join(projectDir, 'image-cache') },
    routes: { '/ping': Mochi.api(() => json({ ok: true })) },
  });

  await jobs.add({ n: 7 });
  expect(await done).toBe(7);
  expect((await fetch(`http://127.0.0.1:${server.port}/ping`)).status).toBe(200);
  await getImageRuntime().cache.setPlaceholder('https://example.com/a.png', 'data:image/png;base64,AAAA', 1);

  const db = new Database(dbFile, { readonly: true });
  try {
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    // Only what the internal migrations create at boot.
    expect(tables).toEqual(['mochi_cache', 'mochi_captcha_nonces', 'mochi_migrations_internal', 'mochi_rate_limit_bans', 'mochi_rate_limit_hits', 'mochi_rate_limit_violations']);
    expect(db.query('SELECT count(*) AS n FROM mochi_cache').get()).toEqual({ n: 0 });
  } finally {
    db.close();
  }
  // 'file' is the cache directory, the default an app without a database gets.
  expect(readdirSync(path.join(projectDir, 'image-cache')).length).toBeGreaterThan(0);
});
