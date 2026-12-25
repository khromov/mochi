import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import { Mochi } from './Mochi';
import { mintCaptcha, solveCaptcha, type MintedCaptcha } from './captcha/captcha';
import { CAPTCHA_AAD, PROTECTION_SLIDE_MIN_AGE_MS } from './captcha/pow';
import { mochiEvents, type MochiCaptchaVerifyEvent } from './events';
import { encryptPayload } from './islands/payloadCrypto';
import { Visitor, type VisitorOptions } from './__fixtures__/protection/visitor';

const FIXTURE_PAGE = path.join(import.meta.dir, '__fixtures__', 'protection', 'Page.svelte');
setDefaultTimeout(30_000);

const HINT = '.captcha-hint';
const STATUS = '.status';

describe("Mochi.serve({ protection: { mode: 'slide' } })", () => {
  let server: Server<undefined>;
  let outDir: string;
  let base: string;
  let visitor: Visitor | undefined;
  const verdicts: MochiCaptchaVerifyEvent[] = [];
  const onVerify = (event: MochiCaptchaVerifyEvent) => void verdicts.push(event);

  beforeAll(async () => {
    outDir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-protection-slide-'));
    server = await Mochi.serve({
      port: 0,
      development: false,
      logger: { enabled: false },
      outDir,
      proxy: { hostHeader: 'host' },
      captcha: { bits: 8 },
      protection: { enabled: true, mode: 'slide', maxAttempts: 2 },
      routes: { '/members': Mochi.page(FIXTURE_PAGE) },
    });
    base = `http://localhost:${server.port}`;
    mochiEvents.on('captcha:verify', onVerify);
  });

  afterAll(() => {
    mochiEvents.off('captcha:verify', onVerify);
    server.stop(true);
    rmSync(outDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    verdicts.length = 0;
  });

  afterEach(async () => {
    await visitor?.close();
    visitor = undefined;
  });

  async function openInterstitial(options?: VisitorOptions): Promise<Visitor> {
    visitor = new Visitor(base, options);
    await visitor.open(`${base}/members`);
    await visitor.waitForText(HINT, 'Slide to confirm');
    return visitor;
  }

  const attempts = (tab: Visitor) => tab.window.sessionStorage.getItem('mochi-protection-attempts');
  const token = (tab: Visitor) => /"token":1.*?\},"([^"]+)"/.exec(tab.html())?.[1];

  describe('the interstitial', () => {
    test('is server-rendered with slide wording and an explanation for visitors without JavaScript', async () => {
      const res = await fetch(`${base}/members`);
      expect(res.status).toBe(403);
      const html = await res.text();
      expect(html).toContain('One quick check before the page loads.');
      expect(html).not.toContain('validating your browser');
      expect(html).toContain('<noscript>JavaScript is required to verify your browser.</noscript>');
    });

    test('shows the labelled slider and starts nothing until the visitor slides', async () => {
      const tab = await openInterstitial();
      const slider = tab.window.document.querySelector('[role="slider"]')!;
      expect(slider.getAttribute('aria-label')).toBe('Slide to confirm');
      expect(slider.getAttribute('aria-valuenow')).toBe('0');
      expect(slider.getAttribute('tabindex')).toBe('0');

      tab.slideWithPointer('mouse', 150);
      await Bun.sleep(PROTECTION_SLIDE_MIN_AGE_MS + 500);

      expect(tab.verifyPosts).toBe(0);
      expect(tab.text(HINT)).toBe('Slide to confirm');
      expect(slider.getAttribute('aria-valuenow')).toBe('0');
    });

    test.each([
      ['the keyboard', (tab: Visitor) => tab.slideWithKeyboard()],
      ['a mouse', (tab: Visitor) => tab.slideWithPointer('mouse')],
      ['touch', (tab: Visitor) => tab.slideWithPointer('touch')],
    ])('sliding with %s solves, verifies and reloads into the page, however quick the visitor is', async (_name, slide) => {
      const tab = await openInterstitial();
      slide(tab);
      await tab.waitForText('[data-testid="protected-page"]', 'cleared: members');

      expect(tab.verifyPosts).toBe(1);
      expect(verdicts).toHaveLength(1);
      expect(verdicts[0]).toMatchObject({ ok: true, reason: 'ok' });
      expect(verdicts[0]!.ageMs).toBeGreaterThanOrEqual(PROTECTION_SLIDE_MIN_AGE_MS);
    });
  });

  describe('failures', () => {
    test('a refused solution offers a retry with a fresh challenge, and running out of attempts is terminal', async () => {
      const options: VisitorOptions = { refuseVerify: true };
      const tab = await openInterstitial(options);
      const firstToken = token(tab);

      tab.slideWithKeyboard();
      await tab.waitForText(STATUS, 'Verification failed — Try again');
      expect(attempts(tab)).toBe('1');

      tab.clickRetry();
      await tab.waitForText(HINT, 'Slide to confirm');
      expect(token(tab)).not.toBe(firstToken);

      tab.slideWithKeyboard();
      await tab.waitForText(STATUS, "We couldn't verify your browser.");
      expect(tab.window.document.querySelector('[role="slider"], button')).toBeNull();

      options.refuseVerify = false;
      await tab.open(`${base}/members`);
      await tab.waitForText(STATUS, "We couldn't verify your browser.");
      expect(tab.window.document.querySelector('[role="slider"], button')).toBeNull();
      expect(tab.verifyPosts).toBe(2);
    });

    test('a proof-of-work that gives up can be retried in place, and counts as an attempt', async () => {
      const tab = await openInterstitial({ rewriteHtml: (html) => html.replace(',8,60000,', ',32,1,') });
      tab.slideWithKeyboard();
      await tab.waitForText(HINT, 'Verification failed — Try again');
      expect(attempts(tab)).toBe('1');

      tab.clickRetry();
      await tab.waitForText(HINT, 'Slide to confirm');
      tab.slideWithKeyboard();
      await tab.waitForText(STATUS, "We couldn't verify your browser.");
      expect(tab.verifyPosts).toBe(0);
    });
  });

  describe('a page left open', () => {
    test('past the token lifetime gets a new challenge once the tab is visible again', async () => {
      const options: VisitorOptions = { rewriteHtml: (html) => html.replace(',900000]', ',1]') };
      const tab = await openInterstitial(options);
      const staleToken = token(tab);

      tab.changeVisibility(true);
      await Bun.sleep(200);
      expect(token(tab)).toBe(staleToken);

      options.rewriteHtml = undefined;
      tab.changeVisibility(false);
      await tab.waitUntil(() => ![undefined, staleToken].includes(token(tab)), 'a new challenge');
      await tab.waitForText(HINT, 'Slide to confirm');
      expect(attempts(tab)).toBeNull();

      tab.slideWithKeyboard();
      await tab.waitForText('[data-testid="protected-page"]', 'cleared: members');
    });

    test('keeps its challenge while the token is still valid', async () => {
      const tab = await openInterstitial();
      const before = token(tab);
      tab.changeVisibility(true);
      tab.changeVisibility(false);
      await Bun.sleep(200);
      expect(token(tab)).toBe(before);

      tab.slideWithKeyboard();
      await tab.waitForText('[data-testid="protected-page"]', 'cleared: members');
    });
  });

  describe('the verify endpoint', () => {
    async function verify(minted: MintedCaptcha): Promise<Response> {
      const body = new FormData();
      for (const [name, value] of Object.entries(solveCaptcha(minted))) {
        body.set(name, value);
      }
      return fetch(`${base}/_mochi/protection/verify`, { method: 'POST', body, headers: { origin: base } });
    }

    function mintAged(ageMs: number, bits = 8): MintedCaptcha {
      const token = encryptPayload(JSON.stringify({ iat: Date.now() - ageMs, nonce: crypto.randomUUID(), bits }), { aad: CAPTCHA_AAD });
      return { token, bits, solveBudgetMs: 1 };
    }

    test('refuses a solution faster than the slide floor, without spending its token', async () => {
      const minted = mintCaptcha();
      const early = await verify(minted);
      expect(early.status).toBe(403);
      expect(early.headers.get('Set-Cookie')).toBeNull();
      expect(verdicts.at(-1)!.reason).toBe('too-fast');

      await Bun.sleep(PROTECTION_SLIDE_MIN_AGE_MS);
      expect((await verify(minted)).status).toBe(200);
    });

    test('refuses a replayed token', async () => {
      const minted = mintAged(5_000);
      expect((await verify(minted)).status).toBe(200);
      expect((await verify(minted)).status).toBe(403);
      expect(verdicts.at(-1)!.reason).toBe('replay');
    });

    test.each([
      ['expired', 1_000_000, 8, 'expired'],
      ['low-difficulty', 5_000, 4, 'bad-pow'],
    ] as const)('refuses an %s token', async (_name, ageMs, bits, reason) => {
      const res = await verify(mintAged(ageMs, bits));
      expect(res.status).toBe(403);
      expect(res.headers.get('Set-Cookie')).toBeNull();
      expect(verdicts.at(-1)!.reason).toBe(reason);
    });
  });
});
