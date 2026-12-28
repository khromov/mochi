---
title: 'Svelte Shaker optimization'
slug: svelte-shaker
description: 'Optimize and slim .svelte sources before compilation with the whole-program svelte-shaker optimizer.'
---

<script>
  import Callout from './_components/Callout.svelte';
  import VersionNote from './_components/VersionNote.svelte';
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

Shaking runs in **production only**. It is a whole-program pass — folding in one component can change when an unrelated component's call site changes — so it cannot be reused per file across hot reloads. In development the flag is ignored and components compile from their original source.

</Callout>

### Excluding components

If the shaker mis-transforms a component or you hit build-time errors, pass `{ exclude }` with cwd-relative globs to compile those files from their original source. The props of an excluded component stay as written, and so do the props of the components it renders.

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

`slimmed N of M` reports how many components the shaker changed versus how many your app uses.

### Scope

<VersionNote since="0.10.0" message="Earlier versions scan the .svelte files in ./src, and can remove markup that a .ts file or a markdown page needs." />

The shaker sees every component your app uses: under `./src`, in a package, in markdown, or mounted from a `.ts` file. To find them, Mochi bundles the app once before the real build, so a build with `optimize` takes longer.

Some components get props that no call site shows. Their props stay as written, and the components they render are still slimmed:

- pages, the error page, the protection page, and email templates
- islands: `mochi:hydrate*`, `mochi:defer*`, and `mochi:clientOnly*`
- a component you pass around as a value, such as `mount(Widget)`

If the add-on is missing or too old, or shaking fails, Mochi logs a warning and builds from the original source.
