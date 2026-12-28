import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import type { Server } from 'bun';
import { resolveProtectionOptions, DEFAULT_PROTECTION_MAX_AGE_MS, DEFAULT_PROTECTION_MAX_ATTEMPTS, PROTECTION_AAD, PROTECTION_CLEARANCE_COOKIE } from './config';
import { mintClearanceToken, hasValidClearance } from './clearance';
import { createProtectionRuntime, type ProtectionGateInput } from './gate';
import type { MochiProtectionKind, MochiProtectionOptions, ResolvedProtectionOptions } from './types';
import { PROTECTION_CHECK_PARAM, PROTECTION_COOKIE_LOST_STATUS, PROTECTION_SLIDE_MIN_AGE_MS } from '../captcha/pow';
import { encryptPayload } from '../islands/payloadCrypto';
import { MochiCookieJar } from '../runtime/cookies';
import { getRequestContext } from '../runtime/requestContext';
import type { ComponentRegistry } from '../compiler/ComponentRegistry';

const GLOBAL_CONFIG_KEY = '__mochi_config__';

function installConfig() {
  (globalThis as unknown as Record<string, unknown>)[GLOBAL_CONFIG_KEY] = {
    options: {},
    secretKey: Buffer.from('test-key-for-unit-tests-32bytes!'),
  };
}

afterEach(() => {
  delete (globalThis as unknown as Record<string, unknown>)[GLOBAL_CONFIG_KEY];
});

describe('resolveProtectionOptions', () => {
  test('applies defaults', () => {
    const resolved = resolveProtectionOptions({ enabled: true }, 19);
    expect(resolved.mode).toBe('auto');
    expect(resolved.minAgeMs).toBe(0);
    expect(resolved.bits).toBe(19);
    expect(resolved.maxAgeMs).toBe(DEFAULT_PROTECTION_MAX_AGE_MS);
    expect(resolved.protect).toBeUndefined();
    expect(resolved.page).toBeUndefined();
    expect(resolved.blockedMessage).toBeUndefined();
    expect(resolved.protectFiles).toBe(true);
    expect(resolved.maxAttempts).toBe(DEFAULT_PROTECTION_MAX_ATTEMPTS);
    expect(resolved.cookieName).toBe(PROTECTION_CLEARANCE_COOKIE);
  });

  test('slide mode sets a timing floor, and an unknown mode is rejected', () => {
    expect(resolveProtectionOptions({ enabled: true, mode: 'slide' }, 19)).toMatchObject({ mode: 'slide', minAgeMs: PROTECTION_SLIDE_MIN_AGE_MS });
    expect(() => resolveProtectionOptions({ enabled: true, mode: 'drag' as 'slide' }, 19)).toThrow(`mode must be 'auto' or 'slide', got "drag"`);
  });

  test('rejects a non-positive or fractional maxAttempts', () => {
    expect(() => resolveProtectionOptions({ enabled: true, maxAttempts: 0 }, 19)).toThrow('maxAttempts must be a positive integer, got 0');
    expect(() => resolveProtectionOptions({ enabled: true, maxAttempts: 2.5 }, 19)).toThrow('maxAttempts must be a positive integer');
  });

  test('rejects an invalid cookieName', () => {
    expect(() => resolveProtectionOptions({ enabled: true, cookieName: '' }, 19)).toThrow('cookieName must be a valid cookie name');
    expect(() => resolveProtectionOptions({ enabled: true, cookieName: 'has spaces' }, 19)).toThrow('cookieName must be a valid cookie name');
    expect(() => resolveProtectionOptions({ enabled: true, cookieName: 'semi;colon' }, 19)).toThrow('cookieName must be a valid cookie name');
    expect(resolveProtectionOptions({ enabled: true, cookieName: 'my-clearance' }, 19).cookieName).toBe('my-clearance');
  });

  test('own bits win over the captcha fallback', () => {
    expect(resolveProtectionOptions({ enabled: true, bits: 10 }, 19).bits).toBe(10);
  });

  test('rejects out-of-range bits', () => {
    expect(() => resolveProtectionOptions({ enabled: true, bits: 0 }, 19)).toThrow('bits must be an integer between 1 and 32, got 0');
    expect(() => resolveProtectionOptions({ enabled: true, bits: 33 }, 19)).toThrow('bits must be an integer between 1 and 32, got 33');
    expect(() => resolveProtectionOptions({ enabled: true, bits: 8.5 }, 19)).toThrow('bits must be an integer');
  });

  test('rejects a non-positive maxAgeMs', () => {
    expect(() => resolveProtectionOptions({ enabled: true, maxAgeMs: 0 }, 19)).toThrow('maxAgeMs must be a positive finite number, got 0');
    expect(() => resolveProtectionOptions({ enabled: true, maxAgeMs: Infinity }, 19)).toThrow('maxAgeMs must be a positive finite number, got Infinity');
  });

  test('rejects a non-function protect', () => {
    expect(() => resolveProtectionOptions({ enabled: true, protect: true as unknown as () => boolean }, 19)).toThrow('protect must be a function');
  });
});

