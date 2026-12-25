import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { Server } from 'bun';
import * as mochi from 'mochi-framework';
import { isHnRequest } from './protection.ts';

describe('isHnRequest', () => {
  const request = new Request('http://localhost/');
  const islandRequest = (componentName: string): Request => Object.assign(new Request('http://localhost/'), { params: { componentName } });

  test.each([
    ['page', '/hn'],
    ['page', '/hn/front'],
    ['page', '/hn/item/:id'],
    ['page', '/hn/user/:id'],
  ])('gates %s %s', (kind, route) => {
    expect(isHnRequest({ kind, route, request })).toBe(true);
  });

  test.each([
    ['page', '/'],
    ['page', '/hnfoo'],
    ['page', '/admin'],
    ['page', '/todo'],
    ['page', '/todo/hn'],
    ['api', '/health'],
    ['api', '/api/admin/products'],
    ['sse', '/sse/admin/stock'],
    ['file', '/robots.txt'],
    ['fallback', null],
  ])('leaves %s %s open', (kind, route) => {
    expect(isHnRequest({ kind, route, request })).toBe(false);
  });

  test('gates islands by the matched name', () => {
    const gated = (name: string) => isHnRequest({ kind: 'island', route: '/_mochi/island/:componentName', request: islandRequest(name) });
    expect(gated('HNComments_abc')).toBe(true);
    expect(gated('HNRecentSubmissions_abc')).toBe(true);
    expect(gated('RecentActivity_abc')).toBe(false);
  });
});

const INTERSTITIAL = 'One quick check before the page loads';
const ISLAND = /component-name="([^"]+)"[^>]*signed-props="([^"]+)"/;

// The scaffolded template runs this file too, possibly against a release without protection mode.
describe.skipIf(!('PROTECTION_CLEARANCE_COOKIE' in mochi))('served routes', () => {
  const realFetch = globalThis.fetch;
  let server: Server<undefined>;
  let outDir: string;
  let base: string;
  let cookie: string;

  beforeAll(async () => {
    const item = { id: 1, type: 'story', by: 'pg', time: 1, title: 'Stub story', kids: [2] };
    const comment = { id: 2, type: 'comment', by: 'pg', time: 1, text: 'Stub comment' };
    const upstream: Record<string, unknown> = {
      'topstories.json': [1],
      'item/1.json': item,
      'item/2.json': comment,
      'user/pg.json': { id: 'pg', created: 1, karma: 1, submitted: [1] },
    };
    globalThis.fetch = Object.assign(
      (input: string | URL | Request, init?: RequestInit) => {
        const [, key] = String(input instanceof Request ? input.url : input).split('hacker-news.firebaseio.com/v0/');
        return key ? Promise.resolve(Response.json(upstream[key] ?? null)) : realFetch(input, init);
      },
      { preconnect: realFetch.preconnect },
    );

    // Serving the options `index.ts` really passes makes these tests fail when its `protection` entry goes missing.
    const serve = spyOn(mochi.Mochi, 'serve').mockResolvedValue({} as Server<undefined>);
    await import('../index.ts');
    const options = serve.mock.calls[0]![0];
    serve.mockRestore();

    outDir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-protection-'));
    server = await mochi.Mochi.serve({
      ...options,
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir,
      warmup: false,
      proxy: { hostHeader: 'host' },
      captcha: { bits: 8 },
    });
    base = `http://localhost:${server.port}`;
    cookie = await clearance();
  }, 60_000);

  afterAll(() => {
    globalThis.fetch = realFetch;
    server?.stop(true);
    rmSync(outDir, { recursive: true, force: true });
  });

  function verify(fields: ReturnType<typeof mochi.solveCaptcha>): Promise<Response> {
    const body = new FormData();
    body.set('captcha_token', fields.captcha_token);
    body.set('captcha_pow', fields.captcha_pow);
    return fetch(`${base}/_mochi/protection/verify/`, { method: 'POST', body, headers: { origin: base } });
  }

  async function clearance(): Promise<string> {
    const fields = mochi.solveCaptcha(mochi.mintCaptcha());
    await Bun.sleep(1_100); // slide mode refuses a token younger than one second
    const res = await verify(fields);
    expect(res.status).toBe(200);
    return res.headers.get('Set-Cookie')!.split(';')[0]!;
  }

  function islandUrl(html: string): string {
    const [, name, props] = html.match(ISLAND)!;
    return `${base}/_mochi/island/${name}?props=${encodeURIComponent(props!)}`;
  }

  test.each(['/hn/front/', '/hn/item/1/', '/hn/user/pg/'])('%s needs clearance', async (route) => {
    const blocked = await fetch(base + route);
    expect(blocked.status).toBe(403);
    const html = await blocked.text();
    expect(html).toContain(INTERSTITIAL);
    expect(html).not.toContain('Stub story');

    const cleared = await fetch(base + route, { headers: { cookie } });
    expect(cleared.status).toBe(200);
    expect(await cleared.text()).not.toContain(INTERSTITIAL);
  });

  // `fetch` normalises a path before sending it, so only a socket can send one that parses to another route.
  test.each(['/hn/user/pg\\..\\..\\..\\todo/', '/hn/item/1\\..\\..\\..\\_mochi\\protection\\verify/'])('the raw path %s needs clearance', async (target) => {
    const response = await new Promise<string>((resolve, reject) => {
      let received = '';
      const socket = net.connect(server.port!, '127.0.0.1', () => socket.write(`GET ${target} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
      socket.on('data', (chunk) => (received += chunk));
      socket.on('close', () => resolve(received));
      socket.on('error', reject);
    });
    expect(response).toStartWith('HTTP/1.1 403');
    expect(response).toContain(INTERSTITIAL);
  });

  test('a solution faster than a person can slide is refused', async () => {
    const res = await verify(mochi.solveCaptcha(mochi.mintCaptcha()));
    expect(res.status).toBe(403);
  });

  test.each([
    ['/hn/item/1/', 'Stub comment'],
    ['/hn/user/pg/', 'Stub story'],
  ])('an island URL minted by %s cannot be replayed without clearance', async (route, content) => {
    const url = islandUrl(await (await fetch(base + route, { headers: { cookie } })).text());
    for (const variant of [url, url.replace('/island/H', '/island/%48')]) {
      const blocked = await fetch(variant);
      expect(blocked.status).toBe(403);
      expect(await blocked.text()).not.toContain(content);
    }
    const cleared = await fetch(url, { headers: { cookie } });
    expect(cleared.status).toBe(200);
    expect(await cleared.text()).toContain(content);
  });

  test.each(['/', '/health', '/admin/', '/todo/'])('%s stays open', async (route) => {
    const res = await fetch(base + route);
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(INTERSTITIAL);
  });

  test('public files keep their validators', async () => {
    const res = await fetch(`${base}/robots.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.has('Last-Modified')).toBe(true);
  });

  test("the admin demo's server island stays open", async () => {
    const res = await fetch(islandUrl(await (await fetch(`${base}/admin/`)).text()));
    expect(res.status).toBe(200);
  });
});
