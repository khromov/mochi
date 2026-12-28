// Production without a manifest, with `optimize` on: an email template and a page that did not exist at boot compile
// from original sources, next to an app that runs on shaken ones. A document can run only one browser bundle, so what the
// island endpoint returns has to match the page that asked for it.
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Server } from 'bun';
import type { ShakeModule } from '../compiler/svelteShaker';

mock.module('../compiler/svelteShaker', () => ({
  resolveSvelteShaker: async () => ({
    name: 'stub-shaker',
    version: '0.0.0-test',
    shakeModules: async (modules: ShakeModule[]) => new Map(modules.map((m) => [m.id, m.code.replace('{#if badge}<b>BADGE</b>{/if}', '').replace('ORIGINAL', 'SHAKEN')])),
  }),
}));

const { Mochi } = await import('../Mochi');

const FILES = {
  'Kid.svelte': `<script>let { badge = false } = $props();</script>\n<i>ORIGINAL</i>{#if badge}<b>BADGE</b>{/if}`,
  'Isl.svelte': `<script>import Kid from './Kid.svelte';</script>\n<Kid />`,
  'Slow.svelte': `<script>import Isl from './Isl.svelte';</script>\n<Isl mochi:hydrate />`,
  'Page.svelte': `<script>import Isl from './Isl.svelte'; import Slow from './Slow.svelte';</script>\n<Isl mochi:hydrate /><Slow mochi:defer />`,
  'Welcome.svelte': `<script>import Kid from './Kid.svelte';</script>\n<Kid badge /><style>i { color: red; }</style>`,
};
const LATE = `<script>import Isl from './Isl.svelte'; import Kid from './Kid.svelte'; import Slow from './Slow.svelte';</script>\n<Isl mochi:hydrate /><Kid badge /><Slow mochi:defer />`;

let dir: string;
let server: Server<undefined>;
const sent: string[] = [];

beforeAll(async () => {
  dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-shake-late-'));
  for (const [name, source] of Object.entries(FILES)) {
    writeFileSync(path.join(dir, name), source);
  }
  server = await Mochi.serve({
    port: 0,
    development: false,
    warmup: false,
    optimize: true,
    logger: { enabled: false, level: 'silent' },
    outDir: path.join(dir, '.mochi'),
    email: {
      from: 'app@example.com',
      transport: {
        type: 'custom',
        send: async (message) => {
          sent.push(message.html ?? '');
        },
      },
    },
    routes: { '/': Mochi.page(path.join(dir, 'Page.svelte')), '/late': Mochi.page(path.join(dir, 'Late.svelte')) },
  });
});

afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function get(url: string): Promise<string> {
  const response = await fetch(new URL(url, `http://localhost:${server.port}`));
  expect(response.status).toBe(200);
  return response.text();
}

const versionsIn = (code: string): string[] => ['ORIGINAL', 'SHAKEN'].filter((version) => code.includes(version));
const bootstrapIn = (html: string): string | undefined => /\/_mochi\/client\/HydratableIsland-[\w-]+\.js/.exec(html)?.[0];

/** The versions of `Kid` in every hydrated island of `html`, from the markup and from the scripts it loads. */
async function islandVersions(html: string): Promise<{ server: string[]; browser: string[] }> {
  const islands = [...html.matchAll(/<mochi-hydratable-island[^>]* component-url="([^"]+)"[^>]*>(.*?)<\/mochi-hydratable-island>/gs)];
  expect(islands).not.toBeEmpty();
  const loaded = new Map<string, string>();
  const queue = islands.map(([, url]) => url!);
  while (queue.length > 0) {
    const url = queue.pop()!;
    if (!loaded.has(url)) {
      const code = await get(url);
      loaded.set(url, code);
      queue.push(...(code.match(/\/_mochi\/client\/[\w.-]+\.js/g) ?? []));
    }
  }
  return { server: versionsIn(islands.map(([, , inner]) => inner).join('')), browser: versionsIn([...loaded.values()].join('\n')) };
}

async function fetchDeferred(html: string): Promise<string> {
  const [, name, props] = /<mochi-server-island component-name="([^"]+)" signed-props="([^"]+)"/.exec(html)!;
  return get(`/_mochi/island/${name}?props=${encodeURIComponent(props!)}`);
}

test('a sent email leaves the pages and their server islands on shaken source', async () => {
  const page = await get('/');
  await Mochi.email({ to: 'user@example.com', subject: 'Welcome', component: path.join(dir, 'Welcome.svelte') });
  const fragment = await fetchDeferred(page);

  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain('<b>BADGE</b>');
  for (const html of [page, fragment]) {
    expect(await islandVersions(html)).toEqual({ server: ['SHAKEN'], browser: ['SHAKEN'] });
    expect(bootstrapIn(html)).toBe(bootstrapIn(page)!);
  }
});

test('a page added after boot, and the server island it defers, run on original source', async () => {
  const page = await get('/');
  writeFileSync(path.join(dir, 'Late.svelte'), LATE);
  const late = await get('/late');
  const fragment = await fetchDeferred(late);

  expect(late).toContain('<b>BADGE</b>');
  expect(bootstrapIn(late)).toBeDefined();
  for (const html of [late, fragment]) {
    expect(await islandVersions(html)).toEqual({ server: ['ORIGINAL'], browser: ['ORIGINAL'] });
    expect(bootstrapIn(html)).toBe(bootstrapIn(late)!);
  }
  // The page from before the late one is still in someone's browser.
  expect(await islandVersions(page)).toEqual({ server: ['SHAKEN'], browser: ['SHAKEN'] });
  expect(await islandVersions(await fetchDeferred(page))).toEqual({ server: ['SHAKEN'], browser: ['SHAKEN'] });
});
