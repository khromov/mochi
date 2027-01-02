import { always } from '@antithesishq/bombadil';
import { extract } from '@antithesishq/bombadil/browser';

/** What a page does on purpose that Bombadil's default properties would report. */
export interface Expected {
  path: RegExp;
  status?: number[];
  console?: RegExp[];
  exceptions?: RegExp[];
}

// Chromium rejects a promise of its own when a page with `@view-transition` navigates to one without, with no page script involved.
const BROWSER_NOISE = [/ViewTransition opt-in disabled/];

const pathname = extract((state) => state.window.location.pathname);

const responseStatus = extract((state) => {
  const navigation = state.window.performance.getEntriesByType('navigation')[0];
  return navigation instanceof PerformanceNavigationTiming ? navigation.responseStatus : 0;
});

const consoleErrors = extract((state) =>
  state.console.filter((entry) => entry.level === 'error').map((entry) => entry.args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')),
);

const exceptions = extract((state) => state.errors.uncaughtExceptions.map((exception) => `${exception.text} ${exception.remote_object?.description ?? ''}`));

/** Bombadil's default properties, each excusing what `expected` lists for the current page. */
export function tolerantDefaults(expected: Expected[]) {
  const onPage = () => expected.filter((entry) => entry.path.test(pathname.current));
  const excused = (message: string, patterns: RegExp[]) => patterns.some((pattern) => pattern.test(message));
  return {
    onlyExpectedHttpErrors: always(
      () =>
        responseStatus.current < 400 ||
        onPage()
          .flatMap((entry) => entry.status ?? [])
          .includes(responseStatus.current),
    ),
    onlyExpectedConsoleErrors: always(() => {
      const patterns = onPage().flatMap((entry) => entry.console ?? []);
      return consoleErrors.current.every((message) => excused(message, patterns));
    }),
    onlyExpectedExceptions: always(() => {
      const patterns = [...BROWSER_NOISE, ...onPage().flatMap((entry) => entry.exceptions ?? [])];
      return exceptions.current.every((message) => excused(message, patterns));
    }),
  };
}
