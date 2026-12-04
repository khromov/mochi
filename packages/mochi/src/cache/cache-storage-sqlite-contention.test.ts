import { afterEach, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MochiCache } from './cache';
import { SqlStorage, type SqlStorageOptions } from './cache-storage';
import { sqlCacheTuning } from './sql-backend';
import { sqlClientTuning } from '../utils/sqlClient';
import { mochiEvents } from '../events';
import { initExtensions } from '../extensions';
import { ensureInternalMigrations } from '../migrations/startup';

// Lock contention between processes: every test here holds or races for the SQLite write lock from a second process,
// so they are slower than, and kept apart from, the rest of the SqlStorage suite.
const wait = Bun.sleep;

const tuningDefaults = { ...sqlCacheTuning };
const clientTuningDefaults = { ...sqlClientTuning };
const storageModuleUrl = Bun.pathToFileURL(join(import.meta.dir, 'cache-storage.ts')).href;
const created: SqlStorage[] = [];
const dirs: string[] = [];

function makeDbPath(name = 'cache.sqlite'): string {
  const dir = mkdtempSync(join(tmpdir(), 'mochi-sqlitecache-lock-'));
  dirs.push(dir);
  return join(dir, name);
}

function makeStorage(options: Omit<SqlStorageOptions, 'storage'> & { path?: string } = {}): SqlStorage {
  const { path, ...rest } = options;
  const storage = new SqlStorage({ storage: { type: 'sqlite', path: path ?? makeDbPath() }, purgeInterval: 0, ...rest });
  created.push(storage);
  return storage;
}

