---
title: 'Middleware (hooks)'
slug: middleware
description: 'Intercept and transform requests and responses with SvelteKit-style handle functions.'
---

<script>
  import Callout from './_components/Callout.svelte';
  import SeeItInAction from './_components/SeeItInAction.svelte';
  import VersionNote from './_components/VersionNote.svelte';
</script>

## Middleware (hooks)

Middleware uses `Handle` functions registered through `Mochi.serve({ handle })`. Each handle receives `{ event, resolve }`, mutates `event` as needed, calls `resolve(event)` to continue the chain, and returns the resulting `Response`.

### `Handle`

A `Handle` is `async ({ event, resolve }) => Response`. `event` carries `{ request, url, route, server, locals, kind }`. `resolve(event)` invokes the next middleware or the final route handler and returns its `Response`.

```ts
// file: src/handle.ts
import type { Handle } from 'mochi-framework';

export const auth: Handle = async ({ event, resolve }) => {
  if (!event.request.headers.get('Authorization')) {
    return new Response('Unauthorized', { status: 401 });
  }
  return resolve(event);
};
```

<Callout type="warning">

**Await `resolve()` to post-process responses.** To inspect or modify the response, use `const response = await resolve(event)` and return it explicitly. Without `await`, your function completes before post-processing finishes, causing silent data loss and race conditions.

</Callout>

### `event.locals`

`event.locals` is a per-request object for passing data between middleware layers and into route handlers. Read it from any server-side context with `getRequestContext().locals`.

```ts
// file: src/handle.ts
import type { Handle } from 'mochi-framework';

export const attachUser: Handle = async ({ event, resolve }) => {
  event.locals.user = await loadUser(event.request);
  return resolve(event);
};
```

### `event.route`

<VersionNote since="0.10.0" message="event.route is new in 0.10.0." />

`event.route` is the pattern of the route that runs, exactly as you declared it in `routes`, such as `'/user/:id'`. It is the same for `/about` and `/about/`. What to check depends on what the check does:

- **To block an area, check both `event.route` and `event.url.pathname`**, and block when either one is inside it.
- **To let a request through, check `event.route` alone.** It is `null` when no route matched, so an unknown path stays blocked.

```ts
// file: src/handle.ts
import type { Handle } from 'mochi-framework';

const inAdmin = (path: string | null): boolean => path === '/admin' || !!path?.startsWith('/admin/');

export const adminOnly: Handle = async ({ event, resolve }) => {
  const isInside = inAdmin(event.route) || inAdmin(event.url.pathname);
  const isLogin = event.route === '/admin/login'; // public page inside the area
  if (isInside && !isLogin && !(await isAdmin(event.request))) {
    return new Response('Forbidden', { status: 403 });
  }
  return resolve(event);
};
```

<Callout type="danger">

**Neither value replaces the other in a check that blocks.** Each one alone misses requests:

- `event.url.pathname` can name a different route than the one that runs, for `:param` and `*` routes. Bun matches a route on the path as the client sent it, and `event.url` holds the path after URL normalization.
- `event.route` does not name the area when another route or your `fetch` answers a path under `/admin/`. An unknown path and a `POST` to a page without `actions` go to `fetch`, and a route `/:section/settings` also answers `/admin/settings`.

</Callout>

| Request                                                | `event.route`                                               |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| One of your routes                                     | The pattern you declared                                    |
| Server island                                          | `'/_mochi/island/:componentName'`, under your `assetPrefix` |
| Client asset, `fetch` fallback, 404 (no route matched) | `null`                                                      |

