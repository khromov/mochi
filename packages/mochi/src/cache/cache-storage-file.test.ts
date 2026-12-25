import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MochiCache } from './cache';
import { FileStorage, isBlobRef, readBlobRef, type BlobRef } from './cache-storage';
import {
  expectArraySubclassStoredAsArray,
  expectMissAndHitAgree,
  expectStoredAsWritten,
  expectUnstorableReportedNotCached,
  expectUnsupportedValuesRefused,
  expectViewsStoreOwnBytes,
} from '../__fixtures__/cache/storedValues';
import { mochiEvents } from '../events';

const wait = Bun.sleep;

// Track every store/dir a test creates so we can tear timers + files down.
const created: FileStorage[] = [];
const dirs: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mochi-filecache-'));
  dirs.push(dir);
  return dir;
}

function makeStorage(options: Partial<ConstructorParameters<typeof FileStorage>[0]> = {}): FileStorage {
  // Disable the background sweeper by default so tests don't leak timers; the
  // sweep tests call `sweep()` directly.
  const storage = new FileStorage({ directory: makeDir(), purgeInterval: 0, ...options });
  created.push(storage);
  return storage;
}

afterEach(() => {
  mochiEvents.all.clear();
  for (const storage of created) {
    storage.dispose();
  }
  created.length = 0;
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs.length = 0;
});

