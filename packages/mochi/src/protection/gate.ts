import type { Server } from 'bun';
import type { RegistryCore, RenderResult } from '../runtime/registryCore';
import { mintCaptcha } from '../captcha/captcha';
import { getCaptchaRuntime } from '../captcha/config';
import { PROTECTION_CHECK_PARAM, PROTECTION_COOKIE_LOST_STATUS } from '../captcha/pow';
import { requestContext, type MochiRequestContext } from '../runtime/requestContext';
import { finalizeCookieHeaders, type MochiCookieJar } from '../runtime/cookies';
import { getClientAddress, type MochiProxyOptions } from '../runtime/proxy';
import { isWarmupRequest } from '../runtime/warmup';
import type { TrailingSlashPolicy } from '../runtime/trailingSlash';
import { extractParams } from '../utils';
import { logger } from '../utils/log';
import { hasValidClearance } from './clearance';
import { PROTECTION_SHELL_COMPONENT } from './config';
import type { MochiProtectionContext, MochiProtectionKind, ResolvedProtectionOptions } from './types';

export interface ProtectionGateInput {
  request: Request;
  url: URL;
  route: string | null;
  kind: MochiProtectionKind;
  cookies: MochiCookieJar;
  server: Server<undefined>;
}

/** Returns the blocked response, or undefined to let the request through. */
export type ProtectionGate = (input: ProtectionGateInput) => Promise<Response | undefined>;

export interface ProtectionRuntime {
  gate: ProtectionGate;
  /** Slashless base path; the verify route registers both slash variants off it. */
  verifyPath: string;
  /** The variant canonical under the app's trailingSlash policy — what the widget POSTs to, skipping the 308 hop. */
  verifyUrl: string;
  options: ResolvedProtectionOptions;
}

const BLOCKED_MESSAGE = 'Browser verification required';

