import path from 'node:path';
import type { BunPlugin, PluginBuilder } from 'bun';
import { parse } from 'svelte/compiler';
import { walk } from 'zimmerframe';
import { realpathOrSelf, sourcePathKey } from './sourcePathKey';
import type { ShakeModule } from './svelteShaker';

/** What one `Bun.build` linked, recorded while it runs. */
export class BundleRecorder {
  /** Component source as the user preprocessors left it, before Mochi rewrites the islands in it, by loaded path. */
  readonly components: Map<string, string> = new Map();
  metafile: Bun.BuildMetafile = { inputs: {}, outputs: {} };
  readonly #generated: Map<string, string> = new Map();

  /** `plugin`, with what its loaders return recorded. */
  observe(plugin: BunPlugin): BunPlugin {
    return {
      name: plugin.name,
      setup: (build) => {
        const onLoad: PluginBuilder['onLoad'] = (constraints, callback) =>
          build.onLoad(constraints, async (args) => {
            const loaded = await callback(args);
            if (loaded && 'contents' in loaded && typeof loaded.contents === 'string') {
              this.recordGenerated(args.namespace === 'file' ? args.path : `${args.namespace}:${args.path}`, loaded.contents);
            }
            return loaded;
          });
        return plugin.setup(Object.create(build, { onLoad: { value: onLoad } }));
      },
    };
  }

  /** Code that is not what the file on disk holds, for a path or a `namespace:path`. */
  recordGenerated(module: string, code: string): void {
    this.#generated.set(moduleKey(module), code);
  }

  /** The code the bundler parsed, or `undefined` when that is the file on disk. */
  codeOf(metafileKey: string): string | undefined {
    return this.#generated.get(moduleKey(metafileKey));
  }
}

// `path.resolve` also normalizes a `namespace:path`, harmlessly, because both sides of a lookup pass through here.
function moduleKey(module: string): string {
  return sourcePathKey(path.resolve(module));
}

interface GraphNode {
  kind: ShakeModule['kind'];
  /** More than one when the server and client builds loaded different code. */
  codes: Set<string>;
  /** Specifier → every module it resolved to, across the builds. */
  imports: Map<string, Set<string>>;
  /** Modules linked by something other than an `import`, such as a `require`. */
  required: Set<string>;
}

/**
 * The graph svelte-shaker's `shake()` needs, from the metafiles of the builds that link the app. It takes one source and
 * one resolution per module, so props stay as written wherever the server and browser builds disagree, and around the
 * components in `asWritten`, which the engine must not rewrite.
 */
export async function buildShakeGraph(bundles: BundleRecorder[], entries: Iterable<string>, asWritten: (componentPath: string) => boolean): Promise<ShakeModule[]> {
  const nodes = mergeBundles(bundles);
  const entryIds = resolveEntries(nodes, entries);

  const readable = new Map<string, { code: string; specifiers: Set<string> }>();
  for (const id of modulesReachingComponents(nodes)) {
    const node = nodes.get(id)!;
    const module = node.kind === 'svelte' && asWritten(id) ? null : await readModule(id, node);
    if (module) {
      readable.set(id, module);
    } else {
      targetsOf(node).forEach((target) => entryIds.add(target));
    }
  }

  const modules: Omit<ShakeModule, 'entry'>[] = [];
  for (const [id, { code, specifiers }] of readable) {
    const node = nodes.get(id)!;
    node.required.forEach((target) => entryIds.add(target));
    // Bun's metafile leaves out an import it dropped (type-only, dead code), and `shake()` rejects one it is not told about.
    const imports: ShakeModule['imports'] = Object.fromEntries([...specifiers].map((specifier) => [specifier, null]));
    for (const [specifier, targets] of node.imports) {
      const [target] = targets;
      if (targets.size === 1 && readable.has(target!) && specifiers.has(specifier)) {
        imports[specifier] = target!;
      } else {
        targets.forEach((t) => entryIds.add(t));
      }
    }
    modules.push({ id, kind: node.kind, code, imports });
  }
  return modules.map((module) => ({ ...module, entry: entryIds.has(module.id) })).sort((a, b) => (a.id < b.id ? -1 : 1));
}

