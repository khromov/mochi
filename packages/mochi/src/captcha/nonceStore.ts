import { CAPTCHA_NONCES_TABLE } from '../migrations/internal';
import { isValidStorage, type MochiStorage } from '../migrations/storage';
import { acquireSqlClient, sqlTargetFor, type SqlClientHandle } from '../utils/sqlClient';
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

/** Limits of the SQL nonce store. Not public API: exported so tests can shrink them. */
export const nonceStoreTuning = {
  /** Client-side limit on one Postgres statement. */
  statementTimeoutMs: 5_000,
  /** How long a SQLite statement keeps retrying while another connection holds the write lock. */
  sqliteBusyDeadlineMs: 2_000,
};

class NonceStoreTimeoutError extends Error {
  override name = 'NonceStoreTimeoutError';
}

/**
 * Spent nonces in a SQLite or Postgres database, so replay protection survives a restart and, on a shared database,
 * holds across instances. The table comes from the framework's internal migrations, and the connection is the one the
 * framework's other features on that database use. Every failure rejects the consume, so a database that is down or
 * slow refuses captchas instead of letting a replay through.
 */
export class SqlNonceStore implements NonceStore {
  private client?: SqlClientHandle;
  private readonly consuming = new Set<Promise<boolean>>();

  constructor(private readonly storage: MochiStorage) {
    if (!isValidStorage(storage)) {
      throw new Error(`SqlNonceStore: expected { type: 'sqlite', path: 'path/to.db' } or { type: 'postgres', url }.`);
    }
  }

  async consume(nonce: string, expiresAt: number): Promise<boolean> {
    const client = (this.client ??= acquireSqlClient(sqlTargetFor(this.storage)));
    const consumed = this.spend(client, nonce, expiresAt);
    this.consuming.add(consumed);
    try {
      return await consumed;
    } finally {
      this.consuming.delete(consumed);
    }
  }

  /** Give the shared database client up, which closes once its last user has. A later consume takes it again. */
  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    // A consume is two statements; releasing the client between them would refuse a token that was being accepted.
    await Promise.allSettled(this.consuming);
    await client?.release();
  }

  private async spend(client: SqlClientHandle, nonce: string, expiresAt: number): Promise<boolean> {
    // A token that never expires still has to fit the column.
    const expires = Number.isFinite(expiresAt) ? Math.ceil(expiresAt) : Number.MAX_SAFE_INTEGER;
    // Pruning rides on consume rather than a background sweeper: a row is only ever added by a consume, so the table
    // can't grow while nothing is calling this.
    await this.statement(client, (table) => `DELETE FROM ${table} WHERE expires_at < $1`, [Date.now()]);
    const inserted = await this.statement(client, (table) => `INSERT INTO ${table} (nonce, expires_at) VALUES ($1, $2) ON CONFLICT (nonce) DO NOTHING RETURNING nonce`, [
      nonce,
      expires,
    ]);
    return inserted.length === 1;
  }

  private statement(client: SqlClientHandle, text: (table: string) => string, params: (string | number)[]): Promise<unknown[]> {
    const waitMs = this.storage.type === 'postgres' ? nonceStoreTuning.statementTimeoutMs : nonceStoreTuning.sqliteBusyDeadlineMs;
    // Asked for per statement, so one issued after a timeout replaced the connection runs on the new one.
    return client.statement<unknown[]>(client.connect(), ({ sql, qualify }) => sql.unsafe(text(qualify(CAPTCHA_NONCES_TABLE)), params), {
      waitMs,
      timeoutError: () => new NonceStoreTimeoutError(`SqlNonceStore: statement exceeded ${waitMs}ms`),
    });
  }
}
