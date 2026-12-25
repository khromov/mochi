import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { Subprocess } from 'bun';

const PAGE = `<script lang="ts">
  import { getRequestContext } from 'mochi-framework';
  import Island from './Island.svelte';
  const { url } = getRequestContext();
</script>

<h1>page {url.pathname}</h1>
<Island mochi:defer />
`;
const ISLAND = `<script lang="ts">
  import { getRequestContext } from 'mochi-framework';
</script>

<p>island {getRequestContext().url.pathname}</p>
`;
const HANDLES = `import type { Handle } from 'mochi-framework';
import { area } from 'some-router';

export const logAfter: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  response.headers.set('x-path', event.url.pathname);
  return response;
};
export const dependency: Handle = ({ event, resolve }) => {
  event.locals.area = area(event.url);
  return resolve(event);
};
export const combined: Handle = ({ event, resolve }) =>
  [event.route, event.url.pathname].some((p) => p?.startsWith('/closed')) ? new Response('closed', { status: 403 }) : resolve(event);
// Only production's answer shows this bug: a handle behind it may answer with a plain Response.
export const timing: Handle = ({ event, resolve }) =>
  event.route?.startsWith('/crash') ? resolve(event).then((response) => response) : resolve(event);
export const block: Handle = ({ event, resolve }) => (event.route?.startsWith('/crash') ? new Response('no', { status: 403 }) : resolve(event));
class AppUrl extends URL {
  override get pathname(): string {
    return super.pathname.replace('/en/', '/');
  }
}
export const localize: Handle = ({ event, resolve }) => {
  if (event.route === '/en/:page') return resolve({ ...event, url: new AppUrl(event.url) });
  if (event.route === '/like/:page') return resolve({ ...event, url: { pathname: '/like', href: event.url.href } as URL });
  return resolve(event);
};
export const pathOnly: Handle = async ({ event, resolve }) => {
  if (event.url.pathname.startsWith('/blocked')) return new Response('blocked', { status: 403 }); // handle
  return resolve(event);
};
`;
const ENTRY = `import { Mochi, noCache, sequence } from 'mochi-framework';
import { block, combined, dependency, localize, logAfter, pathOnly, timing } from './handles';

const page = Mochi.page('./src/Page.svelte', { serverProps: (_req) => ({}), actions: { default: () => ({}) } });
const server = await Mochi.serve({
  port: 0,
  outDir: '.mochi-out',
  logger: { level: 'info' },
  proxy: { hostHeader: 'host' },
  handle: sequence(noCache, logAfter, sequence(dependency, combined), localize, pathOnly, timing, block),
  handleError: ({ event }) => void event.url.pathname,
  protection: {
    enabled: true,
    protect: ({ url }) => url.pathname.startsWith('/api/gated'), // protect
    blockedMessage: ({ url }) => 'no ' + url.pathname, // blockedMessage
  },
  fetch: (req) => new Response('fallback ' + new URL(req.url).pathname),
  routes: {
    '/': page,
    '/page/:id': page,
    '/crash/:id': page,
    '/en/:page': Mochi.api(({ url }) => new Response(url.pathname)),
    '/like/:page': Mochi.api(({ url }) => new Response(url.pathname)),
    '/api/:id': Mochi.api(({ url, route }) => Response.json({ path: url.pathname, route, watched: Object.hasOwn(url, 'pathname') })),
  },
});
console.log('MOCHI_TEST_PORT=' + server.port);
`;

/** Runs a real app from its own entry file, since the dev watcher reads the entry from \`Bun.main\`. */
class App {
  readonly dir = mkdtempSync(path.join(import.meta.dir, '..', '.mochi-pathname-warning-serve-'));
  readonly handles = path.join(this.dir, 'src', 'handles.ts');
  output = '';
  base = '';
  private proc?: Subprocess<'ignore', 'pipe', 'pipe'>;

  async start(mode: 'development' | 'production'): Promise<void> {
    await Bun.write(path.join(this.dir, 'src', 'Page.svelte'), PAGE);
    await Bun.write(path.join(this.dir, 'src', 'Island.svelte'), ISLAND);
    await Bun.write(path.join(this.dir, 'src', 'index.ts'), ENTRY);
    await Bun.write(this.handles, HANDLES);
    await Bun.write(path.join(this.dir, 'node_modules', 'some-router', 'index.js'), 'export const area = (url) => url.pathname.split("/")[1];\n');
    await this.launch(mode);
  }

  async restart(): Promise<void> {
    this.proc?.kill();
    await this.proc?.exited;
    this.output = '';
    await this.launch('development');
  }