function mergeBundles(bundles: BundleRecorder[]): Map<string, GraphNode> {
  const nodes = new Map<string, GraphNode>();
  for (const bundle of bundles) {
    const { inputs, outputs } = bundle.metafile;
    const componentByKey = new Map([...bundle.components.keys()].map((p) => [moduleKey(p), p]));
    const idOf = (key: string): string => componentByKey.get(moduleKey(key)) ?? path.resolve(key);
    for (const [key, input] of Object.entries(inputs)) {
      const id = idOf(key);
      const component = bundle.components.get(id);
      let node = nodes.get(id);
      if (!node) {
        node = { kind: component === undefined ? 'js' : 'svelte', codes: new Set(), imports: new Map(), required: new Set() };
        nodes.set(id, node);
      }
      const code = component ?? bundle.codeOf(key);
      if (code !== undefined) {
        node.codes.add(code);
      }
      for (const record of input.imports) {
        // With `splitting`, the path of a dynamic import is an output chunk; `entryPoint` is missing before Bun 1.4.3.
        const target = record.entryPoint ?? (record.path in inputs ? record.path : outputs[record.path]?.entryPoint);
        if (target === undefined) {
          continue;
        }
        if (record.kind === 'import-statement' || record.kind === 'dynamic-import') {
          const specifier = record.original ?? record.path;
          node.imports.set(specifier, (node.imports.get(specifier) ?? new Set()).add(idOf(target)));
        } else {
          node.required.add(idOf(target));
        }
      }
    }
  }
  return nodes;
}

function resolveEntries(nodes: Map<string, GraphNode>, entries: Iterable<string>): Set<string> {
  const components = [...nodes].filter(([, node]) => node.kind === 'svelte').map(([id]) => id);
  const byRealPath = new Map(components.map((id) => [sourcePathKey(realpathOrSelf(id)), id]));
  const ids = new Set<string>();
  for (const entry of entries) {
    const id = byRealPath.get(sourcePathKey(realpathOrSelf(entry)));
    if (id === undefined) {
      throw new Error(`${entry} is missing from the module graph`);
    }
    ids.add(id);
  }
  return ids;
}

function targetsOf(node: GraphNode): string[] {
  return [...node.required, ...[...node.imports.values()].flatMap((targets) => [...targets])];
}

function modulesReachingComponents(nodes: Map<string, GraphNode>): Set<string> {
  const importers = new Map<string, string[]>();
  for (const [id, node] of nodes) {
    for (const target of targetsOf(node)) {
      const known = importers.get(target);
      if (known) {
        known.push(id);
      } else {
        importers.set(target, [id]);
      }
    }
  }
  const reaching = new Set<string>();
  const queue = [...nodes].filter(([, node]) => node.kind === 'svelte').map(([id]) => id);
  while (queue.length > 0) {
    const id = queue.pop()!;
    if (!reaching.has(id)) {
      reaching.add(id);
      queue.push(...(importers.get(id) ?? []));
    }
  }
  return reaching;
}

/** `null` when the builds loaded different code for the module, or it does not parse. */
async function readModule(id: string, node: GraphNode): Promise<{ code: string; specifiers: Set<string> } | null> {
  if (node.codes.size > 1) {
    return null;
  }
  try {
    const [recorded] = node.codes;
    const code = recorded ?? (await Bun.file(id).text());
    // svelte-shaker reads a plain module through this same wrapper, so both see the same imports.
    const component = node.kind === 'svelte' ? code : `<script module lang="ts">\n${code.replace(/<\/script/gi, '< /script')}\n</script>`;
    return { code, specifiers: specifiersOf(component) };
  } catch {
    return null;
  }
}

function specifiersOf(component: string): Set<string> {
  const specifiers = new Set<string>();
  const ast = parse(component, { modern: true });
  for (const root of [ast.module, ast.instance, ast.fragment]) {
    if (!root) {
      continue;
    }
    walk(root as unknown as { type: string; source?: { value?: unknown } | null }, null, {
      _(node, { next }) {
        if (/^(Import(Declaration|Expression)|Export(Named|All)Declaration)$/.test(node.type) && typeof node.source?.value === 'string') {
          specifiers.add(node.source.value);
        }
        next();
      },
    });
  }
  return specifiers;
}
