import { relForDisplay } from '../utils';

export type MochiCompileError =
  | {
      kind: 'nested-hydration';
      parent: string;
      child: string;
      parentPath: string;
      childPath: string;
    }
  | {
      kind: 'defer-in-hydratable';
      parent: string;
      child: string;
      parentPath: string;
      childPath: string;
    }
  | {
      kind: 'css-bundle-failed';
      cssPath: string;
      message: string;
    }
  | {
      kind: 'font-subset-invalid';
      filePath: string;
      specifier: string;
      line: number;
      message: string;
    }
  | {
      kind: 'unresolved-island';
      component: string;
      directive: string;
      filePath: string;
      importSource: string | null;
    }
  | {
      kind: 'server-only-island';
      component: string;
      directive: string;
      filePath: string;
      resolvedPath: string;
    }
  | {
      kind: 'hydrate-island-children';
      component: string;
      directive: string;
      filePath: string;
    };

function formatUnresolvedIsland(e: Extract<MochiCompileError, { kind: 'unresolved-island' }>): string {
  const where = relForDisplay(e.filePath);
  const head = `Unresolved island: <${e.component} ${e.directive}> in ${where}`;
  if (e.importSource === null) {
    return (
      `${head} — "${e.component}" has no matching import. mochi:* directives need a static relative import of a ` +
      `.svelte/.md/.svx file in this file's <script> (e.g. \`import ${e.component} from './${e.component}.svelte'\`). ` +
      `A component received via props or a variable can't be an island — wrap it in a local .svelte component and put the directive there.`
    );
  }
  const why = e.importSource.startsWith('.')
    ? `its import of "${e.importSource}" is not a form islands support (a default or named import of a relative .svelte/.md/.svx path)`
    : `"${e.importSource}" is a third-party package import, which mochi:* directives don't support (the framework's own \`mochi-framework/components\` are the exception and work directly)`;
  return `${head} — ${why}. Wrap the component in a local .svelte file (e.g. a component that renders <${e.component} … />) and put the directive on that instead.`;
}

export function formatCompileError(e: MochiCompileError): string {
  switch (e.kind) {
    case 'nested-hydration':
      return `Nested mochi:hydrate: <${e.child}> inside <${e.parent}> — remove mochi:hydrate from ${e.child}`;
    case 'defer-in-hydratable':
      return `mochi:defer inside a hydratable: <${e.child}> is a server island inside <${e.parent}>, whose subtree re-renders on the client where a server island cannot exist — remove mochi:defer from ${e.child} or the hydrate/clientOnly directive from ${e.parent}`;
    case 'css-bundle-failed':
      return `CSS bundle failed: ${e.cssPath} — ${e.message}`;
    case 'font-subset-invalid':
      return `Font subset: \`import '${e.specifier}'\` in ${relForDisplay(e.filePath)}:${e.line} — ${e.message}`;
    case 'unresolved-island':
      return formatUnresolvedIsland(e);
    case 'server-only-island':
      return (
        `Server-only island: <${e.component} ${e.directive}> in ${relForDisplay(e.filePath)} — ${relForDisplay(e.resolvedPath)} is a \`.server.svelte\`, ` +
        `which the client build replaces with a throwing stub, so it cannot hydrate. Remove the ${e.directive} directive (it already renders server-side), ` +
        `use mochi:defer, or drop the .server suffix if it must ship to the client.`
      );
    case 'hydrate-island-children':
      return (
        `Island children: <${e.component} ${e.directive}> in ${relForDisplay(e.filePath)} has children, which cannot cross the server→client boundary — ` +
        `the island hydrates from its serialized props alone, so server-rendered children would vanish on hydration. ` +
        `Move the markup inside ${e.component} or pass it as serializable props; with mochi:defer or mochi:clientOnly, children are the loading fallback instead.`
      );
  }
}

export function formatCompileErrors(errors: MochiCompileError[]): string {
  const header = `${errors.length} compile error${errors.length === 1 ? '' : 's'}:`;
  return `${header}\n${errors.map((e) => `• ${formatCompileError(e)}`).join('\n')}`;
}
