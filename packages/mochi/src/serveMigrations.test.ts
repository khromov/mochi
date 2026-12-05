import { afterAll, describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import type { Server } from 'bun';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Mochi } from './Mochi';
import { runStartupMigrations } from './migrations/startup';
import { resetStartupMilestones } from './lifecycle';

const projectDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-serve-migrations-'));
const migrationsDir = path.join(projectDir, 'migrations', 'sqlite');
const originalCwd = process.cwd();
let server: Server<undefined> | undefined;

mkdirSync(migrationsDir, { recursive: true });
// Safe under per-file test isolation; runStartupMigrations resolves the app folder from cwd.
process.chdir(projectDir);

afterAll(() => {
  server?.stop(true);
  resetStartupMilestones();
  process.chdir(originalCwd);
  rmSync(projectDir, { recursive: true, force: true });
});

async function tables(db: string): Promise<string[]> {
  const sql = new SQL({ adapter: 'sqlite', filename: db });
  try {
    const rows = (await sql.unsafe("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")) as { name: string }[];
    return rows.map((r) => r.name);
  } finally {
    await sql.close();
  }
}

describe('Mochi.serve({ storage })', () => {
  test('rejects an invalid storage before binding', async () => {
    expect(Mochi.serve({ port: 0, development: false, logger: { enabled: false }, routes: {}, storage: { sqlite: './app.db' } as never })).rejects.toThrow(
      /Mochi\.serve\(\{ storage \}\): expected/,
    );
  });

  test('a failing migration rejects serve() and leaves the process retryable', async () => {
    const db = path.join(projectDir, 'failing.db');
    writeFileSync(path.join(migrationsDir, '1_bad.sql'), 'CREATE TABLE broken (;');
    await expect(Mochi.serve({ port: 0, development: false, logger: { enabled: false }, routes: {}, storage: { type: 'sqlite', path: db } })).rejects.toThrow(/syntax error/);
    expect(existsSync(path.join(projectDir, '.mochi'))).toBe(false);
  });

  test('startOnFail swallows the failure for that caller without poisoning later runs on the same storage', async () => {
    const db = path.join(projectDir, 'failing.db');
    // 1_bad.sql is still broken from the previous test.
    expect(await runStartupMigrations({ type: 'sqlite', path: db, startOnFail: true })).toEqual([]);
    await expect(runStartupMigrations({ type: 'sqlite', path: db, startOnFail: false })).rejects.toThrow(/syntax error/);
  });

  test('applies migrations before binding, and repeat runs on the same storage are deduped', async () => {
    const db = path.join(projectDir, 'app.db');
    writeFileSync(path.join(migrationsDir, '1_bad.sql'), 'CREATE TABLE users (id integer PRIMARY KEY, name text);');
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir: path.join(projectDir, '.mochi'),
      routes: {},
      storage: { type: 'sqlite', path: db },
    });

    expect(await tables(db)).toEqual([
      'mochi_cache',
      'mochi_captcha_nonces',
      'mochi_migrations',
      'mochi_migrations_internal',
      'mochi_rate_limit_bans',
      'mochi_rate_limit_hits',
      'mochi_rate_limit_violations',
      'users',
    ]);

    // Same-process re-run on the same storage (a Mochi.worker booting alongside) reuses the completed run.
    const first = await runStartupMigrations({ type: 'sqlite', path: db });
    const second = await runStartupMigrations({ type: 'sqlite', path: db });
    expect(second).toBe(first);
    expect(first.map((m) => m.filename)).toEqual(['1_mochi_cache.sql', '2_mochi_captcha_nonces.sql', '3_mochi_rate_limit.sql', '1_bad.sql']);
  });
});
