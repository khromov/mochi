import type { SQL } from 'bun';
import { toPosixPath } from '../utils';
import { logger } from '../utils/log';
import { dialectFor } from './dialects';
import { describeMismatch, historyMismatch, type AppliedHistoryRow } from './historyMismatch';
import { loadMigrationFiles, parseMigrationSources } from './loadMigrationFiles';
import type { MochiMigrationSource } from './loadMigrationFiles';
import { isValidStorage } from './storage';
import type { MochiStorage } from './storage';

const TABLE_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface RunMigrationsOptions {
  storage: MochiStorage;
  /** Directory of `.sql` files for the storage's database type. With `sources` it only names the set in messages. */
  dir: string;
  /** Migrations already in memory, used in place of the files in `dir`. */
  sources?: MochiMigrationSource[];
  /** Closes the run's connection when aborted, which rejects the run, rolls back an open migration and frees the lock. */
  signal?: AbortSignal;
  /** SQLite only: how long a statement may wait for another process's write lock. Default 30s, which suits a boot but not a request. */
  sqliteBusyTimeoutMs?: number;
  /** Tracking table name (default `'mochi_migrations'`). */
  table?: string;
  /** Log prefix distinguishing runs, e.g. `'app'` or `'mochi'`. */
  label?: string;
  /**
   * For framework-owned migrations: when the database's history does not match `dir` (usually because a newer
   * mochi-framework release migrated it), warn and apply nothing instead of throwing, so an older release still boots.
   */
  tolerateHistoryMismatch?: boolean;
}

export interface AppliedMigration {
  id: number;
  filename: string;
  label?: string;
}

async function warnSkipped(mismatch: NonNullable<ReturnType<typeof historyMismatch>>, label: string): Promise<void> {
  logger.warn(`${await describeMismatch(mismatch, label)} Some features might not work correctly. Skipping ${label}migrations for this database.`);
}

/**
 * Apply any pending migrations from `opts.dir` to the database behind `opts.storage`. Forward-only: applied
 * migrations must remain an unchanged prefix of the files on disk (verified by hash). Returns the migrations
 * applied during this run; an empty or missing directory returns `[]` without touching the database.
 */
