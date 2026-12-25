import path from 'node:path';
import { allowsRange, fresh } from 'fresh';
import { parse as parseRange } from 'range-parser';
import { pinGlobal } from '../utils/globalState';
import { logger } from '../utils/log';
import { onRealCwd } from '../utils/canonicalCwd';
import type { MochiManifest } from '../types';
import type { SsrModule } from './registryCore';
import { EMBEDDED_APP } from './embeddedApp';

/**
 * The build artifacts `mochi-framework build --compile` embeds, handed over by the generated entry before the app's own
 * entry runs. Paths are out-dir-relative, matching the manifest. The app's own files travel separately, in
 * `embeddedApp.ts`, so a `Worker` sees them too.
 */
export interface StandaloneBuild {
  manifest: MochiManifest;
  ssrModules: Record<string, () => Promise<SsrModule>>;
  /** Client JS/CSS and the server-island script, inlined as strings. */
  text: Record<string, string>;
  /** Fonts, images and other binary artifacts, as embedded file paths. */
  files: Record<string, string>;
  /** `port` the entry passed to `Mochi.serve()` at build time; the healthcheck's fallback when `PORT` is unset. */
  port?: number;
}

type EmbeddedApp = NonNullable<typeof EMBEDDED_APP>;

// Not `build`: `bun compile` can't rule out this object being `Bun`, and a `.build` read on it keeps the bundler.
const state = pinGlobal<{
  current: StandaloneBuild | null;
  app: EmbeddedApp | null;
  windows: boolean;
  dirs: Set<string> | null;
  embedded: Set<string> | null;
  keys: Map<string, string> | null;
  folded: Map<string, string> | null;
  warned: Set<string>;
}>('__mochi_standalone_build__', () => ({
  current: null,
  app: EMBEDDED_APP,
  windows: process.platform === 'win32',
  dirs: null,
  embedded: null,
  keys: null,
  folded: null,
  warned: new Set(),
}));

export function registerStandaloneBuild(build: StandaloneBuild | null): void {
  state.current = build;
  state.embedded = null;
}

/** Stands in for the table `build --compile` writes into `embeddedApp.ts`, for tests; `windows` is the binary's platform. */
export function setEmbeddedApp(app: EmbeddedApp | null, windows = false): void {
  state.app = app;
  state.windows = windows;
  state.dirs = null;
  state.embedded = null;
  state.keys = null;
  state.folded = null;
  state.warned.clear();
}

/** The embedded build when this process is a binary from `mochi-framework build --compile`, else `null`. */
export function getStandaloneBuild(): StandaloneBuild | null {
  return state.current;
}

function toKey(relPath: string): string {
  let key = path.posix.normalize(relPath.replaceAll('\\', '/'));
  while (key.endsWith('/')) {
    key = key.slice(0, -1);
  }
  return key;
}

/** One spelling per embedded path: Bun hands out `B:/~BUN/root/…` on Windows, where `path` turns it into backslashes. */
function lookupKey(filePath: string): string {
  const key = path.posix.normalize(filePath.replaceAll('\\', '/'));
  return state.windows ? key.toLowerCase() : key;
}

/** The `htmlShell` file the binary embeds, whatever path the running entry spells it with; `null` outside a binary. */
export function embeddedShellPath(): string | null {
  const app = (state.app ??= EMBEDDED_APP);
  return app?.shell ? appPath(app.shell) : null;
}

/** The build-time ETag of an embedded app file, for conditional requests Bun doesn't answer for embedded files. */
export function embeddedEtag(filePath: string): string | undefined {
  const key = embeddedAppKey(filePath);
  return key === null ? undefined : state.app!.etags?.[state.app!.files[key]!];
}

/** Whether `filePath` is one the binary embeds, which Bun serves without Range support. */
export function isEmbeddedFile(filePath: string): boolean {
  state.app ??= EMBEDDED_APP;
  if (!state.current && !state.app) {
    return false;
  }
  state.embedded ??= new Set([...Object.values(state.current?.files ?? {}), ...Object.values(state.app?.files ?? {})].map(lookupKey));
  return state.embedded.has(lookupKey(filePath));
}

