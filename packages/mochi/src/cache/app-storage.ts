import type { Storage } from './cache';
import { MemoryStorage } from './cache-storage';
import { sqlStorageFor } from './sql-storage';
import { getAppStorage } from '../migrations/startup';
import { pinGlobal } from '../utils/globalState';
import { logger } from '../utils/log';

// Pinned so duplicate bundled copies of the framework (the server runtime and each SSR chunk) release the same set.
const inDatabase = pinGlobal('__mochi_app_cache_storages__', () => new Set<AppCacheStorage>());

/**
 * The storage of a `MochiCache` that names none. It follows the app: entries go in the app's `storage` database, under
 * the cache's namespace, once `Mochi.serve()` or `Mochi.worker()` has started with one, and in memory until then and
 * in an app without one. Looked up per call rather than at construction, which usually runs at module scope before the
 * app has started.
 */
export class AppCacheStorage implements Storage {
  private memory?: MemoryStorage;
  private database?: ReturnType<typeof sqlStorageFor>;

  constructor(
    private readonly namespace: string,
    private readonly maxAge: number,
  ) {}

  getItem(key: string): unknown {
    return this.current().getItem(key);
  }

  setItem(key: string, value: unknown): void | Promise<void> {
    return this.current().setItem(key, value);
  }

  removeItem(key: string): void | Promise<void> {
    return this.current().removeItem(key);
  }

  clear(): void | Promise<void> {
    return this.current().clear();
  }

  /** Give the database client up on shutdown. The cache stays usable: its next call takes a client again. */
  async release(): Promise<void> {
    const database = this.database;
    this.database = undefined;
    inDatabase.delete(this);
    await database?.dispose();
  }

  private current(): Storage {
    if (this.database) {
      return this.database;
    }
    const app = getAppStorage();
    if (!app) {
      return (this.memory ??= new MemoryStorage());
    }
    if (this.memory) {
      // Only a cache already used can have entries to lose, and only such a move is worth a line in the log.
      logger.warn(
        `MochiCache "${this.namespace}" was used before the app started, so what it cached until now stayed in memory. From here on its entries are in the app's storage database. Use it after Mochi.serve() has started (the "mochi:ready" hook or a request), or give it a storage of its own.`,
      );
      this.memory.dispose();
      this.memory = undefined;
    }
    this.database = sqlStorageFor(app, { namespace: this.namespace, maxAge: this.maxAge });
    inDatabase.add(this);
    return this.database;
  }
}

/** Release every default cache's database client, on shutdown. */
export async function releaseAppCacheStorages(): Promise<void> {
  await Promise.all([...inDatabase].map((storage) => storage.release()));
}
