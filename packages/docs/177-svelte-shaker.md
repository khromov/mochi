---
title: 'Svelte Shaker optimization'
slug: svelte-shaker
description: 'Optimize and slim .svelte sources before compilation with the whole-program svelte-shaker optimizer.'
---

<script>
  import Callout from './_components/Callout.svelte';
</script>

## Svelte Shaker

[svelte-shaker](https://github.com/baseballyama/svelte-shaker) is a whole-program optimizer that slims `.svelte` **source** before the Svelte compiler runs. It folds props that never vary, removes the dead branches that folding opens up, and narrows unused CSS. The result is less generated code per component and smaller bundles.

It is opt-in and ships as a separate package, so apps that do not use it never install the engine. Add it:

```sh
bun add -d @mochi-framework/svelte-shaker
```

Then enable it with `optimize: true` on `Mochi.serve()`:

```ts
// src/index.ts
await Mochi.serve({
  port: 3000,
  optimize: true,
  routes: {
    '/': Mochi.page('./src/Home.svelte'),
  },
});
```

<Callout type="info">

Shaking runs in **`mochi-framework build` only**. It is a whole-program pass — folding in one component can change when an unrelated component's call site changes — so it cannot be reused per file across hot reloads. A development server, and a production server without a prebuilt manifest, compile components from their original source.

</Callout>

### Excluding components

If the shaker mis-transforms a component or you hit build-time errors, pass `{ exclude }` with cwd-relative globs to compile those files from their original source. Excluding is safe: the components an excluded file uses keep every prop, because its own call sites stay as written.

```ts
await Mochi.serve({
  optimize: {
    enabled: true,
    exclude: ['src/components/ThemeToggle.svelte', 'src/legacy/**'],
  },
  routes: {
    '/': Mochi.page('./src/Home.svelte'),
  },
});
```

<Callout type="warning">

The svelte-shaker package supports Svelte 5 Runes syntax only, not Svelte 4 legacy syntax.

</Callout>

### Disabling temporarily

Pass `enabled: false` inside the options object to skip shaking while keeping the rest of your config visible:

```ts
await Mochi.serve({
  optimize: {
    enabled: false,
    exclude: ['src/components/ThemeToggle.svelte'],
  },
  routes: {
    '/': Mochi.page('./src/Home.svelte'),
  },
});
```

This equals `optimize: false` but preserves the options so you can re-enable with one toggle.

### Size report

When shaking runs, Mochi logs a per-component before→after source-byte breakdown:

```
svelte-shaker: slimmed 15 of 86 component(s), 1 excluded
svelte-shaker: source size before → after
  src/components/Sidebar.svelte   3.21 kB → 2.74 kB  (-14.6%)
  …
  total (15 changed)              48.9 kB → 41.2 kB  (-15.7%)
```

`slimmed N of M` reports how many components the shaker changed versus the total in the app, including those from packages and from Mochi.

### How it decides

Prop folding is sound only when every use of a component is known. Mochi therefore bundles the app once before the real build, server and client, and hands the shaker the module graph Bun reports. That covers uses that no `.svelte` file shows:

- `mount(Widget, { target, props })` in a `.ts` module
- components used from `.md` / `.svx` files
- markup that a `compile:preprocessors` filter emits
- components from packages

The props of an island stay as written, because an island can also be rendered outside the page that uses it. The components inside it are slimmed as usual.

The extra pass adds to the build time. Its compiled components are reused, so an unchanged one is compiled once.

Whenever the graph leaves a doubt — for example, a preprocessor that returns different source for `server` and `client` — or the shaker fails, Mochi logs a warning and builds from the original source. If the real build then uses a component where the first one did not, the build fails, because the shaken output could be wrong.
