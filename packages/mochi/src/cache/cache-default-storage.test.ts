import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { releaseAppCacheStorages } from './app-storage';
import { MochiCache, type MochiCacheOptions } from './cache';
import { MemoryStorage } from './cache-storage';
import { startTestPostgres, type TestPostgres } from '../__fixtures__/postgres/startTestPostgres';
import { runStartupMigrations } from '../migrations/startup';
import { pinGlobal } from '../utils/globalState';
import { sqlClientStats } from '../utils/sqlClient';

const dir = mkdtempSync(path.join(tmpdir(), 'mochi-cache-default-'));
// What Mochi.serve({ storage }) and Mochi.worker({ storage }) record when they start.
const appStorageSlot = pinGlobal<{ storage?: unknown }>('__mochi_app_storage__', () => ({}));
let pg: TestPostgres;
let files = 0;

const window = { minTimeToStale: 60_000, maxTimeToLive: 120_000 };

async function startAppOnSqlite(): Promise<string> {
  const file = path.join(dir, `app-${++files}.sqlite`);
  await runStartupMigrations({ type: 'sqlite', path: file });
  return file;
}

function rows(file: string): { namespace: string; n: number }[] {
  const db = new Database(file, { readonly: true });
  try {
    return db.query('SELECT namespace, count(*) AS n FROM mochi_cache GROUP BY namespace ORDER BY namespace').all() as { namespace: string; n: number }[];
  } finally {
    db.close();
  }
}

beforeAll(async () => {
  pg = await startTestPostgres({ maxConnections: Infinity });
});

afterEach(async () => {
  await releaseAppCacheStorages();
  appStorageSlot.storage = undefined;
});

afterAll(async () => {
  await pg?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('MochiCache options', () => {
  test('a cache without a storage of its own needs a namespace, and one with a storage takes none', () => {
    expect(() => new MochiCache({} as MochiCacheOptions)).toThrow('a cache without a `storage` of its own needs a `namespace`');
    expect(() => new MochiCache(undefined as unknown as MochiCacheOptions)).toThrow('needs a `namespace`');
    expect(() => new MochiCache({ namespace: '  ' })).toThrow('needs a `namespace`');
    expect(() => new MochiCache({ namespace: 'pokemon', storage: new MemoryStorage() } as unknown as MochiCacheOptions)).toThrow(
      '`namespace` only applies to a cache without a `storage`',
    );
    expect(() => new MochiCache({ storage: new MemoryStorage() })).not.toThrow();
    expect(() => new MochiCache({ namespace: 'pokemon' })).not.toThrow();
  });
});

describe('a MochiCache without a storage follows the app', () => {
  test('in an app without a storage database its entries stay in memory', async () => {
    const before = sqlClientStats();
    const cache = new MochiCache({ namespace: 'memory-only', ...window });
    let computed = 0;
    expect(await cache.fetch('k', () => ++computed)).toBe(1);
    expect(await cache.fetch('k', () => ++computed)).toBe(1);
    expect(sqlClientStats()).toEqual(before);
  });

  test("with a storage database its entries are rows in that database, under the cache's namespace", async () => {
    const file = await startAppOnSqlite();
    const pokemon = new MochiCache({ namespace: 'pokemon', ...window });
    const moves = new MochiCache({ namespace: 'moves', ...window });
    await pokemon.fetch('pikachu', () => ({ type: 'electric' }));
    await pokemon.fetch('eevee', () => ({ type: 'normal' }));
    // The same key in another namespace is another entry.
    expect(await moves.fetch('pikachu', () => 'thunderbolt')).toBe('thunderbolt');
    expect(rows(file)).toEqual([
      { namespace: 'moves', n: 1 },
      { namespace: 'pokemon', n: 2 },
    ]);

    // Two cache objects with one namespace are one cache: the same module, loaded by the server and again inside the
    // compiled pages, makes two.
    const again = new MochiCache({ namespace: 'pokemon', ...window });
    expect(await again.fetch('pikachu', () => ({ type: 'never computed' }))).toEqual({ type: 'electric' });

    await moves.clearItems();
    expect(rows(file)).toEqual([{ namespace: 'pokemon', n: 2 }]);
  });

  test('the database keeps an entry for as long as the cache may serve it', async () => {
    const file = await startAppOnSqlite();
    const cache = new MochiCache({ namespace: 'kept', ...window });
    await cache.fetch('k', () => 1);
    // The storage's first sweep runs a second after its first use, and removes what is older than its maxAge.
    await Bun.sleep(1_400);
    expect(rows(file)).toEqual([{ namespace: 'kept', n: 1 }]);
  });

  test('a Postgres storage database works the same way', async () => {
    await runStartupMigrations({ type: 'postgres', url: pg.url });
    const cache = new MochiCache({ namespace: 'on-postgres', ...window });
    expect(await cache.fetch('k', () => ({ value: 1 }))).toEqual({ value: 1 });
    const stored = await pg.query<{ n: number }>("SELECT count(*)::int AS n FROM mochi_cache WHERE namespace = 'on-postgres'");
    expect(stored.rows[0]!.n).toBe(1);
  });

  test('a storage of its own keeps a cache out of the database', async () => {
    const file = await startAppOnSqlite();
    const cache = new MochiCache({ storage: new MemoryStorage(), ...window });
    await cache.fetch('k', () => 1);
    expect(rows(file)).toEqual([]);
  });

  test('a cache created before the app starts, as a module-scope cache is, moves to the database without a word', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cache = new MochiCache({ namespace: 'early-bird', ...window });
      const file = await startAppOnSqlite();
      await cache.fetch('k', () => 1);
      expect(rows(file)).toEqual([{ namespace: 'early-bird', n: 1 }]);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  test('a cache used before the app starts keeps those entries in memory, then moves to the database and says so once', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const cache = new MochiCache({ namespace: 'too-early', ...window });
      let computed = 0;
      expect(await cache.fetch('k', () => ++computed)).toBe(1);

      const file = await startAppOnSqlite();
      // What was cached in memory is not carried over, so the value is computed again and stored.
      expect(await cache.fetch('k', () => ++computed)).toBe(2);
      expect(await cache.fetch('k', () => ++computed)).toBe(2);
      expect(rows(file)).toEqual([{ namespace: 'too-early', n: 1 }]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.flat().join(' ')).toContain('MochiCache "too-early" was used before the app started');
    } finally {
      warn.mockRestore();
    }
  });

  test('stopping the app gives the database client up, and the cache takes it again when it is next used', async () => {
    const file = await startAppOnSqlite();
    const before = sqlClientStats();
    const cache = new MochiCache({ namespace: 'released', ...window });
    await cache.fetch('k', () => 1);
    expect(sqlClientStats()).toEqual({ clients: before.clients + 1, references: before.references + 1 });

    await releaseAppCacheStorages();
    expect(sqlClientStats()).toEqual(before);

    expect(await cache.fetch('k', () => 2)).toBe(1);
    expect(rows(file)).toEqual([{ namespace: 'released', n: 1 }]);
  });
});
