export type MochiJsMinifier = 'bun' | 'oxc';

export const DEFAULT_JS_MINIFIER: MochiJsMinifier = 'bun';

export const MINIFIER_ENV_VAR = 'MOCHI_MINIFIER';

export function isJsMinifier(value: unknown): value is MochiJsMinifier {
  return value === 'bun' || value === 'oxc';
}

/** Validate one source of the setting; `source` names it in the error, since a typo must not silently mean `'bun'`. */
export function parseJsMinifier(value: unknown, source: string): MochiJsMinifier {
  if (!isJsMinifier(value)) {
    throw new Error(`Unknown minifier ${JSON.stringify(value)} from ${source}. Expected 'bun' or 'oxc'.`);
  }
  return value;
}

export interface JsMinifierSources {
  /** `mochi-framework build --minifier`. */
  flag?: unknown;
  /** `Mochi.serve({ minifier })` in the entry. */
  configured?: unknown;
  /** Defaults to `process.env.MOCHI_MINIFIER`; an empty string counts as unset. */
  env?: string;
}

/**
 * The single place the setting is resolved: `--minifier` > `MOCHI_MINIFIER` > the entry's `minifier` > `'bun'`. Every
 * source that is set is validated, including ones a higher-precedence source overrides.
 */
export function resolveJsMinifier({ flag, configured, env = process.env[MINIFIER_ENV_VAR] }: JsMinifierSources = {}): MochiJsMinifier {
  const fromFlag = flag === undefined ? undefined : parseJsMinifier(flag, '--minifier');
  const fromEnv = env === undefined || env === '' ? undefined : parseJsMinifier(env, MINIFIER_ENV_VAR);
  const fromConfig = configured === undefined ? undefined : parseJsMinifier(configured, 'Mochi.serve({ minifier })');
  return fromFlag ?? fromEnv ?? fromConfig ?? DEFAULT_JS_MINIFIER;
}
