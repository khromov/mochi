---
title: 'Cache'
slug: cache
ogTitle: 'Caching with stale-while-revalidate'
description: 'Cache server-side data with stale-while-revalidate semantics using MochiCache.'
---

<script>
  import Callout from './_components/Callout.svelte';
  import SeeItInAction from './_components/SeeItInAction.svelte';
  import VersionNote from './_components/VersionNote.svelte';
  import PersistenceTable from './_components/PersistenceTable.svelte';
</script>

## Cache

<VersionNote since="0.8.0" href="/blog/mochi-0-8-0/" />

`MochiCache` caches server-side data — typically slow upstream API calls — with stale-while-revalidate semantics. Construct it once at module scope and share the instance across requests.

<PersistenceTable feature="cache" />

```ts
// src/lib/cache.ts
import { MochiCache } from 'mochi-framework';

export const pokemonCache = new MochiCache({
  namespace: 'pokemon',
  minTimeToStale: 10_000, // serve fresh for 10s
  maxTimeToLive: 300_000, // hard expiry at 5min
});
```

<VersionNote since="0.10.0" message="From 0.10.0 a cache without a storage needs a namespace and follows the app's storage database. Before that it has no namespace option and is always in memory." />

`namespace` names the cache. Where its entries live [follows the app](#where-entries-live): the app's `storage` database when it has one, memory otherwise.

Use it from a page or API route:

```svelte
<script>
  import { params } from 'mochi-framework';
  import { pokemonCache } from '../lib/cache';

  const id = params.id ?? 'pikachu';

  const pokemon = await pokemonCache.fetch(`pokemon:${id}`, async () => {
    const res = await fetch(`https://pokeapi.co/api/v2/pokemon/${id}`);
    return res.ok ? await res.json() : null;
  });
</script>
```

<Callout type="warning">

**A cache is shared across requests in one process.** So a key like `cart:current` leaks one user's data to another. Prefix per-user keys with the user id, for example `cart:${userId}`, and do the same for any other request-scoped dimension (tenant, locale, role).

</Callout>

### Caching expensive serverProps

A page's latency is usually dominated by its data loading, not the render — so `serverProps` resolvers are the highest-leverage place to cache. Construct a `MochiCache` at module scope and wrap the slow call in `fetch()`, keyed per route params:

```ts
// file: src/index.ts
import { Mochi, MochiCache } from 'mochi-framework';
import { loadPokemon } from './lib/pokemon';

const pokemonCache = new MochiCache({
  namespace: 'pokemon',
  minTimeToStale: 10_000, // serve fresh for 10s
  maxTimeToLive: 300_000, // hard expiry at 5min
});

