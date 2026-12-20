import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { SQL } from 'bun';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MochiCache } from './cache';
import { FileStorage, SqlStorage, isBlobRef, type SqlStorageOptions } from './cache-storage';
import { sqlBackendStats, sqlCacheTuning } from './sql-backend';
import { sweepBatchSql } from './sql-storage';
import { mochiEvents } from '../events';
import { runMigrations } from '../migrations/runner';
import { runStartupMigrations } from '../migrations/startup';
import { runInEntryImportScope } from '../utils/buildFlag';
import { pinGlobal } from '../utils/globalState';

const wait = Bun.sleep;

// What a fresh process starts with: nothing applied to any database yet.
const forgetInternalMigrations = () => pinGlobal('__mochi_internal_migrations_runs__', () => new Map<string, unknown>()).clear();

const tuningDefaults = { ...sqlCacheTuning };
const created: SqlStorage[] = [];
const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mochi-sqlitecache-'));
  dirs.push(dir);
  return dir;
}

function makeDbPath(name = 'cache.sqlite'): string {
  return join(makeDir(), name);
}

function makeStorage(options: Omit<SqlStorageOptions, 'storage'> & { path?: string } = {}): SqlStorage {
  const { path, ...rest } = options;
  const storage = new SqlStorage({ storage: { type: 'sqlite', path: path ?? makeDbPath() }, purgeInterval: 0, ...rest });
  created.push(storage);
  return storage;
}

