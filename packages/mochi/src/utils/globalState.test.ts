import { afterEach, expect, test } from 'bun:test';
import { peekGlobal, pinGlobal, unpinGlobal } from './globalState';

const KEY = '__mochi_global_state_test__';
const STORE = '__mochi_pins__';
const slot = globalThis as unknown as Record<string, unknown>;
const originalProto = Object.getPrototypeOf(globalThis);

// Mirrors the browser's WindowProperties object, which exposes `<p id="…">` one step up the global's prototype chain.
function exposeNamedElement(name: string, element: object): void {
  Object.setPrototypeOf(globalThis, Object.create(originalProto, { [name]: { value: element, writable: true, configurable: true } }));
}

afterEach(() => {
  Object.setPrototypeOf(globalThis, originalProto);
  unpinGlobal(KEY);
});

test('an element exposed by DOM named access does not stand in for the pin store', () => {
  const saved = slot[STORE];
  delete slot[STORE];
  try {
    const element = { tagName: 'P' };
    exposeNamedElement(STORE, element);
    expect(slot[STORE]).toBe(element);

    const pool = pinGlobal(KEY, () => new Set<string>());

    expect(pool).toBeInstanceOf(Set);
    expect(pinGlobal(KEY, () => new Set<string>())).toBe(pool);
    expect(Object.hasOwn(globalThis, STORE)).toBe(true);
  } finally {
    slot[STORE] = saved;
  }
});

test('the factory runs once and later calls reuse its value', () => {
  let runs = 0;
  const first = pinGlobal(KEY, () => ({ n: ++runs }));
  const second = pinGlobal(KEY, () => ({ n: ++runs }));

  expect(second).toBe(first);
  expect(runs).toBe(1);
  expect(peekGlobal(KEY)).toBe(first);
});

test('a nullish value is replaced', () => {
  pinGlobal<string | undefined>(KEY, () => undefined);

  expect(pinGlobal(KEY, () => 'fresh')).toBe('fresh');
});

test('pins share one literal-keyed store rather than one global per key', () => {
  pinGlobal(KEY, () => 1);

  expect(slot[KEY]).toBeUndefined();
  expect((slot[STORE] as Record<string, unknown>)[KEY]).toBe(1);
});
