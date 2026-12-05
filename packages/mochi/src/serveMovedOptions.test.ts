import { describe, expect, test } from 'bun:test';
import { Mochi } from './Mochi';
import { rateLimitMemoryStore } from './runtime/rateLimit';
import type { MochiServeOptions, MochiWorkerOptions } from './types';

// Every case rejects before the config singleton pins and the socket binds, so no server is ever started here.
const queue = () => Mochi.queue('moved', { process: async () => null });
const serve = (options: Record<string, unknown>) => Mochi.serve({ port: 0, development: false, logger: { enabled: false }, ...options } as MochiServeOptions);
const worker = (options: Record<string, unknown>) => Mochi.worker(options as unknown as MochiWorkerOptions);

describe('options that moved under queue and cron', () => {
  // TypeScript does not flag an unknown serve option, so each of these would otherwise be ignored without a word.
  test.each([
    ['queues', { queues: [queue()] }, 'Mochi.serve({ queues }) moved: pass queue: { queues } instead.'],
    ['queueStorage', { queue: { queues: [queue()] }, queueStorage: 'memory' }, 'Mochi.serve({ queueStorage }) moved: pass queue: { storage } instead.'],
    ['queueConfig', { queue: { queues: [queue()] }, queueConfig: 'sync' }, 'Mochi.serve({ queueConfig }) moved: pass queue: { config } instead.'],
    ['queueShutdownTimeout', { queue: { queues: [queue()] }, queueShutdownTimeout: 1 }, 'Mochi.serve({ queueShutdownTimeout }) moved: pass queue: { shutdownTimeout } instead.'],
    ['cronStorage', { cron: { jobs: [] }, cronStorage: 'memory' }, 'Mochi.serve({ cronStorage }) moved: pass cron: { storage } instead.'],
  ])('Mochi.serve() refuses a top-level %s', async (_name, options, message) => {
    await expect(serve(options)).rejects.toThrow(message);
  });

  test('Mochi.serve() refuses the arrays themselves where the queue and cron options go', async () => {
    await expect(serve({ queue: [queue()] })).rejects.toThrow('Mochi.serve({ queue }) takes { queues: [');
    await expect(serve({ cron: [Mochi.cron('x', '0 3 * * *', () => {})] })).rejects.toThrow('Mochi.serve({ cron }) takes { jobs: [');
  });

  test('Mochi.worker() refuses them too, naming where they went', () => {
    expect(() => worker({ queues: [queue()] })).toThrow('Mochi.worker({ queues }) moved: pass queue: { queues } instead.');
    expect(() => worker({ queue: { queues: [queue()] }, queueStorage: 'memory' })).toThrow('Mochi.worker({ queueStorage }) moved: pass queue: { storage } instead.');
    expect(() => worker({ queue: [queue()] })).toThrow('Mochi.worker({ queue }) takes { queues: [');
  });
});

describe('storage options checked at boot', () => {
  test('a queue.storage that is no storage at all is named as such, whatever the descriptors declare', async () => {
    const declared = Mochi.queue('declared', { storage: { type: 'sqlite', path: 'a.db' }, process: async () => null });
    for (const storage of [null, 'redis', { sqlite: 'a.db' }]) {
      await expect(serve({ queue: { queues: [declared], storage } })).rejects.toThrow("Mochi.serve({ queue: { storage } }): expected 'memory', { type: 'sqlite'");
    }
  });

  test('a cron.storage is checked even when no job is declared', async () => {
    await expect(serve({ cron: { jobs: [], storage: 'redis' } })).rejects.toThrow("Mochi.serve({ cron: { storage } }): expected 'memory', { type: 'sqlite'");
  });

  test('the global rateLimit is checked even when no route inherits it', async () => {
    const own = { rateLimit: false as const };
    const routes = { '/a': Mochi.api(() => new Response('ok'), own) };
    await expect(serve({ routes, rateLimit: { limit: 5, store: rateLimitMemoryStore() } })).rejects.toThrow('the `store` option is now `storage`');
    await expect(serve({ routes, rateLimit: { limit: 5, storage: 'redis' } })).rejects.toThrow('rateLimit: `storage` must be');
  });
});
