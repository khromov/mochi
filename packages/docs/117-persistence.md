---
title: 'Persistence'
slug: persistence
description: 'Which storage backends each stateful Mochi feature supports — in-memory, file, SQLite, Postgres, or your own store.'
---

<script>
  import Callout from './_components/Callout.svelte';
  import PersistenceTable from './_components/PersistenceTable.svelte';
</script>

## Persistence

A few Mochi features keep server-side state that outlives a single request — queued jobs, cached values, rate-limit counters, spent captcha nonces. Set [`storage`](/docs/database-migrations/) on `Mochi.serve()` and queues, scheduled jobs, rate limits, caches, the image cache and captcha nonces all keep their state in that database. Without it each one defaults to memory (the image cache to files). Either way, every feature can be pointed somewhere else through its own `storage` option, which takes a database in that same form, `'memory'`, or the feature's own adapter.

<PersistenceTable />

### Per feature

- **[Queues](/docs/queues/)** — the app's `storage` database by default, in-memory without one. Point the serve-level `queue.storage` (or a descriptor's `storage`) at a database (`{ type: 'sqlite', path }` or `{ type: 'postgres', url }`), `'memory'`, or an embedded PGlite instance (`{ pglite }`). One store serves every queue; Postgres storage is shared, so multiple processes can work one backlog.
- **[Scheduled jobs](/docs/scheduled-jobs/)** — the app's `storage` database by default, in-memory without one. Point `cron.storage` at a database, `'memory'`, or `{ pglite }` to persist schedules and coordinate single-node firing across replicas.
- **[Database migrations](/docs/database-migrations/)** — the serve-level `storage` (`{ type: 'sqlite', path }` or `{ type: 'postgres', url }`) names the app database; forward-only `.sql` files from `migrations/<sqlite|postgres>/` are applied against it on startup. No in-memory mode — migrations only make sense against something durable.
- **[Cache](/docs/cache/)** — `new MochiCache({ namespace })` keeps entries in the app's `storage` database (the `mochi_cache` table, since 0.10.0), and in memory without one. `storage` takes a storage object instead: `MemoryStorage`, `FileStorage` (one JSON file per entry), `SqliteStorage` or `PostgresStorage` for another database, or any `Storage` implementation (`getItem` / `setItem` / `removeItem` / `clear`), with `serialize` / `deserialize` when the backend needs strings.
- **[Image cache](/docs/images/)** — the app's `storage` database by default, and files under `cacheDir` without one, so it persists either way. `image: { storage }` takes a database, `'memory'`, `'file'`, or your own `Storage`.
- **[Rate limiting](/docs/rate-limiting/)** — the app's `storage` database by default, in-memory without one. `rateLimit: { storage }` takes a database, `'memory'`, or a store object: `rateLimitMemoryStore()`, `rateLimitSqliteStore({ path })` and `rateLimitPostgresStore({ url })` ship with the framework, and `MochiRateLimitStore` is the interface for your own.
- **[Captcha](/docs/captcha/)** — spent nonces go in the app's `storage` database, SQLite or Postgres, and in memory when there is none. `captcha: { storage }` takes another database, `'memory'`, or your own `NonceStore`, which needs only `consume(nonce, expiresAt)`.

### Choosing a backend

| Backend       | Survives restart | Shared across instances | Use it when                                                     |
| ------------- | ---------------- | ----------------------- | --------------------------------------------------------------- |
| **In-memory** | No               | No                      | Development, single-process apps, state that's cheap to rebuild |
| **File**      | Yes              | Only on shared storage  | Caches whose entries are large blobs (images, API responses)    |
| **SQLite**    | Yes              | Only on shared storage  | One host, one process — durability without another service      |
| **Postgres**  | Yes              | Yes                     | Several instances behind a load balancer                        |

<Callout type="warning">

In-memory state is **per process**. Two instances of your app each get their own rate-limit counters and their own spent-nonce set, so limits effectively multiply and a captcha nonce can be replayed once per instance. Pick a shared backend before you scale out.

</Callout>
