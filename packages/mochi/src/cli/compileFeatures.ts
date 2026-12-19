/**
 * Framework features `mochi-framework build --compile --exclude` can leave out of a binary. Each one is a
 * `process.env.MOCHI_EXCLUDE_*` define that turns the guarded `import()` of the feature's module into dead code; at
 * runtime, configuring an excluded feature fails at boot with an error naming the flag.
 */
export const COMPILE_FEATURES = ['queues', 'email'] as const;

export type MochiCompileFeature = (typeof COMPILE_FEATURES)[number];

export function parseCompileFeatures(values: readonly string[], source: string): MochiCompileFeature[] {
  const known = new Set<string>(COMPILE_FEATURES);
  for (const value of values) {
    if (!known.has(value)) {
      throw new Error(`Unknown feature ${JSON.stringify(value)} in ${source}. Expected one of: ${COMPILE_FEATURES.join(', ')}.`);
    }
  }
  return [...new Set(values)] as MochiCompileFeature[];
}

export function featureDefines(exclude: readonly MochiCompileFeature[]): Record<string, string> {
  return Object.fromEntries(exclude.map((feature) => [`process.env.MOCHI_EXCLUDE_${feature.toUpperCase()}`, '"1"']));
}
