import path from 'node:path';
import { pinGlobal } from '../utils/globalState';
import { logger } from '../utils/log';
import { runMigrations } from './runner';
import type { AppliedMigration } from './runner';
import { storageKey } from './storage';
import { appPath } from '../runtime/standalone';
import type { MochiStorage } from './storage';

// Resolves to this directory both in the repo and in the published package (src/ ships verbatim).
const FRAMEWORK_MIGRATIONS_DIR = path.dirname(Bun.fileURLToPath(import.meta.url));

/**
 * Resolved from the current working directory (the project root at launch) rather than the entry's
 * `import.meta.dir`, which dev HMR relocates into `.mochi/dev/…`; a compiled binary reads the copy it embeds.
 */
function userMigrationsDir(dbType: 'sqlite' | 'postgres'): string {
  return appPath(path.join('migrations', dbType));
}

// Keyed per database so Mochi.serve() and Mochi.worker() on the same storage share one run per process.
const runs = pinGlobal<Map<string, Promise<AppliedMigration[]>>>('__mochi_migrations_runs__', () => new Map());

/** Apply framework-internal migrations (`mochi_migrations_internal`) and then the app's (`mochi_migrations`) against `storage`. */
export async function runStartupMigrations(storage: MochiStorage): Promise<AppliedMigration[]> {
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
  const framework = await runMigrations({
    storage,
    dir: path.join(FRAMEWORK_MIGRATIONS_DIR, dbType),
    table: 'mochi_migrations_internal',
    label: 'mochi',
    tolerateHistoryMismatch: true,
  });
  const app = await runMigrations({ storage, dir: userMigrationsDir(dbType), table: 'mochi_migrations', label: 'app' });
  return [...framework, ...app];
}
