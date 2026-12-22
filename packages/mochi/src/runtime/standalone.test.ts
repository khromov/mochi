import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import path from 'node:path';
import {
  appPath,
  embeddedEtag,
  embeddedFileResponse,
  embeddedPublicFiles,
  embeddedShellPath,
  embeddedAppKey,
  sourcePath,
  isEmbeddedFile,
  registerStandaloneBuild,
  runHealthcheck,
  setEmbeddedApp,
  type StandaloneBuild,
} from './standalone';
import { logger } from '../utils/log';

const BYTES = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));
const file = new Blob([BYTES], { type: 'application/octet-stream' });

function get(headers: Record<string, string> = {}, method = 'GET'): Request {
  return new Request('http://localhost/media.bin', { method, headers });
}

const APP = {
  files: {
    'public/robots.txt': '/$bunfs/root/public/robots.txt',
    'public/.env': '/$bunfs/root/public/.env',
    'public/img/logo.png': '/$bunfs/root/public/img/logo.png',
    'src/content/posts/a.md': '/$bunfs/root/src/content/posts/a.md',
    'src/licenses/LICENSE': '/$bunfs/root/src/licenses/LICENSE.',
    'src/shell.html': '/$bunfs/root/src/shell.html',
  },
  etags: { '/$bunfs/root/public/robots.txt': '"abc"' },
  publicDir: 'public' as string | null,
  public: { '/robots.txt': 'public/robots.txt', '/img/logo.png': 'public/img/logo.png' } as Record<string, string> | null,
  shell: 'src/shell.html' as string | null,
};

function build(): StandaloneBuild {
  return { manifest: {} as StandaloneBuild['manifest'], ssrModules: {}, text: {}, files: { 'fonts/a.woff2': '/$bunfs/root/.mochi/fonts/a.woff2' } };
}

afterEach(() => {
  registerStandaloneBuild(null);
  setEmbeddedApp(null);
});

describe('embeddedFileResponse', () => {
  test('a request without Range gets the whole file and advertises byte ranges', async () => {
    const res = embeddedFileResponse(get(), file, { 'Content-Type': 'application/octet-stream' });
    expect(res.status).toBe(200);
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
  });

  test.each([
    ['bytes=10-19', 10, 19],
    ['bytes=90-', 90, 99],
    ['bytes=-5', 95, 99],
    ['bytes=95-200', 95, 99],
  ])('%s answers 206 with that slice', async (range, start, end) => {
    const res = embeddedFileResponse(get({ Range: range }), file, {});
    expect(res.status).toBe(206);
    expect(res.headers.get('Content-Range')).toBe(`bytes ${start}-${end}/100`);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES.slice(start, end + 1));
  });

  test('an unsatisfiable range answers 416 with the size', () => {
    const res = embeddedFileResponse(get({ Range: 'bytes=500-600' }), file, {});
    expect(res.status).toBe(416);
    expect(res.headers.get('Content-Range')).toBe('bytes */100');
  });

  test.each([
    ['bytes=0-0', 416],
    ['bytes=500-600', 416],
    ['bytes=-5', 200],
  ])('%s on an empty file answers %i, as Bun does for one on disk', (range, status) => {
    const res = embeddedFileResponse(get({ Range: range }), new Blob([]), {});
    expect(res.status).toBe(status);
    expect(res.headers.get('Content-Range')).toBe(status === 416 ? 'bytes */0' : null);
  });

  test.each([['bytes=abc'], ['items=0-5'], ['bytes=0-1,5-6']])('%s falls back to the whole file', (range) => {
    const res = embeddedFileResponse(get({ Range: range }), file, {});
    expect(res.status).toBe(200);
  });

  test('If-Range never matches, so a conditional range gets the whole file', () => {
    expect(embeddedFileResponse(get({ Range: 'bytes=0-9', 'If-Range': '"x"' }), file, {}).status).toBe(200);
  });

  test('a matching If-None-Match answers 304, a stale one the file', () => {
    const headers = { ETag: '"v1"' };
    expect(embeddedFileResponse(get({ 'If-None-Match': '"v1"' }), file, headers).status).toBe(304);
    expect(embeddedFileResponse(get({ 'If-None-Match': 'W/"v1"' }), file, headers).status).toBe(304);
    expect(embeddedFileResponse(get({ 'If-None-Match': '"v0"' }), file, headers).status).toBe(200);
    expect(embeddedFileResponse(get({ 'If-None-Match': '"v1"' }), file, {}).status).toBe(200);
    expect(embeddedFileResponse(get({ 'If-None-Match': '"v0", W/"v1"' }), file, headers).status).toBe(304);
  });

  test('If-Range with the current ETag keeps the range', () => {
    expect(embeddedFileResponse(get({ Range: 'bytes=0-9', 'If-Range': '"v1"' }), file, { ETag: '"v1"' }).status).toBe(206);
    expect(embeddedFileResponse(get({ Range: 'bytes=0-9', 'If-Range': '"v0"' }), file, { ETag: '"v1"' }).status).toBe(200);
  });

  test('an octet-stream file is served inline, without the embedded name', () => {
    expect(embeddedFileResponse(get(), file, { 'Content-Type': 'application/octet-stream' }).headers.get('Content-Disposition')).toBe('inline');
    expect(embeddedFileResponse(get(), file, { 'Content-Type': 'image/png' }).headers.get('Content-Disposition')).toBeNull();
  });

  test('a POST ignores Range', () => {
    expect(embeddedFileResponse(get({ Range: 'bytes=0-9' }, 'POST'), file, {}).status).toBe(200);
  });
});

