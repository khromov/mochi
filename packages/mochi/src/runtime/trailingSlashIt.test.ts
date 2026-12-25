import { describe, expect, test } from 'bun:test';
import { trailingSlashIt, trailingSlashRedirect } from './trailingSlash';

describe('trailingSlashRedirect', () => {
  test('a path starting with a double slash redirects within the same host', () => {
    for (const [policy, path, expected] of [
      ['always', '//foo/bar', '//foo/bar/'],
      ['never', '//foo/bar/', '//foo/bar'],
    ] as const) {
      const url = new URL(`https://my.site${path}`);
      const location = trailingSlashRedirect('GET', url, policy)!.headers.get('Location')!;
      expect(new URL(location, url).href).toBe(`https://my.site${expected}`);
    }
  });
});

describe('trailingSlashIt', () => {
  test('appends a slash to a bare path', () => {
    expect(trailingSlashIt('/docs/intro')).toBe('/docs/intro/');
  });

  test('does not double-slash an already-slashed path', () => {
    expect(trailingSlashIt('/docs/intro/')).toBe('/docs/intro/');
  });

  test('leaves the root path untouched', () => {
    expect(trailingSlashIt('/')).toBe('/');
  });

  test('slashes the path, not the query string', () => {
    expect(trailingSlashIt('/search?q=mochi')).toBe('/search/?q=mochi');
    expect(trailingSlashIt('/search/?q=mochi')).toBe('/search/?q=mochi');
  });

  test('slashes the path, not the fragment', () => {
    expect(trailingSlashIt('/docs/intro#install')).toBe('/docs/intro/#install');
  });

  test('handles a query string and fragment together', () => {
    expect(trailingSlashIt('/docs/intro?tab=cli#install')).toBe('/docs/intro/?tab=cli#install');
  });
});
