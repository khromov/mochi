const ISLAND_PATH = '/_mochi/island/';

export function isHnRequest({ kind, path }: { kind: string; path: string }): boolean {
  if (kind === 'island') {
    // The admin demo's islands share this endpoint, and Bun percent-decodes the name, so `%48NComments_…` must match too.
    return decodeURIComponent(path.slice(ISLAND_PATH.length)).startsWith('HN');
  }
  return path === '/hn' || path.startsWith('/hn/');
}

/** Spread into `Mochi.serve()`, because a literal `protection` key fails to type-check in a scaffold pinned to a release that predates it. */
export const hnProtection = { protection: { enabled: true, protect: isHnRequest } };