describe('clearance tokens', () => {
  test('a freshly minted clearance validates', () => {
    installConfig();
    expect(hasValidClearance(mintClearanceToken(19), DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(true);
  });

  test('slide mode refuses a clearance redeemed without a slide, and the automatic mode accepts either', () => {
    installConfig();
    const old = encryptPayload(JSON.stringify({ iat: Date.now(), bits: 19 }), { aad: PROTECTION_AAD });
    expect(hasValidClearance(mintClearanceToken(19, 'slide'), 60_000, 19, 'slide')).toBe(true);
    expect(hasValidClearance(mintClearanceToken(19, 'auto'), 60_000, 19, 'slide')).toBe(false);
    expect(hasValidClearance(old, 60_000, 19, 'slide')).toBe(false);
    expect(hasValidClearance(mintClearanceToken(19, 'slide'), 60_000, 19, 'auto')).toBe(true);
    expect(hasValidClearance(old, 60_000, 19, 'auto')).toBe(true);
  });

  test('an expired clearance is refused', () => {
    installConfig();
    const stale = encryptPayload(JSON.stringify({ iat: Date.now() - 10_000, bits: 19 }), { aad: PROTECTION_AAD });
    expect(hasValidClearance(stale, 5_000, 19)).toBe(false);
  });

  test('a clearance from beyond the drift allowance in the future is refused', () => {
    installConfig();
    const future = encryptPayload(JSON.stringify({ iat: Date.now() + 60_000, bits: 19 }), { aad: PROTECTION_AAD });
    expect(hasValidClearance(future, DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
  });

  test('a slightly-future clearance from a fast-clocked instance is accepted', () => {
    installConfig();
    const skewed = encryptPayload(JSON.stringify({ iat: Date.now() + 10_000, bits: 19 }), { aad: PROTECTION_AAD });
    expect(hasValidClearance(skewed, DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(true);
  });

  test('a clearance minted below the currently required bits is refused', () => {
    installConfig();
    // Raising the difficulty re-challenges holders of cheaper clearances instead of honoring them until expiry.
    expect(hasValidClearance(mintClearanceToken(10), DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
    expect(hasValidClearance(mintClearanceToken(20), DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(true);
  });

  test('a tampered clearance is refused', () => {
    installConfig();
    const token = mintClearanceToken(19);
    const flipped = token.slice(0, -2) + (token.endsWith('AA') ? 'BB' : 'AA');
    expect(hasValidClearance(flipped, DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
  });

  test('a captcha challenge token is not a clearance', () => {
    installConfig();
    const captchaToken = encryptPayload(JSON.stringify({ iat: Date.now(), nonce: crypto.randomUUID(), bits: 19 }), { aad: 'mochi-captcha' });
    expect(hasValidClearance(captchaToken, DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
  });

  test('missing, empty, and garbage cookie values are refused', () => {
    installConfig();
    expect(hasValidClearance(undefined, DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
    expect(hasValidClearance('', DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
    expect(hasValidClearance('not-a-token', DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
  });

  test('a sealed non-object payload is refused', () => {
    installConfig();
    expect(hasValidClearance(encryptPayload('"just a string"', { aad: PROTECTION_AAD }), DEFAULT_PROTECTION_MAX_AGE_MS, 19)).toBe(false);
  });
});

describe('protection gate', () => {
  const renderedPaths: string[] = [];
  const renderedProps: Record<string, unknown>[] = [];
  const renderedContexts: Array<{ route: string | null; params: Record<string, string> }> = [];
  const fakeRegistry = {
    renderComponent: async (path: string, props: Record<string, unknown>) => {
      renderedPaths.push(path);
      renderedProps.push(props);
      const { route, params } = getRequestContext();
      renderedContexts.push({ route, params });
      return {
        body: `<div data-interstitial data-bits="${props.bits}"></div>`,
        head: '',
        cssUrls: [],
        fontPreloadUrls: [],
        bootstrapUrl: null,
        hasServerIslands: false,
      };
    },
  } as unknown as ComponentRegistry;

  function makeRuntime(overrides: Partial<ResolvedProtectionOptions> = {}, trailingSlashPolicy?: 'always' | 'never') {
    return createProtectionRuntime({
      options: { enabled: true, mode: 'auto', bits: 8, minAgeMs: 0, maxAgeMs: 60_000, protectFiles: true, maxAttempts: 5, cookieName: PROTECTION_CLEARANCE_COOKIE, ...overrides },
      registry: fakeRegistry,
      renderShell: (result) => `<html>${result.body}</html>`,
      assetPrefix: '/_mochi',
      newRequestId: () => 'test-request-id',
      proxy: undefined,
      trailingSlashPolicy,
    });
  }

  function input(kind: MochiProtectionKind, path: string, cookieHeader?: string, route: string | null = null): ProtectionGateInput {
    const url = new URL(`http://localhost:3000${path}`);
    return {
      request: new Request(url),
      url,
      route,
      kind,
      cookies: new MochiCookieJar(cookieHeader ?? null, {}),
      server: { requestIP: () => null } as unknown as Server<undefined>,
    };
  }

  test('a page without clearance gets the 403 interstitial with no-store and Vary: Cookie', async () => {
    installConfig();
    const { gate } = makeRuntime();
    const blocked = await gate(input('page', '/members/'));
    expect(blocked).toBeDefined();
    expect(blocked!.status).toBe(403);
    expect(blocked!.headers.get('Content-Type')).toContain('text/html');
    expect(blocked!.headers.get('Cache-Control')).toBe('no-store');
    expect(blocked!.headers.get('Vary')).toContain('Cookie');
    expect(await blocked!.text()).toContain('data-interstitial');
  });

  test('the interstitial mints at the configured protection bits', async () => {
    installConfig();
    const { gate } = makeRuntime({ bits: 5 });
    const blocked = await gate(input('page', '/'));
    expect(await blocked!.text()).toContain('data-bits="5"');
  });

  test('the page component receives the mode and the token lifetime', async () => {
    installConfig();
    const { gate } = makeRuntime({ mode: 'slide' });
    await gate(input('page', '/'));
    expect(renderedProps.at(-1)).toMatchObject({ mode: 'slide', tokenMaxAgeMs: 900_000, maxAttempts: 5, verifyUrl: '/_mochi/protection/verify' });
  });

  test('an api request without clearance gets JSON 403', async () => {
    installConfig();
    const { gate } = makeRuntime();
    const blocked = await gate(input('api', '/api/data'));
    expect(blocked!.status).toBe(403);
    expect(blocked!.headers.get('Content-Type')).toContain('application/json');
    expect(await blocked!.json()).toMatchObject({ error: expect.stringContaining('verification') });
  });

  test('ws, sse, island, and file get a plain 403', async () => {
    installConfig();
    const { gate } = makeRuntime();
    for (const kind of ['ws', 'sse', 'island', 'file'] as const) {
      const blocked = await gate(input(kind, '/x'));
      expect(blocked!.status).toBe(403);
      expect(blocked!.headers.get('Content-Type') ?? '').not.toContain('text/html');
    }
  });

  test('a non-GET page request gets JSON 403 instead of the interstitial', async () => {
    installConfig();
    const { gate } = makeRuntime();
    const url = new URL('http://localhost:3000/members/');
    const blocked = await gate({
      request: new Request(url, { method: 'POST' }),
      url,
      route: '/members',
      kind: 'page',
      cookies: new MochiCookieJar(null, {}),
      server: { requestIP: () => null } as unknown as Server<undefined>,
    });
    expect(blocked!.status).toBe(403);
    expect(blocked!.headers.get('Content-Type')).toContain('application/json');
    // Solving an interstitial served on a POST would end in a reload that re-submits the form.
    expect(await blocked!.text()).not.toContain('data-interstitial');
  });

  test('a fallback request gets the interstitial', async () => {
    installConfig();
    const { gate } = makeRuntime();
    const blocked = await gate(input('fallback', '/anything'));
    expect(blocked!.status).toBe(403);
    expect(blocked!.headers.get('Content-Type')).toContain('text/html');
  });

  test('a valid clearance cookie passes', async () => {
    installConfig();
    const { gate } = makeRuntime();
    const cookie = `${PROTECTION_CLEARANCE_COOKIE}=${mintClearanceToken(8)}`;
    expect(await gate(input('page', '/members/', cookie))).toBeUndefined();
    expect(await gate(input('api', '/api/data', cookie))).toBeUndefined();
  });

  describe('asked whether the clearance cookie arrived', () => {
    const CHECK = `/members?${PROTECTION_CHECK_PARAM}`;

    const check = (kind: MochiProtectionKind, cookie?: string, method = 'HEAD', page = 'http://localhost:3000/members') => ({
      ...input(kind, CHECK, cookie),
      request: new Request(new URL(CHECK, page), { method, headers: { referer: page } }),
    });

    test.each([
      ['page', 204, `${PROTECTION_CLEARANCE_COOKIE}=anything`],
      ['page', PROTECTION_COOKIE_LOST_STATUS, 'other=1'],
      ['fallback', 204, `${PROTECTION_CLEARANCE_COOKIE}=anything`],
      ['fallback', PROTECTION_COOKIE_LOST_STATUS, undefined],
    ] as const)('on a %s it answers %i for the cookies "%s", whatever protect() says', async (kind, status, cookie) => {
      const res = await makeRuntime({ protect: () => false }).gate(check(kind, cookie));
      expect(res?.status).toBe(status);
      expect(res?.headers.get('Cache-Control')).toBe('no-store');
      expect(await res?.text()).toBe('');
    });

    // A browser stays where it is on a 204, so another website that opens this URL would learn who passed the check.
    test.each(['GET', 'POST'])('a %s with the parameter is a request like any other', async (method) => {
      installConfig();
      const cleared = `${PROTECTION_CLEARANCE_COOKIE}=${mintClearanceToken(8)}`;
      expect(await makeRuntime().gate(check('page', cleared, method))).toBeUndefined();
      expect(await makeRuntime({ protect: () => false }).gate(check('page', undefined, method))).toBeUndefined();
      expect((await makeRuntime().gate(check('page', undefined, method)))?.status).toBe(403);
    });

    test('warns once when the cookie is Secure and the page was opened over http', async () => {
      const warn = spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { gate } = makeRuntime();
        const visit = (page: string, configuredOrigin: string) => gate({ ...check('page', undefined, 'HEAD', page), url: new URL(CHECK, configuredOrigin) });
        await visit('http://site.example/members', 'http://site.example');
        await visit('https://site.example/members', 'https://site.example');
        expect(warn).not.toHaveBeenCalled();

        await visit('http://site.example/members', 'https://site.example');
        await visit('http://site.example/members', 'https://site.example');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0])).toContain('a visitor opened /members over http://');
      } finally {
        warn.mockRestore();
      }
    });
  });

  test('an expired clearance is re-challenged', async () => {
    installConfig();
    const { gate } = makeRuntime({ maxAgeMs: 5_000 });
    const stale = encryptPayload(JSON.stringify({ iat: Date.now() - 10_000, bits: 8 }), { aad: PROTECTION_AAD });
    const blocked = await gate(input('page', '/members/', `${PROTECTION_CLEARANCE_COOKIE}=${stale}`));
    expect(blocked!.status).toBe(403);
  });

  test('the verify path is not exempt by itself, because the verify route skips the gate', async () => {
    installConfig();
    const { gate } = makeRuntime();
    expect((await gate(input('api', '/_mochi/protection/verify', undefined, '/api/:id')))!.status).toBe(403);
    expect((await gate(input('fallback', '/_mochi/protection/verify/')))!.status).toBe(403);
  });

  test('without protect() every route is protected', async () => {
    installConfig();
    const { gate } = makeRuntime();
    for (const kind of ['page', 'api', 'ws', 'sse', 'island', 'file', 'fallback'] as const) {
      expect(await gate(input(kind, '/x'))).toBeDefined();
    }
  });

  test('protect() selects what is gated and receives the request context', async () => {
    installConfig();
    const seen: Array<Record<string, unknown>> = [];
    const { gate } = makeRuntime({
      protect: ({ request, url, ...rest }) => {
        seen.push({ ...rest, pathname: url.pathname, sameRequest: request.url === url.href });
        return rest.kind === 'api';
      },
    });
    expect(await gate(input('page', '/members/', undefined, '/members'))).toBeUndefined();
    expect(await gate(input('api', '/api/data', undefined, '/api/:name'))).toBeDefined();
    expect(seen).toEqual([
      { kind: 'page', route: '/members', params: {}, pathname: '/members/', sameRequest: true },
      { kind: 'api', route: '/api/:name', params: {}, pathname: '/api/data', sameRequest: true },
    ]);
  });

  test('the pathname has one name, so a leftover `path` is a type error', () => {
    // @ts-expect-error `path` only repeated `url.pathname`.
    const protect: MochiProtectionOptions['protect'] = ({ path }) => path === '/members';
    // @ts-expect-error `path` only repeated `url.pathname`.
    const blockedMessage: MochiProtectionOptions['blockedMessage'] = (ctx) => ctx.path;
    expect([protect, blockedMessage]).toHaveLength(2);
  });

  test('the interstitial sees the same route and params as protect()', async () => {
    installConfig();
    const seen: Array<{ route: string | null; params: Record<string, string> }> = [];
    const { gate } = makeRuntime({
      protect: ({ route, params }) => {
        seen.push({ route, params });
        return true;
      },
    });
    const matched = input('page', '/prot/7', undefined, '/prot/:id');
    Object.assign(matched.request, { params: { id: '7' } });
    renderedContexts.length = 0;
    await gate(matched);
    await gate(input('fallback', '/nope'));
    expect(renderedContexts).toEqual([
      { route: '/prot/:id', params: { id: '7' } },
      { route: null, params: {} },
    ]);
    expect(seen).toEqual(renderedContexts);
  });

  test('a throwing protect() fails closed', async () => {
    installConfig();
    const { gate } = makeRuntime({
      protect: () => {
        throw new Error('boom');
      },
    });
    const blocked = await gate(input('page', '/'));
    expect(blocked!.status).toBe(403);
  });

  test('the interstitial props carry maxAttempts', async () => {
    installConfig();
    renderedProps.length = 0;
    await makeRuntime({ maxAttempts: 3 }).gate(input('page', '/'));
    expect(renderedProps[0]).toMatchObject({ maxAttempts: 3, verifyUrl: '/_mochi/protection/verify' });
  });

  test('blockedMessage replaces the default 403 body for api and plain kinds', async () => {
    installConfig();
    const { gate } = makeRuntime({ blockedMessage: 'Members only' });
    expect(await (await gate(input('api', '/api/x')))!.json()).toMatchObject({ error: 'Members only' });
    expect(await (await gate(input('sse', '/events')))!.text()).toBe('Members only');
  });

  test('a blockedMessage callback receives the request context', async () => {
    installConfig();
    const { gate } = makeRuntime({ blockedMessage: ({ request: _request, url, ...rest }) => `${url.pathname} ${JSON.stringify(rest)}` });
    expect(await (await gate(input('api', '/api/x', undefined, '/api/:name')))!.json()).toEqual({ error: '/api/x {"kind":"api","route":"/api/:name","params":{}}' });
  });

  test('a throwing blockedMessage callback falls back to the default', async () => {
    installConfig();
    const { gate } = makeRuntime({
      blockedMessage: () => {
        throw new Error('boom');
      },
    });
    expect(await (await gate(input('api', '/api/x')))!.json()).toMatchObject({ error: 'Browser verification required' });
  });

  test('a custom cookieName is the one checked for clearance', async () => {
    installConfig();
    const { gate } = makeRuntime({ cookieName: 'my-clearance' });
    const token = mintClearanceToken(8);
    expect(await gate(input('page', '/', `my-clearance=${token}`))).toBeUndefined();
    // The same clearance under the default name no longer counts.
    expect(await gate(input('page', '/', `${PROTECTION_CLEARANCE_COOKIE}=${token}`))).toBeDefined();
  });

  test('renders the built-in interstitial by default and a custom protection.page when set', async () => {
    installConfig();
    renderedPaths.length = 0;
    await makeRuntime().gate(input('page', '/'));
    expect(renderedPaths[0]).toContain('ProtectionShell.svelte');
    renderedPaths.length = 0;
    await makeRuntime({ page: './src/MyShell.svelte' }).gate(input('page', '/'));
    expect(renderedPaths[0]).toBe('./src/MyShell.svelte');
  });

  test('verifyUrl follows the trailingSlash policy', () => {
    expect(makeRuntime({}).verifyUrl).toBe('/_mochi/protection/verify');
    expect(makeRuntime({}, 'always').verifyUrl).toBe('/_mochi/protection/verify/');
    expect(makeRuntime({}, 'never').verifyUrl).toBe('/_mochi/protection/verify');
  });
});
