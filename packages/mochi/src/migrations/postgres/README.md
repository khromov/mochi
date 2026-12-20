Framework-internal Postgres migrations, applied into the `mochi_migrations_internal` table: on startup for
`Mochi.serve({ storage })`, before the app's own, and before first use for a feature pointed at another database. Same
rules as user migrations: forward-only, consecutive ids from 1, immutable once released. The files are imported as text
(`../internal.ts`), so add each new file there too.
