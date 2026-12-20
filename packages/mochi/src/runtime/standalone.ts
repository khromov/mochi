import path from 'node:path';
import { parse as parseRange } from 'range-parser';
import { pinGlobal } from '../utils/globalState';
import { logger } from '../utils/log';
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
const state = pinGlobal<{ current: StandaloneBuild | null; app: EmbeddedApp | null; dirs: Set<string> | null; embedded: Set<string> | null }>('__mochi_standalone_build__', () => ({
  current: null,
  app: EMBEDDED_APP,
  dirs: null,
  embedded: null,
}));

export function registerStandaloneBuild(build: StandaloneBuild | null): void {
  state.current = build;
  state.embedded = null;
}

/** Stands in for the table `build --compile` writes into `embeddedApp.ts`, for tests. */
export function setEmbeddedApp(app: EmbeddedApp | null): void {
  state.app = app;
  state.dirs = null;
  state.embedded = null;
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

/** The `htmlShell` file the binary embeds, whatever path the running entry spells it with; `null` outside a binary. */
export function embeddedShellPath(): string | null {
  const app = (state.app ??= EMBEDDED_APP);
  return app?.shell ? appPath(app.shell) : null;
}

/** The build-time ETag of an embedded app file, for conditional requests Bun doesn't answer for embedded files. */
export function embeddedEtag(filePath: string): string | undefined {
  state.app ??= EMBEDDED_APP;
  return state.app?.etags?.[filePath];
}

/** Whether `filePath` is one the binary embeds, which Bun serves without Range support. */
export function isEmbeddedFile(filePath: string): boolean {
  state.app ??= EMBEDDED_APP;
  if (!state.current && !state.app) {
    return false;
  }
  state.embedded ??= new Set([...Object.values(state.current?.files ?? {}), ...Object.values(state.app?.files ?? {})]);
  return state.embedded.has(filePath);
}

/**
 * URL path → embedded file for the `publicDir` the build embedded, or `null` when the build left it on disk. The build
 * read the same `Mochi.serve()` call, so its directory wins over the runtime spelling, which an absolute path built
 * from `import.meta.dir` changes inside a binary.
 */
export function embeddedPublicFiles(publicDir: string): Map<string, string> | null {
  const app = (state.app ??= EMBEDDED_APP);
  if (!app || app.publicDir === null) {
    return null;
  }
  const dir = app.publicDir;
  if (!path.isAbsolute(publicDir) && toKey(publicDir) !== dir) {
    logger.warn(`Mochi.serve({ publicDir: ${JSON.stringify(publicDir)} }) differs from the "${dir}" this binary embedded; serving the embedded one.`);
  }
  const files = new Map<string, string>();
  for (const [rel, embedded] of Object.entries(app.files)) {
    if (rel.startsWith(`${dir}/`)) {
      files.set(rel.slice(dir.length), embedded);
    }
  }
  return files;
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
  const file = app.files[key];
  if (file !== undefined) {
    return file;
  }
  state.dirs ??= embeddedDirs(app.files);
  const anchor = state.dirs.has(key) ? Object.entries(app.files).find(([rel]) => rel.startsWith(`${key}/`)) : undefined;
  if (anchor) {
    const [rel, embedded] = anchor;
    // Climbed by segment, not by length: an embedded file without an extension gains a trailing dot.
    let dir = embedded;
    for (let depth = rel.split('/').length - key.split('/').length; depth > 0; depth--) {
      dir = path.dirname(dir);
    }
    return dir;
  }
  return path.resolve(relPath);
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

/**
 * A `Response` for a file embedded in the binary. Bun answers Range and conditional requests for files on disk, but
 * serves embedded ones whole, which breaks media seeking (Safari refuses to play a video it can't range-request). This
 * answers a single byte range, and an `If-None-Match` or `If-Range` against the `ETag` in `headers`; anything else
 * gets the whole file, as RFC 9110 allows.
 */
export function embeddedFileResponse(req: Request, file: Blob, headers: Record<string, string>): Response {
  const size = file.size;
  const etag = headers['ETag'];
  const base: Record<string, string> = { ...headers, 'Accept-Ranges': 'bytes' };
  // Bun names an octet-stream download after the embedded file, which for a file without an extension ends in a dot.
  if (base['Content-Type'] === 'application/octet-stream' && !('Content-Disposition' in base)) {
    base['Content-Disposition'] = 'inline';
  }
  const readable = req.method === 'GET' || req.method === 'HEAD';
  const ifNoneMatch = req.headers.get('If-None-Match');
  if (readable && etag && (ifNoneMatch === etag || ifNoneMatch === `W/${etag}` || ifNoneMatch === '*')) {
    return new Response(null, { status: 304, headers: base });
  }
  const header = readable ? req.headers.get('Range') : null;
  const ifRange = req.headers.get('If-Range');
  if (!header || (ifRange !== null && ifRange !== etag)) {
    return new Response(file, { headers: base });
  }
  const parsed = parseRange(size, header);
  if (parsed.type !== 'bytes' || parsed.code & 1 || parsed.ranges.length > 1 || (parsed.ranges.length === 0 && size === 0)) {
    return new Response(file, { headers: base });
  }
  if (parsed.ranges.length === 0) {
    return new Response(null, { status: 416, headers: { ...base, 'Content-Range': `bytes */${size}` } });
  }
  const { start, end } = parsed.ranges[0]!;
  return new Response(file.slice(start, end + 1), { status: 206, headers: { ...base, 'Content-Range': `bytes ${start}-${end}/${size}` } });
}

/**
 * Exit code for `<binary> healthcheck [path|url]`: 0 when the server answers 2xx. Distroless images have no shell,
 * `wget` or `curl`, so the binary probes itself. A path is tried on every port the server may have taken — the ones Bun
 * reads from the environment and the one the entry passed at build time — since the entry decides which wins.
 */
export async function runHealthcheck(target: string | undefined, buildPort: number | undefined): Promise<number> {
  const urls =
    target && URL.canParse(target)
      ? [target]
      : [...new Set([process.env.PORT, process.env.BUN_PORT, process.env.NODE_PORT, buildPort === undefined ? undefined : String(buildPort)].filter(Boolean))].map(
          (port) => `http://127.0.0.1:${port}${target ?? '/health'}`,
        );
  if (urls.length === 0) {
    urls.push(`http://127.0.0.1:3000${target ?? '/health'}`);
  }
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5_000), redirect: 'manual' });
      if (res.status >= 200 && res.status < 300) {
        return 0;
      }
    } catch {
      // Nothing listening on this port; try the next.
    }
  }
  return 1;
}

/** Entry point of a compiled binary: registers the embedded build, then runs the healthcheck or boots the app. */
export async function runStandalone(build: StandaloneBuild, loadApp: () => Promise<unknown>): Promise<void> {
  registerStandaloneBuild(build);
  if (process.argv[2] === 'healthcheck') {
    process.exit(await runHealthcheck(process.argv[3], build.port));
  }
  await loadApp();
}
