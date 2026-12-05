import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { MemoryNonceStore, SqlNonceStore, nonceStoreTuning } from './nonceStore';
import { SqliteStorage } from '../cache/cache-storage';
import { sqlStorageFor } from '../cache/sql-storage';
import { startTestPostgres, type TestPostgres } from '../__fixtures__/postgres/startTestPostgres';
import { startTcpProxy } from '../__fixtures__/postgres/tcpProxy';
import type { MochiStorage } from '../migrations/storage';
import { sqlClientStats, sqlClientTuning } from '../utils/sqlClient';

const dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-nonce-test-'));

// Every store is tracked so afterAll can close its handle before removing the temp dir, which Windows requires.
const stores: SqlNonceStore[] = [];
function sqlStore(storage: MochiStorage): SqlNonceStore {
  const store = new SqlNonceStore(storage);
  stores.push(store);
  return store;
}
const sqlite = (name: string): MochiStorage => ({ type: 'sqlite', path: path.join(dir, name) });

let pg: TestPostgres;

beforeAll(async () => {
  pg = await startTestPostgres({ maxConnections: Infinity });
});

afterAll(async () => {
  for (const store of stores) {
    await store.close();
  }
  await pg?.close();
  rmSync(dir, { recursive: true, force: true });
});

const future = () => Date.now() + 60_000;

describe('MemoryNonceStore', () => {
  test('a nonce is consumable exactly once', () => {
    const store = new MemoryNonceStore();
    expect(store.consume('a', future())).toBe(true);
    expect(store.consume('a', future())).toBe(false);
  });

  test('an expired nonce is pruned and consumable again', () => {
    const store = new MemoryNonceStore();
    expect(store.consume('a', Date.now() - 1)).toBe(true);
    expect(store.consume('a', future())).toBe(true);
  });
});

