import { expect } from 'bun:test';
import { MochiCache, type Storage } from '../../cache/cache';
import { mochiEvents } from '../../events';

class Money {
  constructor(readonly cents: number) {}
}

class Price {
  constructor(readonly cents: number) {}
  toJSON(): string {
    return `${this.cents / 100} EUR`;
  }
}

/** One of everything a persistent storage keeps as it is. */
export function supportedValue() {
  const shared = { id: 1 };
  return {
    nul: 'a\0b',
    cutInsideAnEmoji: '😀'.slice(0, 1),
    numbers: [1.5, Number.NaN, Number.POSITIVE_INFINITY, -0],
    flags: [true, false, null, undefined],
    gone: undefined,
    at: new Date(0),
    big: 10n,
    pattern: /ab+c/gi,
    tags: new Map<unknown, unknown>([
      ['a', 1],
      [new Date(1), new Set([2])],
    ]),
    ids: new Set([1, 'two']),
    url: new URL('https://example.com/a?b=1'),
    query: new URLSearchParams('a=1&b=2'),
    bytes: new Uint8Array([1, 2, 3]),
    floats: new Float64Array([1.5, 2.5]),
    buffer: new Uint8Array([4, 5]).buffer,
    twice: [shared, shared],
  };
}

class Ledger extends Map<string, number> {
  currency = 'EUR';
}

class Day extends Date {}

class Pixels extends Uint8Array {}

class Batch extends Array<number> {
  source = 'import';
}

const unsupportedValues: [name: string, value: unknown, problem: string][] = [
  ['a class instance', { price: new Money(1250) }, ' at ".value.price"'],
  ['a class instance with toJSON', { price: new Price(1250) }, ' at ".value.price"'],
  ['a function', { run: () => 1 }, ' at ".value.run"'],
  ['a symbol', { tag: Symbol('tag') }, ' at ".value.tag"'],
  ['an Error', { error: new Error('boom') }, ' at ".value.error"'],
  ['an own __proto__ key', JSON.parse('{"__proto__":{"polluted":1}}'), ' at ".value"'],
  ['a subclass of Map', { ledger: new Ledger([['a', 1]]) }, ': Cannot stringify an instance of Ledger, a subclass of Map'],
  ['a subclass of Date', { day: new Day(0) }, ': Cannot stringify an instance of Day, a subclass of Date'],
  ['a subclass of a typed array', { pixels: new Pixels([1, 2]) }, ': Cannot stringify an instance of Pixels, a subclass of Uint8Array'],
];

const setItem = async (storage: Storage, key: string, value: unknown): Promise<void> => storage.setItem(key, value);

export async function expectStoredAsWritten(storage: Storage): Promise<void> {
  await storage.setItem('every-type', { value: supportedValue(), createdAt: 1 });
  const read = (await storage.getItem('every-type')) as { value: ReturnType<typeof supportedValue>; createdAt: number };
  expect(read).toStrictEqual({ value: supportedValue(), createdAt: 1 });
  expect(read.value.url.href).toBe('https://example.com/a?b=1');
  expect(read.value.query.toString()).toBe('a=1&b=2');
  expect(read.value.pattern.flags).toBe('gi');
  expect(Object.is(read.value.numbers[3], -0)).toBe(true);
  expect(read.value.twice[0]).toBe(read.value.twice[1]);

  await storage.setItem('buffer', { value: Buffer.from('hi'), createdAt: 1 });
  expect(await storage.getItem('buffer')).toStrictEqual({ value: new Uint8Array([104, 105]), createdAt: 1 });
}

export async function expectUnsupportedValuesRefused(storage: Storage, label: string): Promise<void> {
  for (const [name, value, problem] of unsupportedValues) {
    await expect(setItem(storage, name, { value, createdAt: 1 })).rejects.toThrow(`${label}: cannot store the value${problem}`);
    expect(await storage.getItem(name)).toBeNull();
  }
}

/** An array subclass, which is what a database query returns, is stored, and reads back as a plain array. */
export async function expectArraySubclassStoredAsArray(storage: Storage): Promise<void> {
  await storage.setItem('batch', { value: Batch.from([1, 2]), createdAt: 1 });
  const read = (await storage.getItem('batch')) as { value: unknown };
  expect(read.value).toStrictEqual([1, 2]);
  expect(Object.getPrototypeOf(read.value)).toBe(Array.prototype);
}

/** A view over part of a buffer is stored as its own bytes, not the buffer behind it. */
export async function expectViewsStoreOwnBytes(storage: Storage): Promise<void> {
  const whole = new TextEncoder().encode('header:the-rest-of-the-buffer');
  const value = { bytes: whole.subarray(0, 6), view: new DataView(whole.buffer, 0, 6), floats: new Float64Array(8).subarray(2, 4) };
  await storage.setItem('views', { value, createdAt: 1 });
  const read = (await storage.getItem('views')) as { value: typeof value };
  expect(new TextDecoder().decode(read.value.bytes)).toBe('header');
  expect(read.value.bytes.buffer.byteLength).toBe(6);
  expect(read.value.view).toBeInstanceOf(DataView);
  expect(read.value.view.buffer.byteLength).toBe(6);
  expect(read.value.floats).toStrictEqual(new Float64Array(2));
  expect(read.value.floats.buffer.byteLength).toBe(16);
}

export async function expectMissAndHitAgree(storage: Storage): Promise<void> {
  const cache = new MochiCache({ storage });
  const miss = await cache.fetchWithStatus('agree', supportedValue);
  const hit = await cache.fetchWithStatus<unknown>('agree', () => 'recomputed');
  expect([miss.status, hit.status]).toEqual(['miss', 'fresh']);
  expect(hit.value).toStrictEqual(miss.value);
}

/** What a cache does with a value its storage refuses: return it, report it, and never serve it from the cache. */
export async function expectUnstorableReportedNotCached(storage: Storage, label: string): Promise<void> {
  const errors: string[] = [];
  mochiEvents.on('cache:error', (event) => errors.push(`${event.operation}: ${(event.error as Error).message}`));
  const cache = new MochiCache({ storage });
  let calls = 0;
  const compute = () => ({ call: ++calls, price: new Money(1250) });

  const first = await cache.fetchWithStatus('unstorable', compute);
  const second = await cache.fetchWithStatus('unstorable', compute);
  expect([first.status, second.status]).toEqual(['miss', 'miss']);
  expect(second.value.price).toBeInstanceOf(Money);
  expect(calls).toBe(2);
  expect(errors).toHaveLength(2);
  expect(errors[0]).toStartWith(`set: ${label}: cannot store the value at ".value.price": Cannot stringify arbitrary non-POJOs.`);

  await expect(cache.set('unstorable', new Money(1))).rejects.toThrow(`${label}: cannot store the value at ".value"`);
}
