import { always, eventually, now } from '@antithesishq/bombadil';
import { actions, extract } from '@antithesishq/bombadil/browser';
import { exploreWithin } from './lib/explore.ts';
import { siteDefaults } from './lib/site.ts';

export const explore = exploreWithin((pathname) => pathname.startsWith('/demos/captcha/'));

const defaults = siteDefaults();
export const onlyExpectedHttpErrors = defaults.onlyExpectedHttpErrors;
export const onlyExpectedConsoleErrors = defaults.onlyExpectedConsoleErrors;
export const onlyExpectedExceptions = defaults.onlyExpectedExceptions;

const isFilled = (document: Document, name: string) => Boolean(document.querySelector<HTMLInputElement>(`input[name="${name}"]`)?.value);

// Bombadil rejects a drag that starts or ends outside the viewport.
const inViewport = (box: DOMRect | undefined, window: Window) =>
  box !== undefined && box.top >= 0 && box.left >= 0 && box.bottom <= window.innerHeight && box.right <= window.innerWidth;

const captcha = extract(({ document, window }) => {
  const root = document.querySelector('.captcha');
  if (!root) {
    return null;
  }
  const handle = root.querySelector('[role="slider"]');
  const track = root.querySelector('.track')?.getBoundingClientRect();
  const box = handle?.getBoundingClientRect();
  return {
    document: window.performance.timeOrigin,
    solved: root.classList.contains('solved'),
    verified: root.classList.contains('verified'),
    errored: root.classList.contains('errored'),
    token: isFilled(document, 'captcha_token'),
    proof: isFilled(document, 'captcha_pow'),
    value: Number(handle?.getAttribute('aria-valuenow') ?? 0),
    focused: handle !== null && document.activeElement === handle,
    trackLeft: track?.left ?? 0,
    trackRight: track?.right ?? 0,
    handle: box ? { x: box.x + box.width / 2, y: box.y + box.height / 2, left: box.left, right: box.right } : null,
    reachable: inViewport(box, window),
    viewportRight: window.innerWidth - 1,
  };
});

const ARROW_RIGHT = 39;
const ARROW_LEFT = 37;

export const slide = actions(() => {
  const c = captcha.current;
  if (!c?.handle || !c.reachable || c.solved) {
    return [];
  }
  const { x, y } = c.handle;
  const end = Math.min(c.trackRight + 20, c.viewportRight);
  // Short of the end as often as past it, so abandoned slides get exercised as well as completed ones.
  return [
    { MouseDrag: { from: { x, y }, to: { x: end, y }, steps: [2, 20], delayMillis: [0, 15] } },
    { MouseDrag: { from: { x, y }, to: { x: (x + end) / 2, y }, steps: [2, 10], delayMillis: [0, 15] } },
  ];
});

export const nudge = actions(() => (captcha.current?.focused ? [{ PressKey: { code: ARROW_RIGHT } }, { PressKey: { code: ARROW_LEFT } }] : []));

export const resize = actions(() => [{ SetViewport: { width: [320, 1200], height: 768 } }]);

export const fieldsFollowVerified = always(() => {
  const c = captcha.current;
  return !c || (c.token === c.verified && c.proof === c.verified);
});

export const handleStaysOnTrack = always(() => {
  const c = captcha.current;
  if (!c?.handle) {
    return true;
  }
  const inside = c.handle.left >= c.trackLeft - 1 && c.handle.right <= c.trackRight + 1;
  const parked = !c.solved || c.trackRight - c.handle.right <= 3;
  return c.value >= 0 && c.value <= 100 && inside && parked;
});

// A bound can only be missed inside one run, so this target runs for longer than it (see `runTime` in src/targets.ts).
export const solvedCaptchaSettles = always(() => {
  const document = captcha.current?.document;
  return now(() => Boolean(captcha.current?.solved) && !captcha.current?.verified).implies(
    eventually(() => captcha.current?.document !== document || Boolean(captcha.current?.verified) || Boolean(captcha.current?.errored)).within(45, 'seconds'),
  );
});