describe('FileStorage', () => {
  test('round-trips get/set/remove/clear', async () => {
    const storage = makeStorage();

    expect(await storage.getItem('missing')).toBeNull();

    await storage.setItem('a', { value: 1, createdAt: 123 });
    expect(await storage.getItem('a')).toEqual({ value: 1, createdAt: 123 });

    await storage.removeItem('a');
    expect(await storage.getItem('a')).toBeNull();

    await storage.setItem('b', { value: 2, createdAt: 0 });
    await storage.setItem('c', { value: 3, createdAt: 0 });
    await storage.clear();
    expect(await storage.getItem('b')).toBeNull();
    expect(await storage.getItem('c')).toBeNull();
  });

  test('removeItem on a missing key is a no-op', async () => {
    const storage = makeStorage();
    await expect(storage.removeItem('nope')).resolves.toBeUndefined();
  });

  test('handles arbitrary key strings via hashing', async () => {
    const storage = makeStorage();
    const key = 'pokemon:pikachu/nested?weird=1 ünïcode';
    await storage.setItem(key, { value: 'ok', createdAt: 1 });
    expect(await storage.getItem(key)).toEqual({ value: 'ok', createdAt: 1 });
  });

  test('a corrupt file surfaces as a read error (cache degrades to a miss)', async () => {
    const dir = makeDir();
    const storage = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(storage);

    await storage.setItem('k', { value: 1, createdAt: 0 });
    // Overwrite the on-disk file with invalid JSON.
    const file = readdirSync(dir).find((n) => n.endsWith('.json'));
    expect(file).toBeDefined();
    await Bun.write(join(dir, file!), '{ not json');
    await expect(storage.getItem('k')).rejects.toThrow(SyntaxError);

    // Wired through MochiCache, a read error degrades to a `miss` + recompute.
    const cache = new MochiCache({ storage });
    let calls = 0;
    expect(await cache.fetch('k', () => ++calls)).toBe(1);
    expect(calls).toBe(1);
  });

  test('persists across FileStorage instances on the same directory', async () => {
    const dir = makeDir();
    const first = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(first);
    await first.setItem('k', { value: 'persisted', createdAt: 42 });

    const second = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(second);
    expect(await second.getItem('k')).toEqual({ value: 'persisted', createdAt: 42 });
  });

  test('purgeOnInit clears the directory on construction', async () => {
    const dir = makeDir();
    const first = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(first);
    await first.setItem('k', { value: 1, createdAt: 0 });
    expect(readdirSync(dir).length).toBeGreaterThan(0);

    const fresh = new FileStorage({ directory: dir, purgeInterval: 0, purgeOnInit: true });
    created.push(fresh);
    expect(readdirSync(dir).filter((n) => n.endsWith('.json'))).toEqual([]);
    expect(await fresh.getItem('k')).toBeNull();
  });

  test('rejects option values that would silently empty or never sweep the cache, before purgeOnInit runs', async () => {
    const directory = makeDir();
    const keep = makeStorage({ directory });
    await keep.setItem('k', { value: 1, createdAt: 0 });

    for (const maxAge of [0, -1, Number.NaN, '1000']) {
      expect(() => new FileStorage({ directory, purgeOnInit: true, maxAge: maxAge as number })).toThrow('FileStorage: maxAge must be a positive number.');
    }
    expect(() => new FileStorage({ directory, purgeOnInit: true, purgeInterval: Number.NaN })).toThrow(/FileStorage: purgeInterval must be a finite number/);
    expect(() => new FileStorage({ directory, purgeOnInit: true, purgeInterval: '50' as unknown as number })).toThrow(/purgeInterval/);
    expect(() => new FileStorage({ directory, purgeOnInit: 'yes' as unknown as boolean })).toThrow('FileStorage: purgeOnInit must be a boolean.');
    expect(await keep.getItem('k')).toEqual({ value: 1, createdAt: 0 });

    const forever = makeStorage({ directory, maxAge: Number.POSITIVE_INFINITY });
    expect(await forever.sweep(Date.now() + 1e12)).toEqual({ removed: 0 });
  });

  test('a purgeInterval beyond the 32-bit timer limit does not turn into a 1ms sweep storm', async () => {
    let sweeps = 0;
    mochiEvents.on('cache:sweep', () => sweeps++);
    makeStorage({ purgeInterval: 30 * 24 * 60 * 60 * 1_000, maxAge: 5 });
    await wait(60);
    expect(sweeps).toBe(0);
  });

  test('a Date, Map, Set, BigInt and every other supported type reads back as it was written', async () => {
    await expectStoredAsWritten(makeStorage());
  });

  test('a value that cannot be represented fails the write and names where it is', async () => {
    await expectUnsupportedValuesRefused(makeStorage(), 'FileStorage');
    await expectUnsupportedValuesRefused(makeStorage({ offloadBinary: true }), 'FileStorage');
  });

  test('an array subclass, such as a database result, is stored and reads back as a plain array', async () => {
    await expectArraySubclassStoredAsArray(makeStorage());
  });

  test('a view over part of a buffer is stored as its own bytes', async () => {
    await expectViewsStoreOwnBytes(makeStorage());
  });

  test('a cache returns the same value on a miss and on a hit', async () => {
    await expectMissAndHitAgree(makeStorage());
  });

  test('a cache returns a value it cannot store, reports it, and never serves it from the cache', async () => {
    await expectUnstorableReportedNotCached(makeStorage(), 'FileStorage');
  });

  test('a file in the form 0.9 wrote is a miss the next write replaces, and is left out of keys()', async () => {
    const storage = makeStorage({ maxAge: 50 });
    await storage.setItem('new', { value: 1, createdAt: 0 });
    await Bun.write(storage.pathForKey('old'), JSON.stringify({ __mochiKey: 'old', __mochiValue: { value: { at: '1970-01-01T00:00:00.000Z' }, createdAt: Date.now() } }));
    expect(await storage.getItem('old')).toBeNull();
    expect(await storage.keys()).toEqual(['new']);
    expect(await storage.count()).toBe(2);

    const cache = new MochiCache({ storage });
    expect(await cache.fetchWithStatus('old', () => ({ at: new Date(0) }))).toEqual({ value: { at: new Date(0) }, status: 'miss' });
    expect(await cache.fetchWithStatus<unknown>('old', () => 'recomputed')).toEqual({ value: { at: new Date(0) }, status: 'fresh' });
    expect((await storage.keys()).toSorted()).toEqual(['new', 'old']);
  });

  test('sweep removes files older than maxAge and keeps fresh ones', async () => {
    const storage = makeStorage({ maxAge: 50 });
    // Stamping before the write puts the file's mtime at or after it, so a sweep as-of `before` always sees it fresh
    // however slowly the fsync and rename run on a loaded CI host; a bare `sweep()` flakes when the write outlasts maxAge.
    const before = Date.now();
    await storage.setItem('k', { value: 1, createdAt: 0 });

    // Nothing expired yet.
    expect(await storage.sweep(before)).toEqual({ removed: 0 });
    expect(await storage.getItem('k')).not.toBeNull();

    // Advance the clock past maxAge relative to the file's mtime.
    const swept = await storage.sweep(Date.now() + 1_000);
    expect(swept.removed).toBe(1);
    expect(await storage.getItem('k')).toBeNull();
  });

  test('background sweeper emits cache:sweep', async () => {
    const events: number[] = [];
    mochiEvents.on('cache:sweep', ({ removed }) => events.push(removed));

    const storage = makeStorage({ maxAge: 5, purgeInterval: 20 });
    await storage.setItem('k', { value: 1, createdAt: 0 });

    // Polls the actual removal rather than a fixed wait or event count: parallel CI load can starve the 20ms interval
    // timer, and the sweeper's initial pass can fire before the entry ages past maxAge, so `events.length` reaching 1
    // doesn't yet mean `k` was reclaimed.
    for (let i = 0; i < 200 && ((await storage.getItem('k')) !== null || events.length === 0); i++) {
      await wait(10);
    }
    expect(await storage.getItem('k')).toBeNull();
    // Polled for above, not just asserted: this has been observed failing on
    // Windows CI with the entry gone but no event yet recorded. Waiting on both
    // observable effects removes the ordering assumption between them.
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  test('a second store on the same directory takes the sweeper over instead of adding one', async () => {
    let ticks = 0;
    mochiEvents.on('cache:sweep', () => ticks++);

    // Three deep so a take-over that only ever displaces the immediately preceding store is caught too.
    const dir = makeDir();
    created.push(new FileStorage({ directory: dir, maxAge: 5, purgeInterval: 20 }));
    created.push(new FileStorage({ directory: dir, maxAge: 5, purgeInterval: 20 }));
    const newest = new FileStorage({ directory: dir, maxAge: 5, purgeInterval: 20 });
    created.push(newest);

    for (let i = 0; i < 200 && ticks === 0; i++) {
      await wait(10);
    }
    expect(ticks).toBeGreaterThanOrEqual(1);

    // Asserts silence after disposing the owner rather than counting events over a window, which flakes when CI load
    // starves the 20ms interval. The wait before snapshotting lets a sweep already in flight at dispose() land first.
    newest.dispose();
    await wait(50);
    const settled = ticks;
    await wait(200);
    expect(ticks).toBe(settled);
  });

  // Guards the ownership check in `dispose()`: a superseded store must not clear the live owner's registry entry.
  test('disposing a superseded store leaves the newest one sweeping', async () => {
    let ticks = 0;
    mochiEvents.on('cache:sweep', () => ticks++);

    const dir = makeDir();
    const first = new FileStorage({ directory: dir, maxAge: 5, purgeInterval: 20 });
    created.push(first);
    created.push(new FileStorage({ directory: dir, maxAge: 5, purgeInterval: 20 }));

    first.dispose();
    for (let i = 0; i < 200 && ticks === 0; i++) {
      await wait(10);
    }
    expect(ticks).toBeGreaterThanOrEqual(1);
  });

  test('sweep reports the plaintext keys it removed when asked', async () => {
    const storage = makeStorage({ maxAge: 50 });
    await storage.setItem('alpha', { value: 1, createdAt: 0 });
    await storage.setItem('beta', { value: 2, createdAt: 0 });

    const swept = await storage.sweep(Date.now() + 1_000, { reportKeys: true });
    expect(swept.removed).toBe(2);
    // Filenames are sha256(key), so these can only come from the stored envelope.
    expect(swept.removedKeys?.toSorted()).toEqual(['alpha', 'beta']);
  });

  test('sweep omits removedKeys unless reportKeys is set', async () => {
    const storage = makeStorage({ maxAge: 50 });
    await storage.setItem('alpha', { value: 1, createdAt: 0 });

    const swept = await storage.sweep(Date.now() + 1_000);
    expect(swept.removed).toBe(1);
    expect(swept.removedKeys).toBeUndefined();
  });

  test('sweep removes an envelope-less file but reports no key for it', async () => {
    const storage = makeStorage({ maxAge: 50 });
    await storage.setItem('alpha', { value: 1, createdAt: 0 });
    // A legacy/corrupt file: valid JSON, no `__mochiKey` envelope. Its key is
    // unrecoverable, so it must count toward `removed` without inventing a key.
    await Bun.write(join(storage.pathForKey('alpha'), '..', 'deadbeef.json'), JSON.stringify({ nope: true }));

    const swept = await storage.sweep(Date.now() + 1_000, { reportKeys: true });
    expect(swept.removed).toBe(2);
    expect(swept.removedKeys).toEqual(['alpha']);
  });
});

describe('MochiCache with FileStorage (stale-while-revalidate)', () => {
  test('fresh hit does not re-run fn', async () => {
    const cache = new MochiCache({ storage: makeStorage(), minTimeToStale: 1_000, maxTimeToLive: 5_000 });
    let calls = 0;
    const fn = () => ++calls;

    expect(await cache.fetch('k', fn)).toBe(1);
    expect(await cache.fetch('k', fn)).toBe(1);
    expect(calls).toBe(1);
  });

  test('stale returns cached value and revalidates in the background', async () => {
    const storage = makeStorage();
    const cache = new MochiCache({ storage, minTimeToStale: 10, maxTimeToLive: 5_000 });
    let calls = 0;
    const fn = () => ++calls;

    expect(await cache.fetch('k', fn)).toBe(1);
    await wait(30);

    const stale = await cache.fetchWithStatus('k', fn);
    expect(stale.value).toBe(1);
    expect(stale.status).toBe('stale');

    // Polls the backing store for the background revalidation's write, since a fixed sleep flakes when the disk write
    // outlasts it on Windows CI. It reads storage directly because `cache.fetch` would kick a second stale
    // revalidation before the first landed.
    for (let i = 0; i < 250; i++) {
      if (((await storage.getItem('k')) as { value?: number } | null)?.value === 2) {
        break;
      }
      await wait(2);
    }
    expect(await cache.fetch('k', fn)).toBe(2);
  });

  test('expired blocks on fn and returns the new value', async () => {
    const cache = new MochiCache({ storage: makeStorage(), minTimeToStale: 10, maxTimeToLive: 30 });
    let calls = 0;
    const fn = () => ++calls;

    expect(await cache.fetch('k', fn)).toBe(1);
    await wait(50);

    const expired = await cache.fetchWithStatus('k', fn);
    expect(expired.value).toBe(2);
    expect(expired.status).toBe('expired');
  });

  test('stale read returns immediately without awaiting the background revalidation', async () => {
    const cache = new MochiCache({ storage: makeStorage(), minTimeToStale: 10, maxTimeToLive: 5_000 });
    let calls = 0;
    let revalidateStarted = false;
    // A deliberately slow revalidation: if the stale read awaited it, the read
    // below would take >= 100ms.
    const fn = async () => {
      calls++;
      if (calls > 1) {
        revalidateStarted = true;
        await wait(100);
      }
      return calls;
    };

    expect(await cache.fetch('k', fn)).toBe(1);
    await wait(30);

    const start = Date.now();
    const stale = await cache.fetchWithStatus('k', fn);
    const elapsed = Date.now() - start;

    expect(stale).toEqual({ value: 1, status: 'stale' });
    expect(revalidateStarted).toBe(true); // background refetch was kicked off
    expect(elapsed).toBeLessThan(80); // ...but the stale read did NOT wait for it
  });

  test('background revalidation writes the refreshed value through to disk', async () => {
    const dir = makeDir();
    const storage = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(storage);
    const cache = new MochiCache({ storage, minTimeToStale: 10, maxTimeToLive: 5_000 });
    let calls = 0;
    const fn = () => ++calls;

    expect(await cache.fetch('k', fn)).toBe(1);
    await wait(30);

    // Trigger the stale read; it returns 1 and revalidates in the background.
    expect((await cache.fetchWithStatus('k', fn)).status).toBe('stale');

    // A brand-new FileStorage over the same directory seeing the persisted refresh proves SWR wrote the new value
    // through to disk. The background write is fire-and-forget, so this polls rather than assuming a fixed sleep is
    // long enough for Windows CI's coarser timers and disk I/O.
    const reopened = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(reopened);
    let entry: { value: number } | null = null;
    for (let i = 0; i < 250; i++) {
      entry = (await reopened.getItem('k')) as { value: number } | null;
      if (entry?.value === 2) {
        break;
      }
      await wait(2);
    }
    expect(entry?.value).toBe(2);
  });
});

describe('FileStorage binary offload (offloadBinary: true)', () => {
  function countDirs(dir: string): number {
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).length;
  }

  // Offloading is opt-in; this suite covers the opted-in behavior.
  function makeOffloadStorage(dir: string, options: Partial<ConstructorParameters<typeof FileStorage>[0]> = {}): FileStorage {
    const storage = new FileStorage({ directory: dir, purgeInterval: 0, offloadBinary: true, ...options });
    created.push(storage);
    return storage;
  }

  test('offloads a binary field to a nested folder and resolves it lazily', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir);

    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    await storage.setItem('img', { value: { meta: 'hi', bytes }, createdAt: 7 });

    // The JSON no longer carries the raw bytes; a blob folder holds them.
    expect(countDirs(dir)).toBe(1);

    const raw = (await storage.getItem('img')) as { value: { meta: string; bytes: BlobRef }; createdAt: number };
    expect(raw.value.meta).toBe('hi');
    expect(raw.createdAt).toBe(7);
    // Binary field comes back as a lazy ref, not eagerly-loaded bytes.
    expect(isBlobRef(raw.value.bytes)).toBe(true);
    expect(raw.value.bytes.bytes).toBe(5);
    expect(Array.from(await readBlobRef(raw.value.bytes))).toEqual([1, 2, 3, 4, 5]);
  });

  test('removeItem reclaims the blob folder with the JSON', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir);

    await storage.setItem('img', { value: { bytes: new Uint8Array([9]) }, createdAt: 0 });
    expect(countDirs(dir)).toBe(1);
    await storage.removeItem('img');
    expect(readdirSync(dir)).toHaveLength(0);
  });

  test('clear removes blob folders too', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir);

    await storage.setItem('a', { value: { bytes: new Uint8Array([1]) }, createdAt: 0 });
    await storage.setItem('b', { value: { bytes: new Uint8Array([2]) }, createdAt: 0 });
    await storage.clear();
    expect(readdirSync(dir)).toHaveLength(0);
  });

  test('sweep reclaims aged-out blob folders', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir, { maxAge: 1_000 });

    await storage.setItem('img', { value: { bytes: new Uint8Array([1, 2, 3]) }, createdAt: 0 });
    expect(countDirs(dir)).toBe(1);

    const swept = await storage.sweep(Date.now() + 10_000);
    expect(swept.removed).toBe(1);
    expect(readdirSync(dir)).toHaveLength(0); // json + blob folder both gone
  });

  test('sweep leaves a young orphaned blob folder for a later pass (in-flight first write)', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir, { maxAge: 1_000 });

    // A blob folder with no owning JSON — exactly what a concurrent first write
    // looks like between its blob rename and its JSON rename.
    await Bun.write(join(dir, 'deadbeef', 'b0.bin'), new Uint8Array([1, 2, 3]));

    await storage.sweep(Date.now());
    expect(countDirs(dir)).toBe(1);

    // Once older than the grace window it's a genuine crash orphan — reclaimed.
    await storage.sweep(Date.now() + 20_000);
    expect(countDirs(dir)).toBe(0);
  });

  test('content-addressed blobs never serve torn bytes: each ref reads its own generation', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir);

    await storage.setItem('img', { value: { bytes: new Uint8Array([1, 1, 1]) }, createdAt: 1 });
    const gen1 = (await storage.getItem('img')) as { value: { bytes: BlobRef } };
    await storage.setItem('img', { value: { bytes: new Uint8Array([2, 2, 2, 2]) }, createdAt: 2 });
    const gen2 = (await storage.getItem('img')) as { value: { bytes: BlobRef } };

    // Different bytes → different content-addressed filename, so the two refs never
    // alias: the new bytes are written to a new file rather than over gen1's.
    expect(gen2.value.bytes.path).not.toBe(gen1.value.bytes.path);
    expect(Array.from(await readBlobRef(gen2.value.bytes))).toEqual([2, 2, 2, 2]);
    // The superseded blob is left on disk (reclaimed with the folder later), so an
    // outstanding gen1 ref still reads its own bytes — never gen2's.
    expect(Array.from(await readBlobRef(gen1.value.bytes))).toEqual([1, 1, 1]);
  });

  test('identical bytes dedupe to a single content-addressed blob file', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir);

    await storage.setItem('img', { value: { bytes: new Uint8Array([7, 7]) }, createdAt: 1 });
    await storage.setItem('img', { value: { bytes: new Uint8Array([7, 7]) }, createdAt: 2 });

    const blobDirs = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory());
    expect(blobDirs).toHaveLength(1);
    // Same bytes → same digest → one file, no rewrite on the second setItem.
    expect(readdirSync(join(dir, blobDirs[0]!.name))).toHaveLength(1);
    const current = (await storage.getItem('img')) as { value: { bytes: BlobRef } };
    expect(Array.from(await readBlobRef(current.value.bytes))).toEqual([7, 7]);
  });

  test('re-persisting a read-back value keeps the existing blob (markStale path)', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir);
    const cache = new MochiCache({ minTimeToStale: 50, maxTimeToLive: 10_000, storage });

    await cache.fetch('img', () => ({ bytes: new Uint8Array([5, 5, 5]) }));
    await cache.markStale('img'); // reads the BlobRef back and re-persists the envelope
    const after = (await storage.getItem('img')) as { value: { bytes: BlobRef } };
    expect(isBlobRef(after.value.bytes)).toBe(true);
    expect(Array.from(await readBlobRef(after.value.bytes))).toEqual([5, 5, 5]);
    // Still exactly one blob folder — markStale reused it rather than orphaning one.
    expect(countDirs(dir)).toBe(1);
  });

  test('count reports the number of persisted entries (json files only)', async () => {
    const storage = makeStorage({ offloadBinary: true });
    expect(await storage.count()).toBe(0);

    await storage.setItem('a', { value: 1, createdAt: 0 });
    await storage.setItem('b', { value: { bytes: new Uint8Array([1, 2]) }, createdAt: 0 });
    // Two entries — the blob folder for 'b' must not inflate the count.
    expect(await storage.count()).toBe(2);

    await storage.removeItem('a');
    expect(await storage.count()).toBe(1);

    await storage.clear();
    expect(await storage.count()).toBe(0);
  });

  test('keys lists the plaintext keys of persisted entries', async () => {
    const storage = makeStorage({ offloadBinary: true });
    expect(await storage.keys()).toEqual([]);

    await storage.setItem('pokemon:pikachu', { value: 1, createdAt: 0 });
    await storage.setItem('img:orig:https://example.com/a.png', { value: { bytes: new Uint8Array([1]) }, createdAt: 0 });
    expect((await storage.keys()).sort()).toEqual(['img:orig:https://example.com/a.png', 'pokemon:pikachu']);

    // A round-trip through getItem still returns the unwrapped value.
    expect(await storage.getItem('pokemon:pikachu')).toEqual({ value: 1, createdAt: 0 });

    await storage.removeItem('pokemon:pikachu');
    expect(await storage.keys()).toEqual(['img:orig:https://example.com/a.png']);
  });

  test('durable write leaves no temp files behind (all renamed into place)', async () => {
    const dir = makeDir();
    const storage = makeOffloadStorage(dir);

    await storage.setItem('img', { value: { meta: 'hi', bytes: new Uint8Array([1, 2, 3, 4]) }, createdAt: 0 });

    // Round-trips through the durable-write path.
    const raw = (await storage.getItem('img')) as { value: { meta: string; bytes: BlobRef } };
    expect(raw.value.meta).toBe('hi');
    expect(Array.from(await readBlobRef(raw.value.bytes))).toEqual([1, 2, 3, 4]);

    // No `.tmp` survivors anywhere — every temp write was fsynced then renamed.
    const tmpLeftovers = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.name.endsWith('.tmp'));
    expect(tmpLeftovers).toHaveLength(0);
  });
});

