import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireSqlClient, isSqliteBusy, sqlClientStats, sqlTargetFor, type SqlClientHandle } from './sqlClient';

const dirs: string[] = [];
const held: SqlClientHandle[] = [];

function dbFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'mochi-sqlclient-'));
  dirs.push(dir);
  return join(dir, name);
}

function acquire(file: string): SqlClientHandle {
  const client = acquireSqlClient(sqlTargetFor({ type: 'sqlite', path: file }));
  held.push(client);
  return client;
}

async function release(client: SqlClientHandle): Promise<void> {
  held.splice(held.indexOf(client), 1);
  await client.release();
}

function run(client: SqlClientHandle, text: string, waitMs = 1_000): Promise<Record<string, unknown>[]> {
  return client.statement<Record<string, unknown>[]>(client.connect(), ({ sql }) => sql.unsafe(text), { waitMs, timeoutError: () => new Error('timed out') });
}

afterEach(async () => {
  for (const client of held.splice(0)) {
    await client.release();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('the shared SQL client', () => {
  test('is one per database, opened on first use and closed when its last user releases it', async () => {
    const file = dbFile('shared.sqlite');
    const first = acquire(file);
    const second = acquire(file);
    expect(second).toBe(first);
    expect(sqlClientStats()).toEqual({ clients: 1, references: 2 });

    // The first use applies the framework's tables.
    expect(await run(first, 'SELECT count(*) AS n FROM mochi_captcha_nonces')).toEqual([{ n: 0 }]);

    await release(first);
    expect(sqlClientStats()).toEqual({ clients: 1, references: 1 });
    expect(await run(second, 'SELECT count(*) AS n FROM mochi_cache')).toEqual([{ n: 0 }]);

    await release(second);
    expect(sqlClientStats()).toEqual({ clients: 0, references: 0 });
    await expect(second.connect()).rejects.toThrow('the database client was released');
    expect(acquire(file)).not.toBe(first);
  });

  test("leaves a SQLite database's journal mode alone until a user asks for WAL, then switches the connection everyone is on", async () => {
    const file = dbFile('wal.sqlite');
    const client = acquire(file);
    const connection = await client.connect();
    expect(await run(client, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'delete' }]);

    await client.sqliteWal(client.connect());
    expect(await client.connect()).toBe(connection);
    expect(await run(client, 'PRAGMA journal_mode')).toEqual([{ journal_mode: 'wal' }]);
    // In WAL mode a write no longer needs an fsync to be safe from corruption.
    expect(await run(client, 'PRAGMA synchronous')).toEqual([{ synchronous: 1 }]);
  });

  test('a statement waiting for a lock is not cut off by another user asking for WAL, nor by the last release', async () => {
    const file = dbFile('in-flight.sqlite');
    const client = acquire(file);
    await run(client, 'CREATE TABLE t (x integer)');

    const other = new Database(file);
    try {
      other.run('BEGIN IMMEDIATE');
      setTimeout(() => other.run('COMMIT'), 150);
      const waiting = run(client, 'INSERT INTO t VALUES (1)', 5_000);
      await Bun.sleep(20);
      const switched = client.sqliteWal(client.connect());
      await waiting;
      await switched;
      expect(await run(client, 'SELECT x FROM t')).toEqual([{ x: 1 }]);

      other.run('BEGIN IMMEDIATE');
      setTimeout(() => other.run('COMMIT'), 150);
      const last = run(client, 'INSERT INTO t VALUES (2)', 5_000);
      await Bun.sleep(20);
      const started = performance.now();
      await release(client);
      // The release waited for the statement instead of closing the connection under it.
      expect(performance.now() - started).toBeGreaterThanOrEqual(80);
      await last;
      expect(other.query('SELECT x FROM t ORDER BY x').all()).toEqual([{ x: 1 }, { x: 2 }]);
    } finally {
      other.close();
    }
  });

  test('retries a SQLite statement while another connection holds the write lock, without blocking the thread', async () => {
    const file = dbFile('busy.sqlite');
    const client = acquire(file);
    await run(client, 'CREATE TABLE t (x integer)');

    const other = new Database(file);
    other.run('BEGIN IMMEDIATE');
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 5);
    try {
      const started = performance.now();
      const failure = await run(client, 'INSERT INTO t VALUES (1)', 300).catch((err: unknown) => err);
      expect(isSqliteBusy(failure)).toBe(true);
      expect(performance.now() - started).toBeGreaterThanOrEqual(290);
      // SQLite's own wait sleeps the thread, so no timer would have fired during it.
      expect(ticks).toBeGreaterThan(5);

      // The holder is in this process, so only a wait that yields can outlast it.
      setTimeout(() => other.run('COMMIT'), 100);
      await run(client, 'INSERT INTO t VALUES (2)', 5_000);
      expect(await run(client, 'SELECT x FROM t')).toEqual([{ x: 2 }]);
    } finally {
      clearInterval(ticker);
      other.close();
    }
  });

  test('an error that is not lock contention is not retried', async () => {
    const client = acquire(dbFile('error.sqlite'));
    const started = performance.now();
    await expect(run(client, 'SELECT * FROM no_such_table', 5_000)).rejects.toThrow(/no such table/);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
