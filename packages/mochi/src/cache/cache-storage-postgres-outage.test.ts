import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { MochiCache } from './cache';
import { SqlStorage, type SqlStorageOptions } from './cache-storage';
import { sqlCacheTuning } from './sql-backend';
import { sqlClientTuning } from '../utils/sqlClient';
import { startTestPostgres, type TestPostgres } from '../__fixtures__/postgres/startTestPostgres';
import { startBlackHole, startStartupCapture, startTcpProxy, type TcpProxy } from '../__fixtures__/postgres/tcpProxy';
import { mochiEvents } from '../events';
import { initExtensions } from '../extensions';

// How SqlStorage behaves when the database is slow, silent or refusing: each test waits out a real timeout or
// cool-off, so they are kept apart from the rest of the SqlStorage suite.
const wait = Bun.sleep;

const tuningDefaults = { ...sqlCacheTuning };
const clientTuningDefaults = { ...sqlClientTuning };
let pg: TestPostgres;
const created: SqlStorage[] = [];
const proxies: TcpProxy[] = [];

beforeAll(async () => {
  pg = await startTestPostgres({ maxConnections: Infinity });
});

afterEach(async () => {
  mochiEvents.all.clear();
  initExtensions({});
  Object.assign(sqlCacheTuning, tuningDefaults);
  Object.assign(sqlClientTuning, clientTuningDefaults);
  for (const proxy of proxies) {
    proxy.stall(false);
  }
  for (const storage of created) {
    await storage.dispose();
  }
  created.length = 0;
  for (const proxy of proxies) {
    proxy.close();
  }
  proxies.length = 0;
});

afterAll(async () => {
  await pg?.close();
});

function makeStorage(options: Omit<SqlStorageOptions, 'storage'> & { url?: string } = {}): SqlStorage {
  const { url, ...rest } = options;
  const storage = new SqlStorage({ storage: { type: 'postgres', url: url ?? pg.url }, purgeInterval: 0, ...rest });
  created.push(storage);
  return storage;
}

function makeProxy(): { proxy: TcpProxy; url: string } {
  const proxy = startTcpProxy(pg.port);
  proxies.push(proxy);
  return { proxy, url: `postgres://postgres:postgres@127.0.0.1:${proxy.port}/postgres` };
}

