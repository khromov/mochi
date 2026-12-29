/**
 * Runs svelte-shaker for mochi-framework, which captures the component graph from its own Bun builds and compiles what
 * comes back. mochi-framework imports this package dynamically, so only `mochi-framework build` with `optimize` loads it.
 *
 * The dependency range ends below the next minor: svelte-shaker is pre-1.0, so its minors can break the API. A failing
 * shake only makes the build fall back to the original sources, so verify a bump with this package's tests, which assert
 * the "slimmed N of M" line of a real build.
 */
import { shake } from 'svelte-shaker';
import type { SvelteShakerBackend } from 'mochi-framework';

// Resolved relative to this file rather than the app's cwd, so a nested install reports the engine it will actually run.
const enginePackage = (await Bun.file(Bun.resolveSync('svelte-shaker/package.json', import.meta.dir)).json()) as { version: string };

export const svelteShakerBackend: SvelteShakerBackend = {
  name: 'svelte-shaker',
  version: enginePackage.version,
  shake: async ({ modules, preserve }) => (await shake({ modules }, { preserve })).files,
};

export default svelteShakerBackend;
