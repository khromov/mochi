import { preprocess as sveltePreprocess, type CompileOptions, type PreprocessorGroup } from 'svelte/compiler';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { BunPlugin } from 'bun';
import { relForDisplay, resolveArgsPath, toCompileErrorLogs, toPosixPath } from '../utils';
import { logger } from '../utils/log';
import { mochiEvents } from '../events';
import { detectHeavyBarrels, formatBarrelLine, formatBarrelSummary, type BarrelMetafile } from './barrelDetect';
import type { MarkdownConfig, MochiManifest } from '../types';
import {
  adoptEmittedFontAssets,
  classifyFontAssets,
  createFontMarkerPlugin,
  fontAssetFileName,
  fontChangedSinceResolved,
  fontContentHash,
  substituteFontUrls,
  type FontRef,
} from './cssFontAssets';
import { type HydratableComponent, type PreprocessIslandError, type ServerIslandComponent } from './svelteAstPreprocess';
import { cachedPreprocessHydratable, createPreprocessCacheStats } from './preprocessCache';
import { isCssTracked } from './cssTracking';
import { CompileCache, compileFingerprint, createCompileCacheStats, type CompileCacheStats } from './compileCache';
import { mergeCompilerOptions } from './svelteConfig';
import { backendId, resolveSvelteCompiler, type SvelteCompilerBackend } from './svelteCompilerBackend';
import { applyFilter } from '../extensions';
import { compilerFilename, encodeSourcePath } from './manifestPaths';
import { realpathOrSelf, sourcePathKey } from './sourcePathKey';
import { onRealCwd } from '../utils/canonicalCwd';
import { buildServerOnlyStubModule, scanServerOnlyExports } from './serverOnlyScan';
import { serverOnlyModuleGuard } from './serverOnlyModuleGuard';
import { registerServerOnlyComponentStubs } from './serverOnlyComponents';
import { SERVER_ONLY_MODULE_NAMESPACE, SSR_ONLY_COMPONENT_NAMESPACE } from './bundleInputPaths';
import { renderMochiEnvServer } from './virtualModuleTemplate';
import { buildDebugBarBundle } from './buildDebugBarBundle';
import { buildInlineWebComponent } from './buildInlineWebComponent';
import { formatBuildMessages } from './formatBuildMessages';
import { clientBuildDefine, registerEsmEnvStrip, registerMochiEnvClient, registerSvelteModuleLoader } from './clientBuildLoaders';
import { createImageAssetLoader, IMAGE_FILE_FILTER } from './imageAssetLoader';
import { PRERENDER_MODULE_FILTER, createPrerenderModuleLoader, currentPrerenderEvaluationCache, type PrerenderContext, type PrerenderEvaluationCache } from './prerenderModules';
import { EMAIL_TEMPLATE_DIR } from '../email/templates';
import { freshImport } from './freshImport';
import { resolveSvelteShaker, type ShakeModule } from './svelteShaker';
import { BundleRecorder, buildShakeGraph } from './shakeGraph';
import { clientBundleNaming, minifyBuildOutputs, resolveOxcMinify, type MochiJsMinifier } from './jsMinifier';
import { findOxcDroppedCalls, formatOxcDroppedCall } from './oxcDroppedCalls';
import prettyBytes from '../vendor/pretty-bytes';
import { formatRanges, mergeFontSubsetSpecs, parseFontSubsetSpec, scanImportAttributes, scriptKindOf, type FontSubsetSpec } from './fontImportAttributes';
import { applyFontSubsets } from './fontSubset';
import { formatCompileError, type MochiCompileError } from './compileErrors';
import { indexHydratables, MANIFEST_VERSION, RegistryCore, type FontSubsetFace } from '../runtime/registryCore';

export { formatCompileErrors, type MochiCompileError } from './compileErrors';
export { RegistryCore } from '../runtime/registryCore';
export type { ComponentRegistryOptions, FontSubsetFace, RenderResult, StaticRenderResult } from '../runtime/registryCore';

