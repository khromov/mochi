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

A `Handle` is `async ({ event, resolve }) => Response`. `event` carries `{ request, url, route, params, server, locals, kind }`. `resolve(event)` invokes the next middleware or the final route handler and returns its `Response`.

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

<VersionNote since="0.10.0" message="event.route and event.params are new in 0.10.0." />

`event.route` is the route that answers the request, written the way you declared it, such as `'/user/:id'`. It is `null` when no route matched. `event.params` holds the values from the path, such as `{ id: '42' }`.

Use them when your middleware decides who may see a page. The path in the URL can point to a different page than the one that the visitor gets. Here is a request that does this:

| Your route       | `'/admin/*'`                                                            |
| ---------------- | ----------------------------------------------------------------------- |
| A client sends   | `GET /admin/../open`                                                    |
| This route runs  | `'/admin/*'`, so `event.route` is `'/admin/*'`                          |
| But the URL says | `event.url.pathname` is `'/open'`, because `..` means "go up one level" |

The check `event.url.pathname.startsWith('/admin/')` is false for this request, so it does not block anything. But the admin route runs, and the visitor gets the admin page.

This happens because the path is used twice. First, Bun picks the route, and it does not treat `..` in a special way. After that, `event.url` is created, and this step turns `/admin/../open` into `/open`.

You will not see this in normal use, because a browser turns the path into `/open` before it sends the request. But anyone can send such a request with a tool like curl. Every route with a `*` or a `:param` has this problem. For example, `GET /user/..` runs `'/user/:id'`, but the pathname is `/`. When a route without a `*` or a `:param` runs, such as `'/about'`, the pathname is always right.

#### What to check

**Check the same value that decides what the visitor gets.** If the route decides, check the route. If your code sends a file, check that file.

| You want to                                               | Check                                                                      |
| --------------------------------------------------------- | -------------------------------------------------------------------------- |
| Block an area such as `/admin`                            | `event.route` and `event.url.pathname`: block if either one is in the area |
| Let one page through                                      | `event.route`                                                              |
| Decide per item in `/user/:id`                            | `event.params.id`                                                          |
| Decide per file in `/files/*`                             | The file that you send, inside the route                                   |
| Decide in your own `fetch` function, or in a `'/*'` route | The value that your code uses to pick its answer, inside that code         |

Your own `fetch` function is the [`fetch` option](/docs/serve-options/) of `Mochi.serve()`. It answers the requests that no route matches.

#### Block an area

```ts
// file: src/handle.ts
import type { Handle } from 'mochi-framework';

function inAdmin(path: string | null): boolean {
  return path === '/admin' || !!path?.startsWith('/admin/');
}

export const adminOnly: Handle = async ({ event, resolve }) => {
  const isInside = inAdmin(event.route) || inAdmin(event.url.pathname);
  const isLogin = event.route === '/admin/login'; // open to everyone
  // isAdmin() is your own function.
  if (isInside && !isLogin && !(await isAdmin(event.request))) {
    return new Response('Forbidden', { status: 403 });
  }
  return resolve(event);
};
```

<Callout type="danger">

