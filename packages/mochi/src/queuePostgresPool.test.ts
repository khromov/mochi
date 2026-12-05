import { afterEach, describe, expect, test } from 'bun:test';
import { createCronJob } from './cron';
import { initExtensions } from './extensions';
import { closeAllQueueResources, createQueueDescriptor, mountQueues, startCronRuntime, startQueueRuntime } from './queue';
import { startTestPostgres, type TestPostgres } from './__fixtures__/postgres/startTestPostgres';
import { startStartupCapture, startTcpProxy, type TcpProxy } from './__fixtures__/postgres/tcpProxy';

// The in-process Postgres shares one session across connections, prepared statements included, so each test gets a
// database of its own and runs on a pool filtered down to one connection; what the pools are capped at by default is
// read off what the filter is asked.
let pg: TestPostgres | undefined;
let proxy: TcpProxy | undefined;

afterEach(async () => {
  await closeAllQueueResources();
  initExtensions({});
  proxy?.close();
  await pg?.close();
  proxy = undefined;
  pg = undefined;
});

async function throughProxy(): Promise<{ proxy: TcpProxy; url: string }> {
  pg = await startTestPostgres({ maxConnections: Infinity });
  proxy = startTcpProxy(pg.port);
  return { proxy, url: `postgres://postgres:postgres@127.0.0.1:${proxy.port}/postgres` };
}

describe('queue and cron Postgres pools', () => {
  test('the queue pool is capped, and the queue:postgresPoolSize filter sets the size it opens with', async () => {
    const asked: string[] = [];
    initExtensions({ filters: { 'queue:postgresPoolSize': (size, { runtime }) => (asked.push(`${runtime}:${size}`), 1) } });
    const { proxy, url } = await throughProxy();
    let processed = 0;
    const jobs = createQueueDescriptor<{ n: number }>('pool-jobs', {
      pollingIntervalSeconds: 0.5,
      process: async () => {
        processed++;
      },
    });

    await startQueueRuntime({ type: 'postgres', url });
    await mountQueues([jobs]);
    await Promise.all(Array.from({ length: 30 }, (_, n) => jobs.add({ n })));
    for (let i = 0; i < 200 && processed < 30; i++) {
      await Bun.sleep(25);
    }

    expect(processed).toBe(30);
    expect(asked).toEqual(['queue:4']);
    // Thirty concurrent adds and their workers went through the one connection the filter allowed.
    expect(proxy.accepted()).toBe(1);
  });

  test('scheduled jobs run on a smaller pool of their own, sized by the same filter', async () => {
    const asked: string[] = [];
    initExtensions({ filters: { 'queue:postgresPoolSize': (size, { runtime }) => (asked.push(`${runtime}:${size}`), 1) } });
    const { proxy, url } = await throughProxy();

    await startCronRuntime([createCronJob('pool-nightly', '0 3 * * *', () => {})], { cronStorage: { type: 'postgres', url }, development: false, jitterMs: 0 });

    expect(asked).toEqual(['cron:2']);
    expect(proxy.accepted()).toBe(1);
  });

  test('both pools connect to the database the URL names, whatever $PGDATABASE says', async () => {
    const capture = startStartupCapture();
    const previous = process.env.PGDATABASE;
    process.env.PGDATABASE = 'from_the_environment';
    try {
      const storage = { type: 'postgres', url: `postgres://postgres:postgres@127.0.0.1:${capture.port}/from_the_url` } as const;
      // The capture refuses every login, so neither start succeeds; what they asked for is what counts.
      await expect(startQueueRuntime(storage)).rejects.toThrow();
      await expect(startCronRuntime([createCronJob('pool-env', '0 3 * * *', () => {})], { cronStorage: storage, development: false, jitterMs: 0 })).rejects.toThrow();
      expect(capture.startups.length).toBeGreaterThanOrEqual(2);
      expect([...new Set(capture.startups.map((startup) => startup.database))]).toEqual(['from_the_url']);
    } finally {
      if (previous === undefined) {
        delete process.env.PGDATABASE;
      } else {
        process.env.PGDATABASE = previous;
      }
      capture.close();
    }
  });

  test('a pool size that is not a whole number of connections is refused before anything connects', async () => {
    initExtensions({ filters: { 'queue:postgresPoolSize': () => 0 } });
    const { proxy, url } = await throughProxy();

    await expect(startQueueRuntime({ type: 'postgres', url })).rejects.toThrow(
      "The 'queue:postgresPoolSize' filter must return a whole number of connections, 1 or more, but returned 0.",
    );
    expect(proxy.accepted()).toBe(0);
  });
});