A server island runs on its own route, so a check on an area does not cover the islands of its pages. [Authorize inside the island](/docs/server-islands/#props).

For page and API routes, read the matched params from `getRequestContext().params` instead of parsing the pathname. The other kinds have no params in middleware, and assets, the fallback and 404s have no request context, so check `event.route` first:

```ts
if (event.route === '/user/:id' && getRequestContext().params.id !== event.locals.userId) {
  return new Response('Forbidden', { status: 403 });
}
```

#### When the pattern is not enough

A route that starts with a `:param` can serve an area that neither value names, because the param is taken from the path as the client sent it and then percent-decoded. If you have such a route, also check the param, which is the value your handler uses:

```ts
if (event.route?.startsWith('/:section/') && getRequestContext().params.section === 'admin' && !(await isAdmin(event.request))) {
  return new Response('Forbidden', { status: 403 });
}
```

In a `*` route the pattern does not identify the resource, and Bun gives the rest of the path no param. Decide per resource inside the handler, on the same value that selects the resource, and refuse a pathname outside the route's prefix:

```ts
'/files/*': Mochi.api(async ({ url, request }) => {
  if (!url.pathname.startsWith('/files/')) error(404);
  const key = url.pathname.slice('/files/'.length);
  if (!(await canRead(request, key))) error(403);
  return new Response(await storage.get(key));
}),
```

In the `fetch` fallback no route matched, so only the pathname is left. It is still percent-encoded: `/%61dmin` is not inside `/admin`, but a router or an upstream server behind your `fetch` may decode it. Decide inside `fetch`, on the value it dispatches on, or block the whole fallback with `event.kind === 'fallback'`. Do not block on `event.route === null`: client assets and 404s have no route either, so your pages would lose their JS and CSS.

### `event.kind`

<VersionNote since="0.10.0" message="Earlier versions skipped middleware for server-island fetches; the 'island' kind was added in 0.10.0." />

Every event carries a `kind` that describes what the framework is about to do with the request:

| Value        | When                                                                         |
| ------------ | ---------------------------------------------------------------------------- |
| `'page'`     | `Mochi.page` route (GET render or POST form action)                          |
| `'api'`      | `Mochi.api` route                                                            |
| `'island'`   | `mochi:defer` server-island fetch, sent with the page's cookies              |
| `'asset'`    | Framework static asset (`.js` / `.css` client bundle or the dev stats route) |
| `'fallback'` | Unmatched URL — passed to your `fetch` handler                               |
| `'error'`    | Unmatched URL with no `fetch` configured — framework renders a 404           |

`kind` is set once at construction. An error thrown during a `Mochi.page` render stays `kind: 'page'`.

Use it to opt out of per-request work for framework assets:

```ts
// file: src/handle.ts
import type { Handle } from 'mochi-framework';

export const auth: Handle = async ({ event, resolve }) => {
  if (event.kind === 'asset') return resolve(event);
  if (!event.request.headers.get('Authorization')) {
    return new Response('Unauthorized', { status: 401 });
  }
  return resolve(event);
};
```

Some requests never reach `handle`: `publicDir` files, `staticDirs` mounts, `Mochi.file` routes, WebSocket upgrades and SSE streams. Middleware cannot gate them or change their headers, so keep private files out of `publicDir`.

### `sequence`

Compose multiple handles into one with `sequence(...handlers)`. Handles run in order. The first handle's pre-processing runs first, and its post-processing runs last (nested-middleware semantics).

```ts
// file: src/index.ts
import { Mochi, sequence } from 'mochi-framework';
import { auth, logging, rateLimit } from './handle';

await Mochi.serve({
  handle: sequence(auth, logging, rateLimit),
  routes: {
    '/': Mochi.page('./src/Home.svelte'),
  },
});
```

### `resolve(event, opts)`

`resolve` accepts an options bag for post-processing the response:

- `transformPage({ html, done })` — rewrite the HTML body before it is sent. See [`transformPage`](/docs/transform-page/).
- `filterResponseHeaders(name, value)` — return `true` to keep a header, `false` to drop it.

```ts
// file: src/handle.ts
import type { Handle } from 'mochi-framework';

export const stripServerHeader: Handle = ({ event, resolve }) =>
  resolve(event, {
    filterResponseHeaders: (name) => name.toLowerCase() !== 'server',
  });
```

When composed with `sequence`, `transformPage` runs in **reverse** order (inner handle transforms first, outer wraps the result). `filterResponseHeaders` uses **first-defined-wins** — only the earliest handle's filter applies.

### `compress`

Built-in middleware factory for response compression. It negotiates gzip, zstd or deflate from the client's `Accept-Encoding`. Place it innermost in `sequence(...)` so it sees the body produced by the rest of the chain:

```ts
// file: src/index.ts
import { Mochi, sequence, compress } from 'mochi-framework';

await Mochi.serve({
  handle: sequence(auth, logging, compress()),
  routes,
});
```

Options:

- `methods` — the encodings the server is willing to use: `'gzip'`, `'zstd'`, `'deflate'`. Defaults to `['zstd', 'gzip']`. The client's `Accept-Encoding` picks the winner. The array order is only a tiebreak when the client expresses no preference.

```ts
sequence(auth, compress({ methods: ['gzip'] }));
sequence(auth, compress({ methods: ['zstd', 'gzip'] }));
```

Every encoding streams through one `CompressionStream`, so a chunked SSR response stays chunked and the client sees the first bytes before the handler has finished. Brotli is intentionally not offered — Bun's `CompressionStream("brotli")` is fixed at quality 11, far too slow for per-request SSR — so reach for `zstd` when you want brotli-class ratios without giving up streaming; a client that only accepts `br` is served uncompressed. Brotli returns once Bun's `CompressionStream` accepts a quality level. A `methods` entry this build does not support — `'brotli'`, carried over from an older config — is dropped with a warning at startup, leaving the remaining methods in play.

`compress()` is a no-op in development, because the debug bar must inject itself into the HTML after the response is built. In production it adds `Vary: Accept-Encoding` and compresses compressible content types (`text/*`, `application/json`, `application/javascript`, `application/xml`, and others). A response that already declares `Content-Encoding` passes through untouched. Static framework assets also flow through `handle`, so `compress()` covers them. Other body-touching middleware must branch on `event.kind === 'asset'` when it needs to skip framework bundles.

### `noCache`

Built-in middleware that defaults `Cache-Control: no-cache` on `page` and `api` responses. A route that sets its own `Cache-Control` is left untouched, so opt-in caching works per route.

```ts
// file: src/index.ts
import { Mochi, sequence, noCache, compress } from 'mochi-framework';

await Mochi.serve({
  handle: sequence(noCache, compress()),
  routes,
});
```

`island`, `asset`, `fallback`, and `error` events pass through unchanged. WebSocket upgrades and SSE streams never reach the middleware.

<SeeItInAction
demos={[{ href: "/demos/request-id/", title: "Request ID", hook: "How request IDs work — every request gets a UUID v7 on getRequestContext().requestId that rides every lifecycle event for correlation." }]}
/>
