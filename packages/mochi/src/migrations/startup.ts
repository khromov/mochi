import path from 'node:path';
import { pinGlobal } from '../utils/globalState';
import { logger } from '../utils/log';
import { INTERNAL_MIGRATIONS } from './internal';
import { runMigrations } from './runner';
import type { AppliedMigration } from './runner';
import { storageKey } from './storage';
import { appPath } from '../runtime/standalone';
import type { MochiStorage } from './storage';

/**
 * Resolved from the current working directory (the project root at launch) rather than the entry's
 * `import.meta.dir`, which dev HMR relocates into `.mochi/dev/…`; a compiled binary reads the copy it embeds.
 */
function userMigrationsDir(dbType: 'sqlite' | 'postgres'): string {
  return appPath(path.join('migrations', dbType));
}

// Keyed per database so Mochi.serve() and Mochi.worker() on the same storage share one run per process.
const runs = pinGlobal<Map<string, Promise<AppliedMigration[]>>>('__mochi_migrations_runs__', () => new Map());

interface InternalRun {
  run: Promise<AppliedMigration[]>;
  /** Present when a caller with a deadline started the run, and so may end it. */
  abort?: () => void;
}

const internalRuns = pinGlobal<Map<string, InternalRun>>('__mochi_internal_migrations_runs__', () => new Map());

export interface InternalMigrationLimits {
  /** Stop waiting after this long. A run this caller started is ended too, so the next call starts a fresh one. */
  timeoutMs?: number;
  /** SQLite only: how long the run may wait, blocking the thread, for another process's write lock. */
  sqliteBusyTimeoutMs?: number;
}

/**
 * Apply the framework's own migrations (`mochi_migrations_internal`) to a database, once per database per process.
 * `Mochi.serve({ storage })` does this at boot; a feature pointed at another database does it before its first use,
 * with `limits`, because there it runs inside a request.
 */
export function ensureInternalMigrations(storage: MochiStorage, limits: InternalMigrationLimits = {}): Promise<AppliedMigration[]> {
  const key = storageKey(storage);
  let entry = internalRuns.get(key);
  if (!entry) {
    const controller = limits.timeoutMs ? new AbortController() : undefined;
    const run = runMigrations({
      storage,
      dir: `mochi-framework/migrations/${storage.type}`,
      sources: INTERNAL_MIGRATIONS[storage.type],
      table: 'mochi_migrations_internal',
      label: 'mochi',
      tolerateHistoryMismatch: true,
      signal: controller?.signal,
      sqliteBusyTimeoutMs: limits.sqliteBusyTimeoutMs,
    });
    const started: InternalRun = controller ? { run, abort: () => controller.abort() } : { run };
    entry = started;
    internalRuns.set(key, started);
    run.catch(() => {
      if (internalRuns.get(key) === started) {
        internalRuns.delete(key);
      }
    });
  }
  return limits.timeoutMs ? withDeadline(key, entry, limits.timeoutMs) : entry.run;
}

function withDeadline(key: string, entry: InternalRun, timeoutMs: number): Promise<AppliedMigration[]> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      // A run that never settles, on a connection gone silent, would otherwise be handed to every later caller. One
      // that boot started is left alone: it is still wanted, and may only be queued behind a peer's long migration.
      if (entry.abort && internalRuns.get(key) === entry) {
        internalRuns.delete(key);
        entry.abort();
      }
      reject(new Error(`Mochi's internal migrations did not finish within ${timeoutMs}ms.`));
    }, timeoutMs);
    entry.run.then(
      (applied) => {
        clearTimeout(timer);
        resolve(applied);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const appStorageSlot = pinGlobal<{ storage?: MochiStorage }>('__mochi_app_storage__', () => ({}));

/** The database `Mochi.serve({ storage })` or `Mochi.worker({ storage })` was given, which features without one of their own default to. */
export function getAppStorage(): MochiStorage | undefined {
  return appStorageSlot.storage;
}

/** Apply framework-internal migrations (`mochi_migrations_internal`) and then the app's (`mochi_migrations`) against `storage`. */
export async function runStartupMigrations(storage: MochiStorage): Promise<AppliedMigration[]> {
  appStorageSlot.storage = storage;
  const key = storageKey(storage);
  let run = runs.get(key);
  if (!run) {
    run = migrateAll(storage);
    runs.set(key, run);
    // Evict on failure before `startOnFail` is consulted so a swallowed boot never caches `[]` for later callers.
    run.catch(() => runs.delete(key));
  }
  try {
    return await run;
  } catch (err) {
    if (storage.startOnFail) {
      logger.error('migrations failed; continuing boot because storage.startOnFail is set:', err);
      return [];
    }
    throw err;
  }
}

async function migrateAll(storage: MochiStorage): Promise<AppliedMigration[]> {
  // Random jitter desynchronizes replicas booting simultaneously, so they don't contend for the lock at once.
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 500));
  const dbType = storage.type;
  const framework = await ensureInternalMigrations(storage);
  const app = await runMigrations({ storage, dir: userMigrationsDir(dbType), table: 'mochi_migrations', label: 'app' });
  return [...framework, ...app];
}
