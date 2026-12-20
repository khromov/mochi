// Compiles the fixture app with `mochi-framework build --compile` and boots the binary from an empty directory, so a
// file the binary reads from disk instead of embedding shows up as a failure here rather than in a deploy.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { cpSync, mkdtempSync, rmSync, writeFileSync, copyFileSync, chmodSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PKG_ROOT = path.join(import.meta.dir, '..', '..');
const CLI = path.join(import.meta.dir, 'cli.js');
const FIXTURE = path.join(import.meta.dir, '..', '__fixtures__', 'compile-app');
const MEDIA = new Uint8Array(Array.from({ length: 64 * 1024 }, (_, i) => i % 251));
// Bun's AOT compiler is experimental and builds only for the host platform; skip it with MOCHI_TEST_AOT=0.
const AOT = process.env.MOCHI_TEST_AOT !== '0';

let workDir: string;
let app: string;

beforeAll(() => {
  workDir = mkdtempSync(path.join(PKG_ROOT, '.mochi-compile-it-'));
  app = path.join(workDir, 'app');
  cpSync(FIXTURE, app, { recursive: true });
  writeFileSync(path.join(app, 'public', 'media.bin'), MEDIA);
  // Embedded as an asset, which must not publish it.
  writeFileSync(path.join(app, 'public', '.env'), 'SECRET=1\n');
});

afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

async function compileApp(flags: string[], outfile: string): Promise<void> {
  const proc = Bun.spawn([process.execPath, CLI, 'build', '--compile', '--outfile', outfile, ...flags], {
    cwd: app,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    throw new Error(`build --compile ${flags.join(' ')} exited ${code}:\n${stdout}\n${stderr}`);
  }
}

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
    env: { PATH: process.env.PATH ?? '', PORT: '0', NODE_ENV: 'development', MOCHI_KEY: 'q7Lj8rTUxwvQhQXo1mJ7J2JcU9qZqf6x5m0zHq3x3oA' },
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
  rmSync(running.dir, { recursive: true, force: true });
}

function exerciseBinary(mode: string, flags: string[]): void {
  describe(`a ${mode} binary booted from an empty directory`, () => {
    let running: Running;
    let home: string;

    beforeAll(async () => {
      const outfile = path.join(workDir, `server-${mode}${process.platform === 'win32' ? '.exe' : ''}`);
      await compileApp(flags, outfile);
      running = await boot(outfile);
      home = await (await fetch(`${running.base}/`)).text();
    }, 120_000);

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
      // As from disk, Mochi.file sends no validator and ignores Range.
      expect(res.headers.get('etag')).toBeNull();
      expect((await fetch(`${running.base}/note-file`, { headers: { Range: 'bytes=0-3' } })).status).toBe(200);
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

exerciseBinary('bytecode', []);
if (AOT) {
  exerciseBinary('aot', ['--aot']);
}
