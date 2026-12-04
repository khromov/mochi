import { SQL } from 'bun';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { applyFilter } from '../extensions';
import { CACHE_TABLE } from '../migrations/internal';
import { ensureInternalMigrations } from '../migrations/startup';
import { pinGlobal } from '../utils/globalState';
import type { PostgresConnectionOptions } from '../utils/postgresUrl';

/** Internal limits of the SQL cache backends. Not public API: exported so tests can shrink them. */
export const sqlCacheTuning = {
  /** Postgres connections per database, shared by every namespace on it. */
  poolMax: 4,
  idleTimeoutSeconds: 30,
  connectionTimeoutSeconds: 5,
  /** Client-side limit on one Postgres cache statement. */
  queryTimeoutMs: 5_000,
  /** Limit on opening the database and applying the cache schema. */
  initTimeoutMs: 10_000,
  /** How long calls fail fast after the database was unreachable or too slow. */
  unavailableCooldownMs: 5_000,
  /** How long writes fail fast after SQLite reported the write lock busy. */
  busyCooldownMs: 1_000,
  /** SQLite waits for a lock by sleeping the only thread, so a cache statement gives up quickly and reads as a miss. */
  sqliteBusyTimeoutMs: 250,
  /** Opening and migrating happens once per process, where waiting out a peer's cold boot beats failing. */
  sqliteInitBusyTimeoutMs: 5_000,
  /** How long a client being closed may wait for its running statements, so one stuck on the server cannot hold it open. */
  closeTimeoutSeconds: 5,
  sweepBatchSize: 1_000,
};

export type SqlTarget = { type: 'sqlite'; key: string; file: string } | { type: 'postgres'; key: string; options: PostgresConnectionOptions; host: string };

/** A `sweep` is a write whose own failure does not count against the backend: slow maintenance must not switch foreground caching off. */
export type OpKind = 'read' | 'write' | 'sweep';

/** A lazy Bun.SQL query: it starts when awaited, and `cancel()` asks Postgres to stop it. */
export interface SqlQuery<T> extends PromiseLike<T> {
  cancel?(): unknown;
}

export type SqlOp<T> = (sql: SQL, table: string, type: SqlTarget['type']) => SqlQuery<T>;

class SqlCacheTimeoutError extends Error {
  override name = 'SqlCacheTimeoutError';
}

/** Thrown without touching the database while a recent failure's cool-off lasts. */
export class SqlCacheUnavailableError extends Error {
  override name = 'SqlCacheUnavailableError';
}

interface Failure {
  scope: 'all' | 'write';
  cooldownMs: number;
}

interface Limits {
  /** Postgres: how long one statement may run. SQLite: how long one may wait for the write lock. */
  statementTimeoutMs: number;
  unavailableCooldownMs: number;
  busyCooldownMs: number;
}

function filtered(name: string, value: unknown, valid: (n: number) => boolean, expected: string): number {
  if (typeof value !== 'number' || !valid(value)) {
    throw new Error(`The '${name}' filter must return ${expected}, but returned ${String(value)}.`);
  }
  return value;
}

const positive = (n: number) => Number.isFinite(n) && n > 0;
const notNegative = (n: number) => Number.isFinite(n) && n >= 0;

function defaultLimits(storage: SqlTarget['type']): Limits {
  return {
    statementTimeoutMs: storage === 'postgres' ? sqlCacheTuning.queryTimeoutMs : sqlCacheTuning.sqliteBusyTimeoutMs,
    unavailableCooldownMs: sqlCacheTuning.unavailableCooldownMs,
    busyCooldownMs: sqlCacheTuning.busyCooldownMs,
  };
}

// Resolved when a client opens rather than when a storage is constructed, which usually happens at module scope
// before `Mochi.serve()` has registered any filter.
function resolveLimits(storage: SqlTarget['type']): Limits {
  const defaults = defaultLimits(storage);
  const cooldown = (reason: 'unavailable' | 'busy', fallback: number) =>
    filtered('cache:cooldownMs', applyFilter('cache:cooldownMs', fallback, { storage, reason }), notNegative, 'a finite number of milliseconds, 0 or more');
  return {
    statementTimeoutMs: filtered(
      'cache:statementTimeoutMs',
      applyFilter('cache:statementTimeoutMs', defaults.statementTimeoutMs, { storage }),
      positive,
      'a positive, finite number of milliseconds',
    ),
    unavailableCooldownMs: cooldown('unavailable', defaults.unavailableCooldownMs),
    // Only a SQLite write can find the lock busy, so Postgres is not asked about a cool-off it never uses.
    busyCooldownMs: storage === 'sqlite' ? cooldown('busy', defaults.busyCooldownMs) : defaults.busyCooldownMs,
  };
}

