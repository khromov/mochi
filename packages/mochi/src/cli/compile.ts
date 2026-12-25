import path from 'node:path';
import { existsSync, renameSync, rmSync, statSync } from 'node:fs';
import { styleText } from 'node:util';
import { code, js } from './jsTemplate';
import type { BunPlugin, Loader, OnLoadResult } from 'bun';
import type { MochiManifest } from '../types';
import { scanPublicDir } from '../runtime/publicDir';
import { binaryRoot } from '../runtime/standalone';
import { logger } from '../utils/log';
import { relForDisplay, toPosixPath } from '../utils';
import prettyBytes from '../vendor/pretty-bytes';
import { featureDefines, type MochiCompileFeature } from './compileFeatures';

/** Options for `mochi-framework build --compile`, after the CLI merged its flags with `build.compile` from the entry. */
export interface MochiCompileOptions {
  /** App entry, the file that calls `Mochi.serve()`. */
  entry: string;
  /** The production build's out-dir, holding `manifest.json`. */
  outDir: string;
  /** Default: `<outDir>/server`, with `.exe` added for Windows targets. */
  outfile?: string;
  /** A `bun build --compile` target such as `bun-linux-arm64`. Default: this machine. */
  target?: string;
  /** Compile to machine code ahead of time (`bun compile`). Default: `false`. */
  aot?: boolean;
  /** Precompile JavaScript to bytecode for a faster start. Ignored with `aot`. Default: `true`. */
  bytecode?: boolean;
  /** Remove the Bun APIs the app never calls. Default: `true`. */
  trim?: boolean;
  /** Embed a zstd-compressed source map so stack traces name source lines. Default: `true`, `false` with `aot`. */
  sourcemap?: boolean;
  /** Embedded unless `null`; must match `Mochi.serve({ publicDir })`. */
  publicDir: string | null;
  /** `Mochi.serve({ htmlShell })`; embedded when it names a `.html` file. */
  htmlShell?: string;
  /** Project-relative files or directories the app reads through `appPath()`. */
  assets?: string[];
  /** Extra project-relative code entry points, such as a `Worker` script, compiled into the binary beside the app. */
  entrypoints?: string[];
  /** Framework features to leave out of the binary. */
  exclude?: MochiCompileFeature[];
  /** The port the entry passed to `Mochi.serve()`, baked in as the healthcheck's fallback. */
  port?: number;
}

export interface MochiCompileResult {
  outfile: string;
  bytes: number;
}

const ENTRY_FILE = 'standalone-entry.js';

/**
 * The framework `src/` the app bundles, which can be another copy than this CLI's (a vendored `file:` dependency run
 * through its source path): the module `build --compile` swaps in has to be the one the app imports.
 */
export function appFrameworkSrc(projectRoot: string): string {
  try {
    return path.join(path.dirname(Bun.resolveSync('mochi-framework/package.json', projectRoot)), 'src');
  } catch {
    return path.join(import.meta.dir, '..');
  }
}

/** Every artifact a manifest names, grouped by how the binary embeds it. Out-dir-relative, as the manifest stores them. */
export function manifestArtifacts(manifest: MochiManifest): { ssrModules: string[]; text: string[]; files: string[] } {
  const ssrModules = new Set(Object.values(manifest.components).map((c) => c.ssrModule));
  const text = new Set(Object.values(manifest.clientFiles));
  if (manifest.serverIslandScript) {
    text.add(manifest.serverIslandScript);
  }
  const files = new Set<string>();
  for (const table of [manifest.fontAssets, manifest.importCssAssets, manifest.localImageAssets]) {
    for (const asset of Object.values(table ?? {})) {
      files.add(asset.diskPath);
    }
  }
  return { ssrModules: [...ssrModules].sort(), text: [...text].sort(), files: [...files].sort() };
}

function assertInsideOutDir(p: string): void {
  if (path.isAbsolute(p) || p.split('/').includes('..')) {
    throw new Error(`[mochi:compile] The manifest names ${p}, outside the out-dir, which a binary can't embed. Rebuild with an out-dir that holds every artifact.`);
  }
}

