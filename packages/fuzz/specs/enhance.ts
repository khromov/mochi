import { always, eventually, next, now } from '@antithesishq/bombadil';
import { actions, extract, weighted } from '@antithesishq/bombadil/browser';
import { exploreWithin } from './lib/explore.ts';
import { siteDefaults } from './lib/site.ts';

const defaults = siteDefaults();
export const onlyExpectedHttpErrors = defaults.onlyExpectedHttpErrors;
export const onlyExpectedConsoleErrors = defaults.onlyExpectedConsoleErrors;
export const onlyExpectedExceptions = defaults.onlyExpectedExceptions;

// The action sleeps 3 s and the abort demo gives up after 1.5 s, so this leaves room for a loaded machine.
const PENDING_SECONDS = 10;

const forms = extract(({ document, window }) => ({
  document: window.performance.timeOrigin,
  blocks: [...document.querySelectorAll('mochi-hydratable-island .demo-block')].map((block) => ({
    pending: block.querySelector('button[type=submit]:disabled') !== null,
    said: block.querySelector('.result, .message') !== null,
  })),
}));

const somePending = () => forms.current.blocks.some((block) => block.pending);

// Left to the default mix, a run reloads or leaves before a request can finish, and its outcome is never seen.
export const explore = weighted([
  [1, exploreWithin((pathname) => pathname.startsWith('/demos/form-cancel'))],
  [100, actions(() => (somePending() ? ['Wait'] : []))],
]);

export const pendingAlwaysClears = always(now(somePending).implies(eventually(() => !somePending()).within(PENDING_SECONDS, 'seconds')));

export const finishedSubmitSaysSomething = always(() => {
  const before = forms.current;
  return next(() => {
    const after = forms.current;
    // A reload or navigation drops the pending request along with the page.
    if (after.document !== before.document) {
      return true;
    }
    return before.blocks.every((block, index) => !block.pending || after.blocks[index]?.pending !== false || after.blocks[index].said);
  });
});
