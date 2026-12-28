/**
 * Adapts svelte-shaker's `shake()` to Mochi. mochi-framework builds the module graph, because only its own `Bun.build` knows
 * how the app links; this package owns the engine and its version range.
 *
 * `^0.20.0`, because 0.20.0 is the first release with `shake()` and any minor of a pre-1.0 package may change it; an import
 * that fails leaves every app unshaken with only a warning. Verify a bump with `build.isolated.test.ts`.
 *
 * mochi-framework imports this package dynamically, so only production builds load it.
 */
import { shake } from 'svelte-shaker';
import type { SvelteShakerBackend } from 'mochi-framework';

// Resolved relative to this file rather than the app's cwd, so a nested install reports the engine it will actually run.
const enginePackage = (await Bun.file(Bun.resolveSync('svelte-shaker/package.json', import.meta.dir)).json()) as { version: string };

export const svelteShakerBackend: SvelteShakerBackend = {
  name: 'svelte-shaker',
  version: enginePackage.version,
  async shakeModules(modules) {
    const { files } = await shake({ modules });
    return new Map(Object.entries(files));
  },
};

export default svelteShakerBackend;