describe('FileStorage binary inline (offloadBinary off, the default)', () => {
  test('a binary field round-trips as Uint8Array with no blob folder', async () => {
    const dir = makeDir();
    const storage = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(storage);

    const bytes = new Uint8Array([1, 2, 3, 4, 5]);
    await storage.setItem('img', { value: { meta: 'hi', nested: [bytes] }, createdAt: 7 });

    // Everything lives in the JSON — no per-key blob folder was created.
    expect(readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory())).toHaveLength(0);

    const raw = (await storage.getItem('img')) as { value: { meta: string; nested: unknown[] }; createdAt: number };
    expect(raw.value.meta).toBe('hi');
    expect(raw.createdAt).toBe(7);
    // The bytes come back eagerly as a real Uint8Array, not a lazy BlobRef.
    expect(isBlobRef(raw.value.nested[0])).toBe(false);
    expect(raw.value.nested[0]).toBeInstanceOf(Uint8Array);
    expect(Array.from(raw.value.nested[0] as Uint8Array)).toEqual([1, 2, 3, 4, 5]);
  });

  test('entries written with offloadBinary on still read as BlobRefs after the flag is dropped', async () => {
    const dir = makeDir();
    const writer = new FileStorage({ directory: dir, purgeInterval: 0, offloadBinary: true });
    created.push(writer);
    await writer.setItem('img', { value: { bytes: new Uint8Array([8, 9]) }, createdAt: 0 });

    // Pointers on disk are self-describing, so a default (flag-off) storage over
    // the same directory still resolves them.
    const reader = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(reader);
    const raw = (await reader.getItem('img')) as { value: { bytes: BlobRef } };
    expect(isBlobRef(raw.value.bytes)).toBe(true);
    expect(Array.from(await readBlobRef(raw.value.bytes))).toEqual([8, 9]);
  });
});

