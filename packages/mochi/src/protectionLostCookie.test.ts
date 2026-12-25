import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { Visitor, type VisitorOptions } from './__fixtures__/protection/visitor';

const FIXTURES = path.join(import.meta.dir, '__fixtures__', 'protection');
setDefaultTimeout(30_000);

const STATUS = '.status';
const PAGE = '[data-testid="protected-page"]';
const NEEDS_COOKIES = 'This site needs cookies to check your browser. Allow cookies for this site, then try again.';
const MAX_ATTEMPTS = 3;

/** Long enough for a reload loop to load the page dozens of times. */
const LOOP_WATCH_MS = 700;

describe('a verified visitor whose clearance cookie gets lost', () => {
  let server: Server<undefined>;
  let outDir: string;
  let base: string;
  let visitor: Visitor | undefined;
  let proxy: Server<undefined> | undefined;

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-protection-lost-cookie-'));
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir,
      proxy: { hostHeader: 'host' },
      captcha: { bits: 8 },
      // Without `mode`, and passing only the original five props: a custom page needs no change to get the message.
      protection: { enabled: true, maxAttempts: MAX_ATTEMPTS, page: path.join(FIXTURES, 'FivePropsInterstitial.svelte') },
      routes: { '/members': Mochi.page(path.join(FIXTURES, 'Page.svelte')) },
    });
    base = `http://localhost:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    rmSync(outDir, { recursive: true, force: true });
  });

  afterEach(async () => {
    await visitor?.close();
    proxy?.stop(true);
    visitor = proxy = undefined;
  });

  async function visit(options?: VisitorOptions, origin = base): Promise<Visitor> {
    visitor = new Visitor(origin, options);
    await visitor.open(`${origin}/members`);
    return visitor;
  }

  function startProxy(edit: { request?: (url: URL, headers: Headers) => void; response?: (headers: Headers) => void }): string {
    proxy = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const headers = new Headers(req.headers);
        edit.request?.(url, headers);
        const upstream = await fetch(base + url.pathname + url.search, { method: req.method, headers, body: await req.arrayBuffer(), decompress: false });
        const response = new Response(upstream.body, upstream);
        edit.response?.(response.headers);
        return response;
      },
    });
    return `http://localhost:${proxy.port}`;
  }

  test.each([
    ['with storage', false],
    ['without storage', true],
  ])('is told to allow cookies after one page load, and gets in after doing so, %s', async (_name, blockStorage) => {
    const options: VisitorOptions = { blockCookies: true, blockStorage };
    const tab = await visit(options);
    await tab.waitForText(STATUS, NEEDS_COOKIES);
    await Bun.sleep(LOOP_WATCH_MS);
    expect(tab.pageLoads).toBe(1);
    expect(tab.verifyPosts).toBe(1);
    expect(tab.window.document.querySelector('button .status')!.getAttribute('role')).toBe('alert');

    // As often as they like: a visitor still looking for the setting must not run out of attempts.
    for (let click = 1; click <= MAX_ATTEMPTS + 1; click++) {
      tab.clickRetry();
      await tab.waitUntil(() => tab.verifyPosts === click + 1 && tab.text(STATUS)?.includes(NEEDS_COOKIES) === true, 'the message again');
    }
    expect(tab.pageLoads).toBe(MAX_ATTEMPTS + 2);

    Object.assign(options, { blockCookies: false, blockStorage: false });
    tab.clickRetry();
    await tab.waitForText(PAGE, 'cleared: members');
  });

  test('inside an iframe, gets a link to open the page in its own tab', async () => {
    const tab = await visit({ blockCookies: true, framed: true });
    await tab.waitForText(STATUS, "This page can't check your browser inside another website. Open it in its own tab.");
    const link = tab.window.document.querySelector('a.error-box')!;
    expect(link.getAttribute('href')).toBe(`${base}/members`);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(tab.pageLoads).toBe(1);
  });

  test.each([
    ['Set-Cookie', { response: (headers: Headers) => headers.delete('set-cookie') }],
    ['Cookie', { request: (_url: URL, headers: Headers) => headers.delete('cookie') }],
    ['Cookie on pages only', { request: (url: URL, headers: Headers) => void (url.pathname.startsWith('/_mochi/') || headers.delete('cookie')) }],
  ])('gets the message when a proxy strips %s', async (_name, edit) => {
    const tab = await visit({}, startProxy(edit));
    await tab.waitForText(STATUS, NEEDS_COOKIES);
    await Bun.sleep(LOOP_WATCH_MS);
    expect(tab.pageLoads).toBe(1);
  });

  test('gets in when a proxy strips Cookie from the framework paths only', async () => {
    const tab = await visit({}, startProxy({ request: (url, headers) => void (url.pathname.startsWith('/_mochi/') && headers.delete('cookie')) }));
    await tab.waitForText(PAGE, 'cleared: members');
    expect(tab.pageLoads).toBe(2);
  });

  test('runs out of attempts when the cookie arrives at the check but not at the reload', async () => {
    const tab = await visit({}, startProxy({ request: (url, headers) => void (url.search || headers.delete('cookie')) }));
    await tab.waitForText(STATUS, "We couldn't verify your browser.");
    await Bun.sleep(LOOP_WATCH_MS);
    expect(tab.pageLoads).toBe(MAX_ATTEMPTS + 1);
  });

  test('gets a retry, and no advice about cookies, when the server refuses the cookie that came back', async () => {
    const tab = await visit({}, startProxy({ request: (_url, headers) => void (headers.has('cookie') && headers.set('cookie', '_mochi_clearance=garbage')) }));
    await tab.waitForText(STATUS, 'Verification failed — Try again');
    await Bun.sleep(LOOP_WATCH_MS);
    expect(tab.pageLoads).toBe(1);
  });

  test('getting in forgives the failed attempts before it', async () => {
    const options: VisitorOptions = { refuseVerify: true };
    const tab = await visit(options);
    for (let failures = 1; failures < MAX_ATTEMPTS; failures++) {
      await tab.waitUntil(() => tab.verifyPosts === failures && tab.text(STATUS)?.includes('Try again') === true, 'the retry');
      options.refuseVerify = failures < MAX_ATTEMPTS - 1;
      tab.clickRetry();
    }
    await tab.waitForText(PAGE, 'cleared: members');

    await Bun.sleep(1_100);
    tab.forgetCookies();
    options.refuseVerify = true;
    await tab.open(`${base}/members`);
    await tab.waitForText(STATUS, 'Verification failed — Try again');
  });

  test('a visitor whose cookies work loads the page once more, and earlier reloads do not count against them', async () => {
    const tab = await visit();
    for (let visits = 1; visits <= MAX_ATTEMPTS + 1; visits++) {
      await tab.waitForText(PAGE, 'cleared: members');
      expect(tab.pageLoads).toBe(2 * visits);
      expect(tab.verifyPosts).toBe(visits);
      await Bun.sleep(1_100);
      tab.forgetCookies();
      await tab.open(`${base}/members`);
    }
    await tab.waitForText(PAGE, 'cleared: members');
  });
});
