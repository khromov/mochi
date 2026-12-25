import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqlRateLimitStore, rateLimitSqlStoreTuning } from './rateLimitSqlStore';
import { sqlStorageFor } from '../cache/sql-storage';
import { startTestPostgres, type TestPostgres } from '../__fixtures__/postgres/startTestPostgres';
import { startTcpProxy, type TcpProxy } from '../__fixtures__/postgres/tcpProxy';
import type { MochiStorage } from '../migrations/storage';
import { sqlClientStats, sqlClientTuning } from '../utils/sqlClient';

const dir = mkdtempSync(path.join(tmpdir(), 'mochi-ratelimit-sql-'));
const tuningDefaults = { ...rateLimitSqlStoreTuning };
const clientTuningDefaults = { ...sqlClientTuning };
const stores: SqlRateLimitStore[] = [];
const proxies: TcpProxy[] = [];
let pg: TestPostgres;

function storeOn(storage: MochiStorage): SqlRateLimitStore {
  const store = new SqlRateLimitStore(storage);
  stores.push(store);
  return store;
}
const sqlite = (name: string): MochiStorage => ({ type: 'sqlite', path: path.join(dir, name) });

function throughProxy(): { proxy: TcpProxy; storage: MochiStorage } {
  const proxy = startTcpProxy(pg.port);
  proxies.push(proxy);
  return { proxy, storage: { type: 'postgres', url: `postgres://postgres:postgres@127.0.0.1:${proxy.port}/postgres` } };
}

beforeAll(async () => {
  pg = await startTestPostgres({ maxConnections: Infinity });
});

afterEach(async () => {
  Object.assign(rateLimitSqlStoreTuning, tuningDefaults);
  Object.assign(sqlClientTuning, clientTuningDefaults);
  for (const proxy of proxies) {
    proxy.stallQueries(false);
  }
  for (const store of stores.splice(0)) {
    await store.shutdown();
  }
  for (const proxy of proxies.splice(0)) {
    proxy.close();
  }
});

afterAll(async () => {
  await pg?.close();
  rmSync(dir, { recursive: true, force: true });
});

for (const backend of ['sqlite', 'postgres'] as const) {
  const storageFor = (name: string): MochiStorage => (backend === 'sqlite' ? sqlite(`${name}.sqlite`) : { type: 'postgres', url: pg.url });

  describe(`SqlRateLimitStore (${backend})`, () => {
    test('counts the hits of a key within its window, and starts over once the window has ended', async () => {
      const store = storeOn(storageFor('window'));
      const first = await store.hit(`${backend}-visitor`, 60_000);
      expect(first.count).toBe(1);
      expect(first.resetAt).toBeGreaterThan(Date.now());
      expect(await store.hit(`${backend}-visitor`, 60_000)).toEqual({ count: 2, resetAt: first.resetAt });
      expect((await store.hit(`${backend}-someone-else`, 60_000)).count).toBe(1);

      expect((await store.hit(`${backend}-brief`, 30)).count).toBe(1);
      await Bun.sleep(60);
      const restarted = await store.hit(`${backend}-brief`, 60_000);
      expect(restarted.count).toBe(1);
      expect(restarted.resetAt).toBeGreaterThan(Date.now() + 30_000);
    });

    test('keeps bans and violations, and reset() forgets a key entirely', async () => {
      const store = storeOn(storageFor('bans'));
      const key = `${backend}-abuser`;
      expect(await store.isBanned(key)).toBe(false);
      expect(await store.recordViolation(key, 60_000)).toBe(1);
      expect(await store.recordViolation(key, 60_000)).toBe(2);
      await store.ban(key, 60_000);
      expect(await store.isBanned(key)).toBe(true);
      await store.hit(key, 60_000);

      await store.reset(key);
      expect(await store.isBanned(key)).toBe(false);
      expect((await store.hit(key, 60_000)).count).toBe(1);
      expect(await store.recordViolation(key, 60_000)).toBe(1);

      await store.ban(`${backend}-briefly`, 20);
      await Bun.sleep(50);
      expect(await store.isBanned(`${backend}-briefly`)).toBe(false);
    });

    test('a key of any content or length counts on its own, and never makes the checks of other keys fail', async () => {
      const store = storeOn(storageFor('odd-keys'));
      const visitor = `${backend}-odd-visitor`;
      expect((await store.hit(visitor, 60_000)).count).toBe(1);

      // What a `key` callback can return from a header or a body: a NUL byte, more than a Postgres index entry holds,
      // and lone surrogates, which UTF-8 turns into one and the same replacement character.
      const tooLongToIndex = `${backend}-${Array.from({ length: 200 }, () => crypto.randomUUID()).join('')}`;
      const odd = [`${backend}\0a`, `${backend}\0b`, tooLongToIndex, `${backend}\ud800`, `${backend}\ud801`, `${backend}\ufffd`];
      for (const key of odd) {
        expect((await store.hit(key, 60_000)).count).toBe(1);
        expect(await store.isBanned(key)).toBe(false);
        expect(await store.recordViolation(key, 60_000)).toBe(1);
      }
      await store.ban(odd[0]!, 60_000);
      expect(await Promise.all(odd.map((key) => store.isBanned(key)))).toEqual([true, false, false, false, false, false]);
      await store.reset(odd[0]!);
      expect(await store.isBanned(odd[0]!)).toBe(false);

      expect((await store.hit(visitor, 60_000)).count).toBe(2);
    });
  });
}

