import { tolerantDefaults, type Expected } from './tolerant.ts';

/**
 * What packages/site does on purpose. Every spec that runs against the site shares this list, because a click lands on
 * whatever is under the pointer by the time it arrives, so a run scoped to one demo still strays onto others now and then.
 * Each entry is a check no longer made on that page, so it names the demo code that makes it correct.
 */
const SITE_EXPECTED: Expected[] = [
  // It answers 403 with its interstitial until the proof-of-work passes, and a reset within a second of that reads to the loop guard as a reload that failed.
  { path: /^\/demos\/protection\/$/, status: [403], console: [/still blocked after the reload/] },
  // The error demo's links lead to routes that throw `error(404)` and `error(500)`.
  { path: /^\/demos\/error\/(404|500)\/$/, status: [404, 500] },
  // `ThrowOnClient` throws while hydrating, and the island logs the failure it then shows a stub for.
  { path: /^\/demos\/error-boundaries\/$/, console: [/Client throw from/] },
  // Its actions return `fail()` and throw, which `enhance` logs and a plain submit renders as the page's status.
  { path: /^\/demos\/form-errors\/$/, status: [400, 500], console: [/enhance:/] },
  // A blank query passes the input's `required` check as whitespace, and the plain form re-renders with the action's 400.
  { path: /^\/demos\/form-cancel\/$/, status: [400] },
  // The submit button stays enabled so an unsolved captcha can be sent, and a submit before hydration re-renders with the 400.
  { path: /^\/demos\/captcha\/$/, status: [400] },
];

/** Pages whose islands fail on purpose: error-boundaries throws in each render phase, island-depth nests one that always throws. */
export const SITE_EXPECTED_ISLAND_FAILURES = /^\/demos\/(error-boundaries|island-depth)\/$/;

export const siteDefaults = () => tolerantDefaults(SITE_EXPECTED);