describe('FileStorage blob pointers and cached data', () => {
  test('cached data shaped like a blob pointer reads back as plain data, not a BlobRef', async () => {
    const storage = makeStorage({ offloadBinary: true });
    const blobPath = `${'a'.repeat(64)}/${'b'.repeat(64)}.bin`;
    const value = {
      current: { path: blobPath, bytes: 1 },
      former: { __mochiBlob: blobPath, bytes: 1 },
      binary: { __mochiBinary: 'aGk=' },
      tagged: ['MochiBlob', { path: blobPath, bytes: 1 }],
    };
    await storage.setItem('profile', { value, createdAt: 0 });

    const raw = (await storage.getItem('profile')) as { value: typeof value };
    expect(raw.value).toStrictEqual(value);
    expect(Object.values(raw.value).some(isBlobRef)).toBe(false);
  });

  test('a stored pointer that names no blob file of the cache is a read error, not a path to follow', async () => {
    const storage = makeStorage();
    await storage.setItem('k', { value: 1, createdAt: 0 });
    const tampered = `{"__mochiKey":"k","__mochiDevalue":[{"value":1},["MochiBlob",2],{"path":3,"bytes":4},"${'../'.repeat(16)}etc/passwd",1]}`;
    await Bun.write(storage.pathForKey('k'), tampered);
    await expect(storage.getItem('k')).rejects.toThrow('does not name a blob file of this cache');
  });

  test('a BlobRef outside the storage directory round-trips verbatim', async () => {
    const storage = makeStorage({ offloadBinary: true });
    const foreign: BlobRef = { __mochiBlobRef: true, path: join(makeDir(), 'x.bin'), bytes: 3 };
    await storage.setItem('k', { value: { foreign }, createdAt: 0 });

    const raw = (await storage.getItem('k')) as { value: { foreign: BlobRef } };
    expect(raw.value.foreign).toEqual(foreign);
  });
});

