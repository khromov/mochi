// Pin a value on `globalThis` keyed by a string. Used so duplicate bundled
// copies of `mochi-framework` (server runtime + per-component SSR bundles +
// client islands) share one instance per process. The factory runs at most
// once per key per realm.
//
// Every pin lives in one store under a literal property name: `bun compile --trim` keeps nearly every Bun API once a
// program indexes `globalThis` with a computed key.
interface PinHost {
  __mochi_pins__?: Record<string, unknown>;
}

function pinStore(): Record<string, unknown> {
  const host = globalThis as PinHost;
  // A page element with `id="__mochi_pins__"` shows up as an inherited window property, so only an own value counts.
  if (!Object.hasOwn(host, '__mochi_pins__') || host.__mochi_pins__ == null) {
    host.__mochi_pins__ = Object.create(null) as Record<string, unknown>;
  }
  return host.__mochi_pins__!;
}

export function pinGlobal<T>(key: string, factory: () => T): T {
  const store = pinStore();
  if (store[key] == null) {
    store[key] = factory();
  }
  return store[key] as T;
}

/** The pinned value for `key`, or `undefined` before anything pinned it. */
export function peekGlobal<T>(key: string): T | undefined {
  return pinStore()[key] as T | undefined;
}

/** Drop a pin so the next `pinGlobal(key, …)` runs its factory again; for tests that need a fresh registry. */
export function unpinGlobal(key: string): void {
  delete pinStore()[key];
}