/** Project-relative POSIX paths of every file under `assets`, which may name files or directories. Dotfiles are skipped. */
export async function expandAssets(assets: string[], projectRoot: string, label = 'build.compile.assets entry'): Promise<string[]> {
  const files = new Set<string>();
  for (const asset of assets) {
    const abs = path.resolve(projectRoot, asset);
    const rel = toPosixPath(path.relative(projectRoot, abs));
    if (rel === '' || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      throw new Error(`[mochi:compile] ${label} ${JSON.stringify(asset)} is outside the project; only files under ${relForDisplay(projectRoot) || '.'} can be embedded.`);
    }
    const stats = statSync(abs, { throwIfNoEntry: false });
    if (!stats) {
      throw new Error(`[mochi:compile] ${label} ${JSON.stringify(asset)} does not exist.`);
    }
    if (stats.isFile()) {
      files.add(rel);
      continue;
    }
    for await (const found of new Bun.Glob('**/*').scan({ cwd: abs, onlyFiles: true })) {
      files.add(path.posix.join(rel, toPosixPath(found)));
    }
  }
  return [...files].sort();
}

/** Import specifier from a generated module in `fromDir` to `target`, which may be anywhere on disk. */
export function specifierFrom(fromDir: string, target: string, p: typeof path = path): string {
  const rel = toPosixPath(p.relative(fromDir, target));
  // A target on another Windows drive has no relative form, and Bun resolves the absolute `C:/…` one.
  if (p.isAbsolute(rel)) {
    return rel;
  }
  return rel === '..' || rel.startsWith('../') ? rel : `./${rel}`;
}

/**
 * Source of the binary's entry: literal imports of every artifact, so the bundler embeds them and `Mochi.serve()` never
 * reads the out-dir or computes an import path, followed by the app's own entry.
 */
export function renderStandaloneEntry(input: { manifest: MochiManifest; outDir: string; frameworkSrc: string; entry: string; port?: number }): string {
  const { manifest, outDir } = input;
  const { ssrModules, text, files } = manifestArtifacts(manifest);
  for (const p of [...ssrModules, ...text, ...files]) {
    assertInsideOutDir(p);
  }
  const runtime = specifierFrom(outDir, path.join(input.frameworkSrc, 'runtime', 'standalone.ts'));
  const t = (i: number) => code(`t${i}`);
  const f = (i: number) => code(`f${i}`);
  // Stats only feed the dev-mode debug bar, which a binary never mounts.
  const embeddedManifest: MochiManifest = { ...manifest, stats: null };
  return js`
    // Generated by \`mochi-framework build --compile\`. Do not edit.
    import { runStandalone } from ${runtime};
    ${text.map((p, i) => js`import ${t(i)} from ${`./${p}`} with { type: "text" };`)}
    ${files.map((p, i) => js`import ${f(i)} from ${`./${p}`} with { type: "file" };`)}

    await runStandalone(
      {
        manifest: ${embeddedManifest},
        ssrModules: {
          ${ssrModules.map((p) => js`[${p}]: () => import(${`./${p}`}),`)}
        },
        text: {
          ${text.map((p, i) => js`[${p}]: ${t(i)},`)}
        },
        files: {
          ${files.map((p, i) => js`[${p}]: ${f(i)},`)}
        },
        ${input.port === undefined ? [] : js`port: ${input.port},`}
      },
      () => import(${specifierFrom(outDir, input.entry)}),
    );
  `.source;
}

function describeLog(log: BuildMessage | ResolveMessage): string {
  const where = log.position ? ` (${relForDisplay(log.position.file)}:${log.position.line}:${log.position.column})` : '';
  return `${log.message}${where}`;
}

/**
 * Source for `runtime/embeddedApp.ts` in the binary: the app files `appPath()` resolves, imported by literal specifier so
 * Bun embeds each one. Swapped in through `Bun.build({ files })`, it reaches every entry point, a `Worker` included.
 */
export function renderEmbeddedApp(input: {
  moduleDir: string;
  projectRoot: string;
  appFiles: string[];
  etags?: string[];
  publicDir: string | null;
  /** Public URL path → project-relative file, as `scanPublicDir()` found them. */
  publicUrls?: Record<string, string> | null;
  shell?: string | null;
}): string {
  const a = (i: number) => code(`a${i}`);
  const etag = (i: number) => input.etags?.[i];
  // Typed like the module it replaces, since `--aot` type-checks it.
  return js`
    // Generated by \`mochi-framework build --compile\`. Do not edit.
    ${input.appFiles.map((p, i) => js`import ${a(i)} from ${specifierFrom(input.moduleDir, path.join(input.projectRoot, p))} with { type: "file" };`)}

    export const EMBEDDED_APP: { files: Readonly<Record<string, string>>; etags: Readonly<Record<string, string>>; publicDir: string | null; public: Readonly<Record<string, string>> | null; shell: string | null } | null = {
      files: {
        ${input.appFiles.map((p, i) => js`[${p}]: ${a(i)},`)}
      },
      etags: {
        ${input.appFiles.flatMap((_, i) => (etag(i) ? [js`[${a(i)}]: ${etag(i)},`] : []))}
      },
      publicDir: ${input.publicDir},
      public: ${input.publicUrls ?? null},
      shell: ${input.shell ?? null},
    };
  `.source;
}