**This example does not cover everything under `/admin`.** Middleware never sees requests for `Mochi.sse`, `Mochi.ws` and `Mochi.file` routes, for files in `publicDir` and `staticDirs`, and for plain Bun routes. They stay open to everyone. See [what to do instead](#routes-that-middleware-does-not-see).

</Callout>

Each of the two checks in `isInside` catches a request that the other one misses:

- `event.route` catches `GET /admin/../open`, the request from above.
- `event.url.pathname` catches a path in the area that no admin route answers. For example, if you have no route for `/admin/old-page`, your own `fetch` function gets that request, and `event.route` is `null`.

The exception for the login page uses only `event.route`, because the pathname can be wrong here too: `GET /admin/users/../login` has the pathname `/admin/login`, but it runs `'/admin/*'` and gets an admin page.

Three more things need a check of their own:

- **A route that starts with a param**, such as `/:section/settings`. It answers `/admin/settings`, and the pathname check catches that. But `%61` is another way to write `a`, and for `GET /%61dmin/settings` the pathname is still `/%61dmin/settings`. Only `event.params.section` is `'admin'`, so add it to `isInside`:

  ```ts
  const isSection = event.params.section === 'admin';
  const isInside = isSection || inAdmin(event.route) || inAdmin(event.url.pathname);
  ```

- **Your own `fetch` function, or a `'/*'` route.** The pathname check can miss a page there in the same way, see [below](#decide-in-your-own-fetch-function).
- **The [server islands](/docs/server-islands/) on your admin pages.** The browser loads each island with a request of its own, to `/_mochi/island/…`, so the checks above do not cover it. [Check access inside the island](/docs/server-islands/#props).

#### Routes that middleware does not see

Check access inside these routes. `isAdmin()` is the same function as above:

```ts
const routes = {
  '/admin/events': Mochi.sse(async (stream, req) => {
    if (!(await isAdmin(req))) return stream.close(); // sends nothing
    stream.send('a new order');
  }),
  '/admin/live': Mochi.ws({
    async upgrade(req) {
      if (!(await isAdmin(req))) return false; // no connection
    },
    message(ws, text) {},
  }),
  '/admin/export': Mochi.file(async (req) => {
    if (!(await isAdmin(req))) error(403);
    return './private-files/export.csv';
  }),
};
```

Everyone can open a file in `publicDir` or `staticDirs`. Move a private file to another folder, and serve it with `Mochi.file`. Wrap a plain Bun route, such as `() => new Response('hi')`, in `Mochi.api()`. Then middleware sees it.

[Protection Mode](/docs/protection/) covers `Mochi.sse`, `Mochi.ws`, `Mochi.file` and `publicDir`, but not `staticDirs` and plain Bun routes. It only checks that the visitor uses a browser, not who the visitor is.

#### Decide per item

```ts
if (event.route === '/user/:id' && event.params.id !== event.locals.userId) {
  return new Response('Forbidden', { status: 403 });
}
```

The page gets the same `id` in its own `params`, so you always check the user that the page shows. For a route such as `/order/:id`, load the order by `event.params.id` and check who owns it.

#### Decide per file

A `*` route gives you no param for the part after `/files/`. Read that part from the path, and find the file first. Then check that file, and send that file:

```ts
const root = path.resolve('./private-files');

const routes = {
  '/files/*': Mochi.file(async (req) => {
    const name = new URL(req.url).pathname.replace('/files/', '');
    const file = path.resolve(root, name);
    if (!file.startsWith(root + path.sep)) error(404); // not in the folder
    if (!(await canRead(req, file))) error(403); // checks the same file...
    return file; // ...that the visitor gets
  }),
};
```

The pathname is safe to use here, because it also decides which file the visitor gets. `canRead()` is your own function. It checks the same `file` that is sent.

The `startsWith` line is not the access check. It only keeps the file inside your folder: `GET /files/../secret` and `GET /files//etc/passwd` both get a 404.

In a URL, `my file.txt` is written as `my%20file.txt`, so this example does not find it. If your files have such names, call `decodeURIComponent(name)` inside `path.resolve()`, so that the folder check still comes after it. It throws on a broken name such as `100%`, so catch that and answer 404.

#### Decide in your own `fetch` function

Put the check inside this function, on the value that it uses to pick its answer. Do the same in a `'/*'` route, because its name does not say which page it answers.

For these requests, middleware has only the pathname, and your code may read it in another way. For example, a client can write `/admin/old-page` as `/%61dmin/old-page`. A check for `/admin/` in middleware misses it, but your code may still answer with the old page.

To block everything that your `fetch` function answers, check [`event.kind`](#eventkind) `=== 'fallback'` in middleware. For a `'/*'` route, check `event.route === '/*'`. Do not check `event.route === null`, because it would also block the JS and CSS files of your pages. They have no route either.

#### All values

| Request                                            | `event.route`                                      | `event.params`                             |
| -------------------------------------------------- | -------------------------------------------------- | ------------------------------------------ |
| One of your routes                                 | As you declared it, also when the path ends in `/` | The values from the path, or `{}`          |
| A [server island](/docs/server-islands/)           | `'/_mochi/island/:componentName'`                  | `{ componentName: 'MemberList_ab12cd34' }` |
| A JS or CSS file, your own `fetch` function, a 404 | `null`                                             | `{}`                                       |

#### Pathname warning

<VersionNote since="0.10.0" message="The warning is new in 0.10.0." />

This check uses only the pathname:

```ts
// file: src/handle.ts
import type { Handle } from 'mochi-framework';

export const onlyPathname: Handle = async ({ event, resolve }) => {
  if (event.url.pathname.startsWith('/admin/')) {
    return new Response('Forbidden', { status: 403 });
  }
  return resolve(event);
};
```

In development, Mochi finds such a line and prints a warning:

```plaintext
[mochi] src/handle.ts:5 reads `url.pathname`, but never `event.route`, on the route '/admin/*'. The path in the URL can point to a different page than the one that the visitor gets. If this line blocks a page, check `event.route` first, then the pathname. If it does not, put this comment above the line: // mochi-ignore-pathname: <reason>. More: https://mochi.fast/docs/middleware/#pathname-warning
```

To fix it, see [Block an area](#block-an-area). Check `event.route` first, as the example there does. If the pathname comes first, your check can stop before it reads `event.route`, and you still see the warning.

If the line does not block anything, put this comment at the end of the line that the warning names, or directly above that line:

```ts
// mochi-ignore-pathname: only picks a theme
if (event.url.pathname.startsWith('/blog/')) event.locals.theme = 'serif';
```

You see the warning once per line, and only for a route with a `*` or a `:param`. After you change your middleware or this comment, restart the server. The same warning exists for `protect()` and `blockedMessage()` in [Protection Mode](/docs/protection/#choosing-what-to-protect). `logger: { level: 'error' }` turns off all warnings, and this one too.

**No warning does not mean that your check is safe.** Mochi does not see:

- What you do with `event.route`. If you only log it, or copy it with `{ ...event }`, there is no warning.
- A path that you take from `event.url.href`, from `event.request.url` or from your own URL class.
- A check in `node_modules`, in a route handler or in your own `fetch` function.
- A `pathname` in the parameters of an `async` handle, as in `async ({ event: { url: { pathname } } }) =>`. Read it inside the function instead.
- Which handle reads what, if you call `sequence()` inside another handle. Mochi then treats them as one handle.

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

Some requests never reach `handle`, so middleware cannot block them or change their headers: see [Routes that middleware does not see](#routes-that-middleware-does-not-see).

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
