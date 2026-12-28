import { render } from 'svelte/server';
import path from 'node:path';
import { isSvelteMarker, normalizeAssetPrefix, normalizeIslandHydrationMarkers, relForDisplay, stripHydrationMarkers } from '../utils';
import { injectIslandPropsBlock } from '../islands/islandPropsRegistry';
import { requestContext, renderDetached } from './requestContext';
import { getCspNonce } from './csp';
import type { DebugBarData } from './requestContext';
import { logger } from '../utils/log';
import { mochiEvents } from '../events';
import type { HeavyBarrel } from '../compiler/barrelDetect';
import type { MarkdownConfig, MochiBarrelWarningOptions, MochiFontOptions, MochiManifest, MochiSvelteShakerOptions } from '../types';
import type { HydratableComponent } from '../compiler/svelteAstPreprocess';
import { CompileCache } from '../compiler/compileCache';
import type { MochiSvelteConfig } from '../compiler/svelteConfig';
import type { MochiSvelteCompiler } from '../compiler/svelteCompilerBackend';
import { decodeSourcePath } from '../compiler/manifestPaths';
import { HYDRATABLE_CONTEXT_KEY } from '../islands/isHydratable';
import { resolveOutDir } from '../compiler/resolveOutDir';
import { cleanInputs } from '../compiler/bundleInputPaths';
import type { DebugBarBundle } from '../compiler/buildDebugBarBundle';
import type { MochiCompileError } from '../compiler/compileErrors';
import { registerLocalImageAsset } from '../image/localAssetRegistry';
import type { LocalImageAsset } from '../image/types';
import { parseJsMinifier, resolveJsMinifier, type MochiJsMinifier } from '../compiler/jsMinifierOption';
import type { FontSubsetGroup } from '../compiler/fontImportAttributes';
import type { CodepointRange } from '../compiler/cssAst';
import { sourcePath, type StandaloneBuild } from './standalone';

// Compile-time defines from `mochi-framework build --compile` (see runtime/compilerLoader.ts); undeclared everywhere else.
declare const MOCHI_STANDALONE: true | undefined;

/** A subsetted `@font-face`, as the dev-mode browser check needs it: which family, and which codepoints it can render. */
export interface FontSubsetFace {
  family: string;
  ranges: CodepointRange[];
}

/** Manifest schema version this runtime writes; see `MochiManifest.version` for the path families it implies. */
export const MANIFEST_VERSION = 5;

export interface RenderResult {
  body: string;
  head: string;
  cssUrls: string[];
  /** Served URLs of preload-worthy fonts extracted from this entry's CSS imports; the shell may emit `<link rel="preload">` for them. */
  fontPreloadUrls: string[];
  /** Dev only: subsetted faces this entry's CSS imports declare, so the shell can warn in the browser about glyphs the subset lacks. */
  fontSubsetFaces?: FontSubsetFace[];
  bootstrapUrl: string | null;
  hasServerIslands: boolean;
  /** Dev-only snapshot of `ctx.debugBarData`, taken at end of render before the per-request bag is cleared and surfaced to the toolbar as `window.__mochi_debug`. */
  debugBarData?: DebugBarData;
}

/** Result of {@link RegistryCore.renderStatic}, the stateless render path used for email: plain HTML and CSS, with no islands, shell, or request state. */
export interface StaticRenderResult {
  body: string;
  head: string;
  cssUrls: string[];
}

export interface ComponentRegistryOptions {
  development?: boolean;
  /** Bundle and surface the dev-only debug-bar entry. Default: same as `development`. */
  debugBar?: boolean;
  /** Directory for build artifacts (cwd-relative). Default: `./.mochi`. */
  outDir?: string;
  /** URL prefix for framework client assets (JS/CSS). Default: `/_mochi`. */
  assetPrefix?: string;
  /** User Svelte config (loaded from `svelte.config.js`). Its `compilerOptions` are merged into the framework's defaults. */
  svelteConfig?: MochiSvelteConfig;
  /** Which compiler emits component JS. `'rsvelte'` needs the optional adapter package. Default: `'svelte'`. */
  svelteCompiler?: MochiSvelteCompiler;
  /** User-injected markdown integration. When unset, `.md`/`.svx` imports are not handled. */
  markdown?: MarkdownConfig;
  /** Run the whole-program svelte-shaker pass before compiling. Production only — `prepareShake()` is a no-op in dev. */
  optimize?: boolean | MochiSvelteShakerOptions;
  /** Which minifier prints the client bundle. `'oxc'` (experimental) needs the optional `oxc-minify` package. Default: `'bun'`. */
  minifier?: MochiJsMinifier;
  /** See `MochiServeOptions.barrelWarnings`. */
  barrelWarnings?: boolean | MochiBarrelWarningOptions;
  /** See `MochiServeOptions.fonts`. */
  fonts?: MochiFontOptions;
  /**
   * Buffers barrel offenders so a one-shot `mochi-framework build` can emit them as one grouped summary via
   * `flushBarrelWarnings()`. A live server compiles lazily with no end-of-build flush point, so buffered warnings
   * would never surface there. Default: `false`.
   */
  bufferBarrelWarnings?: boolean;
  /** Mixed into every island name, for a registry that serves an app next to another one. Default: none. */
  islandNamespace?: string;
}

// Runs once per compiled-component entry (compileAll / fromManifest) so renderComponent reads these lookups instead of
// rebuilding three collections on every render.
export function indexHydratables(hydratables: HydratableComponent[]): {
  hydratablesByName: Map<string, HydratableComponent>;
  hydratablesByPath: Map<string, HydratableComponent[]>;
  islandPaths: Set<string>;
} {
  // Multi-valued by path: a single file can back several islands (named exports).
  const byPath = new Map<string, HydratableComponent[]>();
  for (const h of hydratables) {
    const list = byPath.get(h.resolvedPath);
    if (list) {
      list.push(h);
    } else {
      byPath.set(h.resolvedPath, [h]);
    }
  }
  return {
    hydratablesByName: new Map(hydratables.map((h) => [h.name, h])),
    hydratablesByPath: byPath,
    islandPaths: new Set(hydratables.map((h) => h.resolvedPath)),
  };
}

