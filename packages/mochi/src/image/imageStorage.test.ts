import { describe, expect, test } from 'bun:test';
import { imageStorage } from './config';
import { MemoryStorage, SqliteStorage } from '../cache/cache-storage';

describe('image storage option', () => {
  test("'file', or no choice at all, leaves the cache to its own files under cacheDir", () => {
    expect(imageStorage(undefined, 60_000)).toEqual({});
    expect(imageStorage('file', 60_000)).toEqual({});
  });

  test("'memory' is an in-memory storage that the image sweeper can empty", () => {
    const { storage, owned } = imageStorage('memory', 60_000);
    expect(storage).toBeInstanceOf(MemoryStorage);
    expect(owned).toBeUndefined();
  });

  test('a database is a SQL storage the runtime owns, and so closes', async () => {
    const { storage, owned } = imageStorage({ type: 'sqlite', path: './never-opened.sqlite' }, 60_000);
    expect(storage).toBeInstanceOf(SqliteStorage);
    expect(owned).toBe(storage as SqliteStorage);
    await owned!.dispose();
  });

  test('a storage of your own is used as it is and stays yours', () => {
    const own = new MemoryStorage();
    expect(imageStorage(own, 60_000)).toEqual({ storage: own });
  });

  test('anything else is refused', () => {
    expect(() => imageStorage({ sqlite: './images.sqlite' } as never, 60_000)).toThrow('image: `storage` must be');
    expect(() => imageStorage('redis' as never, 60_000)).toThrow('image: `storage` must be');
    expect(() => imageStorage(null as never, 60_000)).toThrow('image: `storage` must be');
  });
});
