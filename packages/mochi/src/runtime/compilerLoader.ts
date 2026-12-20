// `build --compile` defines `MOCHI_STANDALONE`, which drops each guarded `import()` below from the binary; the guard sits
// in the function holding the `import()` because Bun folds a define only where it is read.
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