function resolveOrNull(specifier: string, from: string): string | null {
  try {
    return Bun.resolveSync(specifier, from);
  } catch {
    return null;
  }
}

/** Source for `email/cssInlineWasm.ts` in the binary, pointing at the out-dir copy of the wasm. */
export function renderCssInlineWasm(moduleDir: string, wasm: string): string {
  return js`
    // Generated by \`mochi-framework build --compile\`. Do not edit.
    export async function cssInlineWasmPath(): Promise<string> {
      return (await import(${specifierFrom(moduleDir, wasm)}, { with: { type: "file" } })).default;
    }
  `.source;
}

function isInside(dir: string, file: string): boolean {
  const rel = path.relative(dir, file);
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`);
}

/** Without `--aot` Bun gives every bundled module its chunk's `import.meta.dir`, so an app module gets its `--aot` path instead. */
async function relocateImportMeta(file: string, loader: Loader, rel: string, root: string, windows: boolean): Promise<OnLoadResult> {
  const source = await Bun.file(file).text();
  // Only modules that read `import.meta` are re-transpiled, so the rest keep exact source maps.
  if (!source.includes('import.meta')) {
    return undefined;
  }
  const join = windows ? path.win32.join : path.posix.join;
  const located = join(root, ...rel.split(path.sep));
  const dir = join(located, '..');
  const define = {
    'import.meta.dir': JSON.stringify(dir),
    'import.meta.dirname': JSON.stringify(dir),
    'import.meta.path': JSON.stringify(located),
    'import.meta.filename': JSON.stringify(located),
    'import.meta.file': JSON.stringify(path.basename(file)),
    'import.meta.url': JSON.stringify(new URL(`file://${windows ? `/${located.replaceAll('\\', '/')}` : located}`).href),
  };
  return { contents: new Bun.Transpiler({ loader: loader as 'ts' | 'js', target: 'bun', define }).transformSync(source), loader: 'js' };
}

function transpiled(source: string, loader: Loader): string {
  return new Bun.Transpiler({ loader: loader === 'ts' || loader === 'tsx' || loader === 'jsx' ? loader : 'js', target: 'bun' }).transformSync(source);
}

const LOCATION_READS = ['import.meta.url', 'import.meta.dir', 'import.meta.path', 'import.meta.filename'];

async function warnIfLocatesItself(file: string, loader: Loader): Promise<void> {
  const source = await Bun.file(file).text();
  // Confirmed on the transpiled source, so a comment that mentions `import.meta.url` doesn't warn.
  if (LOCATION_READS.some((read) => source.includes(read)) && LOCATION_READS.some((read) => transpiled(source, loader).includes(read))) {
    logger.warn(
      `compile: ${relForDisplay(file)} is outside the project and reads its own location from import.meta, but the binary can't find files next to it. Import such a file instead (with { type: 'text' } or with { type: 'file' }), or move the module into the project.`,
    );
  }
}

/**
 * Plugin for the compile build: relocates the app modules' `import.meta` without `--aot`, and warns about a module from
 * outside the project that looks for files beside itself, which the binary doesn't embed.
 */
