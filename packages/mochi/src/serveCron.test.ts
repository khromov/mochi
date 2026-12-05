import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { closeAllQueueResources, registeredCronNames } from './queue';
import { resetStartupMilestones } from './lifecycle';
import { isMochiCron } from './types';

// An outDir must live inside the project tree — see CLAUDE.md; this file sits at src/, so one level up.
const outDirs: string[] = [];
const makeOutDir = (): string => {
  const dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-cron-'));
  outDirs.push(dir);
  return dir;
};

let server: Server<undefined> | undefined;

afterEach(async () => {
  server?.stop(true);
  server = undefined;
  await closeAllQueueResources();
  resetStartupMilestones();
  for (const dir of outDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A schedule far from now, so a real firing never races the test — registration is what's asserted here (firing is
// covered end-to-end in cronRuntime.test.ts with a fast monitor interval).
const IDLE = '0 0 1 1 *';

const serve = async (opts: Partial<Parameters<typeof Mochi.serve>[0]>): Promise<Server<undefined>> =>
  Mochi.serve({ port: 0, development: false, logger: { enabled: false }, routes: {}, outDir: makeOutDir(), ...opts });

describe('Mochi.serve({ cron: { jobs } })', () => {
  // Only one Mochi.serve() may succeed per process (the __mochi_config__ singleton), so exactly one test boots a server and the rest assert rejections that throw before the singleton pins.
  // server.stop() and not just the signal path: an embedded caller that stops the server directly would otherwise be
  // left with a live timekeeper and an open store handle enqueuing runs into a dead app.
  test('starts durable schedules and stops them on server.stop()', async () => {
    server = await serve({ cron: { jobs: [Mochi.cron('nightly', IDLE, () => {}), Mochi.cron('weekly', IDLE, () => {})] } });
    expect((await registeredCronNames()).sort()).toEqual(['nightly', 'weekly']);

    await server.stop(true);
    expect(await registeredCronNames()).toEqual([]);
  });

  test('rejects duplicate job names before binding', async () => {
    await expect(serve({ cron: { jobs: [Mochi.cron('dup', IDLE, () => {}), Mochi.cron('dup', '@hourly', () => {})] } })).rejects.toThrow(/two cron jobs are named "dup"/);
    expect(await registeredCronNames()).toEqual([]);
  });

  // A durable cron runs as a queue named `cron-<name>`, so that prefix is reserved for user queues instead of
  // rejecting on a name-by-name overlap.
  test('rejects a queue that uses the reserved cron- prefix', async () => {
    await expect(serve({ queue: { queues: [Mochi.queue('cron-reports', { process: async () => null })] } })).rejects.toThrow(/reserved "cron-" prefix/);
  });

  test('rejects anything that is not a Mochi.cron descriptor', async () => {
    await expect(serve({ cron: { jobs: [{ name: 'fake', schedule: IDLE } as never] } })).rejects.toThrow(/must be a descriptor created with Mochi.cron/);
  });

  test('rejects an invalid cron.storage', async () => {
    await expect(serve({ cron: { jobs: [Mochi.cron('x', IDLE, () => {})], storage: { type: 'sqlite', path: '' } as never } })).rejects.toThrow(/expected 'memory'/);
    // The shape cron storage had before it took a database in the app's `storage` form.
    await expect(serve({ cron: { jobs: [Mochi.cron('x', IDLE, () => {})], storage: { sqlite: 'cron.sqlite' } as never } })).rejects.toThrow(/cron: \{ storage \}/);
  });

  test('rejects the job array where the cron option goes, instead of starting no schedule at all', async () => {
    await expect(serve({ cron: [Mochi.cron('x', IDLE, () => {})] as never })).rejects.toThrow('Mochi.serve({ cron }) takes { jobs: [');
    expect(await registeredCronNames()).toEqual([]);
  });

  test('the descriptor is recognised by isMochiCron', () => {
    expect(isMochiCron(Mochi.cron('x', IDLE, () => {}))).toBe(true);
    expect(isMochiCron({ name: 'x' })).toBe(false);
  });
});
