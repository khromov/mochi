// Inside compiled .svelte / .svelte.[jt]s files Mochi rewrites `import ... from 'mochi-framework'` to a build-time
// virtual module exposing these symbols. The `import` line below makes this an augmenting declaration, so it adds to
// the real package's exports rather than replacing them.
// TODO: Verify if there is a better way of avoiding issues here
import 'mochi-framework';

declare module 'mochi-framework' {
  // Real exports (`isServer`, `getRequestContext`, `moduleRef`, `enhance`, …) aren't redeclared here, and the functions below
  // are typed as consts: a `function` declaration merges with a same-named real one, which makes `bun compile` panic.

  type CookieSerializeOptions = import('./runtime/cookies').CookieSerializeOptions;

  interface CookieJar {
    get(name: string): string | undefined;
    getAll(): import('./runtime/cookies').Cookie[];
    has(name: string): boolean;
    set(name: string, value: string, options?: CookieSerializeOptions): void;
    delete(name: string, options?: Omit<CookieSerializeOptions, 'maxAge' | 'expires'>): void;
  }

  // `logger`, `LogLevel`, `setLogLevel`, `getLogLevel` are real exports of the
  // package (see ./log and ./index re-exports). They flow into Svelte files
  // automatically via the package's exports map; no augmentation entry needed.

  /**
   * Emit a dev-only warning. On the server, logs via `logger.warn`. On the client,
   * pushes to the Mochi debug bar's warnings panel.
   * TODO: This is messy and generally the logger() functions we already have should probably also push to the debug bar instead of just the console.
   */
  export const devWarn: (msg: string) => void;

  /**
   * Cookie jar for the current request: on the server it reads the request's Cookie header and tracks Set-Cookie for
   * the response, on the client it wraps `document.cookie`. Server-side destructuring captures the current request's
   * jar, so keep methods out of anything that outlives an await.
   */
  export const cookies: CookieJar;

  /** Route parameters for the current request. Server-only; accessing on the client throws. */
  export const params: Readonly<Record<string, string>>;

  /**
   * URL of the current page: on the server it proxies `getRequestContext().url`, on the client
   * `new URL(window.location.href)`, rebuilt on each property access so it tracks the live browser URL.
   */
  export const url: URL;

  /** Per-request data set by middleware. Server-only; accessing on the client throws. */
  export const locals: Record<string, unknown>;

  /** Re-exported from `devalue` so `.svelte` files can round-trip rich-typed values (Date, Map, Set, BigInt, cyclic refs) with no separate install, in both SSR and client builds. */
  export { stringify, parse } from 'devalue';

  /**
   * Internal: registers a hydratable island's props in the per-request dedup registry and returns a stable ref id. The
   * preprocessor injects the calls for `mochi:hydrate` islands, and the client virtual module stubs it with a throw.
   */
  export const emitIslandProps: (value: unknown) => string;

  /** Internal: `<Image>`'s served `width`/`height` once the variant is cached, else `null`. The client virtual module stubs it with `null`. */
  export const cachedImageDimensions: (src: string, size: string) => Promise<{ width: number; height: number } | null>;
}
