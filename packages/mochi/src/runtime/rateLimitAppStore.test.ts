import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRouteLimiter, rateLimitAppStore, rateLimitMemoryStore } from './rateLimit';
import { startTestPostgres, type TestPostgres } from '../__fixtures__/postgres/startTestPostgres';
import { defaultQueueStorage } from '../queue';

const dir = mkdtempSync(path.join(tmpdir(), 'mochi-ratelimit-app-store-'));
let pg: TestPostgres;

beforeAll(async () => {
  pg = await startTestPostgres({ maxConnections: Infinity });
});

afterAll(async () => {
  await pg?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('rateLimitAppStore', () => {
  test("on SQLite counts hits in the app's database file", async () => {
    const file = path.join(dir, 'app.db');
    const store = rateLimitAppStore({ type: 'sqlite', path: file });
    try {
      expect((await store.hit('visitor', 60_000, 10)).count).toBe(1);
      expect((await store.hit('visitor', 60_000, 10)).count).toBe(2);
      const db = new Database(file, { readonly: true });
      expect(db.query("SELECT count FROM hitlimit WHERE key = 'visitor'").get()).toEqual({ count: 2 });
      db.close();
    } finally {
      await store.shutdown?.();
    }
  });

  test('on Postgres counts hits in mochi_rate_limit tables, and shutdown closes the pool it opened', async () => {
    const store = rateLimitAppStore({ type: 'postgres', url: pg.url });
    expect((await store.hit('visitor', 60_000, 10)).count).toBe(1);
    expect((await store.hit('visitor', 60_000, 10)).count).toBe(2);
    const rows = await pg.query<{ count: number }>("SELECT count FROM mochi_rate_limit_hits WHERE key = 'visitor'");
    expect(rows.rows).toEqual([{ count: 2 }]);

    await store.shutdown?.();
    await expect(Promise.resolve().then(() => store.hit('visitor', 60_000, 10))).rejects.toThrow();
  });

  test('a limiter on a shared store does not own it, so retiring the limiter leaves the store to its owner', () => {
    const shared = rateLimitMemoryStore();
    const onShared = createRouteLimiter({ limit: 5 }, '/a', shared);
    expect(onShared.store).toBe(shared);
    expect(onShared.ownsStore).toBe(false);

    const own = rateLimitMemoryStore();
    expect(createRouteLimiter({ limit: 5, store: own }, '/b', shared).store).toBe(own);
    expect(createRouteLimiter({ limit: 5 }, '/c').ownsStore).toBe(true);
  });
});

describe('defaultQueueStorage', () => {
  test("is the app's storage database in queue-storage form, and memory without one", () => {
    expect(defaultQueueStorage(undefined)).toBe('memory');
    expect(defaultQueueStorage({ type: 'sqlite', path: ' .db/app.sqlite ' })).toEqual({ sqlite: '.db/app.sqlite' });
    expect(defaultQueueStorage({ type: 'postgres', url: 'postgres://localhost/app' })).toEqual({ postgres: 'postgres://localhost/app' });
  });
});
