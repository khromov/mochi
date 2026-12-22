import { uneval } from 'devalue';

export { prerenderEvaluation, createModuleRef, isModuleRef, moduleRefSpecifier, type ModuleRefMarker } from './moduleRefMarker';
import { isModuleRef, moduleRefSpecifier } from './moduleRefMarker';

export interface SerializedValue {
  expression: string;
  /** Imports this call newly needed, in identifier order — a specifier already minted by an earlier call in the same scope is reused and not repeated here. */
  imports: { identifier: string; specifier: string }[];
}

/** Identifier allocation shared by every `moduleRef()` marker in one module, so two markers can't both mint `__mochi_ref_0__`. */
export interface PrerenderRefScope {
  imports: { identifier: string; specifier: string }[];
  seen: Map<string, string>;
}

export function createPrerenderRefScope(): PrerenderRefScope {
  return { imports: [], seen: new Map() };
}

/** `devalue` escapes `<`, so a value holding markup cannot close the script block it is spliced into. */
export function serializePrerenderValue(value: unknown, scope: PrerenderRefScope = createPrerenderRefScope()): SerializedValue {
  const before = scope.imports.length;
  const refIdentifier = (specifier: string): string => {
    let identifier = scope.seen.get(specifier);
    if (identifier === undefined) {
      identifier = `__mochi_ref_${scope.imports.length}__`;
      scope.seen.set(specifier, identifier);
      scope.imports.push({ identifier, specifier });
    }
    return identifier;
  };
  const expression = uneval(value, (v) => (isModuleRef(v) ? refIdentifier(moduleRefSpecifier(v)) : undefined));
  return { expression, imports: scope.imports.slice(before) };
}
