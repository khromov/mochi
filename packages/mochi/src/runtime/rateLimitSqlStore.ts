import { RATE_LIMIT_BANS_TABLE, RATE_LIMIT_HITS_TABLE, RATE_LIMIT_VIOLATIONS_TABLE } from '../migrations/internal';
import type { MochiStorage } from '../migrations/storage';
import { acquireSqlClient, isSqliteBusy, sqlTargetFor, type SqlClientHandle, type SqlConnection } from '../utils/sqlClient';
import type { MochiRateLimitStore } from './rateLimit';

/** Limits of the rate-limit store on a database. Not public API: exported so tests can shrink them. */
export const rateLimitSqlStoreTuning = {
  /** Client-side limit on one Postgres statement: a limit check sits in front of every limited request. */
  statementTimeoutMs: 2_000,
  /** How long a SQLite statement keeps retrying while another connection holds the write lock. */
  sqliteBusyWaitMs: 250,
  /** How long checks fail at once after the database was unreachable or too slow, instead of each one waiting for it. */
  unavailableCooldownMs: 5_000,
  /** The same after SQLite reported the write lock busy. */
  busyCooldownMs: 1_000,
  cleanupIntervalMs: 60_000,
};

class RateLimitStoreError extends Error {
  override name = 'RateLimitStoreError';
}

type Row = Record<string, unknown>;

// A key is whatever a `key` callback returns, often taken from the request, so its digest is what the database gets:
// Postgres rejects a NUL byte and an index entry above 2.7 KB, and either would read as the database being down.
function hashKey(key: string): string {
  return new Bun.CryptoHasher('sha256').update(JSON.stringify(key)).digest('hex');
}

// The current window's count goes up, or a window that has ended starts over at 1; `$3` and `$4` are both "now".
function countSql(table: string): string {
  return (
    `INSERT INTO ${table} AS r (key, count, reset_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET ` +
    `count = CASE WHEN r.reset_at <= $3 THEN 1 ELSE r.count + 1 END, ` +
    `reset_at = CASE WHEN r.reset_at <= $4 THEN excluded.reset_at ELSE r.reset_at END ` +
    `RETURNING count, reset_at`
  );
}

/**
 * Rate-limit counters in a SQLite or Postgres database, on the connection the framework's other features on that
 * database use. A restart does not reset them and, on a shared database, every instance counts together. The tables
 * come from the framework's internal migrations. A database that is down, slow or locked makes a check fail quickly
 * rather than hold the request, and what a failed check does to the request is the limiter's `onStoreError`.
 */
export class SqlRateLimitStore implements MochiRateLimitStore {
  private client?: SqlClientHandle;
  private walFor?: Promise<SqlConnection>;
  private cleanupTimer?: ReturnType<typeof setInterval>;
  private failedUntil = 0;
  private lastError: unknown;

  constructor(private readonly storage: MochiStorage) {}

  async hit(key: string, windowMs: number): Promise<{ count: number; resetAt: number }> {
    const now = Date.now();
    const [row] = await this.statement((table) => countSql(table(RATE_LIMIT_HITS_TABLE)), [hashKey(key), now + windowMs, now, now]);
    return { count: Number(row?.count), resetAt: Number(row?.reset_at) };
  }

  async isBanned(key: string): Promise<boolean> {
    const rows = await this.statement((table) => `SELECT 1 AS banned FROM ${table(RATE_LIMIT_BANS_TABLE)} WHERE key = $1 AND expires_at > $2`, [hashKey(key), Date.now()]);
    return rows.length > 0;
  }

  async ban(key: string, durationMs: number): Promise<void> {
    await this.statement(
      (table) => `INSERT INTO ${table(RATE_LIMIT_BANS_TABLE)} (key, expires_at) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET expires_at = excluded.expires_at`,
      [hashKey(key), Date.now() + durationMs],
    );
  }

  async recordViolation(key: string, windowMs: number): Promise<number> {
    const now = Date.now();
    const [row] = await this.statement((table) => countSql(table(RATE_LIMIT_VIOLATIONS_TABLE)), [hashKey(key), now + windowMs, now, now]);
    return Number(row?.count);
  }

  async reset(key: string): Promise<void> {
    for (const name of [RATE_LIMIT_HITS_TABLE, RATE_LIMIT_BANS_TABLE, RATE_LIMIT_VIOLATIONS_TABLE]) {
      await this.statement((table) => `DELETE FROM ${table(name)} WHERE key = $1`, [hashKey(key)]);
    }
  }

  /** Stop the cleanup and give the shared database client up, which closes once its last user has. A later check takes it again. */
  async shutdown(): Promise<void> {
    clearInterval(this.cleanupTimer);
    this.cleanupTimer = undefined;
    const client = this.client;
    this.client = undefined;
    this.walFor = undefined;
    await client?.release();
  }

  private open(): SqlClientHandle {
    // Rows of ended windows are dead weight only, so this never keeps the process alive and its failures are dropped.
    this.cleanupTimer = setInterval(() => void this.cleanup(), rateLimitSqlStoreTuning.cleanupIntervalMs);
    this.cleanupTimer.unref?.();
    return acquireSqlClient(sqlTargetFor(this.storage));
  }

  private async cleanup(): Promise<void> {
    const now = Date.now();
    try {
      await this.statement((table) => `DELETE FROM ${table(RATE_LIMIT_HITS_TABLE)} WHERE reset_at <= $1`, [now], false);
      await this.statement((table) => `DELETE FROM ${table(RATE_LIMIT_BANS_TABLE)} WHERE expires_at <= $1`, [now], false);
      await this.statement((table) => `DELETE FROM ${table(RATE_LIMIT_VIOLATIONS_TABLE)} WHERE reset_at <= $1`, [now], false);
    } catch {
      /* the next tick tries again */
    }
  }

  // `foreground` is false for the cleanup, whose own failure must not make the checks of real requests fail fast.
  private async statement(text: (table: (name: string) => string) => string, params: (string | number)[], foreground = true): Promise<Row[]> {
    if (Date.now() < this.failedUntil) {
      const reason = this.lastError instanceof Error ? this.lastError.message : String(this.lastError);
      throw new RateLimitStoreError(`Rate limit store unavailable, failing fast (${reason})`, { cause: this.lastError });
    }
    // A cleanup that outlives shutdown() must not take the database again, with a timer nobody would stop.
    const client = foreground ? (this.client ??= this.open()) : this.client;
    if (!client) {
      return [];
    }
    const waitMs = this.storage.type === 'postgres' ? rateLimitSqlStoreTuning.statementTimeoutMs : rateLimitSqlStoreTuning.sqliteBusyWaitMs;
    try {
      const connecting = client.connect();
      if (this.walFor !== connecting) {
        // A write per limited request is what WAL is for: readers on the same file are no longer blocked by it.
        await client.sqliteWal(connecting);
        this.walFor = connecting;
      }
      return await client.statement<Row[]>(connecting, ({ sql, qualify }) => sql.unsafe(text(qualify), params), {
        waitMs,
        timeoutError: () => new RateLimitStoreError(`Rate limit store: statement exceeded ${waitMs}ms`),
      });
    } catch (err) {
      if (foreground) {
        this.lastError = err;
        this.failedUntil = Date.now() + (isSqliteBusy(err) ? rateLimitSqlStoreTuning.busyCooldownMs : rateLimitSqlStoreTuning.unavailableCooldownMs);
      }
      throw err;
    }
  }
}
