/** The error a compiled binary throws when the app reaches a feature `mochi-framework build --compile --exclude` left out. */
export function excludedFeatureError(feature: string, what: string): Error {
  return new Error(
    `${what} needs the "${feature}" feature, which this binary was compiled without (--exclude ${feature} or build.compile.exclude). Recompile without excluding it.`,
  );
}
