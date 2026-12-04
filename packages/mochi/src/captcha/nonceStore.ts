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

/**
 * Spent nonces in a SQLite or Postgres database, so replay protection survives a restart and, on a shared database,
 * holds across instances. The table comes from the framework's internal migrations.
 */
export class SqlNonceStore implements NonceStore {
  private client?: Promise<SQL>;

  constructor(private readonly storage: MochiStorage) {
    if (!isValidStorage(storage)) {
      throw new Error(`SqlNonceStore: expected { type: 'sqlite', path: 'path/to.db' } or { type: 'postgres', url }.`);
    }
  }

  async consume(nonce: string, expiresAt: number): Promise<boolean> {
    const sql = await this.open();
    // Pruning rides on consume rather than a background sweeper: a row is only ever added by a consume, so the table
    // can't grow while nothing is calling this.
    await sql.unsafe(`DELETE FROM ${TABLE} WHERE expires_at < $1`, [Date.now()]);
    const inserted = (await sql.unsafe(`INSERT INTO ${TABLE} (nonce, expires_at) VALUES ($1, $2) ON CONFLICT (nonce) DO NOTHING RETURNING nonce`, [nonce, expiresAt])) as unknown[];
    return inserted.length === 1;
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    const sql = await client?.catch(() => undefined);
    await sql?.close();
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
    // A no-op for the app's own `storage`, which `Mochi.serve()` migrated at boot; any other database gets the schema here.
    await ensureInternalMigrations(this.storage);
    if (this.storage.type === 'postgres') {
      return new SQL({ adapter: 'postgres', ...parsePostgresUrl(this.storage.url).options, max: 2, idleTimeout: 30, prepare: false });
    }
    const sql = new SQL({ adapter: 'sqlite', filename: resolve(this.storage.path.trim()) });
    // Another process writing to a shared file holds the lock only briefly, and without a wait a consume landing in that moment would fail.
    await sql.unsafe('PRAGMA busy_timeout = 250');
    return sql;
  }
}