describe('appPath', () => {
  test('outside a binary it resolves against the working directory', () => {
    expect(appPath('src/content')).toBe(path.resolve('src/content'));
  });

  test('in a binary it maps embedded files and directories, and leaves the rest on disk', () => {
    setEmbeddedApp(APP);
    expect(appPath('public/robots.txt')).toBe('/$bunfs/root/public/robots.txt');
    expect(appPath('./src/content/posts/a.md')).toBe('/$bunfs/root/src/content/posts/a.md');
    expect(appPath('src/content/posts')).toBe('/$bunfs/root/src/content/posts');
    expect(appPath('src/content/posts/')).toBe('/$bunfs/root/src/content/posts');
    expect(appPath('src/content')).toBe('/$bunfs/root/src/content');
    expect(appPath('src/licenses')).toBe('/$bunfs/root/src/licenses');
    expect(appPath('src/licenses/LICENSE')).toBe('/$bunfs/root/src/licenses/LICENSE.');
    expect(appPath('.cache/images')).toBe(path.resolve('.cache/images'));
    expect(appPath('../src/content')).toBe(path.resolve('../src/content'));
  });

  test('in a binary the project root and Object.prototype names stay on disk', () => {
    setEmbeddedApp(APP);
    for (const name of ['.', 'toString', 'constructor', '__proto__']) {
      expect(appPath(name)).toBe(path.resolve(name));
    }
  });
});

describe('embedded build lookups', () => {
  test('embeddedEtag reads the build-time hash of an app file', () => {
    setEmbeddedApp(APP);
    expect(embeddedEtag('/$bunfs/root/public/robots.txt')).toBe('"abc"');
    expect(embeddedEtag('/$bunfs/root/public/img/logo.png')).toBeUndefined();
  });

  test('isEmbeddedFile recognises out-dir artifacts and app files only', () => {
    expect(isEmbeddedFile('/$bunfs/root/.mochi/fonts/a.woff2')).toBe(false);
    registerStandaloneBuild(build());
    setEmbeddedApp(APP);
    expect(isEmbeddedFile('/$bunfs/root/.mochi/fonts/a.woff2')).toBe(true);
    expect(isEmbeddedFile('/$bunfs/root/public/robots.txt')).toBe(true);
    expect(isEmbeddedFile(path.resolve('public/robots.txt'))).toBe(false);
  });

  test('embeddedPublicFiles maps URL paths onto the embedded publicDir', () => {
    setEmbeddedApp(APP);
    expect(embeddedPublicFiles('./public')).toEqual(
      new Map([
        ['/robots.txt', '/$bunfs/root/public/robots.txt'],
        ['/img/logo.png', '/$bunfs/root/public/img/logo.png'],
      ]),
    );
    expect(embeddedPublicFiles('/$bunfs/root/src/../public')?.size).toBe(2);
  });

  test('embeddedAppKey names the app file behind an embedded path', () => {
    setEmbeddedApp(APP);
    expect(embeddedAppKey('/$bunfs/root/public/.env')).toBe('public/.env');
    expect(embeddedAppKey('/$bunfs/root/.mochi/fonts/a.woff2')).toBeNull();
  });

  test('sourcePath re-roots a path under the binary at the working directory, in a binary only', () => {
    const fromImportMeta = path.join(process.platform === 'win32' ? 'B:\\~BUN\\root' : '/$bunfs/root', 'src', 'Home.svelte');
    expect(sourcePath(fromImportMeta)).toBe(path.resolve(fromImportMeta));
    registerStandaloneBuild(build());
    expect(sourcePath(fromImportMeta)).toBe(path.resolve('src', 'Home.svelte'));
    expect(sourcePath('src/Home.svelte')).toBe(path.resolve('src', 'Home.svelte'));
  });

  test.skipIf(process.platform !== 'win32')('sourcePath keeps the path --aot gives a module from another Windows drive', () => {
    registerStandaloneBuild(build());
    const otherDrive = 'B:\\~BUN\\root\\C:\\mochi\\src\\templates\\DefaultError.svelte';
    expect(sourcePath(otherDrive)).toBe(otherDrive);
  });

  test('embeddedShellPath finds the shell however the entry spells it', () => {
    expect(embeddedShellPath()).toBeNull();
    setEmbeddedApp(APP);
    expect(embeddedShellPath()).toBe('/$bunfs/root/src/shell.html');
  });

  test('a Windows binary matches its forward-slash table in either separator form and any case', () => {
    const files = { 'src/content/note.txt': 'B:/~BUN/root/src/content/note.txt', 'public/robots.txt': 'B:/~BUN/root/public/robots.txt' };
    setEmbeddedApp({ ...APP, files, etags: { 'B:/~BUN/root/src/content/note.txt': '"n"' } }, true);
    const resolved = path.win32.resolve('B:/~BUN/root/src/content/note.txt');
    const joined = path.win32.join(path.win32.normalize('B:/~BUN/root/src/content'), 'note.txt');
    expect(resolved).toBe('B:\\~BUN\\root\\src\\content\\note.txt');
    for (const p of ['B:/~BUN/root/src/content/note.txt', resolved, joined, 'b:\\~bun\\root\\SRC\\content\\note.txt', 'B:/~BUN/root/src/x/../content/note.txt']) {
      expect(embeddedAppKey(p)).toBe('src/content/note.txt');
      expect(embeddedEtag(p)).toBe('"n"');
      expect(isEmbeddedFile(p)).toBe(true);
    }
    expect(embeddedAppKey('B:\\~BUN\\root\\src\\content\\other.txt')).toBeNull();
    expect(isEmbeddedFile('C:\\app\\src\\content\\note.txt')).toBe(false);
  });

  test('a Windows binary hands out appPath() in the backslash form path.resolve() gives there', () => {
    setEmbeddedApp({ ...APP, files: { 'src/content/posts/a.md': 'B:/~BUN/root/src/content/posts/a.md' } }, true);
    expect(appPath('src/content/posts/a.md')).toBe('B:\\~BUN\\root\\src\\content\\posts\\a.md');
    expect(appPath('src\\content')).toBe('B:\\~BUN\\root\\src\\content');
    expect(embeddedAppKey(path.win32.join(appPath('src/content'), 'posts', 'a.md'))).toBe('src/content/posts/a.md');
  });

  test('a Windows binary finds a mis-cased appPath() and warns once with the right casing', () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      setEmbeddedApp({ ...APP, files: { 'src/content/note.txt': 'B:/~BUN/root/src/content/note.txt' } }, true);
      expect(appPath('SRC/Content/Note.txt')).toBe('B:\\~BUN\\root\\src\\content\\note.txt');
      expect(appPath('SRC/Content/Note.txt')).toBe('B:\\~BUN\\root\\src\\content\\note.txt');
      expect(appPath('Src/Content')).toBe('B:\\~BUN\\root\\src\\content');
      expect(warn).toHaveBeenCalledTimes(2);
      expect(String(warn.mock.calls[0]![0])).toContain('"src/content/note.txt"');
      setEmbeddedApp({ ...APP, files: { 'src/content/note.txt': '/$bunfs/root/src/content/note.txt' } });
      expect(appPath('SRC/Content/Note.txt')).toBe(path.resolve('SRC/Content/Note.txt'));
    } finally {
      warn.mockRestore();
    }
  });

  test('a build that left publicDir on disk embeds no public table', () => {
    setEmbeddedApp({ ...APP, publicDir: null });
    expect(embeddedPublicFiles('public')).toBeNull();
  });
});

