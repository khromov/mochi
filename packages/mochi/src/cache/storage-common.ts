// Signed 32-bit timer ceiling in Bun/Node; a larger delay overflows `setInterval` and fires every 1ms.
const MAX_TIMER_MS = 2_147_483_647;

export function clampTimerMs(ms: number): number {
  return Math.min(ms, MAX_TIMER_MS);
}

export function assertMaxAge(label: string, maxAge: unknown): void {
  if (typeof maxAge !== 'number' || Number.isNaN(maxAge) || maxAge <= 0) {
    throw new Error(`${label}: maxAge must be a positive number.`);
  }
}

export function assertPurgeInterval(label: string, purgeInterval: unknown): void {
  if (typeof purgeInterval !== 'number' || !Number.isFinite(purgeInterval)) {
    throw new Error(`${label}: purgeInterval must be a finite number (or <= 0 to disable).`);
  }
}

export function assertPurgeOnInit(label: string, purgeOnInit: unknown): void {
  if (purgeOnInit !== undefined && typeof purgeOnInit !== 'boolean') {
    throw new Error(`${label}: purgeOnInit must be a boolean.`);
  }
}

/**
 * What `JSON.stringify` would serialize in the value's place. The storages rebuild objects key by key to encode
 * binaries, which would otherwise lose a prototype's `toJSON` and store a `Date` as `{}`.
 */
export function jsonForm(value: unknown): unknown {
  const toJSON = (value as { toJSON?: unknown } | null | undefined)?.toJSON;
  return typeof toJSON === 'function' ? toJSON.call(value) : value;
}
