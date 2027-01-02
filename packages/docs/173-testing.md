---
title: 'Testing'
slug: testing
ogTitle: 'Testing a Mochi app'
description: 'Unit-test with bun:test, run full-app tests in isolated processes with the runTests helper, and fuzz the browser side with Bombadil.'
---

<script>
  import Callout from './_components/Callout.svelte';
</script>

## Testing

<Callout type="warning">

Testing support is **experimental**. The `bun test` runner works well for plain unit tests today. The full-app helper below is new, and its API may change.

</Callout>

### Unit tests

Test pure functions, stores, and any non-server logic directly with [`bun test`](https://bun.sh/docs/cli/test) — no Mochi-specific setup:

```ts
// src/lib/slugify.test.ts
import { expect, test } from 'bun:test';
import { slugify } from './slugify';

test('lowercases and dasherizes', () => {
  expect(slugify('Hello World')).toBe('hello-world');
});
```

```sh
bun test
```

### Full-app tests

A test that boots a real server with `Mochi.serve()` must run **one file per process**. `Mochi.serve()` allows one instance per process, so two server-booting test files in the same `bun test` run throw `Mochi.serve() has already been called.`

`runTests` solves this. It globs `src/**/*.test.ts` and runs each file in its own `bun test` process, parallelised across CPU cores. Add a small script:

```ts
// scripts/run-tests.ts
#!/usr/bin/env bun
import { runTests } from 'mochi-framework';

await runTests();
```

Point your `test` script at it:

```json
// package.json
{
  "scripts": {
    "test": "bun scripts/run-tests.ts"
  }
}
```

Each file gets a fresh process, so every test can call `Mochi.serve({ port: 0 })` without colliding:

```ts
// src/routes.test.ts
import { afterAll, beforeAll, expect, test } from 'bun:test';
import type { Server } from 'bun';
import { Mochi } from 'mochi-framework';
import { routes } from './routes';

let server: Server;

beforeAll(async () => {
  server = await Mochi.serve({ port: 0, logger: { enabled: false }, routes });
});

afterAll(() => server.stop(true));

test('GET / renders', async () => {
  const res = await fetch(`http://localhost:${server.port}/`);
  expect(res.status).toBe(200);
});
```

#### Options

`runTests(options?)` accepts:

- **`dir`** — package root to scan and run tests from. Defaults to the current working directory.
- **`sequential`** — files (relative to `dir`) that must run on their own, after the parallel batch, for tests that cannot share machine state:

```ts
await runTests({ sequential: ['src/liveReload.test.ts'] });
```

`runTests` reprints a recap at the end — every failed file, the failing test names, and their error output — and exits with code `1` if any file failed.

### Browser fuzzing

The tests above check the cases you thought of. [Bombadil](https://antithesishq.github.io/bombadil/) drives a real Chromium through random clicks, typing, reloads and resizes, and after every step checks properties you state about the page. It reaches what a `fetch` cannot: hydration, island state, layout.

<Callout type="info">

Bombadil ships binaries for Linux and Apple-silicon macOS. There is no Windows build.

</Callout>

```sh
bun add --development @antithesishq/bombadil
```

A specification is a TypeScript module that exports properties and action generators. This one is for the todo app that `create-mochi` scaffolds:

```ts
// fuzz/todo.ts
import { always, eventually, next, now } from '@antithesishq/bombadil';
import { extract } from '@antithesishq/bombadil/browser';
import { lastAction } from '@antithesishq/bombadil/browser/defaults/actions';

// Random actions, plus: no uncaught exception, no console.error, no page response of 400 or above.
export * from '@antithesishq/bombadil/browser/defaults';

const todo = extract(({ document, window }) => {
  const left = document
    .querySelector('.todo-app header > span')
    ?.textContent?.trim()
    .match(/^(\d+) left$/);
  // The server renders "Loading…" here, so a match means the island has hydrated.
  if (!left) {
    return null;
  }
  const stored = JSON.parse(window.localStorage.getItem('mochi-todo') ?? '[]') as { done: boolean }[];
  return { left: Number(left[1]), stored: stored.length, storedLeft: stored.filter((item) => !item.done).length };
});

// An invariant: the count on screen is the count that was saved.
export const storageMatchesScreen = always(() => !todo.current || todo.current.storedLeft === todo.current.left);

// A guarantee: after a reload, the saved tasks come back.
export const tasksSurviveReload = always(() => {
  const before = todo.current?.stored;
  return now(() => before !== undefined)
    .and(next(() => lastAction.current === 'Reload'))
    .implies(next(eventually(() => todo.current?.stored === before).within(10, 'seconds')));
});
```

Build and start the app, then point Bombadil at it:

```sh
bunx bombadil browser test --headless --time-limit 1m http://localhost:3334/todo/ fuzz/todo.ts
```

Exit code `2` means a property was violated. The command prints how to replay the run in `bombadil browser inspect`.

- **Fuzz a production build.** In development the debug bar sits over the page and takes a large share of the clicks.
- **Replace a default property where a page breaks it on purpose.** A route that answers `error(404)`, or an action that returns `fail(400)` to a plain form, fails `noHttpErrorCodes`. Export the other defaults by name and write your own check for that page.
- **Run it on a schedule, not as a merge gate.** Runs are random and cannot be seeded, and a replay does not always reproduce. Turn each finding into a regular test.

Mochi fuzzes its own sites this way. See [`packages/fuzz`](https://github.com/khromov/mochi/tree/main/packages/fuzz) for specs covering islands, `enhance` forms and the captcha.

### Bun workspaces: use the hoisted linker

<Callout type="warning">

In Bun **workspaces**, `bun install` defaults to the isolated linker. Combined with `bun test`, this trips a Bun bug: a second `Bun.build()` in the test process fails with `EISDIR reading file` on a dependency inside `node_modules/.bun`. Pin the hoisted linker in your workspace root `bunfig.toml`:

```toml
# bunfig.toml
[install]
linker = "hoisted"
```

Then delete `node_modules` and reinstall. Single-package apps — including everything scaffolded by `create-mochi` — install hoisted by default and are unaffected.

</Callout>
