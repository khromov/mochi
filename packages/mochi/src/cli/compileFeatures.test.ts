// `--exclude` turns these guards into constants at compile time; read at runtime here, the env vars exercise the same
// branches a compiled binary keeps.
import { afterEach, expect, test } from 'bun:test';
import { Mochi } from '../Mochi';

afterEach(() => {
  delete process.env.MOCHI_EXCLUDE_QUEUES;
  delete process.env.MOCHI_EXCLUDE_EMAIL;
});

test('a binary without queues refuses to boot with queues or cron declared', async () => {
  process.env.MOCHI_EXCLUDE_QUEUES = '1';
  const queue = Mochi.queue('jobs', { process: async () => {} });
  await expect(Mochi.serve({ port: 0, routes: {}, queues: [queue] })).rejects.toThrow('compiled without (--exclude queues');
  const job = Mochi.cron('tick', '* * * * *', async () => {});
  await expect(Mochi.serve({ port: 0, routes: {}, cron: [job] })).rejects.toThrow('compiled without (--exclude queues');
});

test('a binary without queues fails a standalone producer with the same message', async () => {
  process.env.MOCHI_EXCLUDE_QUEUES = '1';
  const queue = Mochi.queue('standalone-jobs', { storage: 'memory' });
  await expect(queue.add({})).rejects.toThrow('compiled without (--exclude queues');
});

test('a binary without email rejects Mochi.email() and an email config', async () => {
  process.env.MOCHI_EXCLUDE_EMAIL = '1';
  await expect(Mochi.email({ to: 'a@example.com', subject: 's', text: 't' })).rejects.toThrow('compiled without (--exclude email');
  await expect(Mochi.serve({ port: 0, routes: {}, email: { transport: { type: 'log' } } })).rejects.toThrow('compiled without (--exclude email');
});
