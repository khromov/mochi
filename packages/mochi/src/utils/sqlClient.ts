import { SQL } from 'bun';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { applyFilter } from '../extensions';
import { ensureInternalMigrations } from '../migrations/startup';
import type { MochiStorage } from '../migrations/storage';
import { pinGlobal } from './globalState';
import { toPosixPath } from './index';
import { parsePostgresUrl, type PostgresConnectionOptions } from './postgresUrl';

/** Limits of the SQL client the framework's own features share. Not public API: exported so tests can shrink them. */
export const sqlClientTuning = {
  /** Postgres connections per database, shared by every feature and namespace on it. */
  poolMax: 4,
  idleTimeoutSeconds: 30,
  connectionTimeoutSeconds: 5,
  /** Limit on opening the database and applying the framework's schema. */
  initTimeoutMs: 10_000,
  /** Opening and migrating happens once per process, where waiting out a peer's cold boot beats failing. */
  sqliteInitBusyTimeoutMs: 5_000,
  /** How long a client being closed may wait for its running statements, so one stuck on the server cannot hold it open. */
  closeTimeoutSeconds: 5,
};

export type SqlTarget = { type: 'sqlite'; key: string; file: string } | { type: 'postgres'; key: string; options: PostgresConnectionOptions; host: string };

export function sqlTargetFor(storage: MochiStorage): SqlTarget {
  if (storage.type === 'sqlite') {
    const file = resolve(storage.path.trim());
    return { type: 'sqlite', key: `sqlite:${file}`, file };
  }
  const { options, key, host } = parsePostgresUrl(storage.url);
  return { type: 'postgres', key, options, host };
}

/** A lazy Bun.SQL query: it starts when awaited, and `cancel()` asks Postgres to stop it. */
export interface SqlQuery<T> extends PromiseLike<T> {
  cancel?(): unknown;
}

export interface SqlConnection {
  sql: SQL;
  type: SqlTarget['type'];
  /** Quote a table the internal migrations created, qualified on Postgres with the schema it was created in. */
  qualify(table: string): string;
}

export interface StatementLimit {
  /** Postgres: how long the statement may run. SQLite: how long it may wait for another connection's write lock. */
  waitMs: number;
  /** What a Postgres statement that ran over is rejected with. */
  timeoutError(): Error;
}

class SqlClientTimeoutError extends Error {
  override name = 'SqlClientTimeoutError';
}

const SQLITE_CONTENDED = /^SQLITE_(BUSY|LOCKED)/;

export function isSqliteBusy(err: unknown): boolean {
  return SQLITE_CONTENDED.test(String((err as { code?: unknown } | null)?.code ?? ''));
}

function journalMode(rows: unknown): string {
  return String((rows as { journal_mode?: unknown }[])[0]?.journal_mode ?? '').toLowerCase();
}

// The switch to WAL takes its lock on a path SQLite's busy handler does not cover, so a peer's write or its own switch
// fails this one at once whatever busy_timeout says; retry with jitter so cold-booting processes don't stay in step.
async function enableWal(sql: SQL, file: string): Promise<void> {
  const deadline = Date.now() + sqlClientTuning.sqliteInitBusyTimeoutMs;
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
      throw new Error(`Mochi SQL client: could not switch ${toPosixPath(file)} to WAL mode within ${sqlClientTuning.sqliteInitBusyTimeoutMs}ms (${problem}).`);
    }
    await Bun.sleep(Math.min(200, 5 * 2 ** attempt) * (0.5 + Math.random()));
  }
}

// SQLite's own wait for a lock sleeps the only thread, which a lock holder in this same process can never outlast, since
// its transaction needs the thread to finish. So a statement fails at once and is tried again after an async pause.
async function retryWhileBusy<T>(start: () => SqlQuery<T>, waitMs: number): Promise<T> {
  const deadline = Date.now() + waitMs;
  for (let attempt = 0; ; attempt++) {
    try {
      return await start();
    } catch (err) {
      if (!isSqliteBusy(err) || Date.now() >= deadline) {
        throw err;
      }
      await Bun.sleep(Math.min(50, 5 * 2 ** attempt, Math.max(1, deadline - Date.now())));
    }
  }
}

/**
 * One SQL client per database for the framework's own features (the cache storages, the captcha nonce store), closed
 * when the last of them releases it, so features, namespaces and dev reloads never multiply connections. It opens on
 * first use, after making sure the database has the framework's tables.
 */
