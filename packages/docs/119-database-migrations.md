---
title: 'Database migrations'
slug: database-migrations
ogTitle: 'Forward-only SQL migrations with Mochi'
description: 'Forward-only .sql migrations for SQLite and Postgres, applied automatically on startup.'
---

<script>
  import Callout from './_components/Callout.svelte';
  import VersionNote from './_components/VersionNote.svelte';
  import PersistenceTable from './_components/PersistenceTable.svelte';
</script>

## Database migrations

<VersionNote since="0.10.0" message="The storage option and the migrations runner ship in 0.10.0." />

Mochi ships with a built-in migrations manager for your Postgres or SQLite tables. Declare your app database with the `storage` option and Mochi applies pending `.sql` migrations against it on startup. A failed migration fails the boot — `startOnFail: true` is the escape hatch that boots anyway and logs the error. It covers migrations only: [queues](/docs/queues/) and [scheduled jobs](/docs/scheduled-jobs/) connect to their database at boot, so while they use the app database, which is their default, a database that is down still fails the boot.

<PersistenceTable feature="migrations" />

```ts
// file: src/index.ts
import { Mochi } from 'mochi-framework';

await Mochi.serve({
  port: 3333,
  routes: {/* … */},
  storage: { type: 'sqlite', path: './.db/app.db' },
  // or: { type: 'postgres', url: process.env.DATABASE_URL! }
});
```

```sql
-- file: migrations/sqlite/1_create-users.sql
CREATE TABLE users (
  id integer PRIMARY KEY,
  email text NOT NULL UNIQUE
);
```

Migrations live in `migrations/sqlite/` or `migrations/postgres/` at the project root. Both folders can coexist — only the one matching `storage` runs, so an app that maintains both can switch database types freely. A comment-only `.sql` file is recorded without executing a statement, so a migration needed on only one database can keep a no-op placeholder at the matching id in the other folder.

### How migrations work

- Files are named `<id><separator><name>.sql` — `1_init.sql`, `2-add-users.sql`. Ids start at 1 and are consecutive; gaps and duplicates are boot errors.
- Runs are **forward-only** — to undo something, add a new migration.
- Each migration runs in its own transaction, so a failed file leaves nothing half-applied and re-runs cleanly after you fix it.
- Session settings do not carry over between files. On Postgres, Mochi resets every `SET` value, the role (`SET ROLE`) and the session authorization after each file, so a file behaves the same whether it runs right after the previous one or in a later deploy.
- Mochi keeps track of the migrations that have already run and never reapplies them.
- Startup migrations run once per boot — in development, restart the dev server after adding a new `.sql` file.

Two tracking tables appear in your database: `mochi_migrations` records your applied migrations, and `mochi_migrations_internal` records Mochi's own, applied before yours. Leave both to Mochi. The internal set creates the tables Mochi's features use, `mochi_cache` for [caches](/docs/cache/#where-entries-live), `mochi_captcha_nonces` for [captcha](/docs/captcha/#replay-protection) and three `mochi_rate_limit_*` tables for [rate limiting](/docs/rate-limiting/#storage), whether or not the app uses them. Queues and scheduled jobs keep their state in this database too unless given their own; they create their tables themselves, the first time they run (`mochi_queue` and `mochi_cron`). A SQLite `storage` database ends up in WAL mode: caches, the image cache and the rate limiter each switch it the first time they use it.

A feature pointed at a database other than `storage` (a cache storage with its own `storage`, or `captcha.storage`) applies the same internal set to that database, with the same runner, before its first use.

<Callout type="warning">

**Applied migrations are immutable.** Editing, deleting, or renumbering an already-applied file is a boot error — the stored hash no longer matches. Ship changes as a new migration instead.

</Callout>

Framework-internal migrations never block a boot. When an older `mochi-framework` starts against a database that a newer release has already migrated (a rollback, or a rolling deploy with mixed versions), it logs a warning such as `Database mochi migration is at version 3 … but you are booting an older version`, applies none of its own, and starts. Some features might not work correctly until every instance runs the newer release.

A `-- migrate:no-transaction` comment in a file runs it outside a transaction on either database, for statements that refuse to run inside one (`CREATE INDEX CONCURRENTLY`, `VACUUM`). Write such a file idempotently (`IF NOT EXISTS`) — a crash mid-run, or a racing second process on SQLite, can execute it twice. Explicit `BEGIN`, `COMMIT`, or `ROLLBACK` statements in a file without `-- migrate:no-transaction` are rejected as an error (`SAVEPOINT` and `ROLLBACK TO` are fine).

### Workers

`Mochi.worker({ storage })` applies pending migrations on `start()`, before polling begins.

### Concurrency

Concurrent runners are safe: Postgres replicas serialize on a session-level advisory lock and SQLite re-checks inside a write transaction, so each migration applies exactly once.

<Callout type="info">

**Use a direct or session-mode Postgres URL.** Session-level advisory locks (`pg_advisory_lock`) require one backend session for the whole migration run, so `storage.url` must not point at a transaction-mode connection pooler (such as PgBouncer in transaction mode). Behind one, a run can hang or leave the lock held. A database that is already up to date is only read, without the lock, so a feature may be given a pooled URL to a database that `storage` migrated.

</Callout>

### CLI

`bunx mochi-framework migrate` applies pending migrations without booting the server, reading `storage` from your entry's `Mochi.serve()` or `Mochi.worker()` call (ignoring `startOnFail` so a failed migration always exits non-zero). See [CLI](/docs/cli/).

| Option           | Description                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `--entry <path>` | Entry calling `Mochi.serve({ storage })` or `Mochi.worker({ storage })`. Default: `./src/index.ts`. |
| `--validate`     | Check file naming and ordering in both folders — no entry import, no database.                      |

### runMigrations

Run migrations yourself — from a deploy step, a seed script, or a test — by pointing the exported runner at a folder:

```ts
import { runMigrations } from 'mochi-framework';

const applied = await runMigrations({
  storage: { type: 'postgres', url: process.env.DATABASE_URL! },
  dir: 'migrations/postgres',
});
console.log(applied); // [{ id: 1, filename: '1_create-users.sql' }]
```