afterEach(async () => {
  mochiEvents.all.clear();
  Object.assign(sqlCacheTuning, tuningDefaults);
  for (const storage of created) {
    await storage.dispose();
  }
  created.length = 0;
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

// `$1` rows in the default namespace, keyed `old-1`… and written at times 1…`$1`.
const SEED_OLD_ROWS = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < $1) INSERT INTO mochi_cache (namespace, key_hash, key_json, value, written_at) SELECT 'default', 'h' || i, '"old-' || i || '"', '{"__mochiValue":1}', i FROM n`;

async function queryDb<T = Record<string, unknown>>(dbPath: string, query: string, params: unknown[] = []): Promise<T[]> {
  const sql = new SQL({ adapter: 'sqlite', filename: dbPath });
  try {
    return (await sql.unsafe(query, params)) as T[];
  } finally {
    await sql.close();
  }
}

describe('SqlStorage validation & lifecycle', () => {
  test('rejects invalid options, paths, namespaces, maxAge, and purgeInterval synchronously', () => {
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: '' } })).toThrow(/SqlStorage/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: '   ' } })).toThrow(/SqlStorage/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: './bad\0path.sqlite' } })).toThrow(/SqlStorage/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: ':memory:' } })).toThrow(/MemoryStorage/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: 'file::memory:?cache=shared' } })).toThrow(/MemoryStorage/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: './dir?query/cache.sqlite' } })).toThrow(/SqlStorage/);
    expect(() => new SqlStorage({ storage: './cache.sqlite' as never })).toThrow(/`storage` must be/);
    expect(() => new SqlStorage({ path: makeDbPath() } as never)).toThrow(/unknown option "path"/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, namespace: '' })).toThrow(/namespace/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, namespace: '   ' })).toThrow(/namespace/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, namespace: 'bad\0ns' })).toThrow(/namespace/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, maxAge: 0 })).toThrow(/maxAge/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, maxAge: -10 })).toThrow(/maxAge/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, maxAge: Number.NaN })).toThrow(/maxAge/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, purgeInterval: Number.NaN })).toThrow(/purgeInterval/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, purgeInterval: Number.POSITIVE_INFINITY })).toThrow(/purgeInterval/);
    expect(() => new SqlStorage({ storage: { type: 'sqlite', path: makeDbPath() }, maxAgeMs: 1_000 } as never)).toThrow(/unknown option "maxAgeMs"/);
  });

  test('trims surrounding whitespace on path and clamps 32-bit timer-overflow purgeIntervals without 1ms sweep storms', async () => {
    const rawDir = makeDir();
    const actualPath = join(rawDir, 'trimmed.sqlite');
    let sweeps = 0;
    mochiEvents.on('cache:sweep', () => sweeps++);

    // 30 days exceeds signed int32 max (2_147_483_647) and would clamp to 1ms if unclamped.
    const storage = makeStorage({ path: `  ${actualPath}  `, purgeInterval: 30 * 24 * 60 * 60 * 1_000, maxAge: 5 });
    await storage.setItem('k', { value: 1, createdAt: 0 });
    expect(existsSync(actualPath)).toBe(true);
    await wait(50);
    expect(sweeps).toBe(0);

    await expect(storage.sweep(Number.NaN)).rejects.toThrow(/finite timestamp/);
  });

  test('maxAge: Infinity never expires entries during sweep', async () => {
    const storage = makeStorage({ maxAge: Number.POSITIVE_INFINITY });
    await storage.setItem('forever', { value: 1, createdAt: 0 });
    expect(await storage.sweep(Date.now() + 1e12, { reportKeys: true })).toEqual({ removed: 0, removedKeys: [] });
    expect(await storage.getItem('forever')).toEqual({ value: 1, createdAt: 0 });
  });

  test('concurrent dispose() calls all wait until in-flight initialization and close finish', async () => {
    const dir = makeDir();
    const dbPath = join(dir, 'concurrent-dispose.sqlite');
    const storage = new SqlStorage({ storage: { type: 'sqlite', path: dbPath }, purgeInterval: 0, purgeOnInit: true });
    const pendingWrite = storage.setItem('k', { value: 1, createdAt: 0 }).catch(() => {});
    const [d1, d2] = await Promise.all([storage.dispose(), storage.dispose()]);
    expect(d1).toBeUndefined();
    expect(d2).toBeUndefined();
    await pendingWrite;
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });

  test('a storage that is constructed but never used touches neither disk nor the shared client', async () => {
    const dbPath = join(makeDir(), 'nested', 'lazy.sqlite');
    const unused = makeStorage({ path: dbPath, maxAge: 5, purgeInterval: 15 });
    await runInEntryImportScope(async () => {
      makeStorage({ path: dbPath, namespace: 'inspected', maxAge: 5, purgeInterval: 15 });
    });
    await wait(100);
    expect(existsSync(dbPath)).toBe(false);
    expect(sqlBackendStats()).toEqual({ backends: 0, references: 0 });

    await unused.setItem('k', { value: 1, createdAt: 0 });
    expect(existsSync(dbPath)).toBe(true);
  });

  test('a storage constructed while the entry is inspected, as on every dev reload, sweeps once it is used', async () => {
    let storage!: SqlStorage;
    await runInEntryImportScope(async () => {
      storage = makeStorage({ maxAge: 5, purgeInterval: 20 });
    });
    await storage.setItem('ephemeral', { value: 1, createdAt: 0 });
    for (let i = 0; i < 200 && (await storage.getItem('ephemeral')) !== null; i++) {
      await wait(10);
    }
    expect(await storage.getItem('ephemeral')).toBeNull();
  });

  test('handles special characters (#, %20, spaces) in file paths literally', async () => {
    const dbPath = join(makeDir(), 'dir#hash %20 space', 'cache.sqlite');
    const storage = makeStorage({ path: dbPath });
    await storage.setItem('k', { value: 'ok', createdAt: 1 });
    expect(existsSync(dbPath)).toBe(true);
    expect(await storage.getItem('k')).toEqual({ value: 'ok', createdAt: 1 });
  });

  test('dispose releases file handles cleanly and rejects post-dispose operations', async () => {
    const dir = makeDir();
    const dbPath = join(dir, 'close-check.sqlite');
    const storage = new SqlStorage({ storage: { type: 'sqlite', path: dbPath }, purgeInterval: 0 });
    await storage.setItem('k', { value: 1, createdAt: 0 });
    // Calls already issued on an open database complete; dispose() waits for them.
    const inFlight = [storage.setItem('late', { value: 2, createdAt: 0 }), storage.getItem('k')];
    await storage.dispose();
    expect(await Promise.all(inFlight)).toEqual([undefined, { value: 1, createdAt: 0 }]);

    await expect(storage.getItem('k')).rejects.toThrow(/disposed/);
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });
});

describe('SqlStorage core operations', () => {
  test('round-trips get/set/overwrite/remove/clear/count/keys', async () => {
    const storage = makeStorage();

    expect(await storage.getItem('missing')).toBeNull();
    expect(await storage.count()).toBe(0);
    expect(await storage.keys()).toEqual([]);

    await storage.setItem('a', { value: 1, createdAt: 123 });
    expect(await storage.getItem('a')).toEqual({ value: 1, createdAt: 123 });

    await storage.setItem('a', { value: 99, createdAt: 456 });
    expect(await storage.getItem('a')).toEqual({ value: 99, createdAt: 456 });
    expect(await storage.count()).toBe(1);

    await storage.removeItem('a');
    expect(await storage.getItem('a')).toBeNull();
    await expect(storage.removeItem('nope')).resolves.toBeUndefined();

    await storage.setItem('b', { value: 2, createdAt: 0 });
    await storage.setItem('c', { value: 3, createdAt: 0 });
    expect(await storage.count()).toBe(2);
    expect((await storage.keys()).sort()).toEqual(['b', 'c']);

    await storage.clear();
    expect(await storage.count()).toBe(0);
    expect(await storage.keys()).toEqual([]);
  });

  test('handles arbitrary unicode and SQL-metacharacter keys and namespaces safely', async () => {
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath, namespace: `ns'; DROP TABLE mochi_cache; --` });
    const key = `pokemon:pikachu/nested?weird=1 ünïcode '; DELETE FROM mochi_cache; --`;
    await storage.setItem(key, { value: 'ok', createdAt: 1 });
    expect(await storage.getItem(key)).toEqual({ value: 'ok', createdAt: 1 });
    expect(await storage.keys()).toEqual([key]);
  });

  test('round-trips nested Uint8Array and Buffer fields as Uint8Array', async () => {
    const storage = makeStorage();
    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    const buf = Buffer.from([9, 8, 7]);
    await storage.setItem('img', { value: { meta: 'hi', nested: [bytes, buf] }, createdAt: 7 });

    const raw = (await storage.getItem('img')) as { value: { meta: string; nested: unknown[] }; createdAt: number };
    expect(raw.value.meta).toBe('hi');
    expect(raw.createdAt).toBe(7);
    expect(isBlobRef(raw.value.nested[0])).toBe(false);
    expect(raw.value.nested[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(raw.value.nested[0] as Uint8Array)).toEqual([1, 2, 3, 4, 5]);
    expect(Array.from(raw.value.nested[1] as Uint8Array)).toEqual([9, 8, 7]);
  });

  test('preserves ["__proto__"] own properties, multi-key __mochiBinary user objects, and undefined setItem safely', async () => {
    const storage = makeStorage();
    const withProto = JSON.parse('{"__proto__":{"polluted":123},"safe":1}') as Record<string, unknown>;
    const multiKeyBinary = { __mochiBinary: 'not-a-sentinel', extra: 42 };
    await storage.setItem('proto', { value: { withProto, multiKeyBinary }, createdAt: 1 });

    const decoded = (await storage.getItem('proto')) as {
      value: { withProto: Record<string, unknown>; multiKeyBinary: { __mochiBinary: string; extra: number } };
    };
    expect(Object.getPrototypeOf(decoded.value.withProto)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(decoded.value.withProto, '__proto__')?.value).toEqual({ polluted: 123 });
    expect(decoded.value.multiKeyBinary).toEqual({ __mochiBinary: 'not-a-sentinel', extra: 42 });

    await storage.setItem('undef', undefined);
    expect(await storage.getItem('undef')).toBeNull();
  });

  test('a corrupt JSON row surfaces as a read error and MochiCache degrades to a miss', async () => {
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath });

    await storage.setItem('k', { value: 1, createdAt: 0 });
    await queryDb(dbPath, 'UPDATE mochi_cache SET value = $1 WHERE key_json = $2', ['{ not json', '"k"']);
    await expect(storage.getItem('k')).rejects.toThrow(SyntaxError);

    const errors: string[] = [];
    mochiEvents.on('cache:error', (e) => errors.push(e.operation));
    const cache = new MochiCache({ storage });
    let calls = 0;
    expect(await cache.fetch('k', () => ++calls)).toBe(1);
    expect(calls).toBe(1);
    expect(errors).toEqual(['get']);
  });

  test('a non-envelope JSON row reads back as a cache miss', async () => {
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath });
    await storage.setItem('k', { value: 1, createdAt: 0 });
    await queryDb(dbPath, 'UPDATE mochi_cache SET value = $1 WHERE key_json = $2', ['{"foreign":true}', '"k"']);
    expect(await storage.getItem('k')).toBeNull();
  });

  test('isolates multiple namespaces sharing one SQLite file across clear, count, keys, purgeOnInit, and sweep', async () => {
    const dbPath = makeDbPath();
    const pokemon = makeStorage({ path: dbPath, namespace: 'pokemon', maxAge: 50 });
    const users = makeStorage({ path: dbPath, namespace: 'users', maxAge: 60_000 });

    await pokemon.setItem('1', { value: 'bulbasaur', createdAt: 0 });
    await users.setItem('1', { value: 'ada', createdAt: 0 });
    await users.setItem('2', { value: 'grace', createdAt: 0 });

    expect(await pokemon.getItem('1')).toEqual({ value: 'bulbasaur', createdAt: 0 });
    expect(await users.getItem('1')).toEqual({ value: 'ada', createdAt: 0 });
    expect(await pokemon.count()).toBe(1);
    expect(await users.count()).toBe(2);
    expect(await pokemon.keys()).toEqual(['1']);
    expect((await users.keys()).sort()).toEqual(['1', '2']);

    // Removing a key leaves the same key in the other namespace alone.
    await users.removeItem('1');
    expect(await pokemon.getItem('1')).toEqual({ value: 'bulbasaur', createdAt: 0 });
    await users.setItem('1', { value: 'ada', createdAt: 0 });

    // Sweeping pokemon (maxAge 50ms) does not touch users (maxAge 60s).
    const swept = await pokemon.sweep(Date.now() + 1_000, { reportKeys: true });
    expect(swept).toEqual({ removed: 1, removedKeys: ['1'] });
    expect(await users.count()).toBe(2);

    // purgeOnInit on pokemon leaves users intact.
    await pokemon.setItem('25', { value: 'pikachu', createdAt: 0 });
    const pokemonReset = makeStorage({ path: dbPath, namespace: 'pokemon', purgeOnInit: true });
    expect(await pokemonReset.getItem('25')).toBeNull();
    expect(await users.getItem('1')).toEqual({ value: 'ada', createdAt: 0 });

    // clear() on users leaves newly written pokemon entries intact.
    await pokemonReset.setItem('25', { value: 'pikachu', createdAt: 0 });
    await users.clear();
    expect(await users.count()).toBe(0);
    expect(await pokemonReset.getItem('25')).toEqual({ value: 'pikachu', createdAt: 0 });
  });

  test('sweep removes entries older than maxAge, reports keys only when requested, and drives background cache:sweep', async () => {
    const storage = makeStorage({ maxAge: 50 });
    const before = Date.now();
    await storage.setItem('alpha', { value: 1, createdAt: 0 });
    await storage.setItem('beta', { value: 2, createdAt: 0 });

    expect(await storage.sweep(before)).toEqual({ removed: 0 });

    const swept = await storage.sweep(Date.now() + 1_000, { reportKeys: true });
    expect(swept.removed).toBe(2);
    expect(swept.removedKeys?.toSorted()).toEqual(['alpha', 'beta']);

    await storage.setItem('gamma', { value: 3, createdAt: 0 });
    const quiet = await storage.sweep(Date.now() + 1_000);
    expect(quiet).toEqual({ removed: 1 });
    expect(quiet.removedKeys).toBeUndefined();

    const events: number[] = [];
    mochiEvents.on('cache:sweep', ({ removed }) => events.push(removed));
    const auto = makeStorage({ maxAge: 5, purgeInterval: 20 });
    await auto.setItem('ephemeral', { value: 1, createdAt: 0 });
    for (let i = 0; i < 200 && ((await auto.getItem('ephemeral')) !== null || events.length === 0); i++) {
      await wait(10);
    }
    expect(await auto.getItem('ephemeral')).toBeNull();
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  test('a newer store on the same (path, namespace) takes the sweeper over on first use, while a different namespace keeps its own', async () => {
    const entry = { value: 1, createdAt: 0 };
    const emptied = async (storage: SqlStorage): Promise<boolean> => {
      for (let i = 0; i < 200 && (await storage.count()) > 0; i++) {
        await wait(10);
      }
      return (await storage.count()) === 0;
    };

    const dbPath = makeDbPath();
    const first = makeStorage({ path: dbPath, namespace: 'a', maxAge: 5, purgeInterval: 20 });
    const other = makeStorage({ path: dbPath, namespace: 'b', maxAge: 5, purgeInterval: 20 });
    await first.setItem('k', entry);
    await other.setItem('k', entry);
    expect(await emptied(first)).toBe(true);
    expect(await emptied(other)).toBe(true);

    // The newer copy never sweeps, so anything swept from its namespace now is the superseded copy still running.
    const newest = makeStorage({ path: dbPath, namespace: 'a', maxAge: Number.POSITIVE_INFINITY });
    await newest.setItem('kept', entry);
    expect(sqlBackendStats()).toEqual({ backends: 1, references: 2 });
    await other.setItem('k', entry);
    expect(await emptied(other)).toBe(true);
    await wait(100);
    expect(await newest.getItem('kept')).toEqual(entry);
  });
});