export function compilePlugin(input: {
  projectRoot: string;
  outDir: string;
  frameworkSrc: string;
  embedded: ReadonlySet<string>;
  root: string | null;
  windows: boolean;
}): BunPlugin {
  const checked = new Set<string>();
  const loadSource = async (file: string, loader: Loader): Promise<OnLoadResult> => {
    if (isInside(input.outDir, file)) {
      return undefined;
    }
    if (isInside(input.projectRoot, file)) {
      const rel = path.relative(input.projectRoot, file);
      return input.root === null || rel.split(path.sep).includes('node_modules') ? undefined : relocateImportMeta(file, loader, rel, input.root, input.windows);
    }
    // The framework reads `import.meta` knowing it may run inside a binary.
    if (!checked.has(file) && !toPosixPath(file).split('/').includes('node_modules') && !isInside(input.frameworkSrc, file)) {
      checked.add(file);
      await warnIfLocatesItself(file, loader);
    }
    return undefined;
  };
  return {
    name: 'mochi-compile',
    setup(build) {
      // `--aot` embeds a file once whatever its import type, so an app's text import of an embedded file would get its path.
      build.onResolve({ filter: /.*/ }, (args) => {
        const type = args.with?.type;
        if (!type || type === 'file' || args.namespace !== 'file' || !args.importer || !path.isAbsolute(args.importer)) {
          return undefined;
        }
        const file = path.resolve(path.dirname(args.importer), args.path);
        return input.embedded.has(file) ? { path: file, namespace: 'mochi-embedded', pluginData: type } : undefined;
      });
      build.onLoad({ filter: /.*/, namespace: 'mochi-embedded' }, async (args) => ({ contents: await Bun.file(args.path).bytes(), loader: args.pluginData as Loader }));
      build.onLoad({ filter: /\.[cm]?[jt]s$/ }, (args) => loadSource(args.path, args.loader));
    },
  };
}

function isWindowsTarget(target: string | undefined): boolean {
  return target ? target.includes('windows') : process.platform === 'win32';
}

export function resolveOutfile(outfile: string | undefined, outDir: string, windows: boolean): string {
  const resolved = path.resolve(outfile ?? path.join(outDir, 'server'));
  return windows && path.extname(resolved).toLowerCase() !== '.exe' ? `${resolved}.exe` : resolved;
}

/** The path handed to Bun, which appends `.exe` to every Windows outfile not spelled exactly that way (`server.EXE.exe`). */
export function bunOutfile(outfile: string, windows: boolean): string {
  return windows ? `${outfile.slice(0, -'.exe'.length)}.exe` : outfile;
}

/** Where Bun actually wrote the executable, read from its output rather than predicted from its naming rules. */
function writtenExecutable(result: Bun.BuildOutput, expected: string): string {
  const written = result.outputs.find((o) => o.kind === 'entry-point')?.path ?? expected;
  if (!existsSync(written)) {
    throw new Error(`[mochi:compile] Bun reported success but wrote no executable at ${relForDisplay(written)}.`);
  }
  return written;
}

interface CompileModes {
  aot: boolean;
  bytecode: boolean;
  trim: boolean;
  sourcemap: boolean;
}

function compileModes(options: MochiCompileOptions): CompileModes {
  const aot = options.aot ?? false;
  if (aot && options.bytecode === true) {
    // Bun.build({ compile: { aot: true }, bytecode: true }) crashes with ERR_INVALID_ARG_TYPE rather than saying so.
    throw new Error('[mochi:compile] --aot and --bytecode cannot be combined: ahead-of-time compilation already emits machine code. Drop --bytecode.');
  }
  return { aot, bytecode: !aot && options.bytecode !== false, trim: options.trim !== false, sourcemap: options.sourcemap ?? !aot };
}

async function readManifest(outDir: string): Promise<MochiManifest> {
  const manifestPath = path.join(outDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`[mochi:compile] No production build at ${relForDisplay(manifestPath)}. Run \`mochi-framework build\` first.`);
  }
  return (await Bun.file(manifestPath).json()) as MochiManifest;
}

interface AppFiles {
  /** Project-relative POSIX paths, sorted. */
  files: string[];
  publicDir: string | null;
  publicUrls: Record<string, string> | null;
  shell: string | null;
}

async function scanPublicUrls(publicRoot: string, projectRoot: string): Promise<Record<string, string>> {
  const publicUrls: Record<string, string> = {};
  for (const [urlPath, file] of await scanPublicDir(publicRoot)) {
    publicUrls[urlPath] = toPosixPath(path.relative(projectRoot, file));
  }
  return publicUrls;
}

async function expandDeclaredAssets(assets: string[], projectRoot: string): Promise<string[]> {
  const declared = [...assets];
  // `storage` migrations are read from here at boot, so a binary that left them out would skip them silently.
  if (existsSync(path.join(projectRoot, 'migrations'))) {
    declared.push('migrations');
  }
  return expandAssets(declared, projectRoot);
}

