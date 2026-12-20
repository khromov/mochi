import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { sourcePathKey } from './sourcePathKey';

describe('sourcePathKey', () => {
  test('a metafile entry resolved against a lowercase Windows cwd keys like the path Bun reports for the same file', () => {
    // `mochi-framework build` from VS Code's `c:\…` terminal: Bun's metafile entry is cwd-relative, the framework's own
    // DefaultError.svelte path comes from `import.meta` with the drive and folders cased as on disk.
    const fromMetafile = path.win32.resolve('c:\\github\\mochi\\packages\\minimal', '..\\mochi\\src\\templates\\DefaultError.svelte');
    const fromBun = 'C:\\GitHub\\mochi\\packages\\mochi\\src\\templates\\DefaultError.svelte';

    expect(fromMetafile).not.toBe(fromBun);
    expect(sourcePathKey(fromMetafile, 'win32')).toBe(sourcePathKey(fromBun, 'win32'));
    expect(new Map([[sourcePathKey(fromMetafile, 'win32'), 'out.js']]).get(sourcePathKey(fromBun, 'win32'))).toBe('out.js');
  });

  test('only the drive letter differing still matches on Windows', () => {
    const fromMetafile = path.win32.resolve('d:\\a\\app', 'src\\Page.svelte');
    expect(sourcePathKey(fromMetafile, 'win32')).toBe(sourcePathKey('D:\\a\\app\\src\\Page.svelte', 'win32'));
  });

  test('case stays significant off Windows, where two spellings can be two files', () => {
    expect(sourcePathKey('/srv/App/Page.svelte', 'linux')).toBe('/srv/App/Page.svelte');
    expect(sourcePathKey('/srv/App/Page.svelte', 'linux')).not.toBe(sourcePathKey('/srv/app/Page.svelte', 'linux'));
    expect(sourcePathKey('/Users/me/App/Page.svelte', 'darwin')).toBe('/Users/me/App/Page.svelte');
  });

  test('defaults to the running platform', () => {
    expect(sourcePathKey('/X/Y.svelte')).toBe(sourcePathKey('/X/Y.svelte', process.platform));
  });
});
