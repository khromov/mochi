import type { Storage, SweepOptions, SweepResult } from './cache';
import { acquireSqlBackend, sqlCacheTuning, type OpKind, type SqlBackendHandle, type SqlOp } from './sql-backend';
import { assertMaxAge, assertPurgeInterval, assertPurgeOnInit, clampTimerMs, jsonForm } from './storage-common';
import { mochiEvents } from '../events';
import { isValidStorage, type MochiStorage } from '../migrations/storage';
import { isBuildingEntry } from '../utils/buildFlag';
import { pinGlobal } from '../utils/globalState';
import { logger } from '../utils/log';
import { sqlTargetFor, type SqlTarget } from '../utils/sqlClient';

interface SweeperOwner {
  stop(): void;
}

const sweeperOwners = pinGlobal('__mochi_cache_sweeper_owners__', () => new Map<string, SweeperOwner>());

const COMMON_OPTION_KEYS = new Set(['namespace', 'purgeOnInit', 'purgeInterval', 'maxAge']);

interface InlineBinary {
  __mochiBinary: string;
}

interface ValueEnvelope {
  __mochiValue: unknown;
}

function isInlineBinary(value: unknown): value is InlineBinary {
  return typeof value === 'object' && value !== null && typeof (value as { __mochiBinary?: unknown }).__mochiBinary === 'string' && Object.keys(value).length === 1;
}

function isValueEnvelope(value: unknown): value is ValueEnvelope {
  return typeof value === 'object' && value !== null && '__mochiValue' in value;
}

