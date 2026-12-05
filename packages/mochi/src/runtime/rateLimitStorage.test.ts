import { describe, expect, test } from 'bun:test';
import { assertRateLimitOptions, createRouteLimiter, rateLimitDatabaseStore, rateLimitMemoryStore, type MochiRateLimitOptions } from './rateLimit';
import { SqlRateLimitStore } from './rateLimitSqlStore';
import { sqlClientStats } from '../utils/sqlClient';

describe('rateLimit storage option', () => {
  test('a store of your own is used as it is and stays yours', () => {
    const own = rateLimitMemoryStore();
    const shared = rateLimitMemoryStore();
    const limiter = createRouteLimiter({ limit: 5, storage: own }, '/a', shared);
    expect(limiter.store).toBe(own);
    expect(limiter.ownsStore).toBe(false);
  });

  test('a limiter on a shared store does not own it, so retiring the limiter leaves the store to its owner', () => {
    const shared = rateLimitMemoryStore();
    for (const storage of [undefined, { type: 'sqlite', path: './limits.db' }] as const) {
      const limiter = createRouteLimiter({ limit: 5, storage }, '/a', shared);
      expect(limiter.store).toBe(shared);
      expect(limiter.ownsStore).toBe(false);
    }
  });

  test("'memory', or nothing to share, gives the limiter a store of its own", () => {
    const shared = rateLimitMemoryStore();
    expect(createRouteLimiter({ limit: 5 }).ownsStore).toBe(true);
    const inMemory = createRouteLimiter({ limit: 5, storage: 'memory' });
    expect(inMemory.ownsStore).toBe(true);
    expect(inMemory.store).not.toBe(shared);
  });

  test('a database store is made without opening anything, so a boot that fails afterwards leaves nothing behind', () => {
    const before = sqlClientStats();
    const store = rateLimitDatabaseStore({ type: 'sqlite', path: './never-opened/limits.db' });
    expect(store).toBeInstanceOf(SqlRateLimitStore);
    expect(sqlClientStats()).toEqual(before);
  });

  test('a whole config is checked without building a limiter for it', () => {
    expect(() => assertRateLimitOptions({ limit: 5, store: rateLimitMemoryStore() } as MochiRateLimitOptions)).toThrow('the `store` option is now `storage`');
    expect(() => assertRateLimitOptions({ limit: 5, window: 'soon' })).toThrow('Invalid window format');
    expect(() => assertRateLimitOptions({ limit: 5, window: '1m', storage: { type: 'postgres', url: 'postgres://localhost/app' } })).not.toThrow();
  });

  test('refuses the removed store option, and a storage that is none of the accepted forms', () => {
    expect(() => createRouteLimiter({ limit: 5, store: rateLimitMemoryStore() } as MochiRateLimitOptions)).toThrow('the `store` option is now `storage`');
    expect(() => createRouteLimiter({ limit: 5, storage: { sqlite: './limits.db' } as never })).toThrow('`storage` must be');
    expect(() => createRouteLimiter({ limit: 5, storage: 'redis' as never })).toThrow('`storage` must be');
  });
});
