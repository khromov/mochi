import { pinGlobal } from '../utils/globalState';

// Split from prerenderSerialize.ts so the public `moduleRef` export doesn't drag devalue's `uneval` into a compiled binary.

/** Pinned so `moduleRef()` in whichever framework copy the module imports sees the evaluation the loader started. */
export const prerenderEvaluation = pinGlobal('__mochi_prerender_evaluation__', () => ({ active: 0 }));

/** Keyed on the global symbol registry so a marker created by one bundled copy of the framework is recognised by another. */
const MODULE_REF = Symbol.for('mochi.moduleRef');

export interface ModuleRefMarker {
  [MODULE_REF]: string;
}

export function createModuleRef(specifier: string): ModuleRefMarker {
  if (typeof specifier !== 'string' || specifier.length === 0) {
    throw new TypeError('moduleRef() requires a non-empty module specifier.');
  }
  return { [MODULE_REF]: specifier };
}

export function isModuleRef(value: unknown): value is ModuleRefMarker {
  return typeof value === 'object' && value !== null && MODULE_REF in value;
}

export function moduleRefSpecifier(value: ModuleRefMarker): string {
  return value[MODULE_REF];
}