export async function runMigrations(opts: RunMigrationsOptions): Promise<AppliedMigration[]> {
  if (!isValidStorage(opts.storage)) {
    throw new Error(`runMigrations({ storage }): expected { type: 'sqlite', path: 'path/to.db' } or { type: 'postgres', url }.`);
  }
  const table = opts.table ?? 'mochi_migrations';
  if (!TABLE_NAME_PATTERN.test(table)) {
    throw new Error(`runMigrations({ table }): "${table}" is not a valid table name.`);
  }
  const files = opts.sources ? parseMigrationSources(opts.dir, opts.sources) : await loadMigrationFiles(opts.dir);
  if (files.length === 0) {
    return [];
  }

  const label = opts.label ? `${opts.label} ` : '';
  const dialect = dialectFor(opts.storage);
  const sql = await dialect.open(opts.storage, { sqliteBusyTimeoutMs: opts.sqliteBusyTimeoutMs });
  const abort = (): void => void sql.close({ timeout: 0 }).catch(() => {});
  opts.signal?.addEventListener('abort', abort, { once: true });
  try {
    if (opts.signal?.aborted) {
      throw new Error(`${label}migrations were aborted before they started.`);
    }
    // A database that is already up to date is only read: no lock and no DDL, so a warm boot needs no CREATE privilege
    // and works through a transaction-mode pooler, where the session lock below cannot be relied on.
    const existing = await dialect.existingTable(sql, table);
    if (existing) {
      const recorded = (await sql.unsafe(`SELECT id, name, hash FROM ${existing} ORDER BY id`)) as AppliedHistoryRow[];
      const mismatch = historyMismatch(recorded, files);
      if (!mismatch && recorded.length === files.length) {
        logger.debug(`${label}migrations up to date (${files.length} applied)`);
        return [];
      }
      if (mismatch && opts.tolerateHistoryMismatch) {
        await warnSkipped(mismatch, label);
        return [];
      }
    }
    const unlock = await dialect.lock?.(sql);
    try {
      const qualifiedTable = await dialect.ensureTable(sql, table);
      const applied = (await sql.unsafe(`SELECT id, name, hash FROM ${qualifiedTable} ORDER BY id`)) as AppliedHistoryRow[];

      if (opts.tolerateHistoryMismatch) {
        const mismatch = historyMismatch(applied, files);
        if (mismatch) {
          await warnSkipped(mismatch, label);
          return [];
        }
      }

      if (applied.length > files.length) {
        throw new Error(
          `The database has ${applied.length} applied ${label}migration(s) but only ${files.length} file(s) exist in ${toPosixPath(opts.dir)} — applied migrations are immutable; restore the missing files.`,
        );
      }
      for (let i = 0; i < applied.length; i++) {
        const row = applied[i]!;
        const file = files[i]!;
        if (file.id !== row.id) {
          throw new Error(
            `Migration mismatch at position ${i + 1} in ${toPosixPath(opts.dir)}: the database has id ${row.id} but the file has id ${file.id} ("${file.filename}") — applied migrations are immutable; don't renumber them.`,
          );
        }
        if (file.hash !== row.hash) {
          throw new Error(`Migration ${file.id} ("${toPosixPath(file.path)}") changed since it was applied — applied migrations are immutable; add a new migration instead.`);
        }
      }

      const pending = files.slice(applied.length);
      if (pending.length === 0) {
        logger.debug(`${label}migrations up to date (${files.length} applied)`);
        return [];
      }

      // The applied-list above is read before any lock on SQLite, so a racer that just lost the write lock
      // re-checks its migration inside the transaction and skips instead of re-running the SQL.
      const alreadyApplied = async (conn: SQL, id: number) => ((await conn.unsafe(`SELECT id FROM ${qualifiedTable} WHERE id = $1`, [id])) as AppliedHistoryRow[]).length > 0;

      const result: AppliedMigration[] = [];
      for (const m of pending) {
        const executable = m.statements.length > 0;
        let appliedNow = true;
        try {
          if (m.noTransaction) {
            if (await alreadyApplied(sql, m.id)) {
              appliedNow = false;
            } else {
              // Not atomic with the record INSERT: the file must be idempotent so a re-run after a crash — or a
              // racing second SQLite process — succeeds; ON CONFLICT avoids a unique-key crash on the losing racer.
              if (executable) {
                await sql.unsafe(m.contents);
              }
              const inserted = (await sql.unsafe(`INSERT INTO ${qualifiedTable} (id, name, hash) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING RETURNING id`, [
                m.id,
                m.name,
                m.hash,
              ])) as { id: number }[];
              appliedNow = inserted.length > 0;
            }
          } else {
            appliedNow = await dialect.begin(sql, async (tx) => {
              if (await alreadyApplied(tx, m.id)) {
                return false;
              }
              if (executable) {
                await tx.unsafe(m.contents);
              }
              await dialect.verifyTransaction?.(tx);
              await tx.unsafe(`INSERT INTO ${qualifiedTable} (id, name, hash) VALUES ($1, $2, $3)`, [m.id, m.name, m.hash]);
              return true;
            });
          }
        } catch (err) {
          logger.error(`${label}migration failed: ${m.filename}`);
          throw err;
        }
        if (!appliedNow) {
          logger.debug(`${label}migration already applied by a concurrent runner: ${m.filename}`);
          continue;
        }
        await dialect.afterFile?.(sql);
        logger.info(`applied ${label}migration: ${m.filename}`);
        result.push({ id: m.id, filename: m.filename, ...(opts.label ? { label: opts.label } : {}) });
      }
      return result;
    } finally {
      // Cleanup must never mask the migration error that is already propagating.
      await unlock?.().catch((err) => logger.debug(`${label}migration unlock failed:`, err));
    }
  } finally {
    opts.signal?.removeEventListener('abort', abort);
    await sql.close().catch((err) => logger.debug(`${label}migration connection close failed:`, err));
  }
}
