import path from 'node:path';
import { compile, parse, type AST, type CompileOptions } from 'svelte/compiler';
import { walk } from 'zimmerframe';
import { relForDisplay } from '../utils';
import { sourcePathKey } from './sourcePathKey';
import type { ShakeGraph, ShakeModule } from './svelteShaker';

type Metafile = NonNullable<Awaited<ReturnType<typeof Bun.build>>['metafile']>;

/** Import specifier → key of every module it resolved to, across the SSR and client builds. */
type ResolvedImports = Map<string, Set<string>>;

const MARKDOWN_FILE = /\.(md|svx)$/;

const keyOf = (file: string): string => sourcePathKey(path.resolve(file));

/**
 * The component graph of an app, as observed from the bundles Bun really builds. The shaker removes what no call site it
 * is told about needs, so the graph has to hold every one of them: reading `.svelte` files off disk would miss a `mount()`
 * in a `.ts` module, a call site in markdown and markup that a preprocessor emits.
 */
export class ShakeCapture {
  /** Component key → its path and the source the compiler was given. */
  private readonly components = new Map<string, { id: string; code: string }>();
  /** Module key → its path and imports. */
  private readonly modules = new Map<string, { id: string; imports: ResolvedImports }>();
  private readonly divergent = new Set<string>();
  private readonly withFallback = new Set<string>();
  private readonly islands = new Set<string>();

  recordComponent(filePath: string, preprocessed: string): void {
    const key = keyOf(filePath);
    const known = this.components.get(key);
    if (known && known.code !== preprocessed) {
      this.divergent.add(filePath);
    }
    this.components.set(key, { id: filePath, code: preprocessed });
  }

  /** Islands given children. Mochi renders those as the fallback, but the island never reads them, so the shaker would find them unused. */
  recordFallbacks(islandPaths: Iterable<string>): void {
    for (const island of islandPaths) {
      this.withFallback.add(keyOf(island));
    }
  }

  /**
   * Every hydrated, client-only and deferred island. Its props outlive the build that folded them: a server island can be
   * rendered by path, and a manifest miss rebuilds the browser code from original sources.
   */
  recordIslands(islandPaths: Iterable<string>): void {
    for (const island of islandPaths) {
      this.islands.add(keyOf(island));
    }
  }

  /** `virtualEntries` are the generated modules that register an island: its props come from the markup that uses it, which is in the graph. */
  recordBuild(metafile: Metafile, virtualEntries: Iterable<string> = []): void {
    const generated = new Set([...virtualEntries].map(keyOf));
    for (const [input, imports] of resolvedImports(metafile)) {
      const key = keyOf(input);
      if (generated.has(key)) {
        continue;
      }
      let module = this.modules.get(key);
      if (!module) {
        module = { id: path.resolve(input), imports: new Map() };
        this.modules.set(key, module);
      }
      for (const [specifier, targets] of imports) {
        module.imports.set(specifier, new Set([...(module.imports.get(specifier) ?? []), ...targets]));
      }
    }
  }

  /**
   * Fail the build if it uses a component in a place the captured graph does not have: the shake was decided without that
   * call site, so what it needs may be gone.
   */
  assertCovers(metafile: Metafile, virtualEntries: Iterable<string> = []): void {
    const generated = new Set([...virtualEntries].map(keyOf));
    for (const [input, imports] of resolvedImports(metafile)) {
      const importer = keyOf(input);
      if (generated.has(importer)) {
        continue;
      }
      const known = new Set([...(this.modules.get(importer)?.imports.values() ?? [])].flatMap((targets) => [...targets]));
      for (const target of [...imports.values()].flatMap((targets) => [...targets])) {
        if ((this.components.has(target) || target.endsWith('.svelte')) && !known.has(target)) {
          // A key is lowercase on Windows, so name the file as Bun does.
          const used = Object.keys(metafile.inputs).find((file) => keyOf(file) === target);
          throw new Error(
            `[mochi] svelte-shaker: ${relForDisplay(path.resolve(input))} uses ${relForDisplay(used === undefined ? target : path.resolve(used))}, but did not when the app was analysed, so the optimized output could be wrong. ` +
              `Did a source file change during the build? Run it again.`,
          );
        }
      }
    }
  }