const POSTGRES_UNREACHABLE = /^ERR_POSTGRES_(CONNECTION|IDLE_TIMEOUT|LIFETIME_TIMEOUT|TLS|\w*AUTHENTICATION|INVALID_SERVER|SASL|CHANNEL_BINDING)/;
// Connection exceptions, failed logins, a missing database, resource exhaustion, operator intervention (which includes
// a cancelled statement), system errors, and lock_timeout.
const POSTGRES_UNAVAILABLE_SQLSTATE = /^(08|28|3D|53|57|58)|^55P03$/;
const SQLITE_CONTENDED = /^SQLITE_(BUSY|LOCKED)/;
const SQLITE_UNUSABLE = /^SQLITE_(IOERR|FULL|CANTOPEN|READONLY|CORRUPT|NOTADB|PROTOCOL|NOMEM)/;

export function isSqliteBusy(err: unknown): boolean {
  return SQLITE_CONTENDED.test(String((err as { code?: unknown } | null)?.code ?? ''));
}

// Only failures that say the backend itself is unreachable, overloaded or locked trip the gate; an error about one
// statement's data must not switch the cache off for every other key.
function failureOf(err: unknown, kind: OpKind, limits: Limits): Failure | undefined {
  if (err instanceof SqlCacheTimeoutError) {
    return { scope: 'all', cooldownMs: limits.unavailableCooldownMs };
  }
  const { code, errno } = (err ?? {}) as { code?: unknown; errno?: unknown };
  const name = String(code ?? '');
  // WAL readers never wait for the writer, so a busy write lock stops writes only.
  const sqliteScope = kind === 'read' ? 'all' : 'write';
  if (SQLITE_CONTENDED.test(name)) {
    return { scope: sqliteScope, cooldownMs: limits.busyCooldownMs };
  }
  if (SQLITE_UNUSABLE.test(name)) {
    return { scope: sqliteScope, cooldownMs: limits.unavailableCooldownMs };
  }
  if (POSTGRES_UNREACHABLE.test(name) || (name === 'ERR_POSTGRES_SERVER_ERROR' && POSTGRES_UNAVAILABLE_SQLSTATE.test(String(errno ?? '')))) {
    return { scope: 'all', cooldownMs: limits.unavailableCooldownMs };
  }
  return undefined;
}

/**
 * Circuit breaker shared by every cache on one database. After a failure it rejects calls at once for a cool-off, then
 * lets a single probe through; the others keep failing fast until that probe answers.
 */
class FailureGate {
  private until = { all: 0, write: 0 };
  private probing = false;
  private lastError: unknown;

  constructor(private readonly label: string) {}

  /** Returns whether this call is the probe; throws while calls must fail fast. */
  admit(kind: OpKind): boolean {
    const until = kind === 'read' ? this.until.all : Math.max(this.until.all, this.until.write);
    if (until === 0) {
      return false;
    }
    const remaining = until - Date.now();
    if (remaining > 0 || this.probing) {
      const reason = this.lastError instanceof Error ? this.lastError.message : String(this.lastError);
      const wait = remaining > 0 ? `for another ${remaining}ms` : 'until the retry in flight answers';
      throw new SqlCacheUnavailableError(`${this.label}: backend unavailable, failing fast ${wait} (${reason})`, { cause: this.lastError });
    }
    this.probing = true;
    return true;
  }

  /** `'neutral'` settles a call that says nothing about the backend either way, leaving the gate as it was. */
  settle(kind: OpKind, probe: boolean, outcome: 'ok' | 'neutral' | Failure, error?: unknown): void {
    if (probe) {
      this.probing = false;
    }
    if (typeof outcome === 'object') {
      this.until[outcome.scope] = Date.now() + outcome.cooldownMs;
      this.lastError = error;
    } else if (probe && outcome === 'ok') {
      this.until.all = 0;
      if (kind !== 'read') {
        this.until.write = 0;
      }
    }
  }
}

function withTimeout<T>(query: SqlQuery<T>, ms: number, describe: () => string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new SqlCacheTimeoutError(describe()));
      // Frees the pooled connection; the query's own late rejection is absorbed by the handlers below.
      try {
        query.cancel?.();
      } catch {
        /* the query had already settled */
      }
    }, ms);
    query.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function journalMode(rows: unknown): string {
  return String((rows as { journal_mode?: unknown }[])[0]?.journal_mode ?? '').toLowerCase();
}