await Mochi.serve({
  routes: {
    '/pokemon/:id': Mochi.page('./src/Pokemon.svelte', {
      serverProps: async (_req, params) => ({
        pokemon: await pokemonCache.fetch(`pokemon:${params.id}`, () => loadPokemon(params.id)),
      }),
    }),
  },
});
```

The first request per key pays the load; later requests follow the fresh / stale / expired lifecycle below. Everything that shapes the result must be in the key — route params as above, plus any cookie- or locals-derived dimension per the warning above.

### Behavior

- **Fresh** (within `minTimeToStale`): cached value returned, no fetch.
- **Stale** (between `minTimeToStale` and `maxTimeToLive`): cached value returned at once, fetch runs in the background and updates the cache.
- **Expired** (past `maxTimeToLive`): fetch runs synchronously and the caller waits.

### API

| Method                     | Returns                              |
| -------------------------- | ------------------------------------ |
| `fetch(key, fn)`           | `Promise<T>`                         |
| `fetchWithStatus(key, fn)` | `Promise<{ value, status }>`         |
| `peek(key)`                | `Promise<{ value, status } \| null>` |
| `set(key, value)`          | `Promise<void>`                      |
| `markStale(key)`           | `Promise<void>`                      |
| `delete(key)`              | `Promise<void>`                      |
| `clearItems()`             | `Promise<void>`                      |
| `whenIdle()`               | `Promise<void>`                      |

`peek(key)` reports a key's `status` and value **without** running `fn`, revalidating, or emitting `cache:read` — a pure probe that returns `null` on a miss. `markStale(key)` backdates an entry so its next read serves stale-while-revalidate. It is a no-op on a missing or already-stale key, and it never freshens or un-expires one. Both run through the `storage` interface, so they apply to any backend. `set(key, value)` writes a value directly, stamped fresh. Prefer `set` over `delete(key)` then `fetch`: that sequence leaves the key absent, so concurrent readers each start their own recompute.

`status` is `'fresh' | 'stale' | 'expired' | 'miss'`.

#### Waiting for background revalidations

<VersionNote since="0.10.0" message="whenIdle() was added in 0.10.0." />

A stale read returns at once and refreshes in the background, so the new value is not readable when `fetch` resolves. `whenIdle()` waits for those background runs to finish — including the storage write, not just the upstream call — which is what you want before shutting down, or in a test that asserts on the refreshed value.

```ts
const stale = await cache.fetchWithStatus('users', loadUsers); // 'stale', old value
await cache.whenIdle();
const fresh = await cache.fetchWithStatus('users', loadUsers); // 'fresh', new value
```

<Callout type="warning">

`whenIdle()` waits for whatever is in flight, so on a busy cache it keeps waiting as new revalidations start. Treat it as a shutdown or test primitive — don't await it on a request path.

</Callout>

A run that throws settles it like any other, so a failing upstream can't leave it hanging. `ImageCache` exposes the same method for its own regenerations.

### Options

| Option           | Default           |                                                                     |
| ---------------- | ----------------- | ------------------------------------------------------------------- |
| `namespace`      | required          | The cache's name. Required without `storage`, not accepted with it. |
| `minTimeToStale` | `5_000` (5s)      |                                                                     |
| `maxTimeToLive`  | `600_000` (10min) |                                                                     |
| `storage`        | follows the app   | A storage object of your choice. See below.                         |
| `serialize`      | none (`v => v`)   |                                                                     |
| `deserialize`    | none (`v => v`)   |                                                                     |

### Where entries live

A cache without a `storage` follows the app:

| The app                                                         | The cache's entries                                                |
| --------------------------------------------------------------- | ------------------------------------------------------------------ |
| started with a [`storage`](/docs/database-migrations/) database | rows in that database's `mochi_cache` table, under its `namespace` |
| started without one                                             | in memory                                                          |
| has not started yet, or never does (a script, a test)           | in memory, until it starts                                         |

In the database, `namespace` is the cache's keyspace: two caches with different namespaces never see each other's keys, and two with the same namespace are one cache. That includes the copy of a module that Mochi compiles into your pages next to the copy your server code imports. Entries are kept for `maxTimeToLive`.

A cache used before the app has started keeps those entries in memory. When the app then starts with a database, the cache moves to it, the earlier entries are dropped, and Mochi logs one warning that names the cache. Use a cache from a request or the `mochi:ready` hook to avoid that.

To choose yourself, pass a storage object. Four ship with the framework: `MemoryStorage`, `FileStorage`, and, since 0.10.0, [`SqliteStorage` and `PostgresStorage`](#sqlite-and-postgres-storage). Any other backend — for example Redis — needs a `storage` you write yourself, implementing `getItem` / `setItem` / `removeItem` / `clear`. Those methods may be synchronous or `async`. The cache awaits every call. When a custom backend needs a string or buffer, supply `serialize` / `deserialize` — for example `serialize: JSON.stringify, deserialize: JSON.parse`.

```ts
import { MemoryStorage, MochiCache } from 'mochi-framework';

// Stays in memory, whatever the app's `storage` is.
export const sessionsCache = new MochiCache({ storage: new MemoryStorage(), maxTimeToLive: 60_000 });
```

`MemoryStorage` accepts `{ maxAge, purgeInterval }` for age-based eviction. With no options it never evicts. It keeps the object you cached, not a copy, so it accepts any value, a class instance included, and changing a value you fetched changes the cached one. Treat cached values as read-only. Keep the values of a cache that follows the app to [what every storage keeps](#what-a-cache-can-store), because that cache moves to a database when the app gets one.

Every built-in storage checks its options when it is constructed: `maxAge` must be a positive number (`Infinity` for "never"), and `purgeInterval` a finite number. Each also has a `dispose()` to call when the storage is no longer needed; always `await` it. On `MemoryStorage` and `FileStorage` it only stops the background sweep. A disposed `SqliteStorage` or `PostgresStorage` has released its database client and rejects further calls.

See [Persistence](/docs/persistence/) for how cache storage compares to the other stateful subsystems.

### File-based storage

`FileStorage` persists each entry as a JSON file on disk, so it survives restarts without a database (see [Persistence](/docs/persistence/)). It needs no `serialize` / `deserialize`:

```ts
import { MochiCache, FileStorage } from 'mochi-framework';

