<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { Attachment } from 'svelte/attachments';
  import { logger, isDev } from 'mochi-framework';
  import { CAPTCHA_STEPS, DEFAULT_CAPTCHA_SOLVE_BUDGET_MS, CAPTCHA_SOLVE_SLICE_MS, chainInput, sha256Hex, solvePowSlice } from './pow';

  const PROGRESS_AFTER_MS = 2000;
  const PROGRESS_INTERVAL_MS = 1000;

  let {
    token = '',
    bits = 16,
    solveBudgetMs = DEFAULT_CAPTCHA_SOLVE_BUDGET_MS,
    emoji = '🧩',
    label = 'Slide to verify',
    verifyingLabel = 'Verifying…',
    verifiedLabel = 'Verified — thanks!',
    errorLabel = 'Verification failed — tap to try again',
    noscriptLabel = 'JavaScript is required to complete this captcha.',
    verified = $bindable(false),
    onslide,
    onsolve,
    onfail,
  }: {
    token?: string;
    bits?: number;
    solveBudgetMs?: number;
    emoji?: string;
    label?: string;
    verifyingLabel?: string;
    verifiedLabel?: string;
    errorLabel?: string;
    noscriptLabel?: string;
    verified?: boolean;
    // Internal, for MochiCaptchaAuto's slide mode: forms read the hidden inputs instead.
    onslide?: () => void;
    onsolve?: (powNonce: string) => void;
    onfail?: () => void;
  } = $props();

  let solved = $state(false);
  let powNonce = $state<string | null>(null);
  let error = $state<string | null>(null);
  // A configuration mistake can't be retried into working, so it gets no retry
  // affordance.
  let errorRetryable = $state(false);

  // null means "not showing". Published on an interval rather than per slice:
  // it sits in an aria-live region and slices land every few milliseconds.
  let progressAttempts = $state<number | null>(null);

  // A misconfiguration is for the developer, not the visitor: shown in dev,
  // and in production degraded to the same blank spacer as a captcha that never
  // hydrated, with the cause left in the console by `failWith`.
  const suppressed = $derived(error !== null && !errorRetryable && !isDev);

  // The slider, hash chain, and proof-of-work all run client-side, so until mount the render is a blank spacer the size
  // of the track: an unhydrated captcha degrades to empty space rather than a dead slider, and the widget replacing it
  // costs no layout shift. `onMount` is client-only, so SSR and initial hydration both produce the spacer and the swap
  // lands as a post-hydration update.
  let mounted = $state(false);
  onMount(() => {
    mounted = true;
    // At mount, not when the chain completes: a widget wired up wrong should say
    // so before the visitor drags anything.
    validateProps();
    // Teardown hangs off onMount rather than onDestroy, the one lifecycle hook
    // that also fires during SSR: nothing this cancels can exist on the server.
    return cancelSolve;
  });

  // The PoW challenge is a hash chain advanced one link per slider step, each crossing emitting
  // chain = sha256(`${chain}:step${i}`). The final link is the PoW input, so the answer is derivable only by running the
  // slide progression, and the token is minted once at SSR for the island's lifetime.
  // svelte-ignore state_referenced_locally
  let chain = token;
  let claimedSteps = 0;

  // Bumped on teardown and on retry. Every scheduled slice checks it before
  // touching state, so a stale solve can neither write to a live widget nor —
  // the failure this replaces — leave a live one stranded on "Verifying…".
  let generation = 0;
  let solveTimer: ReturnType<typeof setTimeout> | null = null;

  // Where the nonce search resumes after a retry. The token never changes, so
  // the search is deterministic — restarting at 0 would replay the attempts that
  // just failed and an exhausted budget could never resolve itself.
  let powResumeFrom = 0;

  const causeOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

  function cancelSolve() {
    generation++;
    if (solveTimer !== null) {
      clearTimeout(solveTimer);
      solveTimer = null;
    }
  }

  // The one way this widget is allowed to stop working: every path that could strand it lands here, so a failure is
  // never a permanent "Verifying…" with nothing in the console. `retryable` is false only for a misconfiguration.
  function failWith(detail: string, retryable = true) {
    cancelSolve();
    error = detail;
    errorRetryable = retryable;
    solved = false;
    powNonce = null;
    progressAttempts = null;
    // Swapping in the error UI removes the handle, so the pointerup that would
    // have released the drag never arrives. Without this the retried slider
    // ignores every subsequent pointerdown — observed in the browser.
    activePointer = null;
    // `error` level, so it survives the production default of `warn`.
    logger.error(`captcha: ${detail}`);
    onfail?.();
  }

  /** Mirrors the server's own bounds in `resolveCaptchaOptions` — keep in step. */
  function validateProps(): boolean {
    if (!token) {
      failWith('No token — spread the result of mintCaptcha() onto <MochiCaptcha />', false);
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
    return true;
  }

  function retry() {
    cancelSolve();
    chain = token;
    claimedSteps = 0;
    progressAttempts = null;
    activePointer = null;
    offset = 0;
    solved = false;
    powNonce = null;
    error = null;
    errorRetryable = false;
    // `powResumeFrom` deliberately survives: see its declaration.
  }

  function emitSteps() {
    if (maxOffset <= 0 || error !== null) {
      return;
    }
    const target = solved ? CAPTCHA_STEPS : Math.min(Math.floor((offset / maxOffset) * CAPTCHA_STEPS), CAPTCHA_STEPS);
    try {
      while (claimedSteps < target) {
        const step = ++claimedSteps;
        chain = sha256Hex(chainInput(chain, step));
        // Logged through the framework logger, so it is level-gated: visible at
        // `log` level (the dev default) and silent in production.
        logger.log(`captcha: link ${step}/${CAPTCHA_STEPS} minted — ${chain.slice(0, 16)}…`);
      }
    } catch (e) {
      failWith(`Hash chain failed at link ${claimedSteps}/${CAPTCHA_STEPS} — ${causeOf(e)}`);
      return;
    }
    if (claimedSteps === CAPTCHA_STEPS && powNonce === null && solveTimer === null) {
      startSolve(chain);
    }
  }

  function startSolve(challenge: string) {
    logger.log(`captcha: chain complete, solving ${bits}-bit proof-of-work over ${challenge.slice(0, 16)}…`);
    onslide?.();

    const mine = generation;
    const startedAt = Date.now();
    // Active solve time, not wall clock: a backgrounded mobile tab stops
    // scheduling slices, and it must not be charged for time it never got.
    let spentMs = 0;
    let publishedMs = 0;
    let nonce = powResumeFrom;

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
        powNonce = result.nonce;
        progressAttempts = null;
        logger.log(`captcha: solved in ${Date.now() - startedAt}ms — nonce ${result.nonce} after ${Number(result.nonce) + 1} attempts`);
        onsolve?.(result.nonce);
        return;
      }
      nonce = result.next;
      powResumeFrom = nonce;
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

  $effect(() => {
    verified = solved && powNonce !== null;
  });

  const HANDLE = 44;
  let maxOffset = $state(0);
  let offset = $state(0);
  // The id of the pointer that owns the drag. A touch device can deliver a
  // second pointerdown mid-drag (a stray finger, a palm); without this it would
  // reseat pointerStart and jump the handle backwards.
  let activePointer: number | null = null;
  let pointerStart = 0;
  let offsetStart = 0;

  // ResizeObserver fires once on observe, so this also seeds the initial measure.
  const measureTrack: Attachment<HTMLDivElement> = (node) => {
    const observer = new ResizeObserver(() => {
      const measured = node.clientWidth - HANDLE;
      // The offset is in pixels of the old track, so without this a resize strands the handle short of the new end or outside it.
      untrack(() => {
        if (measured > 0) {
          offset = solved ? measured : maxOffset > 0 ? (offset / maxOffset) * measured : offset;
        }
      });
      maxOffset = measured;
    });
    observer.observe(node);
    return () => observer.disconnect();
  };

  function settle() {
    // maxOffset is 0 until the track is measured — never treat that as solved.
    if (maxOffset > 0 && offset >= maxOffset - 2) {
      solved = true;
      offset = maxOffset;
    }
  }

  function onPointerDown(e: PointerEvent) {
    if (solved || error !== null || activePointer !== null) {
      return;
    }
    activePointer = e.pointerId;
    pointerStart = e.clientX;
    offsetStart = offset;
    try {
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } catch {
      // Firefox throws InvalidPointerId if the pointer is already gone. Touch
      // pointers are implicitly captured anyway, so the drag still works —
      // what must not happen is this throwing out of the handler.
    }
  }

  function applyPointer(e: PointerEvent) {
    offset = Math.min(Math.max(offsetStart + e.clientX - pointerStart, 0), maxOffset);
  }

  function onPointerMove(e: PointerEvent) {
    if (activePointer !== e.pointerId || solved) {
      return;
    }
    applyPointer(e);
    settle();
    emitSteps();
  }

  function releasePointer(e: PointerEvent): boolean {
    if (activePointer !== e.pointerId) {
      return false;
    }
    activePointer = null;
    return true;
  }

  function onPointerUp(e: PointerEvent) {
    if (!releasePointer(e) || solved) {
      return;
    }
    // Moves coalesce, so the lift-off can sit past where the last one left us.
    // Applying its position is what rescues a finger lifting a pixel short of
    // the end — settling against the stale move offset decides nothing.
    applyPointer(e);
    settle();
    emitSteps();
    if (!solved) {
      offset = 0;
    }
  }

  // A cancelled gesture is one the visitor didn't complete, so unlike a lift-off
  // it must not settle into `solved`.
  function onPointerCancel(e: PointerEvent) {
    if (!releasePointer(e)) {
      return;
    }
    if (!solved) {
      offset = 0;
    }
  }

  function onKeyDown(e: KeyboardEvent) {
    if (solved || error !== null) {
      return;
    }
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      offset = Math.min(offset + maxOffset / 10, maxOffset);
      settle();
      emitSteps();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      offset = Math.max(offset - maxOffset / 10, 0);
    }
  }
