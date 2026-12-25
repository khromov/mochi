import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { Mochi } from './Mochi';
import { consumeCaptcha } from './captcha/captcha';
import { resetStartupMilestones } from './lifecycle';
import { json } from './utils';
import { sqlClientStats } from './utils/sqlClient';

const projectDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-serve-captcha-stop-'));

afterAll(async () => {
  await Mochi.stop();
  resetStartupMilestones();
  rmSync(projectDir, { recursive: true, force: true });
});

test('stopping the server closes the nonce store after the requests it lets finish, so one of them cannot open it again', async () => {
  const server = await Mochi.serve({
    port: 0,
    development: false,
    logger: { enabled: false },
    outDir: path.join(projectDir, '.mochi'),
    storage: { type: 'sqlite', path: path.join(projectDir, 'app.db') },
    shutdownTimeout: 5_000,
    routes: {
      '/spend': Mochi.api(async () => {
        // Still running when stop() is called, and only then spends its nonce.
        await Bun.sleep(300);
        return json({ consumed: await consumeCaptcha({ nonce: 'late', expiresAt: Date.now() + 60_000 }) });
      }),
    },
  });

  const late = fetch(`http://127.0.0.1:${server.port}/spend`);
  await Bun.sleep(100);
  // The server's own stop() rather than Mochi.stop(), which goes through it: an embedder that only has the server
  // gets the same release.
  await server.stop();

  expect(await (await late).json()).toEqual({ consumed: true });
  expect(sqlClientStats()).toEqual({ clients: 0, references: 0 });
});