// Two MochiCache instances over one shared directory model two load-balanced processes: each keeps its own in-process
// `inflight` Map over a common FileStorage that reads fresh from disk on every getItem, so the advisory marker one
// writes is visible to the other.
describe('MochiCache cross-process in-flight marker (shared FileStorage)', () => {
  // Mirrors MochiCache.markerKey — the tests are deliberately white-box on this.
  const markerKey = (key: string) => `mochi:inflight:${key}`;

  // `inflightTimeout` does two jobs in MochiCache: it leases the marker and caps how long a recompute may run. Every
  // test below is about marker semantics, so the lease must far outlast the durable writes a recompute performs — a
  // tight value turns slow disk I/O into a spurious "recompute timed out", which Windows CI hit, where one test here
  // takes 400–1300ms against 10–50ms for plain FileStorage. Tests exercising the cap set their own short value.
  const LEASE = 30_000;

  // How long to sleep to age an entry past a deliberately tiny TTL. The timestamp is stamped when the durable write
  // lands rather than when `fetch` was called, so a wait barely longer than the TTL leaves no margin for disk latency
  // and the entry reads stale instead of expired, handing the test a cached value — observed on Linux CI. Waiting far
  // longer costs milliseconds and removes the race.
  const AGE_PAST = 200;

  function twoProcesses(opts: { minTimeToStale: number; maxTimeToLive: number; inflightTimeout: number }) {
    const dir = makeDir();
    const storageA = new FileStorage({ directory: dir, purgeInterval: 0 });
    const storageB = new FileStorage({ directory: dir, purgeInterval: 0 });
    created.push(storageA, storageB);
    const common = { ...opts, crossProcessInflight: true } as const;
    return {
      storageA,
      storageB,
      cacheA: new MochiCache({ storage: storageA, ...common }),
      cacheB: new MochiCache({ storage: storageB, ...common }),
    };
  }

  test('a peer refreshing a stale entry makes another process serve stale without re-running fn', async () => {
    const { storageA, cacheA, cacheB } = twoProcesses({ minTimeToStale: 20, maxTimeToLive: 10_000, inflightTimeout: LEASE });

    await cacheA.fetch('k', () => 1);
    await wait(AGE_PAST); // age into the stale window on both

    // A serves stale and kicks off a background revalidation that parks in fn,
    // holding the marker for the duration.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // A run writes its marker before calling fn, so fn being entered means the marker has landed — a deterministic
    // signal, where polling for the marker on a fixed budget raced slow CI disks.
    let entered!: () => void;
    const inFn = new Promise<void>((r) => (entered = r));
    let aCalls = 0;
    const aStale = await cacheA.fetchWithStatus('k', async () => {
      aCalls++;
      entered();
      await gate;
      return 2;
    });
    expect(aStale.status).toBe('stale');
    await inFn;
    expect(await storageA.getItem(markerKey('k'))).not.toBeNull();

    // B hits the same stale entry, sees A's fresh marker, and defers.
    const deferred: string[] = [];
    mochiEvents.on('cache:inflight:deferred', (e) => deferred.push(e.key));
    let bCalls = 0;
    const bRead = await cacheB.fetchWithStatus('k', () => {
      bCalls++;
      return 99;
    });

    expect(bRead).toEqual({ value: 1, status: 'stale' });
    expect(bCalls).toBe(0); // B did NOT run a duplicate regeneration
    expect(deferred).toContain('k');

    // Release A: exactly one regeneration happened across both processes.
    // whenIdle() settles only after the run's write and marker removal, so the marker must already be gone.
    release();
    await cacheA.whenIdle();
    expect(await storageA.getItem(markerKey('k'))).toBeNull();
    expect(aCalls).toBe(1);
  });

  test('a peer refreshing an expired entry makes another process serve the old value instead of recomputing', async () => {
    const { storageA, cacheA, cacheB } = twoProcesses({ minTimeToStale: 10, maxTimeToLive: 30, inflightTimeout: LEASE });

    await cacheA.fetch('k', () => 1);
    await wait(AGE_PAST); // past maxTimeToLive → expired on both

    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const inFn = new Promise<void>((r) => (entered = r));
    let aCalls = 0;
    // The expired path awaits run(), so A's read only resolves once fn releases.
    const aRead = cacheA.fetchWithStatus('k', async () => {
      aCalls++;
      entered();
      await gate;
      return 2;
    });
    await inFn;
    expect(await storageA.getItem(markerKey('k'))).not.toBeNull();

    let bCalls = 0;
    const bRead = await cacheB.fetchWithStatus('k', () => {
      bCalls++;
      return 99;
    });
    expect(bRead).toEqual({ value: 1, status: 'stale' });
    expect(bCalls).toBe(0);

    release();
    expect((await aRead).value).toBe(2);
    expect(aCalls).toBe(1);
  });

  test('a marker past its lease is ignored so a crashed peer never blocks regeneration', async () => {
    // The lease length is arbitrary here — what the test turns on is the marker's
    // `startedAt` being older than it, which is arithmetic, not elapsed time.
    const inflightTimeout = LEASE;
    const { storageA, cacheA } = twoProcesses({ minTimeToStale: 10, maxTimeToLive: 30, inflightTimeout });

    await cacheA.fetch('k', () => 1);
    await wait(AGE_PAST); // expired

    // A crashed peer left a marker behind, now older than the lease.
    await storageA.setItem(markerKey('k'), { startedAt: Date.now() - (inflightTimeout + 50) });

    let calls = 0;
    const read = await cacheA.fetchWithStatus('k', () => {
      calls++;
      return 2;
    });
    expect(read).toEqual({ value: 2, status: 'expired' });
    expect(calls).toBe(1); // stale marker did not make us defer
  });

  test('does not defer to our own in-process regeneration — concurrent expired callers coalesce to one fresh regen', async () => {
    const { cacheA } = twoProcesses({ minTimeToStale: 10, maxTimeToLive: 30, inflightTimeout: LEASE });
    let calls = 0;
    const fn = async () => {
      calls++;
      await wait(20);
      return calls;
    };

    await cacheA.fetch('k', fn); // calls = 1
    await wait(AGE_PAST); // expired

    const [a, b] = await Promise.all([cacheA.fetchWithStatus('k', fn), cacheA.fetchWithStatus('k', fn)]);
    expect(a.value).toBe(2);
    expect(b.value).toBe(2); // both fresh via local coalescing, neither served stale
    expect(calls).toBe(2); // exactly one regeneration
  });

  test('delete removes the marker', async () => {
    const { storageA, storageB, cacheA } = twoProcesses({ minTimeToStale: 10, maxTimeToLive: 10_000, inflightTimeout: LEASE });

    await cacheA.fetch('k', () => 1);
    // A fresh marker as if a peer were mid-regen.
    await storageA.setItem(markerKey('k'), { startedAt: Date.now() });

    await cacheA.delete('k');

    expect(await storageB.getItem(markerKey('k'))).toBeNull();
  });

  test('a timed-out run settling late does not remove the marker of the run that superseded it', async () => {
    // inflightTimeout must be long enough that run 2 never trips it while we wait
    // for its marker to land (the poll below can take a while under Windows disk
    // I/O); run 1 still times out first because it's held open until then.
    const { storageA, cacheA } = twoProcesses({ minTimeToStale: 10, maxTimeToLive: 10_000, inflightTimeout: 2_000 });

    // Run 1 hangs past the in-flight timeout, so its lock is released while its
    // work (and marker cleanup) is still pending.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => (releaseFirst = r));
    await expect(
      cacheA.fetch('k', async () => {
        await firstGate;
        return 1;
      }),
    ).rejects.toThrow(/timed out/);

    // Run 1's marker is still on disk — its cleanup is deferred until its `fn`
    // returns (released below), not when the timeout fired.
    const run1Marker = (await storageA.getItem(markerKey('k'))) as { runId?: string } | null;

    // Run 2 takes over the key and writes its own marker.
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((r) => (releaseSecond = r));
    const second = cacheA.fetch('k', async () => {
      await secondGate;
      return 2;
    });
    // Waits until run 2's marker, a different runId, has actually replaced run 1's. `waitForMarker(present)` checks
    // existence alone, which run 1's leftover already satisfies, so it can return before run 2 writes and let run 1's
    // late cleanup delete a still-current marker.
    for (let i = 0; i < 250; i++) {
      const marker = (await storageA.getItem(markerKey('k'))) as { runId?: string } | null;
      if (marker != null && marker.runId !== run1Marker?.runId) {
        break;
      }
      await wait(2);
    }

    // The abandoned first run settles late — it must leave run 2's marker alone,
    // so peer processes keep deferring to the regeneration that is still running.
    releaseFirst();
    await wait(30);
    expect(await storageA.getItem(markerKey('k'))).not.toBeNull();

    releaseSecond();
    expect(await second).toBe(2);
    expect(await storageA.getItem(markerKey('k'))).toBeNull();
  });
});
