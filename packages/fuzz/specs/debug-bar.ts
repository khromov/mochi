import { always } from '@antithesishq/bombadil';
import { extract } from '@antithesishq/bombadil/browser';
import { exploreWithin } from './lib/explore.ts';
import { siteDefaults } from './lib/site.ts';

// Development logs more than production does, so only exceptions are held to the defaults here.
export const onlyExpectedExceptions = siteDefaults().onlyExpectedExceptions;

// Pages that between them fill every panel: islands, images, cache entries, and the error pages a request can end on.
const PAGES = /^\/demos\/(hydration|server-island|image|request-cache|error)\//;

export const explore = exploreWithin((pathname) => PAGES.test(pathname));

const bar = extract(({ document }) => {
  const root = document.querySelector('.mochi-debug-bar-root');
  if (!root) {
    return null;
  }
  return {
    openPanels: root.querySelectorAll('.panel.open').length,
    collapsed: root.querySelector('.bar.is-collapsed') !== null,
    shownPanels: root.querySelectorAll('.panel-row input:checked').length,
  };
});

// A panel that throws is caught by the bar's boundary, which logs this and leaves the panel blank.
const panelFaults = extract((state) =>
  state.console
    .filter((entry) => entry.level === 'error')
    .map((entry) => entry.args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
    .filter((message) => message.includes('debug-bar panel render fault')),
);

export const noPanelRenderFaults = always(() => panelFaults.current.length === 0);

export const onePanelOpenAtMost = always(() => (bar.current?.openPanels ?? 0) <= 1);

export const collapsedBarShowsNoPanel = always(() => !bar.current?.collapsed || bar.current.openPanels === 0);

export const onePanelStaysConfigured = always(() => !bar.current || bar.current.shownPanels >= 1);