describe('SqlNonceStore (sqlite)', () => {
  test('rejects anything that is not a database descriptor', () => {
    expect(() => new SqlNonceStore({ type: 'sqlite', path: ':memory:' })).toThrow(/SqlNonceStore: expected/);
    expect(() => new SqlNonceStore('nonces.sqlite' as unknown as MochiStorage)).toThrow(/SqlNonceStore: expected/);
  });

  test('a nonce is consumable exactly once', async () => {
    const store = sqlStore(sqlite('once.sqlite'));
    expect(await store.consume('a', future())).toBe(true);
    expect(await store.consume('a', future())).toBe(false);
  });

  test('concurrent consumes of one nonce let exactly one through', async () => {
    const store = sqlStore(sqlite('race.sqlite'));
    const results = await Promise.all(Array.from({ length: 20 }, () => store.consume('a', future())));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('an expired nonce is pruned and consumable again', async () => {
    const store = sqlStore(sqlite('expired.sqlite'));
    expect(await store.consume('a', Date.now() - 1)).toBe(true);
    expect(await store.consume('a', future())).toBe(true);
  });

  test('seen nonces survive across store instances on the same file', async () => {
    const storage = sqlite('persist.sqlite');
    expect(await sqlStore(storage).consume('a', future())).toBe(true);
    expect(await sqlStore(storage).consume('a', future())).toBe(false);
  });

  // There is no background sweeper: pruning rides on consume. That's sound only because a row can't appear without a
  // consume, so the table stays bounded by what was spent inside the expiry window rather than growing forever.
  test('expired rows are pruned by later consumes, so the table stays bounded', async () => {
    const storage = sqlite('bounded.sqlite');
    const store = sqlStore(storage);
    for (let i = 0; i < 50; i++) {
      await store.consume(`expired-${i}`, Date.now() - 1);
    }
    await store.consume('live', future());
    const db = new Database(path.join(dir, 'bounded.sqlite'), { readonly: true });
    expect((db.query('SELECT count(*) AS n FROM mochi_captcha_nonces').get() as { n: number }).n).toBe(1);
    db.close();
  });

  test('prunes via an index rather than scanning the table', async () => {
    await sqlStore(sqlite('indexed.sqlite')).consume('a', future());
    const db = new Database(path.join(dir, 'indexed.sqlite'), { readonly: true });
    const plan = db
      .query('EXPLAIN QUERY PLAN DELETE FROM mochi_captcha_nonces WHERE expires_at < ?')
      .all(Date.now())
      .map((r) => (r as { detail: string }).detail)
      .join(' ');
    db.close();
    expect(plan).toContain('USING INDEX mochi_captcha_nonces_expires_at_idx');
    expect(plan).not.toContain('SCAN mochi_captcha_nonces');
  });

  test('waits out a write transaction another connection in this process holds, instead of failing on it', async () => {
    const file = path.join(dir, 'busy.sqlite');
    const store = sqlStore({ type: 'sqlite', path: file });
    expect(await store.consume('first', future())).toBe(true);

    // What an app does around an await: BEGIN, some work on the event loop, COMMIT. A blocking wait could never
    // outlast it, because the transaction needs the thread to finish.
    const app = new Database(file);
    app.run('BEGIN IMMEDIATE');
    setTimeout(() => app.run('COMMIT'), 150);
    try {
      expect(await store.consume('second', future())).toBe(true);
      expect(await store.consume('second', future())).toBe(false);
    } finally {
      app.close();
    }
  });

  test("leaves the database's journal mode alone, and shares one connection with a cache storage that switches it to WAL", async () => {
    const file = path.join(dir, 'shared.sqlite');
    const storage: MochiStorage = { type: 'sqlite', path: file };
    const journalMode = () => {
      const db = new Database(file, { readonly: true });
      const { journal_mode } = db.query('PRAGMA journal_mode').get() as { journal_mode: string };
      db.close();
      return journal_mode;
    };
    const before = sqlClientStats();
    const store = sqlStore(storage);
    expect(await store.consume('a', future())).toBe(true);
    expect(journalMode()).toBe('delete');

    const cache = new SqliteStorage({ path: file, purgeInterval: 0 });
    try {
      await cache.setItem('k', { value: 1, createdAt: 0 });
      expect(journalMode()).toBe('wal');
      expect(sqlClientStats()).toEqual({ clients: before.clients + 1, references: before.references + 2 });
      expect(await store.consume('a', future())).toBe(false);
      expect(await store.consume('b', future())).toBe(true);
      expect(await cache.getItem('k')).toEqual({ value: 1, createdAt: 0 });
    } finally {
      await cache.dispose();
    }
    expect(sqlClientStats()).toEqual({ clients: before.clients + 1, references: before.references + 1 });
    expect(await store.consume('b', future())).toBe(false);
    await store.close();
    expect(sqlClientStats()).toEqual(before);
  });

  test('a first consume and a first cache write that start together on a new file both succeed', async () => {
    for (let round = 0; round < 5; round++) {
      const storage: MochiStorage = { type: 'sqlite', path: path.join(dir, `cold-${round}.sqlite`) };
      const store = sqlStore(storage);
      const cache = sqlStorageFor(storage, { purgeInterval: 0 });
      try {
        const [consumed] = await Promise.all([store.consume('a', future()), cache.setItem('k', { value: round, createdAt: 0 })]);
        expect(consumed).toBe(true);
        expect(await cache.getItem('k')).toEqual({ value: round, createdAt: 0 });
      } finally {
        await cache.dispose();
      }
    }
  });

  test('a consume waiting for the lock is not cut off when a cache storage joins the connection', async () => {
    const file = path.join(dir, 'joined.sqlite');
    const store = sqlStore({ type: 'sqlite', path: file });
    expect(await store.consume('first', future())).toBe(true);

    const app = new Database(file);
    const cache = new SqliteStorage({ path: file, purgeInterval: 0 });
    try {
      app.run('BEGIN IMMEDIATE');
      setTimeout(() => app.run('COMMIT'), 150);
      const consuming = store.consume('second', future());
      await Bun.sleep(20);
      const [consumed] = await Promise.all([consuming, cache.setItem('k', { value: 1, createdAt: 0 })]);
      expect(consumed).toBe(true);
    } finally {
      app.close();
      await cache.dispose();
    }
  });

  test('close() lets a consume that is under way finish, and leaves no reference behind', async () => {
    const file = path.join(dir, 'close-mid-consume.sqlite');
    const before = sqlClientStats();
    const store = sqlStore({ type: 'sqlite', path: file });
    expect(await store.consume('first', future())).toBe(true);

    // Held so the consume is still on its first statement when close() arrives.
    const app = new Database(file);
    try {
      app.run('BEGIN IMMEDIATE');
      setTimeout(() => app.run('COMMIT'), 150);
      const consuming = store.consume('second', future());
      await Bun.sleep(20);
      const closing = store.close();
      expect(await consuming).toBe(true);
      await closing;
    } finally {
      app.close();
    }
    expect(sqlClientStats()).toEqual(before);
    expect(await store.consume('second', future())).toBe(false);
  });

  test("gets its table from the framework's internal migrations, applied to the file before first use", async () => {
    const file = path.join(dir, 'schema.sqlite');
    await sqlStore({ type: 'sqlite', path: file }).consume('a', future());
    const db = new Database(file, { readonly: true });
    const tables = (db.query("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
    const tracked = db.query('SELECT id, name FROM mochi_migrations_internal ORDER BY id').all();
    db.close();
    expect(tables).toEqual(['mochi_cache', 'mochi_captcha_nonces', 'mochi_migrations_internal', 'mochi_rate_limit_bans', 'mochi_rate_limit_hits', 'mochi_rate_limit_violations']);
    expect(tracked).toEqual([
      { id: 1, name: 'mochi_cache' },
      { id: 2, name: 'mochi_captcha_nonces' },
      { id: 3, name: 'mochi_rate_limit' },
    ]);
  });
});

describe('SqlNonceStore (postgres)', () => {
  test('a nonce is consumable exactly once, across instances and under concurrency', async () => {
    const storage: MochiStorage = { type: 'postgres', url: pg.url };
    const store = sqlStore(storage);
    expect(await store.consume('a', future())).toBe(true);
    expect(await store.consume('a', future())).toBe(false);
    expect(await sqlStore(storage).consume('a', future())).toBe(false);

    const results = await Promise.all(Array.from({ length: 20 }, () => store.consume('b', future())));
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('a token that never expires is still stored and refused the second time', async () => {
    const store = sqlStore({ type: 'postgres', url: pg.url });
    expect(await store.consume('forever', Number.POSITIVE_INFINITY)).toBe(true);
    expect(await store.consume('forever', Number.POSITIVE_INFINITY)).toBe(false);
  });

  test('a database that stops answering rejects the consume at the statement limit, and a new client is used afterwards', async () => {
    const defaults = { ...nonceStoreTuning };
    nonceStoreTuning.statementTimeoutMs = 300;
    const proxy = startTcpProxy(pg.port);
    const store = sqlStore({ type: 'postgres', url: `postgres://postgres:postgres@127.0.0.1:${proxy.port}/postgres` });
    try {
      expect(await store.consume('before', future())).toBe(true);
      const opened = proxy.accepted();

      proxy.stallQueries(true);
      const started = performance.now();
      await expect(store.consume('during', future())).rejects.toThrow('statement exceeded 300ms');
      expect(performance.now() - started).toBeLessThan(3_000);

      proxy.stallQueries(false);
      expect(await store.consume('after', future())).toBe(true);
      expect(await store.consume('after', future())).toBe(false);
      expect(proxy.accepted()).toBeGreaterThan(opened);
    } finally {
      Object.assign(nonceStoreTuning, defaults);
      await store.close();
      proxy.close();
    }
  });

  test('shares one connection pool with a cache storage on the same database', async () => {
    const proxy = startTcpProxy(pg.port);
    const storage = { type: 'postgres', url: `postgres://postgres:postgres@127.0.0.1:${proxy.port}/postgres` } as const;
    const before = sqlClientStats();
    const store = sqlStore(storage);
    const cache = sqlStorageFor(storage, { namespace: 'nonce-sharing', purgeInterval: 0 });
    try {
      expect(await store.consume('first', future())).toBe(true);
      const results = await Promise.all([
        ...Array.from({ length: 20 }, (_, i) => store.consume(`shared-${i}`, future())),
        ...Array.from({ length: 20 }, (_, i) => cache.setItem(`k${i}`, { value: i, createdAt: 0 })),
      ]);
      expect(results.filter((consumed) => consumed === true)).toHaveLength(20);
      expect(sqlClientStats()).toEqual({ clients: before.clients + 1, references: before.references + 2 });
      // Each with a pool of its own would have opened more between them.
      expect(proxy.open()).toBeLessThanOrEqual(sqlClientTuning.poolMax);
      // The pool the nonce store opened is the one the cache joined: nothing but it and the migration run's own connection was ever opened.
      expect(proxy.accepted()).toBeLessThanOrEqual(sqlClientTuning.poolMax + 1);
    } finally {
      await cache.dispose();
      await store.close();
      proxy.close();
    }
    expect(sqlClientStats()).toEqual(before);
  });

  test('an expired nonce is pruned and consumable again', async () => {
    const store = sqlStore({ type: 'postgres', url: pg.url });
    expect(await store.consume('expired', Date.now() - 1)).toBe(true);
    expect(await store.consume('expired', future())).toBe(true);
    const rows = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM mochi_captcha_nonces WHERE nonce = 'expired'");
    expect(rows.rows[0]!.n).toBe(1);
  });
});
