import { DevalueError, stringify, unflatten } from 'devalue';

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

export type ValueReducers = Record<string, (value: unknown) => unknown>;
export type ValueRevivers = Record<string, (value: never) => unknown>;

// devalue stores the whole buffer behind a view, so a view over part of one is first copied down to its own bytes.
// A `Buffer` is left to devalue, which copies it that way itself and whose `slice` would return another view.
const viewReducers: ValueReducers = {
  MochiView: (value) => {
    if (!ArrayBuffer.isView(value) || Buffer.isBuffer(value) || value.byteLength === value.buffer.byteLength) {
      return false;
    }
    return [value instanceof DataView ? new DataView(value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength)) : (value as Uint8Array).slice()];
  },
};

class SubclassError extends Error {}

const TAGGED_TYPES: readonly { name: string; prototype: object }[] = [
  Date,
  RegExp,
  Map,
  Set,
  URL,
  URLSearchParams,
  ArrayBuffer,
  DataView,
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  BigInt64Array,
  BigUint64Array,
];
const TAGGED_PROTOTYPES = new Map(TAGGED_TYPES.map((type) => [type.name, type.prototype]));

// devalue tells these types by their tag, which a subclass shares with its base, so its instance would be stored as
// the base type without a word. An array is exempt: a database result is an `Array` subclass, and reads back as an array.
const strictReducers: ValueReducers = {
  MochiSubclass: (value) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value) || Buffer.isBuffer(value)) {
      return false;
    }
    const tag = Object.prototype.toString.call(value).slice(8, -1);
    const prototype = TAGGED_PROTOTYPES.get(tag);
    if (prototype && Object.getPrototypeOf(value) !== prototype) {
      throw new SubclassError(`Cannot stringify an instance of ${value.constructor?.name || 'a class'}, a subclass of ${tag}`);
    }
    return false;
  },
};

const viewRevivers: ValueRevivers = {
  MochiView: ([view]: [unknown]) => view,
};

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * The text a persistent storage keeps for a value: devalue's form, so a `Date`, `Map`, `Set`, `BigInt`, `RegExp`,
 * `URL`, typed array or `undefined` reads back as itself. A value devalue cannot represent, such as a class instance
 * or a function, throws instead of being stored as something else.
 */
export function encodeValue(label: string, value: unknown, reducers: ValueReducers = {}): string {
  let text: string;
  try {
    text = stringify(value, { ...strictReducers, ...reducers, ...viewReducers });
  } catch (err) {
    if (err instanceof DevalueError || err instanceof SubclassError) {
      const where = err instanceof DevalueError && err.path ? ` at "${err.path}"` : '';
      throw new Error(
        `${label}: cannot store the value${where}: ${err.message}. A cache outside memory stores plain objects, arrays, primitives, Date, Map, Set, BigInt, RegExp, URL and typed arrays. Convert anything else to plain data before you cache it.`,
        { cause: err },
      );
    }
    throw err;
  }
  // devalue writes a lone surrogate as it is, which UTF-8 cannot hold, so it is escaped the way JSON.stringify would.
  return text.isWellFormed() ? text : text.replace(LONE_SURROGATE, (unit) => `\\u${unit.charCodeAt(0).toString(16)}`);
}

/** Whether parsed JSON is what {@link encodeValue} writes, as opposed to an entry in an older or foreign form. */
export function isEncodedValue(parsed: unknown): parsed is number | unknown[] {
  return typeof parsed === 'number' || Array.isArray(parsed);
}

export function decodeValue(parsed: number | unknown[], revivers: ValueRevivers = {}): unknown {
  return unflatten(parsed, { ...revivers, ...viewRevivers } as Parameters<typeof unflatten>[1]);
}