</script>

{#if mounted && !suppressed}
  <div class="captcha" class:solved class:verified class:errored={error !== null}>
    {#if error !== null && errorRetryable}
      <!-- A real button rather than the slider in an error skin: tap, Enter and
           Space all reset the widget for free. The cause underneath is
           developer-facing, so it stays in dev. -->
      <button type="button" class="track error-box" onclick={retry}>
        <span class="captcha-hint" role="alert">
          {errorLabel}
          {#if isDev}<small>{error}</small>{/if}
        </span>
      </button>
    {:else if error !== null}
      <!-- Dev only (see `suppressed`): no retry affordance, because retrying
           reproduces a configuration mistake exactly. -->
      <div class="track error-box">
        <span class="captcha-hint" role="alert"><small>{error}</small></span>
      </div>
    {:else}
      <div class="track" {@attach measureTrack}>
        <div class="fill" style="width: {offset + HANDLE}px"></div>
        <div
          class="handle"
          style="transform: translateX({offset}px)"
          role="slider"
          tabindex={solved ? -1 : 0}
          aria-label={label}
          aria-valuemin="0"
          aria-valuemax="100"
          aria-valuenow={solved ? 100 : Math.round((offset / Math.max(maxOffset, 1)) * 100)}
          onpointerdown={onPointerDown}
          onpointermove={onPointerMove}
          onpointerup={onPointerUp}
          onpointercancel={onPointerCancel}
          onkeydown={onKeyDown}
        >
          {emoji}
        </div>
        <span class="captcha-hint" aria-live="polite">
          {#if verified}
            {verifiedLabel}
          {:else if solved}
            {verifyingLabel}
            <!-- Out of the live region: the state change is worth announcing,
                 a ticking number isn't. -->
            {#if progressAttempts !== null}<span aria-hidden="true">&nbsp;({progressAttempts.toLocaleString()} attempts)</span>{/if}
          {:else}
            {label}
          {/if}
        </span>
      </div>
    {/if}
  </div>
  <input type="hidden" name="captcha_token" value={verified ? token : ''} />
  <input type="hidden" name="captcha_pow" value={verified ? powNonce : ''} />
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
    border: 1px solid transparent;
    text-align: center;
    line-height: 1.2;
    font-size: 0.85rem;
    color: var(--mochi-captcha-hint-text, #6e756d);
  }

  .captcha .track {
    position: relative;
    height: 44px;
    border: 1px solid var(--mochi-captcha-border, #e8e4d8);
    border-radius: var(--mochi-captcha-radius, 999px);
    background: var(--mochi-captcha-track-bg, #faf8f1);
    overflow: hidden;
  }

  .captcha .fill {
    position: absolute;
    inset: 0 auto 0 0;
    background: var(--mochi-captcha-accent-soft, #e0ebe1);
    border-radius: var(--mochi-captcha-radius, 999px);
  }

  .captcha .handle {
    position: absolute;
    inset: 0 auto 0 0;
    width: 44px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 1.35rem;
    border-radius: var(--mochi-captcha-radius, 999px);
    background: var(--mochi-captcha-handle-bg, #fffdf8);
    border: 1px solid var(--mochi-captcha-accent, #4a7c59);
    color: var(--mochi-captcha-handle-text, var(--mochi-captcha-accent, #4a7c59));
    cursor: grab;
    touch-action: none;
    user-select: none;
    z-index: 1;
  }

  .captcha .handle:active {
    cursor: grabbing;
  }

  .captcha.solved .handle {
    cursor: default;
  }

  .captcha-hint {
    position: absolute;
    inset: 0;
    /* Keep the hint clear of the 44px handle at either end of the track. */
    padding: 0 48px;
    display: flex;
    align-items: center;
    justify-content: center;
    text-align: center;
    line-height: 1.2;
    font-size: 0.85rem;
    color: var(--mochi-captcha-hint-text, #6e756d);
    pointer-events: none;
  }

  .captcha.verified .captcha-hint {
    color: var(--mochi-captcha-accent-soft-text, #2f5b3f);
    font-weight: 600;
  }

  /* Grows past the track's 44px because the diagnostic is a second line, and
     centres within it when one line doesn't fill the 44px floor. */
  .captcha .error-box {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: auto;
    min-height: 44px;
    padding: 8px 12px;
    text-align: center;
    background: var(--mochi-captcha-error-bg, #fdf3f2);
    border-color: var(--mochi-captcha-error-border, #e9c9c4);
  }

  /* Only the retryable variant is a button, and it has to shed the UA styling
     for the .track rule above to land. */
  .captcha button.error-box {
    font: inherit;
    cursor: pointer;
  }

  .captcha .error-box .captcha-hint {
    position: static;
    padding: 0;
    flex-direction: column;
    gap: 2px;
  }

  .captcha.errored .captcha-hint {
    color: var(--mochi-captcha-error-text, #8a3324);
    font-weight: 600;
  }

  .captcha.errored .captcha-hint small {
    font-size: 0.75rem;
    font-weight: 400;
    opacity: 0.85;
  }
</style>