describe('MochiCache with SqlStorage (SWR & cross-process inflight)', () => {
  test('supports fresh, stale-while-revalidate, markStale, peek, set, and expired recompute', async () => {
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath });
    // Staleness comes from markStale() below, so the window is wide enough that a slow runner cannot age the entry out of "fresh".
    const cache = new MochiCache({ storage, minTimeToStale: 5_000, maxTimeToLive: 10_000 });
    let calls = 0;
    const fn = () => ({ count: ++calls, bytes: new Uint8Array([calls]) });

    const miss = await cache.fetchWithStatus('k', fn);
    expect(miss.status).toBe('miss');
    expect(miss.value.count).toBe(1);

    const fresh = await cache.fetchWithStatus('k', fn);
    expect(fresh.status).toBe('fresh');
    expect(calls).toBe(1);

    await cache.markStale('k');
    expect((await cache.peek<{ count: number }>('k'))?.status).toBe('stale');

    const stale = await cache.fetchWithStatus('k', fn);
    expect(stale.status).toBe('stale');
    expect(stale.value.count).toBe(1);
    await cache.whenIdle();

    const reopened = makeStorage({ path: dbPath });
    const reader = new MochiCache({ storage: reopened, minTimeToStale: 5_000, maxTimeToLive: 10_000 });
    const persisted = await reader.peek<{ count: number; bytes: Uint8Array }>('k');
    expect(persisted?.status).toBe('fresh');
    expect(persisted?.value.count).toBe(2);
    expect(Array.from(persisted!.value.bytes)).toEqual([2]);
  });

  test('coalesces stale and expired regenerations across two MochiCache instances via crossProcessInflight', async () => {
    const dbPath = makeDbPath();
    const storageA = makeStorage({ path: dbPath });
    const storageB = makeStorage({ path: dbPath });
    const opts = { minTimeToStale: 15, maxTimeToLive: 10_000, inflightTimeout: 30_000, crossProcessInflight: true } as const;
    const cacheA = new MochiCache({ storage: storageA, ...opts });
    const cacheB = new MochiCache({ storage: storageB, ...opts });

    await cacheA.fetch('k', () => 1);
    await wait(50);

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inFn = new Promise<void>((r) => (entered = r));
    const aStale = await cacheA.fetchWithStatus('k', async () => {
      entered();
      await gate;
      return 2;
    });
    expect(aStale.status).toBe('stale');
    await inFn;

    let bCalls = 0;
    const bRead = await cacheB.fetchWithStatus('k', () => ++bCalls);
    expect(bRead).toEqual({ value: 1, status: 'stale' });
    expect(bCalls).toBe(0);

    release();
    await cacheA.whenIdle();
    expect(await cacheB.fetch('k', () => 99)).toBe(2);
  });
});