export function createProtectionRuntime(deps: {
  options: ResolvedProtectionOptions;
  registry: RegistryCore;
  renderShell: (result: RenderResult) => string;
  assetPrefix: string;
  newRequestId: (req: Request) => string;
  proxy: MochiProxyOptions | undefined;
  trailingSlashPolicy: TrailingSlashPolicy | undefined;
}): ProtectionRuntime {
  const { options, registry, renderShell, newRequestId, proxy } = deps;
  const pagePath = options.page ?? PROTECTION_SHELL_COMPONENT;
  const verifyPath = `${deps.assetPrefix}/protection/verify`;
  const verifyUrl = deps.trailingSlashPolicy === 'always' ? `${verifyPath}/` : verifyPath;

  // Logged once, not per request: a protect() that throws does so on every hit.
  let protectThrewLogged = false;
  const isProtected = (ctx: MochiProtectionContext): boolean => {
    if (!options.protect) {
      return true;
    }
    try {
      return options.protect(ctx);
    } catch (err) {
      if (!protectThrewLogged) {
        protectThrewLogged = true;
        logger.error('protection.protect threw — failing closed (every request treated as protected):', err);
      }
      return true;
    }
  };

  let messageThrewLogged = false;
  const blockedMessageFor = (ctx: MochiProtectionContext): string => {
    if (typeof options.blockedMessage === 'string') {
      return options.blockedMessage;
    }
    if (typeof options.blockedMessage === 'function') {
      try {
        return options.blockedMessage(ctx);
      } catch (err) {
        if (!messageThrewLogged) {
          messageThrewLogged = true;
          logger.error('protection.blockedMessage threw — falling back to the default message:', err);
        }
      }
    }
    return BLOCKED_MESSAGE;
  };

  const interstitialResponse = async (input: ProtectionGateInput): Promise<Response> => {
    const minted = mintCaptcha({ bits: options.bits });
    // A minimal ambient context, like the error responder's: the interstitial renders outside any
    // route handler, and its hydratable island needs `ctx.islandProps` to exist.
    const ctx: MochiRequestContext = {
      requestId: newRequestId(input.request),
      request: input.request,
      url: input.url,
      route: input.route,
      params: extractParams(input.request),
      locals: {},
      isWarmup: false,
      cookies: input.cookies,
      islandProps: new Map(),
      getClientAddress: () => getClientAddress(input.request, input.server.requestIP(input.request)?.address ?? null, proxy),
    };
    let html: string;
    try {
      const result = await requestContext.run(ctx, () =>
        registry.renderComponent(pagePath, {
          token: minted.token,
          bits: minted.bits,
          solveBudgetMs: minted.solveBudgetMs,
          verifyUrl,
          maxAttempts: options.maxAttempts,
          mode: options.mode,
          tokenMaxAgeMs: getCaptchaRuntime().options.maxAgeMs,
        }),
      );
      html = renderShell(result);
    } catch (renderErr) {
      logger.error('protection interstitial failed to render:', renderErr);
      return new Response(`[mochi] 403: ${BLOCKED_MESSAGE}\n\nThe verification page also failed to render.\nCheck the server logs.`, {
        status: 403,
        headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
      });
    }
    return new Response(html, {
      status: 403,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
    });
  };

  const blockedResponse = (input: ProtectionGateInput, ctx: MochiProtectionContext): Promise<Response> | Response => {
    // Only navigations get the interstitial: solving it ends in a reload, and reloading a POST result
    // re-submits the form (or loses it behind a resubmission prompt) — a JSON 403 fails cleanly instead.
    const method = input.request.method;
    if ((input.kind === 'page' || input.kind === 'fallback') && (method === 'GET' || method === 'HEAD')) {
      return interstitialResponse(input);
    }
    if (input.kind === 'api' || input.kind === 'page' || input.kind === 'fallback') {
      return Response.json({ error: blockedMessageFor(ctx) }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    }
    return new Response(blockedMessageFor(ctx), { status: 403, headers: { 'Cache-Control': 'no-store' } });
  };

  let secureOverHttpLogged = false;
  const checkResponse = ({ cookies, request, url }: ProtectionGateInput): Response => {
    const lost = !cookies.has(options.cookieName);
    if (lost && !secureOverHttpLogged && url.protocol === 'https:' && request.headers.get('referer')?.startsWith('http:')) {
      secureOverHttpLogged = true;
      logger.warn(
        `Protection: a visitor opened ${url.pathname} over http://, but your \`proxy\` option says the site is ${url.origin}. That makes the clearance cookie Secure, browsers drop a Secure cookie on an http:// page, and the visitor cannot get in. Open the site over https://, or set \`proxy.origin\` to the address you really use.`,
      );
    }
    return new Response(null, { status: lost ? PROTECTION_COOKIE_LOST_STATUS : 204, headers: { 'Cache-Control': 'no-store' } });
  };

  const gate: ProtectionGate = async (input) => {
    if (isWarmupRequest(input.request)) {
      return undefined;
    }
    const { kind, url, route, request } = input;
    // HEAD only, because a GET that shows no page would tell another website, which can open it, that this visitor passed the check.
    const isCheck = request.method === 'HEAD' && url.searchParams.has(PROTECTION_CHECK_PARAM);
    // Before protect(), which could pass this fetch() and still block the page load it stands for.
    if (isCheck && (kind === 'page' || kind === 'fallback')) {
      return checkResponse(input);
    }
    // The cast ties `kind` to its params, which TypeScript cannot follow through `input`.
    const ctx = { kind, route, params: extractParams(request), url, request } as MochiProtectionContext;
    if (!isProtected(ctx)) {
      return undefined;
    }
    // Reading through the jar marks it accessed, so finalizeCookieHeaders varies
    // this and every cleared response on Cookie — shared caches stay honest.
    if (hasValidClearance(input.cookies.get(options.cookieName), options.maxAgeMs, options.bits, options.mode)) {
      return undefined;
    }
    return finalizeCookieHeaders(await blockedResponse(input, ctx), input.cookies);
  };

  return { gate, verifyPath, verifyUrl, options };
}