/** URL path → embedded file for the `publicDir` the build embedded, or `null` when the build left it on disk. */
export function embeddedPublicFiles(publicDir: string): Map<string, string> | null {
  const app = (state.app ??= EMBEDDED_APP);
  if (!app?.public || app.publicDir === null) {
    return null;
  }
  if (!path.isAbsolute(publicDir) && toKey(publicDir) !== app.publicDir) {
    logger.warn(`Mochi.serve({ publicDir: ${JSON.stringify(publicDir)} }) differs from the "${app.publicDir}" this binary embedded; serving the embedded one.`);
  }
  return new Map(Object.entries(app.public).map(([urlPath, rel]) => [urlPath, app.files[rel]!]));
}

/** The folder Bun mounts the project under inside a compiled binary, as `import.meta.dir` reports it. */
export function binaryRoot(windows: boolean): string {
  return windows ? 'B:\\~BUN\\root' : '/$bunfs/root';
}

/**
 * Resolve a source path the app passes in, such as a component built from `import.meta.dir`. Inside a binary a path
 * under the embedded project resolves against the working directory, where the manifest and on-disk files are keyed.
 */
export function sourcePath(p: string): string {
  const abs = onRealCwd(path.resolve(p));
  const root = binaryRoot(process.platform === 'win32');
  if (!state.current || !abs.startsWith(root + path.sep)) {
    return abs;
  }
  const rel = path.relative(root, abs);
  // `--aot` mounts a module from another Windows drive at `B:\~BUN\root\C:\…`, and the manifest keys it at that path.
  return path.isAbsolute(rel) ? abs : path.resolve(rel);
}

/** The project-relative path of a file the binary embeds for the app, or `null` for any other path. */
export function embeddedAppKey(filePath: string): string | null {
  const app = (state.app ??= EMBEDDED_APP);
  if (!app) {
    return null;
  }
  state.keys ??= new Map(Object.entries(app.files).map(([rel, embedded]) => [lookupKey(embedded), rel]));
  return state.keys.get(lookupKey(filePath)) ?? null;
}

/**
 * Resolve a project-relative path the app reads at runtime. In a compiled binary it points at the embedded copy when
 * the build embedded that file or directory (see `build.compile.assets`); anywhere else, and for paths the build left
 * out, it resolves against the working directory, as a plain relative path would.
 */
export function appPath(relPath: string): string {
  // A component's SSR bundle carries its own copy of this module, built before the binary swapped the table in, so
  // whichever copy pinned the state first may have left it empty.
  const app = (state.app ??= EMBEDDED_APP);
  if (!app || path.isAbsolute(relPath)) {
    return path.resolve(relPath);
  }
  const key = toKey(relPath);
  const embedded = embeddedPath(app, key) ?? (state.windows ? caseInsensitiveEmbeddedPath(app, key) : null);
  if (embedded === null) {
    return path.resolve(relPath);
  }
  // The form `path.resolve()` and `import.meta.dir` produce on Windows, so the result compares equal to theirs.
  return state.windows ? path.win32.normalize(embedded) : embedded;
}

function embeddedPath(app: EmbeddedApp, key: string): string | null {
  if (Object.hasOwn(app.files, key)) {
    return app.files[key]!;
  }
  state.dirs ??= embeddedDirs(app.files);
  const anchor = state.dirs.has(key) ? Object.entries(app.files).find(([rel]) => rel.startsWith(`${key}/`)) : undefined;
  if (!anchor) {
    return null;
  }
  const [rel, embedded] = anchor;
  // Climbed by segment, not by length: an embedded file without an extension gains a trailing dot.
  let dir = embedded;
  for (let depth = rel.split('/').length - key.split('/').length; depth > 0; depth--) {
    dir = path.dirname(dir);
  }
  return dir;
}

/** Windows finds `SRC/Note.txt` on disk as `src/note.txt`, so its binary does too rather than failing only there. */
function caseInsensitiveEmbeddedPath(app: EmbeddedApp, key: string): string | null {
  state.dirs ??= embeddedDirs(app.files);
  state.folded ??= new Map([...Object.keys(app.files), ...state.dirs].map((rel) => [rel.toLowerCase(), rel]));
  const actual = state.folded.get(key.toLowerCase());
  if (actual === undefined) {
    return null;
  }
  if (!state.warned.has(key)) {
    state.warned.add(key);
    logger.warn(`appPath(${JSON.stringify(key)}) matched the embedded "${actual}" only by ignoring case; spell it "${actual}", which Linux and macOS require.`);
  }
  return embeddedPath(app, actual);
}