describe('SqlStorage values and keys match FileStorage', () => {
  test('a Date, or any value with toJSON, is stored as JSON.stringify would store it', async () => {
    class Money {
      constructor(private readonly cents: number) {}
      toJSON(): string {
        return `${this.cents / 100} EUR`;
      }
    }
    const storage = makeStorage();
    await storage.setItem('k', {
      at: new Date(0),
      url: new URL('https://example.com/a?b=1'),
      price: new Money(1250),
      list: [new Date(1)],
      bytes: Buffer.from('hi'),
    });
    expect(await storage.getItem('k')).toEqual({
      at: '1970-01-01T00:00:00.000Z',
      url: 'https://example.com/a?b=1',
      price: '12.5 EUR',
      list: ['1970-01-01T00:00:00.001Z'],
      bytes: new Uint8Array([104, 105]),
    });
  });

  test('a Uint8Array inside a class instance round-trips exactly as on FileStorage', async () => {
    class Asset {
      constructor(
        public name: string,
        public bytes: Uint8Array,
      ) {}
    }
    const file = new FileStorage({ directory: join(makeDir(), 'files'), purgeInterval: 0 });
    const storage = makeStorage();
    const value = {
      value: { asset: new Asset('logo', new Uint8Array([1, 2, 3])), list: [new Asset('icon', Buffer.from([4, 5]))], when: new Date(0), tags: new Map([['a', 1]]) },
      createdAt: 1,
    };
    try {
      await file.setItem('k', value);
      await storage.setItem('k', value);
      const fromFile = await file.getItem('k');
      const fromSqlite = (await storage.getItem('k')) as { value: { asset: { bytes: unknown } } };
      expect(fromSqlite.value.asset.bytes).toBeInstanceOf(Uint8Array);
      expect(Array.from(fromSqlite.value.asset.bytes as Uint8Array)).toEqual([1, 2, 3]);
      expect(fromSqlite).toEqual(fromFile as never);
    } finally {
      file.dispose();
    }
  });

  test('very long keys and keys with NUL or lone surrogates behave as they do on FileStorage', async () => {
    const file = new FileStorage({ directory: join(makeDir(), 'files'), purgeInterval: 0 });
    const storage = makeStorage({ maxAge: 50 });
    const long = Buffer.from(crypto.getRandomValues(new Uint8Array(3000))).toString('base64');
    const keys = [long, 'a\0b', 'a\0c', 'a', 'x\ud800y', ''];
    try {
      for (const backend of [file, storage]) {
        for (const [i, key] of keys.entries()) {
          await backend.setItem(key, { value: i, createdAt: 0 });
        }
      }
      for (const key of keys) {
        expect(await storage.getItem(key)).toEqual(await file.getItem(key));
      }
      expect((await storage.keys()).toSorted()).toEqual((await file.keys()).toSorted());
      const swept = await storage.sweep(Date.now() + 1_000, { reportKeys: true });
      expect(swept.removedKeys?.toSorted()).toEqual(keys.toSorted());
    } finally {
      file.dispose();
    }
  });
});