describe('SqlStorage when the database misbehaves', () => {
  test('a statement the server never answers times out, later calls fail fast, and the cache recovers', async () => {
    sqlCacheTuning.queryTimeoutMs = 300;
    sqlCacheTuning.unavailableCooldownMs = 2_000;
    const { proxy, url } = makeProxy();
    const storage = makeStorage({ url });
    const cache = new MochiCache({ storage, minTimeToStale: 60_000, maxTimeToLive: 120_000 });
    expect(await cache.fetch('k', () => 'cached')).toBe('cached');

    const errors: string[] = [];
    mochiEvents.on('cache:error', (e) => errors.push((e.error as Error).name));
    proxy.stall(true);

    let started = performance.now();
    expect(await cache.fetch('k', () => 'recomputed')).toBe('recomputed');
    const first = performance.now() - started;
    expect(first).toBeGreaterThanOrEqual(250);
    expect(first).toBeLessThan(1_500);
    expect(errors[0]).toBe('SqlCacheTimeoutError');

    // Within the cool-off nothing waits on the database again.
    started = performance.now();
    for (let i = 0; i < 20; i++) {
      expect(await cache.fetch(`other-${i}`, () => i)).toBe(i);
    }
    // Twenty reads each waiting out the statement timeout would take six seconds.
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(errors.slice(1).every((name) => name === 'SqlCacheUnavailableError')).toBe(true);

    proxy.stall(false);
    await wait(2_100);
    expect(await cache.fetch('k', () => 'never')).toBe('cached');
    expect(await cache.fetch('k', () => 'never')).toBe('cached');
  });

  test('the cache:statementTimeoutMs, cache:cooldownMs and cache:postgresPoolSize filters set the limits a client opens with', async () => {
    const asked: string[] = [];
    initExtensions({
      filters: {
        'cache:statementTimeoutMs': (ms, { storage }) => (asked.push(`timeout:${storage}:${ms}`), 300),
        'cache:cooldownMs': (ms, { storage, reason }) => (asked.push(`cooldown:${storage}:${reason}:${ms}`), 600),
        'cache:postgresPoolSize': (size, { host, database }) => (asked.push(`pool:${host}/${database}:${size}`), 2),
      },
    });
    const { proxy, url } = makeProxy();
    const storage = makeStorage({ url });
    await Promise.all(Array.from({ length: 16 }, (_, i) => storage.setItem(`k-${i}`, { value: i, createdAt: 0 })));
    expect(asked.toSorted()).toEqual(['cooldown:postgres:unavailable:5000', 'pool:127.0.0.1/postgres:4', 'timeout:postgres:5000']);
    expect(proxy.open()).toBe(2);

    proxy.stall(true);
    const started = performance.now();
    await expect(storage.getItem('k-1')).rejects.toThrow('statement exceeded 300ms');
    // The default of five seconds would not be back within two.
    expect(performance.now() - started).toBeLessThan(2_000);
    await expect(storage.getItem('k-1')).rejects.toThrow(/failing fast/);

    proxy.stall(false);
    await wait(700);
    expect(await storage.getItem('k-1')).toEqual({ value: 1, createdAt: 0 });
  });

  test('a filter that returns something unusable fails the call and names the filter', async () => {
    initExtensions({ filters: { 'cache:postgresPoolSize': () => 0 } });
    const storage = makeStorage();
    await expect(storage.getItem('k')).rejects.toThrow("The 'cache:postgresPoolSize' filter must return a whole number of connections, 1 or more, but returned 0.");
  });

  test('a server that accepts the connection and then answers nothing fails the first use at the open limit', async () => {
    sqlClientTuning.initTimeoutMs = 500;
    sqlCacheTuning.unavailableCooldownMs = 500;
    const { proxy, url } = makeProxy();
    const storage = makeStorage({ url });
    proxy.stallQueries(true);

    const started = performance.now();
    await expect(storage.getItem('k')).rejects.toThrow('opening the database exceeded 500ms');
    // Without a limit on the whole open, this call would never come back.
    expect(performance.now() - started).toBeLessThan(3_000);

    proxy.stallQueries(false);
    await wait(600);
    await storage.setItem('k', { value: 1, createdAt: 0 });
    expect(await storage.getItem('k')).toEqual({ value: 1, createdAt: 0 });
  });

  test('the limit on opening covers the migration run too, which ends with it instead of holding its connection', async () => {
    sqlClientTuning.initTimeoutMs = 600;
    sqlCacheTuning.unavailableCooldownMs = 10_000;
    const { proxy, url } = makeProxy();
    const storage = makeStorage({ url });
    // The first statement of the open is answered late; everything after it, which is the migration run, never.
    proxy.stallQueries(true);
    setTimeout(() => {
      proxy.stallQueries(false);
      const poll = setInterval(() => {
        if (proxy.accepted() >= 2) {
          clearInterval(poll);
          proxy.stallQueries(true);
        }
      }, 1);
    }, 300);

    const started = performance.now();
    await expect(storage.getItem('k')).rejects.toThrow();
    expect(performance.now() - started).toBeLessThan(1_500);
    // A run with a full limit of its own would keep its connection for another 300ms.
    await wait(100);
    expect(proxy.open()).toBe(0);
  });

  test('dispose() waits for a pool that was replaced after a timeout, so no connection outlives it', async () => {
    sqlCacheTuning.queryTimeoutMs = 300;
    sqlClientTuning.closeTimeoutSeconds = 2;
    const { proxy, url } = makeProxy();
    const storage = makeStorage({ url });
    await Promise.all(Array.from({ length: 16 }, (_, i) => storage.setItem(`k-${i}`, { value: i, createdAt: 0 })));
    expect(proxy.open()).toBe(sqlClientTuning.poolMax);

    proxy.silence();
    await expect(storage.getItem('k-1')).rejects.toThrow('statement exceeded 300ms');
    await storage.dispose();
    // The proxy sees a socket close a moment after the client closes it; a dispose() that had not waited would be two seconds early.
    for (let i = 0; i < 50 && proxy.open() > 0; i++) {
      await wait(10);
    }
    expect(proxy.open()).toBe(0);
  });

  test('connections that go silent are replaced, so the cache recovers as soon as new ones are answered', async () => {
    sqlCacheTuning.queryTimeoutMs = 300;
    sqlCacheTuning.unavailableCooldownMs = 500;
    sqlClientTuning.closeTimeoutSeconds = 1;
    const { proxy, url } = makeProxy();
    const storage = makeStorage({ url });
    const entry = (i: number) => ({ value: i, createdAt: 0 });
    // Fills the pool, so every connection it would open on its own is among the silenced ones.
    await Promise.all(Array.from({ length: 16 }, (_, i) => storage.setItem(`k-${i}`, entry(i))));
    expect(proxy.open()).toBe(sqlClientTuning.poolMax);

    proxy.silence();
    const during = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => storage.getItem(`k-${i}`)));
    expect(during.map((result) => (result.status === 'rejected' ? (result.reason as Error).name : 'fulfilled'))).toEqual(Array.from({ length: 8 }, () => 'SqlCacheTimeoutError'));

    // Cancelling frees none of them, so a client that kept its pool would time out on every retry from here on.
    await wait(600);
    expect(await storage.getItem('k-1')).toEqual(entry(1));
    expect(await storage.getItem('k-2')).toEqual(entry(2));
  });

  test('an unreachable database costs one connection timeout, not one per call', async () => {
    sqlClientTuning.connectionTimeoutSeconds = 1;
    sqlCacheTuning.unavailableCooldownMs = 10_000;
    const hole = startBlackHole();
    try {
      const storage = makeStorage({ url: `postgres://postgres:postgres@127.0.0.1:${hole.port}/postgres` });
      const cache = new MochiCache({ storage });

      let started = performance.now();
      expect(await cache.fetch('k', () => 'computed')).toBe('computed');
      const first = performance.now() - started;
      // One wait for the read; the write that follows is refused at once instead of waiting a second time.
      expect(first).toBeGreaterThanOrEqual(900);
      expect(first).toBeLessThan(1_900);

      const attempts = hole.accepted();
      started = performance.now();
      for (let i = 0; i < 50; i++) {
        expect(await cache.fetch(`k${i}`, () => i)).toBe(i);
      }
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(hole.accepted()).toBe(attempts);
    } finally {
      hole.close();
    }
  });

  test('a failed open is not repeated on every call', async () => {
    sqlCacheTuning.unavailableCooldownMs = 2_000;
    // A server that refuses every login, and counts them.
    const capture = startStartupCapture();
    try {
      const storage = makeStorage({ url: `postgres://app:pw@127.0.0.1:${capture.port}/app` });
      const messages: string[] = [];
      for (let i = 0; i < 25; i++) {
        await storage.getItem('k').catch((err: Error) => messages.push(err.message));
      }
      expect(messages).toHaveLength(25);
      expect(messages[0]).toMatch(/startup captured/);
      expect(messages.slice(1).every((message) => /failing fast/.test(message))).toBe(true);
      const attempts = capture.startups.length;
      expect(attempts).toBeGreaterThan(0);
      expect(attempts).toBeLessThanOrEqual(sqlClientTuning.poolMax);

      // After the cool-off a single call tries again, and its failure starts the next one.
      await wait(2_100);
      await expect(storage.getItem('k')).rejects.toThrow(/startup captured/);
      await expect(storage.getItem('k')).rejects.toThrow(/failing fast/);
      expect(capture.startups.length).toBeGreaterThan(attempts);
      expect(capture.startups.length).toBeLessThanOrEqual(attempts + sqlClientTuning.poolMax);
    } finally {
      capture.close();
    }
  });
});

describe('SqlStorage idle connections', () => {
  test('idle connections are closed and reopened on demand', async () => {
    sqlClientTuning.idleTimeoutSeconds = 1;
    const { proxy, url } = makeProxy();
    const storage = makeStorage({ url });
    await storage.setItem('k', { value: 1, createdAt: 0 });
    expect(proxy.open()).toBeGreaterThan(0);
    for (let i = 0; i < 100 && proxy.open() > 0; i++) {
      await wait(100);
    }
    expect(proxy.open()).toBe(0);
    expect(await storage.getItem('k')).toEqual({ value: 1, createdAt: 0 });
  });
});
