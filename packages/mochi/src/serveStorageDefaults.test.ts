import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Mochi } from './Mochi';
import { MochiCache } from './cache/cache';
import { getImageRuntime } from './image/config';
import { resetStartupMilestones } from './lifecycle';
import { json } from './utils';
import { sqlClientStats } from './utils/sqlClient';

const projectDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-serve-storage-defaults-'));
const dbFile = path.join(projectDir, 'app.db');

afterAll(async () => {
  await Mochi.stop();
  resetStartupMilestones();
  rmSync(projectDir, { recursive: true, force: true });
});

// Created before the app starts, as a module-scope cache is.
const greetings = new MochiCache({ namespace: 'greetings', minTimeToStale: 60_000, maxTimeToLive: 120_000 });

test('with a storage database and nothing else configured, queues, cron, rate limits, caches and the image cache all keep their state in it', async () => {
  let processed!: (n: number) => void;
  const done = new Promise<number>((resolve) => {
    processed = resolve;
  });
  const jobs = Mochi.queue<{ n: number }>('defaults', {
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
    queue: { queues: [jobs] },
    cron: { jobs: [Mochi.cron('nightly', '0 3 * * *', async () => {})] },
    rateLimit: { limit: 100, window: '1m' },
    routes: { '/ping': Mochi.api(async () => json({ ok: true, greeting: await greetings.fetch('hello', () => 'hi') })) },
  });

  await jobs.add({ n: 7 });
  expect(await done).toBe(7);
  expect((await fetch(`http://127.0.0.1:${server.port}/ping`)).status).toBe(200);
  await getImageRuntime().cache.setPlaceholder('https://example.com/a.png', 'data:image/png;base64,AAAA', 1);

  const db = new Database(dbFile, { readonly: true });
  const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
  const count = (sql: string) => (db.query(sql).get() as { n: number }).n;
  try {
    // SQLite has no schemas, so the queue and cron tables carry theirs as a name prefix.
    expect(tables).toContain('mochi_queue.job');
    expect(tables).toContain('mochi_cron.schedule');
    expect(count('SELECT count(*) AS n FROM "mochi_queue.job"')).toBe(1);
    expect(count('SELECT count(*) AS n FROM "mochi_cron.schedule"')).toBe(1);
    expect(count('SELECT count(*) AS n FROM mochi_rate_limit_hits')).toBe(1);
    expect(count("SELECT count(*) AS n FROM mochi_cache WHERE namespace = 'mochi-image'")).toBe(1);
    expect(count("SELECT count(*) AS n FROM mochi_cache WHERE namespace = 'greetings'")).toBe(1);
  } finally {
    db.close();
  }

  await Mochi.stop();
  expect(sqlClientStats()).toEqual({ clients: 0, references: 0 });
});