describe('SqlStorage sweep cost', () => {
  test('deletes in bounded batches, yielding between them, and only returns keys on request', async () => {
    sqlCacheTuning.sweepBatchSize = 10;
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath, maxAge: 1_000 });
    await storage.setItem('seed', { value: 0, createdAt: 0 });
    await queryDb(dbPath, SEED_OLD_ROWS, [45]);

    // Timers and other work run between batches, and see the table shrink step by step.
    const seen = new Set<number>();
    let sweeping = true;
    const observer = (async () => {
      while (sweeping) {
        seen.add(await storage.count());
        await new Promise((done) => setImmediate(done));
      }
    })();
    const quiet = await storage.sweep();
    sweeping = false;
    await observer;
    expect(quiet).toEqual({ removed: 45 });
    expect([...seen].filter((count) => count > 1 && count < 46).length).toBeGreaterThanOrEqual(1);
    expect(await storage.keys()).toEqual(['seed']);

    await queryDb(dbPath, SEED_OLD_ROWS, [25]);
    const reported = await storage.sweep(Date.now(), { reportKeys: true });
    expect(reported.removed).toBe(25);
    expect(reported.removedKeys?.toSorted()).toEqual(Array.from({ length: 25 }, (_, i) => `old-${i + 1}`).toSorted());
  });
});

