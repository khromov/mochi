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

  interface ProxyRules {
    request?: (url: URL, headers: Headers) => void;
    response?: (headers: Headers) => void;
    /** Answers the widget's question about the cookie in the server's place. */
    check?: () => Response | Promise<Response>;
  }

  function startProxy(edit: ProxyRules): string {
    proxy = Bun.serve({
      port: 0,
      // Bun would close an unanswered request after ten seconds, which hides a missing timeout in the widget.
      idleTimeout: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (edit.check && url.search) {
          return edit.check();
        }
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
    // An alert inside the button would leave the button without an accessible name.
    expect(tab.window.document.querySelector('[role="alert"] > button.error-box')).not.toBeNull();
    expect(tab.window.document.querySelector('button [role="alert"]')).toBeNull();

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
    const link = tab.window.document.querySelector('[role="alert"] > a.error-box')!;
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

  const failedReloads: Array<[string, (url: URL, headers: Headers) => void]> = [
    ['arrives at the check but not at the reload', (url, headers) => void (url.search || headers.delete('cookie'))],
    ['comes back, but the server does not accept it', (_url, headers) => void (headers.has('cookie') && headers.set('cookie', '_mochi_clearance=garbage'))],
  ];
  for (const blockStorage of [false, true]) {
    test.each(failedReloads)(`gets a retry after one reload when the cookie %s, ${blockStorage ? 'without' : 'with'} storage`, async (_name, request) => {
      const tab = await visit({ blockStorage }, startProxy({ request }));
      await tab.waitForText(STATUS, 'Verification failed — Try again');
      await Bun.sleep(LOOP_WATCH_MS);
      expect(tab.pageLoads).toBe(2);
    });
  }

  test('runs out of attempts when every retry fails', async () => {
    const tab = await visit({}, startProxy({ request: failedReloads[0]![1] }));
    for (let failures = 1; failures < MAX_ATTEMPTS; failures++) {
      await tab.waitUntil(() => tab.verifyPosts === failures && tab.text(STATUS)?.includes('Try again') === true, 'the retry');
      tab.clickRetry();
    }
    await tab.waitForText(STATUS, "We couldn't verify your browser.");
  });

  test.each([400, 403, 502])('gets in without a click, every time, when something else answers the check with %i', async (status) => {
    const tab = await visit({}, startProxy({ check: () => new Response(null, { status }) }));
    for (let visits = 1; visits <= MAX_ATTEMPTS + 2; visits++) {
      await tab.waitForText(PAGE, 'cleared: members');
      expect(tab.pageLoads).toBe(2 * visits);
      await Bun.sleep(1_100);
      tab.forgetCookies();
      await tab.open(tab.window.location.href);
    }
  });

  test('gets in when the check is never answered', async () => {
    const tab = await visit({}, startProxy({ check: () => new Promise(() => {}) }));
    await tab.waitForText(PAGE, 'cleared: members', 15_000);
    expect(tab.pageLoads).toBe(2);
  });

  test('gets in on a browser that has no AbortSignal.timeout', async () => {
    const tab = await visit({ rewriteHtml: (html) => html.replace('<head>', '<head><script>AbortSignal.timeout = undefined;</script>') });
    await tab.waitForText(PAGE, 'cleared: members');
    expect(tab.window.AbortSignal.timeout).toBeUndefined();
    expect(tab.pageLoads).toBe(2);
  });

  test.each([
    ['another frame reloaded after this one started to load', 1_000],
    ['the clock was set back', 3_600_000],
  ])('does not lose an attempt when %s', async (_name, aheadMs) => {
    const tab = await visit();
    await tab.waitForText(PAGE, 'cleared: members');
    tab.window.sessionStorage.setItem('mochi-protection-reloaded-at', String(Date.now() + aheadMs));
    tab.window.sessionStorage.setItem('mochi-protection-attempts', String(MAX_ATTEMPTS - 1));
    tab.forgetCookies();
    await tab.open(`${base}/members`);
    await tab.waitForText(PAGE, 'cleared: members');
    expect(tab.window.sessionStorage.getItem('mochi-protection-attempts')).toBeNull();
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
