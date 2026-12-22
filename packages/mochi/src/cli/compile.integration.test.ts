// Compiles the fixture app with `mochi-framework build --compile` and boots the binary from an empty directory, so a
// file the binary reads from disk instead of embedding shows up as a failure here rather than in a deploy.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, rmSync, writeFileSync, copyFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  type CompileMode,
  type Exchange,
  type ParityRequest,
  ORIGIN,
  buildApp,
  captureWith,
  compareExchanges,
  compileApp,
  embeddedValidator,
  startBinary,
  startProduction,
  untypedDisposition,
} from './parity';
import { compareVersions } from './checkEnvironment';
import { MIN_COMPILE_BUN_VERSION } from './compileFeatures';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const FIXTURE = path.join(import.meta.dir, '..', '__fixtures__', 'compile-app');
const MEDIA = new Uint8Array(Array.from({ length: 64 * 1024 }, (_, i) => i % 251));
// Bun's AOT compiler is experimental and builds only for the host platform; skip it with MOCHI_TEST_AOT=0.
const MODES: CompileMode[] = process.env.MOCHI_TEST_AOT === '0' ? ['bytecode'] : ['bytecode', 'aot'];
const SUPPORTED = compareVersions(Bun.version, MIN_COMPILE_BUN_VERSION);
const MOCHI_KEY = 'q7Lj8rTUxwvQhQXo1mJ7J2JcU9qZqf6x5m0zHq3x3oA';

let workDir: string;
let app: string;
const binaries = new Map<CompileMode, string>();

beforeAll(async () => {
  if (!SUPPORTED) {
    return;
  }
  workDir = mkdtempSync(path.join(PKG_ROOT, '.mochi-compile-it-'));
  app = path.join(workDir, 'app');
  cpSync(FIXTURE, app, { recursive: true });
  writeFileSync(path.join(app, 'public', 'media.bin'), MEDIA);
  // Embedded as an asset, which must not publish it.
  writeFileSync(path.join(app, 'public', '.env'), 'SECRET=1\n');
  for (const mode of MODES) {
    binaries.set(mode, await compileApp(app, mode, path.join(workDir, `server-${mode}${process.platform === 'win32' ? '.exe' : ''}`)));
  }
}, 240_000);

afterAll(() => {
  if (workDir) {
    rmSync(workDir, { recursive: true, force: true, maxRetries: 5 });
  }
});

interface Running {
  base: string;
  proc: Bun.Subprocess<'ignore', 'pipe', 'pipe'>;
  dir: string;
  binary: string;
}

async function boot(binary: string): Promise<Running> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mochi-empty-'));
  const copy = path.join(dir, path.basename(binary));
  copyFileSync(binary, copy);
  chmodSync(copy, 0o755);
  writeFileSync(path.join(dir, '.env'), 'FIXTURE_DOTENV=yes\n');
  const proc = Bun.spawn([copy], {
    cwd: dir,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // A binary is production whatever NODE_ENV says, and this entry doesn't pin `development`.
    env: { PATH: process.env.PATH ?? '', PORT: '0', NODE_ENV: 'development', MOCHI_KEY },
  });
  const reader = proc.stdout.getReader();
  let out = '';
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) {
      break;
    }
    out += new TextDecoder().decode(value);
    const port = /listening on (\d+)/.exec(out)?.[1];
    if (port) {
      reader.releaseLock();
      return { base: `http://127.0.0.1:${port}`, proc, dir, binary: copy };
    }
  }
  proc.kill();
  throw new Error(`binary never reported its port:\n${out}\n${await new Response(proc.stderr).text()}`);
}

async function stop(running: Running): Promise<void> {
  running.proc.kill();
  await running.proc.exited;
  // Windows can hold the executable locked for a moment after it exits.
  rmSync(running.dir, { recursive: true, force: true, maxRetries: 5 });
}

