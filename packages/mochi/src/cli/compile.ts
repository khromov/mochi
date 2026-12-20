import path from 'node:path';
import { existsSync, rmSync, statSync } from 'node:fs';
import { styleText } from 'node:util';
import type { MochiManifest } from '../types';
import { scanPublicDir } from '../runtime/publicDir';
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
      throw new Error(
        `[mochi:compile] ${label} ${JSON.stringify(asset)} is outside the project; only files under ${relForDisplay(projectRoot) || '.'} can be embedded.`,
      );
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

/** Import specifier from the generated entry in `outDir` to `target`, which may be anywhere on disk. */
function specifierFrom(outDir: string, target: string): string {
  const rel = toPosixPath(path.relative(outDir, target));
  return rel.startsWith('.') ? rel : `./${rel}`;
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
  const lines: string[] = ['// Generated by `mochi-framework build --compile`. Do not edit.'];
  const runtime = specifierFrom(outDir, path.join(input.frameworkSrc, 'runtime', 'standalone.ts'));
  lines.push(`import { runStandalone } from ${JSON.stringify(runtime)};`);
  const textRows: string[] = [];
  text.forEach((p, i) => {
    lines.push(`import t${i} from ${JSON.stringify(`./${p}`)} with { type: "text" };`);
    textRows.push(`    ${JSON.stringify(p)}: t${i},`);
  });
  const fileRows: string[] = [];
  files.forEach((p, i) => {
    lines.push(`import f${i} from ${JSON.stringify(`./${p}`)} with { type: "file" };`);
    fileRows.push(`    ${JSON.stringify(p)}: f${i},`);
  });
  const ssrRows = ssrModules.map((p) => `    ${JSON.stringify(p)}: () => import(${JSON.stringify(`./${p}`)}),`);
  // Stats only feed the dev-mode debug bar, which a binary never mounts.
  const embeddedManifest: MochiManifest = { ...manifest, stats: null };
  lines.push(
    '',
    'await runStandalone(',
    '  {',
    `    manifest: ${JSON.stringify(embeddedManifest)},`,
    '    ssrModules: {',
    ...ssrRows.map((r) => `  ${r}`),
    '    },',
    '    text: {',
    ...textRows.map((r) => `  ${r}`),
    '    },',
    '    files: {',
    ...fileRows.map((r) => `  ${r}`),
    '    },',
    ...(input.port !== undefined ? [`    port: ${input.port},`] : []),
    '  },',
    `  () => import(${JSON.stringify(specifierFrom(outDir, input.entry))}),`,
    ');',
    '',
  );
  return lines.join('\n');
}

function describeLog(log: BuildMessage | ResolveMessage): string {
  const where = log.position ? ` (${relForDisplay(log.position.file)}:${log.position.line}:${log.position.column})` : '';
  return `${log.message}${where}`;
}

/**
 * Source for `runtime/embeddedApp.ts` in the binary: the app files `appPath()` resolves, imported by literal specifier so
 * Bun embeds each one. Swapped in through `Bun.build({ files })`, it reaches every entry point, a `Worker` included.
 */
export function renderEmbeddedApp(input: { moduleDir: string; projectRoot: string; appFiles: string[]; etags?: string[]; publicDir: string | null; shell?: string | null }): string {
  const lines = ['// Generated by `mochi-framework build --compile`. Do not edit.'];
  const rows: string[] = [];
  const etagRows: string[] = [];
  input.appFiles.forEach((p, i) => {
    lines.push(`import a${i} from ${JSON.stringify(specifierFrom(input.moduleDir, path.join(input.projectRoot, p)))} with { type: "file" };`);
    rows.push(`    ${JSON.stringify(p)}: a${i},`);
    if (input.etags?.[i]) {
      etagRows.push(`    [a${i}]: ${JSON.stringify(input.etags[i])},`);
    }
  });
  // Typed like the module it replaces, since `--aot` type-checks it.
  lines.push(
    '',
    'export const EMBEDDED_APP: { files: Readonly<Record<string, string>>; etags: Readonly<Record<string, string>>; publicDir: string | null; shell: string | null } | null = {',
    '  files: {',
    ...rows,
    '  },',
    '  etags: {',
    ...etagRows,
    '  },',
    `  publicDir: ${JSON.stringify(input.publicDir)},`,
    `  shell: ${JSON.stringify(input.shell ?? null)},`,
    '};',
    '',
  );
  return lines.join('\n');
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
  return [
    '// Generated by `mochi-framework build --compile`. Do not edit.',
    'export async function cssInlineWasmPath(): Promise<string> {',
    `  return (await import(${JSON.stringify(specifierFrom(moduleDir, wasm))}, { with: { type: "file" } })).default;`,
    '}',
    '',
  ].join('\n');
}

function isWindowsTarget(target: string | undefined): boolean {
  return target ? target.includes('windows') : process.platform === 'win32';
}

