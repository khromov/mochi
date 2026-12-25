import { realpathSync } from 'node:fs';
import path from 'node:path';
import { logger } from './log';

// Every Windows cwd seen, as typed, mapped to the real path it moves to, or `null` where the process stays.
const realCwds = new Map<string, string | null>();

/**
 * The real path to move a Windows process to from `cwd`, or `null` to stay. A mapped drive resolves to its UNC share,
 * which `cmd.exe` can't start in, so the process stays on the drive letter.
 */
export function canonicalCwdTarget(cwd: string, real: string): string | null {
  if (real === cwd || (real.startsWith('\\\\') && !cwd.startsWith('\\\\'))) {
    return null;
  }
  return real;
}

function realCwd(cwd: string): string | null {
  let target = realCwds.get(cwd);
  if (target === undefined) {
    target = null;
    try {
      target = canonicalCwdTarget(cwd, realpathSync.native(cwd));
    } catch {
      // An unresolvable cwd leaves the process running from the path as typed.
    }
    realCwds.set(cwd, target);
  }
  return target;
}

// Windows keeps the cwd as typed (`c:\github\…`, a `subst` drive, a junction) while Bun resolves modules to the real path,
// which splits one file into two module identities: a missed metafile lookup, or a second copy of Svelte.
export function canonicalizeCwd(): void {
  if (process.platform !== 'win32') {
    return;
  }
  const cwd = process.cwd();
  const target = realCwd(cwd);
  if (target === null) {
    return;
  }
  try {
    process.chdir(target);
  } catch (err) {
    logger.warn(`Could not move the working directory ${cwd} to its real path ${target}: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  // A move that only changes case resolves every path the same; through a `subst` drive or a junction, `..` does not.
  if (target.toLowerCase() !== cwd.toLowerCase()) {
    logger.warn(`Moved the working directory from ${cwd} to its real path, ${target}, so relative paths now resolve from there. Start the app from ${target} to skip this move.`);
  }
}

/**
 * Rebase an absolute path resolved against a Windows cwd as typed onto the real path, so a path resolved before
 * `canonicalizeCwd()` moved the process matches one resolved after it.
 */
export function onRealCwd(p: string): string {
  if (process.platform !== 'win32') {
    return p;
  }
  realCwd(process.cwd());
  for (const [typed, real] of realCwds) {
    const rebased = real === null ? null : rebasePath(p, typed, real);
    if (rebased !== null) {
      return rebased;
    }
  }
  return p;
}

/** `p` moved from under the Windows directory `typed`, compared without case, to under `real`; `null` when outside it. */
export function rebasePath(p: string, typed: string, real: string): string | null {
  const lower = p.toLowerCase();
  const from = typed.toLowerCase();
  if (lower === from) {
    return real;
  }
  const prefix = from.endsWith('\\') ? from : `${from}\\`;
  return lower.startsWith(prefix) ? path.win32.join(real, p.slice(prefix.length)) : null;
}
