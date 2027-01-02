import { always, eventually, now } from '@antithesishq/bombadil';
import { extract } from '@antithesishq/bombadil/browser';
import { exploreWithin } from './lib/explore.ts';
import { everyIslandHydrates, everyServerIslandLoads, noIslandFailures } from './lib/islands.ts';
import { SITE_EXPECTED_ISLAND_FAILURES, siteDefaults } from './lib/site.ts';

// The protection demo has its own slow interstitial, and /ci and /support depend on services outside the repo.
const OUT_OF_SCOPE = /^\/(demos\/protection|ci|support)(\/|$)/;

export const explore = exploreWithin((pathname) => !OUT_OF_SCOPE.test(pathname));

const defaults = siteDefaults();
export const onlyExpectedHttpErrors = defaults.onlyExpectedHttpErrors;
export const onlyExpectedConsoleErrors = defaults.onlyExpectedConsoleErrors;
export const onlyExpectedExceptions = defaults.onlyExpectedExceptions;

export const noUnexpectedIslandFailures = noIslandFailures(SITE_EXPECTED_ISLAND_FAILURES);
export const islandsHydrate = everyIslandHydrates(10);
export const serverIslandsLoad = everyServerIslandLoads(20);

const page = extract(({ document }) => ({
  theme: document.documentElement.getAttribute('data-theme') ?? 'auto',
  toggles: [...document.querySelectorAll('.theme-toggle')].filter((toggle) => toggle.getClientRects().length > 0).map((toggle) => toggle.getAttribute('data-theme-state')),
}));

// The sidebar and the mobile drawer each mount a toggle, and a state can be captured between one's update and the other's.
const togglesAgree = () => page.current.toggles.every((state) => state === page.current.theme);

export const themeTogglesAgree = always(now(() => !togglesAgree()).implies(eventually(togglesAgree).within(5, 'seconds')));
