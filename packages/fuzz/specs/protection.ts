import { always, eventually, now } from '@antithesishq/bombadil';
import { actions, extract, weighted } from '@antithesishq/bombadil/browser';
import { exploreWithin } from './lib/explore.ts';
import { siteDefaults } from './lib/site.ts';

const defaults = siteDefaults();
export const onlyExpectedHttpErrors = defaults.onlyExpectedHttpErrors;
export const onlyExpectedConsoleErrors = defaults.onlyExpectedConsoleErrors;
export const onlyExpectedExceptions = defaults.onlyExpectedExceptions;

const gate = extract(({ document }) => ({
  phase: document.querySelector('.captcha-auto')?.getAttribute('data-phase') ?? null,
  cleared: document.querySelector('form[action="?/reset"]') !== null,
}));

// The phases the interstitial passes through on its own. The rest wait for the visitor: a slide, a retry, cookies.
const WORKING = ['solving', 'submitting', 'verified'];
const working = () => gate.current.phase !== null && WORKING.includes(gate.current.phase);

// A reload restarts the proof-of-work, so the gate is mostly left alone to finish it.
export const explore = weighted([
  [1, exploreWithin((pathname) => pathname.startsWith('/demos/protection/'))],
  [100, actions(() => (working() ? ['Wait'] : []))],
]);

// A bound can only be missed inside one run, so this target runs for longer than it (see `runTime` in src/targets.ts).
export const gateAlwaysSettles = always(now(working).implies(eventually(() => !working()).within(45, 'seconds')));