// The switch to WAL takes its lock on a path SQLite's busy handler does not cover, so a peer's write or its own switch
// fails this one at once whatever busy_timeout says; retry with jitter so cold-booting processes don't stay in step.
async function enableWal(sql: SQL, file: string): Promise<void> {
  const deadline = Date.now() + sqlCacheTuning.sqliteInitBusyTimeoutMs;
  for (let attempt = 0; ; attempt++) {
    let problem: string;
    try {
      if (journalMode(await sql.unsafe('PRAGMA journal_mode')) === 'wal') {
        return;
      }
      const mode = journalMode(await sql.unsafe('PRAGMA journal_mode = WAL'));
      if (mode === 'wal') {
        return;
      }
      problem = `journal_mode stayed "${mode}"`;
    } catch (err) {
      if (!isSqliteBusy(err)) {
        throw err;
      }
      problem = (err as Error).message;
    }
    if (Date.now() >= deadline) {
      throw new Error(`SqliteStorage: could not switch ${file} to WAL mode within ${sqlCacheTuning.sqliteInitBusyTimeoutMs}ms (${problem}).`);
    }
    await Bun.sleep(Math.min(200, 5 * 2 ** attempt) * (0.5 + Math.random()));
  }
}

interface Connection {
  sql: SQL;
  table: string;
}

const QUOTED_CACHE_TABLE = `"${CACHE_TABLE}"`;

/**
 * One SQL client per database, shared by every `SqliteStorage` / `PostgresStorage` instance and namespace on it and
 * closed when the last of them releases it — so dev reloads and extra namespaces never multiply connections.
 */
class SqlBackend {
  private refs = 0;
  private opened = false;
  private connection?: Promise<Connection>;
  private limits: Limits;
  private readonly gate: FailureGate;
  private readonly label: string;

  constructor(private readonly target: SqlTarget) {
    this.label = target.type === 'sqlite' ? 'SqliteStorage' : 'PostgresStorage';
    this.gate = new FailureGate(this.label);
    this.limits = defaultLimits(target.type);
  }

  get references(): number {
    return this.refs;
  }

  retain(): void {
    this.refs++;
  }

  /** Drop one reference; the last one closes the client. Resolves once this backend holds no open client on its behalf. */
  async release(): Promise<void> {
    if (--this.refs > 0) {
      return;
    }
    if (backends.get(this.target.key) === this) {
      backends.delete(this.target.key);
    }
    const connection = this.connection;
    this.connection = undefined;
    const opened = await connection?.catch(() => undefined);
    await opened?.sql.close({ timeout: sqlCacheTuning.closeTimeoutSeconds }).catch(() => {});
  }

  /** `afterOpening` runs only for a call that had to wait for the database to open, and may throw to abandon it. */
  async run<T>(kind: OpKind, op: SqlOp<T>, afterOpening?: () => void): Promise<T> {
    // A released backend has left the registry, so a client opened now would never be closed.
    if (this.refs <= 0) {
      throw new Error(`${this.label}: the database client was released.`);
    }
    const probe = this.gate.admit(kind);
    let connecting: Promise<Connection> | undefined;
    let connected = false;
    try {
      const waited = !this.opened;
      connecting = this.connect();
      const { sql, table } = await connecting;
      connected = true;
      if (waited) {
        afterOpening?.();
      }
      const query = op(sql, table, this.target.type);
      // SQLite runs the statement inside the call that starts it, where no timer can fire; busy_timeout bounds it instead.
      const result =
        this.target.type === 'postgres'
          ? await withTimeout(query, this.limits.statementTimeoutMs, () => `${this.label}: statement exceeded ${this.limits.statementTimeoutMs}ms`)
          : await query;
      this.gate.settle(kind, probe, 'ok');
      return result;
    } catch (err) {
      if (!connected) {
        // A failed open is not retried, and the schema not re-applied, until the cool-off ends.
        this.gate.settle(kind, probe, { scope: 'all', cooldownMs: this.limits.unavailableCooldownMs }, err);
      } else {
        if (err instanceof SqlCacheTimeoutError && connecting) {
          this.abandon(connecting);
        }
        // An error about one statement's data means the backend answered, which is all a probe needs to know. A failed
        // sweep leaves an open gate alone, but as the probe of a closed one it has to keep it closed.
        this.gate.settle(kind, probe, kind === 'sweep' && !probe ? 'neutral' : (failureOf(err, kind, this.limits) ?? 'ok'), err);
      }
      throw err;
    }
  }

  // Cancelling cannot free a connection whose peer went silent, and a pool of those never recovers, so the client a
  // statement timed out on is replaced; the grace lets its other statements, and the cancellation, finish first.
  private abandon(connecting: Promise<Connection>): void {
    if (this.connection !== connecting) {
      return;
    }
    this.connection = undefined;
    this.opened = false;
    void connecting.then(({ sql }) => sql.close({ timeout: sqlCacheTuning.closeTimeoutSeconds })).catch(() => {});
  }