export const pokemonCache = new MochiCache({
  minTimeToStale: 10_000,
  maxTimeToLive: 300_000,
  storage: new FileStorage({
    directory: './.cache/pokemon',
    maxAge: 300_000, // must be >= maxTimeToLive
  }),
});
```

A background sweep deletes expired files on an interval. `purgeOnInit` empties the directory on startup.

Binary fields (`Uint8Array` / `Buffer`) anywhere in a value round-trip transparently. By default Mochi inlines them as base64 in the JSON and returns them as `Uint8Array`. When values carry large binaries, set `offloadBinary: true`: Mochi writes each binary to its own file in a `<key-hash>/` folder and puts a pointer in the JSON instead of base64. An offloaded field reads back as a lazy blob reference, so a metadata read never loads the bytes. Resolve one with `readBlobRef(ref)`, and narrow a value with `isBlobRef(value)`. Deleting a key also removes its blob folder. Pointers already on disk always decode, so the flag never orphans existing entries. The built-in [image cache](/docs/images/) enables offloading internally.

| Option          | Default           |                                                                            |
| --------------- | ----------------- | -------------------------------------------------------------------------- |
| `directory`     | _(required)_      | Where cache files are written; created if missing.                         |
| `purgeOnInit`   | `false`           | Delete the directory's contents when the adapter is constructed.           |
| `purgeInterval` | `60_000` (1min)   | Background sweep interval in ms. `<= 0` disables the sweeper.              |
| `maxAge`        | `600_000` (10min) | Files older than this are deleted by the sweep.                            |
| `offloadBinary` | `false`           | Offload binary fields to per-key blob files, read back as lazy `BlobRef`s. |

Only one background sweeper runs per cache directory per process. A new `FileStorage` on the same directory transfers the sweep to the newest instance, and with it that instance's `maxAge`, so a dev-server reload that re-runs your module never stacks up duplicate sweepers. Ownership never moves back: `dispose()` on the newest instance ends the sweep for that directory, even if an older instance is still in use.

<Callout type="warning">

**Keep `maxAge` at or above `maxTimeToLive`.** The sweep deletes files past `maxAge`. Set it lower and the sweeper removes entries the cache still wants to serve stale, turning a fast stale read into a blocking recompute.

</Callout>

<Callout type="warning">

**In-flight de-duplication is per-server.** Concurrent calls for the same key on one instance share a single `fn` invocation. With multiple instances behind a shared backend, each instance de-duplicates only its own requests, so on a cold key every instance may run `fn` once and race to write the same entry. The shared store keeps results consistent.

</Callout>

### What a cache can store

<VersionNote since="0.10.0" message="Before 0.10.0, FileStorage keeps values as JSON: a Date, Map or Set reads back as an empty object, and a class instance as a plain object." />

`FileStorage`, `SqliteStorage`, `PostgresStorage` and a cache in the app's database keep values with [devalue](https://github.com/sveltejs/devalue), the format Mochi also uses for island props. A hit returns the value as `fn` returned it.

| Kept as it is                                             | Not stored                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------------- |
| Plain objects and arrays                                  | Class instances, including `Error` and subclasses of `Map` or `Date` |
| Strings, numbers, booleans, `null`, `undefined`, `BigInt` | Functions and symbols                                                |
| `Date`, `RegExp`, `Map`, `Set`, `URL`, `URLSearchParams`  | Promises                                                             |
| `Uint8Array`, other typed arrays, `ArrayBuffer`           | Objects with a key named `__proto__`                                 |

A `Buffer` reads back as a `Uint8Array`, and an array subclass, such as a database result, as a plain array. Repeated and circular references are kept.

A value that holds anything from the second column is not stored. `set()` throws. `fetch()` returns the value it computed and emits a `cache:error` event that names the field, and the next call runs `fn` again. Convert such a value to plain data before you return it from `fn`.

`MemoryStorage` keeps the object itself, so it accepts anything.

If a `storage` call throws, the cache degrades instead of failing the request: a read error recomputes via `fn` (reported as a `miss`), a write error returns the freshly computed value uncached, and a `delete` error is re-thrown to the caller. Every case emits a `cache:error` event.

### SQLite and Postgres storage

<VersionNote since="0.10.0" message="SqliteStorage and PostgresStorage ship in 0.10.0." />

A cache that [follows the app](#where-entries-live) already uses the app's database. `SqliteStorage` and `PostgresStorage` point one cache at another database, or set options the default has no place for:

```ts
// src/lib/cache.ts
import { MochiCache, SqliteStorage, PostgresStorage } from 'mochi-framework';

export const pokemonCache = new MochiCache({
  minTimeToStale: 10_000,
  maxTimeToLive: 300_000,
  storage: new SqliteStorage({
    path: '.db/cache.sqlite',
    namespace: 'pokemon',
    maxAge: 300_000, // must be >= maxTimeToLive
  }),
});