afterEach(async () => {
  mochiEvents.all.clear();
  initExtensions({});
  Object.assign(sqlCacheTuning, tuningDefaults);
  Object.assign(sqlClientTuning, clientTuningDefaults);
  for (const storage of created) {
    await storage.dispose();
  }
  created.length = 0;
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

// Opening a file waits for its lock by sleeping the calling thread, so a lock that wait can outlast must be held by another process.
async function holdWriteLock(dbPath: string, ms: number): Promise<{ exited: Promise<number> }> {
  const proc = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { Database } from 'bun:sqlite';
       const db = new Database(process.argv[1]);
       db.exec('BEGIN IMMEDIATE');
       process.stdout.write('locked\\n');
       await Bun.sleep(Number(process.argv[2]));
       db.exec('COMMIT');
       db.close();`,
      dbPath,
      String(ms),
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  );
  const reader = proc.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  return { exited: proc.exited };
}

async function queryDb<T = Record<string, unknown>>(dbPath: string, query: string, params: unknown[] = []): Promise<T[]> {
  const sql = new SQL({ adapter: 'sqlite', filename: dbPath });
  try {
    return (await sql.unsafe(query, params)) as T[];
  } finally {
    await sql.close();
  }
}

describe('SqlStorage under cross-process lock contention', () => {
  test('retries the WAL switch while another process holds the write lock, and skips it once the file is in WAL mode', async () => {
    // Already holds tables but is still in the default rollback-journal mode, as after a plain bun:sqlite or migration run.
    const dbPath = makeDbPath('wal-lock.sqlite');
    await queryDb(dbPath, 'CREATE TABLE seed_check (x integer)');
    expect((await queryDb<{ journal_mode: string }>(dbPath, 'PRAGMA journal_mode'))[0]!.journal_mode).toBe('delete');

    const lock = await holdWriteLock(dbPath, 400);
    const contender = makeStorage({ path: dbPath });
    const started = performance.now();
    await contender.setItem('seed', { value: 7, createdAt: 1 });
    // busy_timeout does not cover the switch: without the retry this fails within a millisecond.
    expect(performance.now() - started).toBeGreaterThanOrEqual(250);
    expect(await contender.getItem('seed')).toEqual({ value: 7, createdAt: 1 });
    expect(await lock.exited).toBe(0);
    expect((await queryDb<{ journal_mode: string }>(dbPath, 'PRAGMA journal_mode'))[0]!.journal_mode).toBe('wal');

    // A second process opening the WAL file while the lock is held again does not need the switch, so it does not wait.
    await contender.dispose();
    const again = await holdWriteLock(dbPath, 1_500);
    const reader = makeStorage({ path: dbPath });
    const reopened = performance.now();
    expect(await reader.getItem('seed')).toEqual({ value: 7, createdAt: 1 });
    expect(performance.now() - reopened).toBeLessThan(1_000);
    expect(await again.exited).toBe(0);
  });

  test('gives up on the WAL switch at the deadline, then fails fast until the cool-off ends and recovers', async () => {
    sqlClientTuning.sqliteInitBusyTimeoutMs = 200;
    sqlCacheTuning.unavailableCooldownMs = 1_500;
    const dbPath = makeDbPath('wal-deadline.sqlite');
    // Already migrated, as the app's own database is by boot, so the open goes straight to the WAL switch.
    await ensureInternalMigrations({ type: 'sqlite', path: dbPath });

    const lock = await holdWriteLock(dbPath, 700);
    const storage = makeStorage({ path: dbPath });
    await expect(storage.setItem('k', { value: 1, createdAt: 0 })).rejects.toThrow(/WAL mode within 200ms/);

    // The open is not attempted again on every call.
    const started = performance.now();
    for (let i = 0; i < 20; i++) {
      await expect(storage.getItem('k')).rejects.toThrow(/failing fast/);
    }
    expect(performance.now() - started).toBeLessThan(1_000);

    expect(await lock.exited).toBe(0);
    await wait(1_600);
    await storage.setItem('k', { value: 1, createdAt: 0 });
    expect(await storage.getItem('k')).toEqual({ value: 1, createdAt: 0 });
  });

  test('a busy write lock fails a cache write quickly instead of stalling the event loop, while reads keep working', async () => {
    sqlCacheTuning.sqliteBusyTimeoutMs = 100;
    sqlCacheTuning.busyCooldownMs = 2_000;
    const dbPath = makeDbPath('busy.sqlite');
    const storage = makeStorage({ path: dbPath });
    const cache = new MochiCache({ storage, minTimeToStale: 60_000, maxTimeToLive: 120_000 });
    expect(await cache.fetch('warm', () => 'cached')).toBe('cached');

    const errors: { operation: string; message: string }[] = [];
    mochiEvents.on('cache:error', (e) => errors.push({ operation: e.operation, message: (e.error as Error).message }));
    let longestStall = 0;
    let last = performance.now();
    const ticker = setInterval(() => {
      const now = performance.now();
      longestStall = Math.max(longestStall, now - last);
      last = now;
    }, 5);

    const lock = await holdWriteLock(dbPath, 1_500);
    last = performance.now();
    const started = performance.now();
    // The write waits out the short busy timeout once, is reported, and the computed value is still returned.
    expect(await cache.fetch('contended', () => 'computed')).toBe('computed');
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.operation).toBe('set');
    expect(errors[0]!.message).toMatch(/locked|busy/i);

    // Until the cool-off ends further writes are refused without touching the lock; WAL reads never needed it.
    const burst = performance.now();
    for (let i = 0; i < 20; i++) {
      await expect(storage.setItem(`k${i}`, { value: i, createdAt: 0 })).rejects.toThrow(/failing fast/);
      expect(await cache.fetch('warm', () => 'never')).toBe('cached');
    }
    // Twenty writes each waiting out the lock would take two seconds.
    expect(performance.now() - burst).toBeLessThan(1_000);
    await wait(20);
    clearInterval(ticker);
    expect(longestStall).toBeLessThan(1_000);

    expect(await lock.exited).toBe(0);
    await wait(2_100);
    await storage.setItem('after', { value: 1, createdAt: 0 });
    expect(await storage.getItem('after')).toEqual({ value: 1, createdAt: 0 });
  });

  test('a background sweep that fails on the lock does not switch foreground caching off', async () => {
    sqlCacheTuning.sqliteBusyTimeoutMs = 50;
    sqlCacheTuning.busyCooldownMs = 5_000;
    const dbPath = makeDbPath('sweep-busy.sqlite');
    const storage = makeStorage({ path: dbPath, maxAge: 1 });
    await storage.setItem('old', { value: 1, createdAt: 0 });

    const lock = await holdWriteLock(dbPath, 300);
    await expect(storage.sweep(Date.now() + 1_000)).rejects.toThrow(/locked|busy/i);
    expect(await lock.exited).toBe(0);
    // Had the sweep tripped the gate, this write would be refused for the next five seconds.
    await storage.setItem('new', { value: 2, createdAt: 0 });
    expect(await storage.getItem('new')).toEqual({ value: 2, createdAt: 0 });
  });

  test('a sweep that is the first call after a cool-off and finds the lock still busy keeps writes failing fast', async () => {
    sqlCacheTuning.sqliteBusyTimeoutMs = 50;
    sqlCacheTuning.busyCooldownMs = 300;
    const entry = { value: 1, createdAt: 0 };
    const dbPath = makeDbPath('sweep-probe.sqlite');
    const storage = makeStorage({ path: dbPath, maxAge: 1 });
    await storage.setItem('old', entry);

    const lock = await holdWriteLock(dbPath, 2_000);
    await expect(storage.setItem('k', entry)).rejects.toThrow(/locked|busy/i);
    await wait(350);
    await expect(storage.sweep(Date.now() + 1_000)).rejects.toThrow(/locked|busy/i);
    // Had the failed sweep left the gate as it found it, this write would wait on the lock again instead of being refused.
    await expect(storage.setItem('k', entry)).rejects.toThrow(/failing fast/);
    expect(await storage.getItem('old')).toEqual(entry);
    expect(await lock.exited).toBe(0);
  });

  test('the cache:statementTimeoutMs and cache:cooldownMs filters set how long a write waits for the lock and what follows', async () => {
    initExtensions({
      filters: {
        'cache:statementTimeoutMs': (ms, { storage }) => (storage === 'sqlite' ? 600 : ms),
        'cache:cooldownMs': (ms, { reason }) => (reason === 'busy' ? 0 : ms),
      },
    });
    const entry = { value: 1, createdAt: 0 };
    const dbPath = makeDbPath('filters.sqlite');
    const storage = makeStorage({ path: dbPath });
    await storage.setItem('warm', entry);

    const lock = await holdWriteLock(dbPath, 3_000);
    const started = performance.now();
    await expect(storage.setItem('k', entry)).rejects.toThrow(/locked|busy/i);
    // The default wait is 250ms; a write cannot give up sooner than the filtered one.
    expect(performance.now() - started).toBeGreaterThanOrEqual(550);
    // With no cool-off the next write goes to the lock again instead of being refused.
    const second = await storage.setItem('k', entry).then(
      () => 'stored',
      (err: Error) => err.message,
    );
    expect(second).toMatch(/locked|busy/i);
    expect(second).not.toContain('failing fast');
    expect(await lock.exited).toBe(0);
  });

  test('a write waits out a transaction another connection in this process holds, which a wait that blocks the thread never could', async () => {
    sqlCacheTuning.sqliteBusyTimeoutMs = 5_000;
    const entry = { value: 1, createdAt: 0 };
    const dbPath = makeDbPath('same-process.sqlite');
    const storage = makeStorage({ path: dbPath });
    await storage.setItem('warm', entry);

    // What an app does around an await: BEGIN, some work on the event loop, COMMIT.
    const app = new Database(dbPath);
    app.run('BEGIN IMMEDIATE');
    setTimeout(() => app.run('COMMIT'), 150);
    try {
      const started = performance.now();
      await storage.setItem('k', entry);
      expect(performance.now() - started).toBeGreaterThanOrEqual(100);
      expect(await storage.getItem('k')).toEqual(entry);
    } finally {
      app.close();
    }
  });

  test('dispose() lets a write that is waiting for the lock finish instead of closing the database under it', async () => {
    sqlCacheTuning.sqliteBusyTimeoutMs = 5_000;
    const entry = { value: 1, createdAt: 0 };
    const dbPath = makeDbPath('dispose-mid-write.sqlite');
    const storage = makeStorage({ path: dbPath });
    await storage.setItem('warm', entry);

    const app = new Database(dbPath);
    try {
      app.run('BEGIN IMMEDIATE');
      setTimeout(() => app.run('COMMIT'), 150);
      const writing = storage.setItem('k', entry);
      await wait(20);
      await storage.dispose();
      await writing;
      expect(app.query('SELECT count(*) AS n FROM mochi_cache').get()).toEqual({ n: 2 });
    } finally {
      app.close();
    }
  });

  test('with the cool-off filtered to 0, calls made while another is retrying are not refused', async () => {
    initExtensions({ filters: { 'cache:cooldownMs': () => 0 } });
    sqlCacheTuning.sqliteBusyTimeoutMs = 50;
    const entry = { value: 1, createdAt: 0 };
    const dbPath = makeDbPath('no-cooldown.sqlite');
    const storage = makeStorage({ path: dbPath });
    await storage.setItem('warm', entry);

    const lock = await holdWriteLock(dbPath, 400);
    await expect(storage.setItem('k', entry)).rejects.toThrow(/locked|busy/i);
    expect(await lock.exited).toBe(0);
    const results = await Promise.allSettled([storage.setItem('a', entry), storage.setItem('b', entry), storage.setItem('c', entry)]);
    expect(results.map((result) => result.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
  });

  test('a file that still needs its tables fails fast behind another process holding the lock, without stalling for it', async () => {
    sqlClientTuning.sqliteInitBusyTimeoutMs = 200;
    sqlCacheTuning.unavailableCooldownMs = 300;
    const dbPath = makeDbPath('unmigrated.sqlite');
    await queryDb(dbPath, 'CREATE TABLE seed_check (x integer)');

    const lock = await holdWriteLock(dbPath, 1_500);
    const storage = makeStorage({ path: dbPath });
    const started = performance.now();
    await expect(storage.setItem('k', { value: 1, createdAt: 0 })).rejects.toThrow(/locked|busy/i);
    // The migration runner's own wait is thirty seconds, which would sit out the whole lock on the only thread.
    expect(performance.now() - started).toBeLessThan(1_200);

    expect(await lock.exited).toBe(0);
    await wait(350);
    await storage.setItem('k', { value: 1, createdAt: 0 });
    expect(await storage.getItem('k')).toEqual({ value: 1, createdAt: 0 });
  });

  test('separate processes cold-booting on a brand-new file all succeed', async () => {
    const dbPath = makeDbPath('cold-boot.sqlite');
    const script = `const { SqlStorage } = await import(process.argv[1]);
      const storage = new SqlStorage({ storage: { type: 'sqlite', path: process.argv[2] }, purgeInterval: 0 });
      try {
        await storage.setItem('k' + process.argv[3], { value: process.argv[3], createdAt: 0 });
        process.stdout.write('ok');
      } catch (err) {
        process.stdout.write('FAIL ' + err.message);
      }
      await storage.dispose();`;
    const procs = Array.from({ length: 8 }, (_, i) => Bun.spawn([process.execPath, '-e', script, storageModuleUrl, dbPath, String(i)], { stdout: 'pipe', stderr: 'pipe' }));
    const outputs = await Promise.all(procs.map((proc) => new Response(proc.stdout).text()));
    expect(outputs).toEqual(Array.from({ length: 8 }, () => 'ok'));

    const reader = makeStorage({ path: dbPath });
    expect(await reader.count()).toBe(8);
    expect(await queryDb(dbPath, 'SELECT id FROM mochi_migrations_internal ORDER BY id')).toEqual([{ id: 1 }, { id: 2 }]);
  }, 30_000);
});
