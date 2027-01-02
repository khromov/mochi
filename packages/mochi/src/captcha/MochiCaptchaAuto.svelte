<script lang="ts">
  import { onMount } from 'svelte';
  import { logger, isDev } from 'mochi-framework';
  import type { MochiProtectionMode } from '../protection/types';
  import MochiCaptcha from './MochiCaptcha.svelte';
  import {
    CAPTCHA_STEPS,
    DEFAULT_CAPTCHA_SOLVE_BUDGET_MS,
    CAPTCHA_SOLVE_SLICE_MS,
    PROTECTION_CHECK_PARAM,
    PROTECTION_COOKIE_LOST_STATUS,
    PROTECTION_SLIDE_MIN_AGE_MS,
    chainInput,
    sha256Hex,
    solvePowSlice,
  } from './pow';

  const PROGRESS_AFTER_MS = 2000;
  const PROGRESS_INTERVAL_MS = 1000;
  const STALE_CHECK_INTERVAL_MS = 5000;
  const CHECK_TIMEOUT_MS = 5000;
  const RELOAD_GRACE_MS = 1000;
  const CLOCK_ROUNDING_MS = 100;

  let {
    token = '',
    bits = 16,
    solveBudgetMs = DEFAULT_CAPTCHA_SOLVE_BUDGET_MS,
    verifyUrl = '',
    maxAttempts = 5,
    mode = 'auto',
    tokenMaxAgeMs = Infinity,
    label = 'Slide to confirm',
    solvingLabel = 'Verifying your browser…',
    verifiedLabel = 'Verified — loading the page…',
    errorLabel = 'Verification failed',
    retryLabel = 'Try again',
    exhaustedLabel = "We couldn't verify your browser. Please try again later.",
    cookiesLabel = 'This site needs cookies to check your browser. Allow cookies for this site, then try again.',
    embeddedLabel = "This page can't check your browser inside another website. Open it in its own tab.",
    noscriptLabel = 'JavaScript is required to verify your browser.',
  }: {
    token?: string;
    bits?: number;
    solveBudgetMs?: number;
    verifyUrl?: string;
    maxAttempts?: number;
    mode?: MochiProtectionMode;
    tokenMaxAgeMs?: number;
    label?: string;
    solvingLabel?: string;
    verifiedLabel?: string;
    errorLabel?: string;
    retryLabel?: string;
    exhaustedLabel?: string;
    cookiesLabel?: string;
    embeddedLabel?: string;
    noscriptLabel?: string;
  } = $props();

  let phase = $state<'idle' | 'solving' | 'submitting' | 'verified' | 'error' | 'exhausted' | 'cookies'>('solving');
  let error = $state<string | null>(null);
  // A configuration mistake can't be retried into working, so it gets no retry
  // affordance.
  let errorRetryable = $state(false);
  let progressAttempts = $state<number | null>(null);

  // Same degradation as MochiCaptcha: a misconfiguration is for the developer,
  // shown in dev and collapsed to the unhydrated spacer in production.
  const suppressed = $derived(phase === 'error' && !errorRetryable && !isDev);

  let mounted = $state(false);
  let generation = 0;
  let solveTimer: ReturnType<typeof setTimeout> | null = null;

  const causeOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  // Attempts survive the reload each retry performs, so the count has to live outside the
  // document; sessionStorage scopes it to the tab and forgets it when the tab closes.
  const ATTEMPTS_KEY = 'mochi-protection-attempts';
  const RELOADED_AT_KEY = 'mochi-protection-reloaded-at';
  function readStored(key: string): number {
    try {
      return Number(sessionStorage.getItem(key)) || 0;
    } catch {
      return 0;
    }
  }
  function writeStored(key: string, value: number) {
    try {
      if (value <= 0) {
        sessionStorage.removeItem(key);
      } else {
        sessionStorage.setItem(key, String(value));
      }
    } catch {
      // Storage unavailable (privacy mode) — the visitor just keeps the retry affordance.
    }
  }

  const readAttempts = () => readStored(ATTEMPTS_KEY);

  const isReload = () => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.type === 'reload';

  // Only the next interstitial can tell whether a reload worked: if it did, the failures before it are forgiven.
  function lastReloadFailed(): boolean {
    const reloadedAt = readStored(RELOADED_AT_KEY);
    if (reloadedAt === 0) {
      return false;
    }
    writeStored(RELOADED_AT_KEY, 0);
    const navigatedAfterMs = Date.now() - performance.now() - reloadedAt;
    if (navigatedAfterMs > -CLOCK_ROUNDING_MS && navigatedAfterMs < RELOAD_GRACE_MS) {
      return true;
    }
    writeStored(ATTEMPTS_KEY, 0);
    return false;
  }

  function cancelSolve() {
    generation++;
    if (solveTimer !== null) {
      clearTimeout(solveTimer);
      solveTimer = null;
    }
  }

  function countFailure() {
    const attempts = readAttempts() + 1;
    writeStored(ATTEMPTS_KEY, attempts);
    if (attempts >= maxAttempts) {
      phase = 'exhausted';
    }
  }

  function failWith(detail: string, retryable = true) {
    cancelSolve();
    phase = 'error';
    error = detail;
    errorRetryable = retryable;
    progressAttempts = null;
    logger.error(`captcha: ${detail}`);
    if (retryable) {
      countFailure();
    }
  }

  /** Mirrors the server's own bounds in `resolveCaptchaOptions` — keep in step. */
  function validateProps(): boolean {
    if (!token) {
      failWith('No token — spread a minted captcha onto <MochiCaptchaAuto />', false);
      return false;
    }
    if (!verifyUrl) {
      failWith('No verifyUrl — <MochiCaptchaAuto /> needs the endpoint to submit the solution to', false);
      return false;
    }
    if (!Number.isInteger(bits) || bits < 1 || bits > 32) {
      failWith(`Bits must be an integer between 1 and 32, got ${bits}`, false);
      return false;
    }
    if (!Number.isFinite(solveBudgetMs) || solveBudgetMs <= 0) {
      failWith(`Solve budget must be a positive finite number of milliseconds, got ${solveBudgetMs}`, false);
      return false;
    }
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
      failWith(`Max attempts must be a positive integer, got ${maxAttempts}`, false);
      return false;
    }
    return true;
  }

  onMount(() => {
    mounted = true;
    if (lastReloadFailed()) {
      failWith('Verified, but the page is still blocked after the reload — do all instances use the same MOCHI_KEY?');
    } else if (readAttempts() >= maxAttempts) {
      phase = 'exhausted';
    } else if (validateProps()) {
      if (mode === 'slide') {
        awaitSlide();
      } else {
        startSolve();
      }
    }
    return cancelSolve;
  });

  let staleAt = Infinity;
  let minAgeReached: Promise<void> | undefined;

  function awaitSlide() {
    phase = 'idle';
    staleAt = Date.now() + tokenMaxAgeMs;
    // Past the server's floor, and further after each refusal, because the verifying instance's clock may run behind.
    const holdMs = PROTECTION_SLIDE_MIN_AGE_MS * (readAttempts() + 2);
    minAgeReached = new Promise((resolve) => setTimeout(resolve, holdMs));
  }

  // Swaps an expired token for a new one before the visitor slides, instead of having the server refuse it after.
  function reloadIfStale() {
    if (Date.now() >= staleAt && !document.hidden && navigator.onLine) {
      location.reload();
    }
  }

  $effect(() => {
    if (phase !== 'idle') {
      return;
    }
    const timer = setInterval(reloadIfStale, STALE_CHECK_INTERVAL_MS);
    document.addEventListener('visibilitychange', reloadIfStale);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', reloadIfStale);
    };
  });

  async function submitSlide(powNonce: string) {
    phase = 'submitting';
    const mine = generation;
    await minAgeReached;
    if (generation === mine) {
      await submit(powNonce, mine);
    }
  }

  function onSlideFail() {
    phase = 'idle';
    countFailure();
  }

  // The retry reloads rather than resuming: the failed token may be consumed or
  // expired server-side, and a fresh document carries a fresh challenge.
  function retry() {
    location.reload();
  }

  function startSolve() {
    // The visitor slides nothing here, so the whole chain is walked up front —
    // the server only cares that the progression actually ran.
    let challenge = token;
    try {
      for (let step = 1; step <= CAPTCHA_STEPS; step++) {
        challenge = sha256Hex(chainInput(challenge, step));
      }
    } catch (e) {
      failWith(`Hash chain failed — ${causeOf(e)}`);
      return;
    }
    logger.log(`captcha: chain complete, solving ${bits}-bit proof-of-work over ${challenge.slice(0, 16)}…`);

    const mine = generation;
    const startedAt = Date.now();
    // Active solve time, not wall clock: a backgrounded tab stops scheduling
    // slices and must not be charged for time it never got.
    let spentMs = 0;
    let publishedMs = 0;
    let nonce = 0;

    const step = () => {
      solveTimer = null;
      if (generation !== mine) {
        return;
      }
      const sliceStart = Date.now();
      let result;
      try {
        result = solvePowSlice(challenge, bits, nonce, CAPTCHA_SOLVE_SLICE_MS);
      } catch (e) {
        failWith(`Proof-of-work failed after ${nonce} attempts — ${causeOf(e)}`);
        return;
      }
      spentMs += Date.now() - sliceStart;

      if ('nonce' in result) {
        progressAttempts = null;
        logger.log(`captcha: solved in ${Date.now() - startedAt}ms — nonce ${result.nonce} after ${Number(result.nonce) + 1} attempts`);
        void submit(result.nonce, mine);
        return;
      }
      nonce = result.next;
      if (spentMs >= solveBudgetMs) {
        failWith(`Proof-of-work gave up after ${Math.round(spentMs / 1000)}s and ${nonce} attempts at ${bits} bits`);
        return;
      }
      if (spentMs >= PROGRESS_AFTER_MS && spentMs - publishedMs >= PROGRESS_INTERVAL_MS) {
        publishedMs = spentMs;
        progressAttempts = nonce;
      }
      solveTimer = setTimeout(step);
    };

    solveTimer = setTimeout(step);
  }

  async function submit(powNonce: string, mine: number) {
    phase = 'submitting';
    const body = new FormData();
    body.set('captcha_token', token);
    body.set('captcha_pow', powNonce);
    let res: Response;
    try {
      res = await fetch(verifyUrl, { method: 'POST', body });
    } catch (e) {
      if (generation === mine) {
        failWith(`Could not reach the verification endpoint — ${causeOf(e)}`);
      }
      return;
    }
    if (generation !== mine) {
      return;
    }
    if (!res.ok) {
      const detail = await res
        .json()
        .then((data: { error?: string }) => data.error)
        .catch(() => undefined);
      failWith(detail ?? `Verification endpoint answered ${res.status}`);
      return;
    }
    await reloadUnlessCookieLost(mine);
  }

  // Asks at this page's own URL, because a proxy can drop the cookie on some paths and keep it on others.
  async function reloadUnlessCookieLost(mine: number) {
    const url = `${location.origin}${location.pathname}?${PROTECTION_CHECK_PARAM}`;
    // Browsers from before late 2022 may lack AbortSignal.timeout, and a check without a time limit beats a visitor stuck on an uncaught error.
    const status = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout?.(CHECK_TIMEOUT_MS) }).then(
      (res) => res.status,
      () => null,
    );
    if (generation !== mine) {
      return;
    }
    if (status === PROTECTION_COOKIE_LOST_STATUS) {
      phase = 'cookies';
      logger.error('captcha: verified, but the clearance cookie did not come back — the browser or a proxy dropped it');
      return;
    }
    writeStored(RELOADED_AT_KEY, Date.now());
    // Without storage the next page cannot notice that this reload failed, so a page that is a reload itself waits for a click.
    if (readStored(RELOADED_AT_KEY) === 0 && isReload()) {
      failWith('Verified, but this browser has no storage to notice a reload loop');
      return;
    }
    phase = 'verified';
    location.reload();
  }
