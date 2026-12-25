import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { createCronJob } from './cron';
import { closeAllQueueResources, createQueueDescriptor, mountQueues, registeredCronNames, resolveCronStorage, startCronRuntime, startQueueRuntime } from './queue';
import { mochiEvents } from './events';
import { pinGlobal } from './utils/globalState';

// A low monitor interval makes a `* * * * *` schedule fire within seconds, because bun-boss fires when the previous occurrence is under a minute old.
const runtimeOpts = { development: false, jitterMs: 0, cronMonitorIntervalSeconds: 1, cronWorkerIntervalSeconds: 1, workerPollingSeconds: 1 };

const tmpDirs: string[] = [];
const tmpSqlite = (): { type: 'sqlite'; path: string } => {
  const dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-cronrt-'));
  tmpDirs.push(dir);
  return { type: 'sqlite', path: path.join(dir, 'cron.sqlite') };
};

afterEach(async () => {
  await closeAllQueueResources();
  for (const dir of tmpDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const waitFor = async (predicate: () => boolean, timeoutMs = 20_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await Bun.sleep(200);
  }
  return predicate();
};

describe('resolveCronStorage', () => {
  test("is cron's own storage, else the app's database, else memory", () => {
    const app = { type: 'sqlite', path: '.db/app.sqlite' } as const;
    expect(resolveCronStorage({})).toBe('memory');
    expect(resolveCronStorage({ storage: app })).toBe(app);
    expect(resolveCronStorage({ storage: app, cron: { storage: 'memory' } })).toBe('memory');
    expect(resolveCronStorage({ storage: app, cron: {} })).toBe(app);
  });
});

describe('queues and cron on one SQLite file', () => {
  // With a connection each, bun-boss waited out its busy timeout on the only thread whenever one of them wrote during
  // the other's transaction: 40 seconds of boot in development for an app shaped like this one.
  test('share one connection, so cron starting beside running workers never stalls the process', async () => {
    const storage = tmpSqlite();
    const connections = pinGlobal('__mochi_queue_sqlite_handles__', () => new Map<string, unknown>());
    const errors: string[] = [];
    const onError = ({ error }: { error: string }) => errors.push(error);
    mochiEvents.on('queue:error', onError);
    let longestStall = 0;
    let last = performance.now();
    const monitor = setInterval(() => {
      const now = performance.now();
      longestStall = Math.max(longestStall, now - last - 20);
      last = now;
    }, 20);
    try {
      await startQueueRuntime(storage);
      await mountQueues(
        [0, 1, 2].map((i) => createQueueDescriptor(`shared-${i}`, { process: async () => {}, concurrency: 4 })),
        'sync',
      );
      await startCronRuntime([createCronJob('nightly', '0 3 * * *', () => {})], { cronStorage: storage, development: true, jitterMs: 0 });
      await Bun.sleep(1_000);
      expect(connections.size).toBe(1);
      expect(errors).toEqual([]);
      expect(longestStall).toBeLessThan(2_000);

      await closeAllQueueResources();
      expect(connections.size).toBe(0);
    } finally {
      clearInterval(monitor);
      mochiEvents.off('queue:error', onError);
    }
  }, 120_000);
});

describe('startCronRuntime', () => {
  test('registers a schedule and runs its handler on the schedule', async () => {
    let runs = 0;
    const scheduled: string[] = [];
    const onScheduled = ({ job }: { job: string }) => scheduled.push(job);
    mochiEvents.on('cron:scheduled', onScheduled);

    try {
      await startCronRuntime([createCronJob('tick', '* * * * *', () => void runs++)], { ...runtimeOpts, cronStorage: 'memory' });
      expect(scheduled).toEqual(['tick']);
      expect(await registeredCronNames()).toEqual(['tick']);
      expect(await waitFor(() => runs > 0)).toBe(true);
    } finally {
      mochiEvents.off('cron:scheduled', onScheduled);
    }
  });

  // A durable cron run is a queue job, so a throw surfaces as queue:failed on the cron's name, not as a crash.
  test('a throwing handler surfaces as queue:failed and never takes the process down', async () => {
    const failures: { queue: string; error: string }[] = [];
    const rejections: unknown[] = [];
    const onFailed = (p: { queue: string; error: string }) => failures.push(p);
    const onRejection = (reason: unknown) => rejections.push(reason);
    mochiEvents.on('queue:failed', onFailed);
    process.on('unhandledRejection', onRejection);

    try {
      await startCronRuntime(
        [
          createCronJob('boom', '* * * * *', () => {
            throw new Error('cron handler exploded');
          }),
        ],
        { ...runtimeOpts, cronStorage: 'memory' },
      );
      expect(await waitFor(() => failures.length > 0)).toBe(true);
      expect(failures[0]!.queue).toBe('cron-boom'); // durable cron runs as a queue named cron-<name>
      expect(failures[0]!.error).toBe('cron handler exploded');
      expect(rejections).toEqual([]);
    } finally {
      mochiEvents.off('queue:failed', onFailed);
      process.off('unhandledRejection', onRejection);
    }
  });

  test('skips a job marked dev:false when development is on', async () => {
    await startCronRuntime([createCronJob('prod-only', '0 3 * * *', { run: () => {}, dev: false })], { cronStorage: 'memory', development: true, jitterMs: 0 });
    expect(await registeredCronNames()).toEqual([]);
  });

  // The dev watcher re-runs startCronRuntime on a cron edit without a close in between; it must replace the prior set.
  test('re-running replaces the previous set in place', async () => {
    await startCronRuntime([createCronJob('a', '0 3 * * *', () => {}), createCronJob('b', '0 4 * * *', () => {})], { cronStorage: 'memory', development: false, jitterMs: 0 });
    expect((await registeredCronNames()).sort()).toEqual(['a', 'b']);

    await startCronRuntime([createCronJob('a', '0 3 * * *', () => {}), createCronJob('c', '0 5 * * *', () => {})], { cronStorage: 'memory', development: false, jitterMs: 0 });
    expect((await registeredCronNames()).sort()).toEqual(['a', 'c']);
  });

  // Removing a Mochi.cron line must not leave an orphan schedule enqueuing jobs no worker consumes.
  test('reconcile drops a schedule that is no longer declared on the next boot', async () => {
    const storage = tmpSqlite();
    await startCronRuntime([createCronJob('keep', '0 3 * * *', () => {}), createCronJob('drop', '0 4 * * *', () => {})], {
      cronStorage: storage,
      development: false,
      jitterMs: 0,
    });
    expect((await registeredCronNames()).sort()).toEqual(['drop', 'keep']);
    await closeAllQueueResources();

    await startCronRuntime([createCronJob('keep', '0 3 * * *', () => {})], { cronStorage: storage, development: false, jitterMs: 0 });
    expect(await registeredCronNames()).toEqual(['keep']);
  });

  // A dev node on the fleet's shared store only skips working a dev:false job; unscheduling it would stop it fleet-wide.
  test('a development boot keeps the stored schedule of a dev:false job', async () => {
    const storage = tmpSqlite();
    const jobs = () => [createCronJob('tick', '0 3 * * *', () => {}), createCronJob('billing', '0 4 * * *', { run: () => {}, dev: false })];
    await startCronRuntime(jobs(), { cronStorage: storage, development: false, jitterMs: 0 });
    await closeAllQueueResources();

    await startCronRuntime(jobs(), { cronStorage: storage, development: true, jitterMs: 0 });
    expect((await registeredCronNames()).sort()).toEqual(['billing', 'tick']);
  });

  // SQLite has no schemas, so bun-boss folds the namespace into the table name; without it cron would land in the
  // default `bunboss.*` tables and share them with a queue pointed at the same file.
  test('cron tables carry the mochi_cron namespace, so one sqlite file can hold both', async () => {
    const storage = tmpSqlite();
    await startCronRuntime([createCronJob('keep', '0 3 * * *', () => {})], { cronStorage: storage, development: false, jitterMs: 0 });
    await closeAllQueueResources();

    const db = new Database(storage.path, { readonly: true });
    const tables = db
      .query<{ name: string }, []>("select name from sqlite_master where type = 'table'")
      .all()
      .map((row) => row.name);
    db.close();

    expect(tables.some((name) => name.startsWith('mochi_cron.'))).toBe(true);
    expect(tables.some((name) => name.startsWith('bunboss'))).toBe(false);
  });

  // An idempotency key or lateness metric built on scheduledTime must not move with queue backlog or a retry, so it is
  // the firing's enqueue time rather than the moment the handler happened to start.
  test('scheduledTime is when the firing was enqueued, not when the handler ran', async () => {
    const observed: { scheduledTime: number; ranAt: number }[] = [];
    await startCronRuntime([createCronJob('lag', '* * * * *', (run) => void observed.push({ scheduledTime: run.scheduledTime, ranAt: Date.now() }))], {
      ...runtimeOpts,
      workerPollingSeconds: 5,
      cronStorage: 'memory',
    });

    expect(await waitFor(() => observed.length > 0)).toBe(true);
    const [first] = observed;
    expect(first!.scheduledTime).toBeLessThan(first!.ranAt);
    // The worker only polls every 5s, so the pickup lag the old handler-start value collapsed to zero is visible here.
    expect(first!.ranAt - first!.scheduledTime).toBeGreaterThan(200);
  }, 40_000);
});
