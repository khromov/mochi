import { always, eventually } from '@antithesishq/bombadil';
import { extract } from '@antithesishq/bombadil/browser';

interface IslandElement extends HTMLElement {
  __fuzzId?: string;
}

function onScreen(element: Element, window: Window): boolean {
  const rect = (element.firstElementChild ?? element).getBoundingClientRect();
  return rect.width > 0 && rect.height > 0 && rect.bottom > 1 && rect.top < window.innerHeight - 1;
}

// Expandos die with the document, so an island that was waiting before a navigation never matches one after it.
function idOf(element: IslandElement): string {
  return (element.__fuzzId ??= `${element.localName}:${element.getAttribute('component-name')}:${Math.random().toString(36).slice(2)}`);
}

// A server island that gave up keeps its fallback on screen, so only its state says that it failed.
const failedIslands = extract(({ document }) => [
  ...[...document.querySelectorAll('mochi-island-failure')].map((stub) => stub.getAttribute('data-component') ?? ''),
  ...[...document.querySelectorAll('mochi-server-island[data-mochi-state="failed"]')].map((island) => island.getAttribute('component-name') ?? ''),
]);

const unhydratedIslands = extract(({ document, window }) =>
  [...document.querySelectorAll<IslandElement>('mochi-hydratable-island:not([data-mochi-state])')]
    .filter((island) => !island.querySelector(':scope > mochi-island-failure'))
    .filter((island) => island.getAttribute('hydrate-on') !== 'visible' || onScreen(island, window))
    .map(idOf),
);

const unloadedServerIslands = extract(({ document, window }) =>
  [...document.querySelectorAll<IslandElement>('mochi-server-island:not([data-mochi-state])')]
    .filter((island) => island.getAttribute('defer-on') !== 'visible' || onScreen(island, window))
    .map(idOf),
);

const pathname = extract((state) => state.window.location.pathname);

/** No island renders its failure stub or gives up loading, except on the pages that break one on purpose. */
export function noIslandFailures(expectedOn: RegExp) {
  return always(() => failedIslands.current.length === 0 || expectedOn.test(pathname.current));
}

/** Every island that should hydrate by now does so within `seconds`, or leaves the page. */
export function everyIslandHydrates(seconds: number) {
  return always(() => {
    const waiting = unhydratedIslands.current;
    return eventually(() => waiting.every((id) => !unhydratedIslands.current.includes(id))).within(seconds, 'seconds');
  });
}

/** Every server island that should have fetched by now gets its content within `seconds`, or leaves the page. */
export function everyServerIslandLoads(seconds: number) {
  return always(() => {
    const waiting = unloadedServerIslands.current;
    return eventually(() => waiting.every((id) => !unloadedServerIslands.current.includes(id))).within(seconds, 'seconds');
  });
}