  private async launch(mode: 'development' | 'production'): Promise<void> {
    this.proc = Bun.spawn([process.execPath, 'src/index.ts'], { cwd: this.dir, env: { ...process.env, NODE_ENV: mode }, stdout: 'pipe', stderr: 'pipe' });
    for (const stream of [this.proc.stdout, this.proc.stderr]) {
      void (async () => {
        for await (const chunk of stream) {
          this.output += new TextDecoder().decode(chunk);
        }
      })();
    }
    await this.waitFor(() => this.output.includes('MOCHI_TEST_PORT='));
    this.base = `http://localhost:${this.output.match(/MOCHI_TEST_PORT=(\d+)/)![1]}`;
  }

  async waitFor(done: () => boolean): Promise<void> {
    for (const deadline = Date.now() + 60_000; !done(); await Bun.sleep(50)) {
      if (Date.now() > deadline || this.proc?.exitCode != null) {
        throw new Error(`timed out:\n${this.output}`);
      }
    }
  }

  async get(target: string, init?: RequestInit): Promise<{ status: number; body: string; headers: Headers }> {
    const response = await fetch(this.base + target, { redirect: 'manual', ...init });
    return { status: response.status, body: await response.text(), headers: response.headers };
  }

  /** Where the warnings so far point, as `file:line`. */
  locations(): string[] {
    return [...this.output.matchAll(/(\S+:\d+) reads `/g)].map((match) => match[1]!);
  }

  async stop(): Promise<void> {
    this.proc?.kill();
    // Windows refuses to remove a directory while the child still holds a handle on it.
    await this.proc?.exited;
    for (let attempt = 0; attempt < 25; attempt++) {
      try {
        rmSync(this.dir, { recursive: true, force: true });
        return;
      } catch {
        await Bun.sleep(100);
      }
    }
  }
}

/** One request of each kind, every one of them answered the same way in both modes. */
async function visit(app: App): Promise<void> {
  const page = await app.get('/page/1');
  expect(page.body).toContain('<h1>page /page/1</h1>');
  expect(page.headers.get('x-path')).toBe('/page/1');
  const [name, props] = ['component-name', 'signed-props'].map((attr) => page.body.match(new RegExp(`${attr}="([^"]+)"`))![1]!);
  expect((await app.get(`/_mochi/island/${name}?props=${encodeURIComponent(props!)}`)).body).toContain('island /_mochi/island/');
  expect((await app.get('/closed/1')).body).toBe('closed');
  expect((await app.get('/anything')).body).toBe('fallback /anything');
  expect((await app.get('/api/gated')).body).toContain('no /api/gated');
  expect((await app.get('/page/1', { method: 'POST', body: new URLSearchParams({ a: '1' }), headers: { Origin: app.base } })).status).toBe(200);
}

describe('a served app', () => {
  const development = new App();
  const production = new App();
  const lineOf = (source: string, marker: string) => source.split('\n').findIndex((text) => text.endsWith(`// ${marker}`)) + 1;

  beforeAll(() => Promise.all([development.start('development'), production.start('production')]), 90_000);
  afterAll(() => Promise.all([development.stop(), production.stop()]));

  test('development warns once per line, and never for the page, the island, the dependency or an exact route', async () => {
    await development.get('/');
    await development.get('/anything');
    expect(development.locations()).toEqual([]);

    await visit(development);
    await visit(development);
    expect((await development.get('/api/1')).body).toBe(JSON.stringify({ path: '/api/1', route: '/api/:id', watched: true }));
    const entry = ['protect', 'blockedMessage'].map((marker) => `src/index.ts:${lineOf(ENTRY, marker)}`);
    expect(development.locations().sort()).toEqual([`src/handles.ts:${lineOf(HANDLES, 'handle')}`, ...entry].sort());
  }, 60_000);

  test('a bug that production has also shows in development', async () => {
    for (const app of [development, production]) {
      expect((await app.get('/crash/1')).status).toBe(500);
      await app.waitFor(() => app.output.includes('resolve(event).then is not a function'));
    }
  }, 60_000);

  test('a URL of the app keeps its own pathname in both modes', async () => {
    for (const app of [development, production]) {
      expect((await app.get('/en/x')).body).toBe('/x');
      expect((await app.get('/like/x')).body).toBe('/like');
    }
  }, 60_000);

  test('an ignore comment works after a restart, and a hot reload before that changes nothing', async () => {
    const before = development.locations();
    const reloads = () => development.output.split(' HMR ').length;
    const seen = reloads();
    await Bun.write(development.handles, HANDLES.replace('// handle', '// mochi-ignore-pathname: a test'));
    await development.waitFor(() => reloads() > seen);
    await development.get('/api/1');
    expect(development.locations()).toEqual(before);

    await development.restart();
    await development.get('/api/1');
    expect(development.locations()).toEqual([`src/index.ts:${lineOf(ENTRY, 'protect')}`]);
  }, 60_000);

  test('production watches nothing', async () => {
    await visit(production);
    expect((await production.get('/api/1')).body).toBe(JSON.stringify({ path: '/api/1', route: '/api/:id', watched: false }));
    expect(production.locations()).toEqual([]);
  }, 60_000);
});
