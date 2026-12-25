export type MochiProtectionKind = 'page' | 'api' | 'ws' | 'sse' | 'island' | 'file' | 'fallback';

/** `auto` solves on its own; `slide` waits for the visitor to drag the `<MochiCaptcha />` slider first. */
export type MochiProtectionMode = 'auto' | 'slide';

interface MochiProtectionContextBase {
  /** The same value as `url.pathname`. Not safe to check alone: `GET /admin/../open` runs the route `'/admin/*'`, but this is `'/open'`. Check `route` too. */
  path: string;
  /** The route that runs, as declared (`'/user/:id'`). For a `publicDir` file it is the file's URL, and for `'fallback'` it is `null`. */
  route: string | null;
  url: URL;
  request: Request;
}

/** `params` holds what the route matched, decoded, and is empty when it matched nothing. For an island it always has the `componentName`. */
export type MochiProtectionContext = MochiProtectionContextBase &
  ({ kind: 'island'; params: Record<string, string> & { componentName: string } } | { kind: Exclude<MochiProtectionKind, 'island'>; params: Record<string, string> });

export interface MochiProtectionOptions {
  enabled: boolean;
  /**
   * Return true when the request requires browser verification. Omitted, every request it can gate is protected:
   * `Mochi.*` routes, server islands, `publicDir` files (unless `protectFiles` is off) and the `fetch` fallback. Never
   * called for, and never gated: raw Bun route values (plain functions, method maps, `Response`, `Bun.file()`, HTML
   * imports), `staticDirs`, framework assets, the image endpoints, warmup self-requests, the verify endpoint, and
   * unmatched 404s. A throw counts as protected (fail closed).
   */
  protect?: (ctx: MochiProtectionContext) => boolean;
  /** Whether the interstitial solves on its own (`'auto'`) or waits for the visitor to slide (`'slide'`). Default: `'auto'`. */
  mode?: MochiProtectionMode;
  /** Proof-of-work difficulty in leading zero bits. Default: the resolved captcha `bits` (19 unless configured). */
  bits?: number;
  /** How long a passed verification lasts before the interstitial shows again. Default: 14_400_000 (4 hours). */
  maxAgeMs?: number;
  /**
   * Svelte component rendered as the interstitial, like `errorPage` for error pages. It receives
   * {@link MochiProtectionPageProps} — spread them onto `<MochiCaptchaAuto />`, which follows `mode`. Default: a
   * built-in centered-column page with the Mochi logo.
   */
  page?: string;
  /** The 403 body for blocked non-HTML kinds (api JSON `error`, ws/sse/file plain text) — a string or a per-request callback. Default: `"Browser verification required"`. */
  blockedMessage?: string | ((ctx: MochiProtectionContext) => string);
  /** Gate `publicDir` static files too (subject to `protect()`). Default: `true`. */
  protectFiles?: boolean;
  /** Failed verification attempts the widget allows before it stops retrying and shows a terminal message. Default: `5`. */
  maxAttempts?: number;
  /** Name of the clearance cookie. Default: `_mochi_clearance`. */
  cookieName?: string;
}

export interface ResolvedProtectionOptions {
  enabled: boolean;
  protect?: (ctx: MochiProtectionContext) => boolean;
  mode: MochiProtectionMode;
  bits: number;
  /** Derived from `mode`: the youngest token the verify endpoint accepts. */
  minAgeMs: number;
  maxAgeMs: number;
  page?: string;
  blockedMessage?: string | ((ctx: MochiProtectionContext) => string);
  protectFiles: boolean;
  maxAttempts: number;
  cookieName: string;
}

/** Props a custom `protection.page` component receives — everything `<MochiCaptchaAuto />` needs, ready to spread. */
export interface MochiProtectionPageProps {
  token: string;
  bits: number;
  solveBudgetMs: number;
  verifyUrl: string;
  maxAttempts: number;
  mode: MochiProtectionMode;
  /** How long the token stays redeemable, so a page left open past that can fetch a new one. */
  tokenMaxAgeMs: number;
}
