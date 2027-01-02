import { always, eventually, now } from '@antithesishq/bombadil';
import { extract } from '@antithesishq/bombadil/browser';
import { exploreWithin } from './lib/explore.ts';
import { everyIslandHydrates, everyServerIslandLoads, noIslandFailures } from './lib/islands.ts';
import { SITE_EXPECTED_ISLAND_FAILURES, siteDefaults } from './lib/site.ts';

// The demos built around `mochi:hydrate*` and `mochi:defer*`, so the run spends its time on islands rather than on prose.
const ISLAND_DEMOS =
  /^\/demos\/(hydration|hydratable|is-hydratable|island-props|island-depth|entity-props|lazy|lazy-server-island|server-island|nested-components|nested-islands|prop-dedup|props-id|client-only|defer-invalidation|shared-state)\//;

export const explore = exploreWithin((pathname) => ISLAND_DEMOS.test(pathname));

const defaults = siteDefaults();
export const onlyExpectedHttpErrors = defaults.onlyExpectedHttpErrors;
export const onlyExpectedConsoleErrors = defaults.onlyExpectedConsoleErrors;
export const onlyExpectedExceptions = defaults.onlyExpectedExceptions;

export const noUnexpectedIslandFailures = noIslandFailures(SITE_EXPECTED_ISLAND_FAILURES);
export const islandsHydrate = everyIslandHydrates(10);
export const serverIslandsLoad = everyServerIslandLoads(20);

const likes = extract(({ document, window }) =>
  window.location.pathname === '/demos/shared-state/' ? [...document.querySelectorAll('.counter-btn .counter-value')].map((value) => value.textContent) : [],
);

// The shared-state demo hydrates two islands over one `$state`, and a state can be captured between one's update and the other's.
const countersAgree = () => new Set(likes.current).size <= 1;

export const sharedCountersConverge = always(now(() => !countersAgree()).implies(eventually(countersAgree).within(5, 'seconds')));