describe('SqlRateLimitStore lifecycle', () => {
  test('opens nothing until its first check, then makes the directory and the tables itself', async () => {
    const file = path.join(dir, 'not', 'there', 'yet', 'limits.sqlite');
    const before = sqlClientStats();
    const store = storeOn({ type: 'sqlite', path: file });
    expect(existsSync(path.dirname(file))).toBe(false);
    expect(sqlClientStats()).toEqual(before);

    expect((await store.hit('visitor', 60_000)).count).toBe(1);
    const db = new Database(file, { readonly: true });
    // The key is stored as its digest, so nothing a request put in it reaches the database.
    expect(db.query('SELECT key, count FROM mochi_rate_limit_hits').all()).toEqual([{ key: expect.stringMatching(/^[0-9a-f]{64}$/), count: 1 }]);
    expect(db.query('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    db.close();
  });

  test('uses the connection a cache storage on the same database uses, and gives it up on shutdown', async () => {
    const storage = sqlite('shared.sqlite');
    const before = sqlClientStats();
    const store = storeOn(storage);
    const cache = sqlStorageFor(storage, { purgeInterval: 0 });
    try {
      await store.hit('visitor', 60_000);
      await cache.setItem('k', { value: 1, createdAt: 0 });
      expect(sqlClientStats()).toEqual({ clients: before.clients + 1, references: before.references + 2 });

      await store.shutdown();
      expect(sqlClientStats()).toEqual({ clients: before.clients + 1, references: before.references + 1 });
      // A later check takes the connection again, and finds the counter where it left it.
      expect((await store.hit('visitor', 60_000)).count).toBe(2);
    } finally {
      await cache.dispose();
    }
  });

  test('deletes the rows of ended windows on a timer, and a database locked at that moment costs nothing', async () => {
    rateLimitSqlStoreTuning.cleanupIntervalMs = 30;
    rateLimitSqlStoreTuning.sqliteBusyWaitMs = 20;
    const storage = sqlite('cleanup.sqlite');
    const file = (storage as { path: string }).path;
    const store = storeOn(storage);
    await store.hit('brief', 20);
    await store.ban('brief', 20);
    await store.hit('lasting', 60_000);

    // The library's own SQLite store threw out of its timer here, which ends the process.
    const other = new Database(file);
    other.run('BEGIN IMMEDIATE');
    await Bun.sleep(150);
    other.run('COMMIT');
    // The failed cleanups did not make the checks of real requests fail fast.
    expect((await store.hit('lasting', 60_000)).count).toBe(2);

    for (let i = 0; i < 100 && (other.query('SELECT count(*) AS n FROM mochi_rate_limit_hits').get() as { n: number }).n > 1; i++) {
      await Bun.sleep(10);
    }
    expect(other.query('SELECT count(*) AS n FROM mochi_rate_limit_hits').get()).toEqual({ n: 1 });
    expect(other.query('SELECT count(*) AS n FROM mochi_rate_limit_bans').get()).toEqual({ n: 0 });
    other.close();
    expect((await store.hit('lasting', 60_000)).count).toBe(3);
  });
});

describe('SqlRateLimitStore shutdown', () => {
  test('a cleanup still running at shutdown does not take the database again', async () => {
    const idle = sqlClientStats();
    const store = storeOn(sqlite('shutdown-during-cleanup.sqlite'));
    await store.hit('visitor', 60_000);

    const cleaning = (store as unknown as { cleanup(): Promise<void> }).cleanup();
    await store.shutdown();
    await cleaning;
    expect(sqlClientStats()).toEqual(idle);
    expect((store as unknown as { cleanupTimer?: unknown }).cleanupTimer).toBeUndefined();

    // A later check opens it again, as before.
    expect((await store.hit('visitor', 60_000)).count).toBe(2);
  });
});

describe('SqlRateLimitStore when the database is locked, slow or down', () => {
  test('waits out a write transaction another connection in this process holds', async () => {
    rateLimitSqlStoreTuning.sqliteBusyWaitMs = 5_000;
    const storage = sqlite('busy.sqlite');
    const store = storeOn(storage);
    await store.hit('visitor', 60_000);

    const app = new Database((storage as { path: string }).path);
    try {
      app.run('BEGIN IMMEDIATE');
      setTimeout(() => app.run('COMMIT'), 150);
      expect((await store.hit('visitor', 60_000)).count).toBe(2);
    } finally {
      app.close();
    }
  });

  test('gives up on a lock held too long, then fails at once for a cool-off instead of waiting every time', async () => {
    rateLimitSqlStoreTuning.sqliteBusyWaitMs = 50;
    rateLimitSqlStoreTuning.busyCooldownMs = 400;
    const storage = sqlite('locked.sqlite');
    const store = storeOn(storage);
    await store.hit('visitor', 60_000);

    const app = new Database((storage as { path: string }).path);
    try {
      app.run('BEGIN IMMEDIATE');
      await expect(store.hit('visitor', 60_000)).rejects.toThrow(/locked|busy/i);
      const started = performance.now();
      for (let i = 0; i < 20; i++) {
        await expect(store.hit('visitor', 60_000)).rejects.toThrow('failing fast');
      }
      // Twenty checks each waiting for the lock would take a second.
      expect(performance.now() - started).toBeLessThan(300);
      app.run('COMMIT');
      await Bun.sleep(450);
      expect((await store.hit('visitor', 60_000)).count).toBe(2);
    } finally {
      app.close();
    }
  });

  test('a Postgres that stops answering fails the check at the statement limit instead of holding the request', async () => {
    rateLimitSqlStoreTuning.statementTimeoutMs = 300;
    rateLimitSqlStoreTuning.unavailableCooldownMs = 400;
    sqlClientTuning.closeTimeoutSeconds = 1;
    const { proxy, storage } = throughProxy();
    const store = storeOn(storage);
    expect((await store.hit('stalled', 60_000)).count).toBe(1);

    proxy.stallQueries(true);
    const started = performance.now();
    await expect(store.hit('stalled', 60_000)).rejects.toThrow('statement exceeded 300ms');
    expect(performance.now() - started).toBeLessThan(2_000);
    await expect(store.hit('stalled', 60_000)).rejects.toThrow('failing fast');

    proxy.stallQueries(false);
    await Bun.sleep(450);
    expect((await store.hit('stalled', 60_000)).count).toBeGreaterThanOrEqual(2);
  });

  test('a Postgres that cannot be opened at the first check does not switch the store off for good', async () => {
    sqlClientTuning.initTimeoutMs = 300;
    rateLimitSqlStoreTuning.unavailableCooldownMs = 200;
    const { proxy, storage } = throughProxy();
    const store = storeOn(storage);
    proxy.stallQueries(true);
    await expect(store.hit('late', 60_000)).rejects.toThrow('opening the database exceeded 300ms');

    // The library's own Postgres store kept failing here until a restart, and raised an unhandled rejection at boot.
    proxy.stallQueries(false);
    await Bun.sleep(250);
    expect((await store.hit('late', 60_000)).count).toBe(1);
  });
});