  /** `entrypoints` are rendered by path, with props no module of the graph shows. */
  async toGraph(entrypoints: string[], isExcluded: (id: string) => boolean): Promise<ShakeGraph> {
    if (this.divergent.size > 0) {
      const files = [...this.divergent].map(relForDisplay).join(', ');
      throw new Error(`the server and the client build preprocess these components differently, so one shaken source cannot serve both: ${files}`);
    }
    const entries = new Set(entrypoints.map(keyOf));
    for (const entry of entrypoints) {
      if (!this.modules.has(keyOf(entry))) {
        throw new Error(`Bun reported no module for the entrypoint ${relForDisplay(entry)}`);
      }
    }
    const included = this.leadingToComponents();
    const idOf = (key: string): string => this.components.get(key)?.id ?? this.modules.get(key)!.id;

    const modules = [...included].map(async (key): Promise<ShakeModule> => {
      const id = idOf(key);
      const imports: Record<string, string | null> = {};
      for (const [specifier, targets] of this.modules.get(key)!.imports) {
        const relevant = [...targets].filter((target) => included.has(target));
        if (relevant.length > 1) {
          throw new Error(`"${specifier}" in ${relForDisplay(id)} resolves to different components on the server and in the browser`);
        }
        imports[specifier] = relevant[0] === undefined ? null : idOf(relevant[0]);
      }
      const component = this.components.get(key);
      // Compiled from its original source, so nothing it passes on may be folded away: hand every import of it on to the
      // outside instead of showing the shaker its call sites.
      if (MARKDOWN_FILE.test(id) || (component && isExcluded(id))) {
        const code = Object.keys(imports)
          .map((specifier, i) => `export * as m${i} from ${JSON.stringify(specifier)};`)
          .join('\n');
        return { id, kind: 'js', code, imports, entry: true };
      }
      const code = component?.code ?? (await scriptSource(id));
      // Bun leaves an import out of the metafile when it drops it, as in `if (false)`, and then no bundle has it.
      for (const specifier of component ? svelteSpecifiers(code) : jsTranspiler.scanImports(code).map((imp) => imp.path)) {
        imports[specifier] ??= null;
      }
      return { id, kind: component ? 'svelte' : 'js', code, imports, entry: entries.has(key) || this.islands.has(key) };
    });
    return { modules: await Promise.all(modules), preserve: [...this.withFallback].filter((key) => included.has(key)).map(idOf) };
  }

  /** Keys of the components and of every module one can be reached from. */
  private leadingToComponents(): Set<string> {
    const importers = new Map<string, string[]>();
    for (const [key, { imports }] of this.modules) {
      for (const target of new Set([...imports.values()].flatMap((targets) => [...targets]))) {
        importers.set(target, [...(importers.get(target) ?? []), key]);
      }
    }
    // Bun loads what a side-effect-free barrel re-exports even when nobody imports it, then leaves it out of the bundle and
    // the metafile. `assertCovers` holds the real build to that.
    const found = new Set([...this.components.keys()].filter((key) => this.modules.has(key)));
    // A Set iterates over what is added to it during the loop.
    for (const key of found) {
      for (const importer of importers.get(key) ?? []) {
        found.add(importer);
      }
    }
    return found;
  }
}

function resolvedImports({ inputs, outputs }: Metafile): [input: string, imports: ResolvedImports][] {
  return Object.entries(inputs).map(([input, meta]) => {
    const imports: ResolvedImports = new Map();
    for (const imp of meta.imports) {
      const specifier = imp.original ?? imp.path;
      const targets = imports.get(specifier) ?? new Set();
      imports.set(specifier, targets);
      // With `splitting`, an `import()` or `require()` can point at an output chunk, which Bun also marks as external; it
      // names the chunk's source on the record only from 1.4.3.
      const chunk = outputs[imp.path];
      const source = imp.path in inputs ? imp.path : (imp.entryPoint ?? chunk?.entryPoint);
      if (imp.external && !chunk && source === undefined) {
        continue;
      }
      const target = source ?? (chunk || imp.kind === 'dynamic-import' ? undefined : imp.path);
      if (target === undefined) {
        throw new Error(`Bun did not report what the import "${specifier}" in ${relForDisplay(path.resolve(input))} resolves to`);
      }
      targets.add(keyOf(target));
    }
    return [input, imports];
  });
}

/**
 * `slimmed`, still in runes mode if `original` was: without its last rune Svelte would compile it in legacy mode, where a
 * plain `let` is reactive. Throws if `slimmed` does not compile.
 */
export function keepRunesMode(original: string, slimmed: string, options: CompileOptions): string {
  const usesRunes = (source: string): boolean => compile(source, { ...options, generate: false }).metadata.runes;
  if (usesRunes(slimmed) || !usesRunes(original)) {
    return slimmed;
  }
  const existing = parse(slimmed, { modern: true }).options;
  if (!existing) {
    return `<svelte:options runes={true} />${slimmed}`;
  }
  const attributes = existing.start + '<svelte:options'.length;
  return `${slimmed.slice(0, attributes)} runes={true}${slimmed.slice(attributes)}`;
}

const jsTranspiler = new Bun.Transpiler({ loader: 'js' });
const tsTranspiler = new Bun.Transpiler({ loader: 'ts' });
const jsxTranspiler = new Bun.Transpiler({ loader: 'tsx' });

/** Without its types and JSX: the shaker parses neither, and a type-only import resolves to nothing that Bun reports. */
async function scriptSource(file: string): Promise<string> {
  const source = await Bun.file(file).text();
  if (/\.[jt]sx$/.test(file)) {
    return jsxTranspiler.transformSync(source);
  }
  return /\.[mc]?ts$/.test(file) ? tsTranspiler.transformSync(source) : source;
}

function svelteSpecifiers(code: string): string[] {
  const specifiers: string[] = [];
  const add = (source: unknown): void => {
    const value = (source as { value?: unknown } | null | undefined)?.value;
    if (typeof value === 'string') {
      specifiers.push(value);
    }
  };
  const ast = parse(code, { modern: true });
  for (const root of [ast.module, ast.instance, ast.fragment]) {
    if (root) {
      walk(root as AST.SvelteNode, null, {
        _(node, { next }) {
          if ('source' in node) {
            add(node.source);
          }
          next();
        },
      });
    }
  }
  return specifiers;
}
