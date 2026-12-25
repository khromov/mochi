import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { isMochiQueue } from './types';
import { closeAllQueueResources } from './queue';
import { reachedStartupMilestones, resetStartupMilestones } from './lifecycle';

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('Mochi.queue descriptor', () => {
  test('returns a named, inert descriptor and does not start a queue runtime', () => {
    const process = async (): Promise<{ ok: true }> => ({ ok: true });
    const config = Mochi.queue('emails', { process, concurrency: 3 });
    expect(isMochiQueue(config)).toBe(true);
    expect(config.name).toBe('emails');
    expect(config.process).toBe(process);
    expect(config.options).toEqual({ concurrency: 3 });
    expect(config.on).toBeUndefined();
    // The descriptor is directly usable as a producer handle, but declaring it must not boot anything.
    expect(typeof config.add).toBe('function');
    expect(() => Mochi.boss()).toThrow(/queue runtime is not running/);
  });

  test('splits `process`, `on`, and `storage` out of the runtime options', () => {
    const completed = (): void => {};
    const config = Mochi.queue('split', { process: async () => null, concurrency: 1, retryLimit: 4, on: { completed }, storage: 'memory' });
    // Anything left in `options` becomes bun-boss queue/worker configuration, so none of these may leak through.
    expect(config.options).toEqual({ concurrency: 1, retryLimit: 4 });
    expect(config.on?.completed).toBe(completed);
    expect(config.storage).toBe('memory');
  });

  test('a processor-less descriptor is valid', () => {
    const config = Mochi.queue('holding-pen', { deadLetter: 'other' });
    expect(isMochiQueue(config)).toBe(true);
    expect(config.process).toBeUndefined();
    expect(config.options).toEqual({ deadLetter: 'other' });
  });

  test('rejects an invalid name at declaration', () => {
    expect(() => Mochi.queue('bad name')).toThrow(/not a valid queue name/);
    expect(() => Mochi.queue('q', { storage: { type: 'sqlite', path: '' } as never })).toThrow(/storage/);
  });

  test('takes a storage in the same forms as every other feature, and no other', () => {
    expect(Mochi.queue('a', { storage: 'memory' }).storage).toBe('memory');
    expect(Mochi.queue('b', { storage: { type: 'sqlite', path: 'queue.sqlite' } }).storage).toEqual({ type: 'sqlite', path: 'queue.sqlite' });
    expect(Mochi.queue('c', { storage: { type: 'postgres', url: 'postgres://localhost/app' } }).storage).toEqual({ type: 'postgres', url: 'postgres://localhost/app' });
    // The shape queue storage had before it took a database in the app's `storage` form.
    expect(() => Mochi.queue('d', { storage: { sqlite: 'queue.sqlite' } as never })).toThrow(/expected 'memory', \{ type: 'sqlite'/);
    expect(() => Mochi.queue('e', { storage: { postgres: 'postgres://localhost/app' } as never })).toThrow(/expected 'memory'/);
  });
});

describe('Mochi.serve({ queue: { queues } })', () => {
  let server: Server<undefined>;
  let outDir: string;

  afterAll(async () => {
    server?.stop(true);
    await closeAllQueueResources();
    resetStartupMilestones();
    rmSync(outDir, { recursive: true, force: true });
  });

  test('rejects a top-level queues option, which shipped before it moved, instead of starting no queue at all', async () => {
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        queues: [Mochi.queue('moved', { process: async () => null })],
      } as never),
    ).rejects.toThrow('Mochi.serve({ queues }) moved: pass queue: { queues } instead.');
  });

  test('rejects a deadLetter naming a queue outside the array before binding', async () => {
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        routes: {},
        queue: { queues: [Mochi.queue('orphan', { process: async () => null, deadLetter: 'not-declared' })] },
      }),
    ).rejects.toThrow(/names "not-declared" as its deadLetter queue/);
  });

  test('rejects duplicate queue names before binding', async () => {
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        routes: {},
        queue: { queues: [Mochi.queue('dup', { process: async () => null }), Mochi.queue('dup')] },
      }),
    ).rejects.toThrow(/two queues are named "dup"/);
  });

  test('rejects a hand-built descriptor with an invalid name before binding', async () => {
    // Mochi.queue() validates at declaration, so only a hand-built object can smuggle a bad name this far.
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        routes: {},
        queue: { queues: [{ __mochiQueue: true, name: 'bad name' } as never] },
      }),
    ).rejects.toThrow(/not a valid queue name/);
  });

  test('rejects a malformed queue.storage before binding', async () => {
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        routes: {},
        queue: { queues: [Mochi.queue('q', { process: async () => null })], storage: { type: 'sqlite', path: '' } },
      }),
    ).rejects.toThrow(/queue: \{ storage \}/);
  });

  test('rejects a queue.storage naming both backends before binding', async () => {
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        routes: {},
        queue: { queues: [Mochi.queue('q', { process: async () => null })], storage: { type: 'sqlite', path: 'queue.sqlite', url: 'postgres://localhost/db' } as never },
      }),
    ).rejects.toThrow(/queue: \{ storage \}/);
  });

  test('rejects conflicting storage declarations before binding — an app has one queue storage', async () => {
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        routes: {},
        queue: { queues: [Mochi.queue('a', { storage: 'memory' }), Mochi.queue('b', { storage: { type: 'sqlite', path: 'other.sqlite' } })] },
      }),
    ).rejects.toThrow(/"b" and "a" declare different storages/);
    expect(
      Mochi.serve({
        port: 0,
        development: false,
        logger: { enabled: false },
        routes: {},
        queue: { queues: [Mochi.queue('a', { storage: 'memory' })], storage: { type: 'sqlite', path: 'other.sqlite' } },
      }),
    ).rejects.toThrow(/"a" declares a different storage/);
  });

  test('mounts queues on the storage inherited from the descriptor and processes via its handle', async () => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-serve-queues-'));
    const sqliteFile = path.join(outDir, 'queue.sqlite');
    const processed: string[] = [];
    const completed = deferred<{ queue: string; result: unknown }>();

    // A descriptor-form deadLetter target outside the queues array: ensured in storage, never mounted.
    const dlq = Mochi.queue<{ to: string }>('serve-queue-dlq', { storage: { type: 'sqlite', path: sqliteFile } });
    const jobs = Mochi.queue<{ to: string }>('serve-queue-jobs', {
      pollingIntervalSeconds: 0.5,
      storage: { type: 'sqlite', path: sqliteFile },
      deadLetter: dlq,
      process: async (job) => {
        processed.push(job.data.to);
        return { sent: true };
      },
      on: {
        completed: (job, result) => completed.resolve({ queue: job.queue, result }),
      },
    });

    // No queue.storage: serve inherits the descriptor's sqlite storage.
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir,
      routes: {},
      queue: { queues: [jobs] },
    });

    const jobId = await jobs.add({ to: 'alice' });
    expect(jobId).toBeString();

    const done = await completed.promise;
    expect(processed).toEqual(['alice']);
    expect(done.queue).toBe('serve-queue-jobs');
    expect(done.result).toEqual({ sent: true });
    expect(existsSync(sqliteFile)).toBe(true);
    // The name-based lookup resolves the same mounted queue.
    expect(Mochi.getQueue('serve-queue-jobs').name).toBe('serve-queue-jobs');
  });

  test('Mochi.boss() resolves the shared bun-boss instance once queues are mounted', () => {
    expect(typeof Mochi.boss().send).toBe('function');
  });

  test('a descriptor-form deadLetter target is ensured in storage with the link, but not mounted', async () => {
    expect((await Mochi.boss().getQueue('serve-queue-jobs'))?.deadLetter).toBe('serve-queue-dlq');
    expect(await Mochi.boss().getQueue('serve-queue-dlq')).not.toBeNull();
    expect(() => Mochi.getQueue('serve-queue-dlq')).toThrow(/no such queue/);
  });

  test('getQueue() for a name never declared in serve is fatal', () => {
    // serve() reached the mount milestone, so this is reported as a wrong name rather than as "too early",
    // and the error lists what is actually mounted.
    expect(() => Mochi.getQueue('never-declared')).toThrow(/no such queue/);
    expect(() => Mochi.getQueue('never-declared')).toThrow(/Mounted queues: serve-queue-jobs/);
  });

  test('serve records the startup milestones it passed', () => {
    expect(reachedStartupMilestones()).toEqual(['mochi:init', 'mochi:listening', 'mochi:queuesMounted', 'mochi:ready']);
  });
});