export const sharedFeedCache = new MochiCache({
  minTimeToStale: 10_000,
  maxTimeToLive: 300_000,
  crossProcessInflight: true,
  storage: new PostgresStorage({
    url: process.env.CACHE_DATABASE_URL!,
    namespace: 'feed',
    maxAge: 300_000,
  }),
});
```

`SqliteStorage` persists entries to a local SQLite file, which is switched to WAL mode. `PostgresStorage` shares entries across server instances. Both keep [the same values](#what-a-cache-can-store) as `FileStorage` does without `offloadBinary`, with `Uint8Array` / `Buffer` fields at any depth read back as `Uint8Array`, so they need no `serialize` / `deserialize`. A cache in the app's database is one of the two underneath, so everything below applies to it too.

Multiple `MochiCache` instances can share one SQLite file or Postgres database by setting distinct `namespace` values — `clearItems()`, `count()`, `keys()`, `purgeOnInit`, and `sweep()` only affect that cache's namespace. Keys can be any string of any length, as with `FileStorage`.

Only one background sweeper runs per `(database, namespace)` per process.

| Option          | Default           |                                                                                               |
| --------------- | ----------------- | --------------------------------------------------------------------------------------------- |
| `path` / `url`  | required          | The SQLite file (created along with parent directories), or the `postgres://` connection URL. |
| `namespace`     | `'default'`       | Keyspace isolating this cache from others sharing the same database.                          |
| `purgeOnInit`   | `false`           | Clear this namespace's existing entries before the first read or write.                       |
| `purgeInterval` | `60_000` (1min)   | Background sweep interval in ms. `<= 0` disables the sweeper.                                 |
| `maxAge`        | `600_000` (10min) | Entries older than this are deleted by the sweep (`>= maxTimeToLive`).                        |

#### Schema

The `mochi_cache` table is part of Mochi's [internal migrations](/docs/database-migrations/#how-migrations-work). `Mochi.serve({ storage })` applies them when it boots, as does `Mochi.worker({ storage })`, so a cache in the app's database finds its table there.

A `SqliteStorage` or `PostgresStorage` applies the same internal migrations to its database before its first use. One that is only constructed never opens a database.

An older Mochi release that finds a database a newer one has migrated logs a warning and uses the tables as they are, so a rollback or a rolling deploy keeps its cache.

On Postgres the tables are created in the connection's current schema (the first entry of `search_path`), so apps that each connect with their own schema each get their own cache. The role needs `CREATE` on that schema the first time only; a database that is already migrated is only read.

#### Connections

