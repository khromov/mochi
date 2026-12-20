import { realpathSync } from 'node:fs';

// Windows keeps the cwd as typed (`c:\github\…`, a `subst` drive) while Bun resolves modules to the real path, which
// splits one file into two module identities: a missed metafile lookup, or a second copy of Svelte.
export function canonicalizeCwd(): void {
  if (process.platform !== 'win32' || process.env.MOCHI_PROBE_KEEP_CWD) {
    return;
  }
  try {
    const canonical = realpathSync.native(process.cwd());
    if (canonical !== process.cwd()) {
      process.chdir(canonical);
    }
  } catch {
    // An unresolvable cwd leaves the process running from the path as typed.
  }
}