describe('runHealthcheck', () => {
  test('exits 0 on a 2xx, 1 on anything else or no server', async () => {
    const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === '/health' ? Response.json({ ok: true }) : new Response('no', { status: 503 })) });
    try {
      expect(await runHealthcheck(`http://127.0.0.1:${server.port}/health`, undefined)).toBe(0);
      expect(await runHealthcheck(`http://127.0.0.1:${server.port}/down`, undefined)).toBe(1);
      const previous = process.env.PORT;
      process.env.PORT = String(server.port);
      try {
        expect(await runHealthcheck(undefined, 1)).toBe(0);
        expect(await runHealthcheck('/down', 1)).toBe(1);
      } finally {
        if (previous === undefined) {
          delete process.env.PORT;
        } else {
          process.env.PORT = previous;
        }
      }
    } finally {
      await server.stop(true);
    }
    expect(await runHealthcheck(`http://127.0.0.1:${server.port}/health`, undefined)).toBe(1);
  });
});

test('runHealthcheck falls back to the build-time port when $PORT names another one', async () => {
  const server = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
  const previous = process.env.PORT;
  process.env.PORT = '1';
  try {
    expect(await runHealthcheck(undefined, server.port)).toBe(0);
  } finally {
    if (previous === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = previous;
    }
    await server.stop(true);
  }
});

test('runHealthcheck fails when $PORT answers non-2xx, even if the build-time port answers 2xx', async () => {
  const failing = Bun.serve({ port: 0, fetch: () => new Response('down', { status: 503 }) });
  const healthy = Bun.serve({ port: 0, fetch: () => Response.json({ ok: true }) });
  const previous = process.env.PORT;
  process.env.PORT = String(failing.port);
  try {
    expect(await runHealthcheck(undefined, healthy.port)).toBe(1);
  } finally {
    if (previous === undefined) {
      delete process.env.PORT;
    } else {
      process.env.PORT = previous;
    }
    await Promise.all([failing.stop(true), healthy.stop(true)]);
  }
});