function exerciseBinary(mode: CompileMode): void {
  describe.skipIf(!SUPPORTED)(`a ${mode} binary booted from an empty directory`, () => {
    let running: Running;
    let home: string;

    beforeAll(async () => {
      running = await boot(binaries.get(mode)!);
      home = await (await fetch(`${running.base}/`)).text();
    }, 30_000);

    afterAll(async () => {
      await stop(running);
    });

    test('renders the page, including files read through appPath()', () => {
      expect(home).toContain('Compiled home');
      expect(home).toContain('<title>compile fixture</title>');
      expect(home).toContain('<p id="note">Embedded note</p>');
      expect(home).toContain('<p id="posts">a.md,b.md</p>');
      expect(home).toContain('<p id="post-count">2 posts</p>');
    });

    test('serves the hydrated island and its client bundle', async () => {
      const urls = home.match(/\/_mochi\/client\/[^"]+\.js/g) ?? [];
      expect(home).toContain('<mochi-hydratable-island');
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) {
        const res = await fetch(`${running.base}${url}`);
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type')).toContain('javascript');
      }
    });

    test('renders the deferred island through its endpoint', async () => {
      const name = /<mochi-server-island component-name="([^"]+)" signed-props="([^"]+)"/.exec(home);
      expect(name).not.toBeNull();
      const res = await fetch(`${running.base}/_mochi/island/${name![1]}?props=${name![2]}`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('server island deferred');
    });

    test('answers Range requests on embedded public files and fonts', async () => {
      const media = await fetch(`${running.base}/media.bin`, { headers: { Range: 'bytes=1000-1999' } });
      expect(media.status).toBe(206);
      expect(media.headers.get('content-range')).toBe(`bytes 1000-1999/${MEDIA.length}`);
      expect(new Uint8Array(await media.arrayBuffer())).toEqual(MEDIA.slice(1000, 2000));

      const stylesheet = /\/_mochi\/import-css\/[^"]+\.css/.exec(home)![0];
      const font = /\/_mochi\/fonts\/[^)"']+\.woff2/.exec(await (await fetch(`${running.base}${stylesheet}`)).text())![0];
      const range = await fetch(`${running.base}${font}`, { headers: { Range: 'bytes=0-15' } });
      expect(range.status).toBe(206);
      expect((await range.arrayBuffer()).byteLength).toBe(16);
    });

    test('serves the local image asset and public files', async () => {
      const image = /\/_mochi\/asset\/[^"]+\.png/.exec(home)![0];
      expect((await fetch(`${running.base}${image}`)).status).toBe(200);
      expect(await (await fetch(`${running.base}/robots.txt`)).text()).toContain('User-agent');
      const cname = await fetch(`${running.base}/CNAME`);
      expect(await cname.text()).toBe('example.com\n');
      expect(cname.headers.get('content-type')).toBe('application/octet-stream');
      const etag = cname.headers.get('etag')!;
      expect(etag).toBeTruthy();
      expect((await fetch(`${running.base}/CNAME`, { headers: { 'If-None-Match': etag } })).status).toBe(304);
    });

    test('renders the 404 page for an unknown route', async () => {
      const res = await fetch(`${running.base}/missing-page/`);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('text/html');
    });

    test('renders a Svelte email template with its CSS inlined', async () => {
      const { html } = (await (await fetch(`${running.base}/mail`)).json()) as { html: string };
      expect(html).toContain('style="color: green;"');
    });

    test('applies the embedded migrations at boot', async () => {
      expect(await (await fetch(`${running.base}/migrated`)).json()).toEqual([{ name: 'migrated' }]);
    });

    test("applies the framework's internal migrations to the app's database at boot and to another before first use", async () => {
      const internal = [{ name: 'mochi_cache' }, { name: 'mochi_captcha_nonces' }, { name: 'mochi_rate_limit' }];
      const sharedTables = [
        { name: 'mochi_cache' },
        { name: 'mochi_captcha_nonces' },
        { name: 'mochi_migrations_internal' },
        { name: 'mochi_rate_limit_bans' },
        { name: 'mochi_rate_limit_hits' },
        { name: 'mochi_rate_limit_violations' },
      ];
      expect(await (await fetch(`${running.base}/framework-tables`)).json()).toEqual({
        cached: ['app', 'other'],
        app: {
          internal,
          tables: [
            { name: 'mochi_cache' },
            { name: 'mochi_captcha_nonces' },
            { name: 'mochi_migrations' },
            { name: 'mochi_migrations_internal' },
            { name: 'mochi_rate_limit_bans' },
            { name: 'mochi_rate_limit_hits' },
            { name: 'mochi_rate_limit_violations' },
          ],
        },
        other: { internal, tables: sharedTables },
      });
    });

    test("carries the framework's migrations inline rather than a path to them on the build machine", async () => {
      const bytes = Buffer.from(await Bun.file(running.binary).arrayBuffer());
      const dir = path.join(PKG_ROOT, 'src', 'migrations');
      expect([bytes.includes(dir), bytes.includes(dir.replaceAll('\\', '/'))]).toEqual([false, false]);
      expect(bytes.includes('CREATE TABLE mochi_captcha_nonces (')).toBe(true);
    });

    test('a Worker entry point reads embedded files through appPath()', async () => {
      expect(await (await fetch(`${running.base}/worker-note`)).json()).toEqual({ note: 'Embedded note' });
    });

    test('resolves a page, an email and a Worker URL built from import.meta', async () => {
      const page = await fetch(`${running.base}/meta/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<p id="note">Embedded note</p>');
      const { html } = (await (await fetch(`${running.base}/meta-mail`)).json()) as { html: string };
      expect(html).toContain('style="color: green;"');
      expect(await (await fetch(`${running.base}/meta-worker`)).json()).toEqual({ note: 'Embedded note' });
    });

    test('a text import of an embedded file reads its content', async () => {
      expect(await (await fetch(`${running.base}/note-text`)).json()).toEqual({ noteText: 'Embedded note\n' });
    });

    test('Mochi.file serves an embedded file through appPath()', async () => {
      const res = await fetch(`${running.base}/note-file`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('Embedded note\n');
      // As from disk, Mochi.file sends no validator but answers a range.
      expect(res.headers.get('etag')).toBeNull();
      const range = await fetch(`${running.base}/note-file`, { headers: { Range: 'bytes=0-3' } });
      expect(range.status).toBe(206);
      expect(await range.text()).toBe('Embe');
    });

    test('Mochi.file serves an embedded file through a path joined onto appPath()', async () => {
      const res = await fetch(`${running.base}/note-file-joined`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe('Embedded note\n');
      expect(await (await fetch(`${running.base}/app-path-joins`)).json()).toEqual({ same: true });
    });

    test('does not publish a dotfile under publicDir that is embedded as an asset', async () => {
      expect((await fetch(`${running.base}/.env`)).status).toBe(404);
    });

    test('reads the .env beside the binary', async () => {
      expect(await (await fetch(`${running.base}/env`)).json()).toEqual({ fromDotenv: 'yes' });
    });

    // Windows takes about 2 s to refuse a connection to a closed localhost port, which the second check makes.
    test('the healthcheck subcommand reports the running server', async () => {
      const port = new URL(running.base).port;
      const up = Bun.spawn([running.binary, 'healthcheck'], { cwd: running.dir, env: { PORT: port } });
      expect(await up.exited).toBe(0);
      const down = Bun.spawn([running.binary, 'healthcheck', 'http://127.0.0.1:1/health'], { cwd: running.dir, env: {} });
      expect(await down.exited).toBe(1);
    }, 15_000);
  });
}

for (const mode of MODES) {
  exerciseBinary(mode);
}

const FORM = { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' };
const PARITY_REQUESTS: ParityRequest[] = [
  { path: '/', follow: true },
  { path: '/meta/' },
  { path: '/meta' },
  { path: '/missing-page/' },
  { path: '/robots.txt', revalidate: true },
  { path: '/CNAME', revalidate: true },
  { path: '/media.bin', revalidate: true },
  { path: '/media.bin', name: '/media.bin range', headers: { range: 'bytes=1000-1999' } },
  { path: '/media.bin', name: '/media.bin unsatisfiable range', headers: { range: 'bytes=999999-' } },
  { path: '/.env' },
  { path: '/mail' },
  { path: '/meta-mail' },
  { path: '/migrated' },
  { path: '/framework-tables' },
  { path: '/worker-note' },
  { path: '/meta-worker' },
  { path: '/note-text' },
  { path: '/note-file', revalidate: true },
  { path: '/note-file', name: '/note-file range', headers: { range: 'bytes=0-3' } },
  { path: '/note-file', name: '/note-file unsatisfiable range', headers: { range: 'bytes=999-' } },
  { path: '/note-file-joined' },
  { path: '/app-path-joins' },
  { path: '/env' },
  { path: '/health' },
  { path: '/form/' },
  { path: '/form/', name: 'form action', method: 'POST', headers: FORM, body: 'name=Ada' },
  { path: '/form/', name: 'failing form action', method: 'POST', headers: FORM, body: 'name=' },
  { path: '/form/?/go', name: 'redirecting form action', method: 'POST', headers: FORM, body: '' },
  { path: '/form/', name: 'cross-origin form post', method: 'POST', headers: { ...FORM, origin: 'http://evil.example' }, body: 'name=x' },
  { path: '/teapot' },
  { path: '/moved' },
  { path: '/sse' },
  { path: '/ws', websocket: { send: ['ping'], frames: 2 } },
];

const PROBED = [
  '/robots.txt revalidated',
  '/media.bin range',
  '/media.bin unsatisfiable range',
  '/meta',
  'form action',
  'failing form action',
  'redirecting form action',
  'cross-origin form post',
  '/teapot',
  '/moved',
  '/missing-page/',
  '/ws',
];

describe.skipIf(!SUPPORTED)('parity: the binary answers like `mochi-framework build` + the entry', () => {
  const env = { MOCHI_KEY };
  let production: Exchange[];

  beforeAll(async () => {
    writeFileSync(path.join(app, '.env'), 'FIXTURE_DOTENV=yes\n');
    await buildApp(app);
    production = await captureWith(startProduction(app, 'src/index.ts', { env }), PARITY_REQUESTS);
  }, 120_000);

  test('the requests reach what they mean to exercise', () => {
    const status = Object.fromEntries(production.filter((e) => PROBED.includes(e.key)).map((e) => [e.key, e.status]));
    expect(status).toEqual({
      '/robots.txt revalidated': 304,
      '/media.bin range': 206,
      '/media.bin unsatisfiable range': 416,
      '/meta': 301,
      'form action': 200,
      'failing form action': 400,
      'redirecting form action': 303,
      'cross-origin form post': 403,
      '/teapot': 418,
      '/moved': 307,
      '/missing-page/': 404,
      '/ws': 101,
    });
    expect(production.find((e) => e.key === '/ws')!.body).toBe('["hello","echo:ping"]');
    expect(production.find((e) => e.key === '/sse')!.body).toContain('data: two');
    const followed = production.filter((e) => e.key.startsWith('/ → ')).map((e) => e.key.split('/')[3]);
    expect(new Set(followed)).toEqual(new Set(['client', 'css', 'import-css', 'fonts', 'asset', 'island']));
  });

  for (const mode of MODES) {
    test(`${mode}`, async () => {
      const binary = await captureWith(startBinary(binaries.get(mode)!, { env, app, beside: ['.env'] }), PARITY_REQUESTS);
      expect(compareExchanges(production, binary)).toEqual([
        ...['/robots.txt', '/robots.txt revalidated'].map(embeddedValidator),
        ...['/CNAME', '/CNAME revalidated', '/media.bin', '/media.bin revalidated', '/media.bin range', '/media.bin unsatisfiable range'].flatMap((key) => [
          embeddedValidator(key),
          untypedDisposition(key),
        ]),
      ]);
    }, 60_000);
  }
});
