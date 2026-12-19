/**
 * Lazy doors into the compile-time half of the framework. `mochi-framework build --compile` defines
 * `process.env.MOCHI_STANDALONE` as `"1"`, so each guarded `import()` below is dead code the bundler drops, and the
 * binary carries no Svelte compiler, `Bun.build`, dev watcher or font subsetter. The guard has to sit in the function
 * that holds the `import()`: Bun folds a define only at the site that reads it.
 */

function unavailable(what: string): never {
  throw new Error(`${what} is not part of a compiled binary. Run the app with \`bun\` for development, or rebuild with \`mochi-framework build --compile\`.`);
}

export function loadCompiler(): Promise<typeof import('../compiler/ComponentRegistry')> {
  if (process.env.MOCHI_STANDALONE !== '1') {
    return import('../compiler/ComponentRegistry');
  }
  return unavailable('The Svelte compiler');
}

export function loadSvelteConfigModule(): Promise<typeof import('../compiler/svelteConfig')> {
  if (process.env.MOCHI_STANDALONE !== '1') {
    return import('../compiler/svelteConfig');
  }
  return unavailable('svelte.config.js loading');
}

export function loadInlineScriptBuilder(): Promise<typeof import('../compiler/buildInlineWebComponent')> {
  if (process.env.MOCHI_STANDALONE !== '1') {
    return import('../compiler/buildInlineWebComponent');
  }
  return unavailable('Bundling an inline script');
}

export function loadDevWatcher(): Promise<typeof import('../dev/devWatcher')> {
  if (process.env.MOCHI_STANDALONE !== '1') {
    return import('../dev/devWatcher');
  }
  return unavailable('The dev watcher');
}