function dropEntrypoints(entrypoints: string[], projectRoot: string, appFiles: Set<string>, publicUrls: Record<string, string>): void {
  // An embedded copy of an entry point's source takes its place in the binary, and the entry never starts.
  for (const entry of entrypoints) {
    const rel = toPosixPath(path.relative(projectRoot, path.resolve(projectRoot, entry)));
    if (!appFiles.delete(rel)) {
      continue;
    }
    logger.warn(`compile: ${rel} is an entry point, so it is not also embedded as a file.`);
    for (const [urlPath, file] of Object.entries(publicUrls)) {
      if (file === rel) {
        delete publicUrls[urlPath];
      }
    }
  }
}

async function collectAppFiles(options: MochiCompileOptions, projectRoot: string): Promise<AppFiles> {
  const publicRoot = options.publicDir === null ? null : path.resolve(options.publicDir);
  // The URLs come from the same scan as on disk, so a dotfile also embedded as an asset stays unpublished.
  const publicUrls = publicRoot === null ? {} : await scanPublicUrls(publicRoot, projectRoot);
  const shell = options.htmlShell?.endsWith('.html') ? (await expandAssets([options.htmlShell], projectRoot, 'htmlShell'))[0]! : null;
  const appFiles = new Set([...Object.values(publicUrls), ...(shell ? [shell] : []), ...(await expandDeclaredAssets(options.assets ?? [], projectRoot))]);
  dropEntrypoints(options.entrypoints ?? [], projectRoot, appFiles, publicUrls);
  return {
    files: [...appFiles].sort(),
    publicDir: publicRoot === null ? null : toPosixPath(path.relative(projectRoot, publicRoot)) || '.',
    publicUrls: publicRoot === null ? null : publicUrls,
    shell,
  };
}

async function swapCssInlineWasm(outDir: string, frameworkSrc: string): Promise<Record<string, string>> {
  const wasm = resolveOrNull('@css-inline/css-inline-wasm/index_bg.wasm', frameworkSrc);
  if (!wasm) {
    return {};
  }
  // Copied into the out-dir: a workspace hoists the package above the project, where `--aot` can't open an embedded file.
  const copy = path.join(outDir, 'email', 'css-inline.wasm');
  await Bun.write(copy, Bun.file(wasm));
  const cssInlineModule = path.join(frameworkSrc, 'email', 'cssInlineWasm.ts');
  return { [cssInlineModule]: renderCssInlineWasm(path.dirname(cssInlineModule), copy) };
}

interface CompileContext {
  options: MochiCompileOptions;
  modes: CompileModes;
  projectRoot: string;
  outDir: string;
  frameworkSrc: string;
  app: AppFiles;
}

/** Writes the binary's entry and returns it with the in-memory sources that replace framework modules in the build. */
async function writeGeneratedModules(ctx: CompileContext, manifest: MochiManifest): Promise<{ entryFile: string; swapped: Record<string, string> }> {
  const { options, projectRoot, outDir, frameworkSrc, app } = ctx;
  const entryFile = path.join(outDir, ENTRY_FILE);
  await Bun.write(entryFile, renderStandaloneEntry({ manifest, outDir, frameworkSrc, entry: path.resolve(options.entry), port: options.port }));
  const embeddedAppModule = path.join(frameworkSrc, 'runtime', 'embeddedApp.ts');
  // Content hashes rather than timestamps, so a rebuild of unchanged files keeps serving 304s.
  const etags = await Promise.all(app.files.map(async (p) => `"${Bun.hash(await Bun.file(path.join(projectRoot, p)).bytes()).toString(36)}"`));
  const embeddedAppSource = renderEmbeddedApp({
    moduleDir: path.dirname(embeddedAppModule),
    projectRoot,
    appFiles: app.files,
    etags,
    publicDir: app.publicDir,
    publicUrls: app.publicUrls,
    shell: app.shell,
  });
  // Written beside the entry too, for inspection; the build reads the in-memory copy.
  await Bun.write(path.join(outDir, 'standalone-app.js'), embeddedAppSource);
  const cssInline = options.exclude?.includes('email') ? {} : await swapCssInlineWasm(outDir, frameworkSrc);
  return { entryFile, swapped: { [embeddedAppModule]: embeddedAppSource, ...cssInline } };
}