class SqlClient {
  private refs = 0;
  private inFlight = 0;
  private idleWaiters: (() => void)[] = [];
  private connection?: Promise<SqlConnection>;
  private walSwitch?: { connecting: Promise<SqlConnection>; done: Promise<void> };
  private readonly closing = new Set<Promise<void>>();

  constructor(private readonly target: SqlTarget) {}

  get references(): number {
    return this.refs;
  }

  retain(): void {
    this.refs++;
  }

  /** Drop one reference; the last one closes the client. Resolves once nothing is held open on its behalf. */
  async release(): Promise<void> {
    if (--this.refs > 0) {
      return;
    }
    if (clients.get(this.target.key) === this) {
      clients.delete(this.target.key);
    }
    const connection = this.connection;
    this.connection = undefined;
    this.walSwitch = undefined;
    const opened = await connection?.catch(() => undefined);
    // Postgres lets running statements finish before it closes; SQLite closes at once, under a statement that is
    // between two tries for a busy lock.
    if (opened?.type === 'sqlite') {
      await this.drained();
    }
    await opened?.sql.close({ timeout: sqlClientTuning.closeTimeoutSeconds }).catch(() => {});
    await Promise.all(this.closing);
  }

  private drained(): Promise<void> {
    if (this.inFlight === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((done) => {
      const timer = setTimeout(done, sqlClientTuning.closeTimeoutSeconds * 1_000);
      this.idleWaiters.push(() => {
        clearTimeout(timer);
        done();
      });
    });
  }

  /** The open connection, opening it first if needed. A failed open is not remembered, so the next call tries again. */
  connect(): Promise<SqlConnection> {
    // A released client has left the registry, so a connection opened now would never be closed.
    if (this.refs <= 0) {
      return Promise.reject(new Error('Mochi SQL client: the database client was released.'));
    }
    if (!this.connection) {
      const attempt = this.target.type === 'sqlite' ? this.openSqlite(this.target.file) : this.openPostgres(this.target.options, this.target.host);
      this.connection = attempt;
      attempt.catch(() => {
        if (this.connection === attempt) {
          this.connection = undefined;
        }
      });
    }
    return this.connection;
  }

  /**
   * Put a SQLite database in WAL mode, which outlives the process, once per connection; a switch that failed is tried
   * again by the next call. A database nobody asks this for keeps its journal mode. Nothing to do on Postgres.
   */
  sqliteWal(connecting: Promise<SqlConnection>): Promise<void> {
    if (this.target.type !== 'sqlite') {
      return Promise.resolve();
    }
    if (this.walSwitch?.connecting !== connecting) {
      const file = this.target.file;
      const done = connecting.then(async ({ sql }) => {
        await enableWal(sql, file);
        // Without an fsync per write the lock is held a fraction as long; in WAL mode this risks only the newest writes on power loss, never the file.
        await sql.unsafe('PRAGMA synchronous = NORMAL');
      });
      const started = { connecting, done };
      this.walSwitch = started;
      done.catch(() => {
        if (this.walSwitch === started) {
          this.walSwitch = undefined;
        }
      });
    }
    return this.walSwitch.done;
  }

  /** Run one statement on the connection `connect()` returned, within `limit`. */
  async statement<T>(connecting: Promise<SqlConnection>, op: (connection: SqlConnection) => SqlQuery<T>, limit: StatementLimit): Promise<T> {
    this.inFlight++;
    try {
      return await this.run(connecting, op, limit);
    } finally {
      if (--this.inFlight === 0) {
        for (const wake of this.idleWaiters.splice(0)) {
          wake();
        }
      }
    }
  }

  private async run<T>(connecting: Promise<SqlConnection>, op: (connection: SqlConnection) => SqlQuery<T>, limit: StatementLimit): Promise<T> {
    const connection = await connecting;
    if (connection.type === 'sqlite') {
      return retryWhileBusy(() => op(connection), limit.waitMs);
    }
    const query = op(connection);
    return new Promise<T>((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        reject(limit.timeoutError());
        // Frees the pooled connection; the query's own late rejection is absorbed by the handlers below.
        try {
          query.cancel?.();
        } catch {
          /* the query had already settled */
        }
        this.abandon(connecting);
      }, limit.waitMs);
      query.then(
        (value) => {
          clearTimeout(timer);
          resolvePromise(value);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  // Cancelling cannot free a connection whose peer went silent, and a pool of those never recovers, so the client a
  // statement timed out on is replaced; the grace lets its other statements, and the cancellation, finish first.
  private abandon(connecting: Promise<SqlConnection>): void {
    if (this.connection !== connecting) {
      return;
    }
    this.connection = undefined;
    const closed = connecting.then(({ sql }) => sql.close({ timeout: sqlClientTuning.closeTimeoutSeconds })).catch(() => {});
    this.closing.add(closed);
    void closed.then(() => this.closing.delete(closed));
  }

  private async openSqlite(file: string): Promise<SqlConnection> {
    // A no-op for the app's own `storage`, which `Mochi.serve()` migrated at boot; any other file gets the schema here,
    // inside a request, so its wait for another process's lock is the short one.
    await ensureInternalMigrations({ type: 'sqlite', path: file }, { timeoutMs: sqlClientTuning.initTimeoutMs, sqliteBusyTimeoutMs: sqlClientTuning.sqliteInitBusyTimeoutMs });
    mkdirSync(dirname(file), { recursive: true });
    const sql = new SQL({ adapter: 'sqlite', filename: file });
    try {
      await sql.unsafe('PRAGMA busy_timeout = 0');
      return { sql, type: 'sqlite', qualify: (table) => `"${table}"` };
    } catch (err) {
      await sql.close().catch(() => {});
      throw err;
    }
  }

  /** Resolves to the schema the framework's tables live in, quoted for use inside an identifier. */
  private async preparePostgres(sql: SQL, url: string, deadline: number): Promise<string> {
    // Asked on this client first, because its connection timeout is the short one; the answer pins every table to the
    // schema it is created in.
    const rows = (await sql.unsafe(`SELECT coalesce(current_schema(), 'public') AS schema`)) as { schema: string }[];
    // A no-op for the app's own `storage`, which `Mochi.serve()` migrated at boot; any other database gets the schema
    // here, in what is left of the limit on opening, so the run ends and frees its connection when the open gives up.
    await ensureInternalMigrations({ type: 'postgres', url }, { timeoutMs: Math.max(1, deadline - Date.now()) });
    return (rows[0]?.schema ?? 'public').replaceAll('"', '""');
  }

  private async openPostgres(options: PostgresConnectionOptions, host: string): Promise<SqlConnection> {
    const poolSize: unknown = applyFilter('cache:postgresPoolSize', sqlClientTuning.poolMax, { host, database: options.database ?? '' });
    if (typeof poolSize !== 'number' || !Number.isInteger(poolSize) || poolSize < 1) {
      throw new Error(`The 'cache:postgresPoolSize' filter must return a whole number of connections, 1 or more, but returned ${String(poolSize)}.`);
    }
    // Unnamed, autocommit single statements: the framework's own traffic depends on no session state, so it works
    // behind a transaction-mode pooler once the schema exists.
    const sql = new SQL({
      adapter: 'postgres',
      ...options,
      max: poolSize,
      idleTimeout: sqlClientTuning.idleTimeoutSeconds,
      connectionTimeout: sqlClientTuning.connectionTimeoutSeconds,
      prepare: false,
    });
    const deadline = Date.now() + sqlClientTuning.initTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new SqlClientTimeoutError(`Mochi SQL client: opening the database exceeded ${sqlClientTuning.initTimeoutMs}ms`)),
          sqlClientTuning.initTimeoutMs,
        );
      });
      const prepared = this.preparePostgres(sql, options.url, deadline);
      // The loser of the race still settles, once the client below is closed under it.
      prepared.catch(() => {});
      const schema = await Promise.race([prepared, timeout]);
      return { sql, type: 'postgres', qualify: (table) => `"${schema}"."${table}"` };
    } catch (err) {
      void sql.close({ timeout: 0 }).catch(() => {});
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

// Pinned so duplicate bundled copies of the framework (the server runtime and each SSR chunk) share one client per database.
const clients = pinGlobal('__mochi_sql_clients__', () => new Map<string, SqlClient>());

export type SqlClientHandle = Pick<SqlClient, 'connect' | 'sqliteWal' | 'statement' | 'release'>;

export function acquireSqlClient(target: SqlTarget): SqlClientHandle {
  let client = clients.get(target.key);
  if (!client) {
    client = new SqlClient(target);
    clients.set(target.key, client);
  }
  client.retain();
  return client;
}

/** Open clients and the references held on them, for tests. */
export function sqlClientStats(): { clients: number; references: number } {
  let references = 0;
  for (const client of clients.values()) {
    references += client.references;
  }
  return { clients: clients.size, references };
}
