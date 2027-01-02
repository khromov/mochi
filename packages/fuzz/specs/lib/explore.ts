import { isAction } from '@antithesishq/bombadil/actions';
import { weighted } from '@antithesishq/bombadil/browser';
import { clicks, hovers, inputs, navigation, scroll, viewports, waitOnce } from '@antithesishq/bombadil/browser/defaults/actions';

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?(?=[/?#]|$)/;

// Generators run in Bombadil's own runtime, which has no `URL`, and the fingerprint carries the raw `href` attribute.
function pathnameOf(href: string): string | null {
  const local = href.replace(LOCAL_ORIGIN, '');
  if (local !== href) {
    return local.replace(/[?#].*$/, '') || '/';
  }
  if (href.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(href)) {
    return null;
  }
  return href.startsWith('/') ? href.replace(/[?#].*$/, '') : '';
}

/**
 * Bombadil's default action mix, minus link clicks that leave the pages under test.
 * `--allow-url` cannot do this: a page outside the boundary still loads and is checked before Bombadil goes back.
 */
export function exploreWithin(inScope: (pathname: string) => boolean) {
  const staysInScope = (href: string | null) => {
    if (href === null) {
      return true;
    }
    const pathname = pathnameOf(href);
    // An empty pathname is a relative, query-only or hash-only link, which stays on the current page's folder.
    return pathname !== null && (pathname === '' || inScope(pathname));
  };
  return weighted([
    [100, clicks.filter((action) => !isAction(action, 'Click') || staysInScope(action.Click.fingerprint.href))],
    [100, inputs],
    [10, hovers],
    [50, scroll],
    [10, navigation],
    [5, viewports],
    [1, waitOnce],
  ]);
}
