import type { SQL } from 'bun';
import { applyFilter } from '../extensions';
import { CACHE_TABLE } from '../migrations/internal';
import { pinGlobal } from '../utils/globalState';
import { acquireSqlClient, type SqlClientHandle, type SqlConnection, type SqlQuery, type SqlTarget } from '../utils/sqlClient';

/** Internal limits of the SQL cache backends. Not public API: exported so tests can shrink them. */
export const sqlCacheTuning = {
  /** Client-side limit on one Postgres cache statement. */
  queryTimeoutMs: 5_000,
  /** How long calls fail fast after the database was unreachable or too slow. */
  unavailableCooldownMs: 5_000,
  /** How long writes fail fast after SQLite reported the write lock busy. */
  busyCooldownMs: 1_000,
  /** How long a SQLite cache statement keeps trying while another connection holds the lock: short, because a late answer is worth less than a miss. */
  sqliteBusyTimeoutMs: 250,
  sweepBatchSize: 1_000,
};

/** A `sweep` is a write whose own failure does not count against the backend: slow maintenance must not switch foreground caching off. */
export type OpKind = 'read' | 'write' | 'sweep';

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

// Resolved when a connection is first used rather than when a storage is constructed, which usually happens at module
// scope before `Mochi.serve()` has registered any filter.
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
      // No cool-off means no gate at all: even a single probe would refuse the calls made while it runs.
      this.until[outcome.scope] = outcome.cooldownMs > 0 ? Date.now() + outcome.cooldownMs : 0;
      this.lastError = error;
    } else if (probe && outcome === 'ok') {
      this.until.all = 0;
      if (kind !== 'read') {
        this.until.write = 0;
      }
    }
  }
}

/**
 * The cache's policy on one database, shared by every `SqliteStorage` / `PostgresStorage` instance and namespace on it:
 * statement limits and the circuit breaker, on top of the client the framework's features share.
 */
class SqlBackend {
  private refs = 0;
  private limits: Limits;
  private limitsFor?: Promise<SqlConnection>;
  private readyFor?: Promise<SqlConnection>;
  private readonly client: SqlClientHandle;
  private readonly gate: FailureGate;
  private readonly label: string;

  constructor(private readonly target: SqlTarget) {
    this.label = target.type === 'sqlite' ? 'SqliteStorage' : 'PostgresStorage';
    this.gate = new FailureGate(this.label);
    this.limits = defaultLimits(target.type);
    this.client = acquireSqlClient(target);
  }

  get references(): number {
    return this.refs;
  }

  retain(): void {
    this.refs++;
  }

  /** Drop one reference; the last one gives the client up. Resolves once this backend holds nothing open on its behalf. */
  async release(): Promise<void> {
    if (--this.refs > 0) {
      return;
    }
    if (backends.get(this.target.key) === this) {
      backends.delete(this.target.key);
    }
    await this.client.release();
  }

  /** `afterOpening` runs only for a call that had to wait for the database to open, and may throw to abandon it. */
  async run<T>(kind: OpKind, op: SqlOp<T>, afterOpening?: () => void): Promise<T> {
    if (this.refs <= 0) {
      throw new Error(`${this.label}: the database client was released.`);
    }
    const probe = this.gate.admit(kind);
    let connected = false;
    try {
      const connecting = this.client.connect();
      const waited = this.readyFor !== connecting;
      if (this.limitsFor !== connecting) {
        this.limits = resolveLimits(this.target.type);
        this.limitsFor = connecting;
      }
      if (waited) {
        await connecting;
        // The cache's writes are frequent and small, which is what WAL is for; another feature on this connection alone would not switch it.
        await this.client.sqliteWal(connecting);
        this.readyFor = connecting;
      }
      connected = true;
      if (waited) {
        afterOpening?.();
      }
      const { statementTimeoutMs } = this.limits;
      const result = await this.client.statement(connecting, (connection) => op(connection.sql, connection.qualify(CACHE_TABLE), connection.type), {
        waitMs: statementTimeoutMs,
        timeoutError: () => new SqlCacheTimeoutError(`${this.label}: statement exceeded ${statementTimeoutMs}ms`),
      });
      this.gate.settle(kind, probe, 'ok');
      return result;
    } catch (err) {
      if (!connected) {
        // A failed open is not retried, and the schema not re-applied, until the cool-off ends.
        this.gate.settle(kind, probe, { scope: 'all', cooldownMs: this.limits.unavailableCooldownMs }, err);
      } else {
        // An error about one statement's data means the backend answered, which is all a probe needs to know. A failed
        // sweep leaves an open gate alone, but as the probe of a closed one it has to keep it closed.
        this.gate.settle(kind, probe, kind === 'sweep' && !probe ? 'neutral' : (failureOf(err, kind, this.limits) ?? 'ok'), err);
      }
      throw err;
    }
  }
}

// Pinned so duplicate bundled copies of the framework (the server runtime and each SSR chunk) share one gate per database.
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
