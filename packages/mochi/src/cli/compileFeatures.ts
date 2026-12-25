import { compareVersions } from './checkEnvironment';
import type { MochiServeOptions } from '../types';

/**
 * Framework features `mochi-framework build --compile --exclude` can leave out of a binary. Each one is a
 * `MOCHI_EXCLUDE_*` global define that turns the guarded `import()` of the feature's module into dead code; at
 * runtime, configuring an excluded feature fails at boot with an error naming the flag.
 */
export const COMPILE_FEATURES = ['queues', 'email'] as const;

export type MochiCompileFeature = (typeof COMPILE_FEATURES)[number];

// Older Bun.build accepts `compile.aot` and the API trim but silently ignores both.
export const MIN_COMPILE_BUN_VERSION = '1.5.0';

const COMPILE_ONLY_FLAGS = ['outfile', 'target', 'aot', 'bytecode', 'trim', 'sourcemap', 'asset', 'exclude'] as const;

export interface MochiBuildFlags {
  compile?: boolean;
  dev?: boolean;
  outfile?: string;
  target?: string;
  aot?: boolean;
  bytecode?: boolean;
  trim?: boolean;
  sourcemap?: boolean;
  asset?: string[];
  exclude?: string[];
}

// Mirrors the boot-time checks in Mochi.serve(), so a binary that would refuse to start is never produced.
const FEATURE_USE: Record<MochiCompileFeature, { what: string; inUse: (options: Partial<MochiServeOptions>) => boolean }> = {
  queues: { what: 'Mochi.serve({ queue, cron })', inUse: (o) => (o.queue?.queues?.length ?? 0) > 0 || (o.cron?.jobs?.length ?? 0) > 0 },
  email: { what: 'Mochi.serve({ email })', inUse: (o) => o.email !== undefined },
};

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
  return Object.fromEntries(exclude.map((feature) => [`MOCHI_EXCLUDE_${feature.toUpperCase()}`, 'true']));
}

/** Throws on a `build` flag combination that can't be honoured, before anything is built; returns the features `--exclude` names. */
export function validateBuildFlags(flags: MochiBuildFlags, bunVersion: string = Bun.version): MochiCompileFeature[] {
  if (flags.compile !== true) {
    const stray = COMPILE_ONLY_FLAGS.filter((name) => flags[name] !== undefined).map((name) => (flags[name] === false ? `--no-${name}` : `--${name}`));
    if (stray.length > 0) {
      throw new Error(`${stray.join(', ')} only ${stray.length === 1 ? 'applies' : 'apply'} with --compile.`);
    }
    return [];
  }
  if (!compareVersions(bunVersion, MIN_COMPILE_BUN_VERSION)) {
    throw new Error(`--compile needs Bun ${MIN_COMPILE_BUN_VERSION} or newer (found ${bunVersion}). Run \`bun upgrade\`.`);
  }
  if (flags.dev === true) {
    throw new Error('--compile builds a production binary; drop --dev.');
  }
  if (flags.aot === true && flags.bytecode === true) {
    throw new Error('--aot and --bytecode cannot be combined: ahead-of-time compilation already emits machine code. Drop --bytecode.');
  }
  return parseCompileFeatures(
    (flags.exclude ?? []).flatMap((value) =>
      value
        .split(',')
        .map((feature) => feature.trim())
        .filter(Boolean),
    ),
    '--exclude',
  );
}

/** Throws when the entry's `Mochi.serve()` call configures a feature the binary leaves out. */
export function assertExcludedFeaturesUnused(exclude: readonly MochiCompileFeature[], serveOptions: Partial<MochiServeOptions> | null): void {
  for (const feature of exclude) {
    const { what, inUse } = FEATURE_USE[feature];
    if (serveOptions && inUse(serveOptions)) {
      throw new Error(
        `${what} needs the "${feature}" feature, which --exclude ${feature} (or build.compile.exclude) leaves out of the binary. Stop excluding it or remove the config.`,
      );
    }
  }
}