// Mirrors `FileStorage.encodeBlobs` with offloading off — every non-null object is walked, class instances included —
// so a value reads back the same from any backend.
function encodeInlineValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return { __mochiBinary: Buffer.from(value).toString('base64') } satisfies InlineBinary;
  }
  const json = jsonForm(value);
  if (Array.isArray(json)) {
    return json.map(encodeInlineValue);
  }
  if (json !== null && typeof json === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(json)) {
      Object.defineProperty(out, k, { value: encodeInlineValue(v), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return json;
}

function decodeInlineValue(value: unknown): unknown {
  if (isInlineBinary(value)) {
    return new Uint8Array(Buffer.from(value.__mochiBinary, 'base64'));
  }
  if (Array.isArray(value)) {
    return value.map(decodeInlineValue);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      Object.defineProperty(out, k, { value: decodeInlineValue(v), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

// Rows are keyed by this digest, as `FileStorage` names its files, so a key of any length or content fits the index.
function hashKey(key: string): string {
  return new Bun.CryptoHasher('sha256').update(key).digest('hex');
}

const yieldToEventLoop = (): Promise<void> => new Promise((done) => setImmediate(done));

/**
 * One batch of a sweep or a clear: delete up to `$3` rows of namespace `$1` older than `$2` (`$4` repeats `$2`). The
 * batch is addressed by physical row id because, for any lookup by column, each planner can decide (Postgres on stale
 * statistics) to walk the whole namespace once per batch. Exported for the tests that pin its plan.
 */
export function sweepBatchSql(type: SqlTarget['type'], table: string, reportKeys: boolean): string {
  const rowId = type === 'sqlite' ? 'rowid' : 'ctid';
  const batch = `SELECT ${rowId} FROM ${table} WHERE namespace = $1 AND written_at < $2 ORDER BY written_at LIMIT $3`;
  const picked = type === 'sqlite' ? `rowid IN (${batch})` : `ctid = ANY (ARRAY(${batch}))`;
  // The outer age check spares an entry rewritten since the batch picked it; its unary plus keeps it off every index.
  return `DELETE FROM ${table} WHERE ${picked} AND +written_at < $4${reportKeys ? ' RETURNING key_json' : ''}`;
}

function assertAllowedKeys(options: unknown, primaryKey: string, label: string): void {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error(`${label}: expected an options object with \`${primaryKey}\`.`);
  }
  for (const key of Object.keys(options)) {
    if (key !== primaryKey && !COMMON_OPTION_KEYS.has(key)) {
      throw new Error(`${label}: unknown option "${key}".`);
    }
  }
}

export interface SqlStorageCommonOptions {
  /** Logical keyspace isolating this cache from other `MochiCache` instances sharing the same database. Default `'default'`. */
  namespace?: string;
  /** Delete this namespace's existing entries before serving reads or writes. Default `false`. */
  purgeOnInit?: boolean;
  /** Background sweep interval (ms) that deletes expired entries in this namespace. Default `60_000`. `<= 0` disables the sweeper. */
  purgeInterval?: number;
  /** Entries older than this (ms) are deleted by `sweep()`. Should be `>=` the cache's `maxTimeToLive`. Default `600_000`. */
  maxAge?: number;
}

export interface SqliteStorageOptions extends SqlStorageCommonOptions {
  /** The SQLite file; created along with parent directories if missing. */
  path: string;
}

export interface PostgresStorageOptions extends SqlStorageCommonOptions {
  /** A `postgres://` or `postgresql://` connection URL. */
  url: string;
}

/**
 * What `SqliteStorage` and `PostgresStorage` share: entries in the `mochi_cache` table of one database, isolated by
 * `namespace` (default `'default'`), so several caches, and on Postgres several server instances, can share it.
 */
abstract class SqlCacheStorage implements Storage {
  private readonly namespace: string;
  private readonly maxAge: number;
  private readonly purgeOnInit: boolean;
  private readonly sweepIntervalMs?: number;
  private claimed = false;
  private purged = false;
  private purging?: Promise<void>;
  private backend?: SqlBackendHandle;
  private activeSweep?: Promise<void>;
  private disposePromise?: Promise<void>;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private intervalTimer?: ReturnType<typeof setInterval>;
  private sweepKey?: string;
  private sweepOwner?: SweeperOwner;
  private disposed = false;
  private resolvedTarget?: SqlTarget;

  protected constructor(
    private readonly database: MochiStorage,
    private readonly label: string,
    options: SqlStorageCommonOptions,
  ) {
    const namespace = options.namespace ?? 'default';
    if (typeof namespace !== 'string' || namespace.trim().length === 0 || namespace.includes('\0')) {
      throw new Error(`${label}: namespace must be a non-empty string without null bytes.`);
    }
    const maxAge = options.maxAge ?? 600_000;
    const purgeInterval = options.purgeInterval ?? 60_000;
    assertMaxAge(label, maxAge);
    assertPurgeInterval(label, purgeInterval);
    assertPurgeOnInit(label, options.purgeOnInit);

    this.namespace = namespace;
    this.maxAge = maxAge;
    this.purgeOnInit = options.purgeOnInit ?? false;
    // Nothing ever expires with an infinite maxAge, so there is nothing to sweep.
    this.sweepIntervalMs = purgeInterval > 0 && Number.isFinite(maxAge) ? clampTimerMs(purgeInterval) : undefined;
  }

  private get target(): SqlTarget {
    return (this.resolvedTarget ??= sqlTargetFor(this.database));
  }

  async getItem(key: string): Promise<unknown> {
    const rows = (await this.run('read', (sql, table) => sql.unsafe(`SELECT value FROM ${table} WHERE namespace = $1 AND key_hash = $2`, [this.namespace, hashKey(key)]))) as {
      value: string;
    }[];
    const row = rows[0];
    if (!row) {
      return null;
    }
    const parsed = JSON.parse(row.value);
    if (!isValueEnvelope(parsed)) {
      return null;
    }
    return decodeInlineValue(parsed.__mochiValue);
  }

  async setItem(key: string, value: unknown): Promise<void> {
    const envelope: ValueEnvelope = { __mochiValue: value === undefined ? null : encodeInlineValue(value) };
    const serialized = JSON.stringify(envelope);
    // The key is stored JSON-encoded because Postgres text cannot hold the NUL or lone surrogates a JS string can.
    // Ascending `$1..$5` order is required by Bun's sqlite adapter, which binds array parameters positionally.
    await this.run('write', (sql, table) =>
      sql.unsafe(
        `INSERT INTO ${table} (namespace, key_hash, key_json, value, written_at) VALUES ($1, $2, $3, $4, $5) ` +
          `ON CONFLICT (namespace, key_hash) DO UPDATE SET key_json = excluded.key_json, value = excluded.value, written_at = excluded.written_at`,
        [this.namespace, hashKey(key), JSON.stringify(key), serialized, Date.now()],
      ),
    );
  }

  async removeItem(key: string): Promise<void> {
    await this.run('write', (sql, table) => sql.unsafe(`DELETE FROM ${table} WHERE namespace = $1 AND key_hash = $2`, [this.namespace, hashKey(key)]));
  }

  async clear(): Promise<void> {
    await this.ready();
    await this.clearNamespace();
  }

  async count(): Promise<number> {
    const rows = (await this.run('read', (sql, table) => sql.unsafe(`SELECT count(*) AS n FROM ${table} WHERE namespace = $1`, [this.namespace]))) as {
      n: number | bigint | string;
    }[];
    return Number(rows[0]?.n ?? 0);
  }

  async keys(): Promise<string[]> {
    const rows = (await this.run('read', (sql, table) => sql.unsafe(`SELECT key_json FROM ${table} WHERE namespace = $1`, [this.namespace]))) as { key_json: string }[];
    return rows.map((row) => JSON.parse(row.key_json) as string);
  }

  /** Delete entries older than `maxAge`. */
  async sweep(now: number = Date.now(), options: SweepOptions = {}): Promise<SweepResult> {
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new Error(`${this.label}.sweep(): now must be a finite timestamp.`);
    }
    if (!Number.isFinite(this.maxAge)) {
      return options.reportKeys ? { removed: 0, removedKeys: [] } : { removed: 0 };
    }
    await this.ready();
    const { removed, removedKeys } = await this.deleteBatches('sweep', Math.floor(now - this.maxAge), options.reportKeys === true);
    return options.reportKeys ? { removed, removedKeys } : { removed };
  }

  /** Stop the background sweep and release the shared database client, which closes once its last user has. */
  dispose(): Promise<void> {
    this.disposed = true;
    this.stopSweepTimers();
    if (this.sweepKey !== undefined && sweeperOwners.get(this.sweepKey) === this.sweepOwner) {
      sweeperOwners.delete(this.sweepKey);
    }
    this.sweepKey = undefined;
    this.sweepOwner = undefined;

    this.disposePromise ??= this.runDispose();
    return this.disposePromise;
  }

  private async runDispose(): Promise<void> {
    await this.purging?.catch(() => {});
    await this.activeSweep?.catch(() => {});
    await this.detach();
  }

  private detach(): Promise<void> {
    const backend = this.backend;
    this.backend = undefined;
    return backend ? backend.release() : Promise.resolve();
  }

  private assertOpen(): void {
    if (this.disposed) {
      throw new Error(`${this.label} has been disposed.`);
    }
  }

  private async run<T>(kind: OpKind, op: SqlOp<T>): Promise<T> {
    await this.ready();
    return this.exec(kind, op);
  }

  private async ready(): Promise<void> {
    this.assertOpen();
    this.claim();
    if (this.purgeOnInit && !this.purged) {
      this.purging ??= this.clearNamespace()
        .then(() => {
          this.purged = true;
        })
        .finally(() => {
          this.purging = undefined;
        });
      await this.purging;
    }
  }

  // Attached on first use, and again after a newer instance took this one's reference over; never once disposed,
  // because nothing would release that reference again.
  private attach(): SqlBackendHandle {
    if (!this.backend) {
      this.assertOpen();
      this.backend = acquireSqlBackend(this.target);
    }
    return this.backend;
  }

  private exec<T>(kind: OpKind, op: SqlOp<T>): Promise<T> {
    // A call issued before dispose() still completes on an open database; one that was waiting for it to open does not.
    return this.attach().run(kind, op, () => this.assertOpen());
  }

  // Bounded by the newest entry present when the call began, so writers that keep adding entries cannot keep it running.
  private async clearNamespace(): Promise<void> {
    const rows = (await this.exec('read', (sql, table) => sql.unsafe(`SELECT max(written_at) AS latest FROM ${table} WHERE namespace = $1`, [this.namespace]))) as {
      latest: number | bigint | string | null;
    }[];
    const latest = rows[0]?.latest;
    if (latest !== null && latest !== undefined) {
      await this.deleteBatches('write', Number(latest) + 1, false);
    }
  }

  /**
   * Delete this namespace's entries written before `cutoff`, a bounded batch per statement with a yield in between, so
   * a large backlog neither holds SQLite's write lock (and the event loop with it) nor one long Postgres transaction.
   */
  private async deleteBatches(kind: OpKind, cutoff: number, reportKeys: boolean): Promise<{ removed: number; removedKeys: string[] }> {
    const batchSize = sqlCacheTuning.sweepBatchSize;
    let removed = 0;
    const removedKeys: string[] = [];
    for (;;) {
      this.assertOpen();
      const result = (await this.exec(kind, (sql, table, type) => sql.unsafe(sweepBatchSql(type, table, reportKeys), [this.namespace, cutoff, batchSize, cutoff]))) as {
        key_json: string;
      }[] & { count?: number };
      // The driver reports affected rows, so nothing is materialised unless the caller asked for the keys.
      const deleted = reportKeys ? result.length : Number(result.count ?? 0);
      removed += deleted;
      for (const row of reportKeys ? result : []) {
        removedKeys.push(JSON.parse(row.key_json) as string);
      }
      // Only an empty batch ends the run: a short one may have skipped rows another process rewrote or swept meanwhile.
      if (deleted === 0) {
        return { removed, removedKeys };
      }
      await yieldToEventLoop();
    }
  }

  private stopSweepTimers(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
    }
    this.initialTimer = undefined;
    this.intervalTimer = undefined;
  }

  /**
   * On first use, take this (database, namespace)'s slot over from any earlier instance and start sweeping. Waiting for
   * a first use keeps an instance that is only constructed from ever touching the database, and lets one constructed
   * while the entry is inspected, as on every dev reload, still take over once requests reach it.
   */
  private claim(): void {
    if (this.claimed || isBuildingEntry()) {
      return;
    }
    // Keyed per (database, namespace) so HMR reloads replace dead sweepers while distinct namespaces keep their own maxAge schedule.
    // Read before the flag is set: with no database to default to yet this throws, and a later call has to claim again.
    const key = `${this.target.key}\0${this.namespace}`;
    this.claimed = true;
    // Before the previous owner lets go, so the client and the failure gate they share are not torn down in between.
    this.attach();
    sweeperOwners.get(key)?.stop();
    this.sweepKey = key;
    // A superseded instance is usually a dead HMR copy nobody can dispose(), so the takeover also drops its reference
    // on the shared client; if something still uses it, its next call simply attaches again.
    this.sweepOwner = {
      stop: () => {
        this.stopSweepTimers();
        void this.detach();
      },
    };
    sweeperOwners.set(key, this.sweepOwner);

    if (this.sweepIntervalMs === undefined) {
      return;
    }
    const tick = async (): Promise<void> => {
      if (this.disposed || this.activeSweep) {
        return;
      }
      const start = Date.now();
      const task = (async () => {
        try {
          const { removed } = await this.sweep(start);
          if (!this.disposed) {
            mochiEvents.emit('cache:sweep', { removed, durationMs: Date.now() - start });
          }
        } catch (err) {
          if (!this.disposed) {
            logger.warn(`Cache sweep failed: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      })();
      this.activeSweep = task;
      try {
        await task;
      } finally {
        if (this.activeSweep === task) {
          this.activeSweep = undefined;
        }
        // Superseded while it ran: the reference this sweep took again has nobody left to release it.
        if (sweeperOwners.get(key) !== this.sweepOwner) {
          void this.detach();
        }
      }
    };
    this.initialTimer = setTimeout(tick, 1_000);
    this.intervalTimer = setInterval(tick, this.sweepIntervalMs);
    this.initialTimer.unref?.();
    this.intervalTimer.unref?.();
  }
}

/**
 * SQLite-backed `Storage` for {@link MochiCache}: entries in the `mochi_cache` table of the file at `path`, which is
 * switched to WAL mode.
 */
export class SqliteStorage extends SqlCacheStorage {
  constructor(options: SqliteStorageOptions) {
    assertAllowedKeys(options, 'path', 'SqliteStorage');
    const database = { type: 'sqlite', path: options.path } as const;
    if (!isValidStorage(database)) {
      throw new Error('SqliteStorage: `path` must be a non-empty file path (":memory:" and "?" URI query strings are not supported; use MemoryStorage for in-memory caching).');
    }
    super(database, 'SqliteStorage', options);
  }
}

/** Postgres-backed `Storage` for {@link MochiCache}: entries in the `mochi_cache` table of the database at `url`, shared by every instance on it. */
export class PostgresStorage extends SqlCacheStorage {
  constructor(options: PostgresStorageOptions) {
    assertAllowedKeys(options, 'url', 'PostgresStorage');
    const database = { type: 'postgres', url: options.url } as const;
    if (!isValidStorage(database)) {
      throw new Error('PostgresStorage: `url` must be a `postgres://` or `postgresql://` connection URL.');
    }
    super(database, 'PostgresStorage', options);
  }
}

/** The cache storage for a database given in the app's `storage` form, which is how the framework's own defaults name one. */
export function sqlStorageFor(database: MochiStorage, options: SqlStorageCommonOptions = {}): SqliteStorage | PostgresStorage {
  return database.type === 'sqlite' ? new SqliteStorage({ ...options, path: database.path }) : new PostgresStorage({ ...options, url: database.url });
}
