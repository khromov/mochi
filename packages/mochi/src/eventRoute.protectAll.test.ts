import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { mintCaptcha, solveCaptcha } from './captcha/captcha';
import { rawRequest, WS_UPGRADE_HEADERS } from './__fixtures__/rawRequest';

const FIXTURE_PAGE = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
const VERIFY = '/_mochi/protection/verify';

describe('protection without protect()', () => {
  let server: Server<undefined>;
  let outDir: string;

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-event-route-all-'));
    const page = Mochi.page(FIXTURE_PAGE, { serverProps: { label: 'SECRET' }, actions: {} });
    const api = Mochi.api(() => new Response('SECRET'));
    const sse = Mochi.sse((stream) => {
      stream.send('SECRET');
      stream.close();
    });
    const ws = Mochi.ws({ message() {} });
    const file = Mochi.file(path.join(import.meta.dir, '__fixtures__', 'protection', 'public', 'hello.txt'));
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir,
      trailingSlash: 'never',
      proxy: { hostHeader: 'host' },
      captcha: { bits: 8 },
      protection: { enabled: true },
      fetch: () => new Response('SECRET'),
      routes: {
        '/page/:id': page,
        '/pages/*': page,
        '/api/:id': api,
        '/apis/*': api,
        '/sse/:id': sse,
        '/sses/*': sse,
        '/ws/:id': ws,
        '/wss/*': ws,
        '/file/:id': file,
        '/files/*': file,
      },
    });
  }, 30_000);

  afterAll(() => {
    server.stop(true);
    rmSync(outDir, { recursive: true, force: true });
  });

  const raw = VERIFY.replaceAll('/', '\\');
  test.each([
    ['page', [`/page/x\\..\\..${raw}`, `/pages/..${VERIFY}`]],
    ['api', [`/api/x\\..\\..${raw}`, `/apis/..${VERIFY}`, `/apis/%2e%2e${VERIFY}/`]],
    ['sse', [`/sse/x\\..\\..${raw}`, `/sses/..${VERIFY}`]],
    ['ws', [`/ws/x\\..\\..${raw}`, `/wss/..${VERIFY}`]],
    ['file', [`/file/x\\..\\..${raw}`, `/files/..${VERIFY}`]],
    ['island', [`/_mochi/island/x\\..\\..\\..${raw}`]],
    ['fallback', [`/nope/..${VERIFY}`, `/nope/..${VERIFY}/`, `/.${VERIFY}`]],
  ])('a %s request whose pathname names the verify endpoint stays gated', async (kind, targets) => {
    for (const target of targets) {
      const methods = kind === 'api' || kind === 'page' ? ['GET', 'HEAD', 'POST'] : ['GET'];
      for (const method of methods) {
        const post = { Origin: `http://localhost:${server.port}`, 'Content-Type': 'text/plain', 'Content-Length': '0' };
        const res = await rawRequest(server.port!, target, { method, headers: kind === 'ws' ? WS_UPGRADE_HEADERS : method === 'POST' ? post : {} });
        expect({ target, method, status: res.status }).toEqual({ target, method, status: 403 });
        expect(res.body).not.toContain('SECRET');
        if (kind === 'island') {
          // The endpoint answers 403 to a missing token too, so the body tells which check refused.
          expect(res.body).toBe('Browser verification required');
        }
      }
    }
  });

  test('the verify endpoint still answers an uncleared client and its clearance opens raw paths too', async () => {
    const base = `http://localhost:${server.port}`;
    const verify = (suffix: string): Promise<Response> => {
      const form = new FormData();
      for (const [name, value] of Object.entries(solveCaptcha(mintCaptcha()))) {
        form.set(name, value);
      }
      return fetch(base + VERIFY + suffix, { method: 'POST', body: form, headers: { origin: base } });
    };
    expect((await verify('/')).status).toBe(200);
    const cookie = (await verify('')).headers.get('Set-Cookie')!.split(';')[0]!;
    for (const target of ['/api/x', '/api/a\\b', '/apis/a/../b', '/page/x', '/nope']) {
      const res = await rawRequest(server.port!, target, { headers: { cookie } });
      expect({ target, status: res.status }).toEqual({ target, status: 200 });
      expect(res.body).toContain('SECRET');
    }
  });
});