/** Compile a built app (`mochi-framework build` output in `outDir`) into one executable. */
export async function compile(options: MochiCompileOptions): Promise<MochiCompileResult> {
  const aot = options.aot ?? false;
  if (aot && options.bytecode === true) {
    // Bun.build({ compile: { aot: true }, bytecode: true }) crashes with ERR_INVALID_ARG_TYPE rather than saying so.
    throw new Error('[mochi:compile] --aot and --bytecode cannot be combined: ahead-of-time compilation already emits machine code. Drop --bytecode.');
  }
  const bytecode = !aot && options.bytecode !== false;
  const projectRoot = process.cwd();
  const outDir = path.resolve(options.outDir);
  const manifestPath = path.join(outDir, 'manifest.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`[mochi:compile] No production build at ${relForDisplay(manifestPath)}. Run \`mochi-framework build\` first.`);
  }
  const manifest = (await Bun.file(manifestPath).json()) as MochiManifest;

  const publicDir = options.publicDir === null ? null : toPosixPath(path.relative(projectRoot, path.resolve(options.publicDir)));
  const appFiles = new Set<string>();
  if (publicDir !== null) {
    for (const urlPath of (await scanPublicDir(publicDir)).keys()) {
      appFiles.add(path.posix.join(publicDir, urlPath.slice(1)));
    }
  }
  const shell = options.htmlShell?.endsWith('.html') ? (await expandAssets([options.htmlShell], projectRoot, 'htmlShell'))[0]! : null;
  if (shell) {
    appFiles.add(shell);
  }
  const declared = [...(options.assets ?? [])];
  // `storage` migrations are read from here at boot, so a binary that left them out would skip them silently.
  if (existsSync(path.join(projectRoot, 'migrations'))) {
    declared.push('migrations');
  }
  for (const file of await expandAssets(declared, projectRoot)) {
    appFiles.add(file);
  }

  const frameworkSrc = appFrameworkSrc(projectRoot);
  const entryFile = path.join(outDir, ENTRY_FILE);
  await Bun.write(entryFile, renderStandaloneEntry({ manifest, outDir, frameworkSrc, entry: path.resolve(options.entry), port: options.port }));
  const embeddedAppModule = path.join(frameworkSrc, 'runtime', 'embeddedApp.ts');
  const sortedAppFiles = [...appFiles].sort();
  // Content hashes rather than timestamps, so a rebuild of unchanged files keeps serving 304s.
  const etags = await Promise.all(sortedAppFiles.map(async (p) => `"${Bun.hash(await Bun.file(path.join(projectRoot, p)).bytes()).toString(36)}"`));
  const embeddedAppSource = renderEmbeddedApp({ moduleDir: path.dirname(embeddedAppModule), projectRoot, appFiles: sortedAppFiles, etags, publicDir, shell });
  // Written beside the entry too, for inspection; the build reads the in-memory copy.
  await Bun.write(path.join(outDir, 'standalone-app.js'), embeddedAppSource);
  const swapped: Record<string, string> = { [embeddedAppModule]: embeddedAppSource };
  const cssInlineWasm = resolveOrNull('@css-inline/css-inline-wasm/index_bg.wasm', frameworkSrc);
  if (cssInlineWasm) {
    // Copied into the out-dir: a workspace hoists the package above the project, where `--aot` can't open an embedded file.
    const copy = path.join(outDir, 'email', 'css-inline.wasm');
    await Bun.write(copy, Bun.file(cssInlineWasm));
    const cssInlineModule = path.join(frameworkSrc, 'email', 'cssInlineWasm.ts');
    swapped[cssInlineModule] = renderCssInlineWasm(path.dirname(cssInlineModule), copy);
  }

  const windows = isWindowsTarget(options.target);
  let outfile = path.resolve(options.outfile ?? path.join(outDir, 'server'));
  if (windows && !outfile.endsWith('.exe')) {
    outfile += '.exe';
  }
  const trim = options.trim !== false;
  const sourcemap = options.sourcemap ?? !aot;
  const startedAt = performance.now();
  const result = await Bun.build({
    entrypoints: [entryFile, ...(options.entrypoints ?? []).map((p) => path.resolve(projectRoot, p))],
    root: projectRoot,
    files: swapped,
    format: 'esm',
    minify: true,
    // Lazily imported SSR modules and extra entry points share chunks; one bundle duplicated a Worker's graph and cost
    // ~10 MB more idle RSS in bytecode mode.
    splitting: true,
    bytecode,
    ...(sourcemap ? { sourcemap: 'linked' as const } : {}),
    // Embedded files keep their project-relative layout, so `appPath()` and `import.meta.dir` reads agree and a
    // directory listing of an embedded folder works.
    naming: { asset: '[dir]/[name].[ext]' },
    define: {
      'process.env.NODE_ENV': '"production"',
      MOCHI_STANDALONE: 'true',
      ...featureDefines(options.exclude ?? []),
    },
    compile: {
      outfile,
      ...(options.target ? { target: options.target as Bun.Build.CompileTarget } : {}),
      ...(aot ? { aot: true } : {}),
      ...(trim ? { trim: true } : {}),
    },
    throw: false,
  });
  if (!result.success) {
    throw new Error(`[mochi:compile] Bun failed to compile ${relForDisplay(entryFile)}:\n${result.logs.map((l) => `  ${describeLog(l)}`).join('\n')}`);
  }
  for (const log of result.logs) {
    logger.warn(describeLog(log));
  }
  // The binary embeds its source map; the copies Bun also writes beside it, one per chunk, would only pile up.
  for (const output of result.outputs) {
    if (output.kind === 'sourcemap') {
      rmSync(output.path, { force: true });
    }
  }
  const bytes = Bun.file(outfile).size;
  const mode = aot ? 'ahead-of-time' : bytecode ? 'bytecode' : 'JavaScript';
  logger.info(
    `compile: ${styleText('bold', relForDisplay(outfile))} ${prettyBytes(bytes)} (${mode}${trim ? ', trimmed' : ''}, ${appFiles.size} app file(s) embedded) in ${Math.round(performance.now() - startedAt)}ms`,
  );
  return { outfile, bytes };
}
