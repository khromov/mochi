// `--exclude` defines these globals at compile time; set at runtime here, they exercise the branches a binary keeps.
import { afterEach, expect, test } from 'bun:test';
import { Mochi } from '../Mochi';

const flags = globalThis as { MOCHI_EXCLUDE_QUEUES?: true; MOCHI_EXCLUDE_EMAIL?: true };

afterEach(() => {
  delete flags.MOCHI_EXCLUDE_QUEUES;
  delete flags.MOCHI_EXCLUDE_EMAIL;
});

test('a binary without queues refuses to boot with queues or cron declared', async () => {
  flags.MOCHI_EXCLUDE_QUEUES = true;
  const queue = Mochi.queue('jobs', { process: async () => {} });
  await expect(Mochi.serve({ port: 0, routes: {}, queue: { queues: [queue] } })).rejects.toThrow('compiled without (--exclude queues');
  const job = Mochi.cron('tick', '* * * * *', async () => {});
  await expect(Mochi.serve({ port: 0, routes: {}, cron: { jobs: [job] } })).rejects.toThrow('compiled without (--exclude queues');
});

test('a binary without queues fails a standalone producer with the same message', async () => {
  flags.MOCHI_EXCLUDE_QUEUES = true;
  const queue = Mochi.queue('standalone-jobs', { storage: 'memory' });
  await expect(queue.add({})).rejects.toThrow('compiled without (--exclude queues');
});

test('a binary without email rejects Mochi.email() and an email config', async () => {
  flags.MOCHI_EXCLUDE_EMAIL = true;
  await expect(Mochi.email({ to: 'a@example.com', subject: 's', text: 't' })).rejects.toThrow('compiled without (--exclude email');
  await expect(Mochi.serve({ port: 0, routes: {}, email: { transport: { type: 'log' } } })).rejects.toThrow('compiled without (--exclude email');
});