Every cache on the same database shares one client, however many instances and namespaces there are. The [captcha nonce store](/docs/captcha/#replay-protection) and the [rate limiter](/docs/rate-limiting/#storage) use the same client when their state is in that database. For Postgres that is a pool of at most 4 connections (the [`cache:postgresPoolSize`](/docs/extensions/#cachepostgrespoolsize) filter changes that), closed after 30 seconds without use. `await storage.dispose()` stops the instance's background sweeper and releases its share; the client closes when the last instance has released it. After a dev-server reload, the new copy takes the previous copy's sweeper and share over the first time it is used.

`PostgresStorage` uses no session state for its own traffic: single statements without named prepared statements. It therefore works through a transaction-mode connection pooler such as PgBouncer, once the database is migrated. The [migrations](/docs/database-migrations/#concurrency) themselves need a direct connection, so with a pooler point `Mochi.serve({ storage })` at the direct URL and give the cache the pooled one through a `PostgresStorage`.

What the URL names — database, user, host, port — always applies, even when `PGDATABASE` and the other `PG*` variables are set; the variables only fill in what it leaves out. Socket URLs (`?host=/var/run/postgresql`) work as they do with Bun's `SQL`.

#### When the database is slow or unreachable

A cache must not hold a request up, so both storages give up early and let `MochiCache` treat the call as a miss (see the `cache:error` event below). `consoleLogger()` warns about the failure that starts a cool-off and logs the calls refused during it at `debug`:

- **Postgres** — connecting may take 5 seconds, the first use (which also creates or checks the tables) 10 seconds, and one statement 5 seconds. After such a failure every call fails immediately for 5 seconds, then a single call tries the database again. A statement that timed out may be waiting on a dead connection, so that retry runs on a new pool.
- **SQLite** — a statement waits at most 250 ms for a write lock that another connection holds, in this process or another. The wait does not block the server. After a busy write, writes fail immediately for 1 second; reads carry on, since WAL readers never wait for the writer. The first use of a file that Mochi has not migrated yet is the exception: it may wait up to 5 seconds for a write lock that another connection holds, and that wait does block the server. An open that fails is tried again after 5 seconds.

The statement limit and the cool-off are the defaults of the [`cache:statementTimeoutMs`](/docs/extensions/#cachestatementtimeoutms) and [`cache:cooldownMs`](/docs/extensions/#cachecooldownms) filters.

The sweep, `clearItems()` and `purgeOnInit` delete entries 1,000 at a time and yield in between, so a large backlog does not hold a lock, or the server, for long. An entry written while `clearItems()` runs may survive it. `SqliteStorage` needs a file system that supports WAL mode.

### Subscribing to cache events

`MochiCache` emits these events on `mochiEvents`:

| Event                     | Payload                                  | When                                                               |
| ------------------------- | ---------------------------------------- | ------------------------------------------------------------------ |
| `cache:read`              | `{ key, status }`                        | Every cache lookup.                                                |
| `cache:revalidate`        | `{ key }`                                | A background refetch starts (stale read).                          |
| `cache:delete`            | `{ key }`                                | A key was removed via `delete(key)`.                               |
| `cache:sweep`             | `{ removed, durationMs }`                | A storage's background sweep ran and deleted expired entries.      |
| `cache:pressure`          | `{ level, removed, caches, durationMs }` | The OS reported low memory and Mochi drained its in-memory caches. |
| `cache:revalidate:failed` | `{ key, error }`                         | A background refetch threw; the stale value is still served.       |
| `cache:error`             | `{ key, operation, error }`              | A `storage` `get` / `set` / `remove` call threw.                   |

### Memory pressure

<VersionNote since="0.10.0" message="Memory-pressure cache draining (and the memoryPressure serve option) ships in the next Mochi release (0.10.0). This section describes the upcoming API." />

When the operating system runs low on memory, Bun raises `process.on("memoryPressure")` and Mochi drains every
in-memory cache before the kernel starts killing processes. `'critical'` (all platforms) clears them outright;
`'warning'` (macOS only) drops just the aged-out entries, so a store without `maxAge` keeps everything. Each response
emits one `cache:pressure` event and one `consoleLogger()` warning.

Only `MemoryStorage` participates — it is the backend that holds bytes in RAM. `FileStorage` is disk-backed, so
dropping it would not help. Turn the whole thing off with `Mochi.serve({ memoryPressure: false })`.

Reclamation runs in production only. In development (`development: true`) it is always disabled — the compile-heavy
boot hair-triggers the OS signal (Linux reports only `'critical'`), so the reclaim would be a spurious no-op.

The raw signal is also broadcast as a `memory:pressure` event (payload `{ level }`) the moment it arrives, before the
cache drain. Subscribe to reclaim resources Mochi doesn't own — idle connection pools, worker queues, your own maps:

```ts
import { mochiEvents } from 'mochi-framework';

mochiEvents.on('memory:pressure', ({ level }) => {
  if (level === 'critical') pool.drainIdle();
});
```

```ts
// file: src/index.ts
await Mochi.serve({ memoryPressure: false, routes });
```

`consoleLogger()` surfaces `cache:revalidate:failed` and `cache:error` as warnings. Use `mochiEvents.setHandler` to attach a custom subscriber — it replaces a prior handler under the same name, so dev re-imports do not pile up listeners:

```ts
import { mochiEvents } from 'mochi-framework';

mochiEvents.setHandler('metrics:cache-read', 'cache:read', ({ key, status }) => {
  metrics.increment(`cache.${status}`, { key });
});
```

`consoleLogger()` prints `cache:revalidate` lines by default. Pass `{ cache: 'verbose' }` to print every read, or `{ cache: false }` to silence cache logging.

### Per-request memoization

`MochiCache` is process-wide and outlives the request. To collapse repeated work **within** a single render, use the [request cache](/docs/request-cache/) instead. It needs no TTL because entries die with the request.

### Server-only

`MochiCache` lives on the server. Importing it into a hydratable island throws. Construct cache instances in `.ts` modules or page-route scripts, never inside a `mochi:hydrate` component.

<SeeItInAction
demos={[
{ href: "/demos/data-loading/", title: "Data Loading", hook: "How server-side data loading works — fetch on the server, cache with MochiCache, and render at request time." },
{ href: "/demos/cache-events/", title: "Cache Events", hook: "How cache events work — subscribe to MochiCache lifecycle events (hit, miss, set, evict) through mochiEvents for observability." },
{ href: "/cookie-vary-test/", title: "Cookie Vary Test", hook: "How cookie-partitioned caching works — a page that sets Vary: Cookie so responses key on cookies." },
]}
/>
