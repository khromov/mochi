const MIN_BUN_VERSION = '1.4.0';
const MIN_SVELTE_VERSION = '5.55.1';

export function compareVersions(actual: string, required: string): boolean {
  // Strip any prerelease/build suffix (e.g. `1.4.0-canary.5`) before parsing —
  // otherwise `Number('14-canary')` is NaN, `NaN !== 0` is true, and `NaN > 0`
  // is false, which would reject an otherwise-valid canary runtime.
  const parse = (v: string): number[] => v.split('.').map((seg) => parseInt(seg, 10) || 0);
  const a = parse(actual);
  const r = parse(required);
  for (let i = 0; i < 3; i++) {
    const diff = (a[i] ?? 0) - (r[i] ?? 0);
    if (diff !== 0) {
      return diff > 0;
    }
  }
  return true;
}

let cached: Promise<{ svelteVersion: string }> | undefined;

export function checkEnvironment(): Promise<{ svelteVersion: string }> {
  return (cached ??= runCheck().catch((err) => {
    cached = undefined;
    throw err;
  }));
}

async function runCheck(): Promise<{ svelteVersion: string }> {
  if (typeof Bun === 'undefined') {
    throw new Error('Mochi requires the Bun runtime.');
  }

  if (!compareVersions(Bun.version, MIN_BUN_VERSION)) {
    throw new Error(`Mochi requires Bun ${MIN_BUN_VERSION} or higher (found ${Bun.version}).`);
  }

  let svelteVersion: string;
  try {
    // A literal specifier resolves from the framework's own location, the copy ComponentRegistry compiles with, and lets
    // the bundler embed the file, so a compiled binary needs no node_modules beside it.
    svelteVersion = (await import('svelte/package.json', { with: { type: 'json' } })).default.version;
  } catch {
    throw new Error(`Mochi requires Svelte ${MIN_SVELTE_VERSION} or higher. Is svelte installed in your project?`);
  }

  if (!compareVersions(svelteVersion, MIN_SVELTE_VERSION)) {
    throw new Error(`Mochi requires Svelte ${MIN_SVELTE_VERSION} or higher (found ${svelteVersion}).`);
  }

  return { svelteVersion };
}
