
/**
 * Lazy doors into the compile-time half of the framework. `mochi-framework build --compile` defines the global
 * `MOCHI_STANDALONE` as `true`, so each guarded `import()` below is dead code the bundler drops, and the binary carries
 * no Svelte compiler, `Bun.build`, dev watcher or font subsetter. The guard has to sit in the function that holds the
 * `import()`, since Bun folds a define only at the site that reads it. Outside a binary the identifier is undeclared,
 * which `typeof` reads safely, so no environment variable can switch these paths off by accident.
 */
declare const MOCHI_STANDALONE: true | undefined;

function unavailable(what: string): never {
  throw new Error(`${what} is not part of a compiled binary. Run the app with \`bun\` for development, or rebuild with \`mochi-framework build --compile\`.`);
}

export function loadCompiler(): Promise<typeof import('../compiler/ComponentRegistry')> {
  if (typeof MOCHI_STANDALONE === 'undefined') {
    return import('../compiler/ComponentRegistry');
  }
  return unavailable('The Svelte compiler');
}

export function loadSvelteConfigModule(): Promise<typeof import('../compiler/svelteConfig')> {
  if (typeof MOCHI_STANDALONE === 'undefined') {
    return import('../compiler/svelteConfig');
  }
  return unavailable('svelte.config.js loading');
}

export function loadInlineScriptBuilder(): Promise<typeof import('../compiler/buildInlineWebComponent')> {
  if (typeof MOCHI_STANDALONE === 'undefined') {
    return import('../compiler/buildInlineWebComponent');
  }
  return unavailable('Bundling an inline script');
}

export function loadDevWatcher(): Promise<typeof import('../dev/devWatcher')> {
  if (typeof MOCHI_STANDALONE === 'undefined') {
    return import('../dev/devWatcher');
  }
  return unavailable('The dev watcher');
}