function sortedByKey<V>(table: Record<string, V>): Record<string, V> {
  return Object.fromEntries(Object.entries(table).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// The `compile:preprocessors` filter is sync; only applying its preprocessors through Svelte's `preprocess()` is async.
async function applyUserPreprocessors(source: string, filename: string, target: 'server' | 'client', development: boolean): Promise<string> {
  const userPreprocessors: PreprocessorGroup[] = applyFilter('compile:preprocessors', [], {
    filename,
    target,
    development,
  });
  // `builtinTsPreprocessor` runs last so it also strips TS that user preprocessors emit, and it decides TS-ness from the
  // parsed `attributes` Svelte hands each hook.
  //
  // With no user preprocessors, that builtin pass is the only work left and it fires solely on `attributes.lang === 'ts'`.
  // A `lang="ts"` attribute always contains the literal substring `lang` whatever the quoting, so the gate below can only
  // false-positive — harmlessly re-parsing a "lang"-containing plain-JS file — and skips the full parse for plain JS.
  if (userPreprocessors.length === 0 && !source.includes('lang')) {
    return source;
  }
  const result = await sveltePreprocess(source, [...userPreprocessors, builtinTsPreprocessor], { filename });
  return result.code;
}

// Svelte 5's native TS stripping is incomplete — it throws on constructor parameter properties — so Bun's transpiler runs
// over `<script lang="ts">` first, the same treatment the `.svelte.[jt]s` rune-module loaders apply. `transformSync` leaves
// tree-shaking alone, so value imports referenced only in the template survive.
const tsScriptTranspiler = new Bun.Transpiler({ loader: 'ts' });
const builtinTsPreprocessor: PreprocessorGroup = {
  name: 'mochi-ts',
  script({ content, attributes }) {
    if (attributes.lang !== 'ts') {
      return;
    }
    // `lang="ts"` must STAY on the tag: it also puts the template in TS mode (snippet parameter types, `as` casts in
    // markup), which Bun never sees, so dropping it makes svelte parse those as plain JS and fail. `transformSync` emits
    // no source map, so positions after a transpiled script drift by its reprinted line-count delta.
    return { code: tsScriptTranspiler.transformSync(content) };
  },
};

// Climbs one level out of `src/compiler/`, so every path built from SRC_DIR below reads relative to `src/`, matching the
// layout on disk and in the published package.
const SRC_DIR = path.join(path.dirname(Bun.fileURLToPath(import.meta.url)), '..');

// Sets the files and the islands of `originalsRegistry()` apart from those of the registry it belongs to.
const ORIGINALS_NAMESPACE = 'originals';

const MARKDOWN_EXTENSIONS = ['.md', '.svx'];
const MARKDOWN_FILE_FILTER = /\.(md|svx)$/;

function createMarkdownLoader(opts: {
  markdown: MarkdownConfig;
  target: 'server' | 'client';
  development: boolean;
  cssMap?: Map<string, string>;
  userCompilerOptions: CompileOptions;
  backend: SvelteCompilerBackend;
  compileCache: CompileCache;
  compileCacheStats?: CompileCacheStats;
  shakenSources: Map<string, string>;
  recorder?: BundleRecorder;
  hydration?: {
    islandNamespace: string;
    fileHydratables: Map<string, HydratableComponent[]>;
    allHydratables: HydratableComponent[];
    allServerIslands: ServerIslandComponent[];
    filePreprocessErrors: Map<string, PreprocessIslandError[]>;
    preprocessCacheStats: ReturnType<typeof createPreprocessCacheStats>;
    recordCssTracking: (filePath: string, tracked: boolean) => void;
  };
}) {
  const highlight = opts.markdown.highlight;
  const baseFingerprint = compileFingerprint(opts.userCompilerOptions, opts.development, backendId(opts.backend));
  const preprocess = async (raw: string, filename: string): Promise<string> => {
    // mdsvex's `compile` declares a nested-Promise return type, so we accept
    // `unknown` at the type level and await + validate at runtime. `await`
    // flattens any thenable chain to the eventual `{ code; … } | undefined`.
    const compiled = (await opts.markdown.compile(raw, {
      filename,
      extensions: MARKDOWN_EXTENSIONS,
      rehypePlugins: opts.markdown.rehypePlugins,
      remarkPlugins: opts.markdown.remarkPlugins,
      highlight,
    })) as { code?: unknown } | undefined;
    if (!compiled || typeof compiled.code !== 'string') {
      throw new Error(`markdown.compile returned no output for ${filename}`);
    }
    // mdsvex passes `<script lang="ts">` through untouched, so its output needs the same built-in TS pass as a regular
    // `.svelte` file, behind the same safe `lang` fast-path as `applyUserPreprocessors`.
    return compiled.code.includes('lang') ? (await sveltePreprocess(compiled.code, [builtinTsPreprocessor], { filename })).code : compiled.code;
  };
  return async (args: { path: string }) => {
    const shaken = opts.shakenSources.get(args.path);
    const raw = shaken ?? (await Bun.file(args.path).text());
    const fingerprint = shaken === undefined ? baseFingerprint : shakenFingerprint(baseFingerprint);
    // A hit replays the side effects the miss path would have produced (hydration metadata, scoped CSS) and skips mdsvex
    // and the svelte compile. Keying on raw source assumes mdsvex and the user preprocessors are pure in
    // (source, filename), the standard Vite/SvelteKit contract: a plugin reading a sibling `.json` won't re-run until
    // this file's own bytes change.
    const cached = opts.recorder ? undefined : opts.compileCache.get(opts.target, args.path, raw, fingerprint, opts.compileCacheStats);
    if (cached) {
      if (opts.hydration) {
        opts.hydration.fileHydratables.set(args.path, cached.hydratables);
        opts.hydration.allHydratables.push(...cached.hydratables);
        opts.hydration.allServerIslands.push(...cached.serverIslands);
        opts.hydration.filePreprocessErrors.set(args.path, cached.preprocessErrors);
        opts.hydration.recordCssTracking(args.path, cached.cssTracked);
      }
      if (opts.target === 'server' && cached.css && opts.cssMap) {
        opts.cssMap.set(args.path, cached.css);
      }
      return { contents: cached.js, loader: 'js' as const };
    }
    let svelteSource = shaken ?? (await preprocess(raw, args.path));
    opts.recorder?.components.set(args.path, svelteSource);
    let hydratables: HydratableComponent[] = [];
    let serverIslands: ServerIslandComponent[] = [];
    let preprocessErrors: PreprocessIslandError[] = [];
    let cssMarked = false;
    if (opts.hydration) {
      const preprocessed = cachedPreprocessHydratable(svelteSource, args.path, opts.hydration.preprocessCacheStats, opts.hydration.islandNamespace);
      hydratables = preprocessed.hydratables;
      serverIslands = preprocessed.serverIslands;
      preprocessErrors = preprocessed.errors;
      cssMarked = preprocessed.cssMarked;
      opts.hydration.fileHydratables.set(args.path, hydratables);
      opts.hydration.allHydratables.push(...hydratables);
      opts.hydration.allServerIslands.push(...serverIslands);
      opts.hydration.filePreprocessErrors.set(args.path, preprocessErrors);
      svelteSource = preprocessed.transformed;
    }
    const { js, css } = opts.backend.compile(
      svelteSource,
      mergeCompilerOptions(opts.userCompilerOptions, {
        generate: opts.target,
        filename: compilerFilename(args.path, opts.development),
        ...(opts.target === 'client' ? { dev: opts.development } : {}),
      }),
    );
    const cssTracked = isCssTracked(cssMarked, css);
    opts.hydration?.recordCssTracking(args.path, cssTracked);
    const cssCode = opts.target === 'server' ? (css?.code ?? null) : null;
    if (cssCode && opts.cssMap) {
      opts.cssMap.set(args.path, cssCode);
    }
    opts.compileCache.set(opts.target, args.path, raw, fingerprint, { js: js.code, css: cssCode, hydratables, serverIslands, preprocessErrors, cssTracked });
    return { contents: js.code, loader: 'js' as const };
  };
}

// A rehearsal must not emit an image: the shake may remove the only markup that uses it.
function skipImageAsset(): { contents: string; loader: 'js' } {
  return { contents: 'export default {};', loader: 'js' };
}

// A shaken source is already preprocessed, so it must never share a cache entry with a file that merely reads the same.
function shakenFingerprint(fingerprint: string): string {
  return `${fingerprint}|shaken`;
}

/**
 * The compiling half of the registry. A manifest-restored `RegistryCore` swaps its prototype to this class on a miss, so it
 * must declare no instance state of its own — no fields, `#private` ones included; keep state on `RegistryCore`.
 */
export class ComponentRegistry extends RegistryCore {
  private prerenderContext(evaluations: PrerenderEvaluationCache): PrerenderContext {
    return {
      development: this.development,
      isPrebuilt: () => this.loadedFromManifest,
      onInputs: (prerenderPath, inputs) => this.prerenderInputs.set(path.resolve(prerenderPath), inputs),
      evaluations,
    };
  }

  /** Distinct `*.prerender.ts` modules across every compiled page's dep graph, for the build report and the dev watcher. */
  getPrerenderModules(): string[] {
    const files = new Set<string>();
    for (const deps of this.entryDeps.values()) {
      for (const dep of deps) {
        if (PRERENDER_MODULE_FILTER.test(dep)) {
          files.add(dep);
        }
      }
    }
    return [...files].sort();
  }

  /**
   * Runs the whole-program svelte-shaker pass over the app behind `entrypoints` and caches the slimmed source for the compile
   * `onLoad` handlers. A no-op in dev, where per-file HMR can't safely reuse a one-time whole-program shake, and any
   * failure falls back to unshaken disk reads rather than breaking the build.
   */
  async prepareShake(entrypoints: string[]): Promise<void> {
    this.shakenSources = new Map();
    const opt = this.optimize;
    const enabled = typeof opt === 'object' ? opt.enabled : !!opt;
    if (!enabled || this.development) {
      return;
    }
    // A missing or outdated add-on is a config problem, not an engine bug, and the loader already warned with instructions.
    const backend = await resolveSvelteShaker();
    if (!backend) {
      return;
    }
    const cwd = process.cwd();
    const globs = (typeof opt === 'object' ? (opt.exclude ?? []) : []).map((p) => new Bun.Glob(p));
    const excluded = new Set<string>();
    // Glob patterns are written with forward slashes, so match against POSIX-ified paths or Windows never excludes anything.
    const isExcluded = (id: string): boolean => {
      const hit = globs.some((g) => g.match(toPosixPath(path.relative(cwd, id))) || g.match(toPosixPath(id)));
      if (hit) {
        excluded.add(id);
      }
      return hit;
    };

    let rehearsal: { modules: ShakeModule[]; entries: Set<string> };
    try {
      rehearsal = await this.rehearse(entrypoints, isExcluded);
    } catch (e) {
      logger.warn(
        `svelte-shaker: optimization skipped; the app's module graph could not be built, so it compiles from original sources. (${e instanceof Error ? e.message : String(e)})`,
      );
      return;
    }
    try {
      const shaken = await backend.shakeModules(rehearsal.modules);
      const changed: { name: string; before: number; after: number }[] = [];
      for (const { id, kind, code } of rehearsal.modules) {
        const after = shaken.get(id);
        if (kind === 'svelte' && after !== undefined && after !== code) {
          this.shakenSources.set(id, after);
          changed.push({ name: relForDisplay(id), before: Buffer.byteLength(code, 'utf8'), after: Buffer.byteLength(after, 'utf8') });
        }
      }
      this.shakenEntries = rehearsal.entries;
      logger.info(`svelte-shaker: slimmed ${changed.length} of ${shaken.size} component(s)${excluded.size > 0 ? `, ${excluded.size} excluded` : ''}`);
      this.reportShake(changed);
    } catch (e) {
      // Empty cache -> every onLoad reads the original source, so a failed shake
      // never breaks the build (`shakenSources.get(path) ?? Bun.file(path)`).
      logger.warn('svelte-shaker: optimization skipped; building from original sources (output is unaffected).');
      // Naming the engine version matters because it is declared as a range: a regressed release can reach users.
      logger.warn(
        `svelte-shaker: this looks like a ${backend.name}@${backend.version} bug — please report it with the error below at https://github.com/baseballyama/svelte-shaker/issues`,
      );
      logger.error(e);
      this.shakenSources = new Map();
    }
  }

  /**
   * Links the app without emitting anything, because only the bundler can tell how it uses its components: one may be
   * mounted from a `.ts` file, reached through a package, or rendered from markdown.
   */
  private async rehearse(entrypoints: string[], isExcluded: (componentPath: string) => boolean): Promise<{ modules: ShakeModule[]; entries: Set<string> }> {
    const evaluations = currentPrerenderEvaluationCache();
    const requireSuccess = (result: Bun.BuildOutput): void => {
      if (!result.success) {
        throw new Error(formatBuildMessages(result.logs));
      }
    };
    const pages = [...new Set(entrypoints.map((f) => onRealCwd(path.resolve(f))))];
    const server = new BundleRecorder();
    const { result, allHydratables, allServerIslands } = await this.bundleSsr(pages, evaluations, { recorder: server });
    requireSuccess(result);
    const bundles = [server];
    if (allHydratables.length > 0) {
      const client = new BundleRecorder();
      requireSuccess((await this.bundleClient(allHydratables, evaluations, { recorder: client })).result);
      bundles.push(client);
    }
    // The island endpoint renders a server island by itself, with props sealed into a page an earlier deploy may have rendered.
    const entries = new Set([...pages, ...allServerIslands.map((island) => island.resolvedPath)]);
    // A hydrated island gets its props through the page, and the browser side is rebuilt unshaken after a manifest miss.
    const hydrated = allHydratables.map((island) => island.resolvedPath);
    return { modules: await buildShakeGraph(bundles, [...entries, ...hydrated], isExcluded), entries };
  }

  /**
   * The registry for entrypoints the shake never saw, which may pass a prop it removed. A second registry, so that neither
   * ever holds an island whose server module and browser code come from different sources.
   */
  private originalsRegistry(): RegistryCore {
    this.originals ??= new ComponentRegistry({
      development: this.development,
      outDir: path.join(this.outDir, ORIGINALS_NAMESPACE),
      assetPrefix: this.assetPrefix,
      svelteConfig: this.svelteConfig,
      svelteCompiler: this.svelteCompiler,
      markdown: this.markdown,
      minifier: this.minifier,
      barrelWarnings: this.barrelWarningsEnabled && { ignore: [...this.barrelIgnore], minBytes: this.barrelMinBytes },
      fonts: { inlineThreshold: this.fontInlineThreshold, dropLegacyWoff: this.fontDropLegacyWoff },
      islandNamespace: ORIGINALS_NAMESPACE,
    });
    return this.originals;
  }

  /** Log a per-component before→after source-byte breakdown for the changed components. */
  private reportShake(rows: { name: string; before: number; after: number }[]): void {
    if (rows.length === 0) {
      return;
    }
    rows.sort((a, b) => b.before - b.after - (a.before - a.after));
    const nameWidth = Math.max(...rows.map((r) => r.name.length));
    const pct = (before: number, after: number): string => `${(((after - before) / before) * 100).toFixed(1)}%`;
    logger.info('svelte-shaker: source size before → after');
    for (const r of rows) {
      logger.info(`  ${r.name.padEnd(nameWidth)}  ${prettyBytes(r.before)} → ${prettyBytes(r.after)}  (${pct(r.before, r.after)})`);
    }
    const totalBefore = rows.reduce((s, r) => s + r.before, 0);
    const totalAfter = rows.reduce((s, r) => s + r.after, 0);
    logger.info(`  ${`total (${rows.length} changed)`.padEnd(nameWidth)}  ${prettyBytes(totalBefore)} → ${prettyBytes(totalAfter)}  (${pct(totalBefore, totalAfter)})`);
  }

  /**
   * The minifier for a client rebuild. A prebuilt deploy only rebuilds on a manifest miss, and its install may have
   * omitted the `oxc-minify` dev dependency, so there a missing package degrades to Bun instead of failing the request.
   */
  private async clientMinifier(): Promise<MochiJsMinifier> {
    if (this.minifier !== 'oxc' || !this.loadedFromManifest) {
      return this.minifier;
    }
    try {
      await resolveOxcMinify();
      return 'oxc';
    } catch (err) {
      if (!this.warnedOxcFallback) {
        this.warnedOxcFallback = true;
        logger.warn(
          `This build was minified with oxc, but oxc-minify can't be loaded at runtime, so the client bundle rebuilt for the manifest miss uses Bun's minifier. ` +
            `Bundle sizes and chunk URLs will differ from the build until the next deploy. Fix the manifest miss, or install oxc-minify as a regular dependency. ` +
            `(${err instanceof Error ? err.message : String(err)})`,
        );
      }
      return 'bun';
    }
  }

  private warnOxcDroppedCalls(filePath: string, source: string, compiled: string): void {
    for (const dropped of findOxcDroppedCalls(source, filePath, compiled)) {
      const line = formatOxcDroppedCall(relForDisplay(filePath), dropped);
      if (!this.warnedOxcDroppedCalls.has(line)) {
        this.warnedOxcDroppedCalls.add(line);
        logger.warn(line);
      }
    }
  }

  /** Record the prebuilt ServerIsland inline script (content + disk path for the manifest). */
  setServerIslandScript(diskPath: string, content: string): void {
    this.serverIslandScriptFile = diskPath;
    this.serverIslandClientJs = content;
  }

  /** The server build of `entrypoints`; with a `recorder`, a rehearsal of it that emits nothing. */
  private async bundleSsr(entrypoints: string[], evaluations: PrerenderEvaluationCache, { outdir, recorder }: { outdir?: string; recorder?: BundleRecorder }) {
    const cssMap = new Map<string, string>();
    const importedCssPaths = new Set<string>();
    const allHydratables: HydratableComponent[] = [];
    const allServerIslands: ServerIslandComponent[] = [];
    const preprocessCacheStats = createPreprocessCacheStats();
    const compileCacheStats = createCompileCacheStats();
    const fileHydratables = new Map<string, HydratableComponent[]>();
    const fileServerIslands = new Map<string, ServerIslandComponent[]>();
    const filePreprocessErrors = new Map<string, PreprocessIslandError[]>();
    const development = this.development;
    const userCompilerOptions = this.svelteConfig.compilerOptions ?? {};
    const backend = await resolveSvelteCompiler(this.svelteCompiler);
    const serverFingerprint = compileFingerprint(userCompilerOptions, development, backendId(backend));
    const compileCache = this.compileCache;
    const markdown = this.markdown;
    const shakenSources = this.shakenSources;
    const islandNamespace = this.islandNamespace;
    const cssTrackingUpdates = new Map<string, boolean>();
    const recordCssTracking = (filePath: string, tracked: boolean): void => {
      cssTrackingUpdates.set(filePath, tracked);
    };
    const imageAssetLoader = recorder
      ? skipImageAsset
      : createImageAssetLoader({
          outDir: this.outDir,
          assetPrefix: this.assetPrefix,
          assets: this.localImageAssets,
          rejectUnknown: this.loadedFromManifest && !this.development,
        });

    const prerenderModuleLoader = createPrerenderModuleLoader(this.prerenderContext(evaluations));

    const sveltePlugin: BunPlugin = {
      name: 'svelte-ssr',
      setup(build) {
        build.onLoad({ filter: applyFilter('image:fileFilter', IMAGE_FILE_FILTER, { target: 'server' }) }, imageAssetLoader);
        build.onLoad({ filter: PRERENDER_MODULE_FILTER }, prerenderModuleLoader);
        // Bun resolves bare specifiers like `@fontsource-variable/inter` through package.json#main to the real `.css`,
        // so filtering on the resolved path catches direct and package imports alike. The path is recorded and the import
        // stripped from the SSR JS bundle; the CSS is bundled out-of-band below and served as `/import-css/*`.
        build.onLoad({ filter: /\.css$/ }, (args) => {
          importedCssPaths.add(args.path);
          return { contents: '', loader: 'js' };
        });
        build.onResolve({ filter: /^mochi-framework$/ }, () => ({
          path: 'mochi-framework',
          namespace: 'mochi-env',
        }));
        build.onLoad({ filter: /.*/, namespace: 'mochi-env' }, () => ({
          contents: renderMochiEnvServer(development),
          loader: 'js',
        }));
        build.onResolve({ filter: /^mochi-server-island-runtime$/ }, () => ({
          path: 'mochi-server-island-runtime',
          namespace: 'mochi-server-island',
        }));
        build.onLoad({ filter: /.*/, namespace: 'mochi-server-island' }, () => ({
          contents: [
            `import { encryptProps } from "${toPosixPath(path.join(SRC_DIR, 'islands/serverIslandCrypto.ts'))}";`,
            `import { shouldInlineIsland } from "${toPosixPath(path.join(SRC_DIR, 'islands/inlineServerIslands.ts'))}";`,
            `export { encryptProps, shouldInlineIsland };`,
          ].join('\n'),
          loader: 'js',
        }));
        // The preprocessor's island wrapper resolves to the framework's own component in the default namespace, so it
        // flows through the normal `.svelte` loader below. The specifier is a subpath of a package we own but is kept out
        // of the exports map, so outside this plugin it fails to resolve instead of fetching a squattable third-party name.
        build.onResolve({ filter: /^mochi-framework\/hydratable-boundary$/ }, () => ({
          path: path.join(SRC_DIR, 'islands/HydratableBoundary.svelte'),
        }));
        build.onLoad({ filter: /\.svelte\.[jt]s$/ }, async (args) => {
          let source = await Bun.file(args.path).text();
          if (args.path.endsWith('.ts')) {
            const transpiler = new Bun.Transpiler({ loader: 'ts' });
            source = transpiler.transformSync(source);
          }
          const { js } = backend.compileModule(
            source,
            mergeCompilerOptions(userCompilerOptions, {
              generate: 'server',
              filename: compilerFilename(args.path, development),
            }),
          );
          return { contents: js.code, loader: 'js' };
        });
        build.onLoad({ filter: /\.svelte$/ }, async (args) => {
          const shaken = shakenSources.get(args.path);
          const raw = shaken ?? (await Bun.file(args.path).text());
          const fingerprint = shaken === undefined ? serverFingerprint : shakenFingerprint(serverFingerprint);
          // A hit would leave the recorder without the preprocessed source.
          const cached = recorder ? undefined : compileCache.get('server', args.path, raw, fingerprint, compileCacheStats);
          if (cached) {
            fileHydratables.set(args.path, cached.hydratables);
            fileServerIslands.set(args.path, cached.serverIslands);
            filePreprocessErrors.set(args.path, cached.preprocessErrors);
            allHydratables.push(...cached.hydratables);
            allServerIslands.push(...cached.serverIslands);
            recordCssTracking(args.path, cached.cssTracked);
            if (cached.css) {
              cssMap.set(args.path, cached.css);
            }
            return { contents: cached.js, loader: 'js' };
          }
          const preprocessed = shaken ?? (await applyUserPreprocessors(raw, args.path, 'server', development));
          recorder?.components.set(args.path, preprocessed);
          // Vendored components from node_modules run through the same pass: they carry no `mochi:*` directives, but their
          // scoped CSS is tracked like any other.
          const preprocessResult = cachedPreprocessHydratable(preprocessed, args.path, preprocessCacheStats, islandNamespace);
          const { hydratables, serverIslands, errors, cssMarked } = preprocessResult;
          fileHydratables.set(args.path, hydratables);
          fileServerIslands.set(args.path, serverIslands);
          filePreprocessErrors.set(args.path, errors);
          allHydratables.push(...hydratables);
          allServerIslands.push(...serverIslands);
          const { js, css } = backend.compile(
            preprocessResult.transformed,
            mergeCompilerOptions(userCompilerOptions, {
              generate: 'server',
              filename: compilerFilename(args.path, development),
            }),
          );
          const cssTracked = isCssTracked(cssMarked, css);
          recordCssTracking(args.path, cssTracked);
          const cssCode = css?.code ?? null;
          if (cssCode) {
            cssMap.set(args.path, cssCode);
          }
          compileCache.set('server', args.path, raw, fingerprint, {
            js: js.code,
            css: cssCode,
            hydratables,
            serverIslands,
            preprocessErrors: errors,
            cssTracked,
          });
          return { contents: js.code, loader: 'js' };
        });
        if (markdown) {
          build.onLoad(
            { filter: MARKDOWN_FILE_FILTER },
            createMarkdownLoader({
              markdown,
              target: 'server',
              development,
              cssMap,
              userCompilerOptions,
              backend,
              compileCache,
              compileCacheStats,
              shakenSources,
              recorder,
              hydration: { islandNamespace, fileHydratables, allHydratables, allServerIslands, filePreprocessErrors, preprocessCacheStats, recordCssTracking },
            }),
          );
        }
      },
    };

    const result = await Bun.build({
      entrypoints,
      plugins: [recorder ? recorder.observe(sveltePlugin) : sveltePlugin],
      target: 'bun',
      conditions: ['svelte'],
      // Svelte stays external as a peer dep the consumer already provides; everything else bundles, and `splitting: true`
      // emits shared transitive deps into chunk files written once across the cohort.
      external: ['svelte', 'svelte/*'],
      splitting: true,
      outdir,
      naming: {
        // Hash the entry name so entrypoints that share a basename (e.g.
        // PageOne.svelte in two different demo folders) don't collide on one
        // output path. The real on-disk name is read back from the metafile.
        entry: '[name]-[hash].server.js',
        chunk: 'chunk-[hash].js',
        asset: '[name]-[hash].[ext]',
      },
      metafile: true,
      throw: false,
    });
    if (recorder && result.metafile) {
      recorder.metafile = result.metafile;
    }
    return {
      result,
      cssMap,
      importedCssPaths,
      allHydratables,
      allServerIslands,
      preprocessCacheStats,
      compileCacheStats,
      fileHydratables,
      fileServerIslands,
      filePreprocessErrors,
      cssTrackingUpdates,
    };
  }

  /**
   * Compile a cohort of page entrypoints in one `Bun.build` with `splitting: true`, so shared transitive deps land in
   * chunk files alongside each `<basename>.server.js` and are emitted exactly once across the cohort.
   */
  override async compileAll(filenames: string[], opts: { force?: boolean; deferClientBundle?: boolean } = {}): Promise<void> {
    // Every source-keyed map uses the resolved absolute path, so a component registered as `./src/X.svelte` or as an
    // absolute path hits the same entry, including entries restored from a manifest built elsewhere.
    const requested = [...new Set(filenames.map((f) => onRealCwd(path.resolve(f))))];
    const unseen = this.shakenSources.size > 0 ? requested.filter((f) => !this.shakenEntries.has(f)) : [];
    if (unseen.length > 0) {
      await this.originalsRegistry().compileAll(unseen, opts);
    }
    const resolved = requested.filter((f) => !unseen.includes(f));
    const todo = opts.force ? resolved : resolved.filter((f) => !this.compiledComponents.has(f));
    if (todo.length === 0) {
      return;
    }

    // A prebuilt manifest is meant to cover every component the app renders, so a miss costs a cold compile on the
    // request that hit it — and means this deploy needs its Svelte sources and the compiler at runtime.
    if (this.loadedFromManifest && !this.development && !opts.force) {
      logger.warn(
        `${todo.length} component(s) are missing from the prebuilt manifest and will be compiled now:\n` +
          todo.map((f) => `  - ${relForDisplay(f)}`).join('\n') +
          `\nCommon causes: an email template outside \`${EMAIL_TEMPLATE_DIR}/\` (the build walks that directory, since nothing imports a template from a route — move it there), ` +
          `or another component rendered outside a route, which the build cannot discover. ` +
          `Otherwise, \`mochi-framework build\` and the server must run from the same working directory (the project root), and both must use the same mochi-framework version. ` +
          `Until it's fixed, this build needs its Svelte sources and the compiler at runtime. ` +
          `If none of the above apply, this is a Mochi bug — please report it with a reproduction.`,
      );
    }

    for (const f of todo) {
      mochiEvents.emit('compile:start', { path: f });
    }
    const compileStart = performance.now();
    // Captured before either pass so a watcher reset landing between them cannot inline different values into one island.
    const evaluations = currentPrerenderEvaluationCache();
    const compileOutDir = path.resolve(`${this.outDir}/svelte-compile`);
    const {
      result,
      cssMap,
      importedCssPaths,
      allHydratables,
      allServerIslands,
      preprocessCacheStats,
      compileCacheStats,
      fileHydratables,
      fileServerIslands,
      filePreprocessErrors,
      cssTrackingUpdates,
    } = await this.bundleSsr(todo, evaluations, { outdir: compileOutDir });

    // Detection recomputes nested-hydration and unresolved-island errors for every file in this batch, so prior ones for
    // the recompiled files are dropped first — otherwise a fixed mistake keeps 500-ing every page until a restart and an
    // unfixed one is duplicated on every save.
    //
    // This runs BEFORE the `result.success` throw on purpose: the hydration maps come from the svelte `onLoad`, which
    // fires for every entry before Bun resolves transitive JS deps, so a later bundler failure must not swallow a
    // structural error already detected — including under the `bun test`-only EISDIR bug, where the SSR build fails
    // after preprocessing succeeded.
    this.errors = this.errors.filter(
      (e) =>
        !(e.kind === 'nested-hydration' && fileHydratables.has(e.parentPath)) &&
        !(e.kind === 'defer-in-hydratable' && fileServerIslands.has(e.parentPath)) &&
        !((e.kind === 'unresolved-island' || e.kind === 'server-only-island' || e.kind === 'hydrate-island-children') && filePreprocessErrors.has(e.filePath)),
    );

    for (const errors of filePreprocessErrors.values()) {
      for (const err of errors) {
        let compileError: MochiCompileError;
        switch (err.reason) {
          case 'server-only':
            compileError = { kind: 'server-only-island', component: err.component, directive: err.directive, filePath: err.filePath, resolvedPath: err.resolvedPath };
            break;
          case 'hydrate-children':
            compileError = { kind: 'hydrate-island-children', component: err.component, directive: err.directive, filePath: err.filePath };
            break;
          case 'unresolved':
            compileError = { kind: 'unresolved-island', component: err.component, directive: err.directive, filePath: err.filePath, importSource: err.importSource };
            break;
        }
        this.errors.push(compileError);
        logger.error(`\n${formatCompileError(compileError)}\n`);
      }
    }

    this.warnOnBarrelImports(result.metafile);

    // Detect nested hydration — a hydratable component must not itself contain mochi:hydrate or mochi:hydrate:visible children
    const hydratablePaths = new Set(allHydratables.map((h) => h.resolvedPath));
    for (const [filePath, children] of fileHydratables) {
      if (hydratablePaths.has(filePath) && children.length > 0) {
        const parent = allHydratables.find((h) => h.resolvedPath === filePath)!;
        for (const child of children) {
          this.errors.push({
            kind: 'nested-hydration',
            parent: parent.displayName,
            child: child.displayName,
            parentPath: filePath,
            childPath: child.resolvedPath,
          });
          logger.error(
            `\nNested hydration directives are not allowed.\n  <${child.displayName}> with mochi:hydrate, mochi:hydrate:visible, or mochi:clientOnly is inside <${parent.displayName}> which is also hydratable.\n  Remove the directive from ${child.displayName} — it hydrates automatically as part of ${parent.displayName}.\n`,
          );
        }
      }
    }

    // A server island inside a hydratable subtree can never work: client bundles skip the island preprocessor, so on
    // hydration the client renders the raw child where SSR emitted a placeholder (observed: HYDRATION_ERROR + client
    // remount wiping the island). Same one-file-deep limitation as the nested-hydration guard above.
    for (const [filePath, children] of fileServerIslands) {
      if (hydratablePaths.has(filePath) && children.length > 0) {
        const parent = allHydratables.find((h) => h.resolvedPath === filePath)!;
        for (const child of children) {
          this.errors.push({
            kind: 'defer-in-hydratable',
            parent: parent.displayName,
            child: child.displayName,
            parentPath: filePath,
            childPath: child.resolvedPath,
          });
          logger.error(
            `\nA server island cannot sit inside a hydratable subtree.\n  <${child.displayName}> with mochi:defer or mochi:defer:visible is inside <${parent.displayName}>, which hydrates on the client — where a server island cannot render.\n  Remove mochi:defer from ${child.displayName}, or the hydrate/clientOnly directive from ${parent.displayName}.\n`,
          );
        }
      }
    }

    if (!result.success) {
      const message = `Svelte SSR build failed:\n${formatBuildMessages(result.logs)}`;
      for (const f of todo) {
        mochiEvents.emit('compile:error', {
          path: f,
          message,
          logs: toCompileErrorLogs(result.logs),
        });
      }
      throw new Error(message);
    }

    // Attribution walks Bun's output graph: `outputs[outKey].inputs` is a flat record of every source file that fed that
    // chunk, keyed in the same shape as `inputs[]` and so stable to compare against `cssMap`.
    const outputsMeta = result.metafile?.outputs ?? {};
    const inputsMeta = result.metafile?.inputs ?? {};
    const entryToOutKey = new Map<string, string>();
    const entryToInputKey = new Map<string, string>();
    for (const [outKey, outMeta] of Object.entries(outputsMeta)) {
      if (outMeta.entryPoint) {
        const entryKey = sourcePathKey(path.resolve(outMeta.entryPoint));
        entryToOutKey.set(entryKey, outKey);
        entryToInputKey.set(entryKey, outMeta.entryPoint);
      }
    }
    // Metafile keys resolve against the cwd as typed, so the loaders' maps are read through the spelling Bun loaded.
    const loadedPathByKey = new Map([...fileHydratables.keys()].map((p) => [sourcePathKey(p), p]));

    const transitiveInputs = (rootOutKey: string): Set<string> => {
      const visited = new Set<string>();
      const queue = [rootOutKey];
      const inputs = new Set<string>();
      while (queue.length > 0) {
        const o = queue.shift()!;
        if (visited.has(o)) {
          continue;
        }
        visited.add(o);
        const meta = outputsMeta[o];
        if (!meta) {
          continue;
        }
        for (const inputPath of Object.keys(meta.inputs)) {
          inputs.add(path.resolve(inputPath));
        }
        for (const imp of meta.imports ?? []) {
          queue.push(imp.path);
        }
      }
      return inputs;
    };

    // Side-effect CSS gets stripped to an empty module, and an empty module shared by two entrypoints is hoisted by
    // `splitting` into a chunk nothing emits an import statement for — so the output walk above reaches neither the
    // chunk nor the stylesheet, and it ends up attributed to no page at all. The pre-chunking input graph still records
    // the import edge, so CSS is walked there instead. Unbundled specifiers (`svelte`, `node:fs`) appear as edges with
    // no `inputs[]` entry of their own, which is why this compares raw metafile keys rather than resolving every hop.
    // Depth first, in source order, so the returned set lists stylesheets in the order a page imports them — the order
    // their links take, as in esbuild and Vite.
    const transitiveSourceInputs = (rootInputKey: string, followDynamic = false): Set<string> => {
      const visited = new Set<string>();
      const stack = [rootInputKey];
      while (stack.length > 0) {
        const key = stack.pop()!;
        const meta = inputsMeta[key];
        if (visited.has(key) || !meta) {
          continue;
        }
        visited.add(key);
        for (const imp of meta.imports.toReversed()) {
          // A dynamic import's `path` is the output chunk; Bun names its source input on the record only from 1.4.3.
          const dynamicEntry = followDynamic && imp.kind === 'dynamic-import' ? (imp.entryPoint ?? outputsMeta[imp.path]?.entryPoint) : undefined;
          stack.push(dynamicEntry ?? imp.path);
        }
      }
      return visited;
    };

    // The CSS plugin records absolute paths while metafile keys are cwd-relative, so bridge the two once per build.
    const cssInputKeyByPath = new Map<string, string>();
    for (const key of Object.keys(inputsMeta)) {
      if (key.endsWith('.css')) {
        cssInputKeyByPath.set(sourcePathKey(path.resolve(key)), key);
      }
    }
    const importedCssByKey = new Map<string, string>();
    for (const p of importedCssPaths) {
      const cssKey = cssInputKeyByPath.get(sourcePathKey(path.resolve(p)));
      if (cssKey) {
        importedCssByKey.set(cssKey, p);
      }
    }

    // Requests render between the per-entry imports below, so a flag is dropped before the new modules swap in and added
    // after: either way a stale module meets an always-linked stylesheet rather than a pruned one.
    for (const [filePath, tracked] of cssTrackingUpdates) {
      if (!tracked) {
        this.trackedCss.delete(filePath);
      }
    }

    const subsetRequests = await this.scanFontSubsetRequests(inputsMeta);
    const attributedCss = new Set<string>();

    const compileDuration = performance.now() - compileStart;
    for (const filename of todo) {
      const outKey = entryToOutKey.get(sourcePathKey(filename));
      if (!outKey) {
        throw new Error(`Svelte SSR build produced no output for ${filename}`);
      }

      // Entry names are hashed, so the on-disk filename can't be derived from the source basename; the metafile key
      // carries the real one, and only its basename matters here.
      const outPath = path.join(compileOutDir, path.basename(outKey));

      // Dev rebuilds re-import the same on-disk entry, and Bun's query-string cache-busting returns the stale module on
      // Windows, so `freshImport` copies the entry to a unique path for a guaranteed cache miss. Production compiles each
      // entry once, so a direct import suffices.
      const mod = this.development ? await freshImport(outPath) : await import(Bun.pathToFileURL(outPath).href);

      const entryInputs = transitiveInputs(outKey);

      // Side-effect CSS imports reachable from this entry. The plugin records every `.css` load globally, so the
      // per-entry subset comes from the source-import walk.
      const entrySourceInputs = transitiveSourceInputs(entryToInputKey.get(sourcePathKey(filename))!);
      const entryCss = new Set<string>();
      // Walked in import order, not plugin load order: the loads race, and the link order would follow them.
      for (const key of entrySourceInputs) {
        const p = importedCssByKey.get(key);
        if (p) {
          attributedCss.add(p);
          entryCss.add(this.cssVariantFor(p, filename, entrySourceInputs, subsetRequests));
        }
      }
      this.entryImportedCss.set(filename, entryCss);
      // A module holding only a stylesheet import compiles to nothing and drops out of the output graph, so it is added
      // here for an edit to its import attributes to recompile the page.
      for (const key of subsetRequests.keys()) {
        if (entrySourceInputs.has(key)) {
          entryInputs.add(path.resolve(key));
        }
      }

      // Dev-watcher dep tracking: every absolute file path that contributed
      // to this entry's bundle (via its own output and any shared chunks).
      this.entryDeps.set(filename, entryInputs);

      // Per-entry hydratables / CSS components, restricted to files reachable
      // from this entry. With one batched build, plugin closures see every
      // entry's files; we narrow back per-entry via the metafile graph.
      const entryHydratables: HydratableComponent[] = [];
      const entryServerIslands: ServerIslandComponent[] = [];
      const entryCssComponents = new Set<string>();
      for (const inp of entryInputs) {
        const loaded = loadedPathByKey.get(sourcePathKey(inp));
        if (!loaded) {
          continue;
        }
        const h = fileHydratables.get(loaded);
        if (h) {
          entryHydratables.push(...h);
        }
        const si = fileServerIslands.get(loaded);
        if (si) {
          entryServerIslands.push(...si);
        }
        if (cssMap.has(loaded)) {
          entryCssComponents.add(loaded);
        }
      }

      this.compiledComponents.set(filename, {
        module: mod,
        cssComponents: entryCssComponents,
        hydratables: entryHydratables,
        ...indexHydratables(entryHydratables),
        ssrPath: outPath,
      });

      mochiEvents.emit('compile:complete', {
        path: filename,
        ssrSizeBytes: outputsMeta[outKey]?.bytes ?? 0,
        hydratableCount: entryHydratables.length,
        serverIslandCount: entryServerIslands.length,
        durationMs: compileDuration,
      });
    }

    for (const [filePath, tracked] of cssTrackingUpdates) {
      if (tracked) {
        this.trackedCss.set(filePath, encodeSourcePath(filePath));
      }
    }

    // An island can render, in the browser, components its SSR pass never reached, so its CSS need is the whole graph
    // below it, dynamic imports included. Walked on the pre-chunking input graph like side-effect CSS, keyed by island
    // file since several entries can share one.
    const inputKeyByPath = new Map<string, string>();
    for (const key of Object.keys(inputsMeta)) {
      inputKeyByPath.set(path.resolve(key), key);
    }
    let inputKeyByRealPath: Map<string, string> | undefined;
    for (const islandPath of new Set(allHydratables.map((h) => h.resolvedPath))) {
      let rootKey = inputKeyByPath.get(islandPath);
      if (!rootKey) {
        // The import spelled the path differently from Bun's key (case on a case-insensitive disk, a symlinked folder).
        inputKeyByRealPath ??= new Map([...inputKeyByPath].map(([abs, key]) => [realpathOrSelf(abs), key]));
        rootKey = inputKeyByRealPath.get(realpathOrSelf(islandPath));
      }
      if (!rootKey) {
        this.islandCss.set(islandPath, new Set(cssMap.keys()));
        continue;
      }
      const css = new Set<string>();
      for (const key of transitiveSourceInputs(rootKey, true)) {
        const loaded = loadedPathByKey.get(sourcePathKey(path.resolve(key)));
        if (loaded && cssMap.has(loaded)) {
          css.add(loaded);
        }
      }
      this.islandCss.set(islandPath, css);
    }

    // The build's entrypoints are exactly `todo`, so every stylesheet the plugin loaded must belong to at least one of
    // them; one that belongs to none is bundled and served but linked by nothing, which only shows up as an unstyled page.
    const unattributedCss = [...importedCssPaths].filter((p) => !attributedCss.has(p));
    if (unattributedCss.length > 0) {
      logger.warn(
        `${unattributedCss.length} imported stylesheet(s) could not be attributed to any page, so nothing will link them:\n` +
          unattributedCss.map((p) => `  - ${relForDisplay(p)}`).join('\n') +
          `\nThis is a Mochi bug — please report it with a reproduction.`,
      );
    }

    mochiEvents.emit('compile:batch-complete', {
      count: todo.length,
      durationMs: performance.now() - compileStart,
    });

    const files = preprocessCacheStats.hits + preprocessCacheStats.misses;
    if (files > 0) {
      mochiEvents.emit('preprocess-cache:summary', {
        hits: preprocessCacheStats.hits,
        misses: preprocessCacheStats.misses,
        files,
      });
    }

    const compileCacheFiles = compileCacheStats.hits + compileCacheStats.misses;
    if (compileCacheFiles > 0) {
      mochiEvents.emit('compile-cache:summary', {
        hits: compileCacheStats.hits,
        misses: compileCacheStats.misses,
        files: compileCacheFiles,
      });
    }

    // Write per-component CSS files to disk (minified) and track their URLs
    const cssOutDir = `${this.outDir}/svelte-css`;
    const cssTodo = [...cssMap].filter(([componentPath, cssCode]) => this.cssRawByPath.get(componentPath) !== cssCode);
    if (cssTodo.length > 0) {
      // Raw filenames carry a path hash: components that share a basename
      // (e.g. PageOne.svelte in two demo folders) would otherwise collide on
      // one raw file now that all of them are written before the build.
      const rawPathFor = (componentPath: string) => `${cssOutDir}/${path.basename(componentPath, '.svelte')}-${Bun.hash(componentPath).toString(36)}.raw.css`;
      await Promise.all(cssTodo.map(([componentPath, cssCode]) => Bun.write(rawPathFor(componentPath), cssCode)));
      // One batched Bun.build instead of one per component. Each raw file is a
      // standalone entrypoint (svelte-emitted CSS has no imports), so in-memory
      // outputs map back to their entry by basename.
      const cssResult = await Bun.build({
        entrypoints: cssTodo.map(([componentPath]) => rawPathFor(componentPath)),
        minify: true,
        throw: false,
      });
      // Read outputs even when the batch reports failure: a single malformed
      // file must not drop minification for the whole cohort. Entries without
      // an output fall back to their raw CSS below.
      const minifiedByBase = new Map<string, string>();
      for (const out of cssResult.outputs) {
        minifiedByBase.set(path.basename(out.path), await out.text());
      }
      const cssWrites: Promise<unknown>[] = [];
      for (const [componentPath, cssCode] of cssTodo) {
        const minified = minifiedByBase.get(path.basename(rawPathFor(componentPath))) ?? cssCode;
        const compName = path.basename(componentPath, '.svelte');
        const hash = Bun.hash(minified).toString(36);
        const cssFilename = `${compName}-${hash}.css`;
        const cssUrl = `${this.assetPrefix}/css/${cssFilename}`;
        cssWrites.push(Bun.write(`${cssOutDir}/${cssFilename}`, minified));
        this.clientFiles.set(cssUrl, minified);
        this.cssFileUrls.set(componentPath, cssUrl);
        this.cssRawByPath.set(componentPath, cssCode);
      }
      await Promise.all(cssWrites);
    }

    if (importedCssPaths.size > 0) {
      await this.bundleImportedCss(new Set([...todo.flatMap((f) => [...(this.entryImportedCss.get(f) ?? [])]), ...unattributedCss]));
    }

    // Register server island component paths
    for (const si of allServerIslands) {
      this.serverIslandPaths.set(si.name, si.resolvedPath);
      if (si.exportName !== 'default') {
        this.serverIslandExports.set(si.name, si.exportName);
      } else {
        this.serverIslandExports.delete(si.name);
      }
    }

    this.hydratableComponents.push(...allHydratables);
    if (!opts.deferClientBundle && allHydratables.length > 0) {
      await this.buildClientBundle(evaluations);
    }
  }

  /**
   * Trailing client bundle for callers batching several `compileAll` passes with `deferClientBundle` — the CLI build
   * compiles pages, then server islands, and without deferral each pass rebuilds the same monolithic bundle.
   */
  async finalizeClientBundle(): Promise<void> {
    if (this.hydratableComponents.length > 0) {
      await this.buildClientBundle();
    }
  }

  /** The browser build of `hydratables`; with a `recorder`, a rehearsal of it that emits nothing. */
  private async bundleClient(hydratables: HydratableComponent[], evaluations: PrerenderEvaluationCache, { outdir, recorder }: { outdir?: string; recorder?: BundleRecorder }) {
    const development = this.development;
    const userCompilerOptions = this.svelteConfig.compilerOptions ?? {};
    const markdown = this.markdown;
    const shakenSources = this.shakenSources;
    const compileCacheStats = createCompileCacheStats();
    const backend = await resolveSvelteCompiler(this.svelteCompiler);
    const clientFingerprint = compileFingerprint(userCompilerOptions, development, backendId(backend));
    const compileCache = this.compileCache;
    // Deduplicate by island key (`<localName>_<hash>`), not resolved path — two
    // named exports of one file, or two pages aliasing the same file's default
    // under different local names, are distinct islands that each need an entry.
    const unique = new Map<string, HydratableComponent>();
    for (const c of hydratables) {
      unique.set(c.name, c);
    }

    const srcDir = SRC_DIR;
    // Forward slashes survive intact in generated source, where Windows backslashes get eaten as JS escapes, and keep a
    // file's module identity consistent across its three uses: `Bun.build` entrypoint, `filesMap` key, import specifier.
    const hydratableIslandPath = toPosixPath(path.join(srcDir, 'web-components', 'HydratableIsland.ts'));

    // Generate per-component virtual entry points
    const entrypoints: string[] = [hydratableIslandPath];
    const filesMap: Record<string, string> = {};

    for (const [, comp] of unique) {
      const entryName = `_hydrate-${comp.name}.js`;
      const entryPath = toPosixPath(path.join(srcDir, entryName));
      // String import specifiers (`import { "x" as y }`) are valid ESM and cover
      // export names that aren't identifiers.
      const importStmt =
        comp.exportName === 'default'
          ? `import ${comp.name} from "${toPosixPath(comp.resolvedPath)}";`
          : `import { ${JSON.stringify(comp.exportName)} as ${comp.name} } from "${toPosixPath(comp.resolvedPath)}";`;
      const entrySource = `import { registerComponent } from "${hydratableIslandPath}";\n${importStmt}\nregisterComponent("${comp.name}", ${comp.name});\n`;
      entrypoints.push(entryPath);
      filesMap[entryPath] = entrySource;
    }

    const imageAssetLoader = recorder
      ? skipImageAsset
      : createImageAssetLoader({
          outDir: this.outDir,
          assetPrefix: this.assetPrefix,
          assets: this.localImageAssets,
          rejectUnknown: this.loadedFromManifest && !this.development,
        });

    const prerenderModuleLoader = createPrerenderModuleLoader(this.prerenderContext(evaluations));

    const minifier = await this.clientMinifier();
    // Only the client bundle goes through oxc, and only what oxc deletes is worth a warning.
    const onCompiled = minifier === 'oxc' && !recorder ? (filePath: string, source: string, compiled: string) => this.warnOxcDroppedCalls(filePath, source, compiled) : undefined;

    const clientPlugin: BunPlugin = {
      name: 'svelte-client',
      setup(build) {
        build.onLoad({ filter: applyFilter('image:fileFilter', IMAGE_FILE_FILTER, { target: 'client' }) }, imageAssetLoader);
        build.onLoad({ filter: PRERENDER_MODULE_FILTER }, prerenderModuleLoader);
        // Mirrors the SSR side-effect-CSS strip, since the SSR-rendered `<head>` already links the bundle via
        // entryImportedCss → importedCssUrls. Bun's default CSS handling would otherwise inline JS-injected styles or
        // fail the build for any hydratable component importing a stylesheet.
        build.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }));
        // `.server.ts` / `.server.js` files are stripped from the client graph into a virtual `mochi-server-only`
        // namespace whose onLoad emits a throwing-Proxy stub per discovered export, leaving the real file and its
        // `bun:*` / `node:*` deps to SSR alone. The extensionless form falls back to disk probing for the real sibling,
        // so the stub still names a canonical path.
        build.onResolve({ filter: /\.server(?:\.[jt]s)?$/ }, (args) => {
          const base = resolveArgsPath(args);
          let resolved = base;
          if (!/\.[jt]s$/.test(base)) {
            const tsPath = `${base}.ts`;
            const jsPath = `${base}.js`;
            if (fs.existsSync(tsPath)) {
              resolved = tsPath;
            } else if (fs.existsSync(jsPath)) {
              resolved = jsPath;
            } else {
              resolved = tsPath;
            }
          }
          return { path: resolved, namespace: SERVER_ONLY_MODULE_NAMESPACE };
        });
        build.onLoad({ filter: /.*/, namespace: SERVER_ONLY_MODULE_NAMESPACE }, async (args) => {
          const source = await Bun.file(args.path).text();
          const scan = scanServerOnlyExports(source);
          for (const w of recorder ? [] : scan.warnings) {
            logger.warn(`[mochi] ${relForDisplay(args.path)}: ${w}`);
          }
          return { contents: buildServerOnlyStubModule(relForDisplay(args.path), scan), loader: 'js' };
        });
        registerServerOnlyComponentStubs(build);
        registerMochiEnvClient(build, development);
        // Client builds never run the island preprocessor, so the injected
        // boundary import shouldn't appear in a client graph — this alias is
        // cheap insurance against a stray specifier failing the whole build.
        build.onResolve({ filter: /^mochi-framework\/hydratable-boundary$/ }, () => ({
          path: path.join(SRC_DIR, 'islands/HydratableBoundary.svelte'),
        }));
        registerEsmEnvStrip(build);
        registerSvelteModuleLoader(build, backend, mergeCompilerOptions(userCompilerOptions, { generate: 'client', dev: development }), onCompiled);
        build.onLoad({ filter: /\.svelte$/ }, async (args) => {
          const shaken = shakenSources.get(args.path);
          const source = shaken ?? (await Bun.file(args.path).text());
          // Line numbers must be the author's, which a shaken source no longer has.
          const reportCompiled = async (compiled: string) => onCompiled?.(args.path, shaken === undefined ? source : await Bun.file(args.path).text(), compiled);
          const fingerprint = shaken === undefined ? clientFingerprint : shakenFingerprint(clientFingerprint);
          const cached = recorder ? undefined : compileCache.get('client', args.path, source, fingerprint, compileCacheStats);
          if (cached) {
            await reportCompiled(cached.js);
            return { contents: cached.js, loader: 'js' };
          }
          const preprocessed = shaken ?? (await applyUserPreprocessors(source, args.path, 'client', development));
          recorder?.components.set(args.path, preprocessed);
          const { js } = backend.compile(
            preprocessed,
            mergeCompilerOptions(userCompilerOptions, {
              generate: 'client',
              filename: compilerFilename(args.path, development),
              dev: development,
            }),
          );
          compileCache.set('client', args.path, source, fingerprint, {
            js: js.code,
            css: null,
            hydratables: [],
            serverIslands: [],
            preprocessErrors: [],
            cssTracked: false,
          });
          await reportCompiled(js.code);
          return { contents: js.code, loader: 'js' };
        });
        if (markdown) {
          build.onLoad(
            { filter: MARKDOWN_FILE_FILTER },
            createMarkdownLoader({ markdown, target: 'client', development, userCompilerOptions, backend, compileCache, compileCacheStats, shakenSources, recorder }),
          );
        }
      },
    };

    const result = await Bun.build({
      entrypoints,
      files: filesMap,
      // The guard goes first so its `onResolve` sees a server-only specifier
      // before any of the client plugin's own handlers can claim it.
      plugins: [serverOnlyModuleGuard, recorder ? recorder.observe(clientPlugin) : clientPlugin],
      target: 'browser',
      conditions: ['svelte', ...(development ? ['development'] : ['production'])],
      define: clientBuildDefine(development),
      minify: true,
      splitting: true,
      naming: await clientBundleNaming(minifier),
      publicPath: `${this.assetPrefix}/client/`,
      outdir,
      metafile: true,
      throw: false,
    });
    if (recorder && result.metafile) {
      recorder.metafile = result.metafile;
      for (const [entryPath, entrySource] of Object.entries(filesMap)) {
        recorder.recordGenerated(entryPath, entrySource);
      }
    }
    return { result, entrypoints, unique, minifier, hydratableIslandPath, compileCacheStats };
  }

  private async buildClientBundle(evaluations: PrerenderEvaluationCache = currentPrerenderEvaluationCache()): Promise<void> {
    this.clientBundleCallCount += 1;
    const bundleStart = performance.now();
    // Local maps swap into the instance fields only once the build succeeds, so a failed `Bun.build` leaves the registry
    // intact rather than 404-ing island JS until the next good build. CSS entries in `clientFiles` are per-component and
    // stable, so they survive the swap.
    const newClientFiles = new Map<string, string>();
    const newComponentEntryUrls = new Map<string, string>();
    let newIslandBootstrapUrl: string | null = null;

    // The debug bar builds standalone (production-mode Svelte, own runtime) and only once per process — framework
    // sources don't change under a running user app, so watcher rebuilds skip it entirely.
    if (this.debugBarEnabled && !this.debugBarBundle) {
      const backend = await resolveSvelteCompiler(this.svelteCompiler);
      this.debugBarBuildPromise ??= buildDebugBarBundle({ development: this.development, backend, minifier: this.minifier });
      // If the main build below throws before the swap-time await, a rejection here would otherwise go unhandled.
      this.debugBarBuildPromise.catch(() => {});
    }

    const { result, entrypoints, unique, minifier, hydratableIslandPath, compileCacheStats } = await this.bundleClient(this.hydratableComponents, evaluations, {
      outdir: path.resolve(`${this.outDir}/svelte-client`),
    });

    if (!result.success) {
      throw new Error(`Svelte client build failed:\n${formatBuildMessages(result.logs)}`);
    }

    // Post-bundle, because a plugin can't reach the printed chunks: `onLoad` only sees pre-bundle modules Bun then
    // re-prints, and `onEnd` returns `void` after `outdir` is already written. Every chunk is minified before any is
    // swapped in, so a failure can't leave half the bundle re-minified.
    const reminified = await minifyBuildOutputs(result.outputs, minifier);
    if (reminified) {
      // `outdir` above already wrote Bun's version; the manifest boot reads these files back off disk.
      await Promise.all([...reminified].map(([outPath, code]) => Bun.write(outPath, code)));
    }

    for (const output of result.outputs) {
      const filename = path.basename(output.path);
      newClientFiles.set(`${this.assetPrefix}/client/${filename}`, reminified?.get(output.path) ?? (await output.text()));
    }

    // Map entry-point outputs back to components using metafile.entryPoint
    // This avoids fragile filename matching.
    if (result.metafile) {
      // entryPath → component name, with `null` for the bootstrap. Both sides go through the same
      // `sourcePathKey(toPosixPath(path.resolve(...)))` because the entrypoints mix POSIX and native paths while Bun's metafile
      // entryPoint is native and cwd-cased; on Windows the spellings diverge, the bootstrap lookup misses, and the hydration `<script>` disappears.
      const entryToComponent = new Map<string, string | null>();
      entryToComponent.set(sourcePathKey(toPosixPath(path.resolve(hydratableIslandPath))), null);
      for (const [, comp] of unique) {
        const entryPath = toPosixPath(path.resolve(path.join(SRC_DIR, `_hydrate-${comp.name}.js`)));
        entryToComponent.set(sourcePathKey(entryPath), comp.name);
      }

      for (const [outPath, outMeta] of Object.entries(result.metafile.outputs)) {
        if (!outMeta.entryPoint) {
          continue;
        }
        const compName = entryToComponent.get(sourcePathKey(toPosixPath(path.resolve(outMeta.entryPoint))));
        const url = `${this.assetPrefix}/client/${path.basename(outPath)}`;
        if (compName === null) {
          newIslandBootstrapUrl = url;
        } else if (compName !== undefined) {
          newComponentEntryUrls.set(compName, url);
        }
      }
      const outputStats = Object.entries(result.metafile.outputs).map(([outPath, outMeta]) => {
        const inputs = Object.entries(outMeta.inputs).map(([inputPath, inputMeta]) => ({
          path: toPosixPath(inputPath).replace(toPosixPath(path.resolve('.')) + '/', ''),
          size: inputMeta.bytesInOutput,
        }));
        inputs.sort((a, b) => b.size - a.size);
        const imports = (outMeta.imports ?? []).filter((i) => i.kind === 'import-statement').map((i) => path.basename(i.path));
        const name = path.basename(outPath);
        // Bun's metafile counts what Bun printed, so an oxc pass leaves it stale — the chunk total is corrected from
        // the bytes actually written, while the per-input attribution stays Bun's and no longer sums to it.
        const emitted = newClientFiles.get(`${this.assetPrefix}/client/${name}`);
        return {
          name,
          size: reminified && emitted !== undefined ? Buffer.byteLength(emitted) : outMeta.bytes,
          inputs,
          imports,
        };
      });
      outputStats.sort((a, b) => b.size - a.size);
      this.clientStats = { outputs: outputStats };
      this.warnOnRetainedComponentStubs(result.metafile);
      this.warnOnBarrelImports(result.metafile);
    }

    // Swap the freshly-built maps into the instance fields now the build has
    // succeeded. Replace only the client-prefix JS entries; the per-component CSS
    // entries in `clientFiles` are stable and preserved.
    const clientPrefix = `${this.assetPrefix}/client/`;
    // Snapshot the keys: the loop deletes from `clientFiles` while iterating it.
    // oxlint-disable-next-line no-useless-spread
    for (const key of [...this.clientFiles.keys()]) {
      if (key.startsWith(clientPrefix)) {
        this.clientFiles.delete(key);
      }
    }
    for (const [k, v] of newClientFiles) {
      this.clientFiles.set(k, v);
    }
    this.componentEntryUrls.clear();
    for (const [k, v] of newComponentEntryUrls) {
      this.componentEntryUrls.set(k, v);
    }
    this.islandBootstrapUrl = newIslandBootstrapUrl;

    if (this.debugBarBuildPromise && !this.debugBarBundle) {
      try {
        this.debugBarBundle = await this.debugBarBuildPromise;
      } catch (err) {
        // A rejected promise must not be memoized (the next rebuild retries), and a broken debug bar must not take
        // down page serving.
        this.debugBarBuildPromise = null;
        logger.warn(`[mochi] debug bar build failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (this.debugBarBundle) {
      const debugBarUrl = `${clientPrefix}${this.debugBarBundle.fileName}`;
      this.clientFiles.set(debugBarUrl, this.debugBarBundle.contents);
      this.debugBarUrl = debugBarUrl;
    } else {
      this.debugBarUrl = null;
    }

    const outputBytes = this.clientStats?.outputs.reduce((sum, o) => sum + o.size, 0) ?? 0;
    mochiEvents.emit('client-bundle:complete', {
      entryCount: entrypoints.length,
      outputBytes,
      durationMs: performance.now() - bundleStart,
    });

    const compileCacheFiles = compileCacheStats.hits + compileCacheStats.misses;
    if (compileCacheFiles > 0) {
      mochiEvents.emit('compile-cache:summary', {
        hits: compileCacheStats.hits,
        misses: compileCacheStats.misses,
        files: compileCacheFiles,
      });
    }
  }

  /**
   * A `.server.svelte` stub retained with nonzero bytes means an island's live client code actually references the
   * component — it will throw the moment hydration reaches it, so say so at build time instead of leaving the first
   * signal to the user's browser console. The direct-directive case is a compile error upstream; this catches the
   * component nested anywhere deeper in an island's subtree.
   */
  private warnOnRetainedComponentStubs(metafile: BarrelMetafile | undefined): void {
    if (!metafile) {
      return;
    }
    for (const outMeta of Object.values(metafile.outputs)) {
      for (const [inputPath, inputMeta] of Object.entries(outMeta.inputs ?? {})) {
        if (!inputPath.startsWith(`${SSR_ONLY_COMPONENT_NAMESPACE}:`) || inputMeta.bytesInOutput === 0) {
          continue;
        }
        const componentPath = inputPath.slice(SSR_ONLY_COMPONENT_NAMESPACE.length + 1);
        if (this.warnedRetainedStubs.has(componentPath)) {
          continue;
        }
        this.warnedRetainedStubs.add(componentPath);
        logger.warn(
          `[mochi] ${relForDisplay(componentPath)} is rendered inside a hydrated island's client bundle; its client stub will throw at hydration. ` +
            `Render it outside the island, use mochi:defer, or drop the .server suffix if it must ship to the client.`,
        );
      }
    }
  }

  /**
   * Once-per-package heavy-barrel detection over a finished build's metafile. A live server warns per offender as it's
   * seen; under `bufferBarrelWarnings` they accumulate into one grouped summary from `flushBarrelWarnings()`.
   */
  private warnOnBarrelImports(metafile: BarrelMetafile | undefined): void {
    if (!this.barrelWarningsEnabled || !metafile) {
      return;
    }
    // Barrel detection is an advisory diagnostic — it must never break a build or
    // dev rebuild. A malformed metafile, a throwing user `barrel:warn` filter, etc.
    // are swallowed (debug-logged) rather than propagated.
    try {
      for (const barrel of detectHeavyBarrels(metafile, this.barrelMinBytes, this.barrelIgnore)) {
        if (this.warnedBarrels.has(barrel.pkg)) {
          continue;
        }
        this.warnedBarrels.add(barrel.pkg);
        const { pkg, file, bytes, usedRatio } = barrel;
        // The `barrel:warn` filter can rewrite the line or return null to drop it,
        // for silencing logic richer than the static `ignore` list. In a build the
        // rewritten text feeds the grouped summary's count but not its wording.
        const line = applyFilter('barrel:warn', formatBarrelLine(barrel), { pkg, file, bytes, usedRatio });
        if (line === null) {
          continue;
        }
        if (this.barrelBuffering) {
          this.pendingBarrels.push(barrel);
        } else {
          logger.warn(line);
        }
      }
    } catch (err) {
      logger.debug('barrel detection skipped:', err);
    }
  }

  /** Flush buffered barrel offenders as a single grouped warning. No-op when buffering is off or nothing was collected. */
  flushBarrelWarnings(): void {
    if (this.pendingBarrels.length === 0) {
      return;
    }
    try {
      logger.warn(formatBarrelSummary(this.pendingBarrels));
    } catch (err) {
      logger.debug('barrel summary skipped:', err);
    } finally {
      this.pendingBarrels = [];
    }
  }

  /** Clear all compiled/cached state so components are recompiled on next render. */
  clearCompileCache(): void {
    this.compiledComponents.clear();
    this.hydratableComponents = [];
    this.componentEntryUrls.clear();
    this.islandBootstrapUrl = null;
    this.debugBarUrl = null;
    this.clientFiles.clear();
    this.cssFileUrls.clear();
    this.cssRawByPath.clear();
    this.trackedCss.clear();
    this.islandCss.clear();
    this.importedCssUrls.clear();
    this.entryImportedCss.clear();
    this.entryDeps.clear();
    this.importedCssStats = [];
    this.clientStats = null;
    this.errors = [];
    this.serverIslandPaths.clear();
    this.serverIslandExports.clear();
    // Only the per-registry map is cleared; `localAssetRegistry` on globalThis stays append-only so already-rendered dev
    // HTML can still resolve a replaced image's old hashed URL, and the manifest builds from this map, keeping stale
    // globals out of prod.
    this.localImageAssets.clear();
    this.retireFontAssets();
    this.importedCssFontPreloads.clear();
    this.importedCssSubsets.clear();
    this.fontSubsetWarnings.clear();
    this.importedCssSubsetFaces.clear();
  }

  /** Dev-only: bridges the async gap during a re-bundle by keeping old hashed font URLs resolvable via `devStaleFontAssets` while the manifest reads only the live map. */
  private retireFontAssets(): void {
    if (this.development) {
      for (const [url, asset] of this.fontAssets) {
        this.devStaleFontAssets.set(url, asset);
      }
    }
    this.fontAssets.clear();
  }

  /**
   * Bundle a set of side-effect CSS import variants in parallel, pushing a `css-bundle-failed` entry into `this.errors` on
   * failure so the dev overlay surfaces it. Hashed naming keeps entrypoints sharing a filename — every fontsource package
   * ships `index.css` — from colliding.
   */
  private bundleImportedCss(variants: Iterable<string>): Promise<void> {
    return this.serializeCssBundling(() => this.bundleImportedCssBatch(variants));
  }

  /**
   * Queue CSS-bundling work behind whatever is already running, since two entrypoints importing the same font emit the
   * same content-hashed bundler copy — one batch's end-of-run sweep would otherwise delete a file another batch is still
   * reading, and a re-bundle's reset would land mid-batch.
   */
  private serializeCssBundling<T>(task: () => Promise<T>): Promise<T> {
    const queued = this.importedCssBatches.catch(() => {}).then(task);
    this.importedCssBatches = queued;
    return queued;
  }

  /**
   * Drop the per-build suffix from the assets one bundle emitted, returning their canonical paths. Bun content-hashes
   * asset names, so a copy another build already renamed holds these exact bytes and this one's is redundant — dropping
   * it keeps the served name deterministic across builds, which a suffix left in place would not be.
   *
   * The canonical path only ever appears as the result of renaming a file Bun had finished writing, so a concurrent
   * reader sees it whole or not at all.
   */
  private reconcileEmittedAssets(emitted: string[], token: string): string[] {
    return emitted.map((assetPath) => {
      const canonical = assetPath.replace(`-${token}`, '');
      try {
        // `renameSync` onto an existing path throws on Windows rather than replacing, which is the same answer as
        // finding it already there: another build won, and its copy is byte-identical.
        if (fs.existsSync(canonical)) {
          fs.rmSync(assetPath, { force: true });
        } else {
          fs.renameSync(assetPath, canonical);
        }
      } catch {
        fs.rmSync(assetPath, { force: true });
      }
      return canonical;
    });
  }

  private async bundleImportedCssBatch(variants: Iterable<string>): Promise<void> {
    const importCssOutDir = path.resolve(`${this.outDir}/import-css`);
    const todo = [...variants].filter((variant) => !this.importedCssUrls.has(variant));
    if (todo.length === 0) {
      return;
    }

    // Cleared only once every entrypoint has read what it needs, since parallel bundles share a content-hashed copy.
    const deadArtifacts = new Set<string>();
    // The same copy can be adopted by one stylesheet and left in place by another, whose url() still names it.
    const liveArtifacts = new Set<string>();
    const bundleVariant = async (variant: string): Promise<void> => {
      const { cssPath, groups } = this.importedCssSubsets.get(variant) ?? { cssPath: variant, groups: [] };
      // Bun's CSS bundler resolves every url() itself and runs plugin hooks for them, so font discovery rides the
      // bundler: large fonts become tiny marker data: URIs (see createFontMarkerPlugin) substituted below.
      const { plugin: fontPlugin, refs: fontRefs } = createFontMarkerPlugin(this.fontInlineThreshold, { markAll: groups.length > 0 });
      // Entrypoints bundle in parallel and two importing the same font emit the same content-hashed copy, so without
      // a per-build suffix they are concurrent writers to one path and a reader can catch it half-written. Stripped
      // again by reconcileEmittedAssets below, which puts the canonical name back.
      const token = randomUUID().slice(0, 8);
      const cssResult = await Bun.build({
        entrypoints: [cssPath],
        outdir: importCssOutDir,
        naming: { entry: '[name]-[hash].[ext]', asset: `[name]-[hash]-${token}.[ext]` },
        minify: true,
        plugins: Number.isFinite(this.fontInlineThreshold) || groups.length > 0 ? [fontPlugin] : [],
        throw: false,
      });
      if (!cssResult.success) {
        const message = `\n${formatBuildMessages(cssResult.logs)}`;
        logger.error(`Failed to bundle CSS import ${cssPath}:${message}`);
        this.errors.push({ kind: 'css-bundle-failed', cssPath, message });
        return;
      }
      const out = cssResult.outputs.find((o) => o.path.endsWith('.css'));
      if (!out) {
        const message = 'bundle produced no .css output';
        logger.error(`CSS bundle for ${cssPath}: ${message}`);
        this.errors.push({ kind: 'css-bundle-failed', cssPath, message });
        return;
      }
      // Read from disk: when Bun.build writes via `outdir`, the output's
      // .text() may return empty — the file on disk is the source of truth.
      const rawCss = await Bun.file(out.path).text();
      const suffixed = cssResult.outputs.filter((o) => o !== out).map((o) => o.path);
      const emitted = this.reconcileEmittedAssets(suffixed, token);
      let cssText = rawCss;
      // Exact filenames rather than the bare suffix, which could collide with an unrelated run of the same characters.
      suffixed.forEach((original, i) => {
        cssText = cssText.replaceAll(path.basename(original), path.basename(emitted[i]!));
      });
      const adopted = await adoptEmittedFontAssets(
        cssText,
        emitted.map((path) => ({ path })),
        fontRefs,
      );
      cssText = adopted.css;
      for (const assetPath of adopted.adopted) {
        deadArtifacts.add(assetPath);
      }
      for (const assetPath of adopted.missing) {
        const message = `the bundler's copy of ${relForDisplay(assetPath)} vanished before it could be read, so its @font-face still points at a file no route serves. Please report this.`;
        logger.error(`CSS bundle for ${cssPath}: ${message}`);
        this.errors.push({ kind: 'css-bundle-failed', cssPath, message });
      }
      // Bun printed these relative to the stylesheet, so serving them under its `import-css/` prefix is what makes
      // the URL it already wrote resolve.
      for (const assetPath of adopted.otherAssets) {
        liveArtifacts.add(assetPath);
        const name = path.basename(assetPath);
        const file = Bun.file(assetPath);
        this.importCssAssets.set(`${this.assetPrefix}/import-css/${name}`, { diskPath: assetPath, contentType: file.type });
        // Deduped against the stats rather than the map, which a dev re-bundle rebuilds while leaving entries in place.
        const statName = path.posix.join('import-css', name);
        if (!this.importedCssStats.some((s) => s.name === statName)) {
          this.importedCssStats.push({ name: statName, size: file.size, inputs: [], imports: [] });
        }
      }
      const fontPass = classifyFontAssets(cssText, fontRefs, { dropLegacyWoff: this.fontDropLegacyWoff });
      cssText = fontPass.css;
      if (fontPass.parseFailed) {
        const message = 'the bundled stylesheet could not be parsed, so any extracted font is still a marker where its bytes should be. Please report this.';
        logger.error(`CSS bundle for ${cssPath}: ${message}`);
        this.errors.push({ kind: 'css-bundle-failed', cssPath, message });
      }
      const preloadUrls: string[] = [];
      const subsetFaces: FontSubsetFace[] = [];
      let subsetOutcome: 'none' | 'applied' | 'failed' = 'none';
      if (groups.length > 0 && fontPass.fonts.length > 0) {
        try {
          const applied = await applyFontSubsets(cssText, fontPass.fonts, groups, {
            inlineThreshold: this.fontInlineThreshold,
            readSource: async (ref) => ref.bytes ?? (await Bun.file(ref.path).bytes()),
            emit: (ref, bytes, contentType) => this.emitFontAsset(ref, bytes, contentType),
          });
          cssText = applied.css;
          for (const variant of applied.variants) {
            if (variant.preload && variant.url) {
              preloadUrls.push(variant.url);
            }
            if (variant.family) {
              subsetFaces.push({ family: variant.family, ranges: variant.ranges });
            }
            const detail = [
              formatRanges(variant.ranges),
              variant.weight !== null && `weight ${variant.weight}`,
              !variant.layoutClosure && 'no layout closure',
              variant.inlined ? 'inlined' : 'served',
            ]
              .filter(Boolean)
              .join(', ');
            logger.info(`font subset: ${path.basename(variant.ref.path)} ${prettyBytes(variant.ref.size)} → ${prettyBytes(variant.bytes.length)} (${detail})`);
          }
          if (applied.variants.length > 0 || applied.droppedFaces > 0) {
            subsetOutcome = 'applied';
          }
        } catch (e) {
          subsetOutcome = 'failed';
          const message = e instanceof Error ? e.message : String(e);
          logger.error(`CSS bundle for ${cssPath}: ${message}`);
          this.errors.push({ kind: 'css-bundle-failed', cssPath, message });
        }
      }
      if (groups.length > 0 && subsetOutcome === 'none') {
        logger.warn(
          `CSS bundle for ${relForDisplay(cssPath)}: a \`subset\` import attribute names it, but it declares no @font-face source that can be subsetted (woff2, woff, ttf or otf).`,
        );
      }
      const fontUrlByMarker = new Map<string, string>();
      for (const font of fontPass.fonts) {
        // A marker the subset pass already replaced needs no full-size copy.
        if (groups.length > 0 && !cssText.includes(font.ref.markerB64)) {
          continue;
        }
        const bytes = font.ref.bytes ?? (await Bun.file(font.ref.path).bytes());
        if (fontChangedSinceResolved(font.ref, bytes)) {
          const message = `the source font ${relForDisplay(font.ref.path)} was ${font.ref.size} bytes when the bundle resolved it but read back ${bytes.length}, so it changed mid-build. If this persists the file is corrupt.`;
          logger.error(`CSS bundle for ${cssPath}: ${message}`);
          this.errors.push({ kind: 'css-bundle-failed', cssPath, message });
        }
        const fontUrl = await this.emitFontAsset(font.ref, bytes, font.contentType);
        fontUrlByMarker.set(font.markerUri, fontUrl);
        if (font.preload) {
          preloadUrls.push(fontUrl);
        }
      }
      cssText = substituteFontUrls(cssText, fontUrlByMarker);
      for (const font of fontPass.fonts) {
        if (cssText.includes(font.ref.markerB64)) {
          const message = `extracted font ${relForDisplay(font.ref.path)} kept its marker after URL substitution — the bundler printed a url() form the substitution missed. Please report this.`;
          logger.error(`CSS bundle for ${cssPath}: ${message}`);
          this.errors.push({ kind: 'css-bundle-failed', cssPath, message });
        }
      }
      let outPath = out.path;
      if (cssText !== rawCss) {
        // Bun hashed the pre-substitution text, so the served bytes (font URLs carrying font-content hashes,
        // `dropLegacyWoff` pruning) must re-hash into the immutable filename or a redeploy reuses a stale cached copy.
        outPath = path.join(importCssOutDir, `${path.basename(out.path, '.css')}-${fontContentHash(Buffer.from(cssText))}.css`);
        await Bun.write(outPath, cssText);
        fs.rmSync(out.path, { force: true });
      }
      const urlPath = `${this.assetPrefix}/import-css/${path.basename(outPath)}`;
      if (preloadUrls.length > 0) {
        this.importedCssFontPreloads.set(variant, preloadUrls);
      }
      if (subsetFaces.length > 0 && this.development) {
        this.importedCssSubsetFaces.set(variant, subsetFaces);
        this.fontSubsetCheckClientJs ||= await buildInlineWebComponent('./dev/FontSubsetCheck.ts', this.minifier);
      }
      this.clientFiles.set(urlPath, cssText);
      this.importedCssUrls.set(variant, urlPath);
      this.importedCssStats.push({
        name: path.basename(outPath),
        size: cssText.length,
        inputs: [{ path: relForDisplay(cssPath), size: cssText.length }],
        imports: [],
      });
    };
    // Variants of one stylesheet share the bundler's entry output path, so they bundle one after another.
    const bySheet = Map.groupBy(todo, (variant) => this.importedCssSubsets.get(variant)?.cssPath ?? variant);
    await Promise.all(
      [...bySheet.values()].map(async (sameSheet) => {
        for (const variant of sameSheet) {
          await bundleVariant(variant);
        }
      }),
    );
    for (const artifact of deadArtifacts) {
      if (!liveArtifacts.has(artifact)) {
        fs.rmSync(artifact, { force: true });
      }
    }
  }

  /**
   * What each of this build's modules asks of the stylesheets it imports: subset specs, or `null` for the whole font.
   * Bun strips import attributes before any plugin hook runs, so the metafile names the importers and those are parsed at source.
   */
  private async scanFontSubsetRequests(inputs: Record<string, { imports: { path: string; original?: string }[] }>): Promise<Map<string, Map<string, FontSubsetSpec[] | null>>> {
    const modules = await Promise.all(
      Object.entries(inputs).map(async ([key, meta]) => {
        const importer = path.resolve(key);
        const kind = scriptKindOf(importer);
        const stylesheets = new Map(meta.imports.filter((imp) => imp.path.endsWith('.css')).map((imp) => [imp.original ?? imp.path, sourcePathKey(path.resolve(imp.path))]));
        const scannable = kind && stylesheets.size > 0 && !importer.includes(`${path.sep}node_modules${path.sep}`);
        const found = scannable ? await scanImportAttributes(await Bun.file(importer).text(), kind) : [];
        if (!found) {
          this.warnOnce(`Font subset: ${relForDisplay(importer)} could not be parsed to read its import attributes, so the stylesheets it imports ship unsubsetted.`);
        }
        return { key, importer, stylesheets, found: found ?? [] };
      }),
    );
    const built = new Set(modules.map((module) => module.importer));
    this.errors = this.errors.filter((e) => !(e.kind === 'font-subset-invalid' && built.has(e.filePath)));
    const requests = new Map<string, Map<string, FontSubsetSpec[] | null>>();
    for (const { key, importer, stylesheets, found } of modules) {
      if (stylesheets.size === 0) {
        continue;
      }
      const byStylesheet = new Map<string, FontSubsetSpec[] | null>([...stylesheets.values()].map((cssPath) => [cssPath, null]));
      for (const { specifier, attributes, line } of found) {
        // Attributes on any other import (`type: 'json'`, Bun's `embed`) belong to the runtime.
        const cssPath = stylesheets.get(specifier);
        if (!cssPath) {
          continue;
        }
        const { spec, error } = parseFontSubsetSpec(attributes);
        if (error) {
          const compileError: MochiCompileError = { kind: 'font-subset-invalid', filePath: importer, specifier, line, message: error };
          this.errors.push(compileError);
          logger.error(`\n${formatCompileError(compileError)}\n`);
        } else if (spec) {
          byStylesheet.set(cssPath, [...(byStylesheet.get(cssPath) ?? []), spec]);
        }
      }
      requests.set(key, byStylesheet);
    }
    return requests;
  }

  /**
   * The variant of a stylesheet one entry links: the whole sheet when a module in the entry's graph imports it without a
   * subset, else the subset those modules' requests merge into. Named after the request, so entries asking alike share it.
   */
  private cssVariantFor(cssPath: string, entry: string, entryInputs: Set<string>, requests: Map<string, Map<string, FontSubsetSpec[] | null>>): string {
    const asked: { importer: string; specs: FontSubsetSpec[] | null }[] = [];
    for (const [key, byStylesheet] of requests) {
      const specs = byStylesheet.get(sourcePathKey(path.resolve(cssPath)));
      if (specs !== undefined && entryInputs.has(key)) {
        asked.push({ importer: path.resolve(key), specs });
      }
    }
    const whole = asked.some((ask) => ask.specs === null);
    const specs = asked.flatMap((ask) => ask.specs ?? []);
    const groups = whole ? [] : mergeFontSubsetSpecs(specs);
    if (specs.some((spec) => !groups.some((group) => group.weight === spec.weight && group.layoutClosure === spec.layoutClosure))) {
      const describe = (spec: FontSubsetSpec) => `${spec.weight === null ? 'any weight' : `weight ${spec.weight}`}${spec.layoutClosure ? '' : ', no layout closure'}`;
      const importers = asked.map((ask) => `${relForDisplay(ask.importer)} (${ask.specs === null ? 'no subset' : ask.specs.map(describe).join(' and ')})`).join(', ');
      const outcome = whole
        ? 'the whole font, so the subset has no effect there'
        : 'one font that satisfies all of them, so a pinned weight or dropped layout closure is not applied there';
      this.warnOnce(
        `Font subset: ${relForDisplay(cssPath)} is imported with different subsetting on one page: ${importers}. That page ships ${outcome}.`,
        ` First seen on ${relForDisplay(entry)}.`,
      );
    }
    if (groups.length === 0) {
      return cssPath;
    }
    const variant = `${cssPath}#${fontContentHash(Buffer.from(JSON.stringify(groups)))}`;
    this.importedCssSubsets.set(variant, { cssPath, groups });
    return variant;
  }

  /** Logs a font-subset warning the first time it comes up; `detail` is appended without counting towards that. */
  private warnOnce(message: string, detail = ''): void {
    if (!this.fontSubsetWarnings.has(message)) {
      this.fontSubsetWarnings.add(message);
      logger.warn(message + detail);
    }
  }

  /** Register a font under its content-hashed served URL, writing the file once, and return that URL. */
  private async emitFontAsset(ref: FontRef, bytes: Uint8Array, contentType: string): Promise<string> {
    const fileName = fontAssetFileName(ref, bytes);
    const diskPath = path.join(this.outDir, 'fonts', fileName);
    const fontUrl = `${this.assetPrefix}/fonts/${fileName}`;
    // Registering before the first await keeps the check-then-set atomic across the concurrently bundling
    // entrypoints, so a font shared between stylesheets is written and counted in the stats exactly once.
    if (!this.fontAssets.has(fontUrl)) {
      this.fontAssets.set(fontUrl, { diskPath, contentType });
      this.importedCssStats.push({
        name: path.posix.join('fonts', fileName),
        size: bytes.length,
        inputs: [{ path: relForDisplay(ref.path), size: ref.size }],
        imports: [],
      });
      // The content-hashed name means an existing file already holds these exact bytes; skipping the rewrite
      // keeps a dev-rebundle from truncating a file a concurrent request may be reading.
      if (!(await Bun.file(diskPath).exists())) {
        await Bun.write(diskPath, bytes);
      }
    }
    return fontUrl;
  }

  /** Re-bundles every previously seen side-effect CSS import for the dev watcher's CSS-only fast-path, leaving page modules and entry tracking alone. */
  rebundleImportedCss(): Promise<void> {
    // Reset inside the queue, or an in-flight batch repopulates what was just cleared and the re-bundle then skips those
    // paths as already-bundled, serving pre-edit CSS.
    return this.serializeCssBundling(async () => {
      const cssPaths = new Set<string>();
      for (const set of this.entryImportedCss.values()) {
        for (const p of set) {
          cssPaths.add(p);
        }
      }
      // Drop bundle-failure errors so a fixed file clears the overlay; nested-
      // hydration errors come from the SSR pass and aren't relevant here.
      this.errors = this.errors.filter((e) => e.kind !== 'css-bundle-failed');
      // Drop existing import-css entries from clientFiles so stale URLs don't
      // linger when content (and therefore hash) changes.
      const importCssPrefix = `${this.assetPrefix}/import-css/`;
      // Snapshot the keys: the loop deletes from `clientFiles` while iterating it.
      // oxlint-disable-next-line no-useless-spread
      for (const key of [...this.clientFiles.keys()]) {
        if (key.startsWith(importCssPrefix)) {
          this.clientFiles.delete(key);
        }
      }
      this.importedCssUrls.clear();
      this.importedCssStats = [];
      this.retireFontAssets();
      this.importedCssFontPreloads.clear();
      this.importedCssSubsetFaces.clear();
      await this.bundleImportedCssBatch(cssPaths);
    });
  }

  // Run a forced batch recompile, swallowing failures with a uniform log
  // pattern so the dev watcher's reload chain keeps moving on a broken save.
  private async safeBatchCompile(entries: string[], label: string): Promise<void> {
    try {
      await this.compileAll(entries, { force: true });
    } catch (e) {
      logger.warn(`${label}: ${e instanceof Error ? e.message : e}`);
      if (e instanceof AggregateError) {
        for (const msg of e.errors) {
          logger.error(msg);
        }
      } else if (e instanceof Error && e.stack) {
        logger.error(e.stack);
      }
    }
  }

  // Rebuild the flat hydratable union from the current per-page entries.
  // Called after a rebuild loop completes so the union reflects only pages
  // that survived; cheap enough that we redo it whole rather than splicing.
  private rebuildHydratables(): void {
    this.hydratableComponents = [];
    for (const e of this.compiledComponents.values()) {
      this.hydratableComponents.push(...e.hydratables);
    }
  }

  /**
   * Targeted rebuild driven by a single file change: walks `entryDeps` for every page whose dep graph contains
   * `changedPath`, force-recompiles them with client-bundle deferral, then runs one trailing `buildClientBundle()`.
   *
   * The old `compiledComponents` entry stays until `compile()` swaps it via the trailing `set()`, so concurrent
   * `renderComponent` calls keep serving the previous module and never trigger a parallel `Bun.build` racing on the SSR
   * output file.
   *
   * An empty `pages` set means the path is in no dep graph and is no registered entry, letting the caller skip the client
   * reload for edits outside the page graph (server entry, package.json), which need a process restart anyway. Paths in
   * `pages` are absolute, matching the `window.__mochi_page_entry` value injected into SSR'd HTML.
   */
  async recompileChanged(changedPath: string, opts: { withPrerenderModules?: boolean } = {}): Promise<{ pages: Set<string>; clientBundleCount: number }> {
    const changed = path.resolve(changedPath);
    const seeds = new Set([changed]);
    for (const [prerenderModule, inputs] of this.prerenderInputs) {
      if (inputs.has(changed)) {
        seeds.add(prerenderModule);
      }
    }
    // A prerendered module may read files the import graph knows nothing about, so the watcher cannot narrow this to one module.
    if (opts.withPrerenderModules) {
      for (const prerenderModule of this.getPrerenderModules()) {
        seeds.add(prerenderModule);
      }
    }
    return this.recompileDependents(seeds, 'Targeted rebuild failed');
  }

  private async recompileDependents(seeds: Iterable<string>, label: string): Promise<{ pages: Set<string>; clientBundleCount: number }> {
    const affected = new Set<string>();
    for (const seed of seeds) {
      if (this.compiledComponents.has(seed)) {
        affected.add(seed);
      }
      for (const [entry, deps] of this.entryDeps) {
        if (deps.has(seed)) {
          affected.add(entry);
        }
      }
    }
    if (affected.size === 0) {
      return { pages: new Set(), clientBundleCount: 0 };
    }

    this.clientBundleCallCount = 0;
    // Rebuild every affected entry in a single Bun.build so transitive deps
    // dedupe across them.
    await this.safeBatchCompile([...affected], label);
    this.rebuildHydratables();
    // `compileAll` already calls `buildClientBundle` once when the cohort contributes hydratables, so a trailing call is
    // forced only where this recompile removed the cohort's hydratables while other cached pages still have some, leaving
    // stale entries for the bundle to drop.
    if (this.hydratableComponents.length > 0 && this.clientBundleCallCount === 0) {
      await this.buildClientBundle();
    }
    return { pages: new Set(affected), clientBundleCount: this.clientBundleCallCount };
  }

  /**
   * Clear the cache and eagerly re-compile every previously compiled page, so the dev watcher's live-reload signal fires
   * only once client JS chunks exist and browsers stop racing the build into 404s on chunk requests.
   *
   * The client bundle defers to a single trailing call; without the flag each page's tail `buildClientBundle()` rebuilds
   * the same monolithic bundle, O(N²) work for one save. The returned summary feeds the `recompile:complete` event, with
   * absolute paths in `pages` matching the `recompileChanged` contract.
   */
  async recompileAll(): Promise<{ pages: Set<string>; clientBundleCount: number }> {
    const pageFiles = [...this.compiledComponents.keys()];
    this.clientBundleCallCount = 0;
    if (pageFiles.length === 0) {
      return { pages: new Set(), clientBundleCount: 0 };
    }
    await this.safeBatchCompile(pageFiles, 'Rebuild failed');
    this.rebuildHydratables();
    if (this.hydratableComponents.length > 0 && this.clientBundleCallCount === 0) {
      await this.buildClientBundle();
    }
    return { pages: new Set(pageFiles), clientBundleCount: this.clientBundleCallCount };
  }

  /** Serialize registry state into a manifest for the prebuild step. */
  toManifest(): MochiManifest {
    const outDirAbs = path.resolve(this.outDir);
    // Every artifact the runtime reads lives under outDir, so outDir-relative paths keep the build output relocatable.
    // This guard fires only if some artifact kind added later stops deriving from outDir, which would bake an absolute
    // path read back verbatim at boot and pin the build to one machine. The `isAbsolute` check covers Windows, where a
    // different-drive target makes `path.relative()` return an absolute path with no leading `..`.
    const relToOutDir = (p: string): string => {
      const abs = path.resolve(p);
      const rel = path.relative(outDirAbs, abs);
      const escapes = rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
      if (escapes) {
        logger.warn(
          `Build artifact ${relForDisplay(abs)} lives outside the out-dir — baking an absolute path. ` +
            `This build will not relocate: it only boots from this exact filesystem path.`,
        );
        return toPosixPath(abs);
      }
      return toPosixPath(rel);
    };

    // Source paths are lookup keys, never read from disk, but they still get
    // project-root-relative treatment so a manifest carries nothing specific to
    // the machine that built it. See `manifestPaths.ts`.
    const components: MochiManifest['components'] = {};
    for (const [filename, entry] of this.compiledComponents) {
      components[encodeSourcePath(filename)] = {
        ssrModule: relToOutDir(entry.ssrPath),
        hydratables: entry.hydratables.map((h) => ({
          name: h.name,
          displayName: h.displayName,
          resolvedPath: encodeSourcePath(h.resolvedPath),
          exportName: h.exportName,
        })),
        cssComponents: [...entry.cssComponents].map((p) => encodeSourcePath(p)),
      };
    }

    const clientFiles: Record<string, string> = {};
    const clientPrefix = `${this.assetPrefix}/client/`;
    const cssPrefix = `${this.assetPrefix}/css/`;
    const importCssPrefix = `${this.assetPrefix}/import-css/`;
    for (const [urlPath] of this.clientFiles) {
      if (urlPath.startsWith(clientPrefix)) {
        clientFiles[urlPath] = path.posix.join('svelte-client', path.basename(urlPath));
      } else if (urlPath.startsWith(cssPrefix)) {
        clientFiles[urlPath] = path.posix.join('svelte-css', path.basename(urlPath));
      } else if (urlPath.startsWith(importCssPrefix)) {
        clientFiles[urlPath] = path.posix.join('import-css', path.basename(urlPath));
      }
    }

    const manifest: MochiManifest = {
      version: MANIFEST_VERSION,
      assetPrefix: this.assetPrefix,
      minifier: this.minifier,
      bootstrapUrl: this.islandBootstrapUrl,
      componentEntryUrls: Object.fromEntries(this.componentEntryUrls),
      cssFileUrls: Object.fromEntries([...this.cssFileUrls].map(([componentPath, url]) => [encodeSourcePath(componentPath), url])),
      clientFiles,
      components,
      stats: this.getClientStats(),
      serverIslandPaths: Object.fromEntries([...this.serverIslandPaths].map(([name, resolvedPath]) => [name, encodeSourcePath(resolvedPath)])),
    };
    if (this.serverIslandExports.size > 0) {
      manifest.serverIslandExports = Object.fromEntries(this.serverIslandExports);
    }
    if (this.localImageAssets.size > 0) {
      manifest.localImageAssets = Object.fromEntries([...this.localImageAssets].map(([url, asset]) => [url, { ...asset, diskPath: relToOutDir(asset.diskPath) }]));
    }
    if (this.importedCssUrls.size > 0) {
      manifest.importedCssUrls = Object.fromEntries([...this.importedCssUrls].map(([cssPath, url]) => [encodeSourcePath(cssPath), url]));
    }
    if (this.fontAssets.size > 0) {
      manifest.fontAssets = Object.fromEntries([...this.fontAssets].map(([url, asset]) => [url, { ...asset, diskPath: relToOutDir(asset.diskPath) }]));
    }
    if (this.importCssAssets.size > 0) {
      manifest.importCssAssets = Object.fromEntries([...this.importCssAssets].map(([url, asset]) => [url, { ...asset, diskPath: relToOutDir(asset.diskPath) }]));
    }
    if (this.importedCssFontPreloads.size > 0) {
      manifest.importedCssFontPreloads = Object.fromEntries([...this.importedCssFontPreloads].map(([cssPath, urls]) => [encodeSourcePath(cssPath), urls]));
    }
    if (this.importedCssSubsets.size > 0) {
      manifest.importedCssSubsets = Object.fromEntries(
        [...this.importedCssSubsets].map(([variant, subset]) => [encodeSourcePath(variant), { cssPath: encodeSourcePath(subset.cssPath), groups: subset.groups }]),
      );
    }
    if (this.entryImportedCss.size > 0) {
      manifest.entryImportedCss = Object.fromEntries([...this.entryImportedCss].map(([k, v]) => [encodeSourcePath(k), [...v].map((p) => encodeSourcePath(p))]));
    }
    if (this.trackedCss.size > 0) {
      manifest.trackedCss = [...this.trackedCss.values()].sort();
    }
    if (this.islandCss.size > 0) {
      manifest.islandCss = Object.fromEntries([...this.islandCss].map(([islandPath, paths]) => [encodeSourcePath(islandPath), [...paths].map((p) => encodeSourcePath(p)).sort()]));
    }
    if (this.serverIslandScriptFile) {
      manifest.serverIslandScript = relToOutDir(this.serverIslandScriptFile);
    }
    // Map insertion order follows async compile and bundle order, which varies run to run; sorted, the same sources
    // always produce the same manifest bytes. Arrays whose order is link order (`cssComponents`, `entryImportedCss`) stay as built.
    for (const key of [
      'componentEntryUrls',
      'cssFileUrls',
      'clientFiles',
      'components',
      'serverIslandPaths',
      'serverIslandExports',
      'localImageAssets',
      'importedCssUrls',
      'fontAssets',
      'importCssAssets',
      'importedCssFontPreloads',
      'importedCssSubsets',
      'entryImportedCss',
      'islandCss',
    ] as const) {
      const table = manifest[key];
      if (table) {
        (manifest as unknown as Record<string, Record<string, unknown>>)[key] = sortedByKey(table as Record<string, unknown>);
      }
    }
    const bySize = (a: { size: number }, b: { size: number }, nameA: string, nameB: string) => b.size - a.size || (nameA < nameB ? -1 : nameA > nameB ? 1 : 0);
    if (manifest.stats) {
      // Copied, not sorted in place: the outputs are the live objects the debug bar reads.
      const outputs = manifest.stats.outputs.map((o) => ({ ...o, inputs: o.inputs.toSorted((a, b) => bySize(a, b, a.path, b.path)), imports: o.imports.toSorted() }));
      manifest.stats = { ...manifest.stats, outputs: outputs.sort((a, b) => bySize(a, b, a.name, b.name)) };
    }
    return manifest;
  }
}
