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

A few Mochi features keep server-side state that outlives a single request — queued jobs, cached values, rate-limit counters, spent captcha nonces. Set [`storage`](/docs/database-migrations/) on `Mochi.serve()` and queues, scheduled jobs, rate limits, the image cache and captcha nonces all keep their state in that database. Without it each one defaults to memory (the image cache to files). Either way, every feature can be pointed somewhere else on its own.

<PersistenceTable />

### Per feature

- **[Queues](/docs/queues/)** — the app's `storage` database by default, in-memory without one. Point the serve-level `queueStorage` (or a descriptor's `storage`) at a SQLite file (`{ sqlite: path }`), a Postgres database (`{ postgres: url }`), or an embedded PGlite instance (`{ pglite }`). One store serves every queue; Postgres storage is shared, so multiple processes can work one backlog.
- **[Scheduled jobs](/docs/scheduled-jobs/)** — the app's `storage` database by default, in-memory without one. Point `cronStorage` at `{ sqlite: path }`, `{ postgres: url }`, or `{ pglite }` to persist schedules and coordinate single-node firing across replicas.
- **[Database migrations](/docs/database-migrations/)** — the serve-level `storage` (`{ type: 'sqlite', path }` or `{ type: 'postgres', url }`) names the app database; forward-only `.sql` files from `migrations/<sqlite|postgres>/` are applied against it on startup. No in-memory mode — migrations only make sense against something durable.
- **[Cache](/docs/cache/)** — `new MochiCache({ storage })`. Defaults to `MemoryStorage`; `FileStorage` writes one JSON file per entry, and `SqlStorage` keeps entries in the `mochi_cache` table of the app's `storage` database, or of another one given as its own `storage` (since 0.10.0). Any other backend is a `Storage` implementation (`getItem` / `setItem` / `removeItem` / `clear`), with `serialize` / `deserialize` when the backend needs strings.
- **[Image cache](/docs/images/)** — the app's `storage` database by default (a `SqlStorage`), and `FileStorage` under `cacheDir` without one, so it persists either way. Pass `image: { storage }` to swap it (e.g. `new MemoryStorage()`); `cacheDir` is then ignored.
- **[Rate limiting](/docs/rate-limiting/)** — the app's `storage` database by default, `rateLimitMemoryStore()` without one. `rateLimit: { store }` overrides it: `rateLimitMemoryStore()`, `rateLimitSqliteStore({ path })` and `rateLimitPostgresStore({ url })` all ship with the framework; `MochiRateLimitStore` is the interface for your own. Create the store once and share the instance across routes.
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