  private connect(): Promise<Connection> {
    if (!this.connection) {
      this.limits = resolveLimits(this.target.type);
      const attempt = this.target.type === 'sqlite' ? this.openSqlite(this.target.file) : this.openPostgres(this.target.options, this.target.host);
      this.connection = attempt;
      attempt.then(
        () => {
          this.opened = this.connection === attempt;
        },
        () => {
          if (this.connection === attempt) {
            this.connection = undefined;
          }
        },
      );
    }
    return this.connection;
  }

  private async openSqlite(file: string): Promise<Connection> {
    // A no-op for the app's own `storage`, which `Mochi.serve()` migrated at boot; any other file gets the schema here,
    // inside a request, so its wait for another process's lock is the short one.
    await ensureInternalMigrations({ type: 'sqlite', path: file }, { timeoutMs: sqlCacheTuning.initTimeoutMs, sqliteBusyTimeoutMs: sqlCacheTuning.sqliteInitBusyTimeoutMs });
    mkdirSync(dirname(file), { recursive: true });
    const sql = new SQL({ adapter: 'sqlite', filename: file });
    try {
      await sql.unsafe(`PRAGMA busy_timeout = ${sqlCacheTuning.sqliteInitBusyTimeoutMs}`);
      await enableWal(sql, file);
      // Without an fsync per write the lock is held a fraction as long; in WAL mode this risks only the newest entries on power loss, never the file.
      await sql.unsafe('PRAGMA synchronous = NORMAL');
      await sql.unsafe(`PRAGMA busy_timeout = ${Math.ceil(this.limits.statementTimeoutMs)}`);
      return { sql, table: QUOTED_CACHE_TABLE };
    } catch (err) {
      await sql.close().catch(() => {});
      throw err;
    }
  }

  /** Resolves to the schema the cache table lives in, quoted for use inside an identifier. */
  private async preparePostgres(sql: SQL, url: string): Promise<string> {
    // Asked on the cache's own client first, because its connection timeout is the short one; the answer pins the
    // table to the schema it is created in.
    const rows = (await sql.unsafe(`SELECT coalesce(current_schema(), 'public') AS schema`)) as { schema: string }[];
    // A no-op for the app's own `storage`, which `Mochi.serve()` migrated at boot; any other database gets the schema here.
    await ensureInternalMigrations({ type: 'postgres', url }, { timeoutMs: sqlCacheTuning.initTimeoutMs });
    return (rows[0]?.schema ?? 'public').replaceAll('"', '""');
  }

  private async openPostgres(options: PostgresConnectionOptions, host: string): Promise<Connection> {
    const poolSize = filtered(
      'cache:postgresPoolSize',
      applyFilter('cache:postgresPoolSize', sqlCacheTuning.poolMax, { host, database: options.database ?? '' }),
      (n) => Number.isInteger(n) && n >= 1,
      'a whole number of connections, 1 or more',
    );
    // Unnamed, autocommit single statements: the cache's own traffic depends on no session state, so it works behind a
    // transaction-mode pooler once the schema exists.
    const sql = new SQL({
      adapter: 'postgres',
      ...options,
      max: poolSize,
      idleTimeout: sqlCacheTuning.idleTimeoutSeconds,
      connectionTimeout: sqlCacheTuning.connectionTimeoutSeconds,
      prepare: false,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new SqlCacheTimeoutError(`${this.label}: opening the database exceeded ${sqlCacheTuning.initTimeoutMs}ms`)), sqlCacheTuning.initTimeoutMs);
      });
      const prepared = this.preparePostgres(sql, options.url);
      // The loser of the race still settles, once the client below is closed under it.
      prepared.catch(() => {});
      const schema = await Promise.race([prepared, timeout]);
      return { sql, table: `"${schema}".${QUOTED_CACHE_TABLE}` };
    } catch (err) {
      void sql.close({ timeout: 0 }).catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

// Pinned so duplicate bundled copies of the framework (the server runtime and each SSR chunk) share one client per database.
const backends = pinGlobal('__mochi_cache_sql_backends__', () => new Map<string, SqlBackend>());

export type SqlBackendHandle = Pick<SqlBackend, 'run' | 'release'>;

export function acquireSqlBackend(target: SqlTarget): SqlBackendHandle {
  let backend = backends.get(target.key);
  if (!backend) {
    backend = new SqlBackend(target);
    backends.set(target.key, backend);
  }
  backend.retain();
  return backend;
}

/** Open backends and the references held on them, for tests. */
export function sqlBackendStats(): { backends: number; references: number } {
  let references = 0;
  for (const backend of backends.values()) {
    references += backend.references;
  }
  return { backends: backends.size, references };
}