/** A compiled component module: its default export, plus the named exports that back named-export islands. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SsrModule = { default: any } & Record<string, any>;

export class RegistryCore {
  protected compiledComponents: Map<
    string,
    {
      // Named exports alongside `default` back named-export islands.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      module: { default: any } & Record<string, any>;
      cssComponents: Set<string>;
      hydratables: HydratableComponent[];
      // Island lookups derived once from `hydratables` at compile time and reused
      // on every render (renderComponent), instead of rebuilt per render.
      hydratablesByName: Map<string, HydratableComponent>;
      hydratablesByPath: Map<string, HydratableComponent[]>;
      islandPaths: Set<string>;
      // Absolute path to the compiled `.server.js` on disk. Recorded from the
      // build's metafile (not reconstructed from the source basename) so two
      // entrypoints sharing a basename — e.g. PageOne.svelte in two demo
      // folders — resolve to their own distinct, hashed outputs.
      ssrPath: string;
    }
  > = new Map();
  protected hydratableComponents: HydratableComponent[] = [];
  /**
   * Prebuilt, minified ServerIsland inline web-component script, set by `build()` and restored by `fromManifest` so the
   * runtime skips the startup `Bun.build`. Left undefined where `Mochi.serve()` builds it on demand instead.
   */
  serverIslandClientJs?: string;
  /** Disk path recorded for the manifest; see `serverIslandClientJs`. */
  protected serverIslandScriptFile?: string;
  protected componentEntryUrls: Map<string, string> = new Map();
  protected islandBootstrapUrl: string | null = null;
  protected debugBarUrl: string | null = null;
  protected debugBarBundle: DebugBarBundle | null = null;
  protected debugBarBuildPromise: Promise<DebugBarBundle> | null = null;
  protected clientFiles: Map<string, string> = new Map();
  /** Maps component file path → CSS URL */
  protected cssFileUrls: Map<string, string> = new Map();
  /** Component path → the key its SSR output reports through `markRenderedCss`; absent for components whose CSS is never pruned (global rules, no styles). */
  protected trackedCss: Map<string, string> = new Map();
  /** Hydrated island path → every styled component in its import graph, all linked whenever the island renders so a client-only branch stays styled. */
  protected islandCss: Map<string, Set<string>> = new Map();
  /**
   * Last-extracted raw CSS per component path, letting `compileAll`'s write-CSS-files loop decide on content equality
   * rather than mere presence in `cssFileUrls` — otherwise an HMR recompile of a child short-circuits and leaves the stale hashed URL.
   */
  protected cssRawByPath: Map<string, string> = new Map();
  /** Maps stylesheet variant → served URL (e.g. /import-css/inter-<hash>.css). A variant is a resolved CSS-import path, with `#<hash>` appended when it was bundled for a font-subset request. */
  protected importedCssUrls: Map<string, string> = new Map();
  /** Maps page entry .svelte path → the stylesheet variants it links */
  protected entryImportedCss: Map<string, Set<string>> = new Map();
  /**
   * Maps page entry path → every absolute file that contributed to its SSR bundle, taken from Bun's metafile, so the dev
   * watcher's `recompileChanged()` invalidates only the pages whose dep graph contains the changed file.
   */
  protected entryDeps: Map<string, Set<string>> = new Map();
  /** A prerendered module's imports vanish from the bundle, so the metafile cannot say which first-party files feed it. */
  protected prerenderInputs: Map<string, Set<string>> = new Map();
  protected clientStats: {
    outputs: {
      name: string;
      size: number;
      inputs: { path: string; size: number }[];
      imports: string[];
    }[];
  } | null = null;
  /** Stats for side-effect CSS bundles, merged into clientStats at read time. */
  protected importedCssStats: {
    name: string;
    size: number;
    inputs: { path: string; size: number }[];
    imports: string[];
  }[] = [];
  /** Maps server island component name → resolved file path */
  protected serverIslandPaths: Map<string, string> = new Map();
  /** Maps server island component name → the export it renders, when not `default` (named exports only). */
  protected serverIslandExports: Map<string, string> = new Map();
  /** Maps served asset URL → emitted asset for locally-imported images (`import x from './x.png'`). */
  protected localImageAssets: Map<string, LocalImageAsset> = new Map();
  /** Maps served font URL → binary font extracted from a bundled CSS import's `data:` URIs. */
  protected fontAssets: Map<string, { diskPath: string; contentType: string }> = new Map();
  /** Superseded font URLs, kept so dev HTML rendered before a re-bundle keeps resolving them. */
  protected readonly devStaleFontAssets: Map<string, { diskPath: string; contentType: string }> = new Map();
  /** Maps subsetted stylesheet variant → the stylesheet it bundles and the merged request it was built for, which a re-bundle needs to reproduce it. */
  protected readonly importedCssSubsets: Map<string, { cssPath: string; groups: FontSubsetGroup[] }> = new Map();
  /** Font-subset warnings already printed, so one that many pages share is reported once. */
  protected readonly fontSubsetWarnings: Set<string> = new Set();
  /** Dev only: the browser-side missing-glyph check, built when the first subsetted stylesheet is bundled so an app without one never builds it. */
  fontSubsetCheckClientJs = '';
  /** Dev only: maps stylesheet variant → the subsetted faces it declares, for the browser-side missing-glyph check. */
  protected readonly importedCssSubsetFaces: Map<string, FontSubsetFace[]> = new Map();
  /** Maps served URL → non-font asset Bun emitted beside a bundled stylesheet; content-hashed by the bundler, so never retired. */
  protected readonly importCssAssets: Map<string, { diskPath: string; contentType: string }> = new Map();
  /** Maps stylesheet variant → served URLs of its preload-worthy extracted fonts (woff2, latin-visible). */
  protected importedCssFontPreloads: Map<string, string[]> = new Map();
  /** Tail of the serialized `bundleImportedCss` chain; see the comment there for why batches may not overlap. */
  protected importedCssBatches: Promise<unknown> = Promise.resolve();
  readonly development: boolean;
  /** Set by `fromManifest()`; distinguishes a prebuilt-manifest boot from a live, compile-on-demand one. */
  loadedFromManifest = false;
  /** Files `publicDir` held when this manifest was built; see `MochiManifest.publicFileCount`. 0 when not loaded from one. */
  publicFileCountAtBuild = 0;
  readonly debugBarEnabled: boolean;
  readonly outDir: string;
  readonly assetPrefix: string;
  svelteConfig: MochiSvelteConfig;
  protected readonly svelteCompiler: MochiSvelteCompiler | undefined;
  readonly markdown: MarkdownConfig | undefined;
  readonly optimize: boolean | MochiSvelteShakerOptions;
  readonly minifier: MochiJsMinifier;
  protected warnedOxcFallback = false;
  protected readonly fontInlineThreshold: number;
  protected readonly fontDropLegacyWoff: boolean;
  protected readonly barrelWarningsEnabled: boolean;
  protected readonly barrelIgnore: Set<string>;
  protected readonly barrelMinBytes: number;
  protected readonly barrelBuffering: boolean;
  /** Packages already warned about this process, so the warning fires once, not on every rebuild. */
  protected readonly warnedBarrels = new Set<string>();
  protected readonly warnedRetainedStubs = new Set<string>();
  protected readonly warnedOxcDroppedCalls = new Set<string>();
  /** Buffer used when `bufferBarrelWarnings` is on: barrels collected across the build, flushed as one grouped summary by `flushBarrelWarnings()`. */
  protected pendingBarrels: HeavyBarrel[] = [];
  /** absPath → slimmed component source from the last `prepareShake()`, already preprocessed; empty when shaking is off. */
  protected shakenSources: Map<string, string> = new Map();
  /** The entrypoints `shakenSources` is valid for; any other one compiles in `originals`. */
  protected shakenEntries: Set<string> = new Set();
  /** Compiles and renders, from original sources, whatever the shake did not see; created by the first such entrypoint. */
  protected originals: RegistryCore | undefined;
  protected readonly islandNamespace: string;
  protected errors: MochiCompileError[] = [];
  /** Bumped each time `buildClientBundle()` runs; read+reset by `recompileAll()`. */
  protected clientBundleCallCount = 0;
  /** Instance-scoped so two registries with different markdown/preprocessor config can't serve each other stale output for the same path — see {@link CompileCache}. */
  readonly compileCache = new CompileCache();

  constructor(opts: ComponentRegistryOptions = {}) {
    this.development = opts.development ?? true;
    this.debugBarEnabled = this.development && (opts.debugBar ?? true);
    // A relative outDir resolves against whoever's cwd asks, and compile and `toManifest()` ask at different moments, so
    // a `process.chdir()` in between would make every artifact look like it escaped the out-dir and bake absolute paths
    // into an otherwise relocatable build.
    this.outDir = resolveOutDir(opts.outDir ?? './.mochi');
    this.assetPrefix = normalizeAssetPrefix(opts.assetPrefix);
    this.svelteConfig = opts.svelteConfig ?? {};
    this.svelteCompiler = opts.svelteCompiler;
    this.markdown = opts.markdown;
    this.optimize = opts.optimize ?? false;
    this.minifier = opts.minifier === undefined ? resolveJsMinifier() : parseJsMinifier(opts.minifier, 'ComponentRegistry({ minifier })');
    this.fontInlineThreshold = opts.fonts?.inlineThreshold ?? 4096;
    this.fontDropLegacyWoff = opts.fonts?.dropLegacyWoff ?? true;
    const bw = opts.barrelWarnings;
    this.barrelWarningsEnabled = bw !== false;
    this.barrelIgnore = new Set(typeof bw === 'object' ? (bw.ignore ?? []) : []);
    this.barrelMinBytes = (typeof bw === 'object' ? bw.minBytes : undefined) ?? 50 * 1024;
    this.barrelBuffering = opts.bufferBarrelWarnings ?? false;
    this.islandNamespace = opts.islandNamespace ?? '';
  }

  /** The registry whose pages emit the server island `name`. It has to render it too, because a document can run only one browser bundle. */
  getServerIslandOwner(name: string): RegistryCore {
    return this.originals?.serverIslandPaths.has(name) ? this.originals : this;
  }

  getServerIslandPath(name: string): string | undefined {
    return this.serverIslandPaths.get(name);
  }

  /** The named export a server island renders; undefined means the module's default export. */
  getServerIslandExport(name: string): string | undefined {
    return this.serverIslandExports.get(name);
  }

  /** Number of pages currently in the compile cache (used by the dev watcher's recompile events). */
  getPageCount(): number {
    return this.compiledComponents.size;
  }

  getServerIslandPaths(): Map<string, string> {
    return this.serverIslandPaths;
  }

  /** Asset URL of a component's compiled scoped CSS, by resolved path (none if it has no styles). */
  getComponentCssUrl(componentPath: string): string | undefined {
    return this.cssFileUrls.get(sourcePath(componentPath));
  }

  /** Emitted assets for locally-imported images, keyed by served URL. */
  getLocalImageAssets(): Map<string, LocalImageAsset> {
    return this.localImageAssets;
  }

  /**
   * Compile a single page entrypoint, delegating to `compileAll` so a lazy caller (`renderComponent`, a server-island
   * fetch) can trigger one compile in isolation. Boot-time and dev-watcher paths should call `compileAll` with the full
   * entrypoint set instead, which yields one shared SSR bundle via Bun's `splitting: true`.
   */
  async compile(filename: string, opts: { force?: boolean } = {}): Promise<void> {
    await this.compileAll([filename], opts);
  }

  evict(componentPath: string): void {
    const key = sourcePath(componentPath);
    this.compiledComponents.delete(key);
    this.entryDeps.delete(key);
    this.entryImportedCss.delete(key);
  }

  isCompiled(componentPath: string): boolean {
    return this.compiledComponents.has(sourcePath(componentPath));
  }

  /**
   * Compile whatever `filenames` the registry doesn't hold yet. The compiler lives in `ComponentRegistry`, so a registry
   * restored from a manifest loads it only on a miss — and a compiled binary, which leaves it out, can only fail.
   */
  async compileAll(filenames: string[], opts: { force?: boolean; deferClientBundle?: boolean } = {}): Promise<void> {
    const missing = opts.force ? filenames : filenames.filter((f) => !this.compiledComponents.has(sourcePath(f)));
    if (missing.length === 0) {
      return;
    }
    if (typeof MOCHI_STANDALONE === 'undefined') {
      const { ComponentRegistry } = await import('../compiler/ComponentRegistry');
      // In place, so every closure that captured this registry sees the compiler; the subclass declares no fields of its own.
      Object.setPrototypeOf(this, ComponentRegistry.prototype);
      return this.compileAll(filenames, opts);
    }
    throw new Error(
      `${missing.map((f) => relForDisplay(sourcePath(f))).join(', ')} ${missing.length === 1 ? 'is' : 'are'} not in this binary's prebuilt manifest, and a compiled binary has no Svelte compiler. ` +
        `Render ${missing.length === 1 ? 'it' : 'them'} from a route, or move an email template into src/emails/, so \`mochi-framework build\` compiles ${missing.length === 1 ? 'it' : 'them'}.`,
    );
  }

  /**
   * Stateless SSR for email templates. It leaves `ctx.islandProps` alone and runs outside any ambient request context, so
   * `getRequestContext()` throws inside the template whatever the call site and no page render can interleave. Islands are
   * a hard error, since email clients run no JS and can't make the follow-up request a deferred island needs.
   */
  async renderStatic(filename: string, props?: Record<string, unknown>): Promise<StaticRenderResult> {
    await this.compile(filename);
    const key = sourcePath(filename);
    const entry = this.compiledComponents.get(key);
    if (!entry && this.originals) {
      return this.originals.renderStatic(filename, props);
    }
    if (!entry) {
      throw new Error(`renderStatic: failed to compile ${filename}`);
    }
    const { module: mod, cssComponents, hydratables } = entry;

    // Island guard (pre-render): import-graph based, so it fires even for an
    // island behind a false `{#if}` — deterministic and props-independent.
    if (hydratables.length > 0) {
      const names = hydratables.map((h) => h.displayName).join(', ');
      throw new Error(
        `Email templates can't contain islands (${names}). mochi:hydrate* / mochi:clientOnly need client JS, which an email can't run — render the content inline instead.`,
      );
    }

    const development = this.development;
    const componentBaseName = path.basename(filename, path.extname(filename));
    // Keep <svelte:boundary> functional during SSR (Svelte 5.51+). Email needs
    // none of the client-hydration bookkeeping `renderComponent`'s
    // `transformError` carries — just log and degrade.
    const transformError = (err: unknown): Error => {
      const e = err instanceof Error ? err : new Error(String(err));
      logger.error(`Email SSR error in ${componentBaseName}: ${e.message}`);
      return development ? e : new Error('Email render error');
    };

    // Detached from any ambient request context (see `renderDetached`). body/head are read inside the callback so
    // materialization also happens in the cleared scope, returning plain strings rather than the live render object.
    const { body, head } = await renderDetached(async () => {
      const rendered = await render(mod.default, { ...(props ? { props } : {}), transformError });
      return { body: rendered.body, head: rendered.head };
    });

    let output = body;

    // Server-island guard (post-render): no per-entry metadata to check up
    // front, so detect the emitted placeholder in the rendered output.
    //
    // TODO: make this pre-render like the hydratable guard above. Post-render means a `mochi:defer` behind a branch
    // that never renders slips through here, so the "even behind a branch that never renders" promise in the email
    // docs holds only via the build's import-graph check — which a dev-mode app never runs. Needs `entryServerIslands`
    // stored on `compiledComponents` plus a manifest field so the prebuilt path carries it too, i.e. a schema change.
    if (output.includes('<mochi-server-island')) {
      throw new Error(`Email templates can't contain server islands (mochi:defer*) — they load over a follow-up request an email can't make. Render the content inline instead.`);
    }

    output = output.replaceAll('__MOCHI_ASSET_PREFIX__', this.assetPrefix);

    const cssUrls: string[] = [];
    for (const componentPath of cssComponents) {
      const cssUrl = this.cssFileUrls.get(componentPath);
      if (cssUrl) {
        cssUrls.push(cssUrl);
      }
    }
    // Side-effect CSS imports reachable from this entry (e.g. @fontsource fonts).
    const imported = this.entryImportedCss.get(key);
    if (imported) {
      for (const cssPath of imported) {
        const url = this.importedCssUrls.get(cssPath);
        if (url) {
          cssUrls.push(url);
        }
      }
    }

    return {
      body: stripHydrationMarkers(output),
      head: stripHydrationMarkers(head ?? ''),
      cssUrls,
    };
  }

  async renderComponent(
    filename: string,
    props?: Record<string, unknown>,
    opts?: { stripMarkers?: boolean; idPrefix?: string; exportName?: string; context?: Map<unknown, unknown> },
  ): Promise<RenderResult> {
    await this.compile(filename);
    const entryKey = sourcePath(filename);
    const entry = this.compiledComponents.get(entryKey);
    if (!entry && this.originals) {
      return this.originals.renderComponent(filename, props, opts);
    }
    const { module: mod, cssComponents, hydratables, hydratablesByName, hydratablesByPath, islandPaths } = entry!;

    const development = this.development;
    const componentBaseName = path.basename(filename, path.extname(filename));
    // `transformError` is what makes `<svelte:boundary>` functional during SSR (Svelte 5.51+); without it boundaries are
    // server-side no-ops and one island throw takes down the page render. Returning an Error lets user `failed` snippets
    // use `error instanceof Error`, and `message` is made enumerable so it survives the `JSON.stringify` below while
    // `stack` stays non-enumerable and unleaked.
    const transformError = (err: unknown): Error => {
      const e = err instanceof Error ? err : new Error(String(err));
      logger.error(`Island SSR error in ${componentBaseName}: ${e.message}`);
      mochiEvents.emit('island:error', {
        componentName: componentBaseName,
        islandId: undefined,
        kind: 'hydratable',
        message: e.message,
        stack: development ? e.stack : undefined,
      });
      const out = development ? e : new Error('Island error');
      // Svelte writes a sentinel comment at every boundary so client hydration knows which branch was rendered:
      //   <!--[-->          children rendered normally
      //   <!--[!-->         pending snippet (HYDRATION_START_ELSE)
      //   <!--[?<json>-->   failed snippet (HYDRATION_START_FAILED), thrown error JSON-stringified into <json>
      // The client parses `<json>` back out and re-runs the `failed` snippet with it during hydration. `message` is
      // non-enumerable by default, so without this `defineProperty` the stringify yields `{}` and the injected
      // `<mochi-island-failure data-message={error.message}>` hydrates with an empty message.
      Object.defineProperty(out, 'message', {
        value: out.message,
        enumerable: true,
        writable: true,
        configurable: true,
      });
      return out;
    };

    const renderOptions: {
      props?: Record<string, unknown>;
      transformError: typeof transformError;
      idPrefix?: string;
      context?: Map<unknown, unknown>;
      csp?: { nonce: string };
    } = {
      transformError,
    };
    if (props) {
      renderOptions.props = props;
    }
    // Svelte inlines a <script> for hydratable() values, which a nonce-based CSP would otherwise block.
    const cspNonce = getCspNonce();
    if (cspNonce) {
      renderOptions.csp = { nonce: cspNonce };
    }
    if (opts?.idPrefix) {
      renderOptions.idPrefix = opts.idPrefix;
    }
    if (opts?.context) {
      renderOptions.context = opts.context;
    }

    // Each render owns the whole `islandProps` map: `emitIslandProps` fills it during this `render()` and the
    // HTMLRewriter pass below drains it, so clearing up front keeps sequential same-ctx renders self-contained — an
    // error page after a failed render, an action's POST re-render.
    const ctx = requestContext.getStore();
    if (ctx) {
      ctx.islandProps.clear();
      ctx.islandPropsPrefix = opts?.idPrefix;
    }
    // Filled by `markRenderedCss` as styled components initialise. A render whose whole tree hydrates (an also-hydrate
    // island's standalone render) keeps every stylesheet, since any component in it may render client-side.
    let renderedCss: Set<string> | undefined;
    if (ctx && opts?.context?.get(HYDRATABLE_CONTEXT_KEY) !== true) {
      renderedCss = ctx.renderedCss ??= new Set();
      renderedCss.clear();
    }

    const component = opts?.exportName && opts.exportName !== 'default' ? mod[opts.exportName] : mod.default;
    if (!component) {
      throw new Error(
        `renderComponent: ${filename} has no export "${opts?.exportName ?? 'default'}" — the compiled module and the island registry disagree (stale manifest or removed export).`,
      );
    }
    const { body, head } = await render(component, renderOptions);

    let output = body;

    // Track which islands are lazy (have CSS_URL placeholders) during replacement
    const lazyIslandPaths = new Set<string>();
    let hasServerCssPlaceholders = false;
    // Placeholders only exist in island wrapper attributes, so one probe spares island-free pages four full-body scans.
    if (output.includes('__MOCHI_')) {
      output = output.replace(/__MOCHI_COMPONENT_URL__(\w+)__/g, (_, name: string) => this.componentEntryUrls.get(name) ?? '');

      output = output.replace(/__MOCHI_CSS_URL__(\w+)__/g, (_, name: string) => {
        const h = hydratablesByName.get(name);
        if (h) {
          lazyIslandPaths.add(h.resolvedPath);
          return this.cssFileUrls.get(h.resolvedPath) ?? '';
        }
        return '';
      });

      output = output.replace(/__MOCHI_SERVER_CSS_URL__(\w+)__/g, (_, name: string) => {
        hasServerCssPlaceholders = true;
        const resolvedPath = this.serverIslandPaths.get(name);
        return resolvedPath ? (this.cssFileUrls.get(resolvedPath) ?? '') : '';
      });

      output = output.replaceAll('__MOCHI_ASSET_PREFIX__', this.assetPrefix);
    }

    const shouldStrip = opts?.stripMarkers !== false && hydratables.length === 0;
    const hasIslandsOrServerIslands = hydratables.length > 0 || hasServerCssPlaceholders;

    // Indexed by ref id so the rewriter below emits each payload as a `<script type="application/json">` block just
    // before the first island referencing it — HTMLRewriter visits elements in document order, so the first callback for
    // a given `props-ref` is that payload's first island. Byte-identical payloads share one block, tagged `data-shared`.
    const propsById = new Map<string, { json: string; emitCount: number }>();
    if (ctx) {
      for (const [json, entry] of ctx.islandProps) {
        propsById.set(entry.id, { json, emitCount: entry.emitCount });
      }
    }
    const emittedProps = new Set<string>();

    // Single HTMLRewriter pass: inject island props blocks, collect rendered
    // island names, detect server islands, and conditionally strip page-level
    // hydration markers.
    const renderedIslandNames = new Set<string>();
    let hasServerIslands = false;
    if (hasIslandsOrServerIslands || shouldStrip) {
      let islandDepth = 0;
      const rewriter = new HTMLRewriter();
      if (hasIslandsOrServerIslands) {
        rewriter
          .on('mochi-hydratable-island', {
            element(el) {
              islandDepth++;
              el.onEndTag(() => {
                islandDepth--;
              });
              const raw = el.getAttribute('component-name');
              if (raw) {
                renderedIslandNames.add(raw);
              }
              injectIslandPropsBlock(el, propsById, emittedProps);
            },
          })
          .on('mochi-server-island', {
            element(el) {
              islandDepth++;
              el.onEndTag(() => {
                islandDepth--;
              });
              hasServerIslands = true;
            },
          });
      }
      if (shouldStrip) {
        rewriter.onDocument({
          comments(comment) {
            if (islandDepth === 0 && isSvelteMarker(comment.text)) {
              comment.remove();
            }
          },
        });
      }
      output = rewriter.transform(output);
    }

    let debugBarData: RenderResult['debugBarData'];
    if (ctx?.debugBarData) {
      debugBarData = { ...ctx.debugBarData };

      if (this.debugBarEnabled && this.clientStats) {
        const urlToComponent = new Map<string, string>();
        for (const [name, url] of this.componentEntryUrls) {
          urlToComponent.set(url, name);
        }
        // Island identity keys are `<localName>_<hash>`; show the bare local name
        // in the debug bar's bundle list instead of the hashed key.
        const displayByKey = new Map(this.hydratableComponents.map((h) => [h.name, h.displayName]));
        const pageHasIslands = hydratables.length > 0;
        const bundles: NonNullable<typeof debugBarData.bundles> = [];
        const outputByName = new Map(this.clientStats.outputs.map((o) => [o.name, o]));

        // Code splitting hoists anything two entries share into a `chunk-*.js`, but a chunk only
        // reaches the browser if one of *this page's* entries imports it. Walk the import graph
        // from the bootstrap plus the islands actually rendered here, so the panel reports (and
        // totals) the bytes the page really ships rather than every chunk in the build.
        const clientPrefix = `${this.assetPrefix}/client/`;
        const entryRoots: string[] = [];
        if (pageHasIslands && this.islandBootstrapUrl) {
          entryRoots.push(this.islandBootstrapUrl.slice(clientPrefix.length));
        }
        for (const name of renderedIslandNames) {
          const entryUrl = this.componentEntryUrls.get(name);
          if (entryUrl) {
            entryRoots.push(entryUrl.slice(clientPrefix.length));
          }
        }
        const reachable = RegistryCore.reachableOutputNames(entryRoots, outputByName);
        for (const output of this.clientStats.outputs) {
          const url = `${this.assetPrefix}/client/${output.name}`;
          if (url === this.islandBootstrapUrl) {
            if (!pageHasIslands) {
              continue;
            }
            const wcInputs = this.collectWebComponentInputs(output, outputByName);
            const wcSize = wcInputs.reduce((sum, i) => sum + i.size, 0);
            bundles.push({
              url,
              label: 'Island runtime',
              sizeBytes: wcSize,
              kind: 'bootstrap',
              inputs: cleanInputs(wcInputs),
            });
          } else {
            const compName = urlToComponent.get(url);
            const cleaned = cleanInputs(output.inputs);
            const nonWc = cleaned.filter((i) => !i.path.includes('web-components/'));
            const wcDeduct = cleaned.reduce((s, i) => s + (i.path.includes('web-components/') ? i.size : 0), 0);
            if (compName) {
              if (!renderedIslandNames.has(compName)) {
                continue;
              }
              bundles.push({ url, label: displayByKey.get(compName) ?? compName, sizeBytes: output.size - wcDeduct, kind: 'island', inputs: nonWc });
            } else {
              if (!reachable.has(output.name)) {
                continue;
              }
              bundles.push({ url, label: output.name, sizeBytes: output.size - wcDeduct, kind: 'chunk', inputs: nonWc });
            }
          }
        }
        debugBarData.bundles = bundles;
      }
    }

    // Every styled component below a rendered island stays linked whether or not SSR reached it. A deferred island's
    // placeholder keeps nothing: its fragment names the stylesheets it rendered, and the wrapper loads them before the swap.
    let islandCssNeeds: Set<string> | undefined;
    if (renderedCss) {
      for (const name of renderedIslandNames) {
        const h = hydratablesByName.get(name);
        const needs = h && this.islandCss.get(h.resolvedPath);
        if (needs) {
          islandCssNeeds ??= new Set();
          for (const p of needs) {
            islandCssNeeds.add(p);
          }
        }
      }
    }

    const cssUrls: string[] = [];
    for (const componentPath of cssComponents) {
      const cssUrl = this.cssFileUrls.get(componentPath);
      if (!cssUrl) {
        continue;
      }
      if (lazyIslandPaths.has(componentPath)) {
        continue;
      }
      const trackedKey = renderedCss ? this.trackedCss.get(componentPath) : undefined;
      const rendered = trackedKey !== undefined && renderedCss!.has(trackedKey);
      if (islandPaths.has(componentPath) && !rendered && !islandCssNeeds?.has(componentPath)) {
        const hs = hydratablesByPath.get(componentPath);
        if (hs && hs.every((h) => !renderedIslandNames.has(h.name))) {
          continue;
        }
      }
      if (trackedKey !== undefined && !rendered && !islandCssNeeds?.has(componentPath)) {
        continue;
      }
      cssUrls.push(cssUrl);
    }

    // Append URLs for side-effect CSS imports reachable from this entry
    // (e.g. @fontsource fonts imported in a page's <script>).
    // Deduped: two CSS imports sharing a font produce the same content-hashed URL, and a duplicate would burn one of
    // the FONT_PRELOAD_MAX slots.
    const fontPreloadUrls = new Set<string>();
    const fontSubsetFaces: FontSubsetFace[] = [];
    const imported = this.entryImportedCss.get(entryKey);
    if (imported) {
      for (const cssPath of imported) {
        const url = this.importedCssUrls.get(cssPath);
        if (url) {
          cssUrls.push(url);
        }
        const preloads = this.importedCssFontPreloads.get(cssPath);
        if (preloads) {
          for (const preloadUrl of preloads) {
            fontPreloadUrls.add(preloadUrl);
          }
        }
        fontSubsetFaces.push(...(this.importedCssSubsetFaces.get(cssPath) ?? []));
      }
    }

    // Collapse the doubled-marker Svelte SSR bug (`$state` arrays + `{@attach}`); only island wrappers can carry it,
    // so island-free renders skip the scan.
    const normalized = hydratables.length > 0 ? normalizeIslandHydrationMarkers(output) : output;
    const headStr = head ?? '';
    return {
      body: normalized,
      head: shouldStrip ? stripHydrationMarkers(headStr) : headStr,
      cssUrls,
      fontPreloadUrls: [...fontPreloadUrls],
      fontSubsetFaces: fontSubsetFaces.length > 0 ? fontSubsetFaces : undefined,
      // Gated on wrappers actually present in the output — the entry's compile-time hydratables may all sit in branches
      // this render never took.
      bootstrapUrl: renderedIslandNames.size > 0 ? this.islandBootstrapUrl : null,
      hasServerIslands,
      debugBarData,
    };
  }

  /** Output names reachable from `roots` by following static imports, roots included. */
  private static reachableOutputNames(roots: string[], outputByName: Map<string, { imports: string[] }>): Set<string> {
    const visited = new Set<string>();
    const queue = [...roots];
    while (queue.length > 0) {
      const name = queue.pop()!;
      if (visited.has(name)) {
        continue;
      }
      visited.add(name);
      const dep = outputByName.get(name);
      if (dep) {
        queue.push(...dep.imports);
      }
    }
    return visited;
  }

  private collectWebComponentInputs(
    entry: { inputs: { path: string; size: number }[]; imports: string[] },
    outputByName: Map<string, { inputs: { path: string; size: number }[]; imports: string[] }>,
  ): { path: string; size: number }[] {
    const merged = new Map<string, number>();
    const addInputs = (inputs: { path: string; size: number }[]) => {
      for (const i of inputs) {
        if (i.path.includes('web-components/')) {
          merged.set(i.path, (merged.get(i.path) ?? 0) + i.size);
        }
      }
    };
    addInputs(entry.inputs);
    for (const name of RegistryCore.reachableOutputNames(entry.imports, outputByName)) {
      const dep = outputByName.get(name);
      if (dep) {
        addInputs(dep.inputs);
      }
    }
    return [...merged.entries()].map(([p, s]) => ({ path: p, size: s })).sort((a, b) => b.size - a.size);
  }

  /** Get the client entry URL for a hydratable component by name. */
  getComponentEntryUrl(name: string): string | undefined {
    return this.componentEntryUrls.get(name);
  }

  getIslandBootstrapUrl(): string | null {
    return this.islandBootstrapUrl;
  }

  getClientFile(urlPath: string): string | undefined {
    return this.clientFiles.get(urlPath) ?? this.originals?.getClientFile(urlPath);
  }

  getFontAsset(urlPath: string): { diskPath: string; contentType: string } | undefined {
    return this.fontAssets.get(urlPath) ?? this.devStaleFontAssets.get(urlPath) ?? this.originals?.getFontAsset(urlPath);
  }

  /** A non-font asset Bun wrote beside a bundled stylesheet, served from where that stylesheet's relative `url()` lands. */
  getImportedCssAsset(urlPath: string): { diskPath: string; contentType: string } | undefined {
    return this.importCssAssets.get(urlPath) ?? this.originals?.getImportedCssAsset(urlPath);
  }

  getFontAssets(): Map<string, { diskPath: string; contentType: string }> {
    return this.fontAssets;
  }

  getClientFiles(): Map<string, string> {
    return this.clientFiles;
  }

  getClientStats() {
    if (!this.clientStats) {
      return this.importedCssStats.length > 0 ? { outputs: [...this.importedCssStats] } : null;
    }
    return { outputs: [...this.clientStats.outputs, ...this.importedCssStats] };
  }

  getDebugBarUrl(): string | null {
    return this.debugBarUrl;
  }

  getErrors(): MochiCompileError[] {
    return this.originals ? [...this.errors, ...this.originals.getErrors()] : this.errors;
  }

  /** Whether a served stylesheet URL is a variant bundled for a font-subset request. */
  isFontSubsetStylesheet(urlPath: string): boolean {
    return [...this.importedCssSubsets.keys()].some((variant) => this.importedCssUrls.get(variant) === urlPath);
  }

  /** Load a registry from a prebuilt manifest (production mode). `options` carries serve-time config a manifest can't: on-demand compiles (manifest misses) must honor it or they diverge from the build output. */
  static async fromManifest<T extends RegistryCore>(
    this: new (opts: ComponentRegistryOptions) => T,
    manifestPath: string,
    development: boolean = false,
    options: Pick<ComponentRegistryOptions, 'fonts'> = {},
  ): Promise<T> {
    const raw = await Bun.file(manifestPath).text();
    const manifest: MochiManifest = JSON.parse(raw);
    // build() always writes manifest.json at the out-dir root, so the manifest's
    // own directory *is* the build out-dir. Deriving the artifact root from the
    // manifest's own location makes the pairing intrinsic — there's no caller-
    // supplied out-dir that could desync from where the artifacts actually live.
    const artifactRoot = resolveOutDir(path.dirname(manifestPath));
    // Absolute entries are the escape hatch for artifacts that landed outside
    // the out-dir (toManifest() warns when it bakes one) — pass them through.
    const resolveManifestPath = (p: string): string => (path.isAbsolute(p) ? p : path.resolve(artifactRoot, p));
    return new this({
      development,
      outDir: artifactRoot,
      assetPrefix: manifest.assetPrefix,
      fonts: options.fonts,
      minifier: checkedMinifier(manifest, relForDisplay(manifestPath)),
    }).restore(manifest, {
      text: (p) => Bun.file(resolveManifestPath(p)).text(),
      file: resolveManifestPath,
      ssrPath: resolveManifestPath,
      ssrModule: async (p) => {
        if (typeof MOCHI_STANDALONE === 'undefined') {
          return import(Bun.pathToFileURL(resolveManifestPath(p)).href);
        }
        throw new Error(`Cannot import ${p} from disk in a compiled binary.`);
      },
    });
  }

  /** Load a registry from the build a compiled binary embeds; see `runtime/standalone.ts`. */
  static fromStandalone<T extends RegistryCore>(
    this: new (opts: ComponentRegistryOptions) => T,
    build: StandaloneBuild,
    options: Pick<ComponentRegistryOptions, 'fonts'> = {},
  ): Promise<T> {
    const where = 'the embedded manifest';
    const pick = <V>(table: Record<string, V>, p: string): V => {
      const value = Object.hasOwn(table, p) ? table[p] : undefined;
      if (value === undefined) {
        throw new Error(`[mochi] ${where} names ${p}, which the binary does not embed. Rebuild with \`mochi-framework build --compile\`.`);
      }
      return value;
    };
    const registry = new this({ development: false, assetPrefix: build.manifest.assetPrefix, fonts: options.fonts, minifier: checkedMinifier(build.manifest, where) });
    return registry.restore(build.manifest, {
      text: async (p) => pick(build.text, p),
      file: (p) => pick(build.files, p),
      ssrModule: (p) => pick(build.ssrModules, p)(),
      ssrPath: (p) => p,
    });
  }

  private async restore(manifest: MochiManifest, source: ArtifactSource): Promise<this> {
    this.loadedFromManifest = true;
    this.publicFileCountAtBuild = manifest.publicFileCount ?? 0;

    this.islandBootstrapUrl = manifest.bootstrapUrl;
    this.clientStats = manifest.stats;

    for (const [name, url] of Object.entries(manifest.componentEntryUrls)) {
      this.componentEntryUrls.set(name, url);
    }

    // Source keys go back to absolute. An on-demand compile (a manifest miss, or
    // a dev rebuild) always writes absolute keys, so decoding here is what lets
    // manifest-restored and freshly-compiled entries share one set of maps.
    for (const [componentPath, cssUrl] of Object.entries(manifest.cssFileUrls)) {
      this.cssFileUrls.set(decodeSourcePath(componentPath), cssUrl);
    }

    // Load all client files (JS + CSS) into memory
    for (const [urlPath, diskPath] of Object.entries(manifest.clientFiles)) {
      const content = await source.text(diskPath);
      this.clientFiles.set(urlPath, content);
    }

    // Restore side-effect CSS import mappings
    if (manifest.importedCssUrls) {
      for (const [cssPath, url] of Object.entries(manifest.importedCssUrls)) {
        this.importedCssUrls.set(decodeSourcePath(cssPath), url);
      }
    }
    if (manifest.fontAssets) {
      for (const [url, asset] of Object.entries(manifest.fontAssets)) {
        this.fontAssets.set(url, { ...asset, diskPath: source.file(asset.diskPath) });
      }
    }
    if (manifest.importCssAssets) {
      for (const [url, asset] of Object.entries(manifest.importCssAssets)) {
        this.importCssAssets.set(url, { ...asset, diskPath: source.file(asset.diskPath) });
      }
    }
    if (manifest.importedCssFontPreloads) {
      for (const [cssPath, urls] of Object.entries(manifest.importedCssFontPreloads)) {
        this.importedCssFontPreloads.set(decodeSourcePath(cssPath), urls);
      }
    }
    if (manifest.importedCssSubsets) {
      for (const [variant, subset] of Object.entries(manifest.importedCssSubsets)) {
        this.importedCssSubsets.set(decodeSourcePath(variant), { cssPath: decodeSourcePath(subset.cssPath), groups: subset.groups });
      }
    }
    if (manifest.entryImportedCss) {
      for (const [entryPath, cssPaths] of Object.entries(manifest.entryImportedCss)) {
        this.entryImportedCss.set(decodeSourcePath(entryPath), new Set(cssPaths.map((p) => decodeSourcePath(p))));
      }
    }
    // The encoded key is what the built SSR module reports verbatim, so it is kept as written rather than re-encoded.
    for (const key of manifest.trackedCss ?? []) {
      this.trackedCss.set(decodeSourcePath(key), key);
    }
    for (const [islandPath, paths] of Object.entries(manifest.islandCss ?? {})) {
      this.islandCss.set(decodeSourcePath(islandPath), new Set(paths.map((p) => decodeSourcePath(p))));
    }

    // Load SSR modules and populate compiledComponents
    for (const [filename, entry] of Object.entries(manifest.components)) {
      const mod = await source.ssrModule(entry.ssrModule);
      // Manifests written before exportName existed omit it — those islands are
      // all default imports, so normalize before anything indexes on it.
      const hydratables = entry.hydratables.map((h) => ({ ...h, exportName: h.exportName ?? 'default', resolvedPath: decodeSourcePath(h.resolvedPath) }));
      this.compiledComponents.set(decodeSourcePath(filename), {
        module: mod,
        cssComponents: new Set(entry.cssComponents.map((p) => decodeSourcePath(p))),
        hydratables,
        ...indexHydratables(hydratables),
        ssrPath: source.ssrPath(entry.ssrModule),
      });
      this.hydratableComponents.push(...hydratables);
    }

    // Load server island paths from manifest
    if (manifest.serverIslandPaths) {
      for (const [name, resolvedPath] of Object.entries(manifest.serverIslandPaths)) {
        this.serverIslandPaths.set(name, decodeSourcePath(resolvedPath));
      }
    }
    if (manifest.serverIslandExports) {
      for (const [name, exportName] of Object.entries(manifest.serverIslandExports)) {
        this.serverIslandExports.set(name, exportName);
      }
    }

    // Restore locally-imported image assets and repopulate the global request-time
    // registry so the serving process can stream/transform them from disk.
    if (manifest.localImageAssets) {
      for (const [url, asset] of Object.entries(manifest.localImageAssets)) {
        const diskPath = source.file(asset.diskPath);
        this.localImageAssets.set(url, { ...asset, diskPath });
        registerLocalImageAsset(url, { diskPath, contentType: asset.contentType });
      }
    }

    // Restore the prebuilt ServerIsland inline script so the runtime skips Bun.build.
    if (manifest.serverIslandScript) {
      this.serverIslandClientJs = await source.text(manifest.serverIslandScript);
    }

    return this;
  }
}

/** Where a manifest's out-dir-relative artifact paths are read from: the out-dir on disk, or the tables a binary embeds. */
interface ArtifactSource {
  text(p: string): Promise<string>;
  file(p: string): string;
  ssrModule(p: string): Promise<SsrModule>;
  ssrPath(p: string): string;
}

function checkedMinifier(manifest: MochiManifest, where: string): MochiJsMinifier {
  // The manifest layout is not forwards- or backwards-compatible: a mismatch
  // means the artifacts on disk are laid out for different loader rules, which
  // fails as a confusing "file not found" deep in the boot instead of here.
  if (manifest.version !== MANIFEST_VERSION) {
    throw new Error(
      `[mochi] Manifest at ${where} is version ${manifest.version}, but this mochi-framework runtime reads version ${MANIFEST_VERSION}. ` +
        `Build and serve with the same mochi-framework version, then re-run \`mochi-framework build\`.`,
    );
  }
  // Taken from the build, so a manifest-miss rebuild doesn't swap its chunks for another minifier's names.
  return parseJsMinifier(manifest.minifier, `${where} minifier`);
}
