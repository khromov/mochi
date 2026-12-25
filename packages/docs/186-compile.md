---
title: 'Compiling to an executable'
slug: compile
description: 'Ship a Mochi app as one executable file with mochi-framework build --compile.'
---

<script>
  import Callout from './_components/Callout.svelte';
  import VersionNote from './_components/VersionNote.svelte';
</script>

## Compiling to an executable

<VersionNote since="0.10.0" message="build --compile ships in 0.10.0." />

`mochi-framework build --compile` builds your app, then compiles it into one executable. The file embeds the build, `public/`, `migrations/` and a file-based `htmlShell`, carries no Svelte compiler, and starts from an empty directory with no `node_modules`. It needs Bun 1.5 or newer:

```sh
bunx mochi-framework build --compile
PORT=3000 ./.mochi/server
```

Files your app reads at runtime are embedded when you list them in `build.compile.assets`. Read them, and anything under `public/`, through `appPath()`, which resolves to the embedded copy in a binary and to the working directory anywhere else. It works in `.svelte` files and Workers too:

```ts
// file: src/index.ts
import { readdirSync } from 'node:fs';
import { Mochi, appPath } from 'mochi-framework';

await Mochi.serve({
  build: { compile: { assets: ['src/posts'] } },
  routes: {
    '/blog/': Mochi.page('./src/Blog.svelte', {
      serverProps: () => ({ posts: readdirSync(appPath('src/posts')) }),
    }),
  },
});
```

The binary also answers `healthcheck`, for images that have no shell or `curl`. It requests your app's `/health` route over HTTP or HTTPS on `BUN_PORT`, `PORT`, `NODE_PORT` and the port the entry passed at build time, in that order, and exits `0` when the first port that answers returns a 2xx. Pass a path or a full URL to probe something else, e.g. `./server healthcheck /ready`.

On Windows the executable is `.mochi\server.exe`. In PowerShell:

```powershell
$env:PORT = 3000; .\.mochi\server.exe
.\.mochi\server.exe healthcheck
```

Windows Firewall asks about every new executable that listens on all interfaces; set `hostname: '127.0.0.1'` in `Mochi.serve()` for a local-only server that doesn't ask. The minimal template's server reads `HOST` and, when it is set, listens only on that address, e.g. `HOST=127.0.0.1`. Write `Worker` paths with forward slashes, since `--aot` can't follow `.\src\worker.ts` and warns that it may be missing. `appPath()` keys match case-sensitively on Linux and macOS; a Windows binary also finds a mis-cased key, and warns with the right casing.

| Flag                   | Default         | Description                                                                                                             |
| ---------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `--outfile <path>`     | `.mochi/server` | Where to write the executable; `.exe` is added for Windows targets unless the name already ends in `.exe`, in any case. |
| `--target <target>`    | this machine    | Cross-compile, e.g. `bun-linux-arm64`.                                                                                  |
| `--aot`                | off             | Compile to machine code with Bun's experimental ahead-of-time compiler. Builds for the host platform only.              |
| `--no-bytecode`        | bytecode on     | Embed JavaScript instead of bytecode.                                                                                   |
| `--no-trim`            | trim on         | Keep the Bun APIs the app never calls.                                                                                  |
| `--no-sourcemap`       | source map on   | Leave out the source map, which carries your source code.                                                               |
| `--asset <path>`       | —               | Embed another project file or directory; repeatable.                                                                    |
| `--exclude <features>` | —               | Leave `queues` (and cron) or `email` out of the binary.                                                                 |

`--exclude` drops bun-boss, or nodemailer and the CSS inliner, for a smaller binary. The build refuses to exclude a feature the entry configures, and `Mochi.email()` or `queue.add()` throw naming the flag.

Mochi's own [internal migrations](/docs/database-migrations/#how-migrations-work) are part of the binary, whatever `--exclude` says. With `storage`, it creates `mochi_cache`, `mochi_captcha_nonces` and the `mochi_rate_limit_*` tables at boot, before it applies the embedded `migrations/`. A `SqliteStorage`, `PostgresStorage`, `captcha.storage`, `rateLimit.storage` or `image.storage` that points at another database gets them on first use. Nothing extra needs to be embedded or shipped next to the binary.

<Callout type="warning">

A compiled binary has no Svelte compiler, so it serves only what `build --compile` built. It refuses to start in development mode, and rendering a component the build didn't reach (an email template outside `src/emails/`, say) throws. `process.env.NODE_ENV` reads `production`. Embedded files are read-only, so keep caches and databases in the working directory, and `staticDirs` are served from disk.

</Callout>

For a container, see the [distroless template](/docs/docker/#distroless-image-from-a-compiled-binary).

### Testing the binary against the server

`checkParity()` from `mochi-framework/parity` builds a copy of your app twice: once with `mochi-framework build`, and once as a binary. It starts the server and then the binary from an empty directory, sends both the same requests, and lists every answer that differs. It compares the status, `Content-Type`, `Cache-Control`, `Content-Disposition`, `Location`, `Content-Range`, the validator and the body. The server's origin, `signed-props` and `nonce` are masked first, because they change on every request.

```ts
// file: src/parity.test.ts
import { expect, test } from 'bun:test';
import { checkParity, embeddedValidator } from 'mochi-framework/parity';

test('the binary answers like the server', async () => {
  const { differences } = await checkParity({
    app: '.',
    modes: ['bytecode'],
    requests: [{ path: '/', follow: true }, { path: '/robots.txt' }],
  });
  expect(differences.bytecode).toEqual([embeddedValidator('/robots.txt')]);
}, 300_000);
```

`follow` also fetches the scripts, stylesheets, images and server islands that the page loads. A public file on disk has a `Last-Modified` validator. The same file embedded in the binary has a build-time `ETag` instead, so `embeddedValidator()` names that expected difference. The binary also sends `Content-Disposition: inline` with a public file that has no extension: use `untypedDisposition()` for that one.
