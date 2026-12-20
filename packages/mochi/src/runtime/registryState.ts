import type { HydratableComponent } from '../compiler/svelteAstPreprocess';
import type { MochiCompileError } from '../compiler/compileErrors';
import type { LocalImageAsset } from '../image/types';
import type { FontSubsetGroup } from '../compiler/fontImportAttributes';
import type { CodepointRange } from '../compiler/cssAst';

/** A subsetted `@font-face`, as the dev-mode browser check needs it: which family, and which codepoints it can render. */
export interface FontSubsetFace {
  family: string;
  ranges: CodepointRange[];
}

export interface CompiledComponent {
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

export interface ClientStats {
  outputs: {
    name: string;
    size: number;
    inputs: { path: string; size: number }[];
    imports: string[];
  }[];
}

export interface ImportedCssStat {
  name: string;
  size: number;
  inputs: { path: string; size: number }[];
  imports: string[];
}

export interface ServedAsset {
  diskPath: string;
  contentType: string;
}

/**
 * Everything a registry serves from, whether `RegistryCompiler` compiled it or a manifest restored it. `RegistryCore`
 * owns one and reads it on every render; the compiler writes into the same object, so both always see one truth.
 */
export class RegistryState {
  compiledComponents: Map<string, CompiledComponent> = new Map();
  hydratableComponents: HydratableComponent[] = [];
  /**
   * Prebuilt, minified ServerIsland inline web-component script, set by `build()` and restored by `fromManifest` so the
   * runtime skips the startup `Bun.build`. Left undefined where `Mochi.serve()` builds it on demand instead.
   */
  serverIslandClientJs?: string;
  componentEntryUrls: Map<string, string> = new Map();
  islandBootstrapUrl: string | null = null;
  debugBarUrl: string | null = null;
  clientFiles: Map<string, string> = new Map();
  /** Maps component file path → CSS URL */
  cssFileUrls: Map<string, string> = new Map();
  /** Component path → the key its SSR output reports through `markRenderedCss`; absent for components whose CSS is never pruned (global rules, no styles). */
  trackedCss: Map<string, string> = new Map();
  /** Hydrated island path → every styled component in its import graph, all linked whenever the island renders so a client-only branch stays styled. */
  islandCss: Map<string, Set<string>> = new Map();
  /** Maps stylesheet variant → served URL (e.g. /import-css/inter-<hash>.css). A variant is a resolved CSS-import path, with `#<hash>` appended when it was bundled for a font-subset request. */
  importedCssUrls: Map<string, string> = new Map();
  /** Maps page entry .svelte path → the stylesheet variants it links */
  entryImportedCss: Map<string, Set<string>> = new Map();
  /**
   * Maps page entry path → every absolute file that contributed to its SSR bundle, taken from Bun's metafile, so the dev
   * watcher's `recompileChanged()` invalidates only the pages whose dep graph contains the changed file.
   */
  entryDeps: Map<string, Set<string>> = new Map();
  clientStats: ClientStats | null = null;
  /** Stats for side-effect CSS bundles, merged into clientStats at read time. */
  importedCssStats: ImportedCssStat[] = [];
  /** Maps server island component name → resolved file path */
  serverIslandPaths: Map<string, string> = new Map();
  /** Maps server island component name → the export it renders, when not `default` (named exports only). */
  serverIslandExports: Map<string, string> = new Map();
  /** Maps served asset URL → emitted asset for locally-imported images (`import x from './x.png'`). */
  localImageAssets: Map<string, LocalImageAsset> = new Map();
  /** Maps served font URL → binary font extracted from a bundled CSS import's `data:` URIs. */
  fontAssets: Map<string, ServedAsset> = new Map();
  /** Superseded font URLs, kept so dev HTML rendered before a re-bundle keeps resolving them. */
  readonly devStaleFontAssets: Map<string, ServedAsset> = new Map();
  /** Maps subsetted stylesheet variant → the stylesheet it bundles and the merged request it was built for, which a re-bundle needs to reproduce it. */
  readonly importedCssSubsets: Map<string, { cssPath: string; groups: FontSubsetGroup[] }> = new Map();
  /** Dev only: the browser-side missing-glyph check, built when the first subsetted stylesheet is bundled so an app without one never builds it. */
  fontSubsetCheckClientJs = '';
  /** Dev only: maps stylesheet variant → the subsetted faces it declares, for the browser-side missing-glyph check. */
  readonly importedCssSubsetFaces: Map<string, FontSubsetFace[]> = new Map();
  /** Maps served URL → non-font asset Bun emitted beside a bundled stylesheet; content-hashed by the bundler, so never retired. */
  readonly importCssAssets: Map<string, ServedAsset> = new Map();
  /** Maps stylesheet variant → served URLs of its preload-worthy extracted fonts (woff2, latin-visible). */
  importedCssFontPreloads: Map<string, string[]> = new Map();
  errors: MochiCompileError[] = [];
}
