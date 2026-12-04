// eslint-disable-next-line @typescript-eslint/triple-slash-reference
/// <reference path="../sql-modules.d.ts" />
import postgres1 from './postgres/1_mochi_cache.sql' with { type: 'text' };
import postgres2 from './postgres/2_mochi_captcha_nonces.sql' with { type: 'text' };
import sqlite1 from './sqlite/1_mochi_cache.sql' with { type: 'text' };
import sqlite2 from './sqlite/2_mochi_captcha_nonces.sql' with { type: 'text' };
import type { MochiMigrationSource } from './loadMigrationFiles';

/** The framework's own schema. Imported as text rather than read from disk, so it loads when the framework is bundled into an SSR chunk. */
export const INTERNAL_MIGRATIONS: Record<'sqlite' | 'postgres', MochiMigrationSource[]> = {
  sqlite: [
    { filename: '1_mochi_cache.sql', contents: sqlite1 },
    { filename: '2_mochi_captcha_nonces.sql', contents: sqlite2 },
  ],
  postgres: [
    { filename: '1_mochi_cache.sql', contents: postgres1 },
    { filename: '2_mochi_captcha_nonces.sql', contents: postgres2 },
  ],
};

export const CACHE_TABLE = 'mochi_cache';
export const CAPTCHA_NONCES_TABLE = 'mochi_captcha_nonces';
