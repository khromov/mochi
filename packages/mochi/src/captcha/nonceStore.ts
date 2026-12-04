import { SQL } from 'bun';
import { resolve } from 'node:path';
import { CAPTCHA_NONCES_TABLE } from '../migrations/internal';
import { ensureInternalMigrations } from '../migrations/startup';
import { isValidStorage, type MochiStorage } from '../migrations/storage';
import { parsePostgresUrl } from '../utils/postgresUrl';
import type { NonceStore } from './types';

export class MemoryNonceStore implements NonceStore {
  private seen = new Map<string, number>();

  consume(nonce: string, expiresAt: number): boolean {
    const now = Date.now();
    // Prune inline instead of on a timer — tokens expire in minutes and this
    // map only grows one entry per successful send, so the scan stays tiny.
    for (const [key, exp] of this.seen) {
      if (exp < now) {
        this.seen.delete(key);
      }
    }
    if (this.seen.has(nonce)) {
      return false;
    }
    this.seen.set(nonce, expiresAt);
    return true;
  }
}

const TABLE = `"${CAPTCHA_NONCES_TABLE}"`;

/** Limits of the SQL nonce store. Not public API: exported so tests can shrink them. */
export const nonceStoreTuning = {
  connectionTimeoutSeconds: 5,
  /** Client-side limit on one Postgres statement. */
  statementTimeoutMs: 5_000,
  /** Limit on applying the schema to a database that is not the app's. */
  initTimeoutMs: 10_000,
  /** How long a SQLite statement keeps retrying while another connection holds the write lock. */
  sqliteBusyDeadlineMs: 2_000,
};

const SQLITE_BUSY = /^SQLITE_(BUSY|LOCKED)/;

interface Query<T> extends PromiseLike<T> {
  cancel?(): unknown;
}

class NonceStoreTimeoutError extends Error {
  override name = 'NonceStoreTimeoutError';
}

/**
 * Spent nonces in a SQLite or Postgres database, so replay protection survives a restart and, on a shared database,
 * holds across instances. The table comes from the framework's internal migrations. Every failure rejects the consume,
 * so a database that is down or slow refuses captchas instead of letting a replay through.
 */
export class SqlNonceStore implements NonceStore {
  private client?: Promise<SQL>;

  constructor(private readonly storage: MochiStorage) {
    if (!isValidStorage(storage)) {
      throw new Error(`SqlNonceStore: expected { type: 'sqlite', path: 'path/to.db' } or { type: 'postgres', url }.`);
    }
  }

  async consume(nonce: string, expiresAt: number): Promise<boolean> {
    // A token that never expires still has to fit the column.
    const expires = Number.isFinite(expiresAt) ? Math.ceil(expiresAt) : Number.MAX_SAFE_INTEGER;
    // Pruning rides on consume rather than a background sweeper: a row is only ever added by a consume, so the table
    // can't grow while nothing is calling this.
    await this.statement(`DELETE FROM ${TABLE} WHERE expires_at < $1`, [Date.now()]);
    const inserted = await this.statement(`INSERT INTO ${TABLE} (nonce, expires_at) VALUES ($1, $2) ON CONFLICT (nonce) DO NOTHING RETURNING nonce`, [nonce, expires]);
    return inserted.length === 1;
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    const sql = await client?.catch(() => undefined);
    await sql?.close();
  }

  private async statement(text: string, params: (string | number)[]): Promise<unknown[]> {
    const opening = this.open();
    const sql = await opening;
    return this.storage.type === 'postgres' ? this.onPostgres(sql, opening, text, params) : this.onSqlite(sql, text, params);
  }

  private onPostgres(sql: SQL, opening: Promise<SQL>, text: string, params: (string | number)[]): Promise<unknown[]> {
    const query = sql.unsafe(text, params) as Query<unknown[]>;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new NonceStoreTimeoutError(`SqlNonceStore: statement exceeded ${nonceStoreTuning.statementTimeoutMs}ms`));
        try {
          query.cancel?.();
        } catch {
          /* the query had already settled */
        }
        // Cancelling cannot free a connection whose peer went silent, so the next consume opens a new client.
        if (this.client === opening) {
          this.client = undefined;
          void sql.close({ timeout: 5 }).catch(() => {});
        }
      }, nonceStoreTuning.statementTimeoutMs);
      query.then(
        (rows) => {
          clearTimeout(timer);
          resolve(rows);
        },
        (err: unknown) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }

  // SQLite waits for a lock by sleeping the only thread, which a lock holder in this same process can never outlast:
  // its transaction needs the thread to finish. So the statement fails at once and is retried after an async pause.
  private async onSqlite(sql: SQL, text: string, params: (string | number)[]): Promise<unknown[]> {
    const deadline = Date.now() + nonceStoreTuning.sqliteBusyDeadlineMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return (await sql.unsafe(text, params)) as unknown[];
      } catch (err) {
        if (!SQLITE_BUSY.test(String((err as { code?: unknown } | null)?.code ?? '')) || Date.now() >= deadline) {
          throw err;
        }
        await Bun.sleep(Math.min(50, 5 * 2 ** attempt));
      }
    }
  }

  private open(): Promise<SQL> {
    if (!this.client) {
      const opening = this.connect();
      this.client = opening;
      // A failed open is tried again by the next consume rather than remembered.
      opening.catch(() => {
        if (this.client === opening) {
          this.client = undefined;
        }
      });
    }
    return this.client;
  }

  private async connect(): Promise<SQL> {
    // A no-op for the app's own `storage`, which `Mochi.serve()` migrated at boot; any other database gets the schema
    // here, inside a request, hence the limits.
    await ensureInternalMigrations(this.storage, { timeoutMs: nonceStoreTuning.initTimeoutMs, sqliteBusyTimeoutMs: nonceStoreTuning.sqliteBusyDeadlineMs });
    if (this.storage.type === 'postgres') {
      return new SQL({
        adapter: 'postgres',
        ...parsePostgresUrl(this.storage.url).options,
        max: 2,
        idleTimeout: 30,
        connectionTimeout: nonceStoreTuning.connectionTimeoutSeconds,
        prepare: false,
      });
    }
    const sql = new SQL({ adapter: 'sqlite', filename: resolve(this.storage.path.trim()) });
    await sql.unsafe('PRAGMA busy_timeout = 0');
    return sql;
  }
}