function bunBuildConfig(ctx: CompileContext, entryFile: string, swapped: Record<string, string>, outfile: string): Bun.BuildConfig {
  const { options, modes, projectRoot, outDir, frameworkSrc } = ctx;
  const windows = isWindowsTarget(options.target);
  const embedded = new Set(ctx.app.files.map((p) => path.join(projectRoot, p)));
  return {
    entrypoints: [entryFile, ...(options.entrypoints ?? []).map((p) => path.resolve(projectRoot, p))],
    root: projectRoot,
    files: swapped,
    plugins: [compilePlugin({ projectRoot, outDir, frameworkSrc, embedded, root: modes.aot ? null : binaryRoot(windows), windows })],
    format: 'esm',
    minify: true,
    // Lazily imported SSR modules and extra entry points share chunks; one bundle duplicated a Worker's graph and cost
    // ~10 MB more idle RSS in bytecode mode.
    splitting: true,
    bytecode: modes.bytecode,
    ...(modes.sourcemap ? { sourcemap: 'linked' as const } : {}),
    // Embedded files keep their project-relative layout, as under `--aot`, so a directory listing of an embedded folder works.
    naming: { asset: '[dir]/[name].[ext]' },
    define: {
      'process.env.NODE_ENV': '"production"',
      MOCHI_STANDALONE: 'true',
      ...featureDefines(options.exclude ?? []),
    },
    compile: {
      outfile,
      ...(options.target ? { target: options.target as Bun.Build.CompileTarget } : {}),
      ...(modes.aot ? { aot: true } : {}),
      // Bun reads `.env` beside a bytecode binary but not an `--aot` one by default.
      autoloadDotenv: true,
      ...(modes.trim ? { trim: true } : {}),
    },
    throw: false,
  };
}

function assertCompiled(result: Bun.BuildOutput, aot: boolean, entryFile: string): void {
  // `--aot` only warns about an import it can't resolve, and the binary it builds then dies at boot.
  const unresolved = aot ? result.logs.filter((l) => l.message.includes('Could not resolve')) : [];
  if (result.success && unresolved.length === 0) {
    return;
  }
  if (result.success) {
    for (const output of result.outputs) {
      rmSync(output.path, { force: true });
    }
  }
  const logs = result.success ? unresolved : result.logs;
  throw new Error(`[mochi:compile] Bun failed to compile ${relForDisplay(entryFile)}:\n${logs.map((l) => `  ${describeLog(l)}`).join('\n')}`);
}

function removeSourcemaps(result: Bun.BuildOutput): void {
  // The binary embeds its source map; the copies Bun also writes beside it, one per chunk, would only pile up.
  for (const output of result.outputs) {
    if (output.kind === 'sourcemap') {
      rmSync(output.path, { force: true });
    }
  }
}

function describeModes({ aot, bytecode, trim }: CompileModes): string {
  return `${aot ? 'ahead-of-time' : bytecode ? 'bytecode' : 'JavaScript'}${trim ? ', trimmed' : ''}`;
}

/** Compile a built app (`mochi-framework build` output in `outDir`) into one executable. */
export async function compile(options: MochiCompileOptions): Promise<MochiCompileResult> {
  const modes = compileModes(options);
  const projectRoot = process.cwd();
  const outDir = path.resolve(options.outDir);
  const manifest = await readManifest(outDir);
  const app = await collectAppFiles(options, projectRoot);
  const ctx: CompileContext = { options, modes, projectRoot, outDir, frameworkSrc: appFrameworkSrc(projectRoot), app };
  const { entryFile, swapped } = await writeGeneratedModules(ctx, manifest);
  const windows = isWindowsTarget(options.target);
  const outfile = resolveOutfile(options.outfile, outDir, windows);
  const startedAt = performance.now();
  const result = await Bun.build(bunBuildConfig(ctx, entryFile, swapped, bunOutfile(outfile, windows)));
  assertCompiled(result, modes.aot, entryFile);
  for (const log of result.logs) {
    logger.warn(describeLog(log));
  }
  removeSourcemaps(result);
  const written = writtenExecutable(result, bunOutfile(outfile, windows));
  // Keeps the spelling the user asked for, `Server.EXE`, which a case-sensitive build host would otherwise not.
  if (written !== outfile) {
    renameSync(written, outfile);
  }
  const bytes = statSync(outfile).size;
  logger.info(
    `compile: ${styleText('bold', relForDisplay(outfile))} ${prettyBytes(bytes)} (${describeModes(modes)}, ${app.files.length} app file(s) embedded) in ${Math.round(performance.now() - startedAt)}ms`,
  );
  return { outfile, bytes };
}
