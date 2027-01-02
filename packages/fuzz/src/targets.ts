export interface App {
  /** Repo-relative package directory. */
  dir: string;
  port: number;
  env?: Record<string, string>;
}

export interface Target {
  name: string;
  app: keyof typeof APPS;
  mode: 'production' | 'development';
  /** Canonical start path, with the trailing slash both sites require. */
  path: string;
  /** Spec file, relative to this package. */
  spec: string;
  /** Length of one run, for a spec whose time bounds would not fit in the default. */
  runTime?: string;
}

export const APPS = {
  // In production the blog otherwise iframes the live newsletter form, and the protection demo takes seconds to let a visitor through.
  site: { dir: 'packages/site', port: 3333, env: { NEWSLETTER_EMBED_URL: 'http://localhost:3336/newsletter/embed/', PROTECTION_POW_BITS: '14' } },
  demos: { dir: 'packages/demos', port: 3334 },
} satisfies Record<string, App>;

export const TARGETS: Target[] = [
  { name: 'todo', app: 'demos', mode: 'production', path: '/todo/', spec: 'specs/todo.ts' },
  { name: 'site', app: 'site', mode: 'production', path: '/', spec: 'specs/site.ts' },
  { name: 'islands', app: 'site', mode: 'production', path: '/demos/hydration/', spec: 'specs/islands.ts' },
  { name: 'captcha', app: 'site', mode: 'production', path: '/demos/captcha/', spec: 'specs/captcha.ts', runTime: '60s' },
  { name: 'protection', app: 'site', mode: 'production', path: '/demos/protection/', spec: 'specs/protection.ts', runTime: '60s' },
  { name: 'enhance', app: 'site', mode: 'production', path: '/demos/form-cancel/', spec: 'specs/enhance.ts' },
  { name: 'debug-bar', app: 'site', mode: 'development', path: '/demos/hydration/', spec: 'specs/debug-bar.ts' },
];
