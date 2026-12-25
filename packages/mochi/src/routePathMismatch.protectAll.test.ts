import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { mintCaptcha, solveCaptcha } from './captcha/captcha';
import { rawRequest } from './__fixtures__/rawRequest';

let server: Server<undefined>;
let outDir: string;

beforeAll(async () => {
  outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-route-path-all-'));
  server = await Mochi.serve({
    port: 0,
    development: false,
    logger: { enabled: false },
    outDir,
    proxy: { hostHeader: 'host' },
    captcha: { bits: 8 },
    protection: { enabled: true },
    fetch: () => new Response('SECRET'),
    routes: {
      '/api/:id': Mochi.api(() => new Response('SECRET')),
      '/apis/*': Mochi.api(() => new Response('SECRET')),
    },
  });
}, 30_000);

afterAll(() => {
  server.stop(true);
  rmSync(outDir, { recursive: true, force: true });
});

test('without protect(), no route answers under the exempt verify path', async () => {
  const verify = '_mochi/protection/verify';
  for (const suffix of ['', '/']) {
    for (const target of [
      `/api/x\\..\\..\\${verify.replaceAll('/', '\\')}${suffix}`,
      `/apis/../${verify}${suffix}`,
      `/apis/%2e%2e/${verify}${suffix}`,
      `/nope/../${verify}${suffix}`,
    ]) {
      const res = await rawRequest(server.port!, target);
      expect({ target, status: res.status }).toEqual({ target, status: 400 });
      expect(res.body).not.toContain('SECRET');
    }
  }
});

test('direct requests stay gated and the verify endpoint still grants clearance', async () => {
  for (const target of ['/api/x', '/apis/x', '/nope']) {
    expect((await rawRequest(server.port!, target)).status).toBe(403);
  }
  const base = `http://localhost:${server.port}`;
  const { captcha_token, captcha_pow } = solveCaptcha(mintCaptcha());
  const form = new FormData();
  form.set('captcha_token', captcha_token);
  form.set('captcha_pow', captcha_pow);
  const verified = await fetch(`${base}/_mochi/protection/verify/`, { method: 'POST', body: form, headers: { origin: base } });
  expect(verified.status).toBe(200);
  const cookie = verified.headers.get('Set-Cookie')!.split(';')[0]!;
  expect((await rawRequest(server.port!, '/api/a%5Cb', { headers: { cookie } })).status).toBe(200);
});