function embeddedDirs(files: Readonly<Record<string, string>>): Set<string> {
  const dirs = new Set<string>();
  for (const rel of Object.keys(files)) {
    let dir = path.posix.dirname(rel);
    while (dir !== '.' && !dirs.has(dir)) {
      dirs.add(dir);
      dir = path.posix.dirname(dir);
    }
  }
  return dirs;
}

/** A `Response` for an embedded file, which Bun serves whole: this adds single-range and conditional requests. */
export function embeddedFileResponse(req: Request, file: Blob, headers: Record<string, string>): Response {
  const size = file.size;
  const base: Record<string, string> = { ...headers, 'Accept-Ranges': 'bytes' };
  // Bun names an octet-stream download after the embedded file, which for a file without an extension ends in a dot.
  if (base['Content-Type'] === 'application/octet-stream' && !('Content-Disposition' in base)) {
    base['Content-Disposition'] = 'inline';
  }
  const readable = req.method === 'GET' || req.method === 'HEAD';
  const conditions = { 'if-none-match': req.headers.get('If-None-Match'), 'if-range': req.headers.get('If-Range') };
  const validators = { getHeader: (name: string) => (name === 'etag' ? headers['ETag'] : undefined) };
  if (readable && fresh(conditions, validators)) {
    return new Response(null, { status: 304, headers: base });
  }
  const header = readable ? req.headers.get('Range') : null;
  if (!header || !allowsRange(conditions, validators)) {
    return new Response(file, { headers: base });
  }
  const parsed = parseRange(size, header);
  // A suffix range of an empty file is satisfiable yet empty, so it gets the whole file, as Bun serves one from disk.
  if (parsed.type !== 'bytes' || parsed.code & 1 || parsed.ranges.length > 1 || (parsed.ranges.length === 0 && !(parsed.code & 2))) {
    return new Response(file, { headers: base });
  }
  if (parsed.ranges.length === 0) {
    return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
  }
  const { start, end } = parsed.ranges[0]!;
  return new Response(file.slice(start, end + 1), { status: 206, headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${size}` } });
}

/**
 * Exit code for `<binary> healthcheck [path|url]`: 0 when the server answers 2xx, since distroless images have no
 * `curl`. A path is tried over HTTP and HTTPS on each port the server may have taken, in Bun's order.
 */
export async function runHealthcheck(target: string | undefined, buildPort: number | undefined): Promise<number> {
  const ports = [...new Set([process.env.BUN_PORT, process.env.PORT, process.env.NODE_PORT, buildPort === undefined ? undefined : String(buildPort)].filter(Boolean))];
  const urls =
    target && URL.canParse(target)
      ? [target]
      : (ports.length > 0 ? ports : ['3000']).flatMap((port) => ['http', 'https'].map((scheme) => `${scheme}://127.0.0.1:${port}${target ?? '/health'}`));
  for (const url of urls) {
    let res: Response;
    try {
      // The server's certificate names its public host, never 127.0.0.1.
      res = await fetch(url, { signal: AbortSignal.timeout(5_000), redirect: 'manual', tls: { rejectUnauthorized: false } });
    } catch {
      // Nothing listening on this port, or it speaks the other scheme; try the next.
      continue;
    }
    // The first port that answers is the server's, so another process on a later one can't mask its failure.
    return res.status >= 200 && res.status < 300 ? 0 : 1;
  }
  return 1;
}

/** Entry point of a compiled binary: registers the embedded build, then runs the healthcheck or boots the app. */
export async function runStandalone(build: StandaloneBuild, loadApp: () => Promise<unknown>): Promise<void> {
  // The build folds only literal `process.env.NODE_ENV` reads, so code that reads the env object must see it too.
  Object.assign(process.env, { NODE_ENV: 'production' });
  registerStandaloneBuild(build);
  if (process.argv[2] === 'healthcheck') {
    process.exit(await runHealthcheck(process.argv[3], build.port));
  }
  await loadApp();
}