describe('SqlStorage clear cost', () => {
  test('clear() and purgeOnInit delete in bounded batches, and spare what is written while they run', async () => {
    sqlCacheTuning.sweepBatchSize = 10;
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath });
    expect(await storage.count()).toBe(0);
    await queryDb(dbPath, SEED_OLD_ROWS, [45]);

    const seen = new Set<number>();
    let clearing = true;
    let wroteLate = false;
    const observer = (async () => {
      while (clearing) {
        const count = await storage.count();
        seen.add(count);
        if (!wroteLate && count < 45) {
          wroteLate = true;
          await storage.setItem('late', { value: 1, createdAt: 0 });
        }
        await new Promise((done) => setImmediate(done));
      }
    })();
    await storage.clear();
    clearing = false;
    await observer;
    expect([...seen].filter((count) => count > 1 && count < 45).length).toBeGreaterThanOrEqual(1);
    expect(await storage.keys()).toEqual(['late']);

    await queryDb(dbPath, SEED_OLD_ROWS, [45]);
    const purged = makeStorage({ path: dbPath, purgeOnInit: true });
    expect(await purged.count()).toBe(0);
  });
});

describe('SqlStorage sweep plan', () => {
  test('a batch is looked up by row id, and a large backlog leaves the event loop running', async () => {
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath, maxAge: 1_000 });
    await storage.setItem('seed', { value: 0, createdAt: 0 });
    const rows = 120_000;
    await queryDb(
      dbPath,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < $1) INSERT INTO mochi_cache (namespace, key_hash, key_json, value, written_at) SELECT 'default', 'h' || i, '"old-' || i || '"', '{"__mochiValue":1}', i FROM n`,
      [rows],
    );

    // Any plan that reaches the outer rows through an index rescans the backlog for every batch.
    const plan = await queryDb<{ detail: string }>(dbPath, `EXPLAIN QUERY PLAN ${sweepBatchSql('sqlite', 'mochi_cache', false)}`, ['default', 1_000_000, 1_000, 1_000_000]);
    const steps = plan.map((step) => step.detail);
    expect(steps[0]).toBe('SEARCH mochi_cache USING INTEGER PRIMARY KEY (rowid=?)');
    expect(steps.some((step) => step.startsWith('SCAN'))).toBe(false);

    // One statement for everything would hold the write lock, and the event loop with it, until the sweep ends.
    let ticks = 0;
    const ticker = setInterval(() => ticks++, 1);
    expect(await storage.sweep(2_000_000)).toEqual({ removed: rows });
    clearInterval(ticker);
    expect(ticks).toBeGreaterThanOrEqual(5);
    expect(await storage.keys()).toEqual(['seed']);
  }, 60_000);
});

describe('SqlStorage shared client', () => {
  test('instances and namespaces on one file share a client, and the last dispose() closes it', async () => {
    const dir = makeDir();
    const dbPath = join(dir, 'shared.sqlite');
    const a = new SqlStorage({ storage: { type: 'sqlite', path: dbPath }, namespace: 'a', purgeInterval: 0 });
    const b = new SqlStorage({ storage: { type: 'sqlite', path: join(dir, '.', 'shared.sqlite') }, namespace: 'b', purgeInterval: 0 });
    await a.setItem('k', { value: 1, createdAt: 0 });
    await b.setItem('k', { value: 2, createdAt: 0 });
    expect(sqlBackendStats()).toEqual({ backends: 1, references: 2 });

    await a.dispose();
    expect(sqlBackendStats()).toEqual({ backends: 1, references: 1 });
    expect(await b.getItem('k')).toEqual({ value: 2, createdAt: 0 });

    await b.dispose();
    expect(sqlBackendStats()).toEqual({ backends: 0, references: 0 });
    rmSync(dir, { recursive: true, force: true });
    expect(existsSync(dir)).toBe(false);
  });

  test("a dev reload takes the superseded copy's reference over, so undisposed copies do not pile up", async () => {
    const dbPath = makeDbPath();
    let newest!: SqlStorage;
    for (let reload = 0; reload < 12; reload++) {
      newest = new SqlStorage({ storage: { type: 'sqlite', path: dbPath }, namespace: 'hmr', maxAge: 60_000, purgeInterval: 60_000 });
      created.push(newest);
      await newest.setItem('k', { value: reload, createdAt: 0 });
      expect(sqlBackendStats()).toEqual({ backends: 1, references: 1 });
    }
    // A superseded copy that is still called attaches again instead of failing.
    expect(await created[0]!.getItem('k')).toEqual({ value: 11, createdAt: 0 });
    expect(sqlBackendStats()).toEqual({ backends: 1, references: 2 });

    await newest.dispose();
    await created[0]!.dispose();
    expect(sqlBackendStats()).toEqual({ backends: 0, references: 0 });
  });
});

describe('SqlStorage schema', () => {
  test("gets its table from the framework's internal migrations, applied to its file before first use", async () => {
    const dbPath = makeDbPath();
    const storage = makeStorage({ path: dbPath });
    await storage.setItem('hello', { value: 'world', createdAt: 1 });

    const tables = await queryDb<{ name: string }>(dbPath, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
    expect(tables.map((t) => t.name)).toEqual(['mochi_cache', 'mochi_captcha_nonces', 'mochi_migrations_internal']);

    const tracked = await queryDb<{ id: number; name: string; hash: string }>(dbPath, 'SELECT id, name, hash FROM mochi_migrations_internal ORDER BY id');
    expect(tracked.map((row) => ({ id: row.id, name: row.name }))).toEqual([
      { id: 1, name: 'mochi_cache' },
      { id: 2, name: 'mochi_captcha_nonces' },
    ]);
    expect(tracked.every((row) => /^[0-9a-f]{64}$/.test(row.hash))).toBe(true);

    const mode = await queryDb<{ journal_mode: string }>(dbPath, 'PRAGMA journal_mode');
    expect(mode[0]!.journal_mode.toLowerCase()).toBe('wal');
  });

  test('a database a newer release has migrated further is used as it is, with one warning', async () => {
    const dbPath = makeDbPath();
    const newer = makeStorage({ path: dbPath });
    await newer.setItem('k', { value: 1, createdAt: 0 });
    await newer.dispose();
    await queryDb(dbPath, `INSERT INTO mochi_migrations_internal (id, name, hash) VALUES (3, 'from_the_future', 'abc')`);
    // The older release is another process, which has not applied anything to this file yet.
    forgetInternalMigrations();

    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const older = makeStorage({ path: dbPath });
      expect(await older.getItem('k')).toEqual({ value: 1, createdAt: 0 });
      await older.setItem('k2', { value: 2, createdAt: 0 });
      expect(await older.count()).toBe(2);
      expect(warn.mock.calls.flat().join(' ')).toContain('Database mochi migration is at version 3 ("from_the_future") but you are booting an older version');
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test("uses the table the app's startup migrations created, next to the app's own", async () => {
    const dbPath = makeDbPath();
    const appStorage = { type: 'sqlite', path: dbPath } as const;
    expect((await runStartupMigrations(appStorage)).map((m) => m.filename)).toEqual(['1_mochi_cache.sql', '2_mochi_captcha_nonces.sql']);
    const userMigrations = join(makeDir(), 'migrations');
    await Bun.write(join(userMigrations, '1_create_items.sql'), 'CREATE TABLE items (id integer PRIMARY KEY, label text NOT NULL);');
    await runMigrations({ storage: appStorage, dir: userMigrations });

    const cacheStore = makeStorage({ path: dbPath });
    await cacheStore.setItem('item:1', { value: 'cached', createdAt: 1 });
    expect(await cacheStore.getItem('item:1')).toEqual({ value: 'cached', createdAt: 1 });
    const tables = await queryDb<{ name: string }>(dbPath, "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name");
    expect(tables.map((t) => t.name)).toEqual(['items', 'mochi_cache', 'mochi_captcha_nonces', 'mochi_migrations', 'mochi_migrations_internal']);
  });
});

describe('SqlStorage superseded by a newer copy', () => {
  test('a copy superseded while its background sweep runs gives up the reference that sweep took again', async () => {
    sqlCacheTuning.sweepBatchSize = 1;
    const dbPath = makeDbPath('superseded-sweep.sqlite');
    const seeded = makeStorage({ path: dbPath, namespace: 'seed' });
    // Written under the namespace the copies below share, so their sweep has many one-row batches to get through.
    const old = new SqlStorage({ storage: { type: 'sqlite', path: dbPath }, namespace: 'hmr', maxAge: 60_000, purgeInterval: 0 });
    created.push(old);
    for (let i = 0; i < 300; i++) {
      await old.setItem(`k${i}`, { value: i, createdAt: 0 });
    }
    await old.dispose();
    await wait(20);

    // Nothing disposes this copy, as after a dev reload; its sweeper starts on its first use.
    const superseded = new SqlStorage({ storage: { type: 'sqlite', path: dbPath }, namespace: 'hmr', maxAge: 5, purgeInterval: 10 });
    const remaining = async () => (await queryDb<{ n: number }>(dbPath, "SELECT count(*) AS n FROM mochi_cache WHERE namespace = 'hmr'"))[0]!.n;
    await superseded.getItem('k0');
    for (let i = 0; i < 400 && (await remaining()) === 300; i++) {
      await wait(5);
    }
    expect(await remaining()).toBeLessThan(300);
    expect(await remaining()).toBeGreaterThan(0);

    const next = new SqlStorage({ storage: { type: 'sqlite', path: dbPath }, namespace: 'hmr', maxAge: 60_000, purgeInterval: 0 });
    await next.getItem('k0');
    for (let i = 0; i < 400 && (await remaining()) > 0; i++) {
      await wait(5);
    }
    expect(await remaining()).toBe(0);
    await next.dispose();
    await seeded.dispose();
    for (let i = 0; i < 100 && sqlBackendStats().references > 0; i++) {
      await wait(5);
    }
    expect(sqlBackendStats()).toEqual({ backends: 0, references: 0 });
  });
});

describe('SqlStorage default database', () => {
  // What Mochi.serve({ storage }) and Mochi.worker({ storage }) record at boot.
  const appStorageSlot = pinGlobal<{ storage?: unknown }>('__mochi_app_storage__', () => ({}));
  afterEach(() => {
    appStorageSlot.storage = undefined;
  });

  test("without a storage of its own it uses the app's database, read when first used", async () => {
    const dbPath = makeDbPath('app.sqlite');
    // Constructed before the app's storage is known, as a module-scope cache is.
    const storage = new SqlStorage({ purgeInterval: 0 });
    created.push(storage);
    await runStartupMigrations({ type: 'sqlite', path: dbPath });
    await storage.setItem('k', { value: 1, createdAt: 0 });
    expect(await queryDb<{ n: number }>(dbPath, 'SELECT count(*) AS n FROM mochi_cache')).toEqual([{ n: 1 }]);

    // A storage of its own still overrides that for one instance.
    const other = makeDbPath('other.sqlite');
    const overridden = makeStorage({ path: other });
    await overridden.setItem('k', { value: 2, createdAt: 0 });
    expect(await queryDb<{ n: number }>(other, 'SELECT count(*) AS n FROM mochi_cache')).toEqual([{ n: 1 }]);
    expect(await queryDb<{ n: number }>(dbPath, 'SELECT count(*) AS n FROM mochi_cache')).toEqual([{ n: 1 }]);
  });

  test('with neither its own storage nor an app storage it fails on first use, saying why', async () => {
    const orphan = new SqlStorage({ purgeInterval: 0 });
    created.push(orphan);
    await expect(orphan.getItem('k')).rejects.toThrow(
      'SqlStorage: no `storage` was given, and neither `Mochi.serve()` nor `Mochi.worker()` has a `storage` database to default to.',
    );
  });

  test('a storage first used before the app has a database still starts its sweeper once it has one', async () => {
    const storage = new SqlStorage({ maxAge: 5, purgeInterval: 20 });
    created.push(storage);
    await expect(storage.getItem('early')).rejects.toThrow(/no `storage` was given/);

    await runStartupMigrations({ type: 'sqlite', path: makeDbPath('late.sqlite') });
    await storage.setItem('ephemeral', { value: 1, createdAt: 0 });
    for (let i = 0; i < 200 && (await storage.getItem('ephemeral')) !== null; i++) {
      await wait(10);
    }
    expect(await storage.getItem('ephemeral')).toBeNull();
  });
});