</script>

{#if mounted && !suppressed}
  <div class="captcha-auto" data-phase={phase} class:errored={phase === 'error' || phase === 'exhausted' || phase === 'cookies'}>
    {#if phase === 'exhausted'}
      <div class="box error-box">
        <span class="status" role="alert">{exhaustedLabel}</span>
      </div>
    {:else if phase === 'cookies'}
      <!-- Around the control: an alert inside it leaves the control without an accessible name. -->
      <div role="alert">
        {#if window.self === window.top}
          <button type="button" class="box error-box" onclick={retry}>
            <span class="status">
              {cookiesLabel}
              <u>{retryLabel}</u>
            </span>
          </button>
        {:else}
          <a class="box error-box" href={location.href} target="_blank">
            <span class="status">{embeddedLabel}</span>
          </a>
        {/if}
      </div>
    {:else if phase === 'error' && errorRetryable}
      <button type="button" class="box error-box" onclick={retry}>
        <span class="status" role="alert">
          {errorLabel} — {retryLabel}
          {#if isDev}<small>{error}</small>{/if}
        </span>
      </button>
    {:else if phase === 'error'}
      <!-- Dev only (see `suppressed`): no retry affordance, because retrying
           reproduces a configuration mistake exactly. -->
      <div class="box error-box">
        <span class="status" role="alert"><small>{error}</small></span>
      </div>
    {:else if mode === 'slide'}
      <MochiCaptcha
        {token}
        {bits}
        {solveBudgetMs}
        {label}
        verifyingLabel={solvingLabel}
        verifiedLabel={phase === 'verified' ? verifiedLabel : solvingLabel}
        errorLabel="{errorLabel} — {retryLabel}"
        onslide={() => (phase = 'solving')}
        onsolve={submitSlide}
        onfail={onSlideFail}
      />
    {:else}
      <div class="box">
        <span class="spinner" class:done={phase === 'verified'} aria-hidden="true"></span>
        <span class="status" aria-live="polite">
          {phase === 'verified' ? verifiedLabel : solvingLabel}
          <!-- Out of the live region: the state change is worth announcing,
               a ticking number isn't. -->
          {#if progressAttempts !== null}<span aria-hidden="true">&nbsp;({progressAttempts.toLocaleString()} attempts)</span>{/if}
        </span>
      </div>
    {/if}
  </div>
{:else}
  <div class="captcha-placeholder">
    <noscript>{noscriptLabel}</noscript>
  </div>
{/if}

<style>
  .captcha-placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    min-height: 44px;
    text-align: center;
    line-height: 1.2;
    font-size: 0.85rem;
    color: var(--mochi-captcha-hint-text, #6e756d);
  }

  .captcha-auto .box {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    min-height: 44px;
    padding: 8px 16px;
    border: 1px solid var(--mochi-captcha-border, #e8e4d8);
    border-radius: var(--mochi-captcha-radius, 999px);
    background: var(--mochi-captcha-track-bg, #faf8f1);
  }

  .captcha-auto .spinner {
    width: 16px;
    height: 16px;
    flex: none;
    border-radius: 50%;
    border: 2px solid var(--mochi-captcha-accent-soft, #e0ebe1);
    border-top-color: var(--mochi-captcha-accent, #4a7c59);
    animation: mochi-captcha-spin 0.8s linear infinite;
  }

  .captcha-auto .spinner.done {
    animation: none;
    border-color: var(--mochi-captcha-accent, #4a7c59);
  }

  @keyframes mochi-captcha-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .captcha-auto .spinner {
      animation-duration: 2.4s;
    }
  }

  .captcha-auto .status {
    text-align: center;
    line-height: 1.2;
    font-size: 0.85rem;
    color: var(--mochi-captcha-hint-text, #6e756d);
  }

  .captcha-auto .error-box {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: auto;
    min-height: 44px;
    padding: 8px 12px;
    text-align: center;
    background: var(--mochi-captcha-error-bg, #fdf3f2);
    border: 1px solid var(--mochi-captcha-error-border, #e9c9c4);
    border-radius: var(--mochi-captcha-radius, 999px);
  }

  .captcha-auto button.error-box {
    font: inherit;
    cursor: pointer;
  }

  .captcha-auto a.error-box {
    color: var(--mochi-captcha-error-text, #8a3324);
  }

  .captcha-auto .error-box .status {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .captcha-auto.errored .status {
    color: var(--mochi-captcha-error-text, #8a3324);
    font-weight: 600;
  }

  .captcha-auto.errored .status small {
    font-size: 0.75rem;
    font-weight: 400;
    opacity: 0.85;
  }
</style>
