import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import path from 'node:path';
import { inspect, isDeepStrictEqual } from 'node:util';
import type { Server } from 'bun';
import { docsBlocks } from '../__fixtures__/docsBlocks';
import { noCache } from '../middleware/noCache';
import type { MochiProtectionContext, ResolvedProtectionOptions } from '../protection/types';
import { sequence, type Handle, type MochiEvent, type MochiEventKind } from '../runtime/hooks';
import { requestContext, type MochiRequestContext } from '../runtime/requestContext';
import { relForDisplay } from '../utils';
import { watchHandle, watchProtection } from './pathnameWarning';

const BEFORE_BOOT = new Date('2020-01-01T00:00:00Z');
const HREF = 'http://user:pw@localhost:3333/user/1?q=1#top';

let dir: string;
let files = 0;
const warn = spyOn(console, 'warn').mockImplementation(() => {});

beforeAll(() => {
  // Outside `src/`, where every file counts as the framework's own.
  dir = mkdtempSync(path.join(import.meta.dir, '..', '..', '.mochi-pathname-warning-'));
});
beforeEach(() => warn.mockClear());
afterAll(() => {
  warn.mockRestore();
  rmSync(dir, { recursive: true, force: true });
});

const warnings = (): string[] => warn.mock.calls.map((call) => String(call[1]));
const locations = (): string[] => warnings().map((text) => text.split(' reads ')[0]!);
const event = (route: string | null = '/user/:id', url = new URL(HREF)): MochiEvent => ({
  request: new Request(url),
  url,
  route,
  params: { id: '1' },
  server: undefined as unknown as Server<undefined>,
  locals: {},
  kind: 'page',
  isWarmup: false,
});
const inContext = <T>(seen: MochiEvent, run: (seen: MochiEvent) => T): T =>
  requestContext.run({ request: seen.request, url: seen.url, route: seen.route, params: seen.params, locals: seen.locals } as unknown as MochiRequestContext, () => run(seen));
const ok = async (): Promise<Response> => new Response('ok');

async function save(file: string, source: string, modified = BEFORE_BOOT): Promise<void> {
  await Bun.write(file, source);
  utimesSync(file, modified, modified);
}

/** Imports `source` as an app module, with the location of the line marked `HERE`. */
async function app<T = { handle: Handle }>(source: string, name = `app-${files++}.ts`): Promise<T & { file: string; here: string }> {
  const file = path.join(dir, name);
  await save(file, source);
  const line = source.split('\n').findIndex((text) => text.includes('HERE')) + 1;
  return { ...((await import(file)) as T), file, here: `${relForDisplay(file)}:${line}` };
}

const handleSource = (...body: string[]): string => ['interface Unused { gone: true }', 'export const handle = async ({ event, resolve }: any) => {', ...body, '};'].join('\n');

describe('what counts as a read in middleware', () => {
  test('the unsafe example in the docs prints the documented warning', async () => {
    const [source] = await docsBlocks('120-middleware.md', 'const onlyPathname: Handle');
    const { onlyPathname, file } = await app<{ onlyPathname: Handle }>(source!);
    await watchHandle(onlyPathname)({ event: event('/admin/*', new URL('http://localhost/open')), resolve: ok });
    const markdown = await Bun.file(path.join(import.meta.dir, '..', '..', '..', 'docs', '120-middleware.md')).text();
    const documented = markdown.match(/^\[mochi\] (src\/handle\.ts:.*)$/m)![1]!;
    expect(warnings()).toEqual([documented.replace('src/handle.ts', relForDisplay(file))]);
    expect(warnings()[0]).not.toContain('\\');
  });

  test.each([
    ['destructuring', ['  const { pathname } = event.url; // HERE', '  return pathname ? resolve(event) : null;']],
    ['destructuring over several lines', ['  const {', '    search,', '    pathname, // HERE', '  } = event.url;', '  return pathname + search ? resolve(event) : null;']],
    [
      'a condition over several lines',
      ['  if (', "    event.kind === 'page' &&", "    event.url.pathname.startsWith('/admin') // HERE", '  ) {', '    return null;', '  }', '  return resolve(event);'],
    ],
    ['the shared request context', ['  event.locals.path = getRequestContext().url.pathname; // HERE', '  return resolve(event);']],
    ['a handle that returns without resolve()', ["  return new Response(event.url.pathname.startsWith('/admin') ? 'yes' : 'no'); // HERE"]],
    ['a read after an await', ['  await Bun.sleep(1);', '  event.locals.path = event.url.pathname; // HERE', '  return resolve(event);']],
    ['a URLPattern', ["  if (new URLPattern({ pathname: '/admin/*' }).test(event.url)) return null; // HERE", '  return resolve(event);']],
    ['Reflect.get', ["  event.locals.path = Reflect.get(event.url, 'pathname'); // HERE", '  return resolve(event);']],
    [
      'a read with an error-stack hook installed',
      ['  Error.prepareStackTrace = () => "custom";', '  event.locals.path = event.url.pathname; // HERE', '  Error.prepareStackTrace = undefined;', '  return resolve(event);'],
    ],
    [
      'a read with a short stack limit',
      ['  Error.stackTraceLimit = 2;', '  event.locals.path = event.url.pathname; // HERE', '  Error.stackTraceLimit = 10;', '  return resolve(event);'],
    ],
  ])('warns for %s', async (_name, body) => {
    const { handle, here } = await app(`import { getRequestContext } from 'mochi-framework';\n${handleSource(...body)}`);
    await inContext(event(), (seen) => watchHandle(handle)({ event: seen, resolve: ok }));
    expect(locations()).toEqual([here]);
  });

  test('names a helper of the app, not its caller', async () => {
    const { handle, here } = await app(
      [
        'const isAdmin = (url: URL) => url.pathname.startsWith("/admin"); // HERE',
        'export const handle = ({ event, resolve }: any) => (isAdmin(event.url) ? null : resolve(event));',
      ].join('\n'),
    );
    await watchHandle(handle)({ event: event(), resolve: ok });
    expect(locations()).toEqual([here]);
  });

  test('warns for a route with a wildcard and not for an exact route, an unmatched one or production', async () => {
    const { handle, here } = await app(handleSource('  event.locals.path = event.url.pathname; // HERE', '  return resolve(event);'));
    await watchHandle(handle)({ event: event('/user'), resolve: ok });
    await watchHandle(handle)({ event: event(null), resolve: ok });
    await handle({ event: event(), resolve: ok });
    expect(warnings()).toEqual([]);
    await watchHandle(handle)({ event: event('/files/*'), resolve: ok });
    expect(locations()).toEqual([here]);
  });

  test('warns once per line, whatever the route and the request', async () => {
    const { handle, file } = await app(
      handleSource('  event.locals.a = event.url.pathname;', '  event.locals.b = event.url.pathname + event.url.pathname;', '  return resolve(event);'),
    );
    const watched = watchHandle(handle);
    await watched({ event: event(), resolve: ok });
    await watched({ event: event(), resolve: ok });
    await watched({ event: event('/files/*'), resolve: ok });
    expect(locations()).toEqual([3, 4].map((line) => `${relForDisplay(file)}:${line}`));
  });

  test('stays silent for Mochi, for a dependency and for the uses of a URL that do not expose the pathname', async () => {
    await Bun.write(path.join(dir, 'node_modules', 'some-router', 'index.js'), 'export const area = (url) => url.pathname.split("/")[1];\n');
    const { handle } = await app(
      [
        "import { area } from 'some-router';",
        'export const handle = async ({ event, resolve }: any) => {',
        '  event.locals.area = area(event.url);',
        '  void [event.url.href, `${event.url}`, new URL("/x", event.url), JSON.stringify(event.url), Bun.inspect(event.url), { ...event.url }];',
        '  return resolve(event);',
        '};',
      ].join('\n'),
    );
    const mochiRead: Handle = ({ event, resolve }) => (event.url.pathname ? resolve(event) : new Response());
    const seen = event();
    await watchHandle(sequence(handle, noCache, mochiRead))({ event: seen, resolve: ok });
    expect(seen.locals.area).toBe('user');
    expect(warnings()).toEqual([]);
  });
});

describe('a call that reads the route as well', () => {
  const block = 'return new Response("blocked");';
  test.each([
    ['the documented check', ['  if ([event.route, event.url.pathname].some((p) => p === "/admin" || p?.startsWith("/admin/"))) ' + block]],
    ['the pathname first', ['  if ([event.url.pathname, event.route].some((p) => p?.startsWith("/user"))) ' + block]],
    ['a destructured route', ['  const { url, route } = event;', '  if ([route, url.pathname].some((p) => p?.startsWith("/admin"))) ' + block]],
    ['a separate statement', ['  const { pathname } = event.url;', '  const { route } = event;', '  if (pathname.startsWith("/admin") || route?.startsWith("/admin")) ' + block]],
    ['the request context', ['  const { route, url } = getRequestContext();', '  if ([route, url.pathname].some((p) => p?.startsWith("/admin"))) ' + block]],
    ['an || that stops at the pathname', ['  if (event.url.pathname.startsWith("/user") || event.route?.startsWith("/user")) ' + block]],
    ['the same || over several lines', ['  const inside =', '    event.url.pathname.startsWith("/user") ||', '    event.route?.startsWith("/user");', '  if (inside) ' + block]],
    ['a route that is only logged', ['  event.locals.log = event.route;', '  if (event.url.pathname.startsWith("/admin")) ' + block]],
  ])('is silent for %s', async (_name, body) => {
    const { handle } = await app(`import { getRequestContext } from 'mochi-framework';\n${handleSource(...body, '  return resolve(event);')}`);
    await inContext(event(), (seen) => watchHandle(handle)({ event: seen, resolve: ok }));
    expect(warnings()).toEqual([]);
  });

  test('is silent for every example in the docs, whatever the request', async () => {
    const requests: Array<[url: string, route: string | null, params: Record<string, string>, kind?: MochiEventKind]> = [
      ['/admin/users/1', '/admin/users/:id', { id: '1' }],
      ['/open', '/admin/*', {}],
      ['/admin/login', '/admin/*', {}],
      ['/admin/settings', '/:section/settings', { section: 'admin' }],
      ['/%61dmin/settings', '/:section/settings', { section: 'admin' }],
      ['/admin/x', '/*', {}],
      ['/members/1', '/members/:id', { id: '1' }],
      ['/open', '/members/*', {}],
      ['/user/1', '/user/:id', { id: '1' }],
      ['/blog/x', '/blog/:slug', { slug: 'x' }],
      ['/_mochi/island/MemberList_a', '/_mochi/island/:componentName', { componentName: 'MemberList_a' }, 'island'],
      ['/admin/old-page', null, {}, 'fallback'],
    ];
    const inHandle = (body: string) => `export const example = async ({ event, resolve }: any) => {\n${body}\nreturn resolve(event);\n};`;
    const [adminOnly] = await docsBlocks('120-middleware.md', 'const adminOnly: Handle');
    const [paramCheck] = await docsBlocks('120-middleware.md', 'event.params.section');
    const withParam = adminOnly!.replace(/^ *const isInside = .*$/m, () => paramCheck!);
    expect(withParam).toContain('const isInside = isSection ||');
    const handles = [
      ...(await docsBlocks('120-middleware.md', ': Handle = ')).filter((block) => !block.includes('const onlyPathname')),
      ...(await docsBlocks('195-security.md', 'const membersOnly: Handle')),
      withParam,
      inHandle((await docsBlocks('120-middleware.md', "event.route === '/user/:id'"))[0]!),
      inHandle((await docsBlocks('120-middleware.md', 'mochi-ignore-pathname'))[0]!),
      // The docs describe these two in a sentence.
      inHandle("if (event.kind === 'fallback') return new Response('no');"),
      adminOnly!.replace(/^ *const isInside = .*$/m, "  const isInside = event.route === '/*' || inAdmin(event.route) || inAdmin(event.url.pathname);"),
    ];
    const protects = await docsBlocks('152-protection.md', 'protect:');
    expect([handles.length, protects.length]).toEqual([11, 3]);

    let isAllowed = false;
    Object.assign(globalThis, { isAdmin: () => isAllowed, isMember: () => isAllowed, loadUser: () => ({}) });
    const runs: Array<(request: (typeof requests)[number]) => unknown> = [];
    for (const source of handles) {
      const exported = Object.values(await app<Record<string, unknown>>(source)).find((value) => typeof value === 'function') as Handle;
      runs.push(([url, route, params, kind = 'page']) => watchHandle(exported)({ event: { ...event(route, new URL(url, 'http://localhost')), params, kind }, resolve: ok }));
    }
    for (const block of protects) {
      const { options } = await app<{ options: { protection: ResolvedProtectionOptions } }>(`export const options = { ${block} };`);
      runs.push(([url, route, params, kind = 'page']) =>
        watchProtection(options.protection).protect!({ kind, route, params, url: new URL(url, 'http://localhost'), request: new Request(HREF) } as MochiProtectionContext),
      );
    }
    for (isAllowed of [false, true]) {
      for (const run of runs) {
        for (const request of requests) {
          await run(request);
        }
      }
    }
    expect(warnings()).toEqual([]);
  });

  test('is silent for parameters that destructure both', async () => {
    const { handle } = await app(
      "export const handle = async ({ event: { url, route }, event, resolve }: any) => (url.pathname === '/admin' || route === '/admin' ? null : resolve(event));",
    );
    await watchHandle(handle)({ event: event(), resolve: ok });
    expect(warnings()).toEqual([]);
  });

  test.each([
    [
      'a request let through on the pathname before the route is read',
      ['  if (event.url.pathname.startsWith("/user")) return resolve(event); // HERE', '  if (event.route?.startsWith("/admin")) ' + block],
    ],
    [
      'a route read after resolve()',
      [
        '  if (event.url.pathname.startsWith("/admin")) ' + block + ' // HERE',
        '  const response = await resolve(event);',
        '  event.locals.log = event.route;',
        '  return response;',
      ],
    ],
    ['the params, which do not say which route runs', ['  if (event.params.id !== "2" && event.url.pathname.startsWith("/admin")) ' + block + ' // HERE']],
    ['the kind', ['  if (event.kind === "page" && event.url.pathname.startsWith("/admin")) ' + block + ' // HERE']],
    ['a handle that throws', ['  if (event.url.pathname.startsWith("/user")) throw new Error("no"); // HERE']],
  ])('still warns for %s', async (_name, body) => {
    const { handle, here } = await app(handleSource(...body, '  return resolve(event);'));
    await Promise.resolve(watchHandle(handle)({ event: event(), resolve: ok })).catch(() => {});
    expect(locations()).toEqual([here]);
  });

  test('does not silence another handle in the same sequence()', async () => {
    const reads = await app(handleSource('  if ([event.route, event.url.pathname].includes("/admin")) return null;', '  return resolve(event);'));
    const misses = await app(handleSource('  if (event.url.pathname === "/admin") return null; // HERE', '  return resolve(event);'));
    for (const handles of [
      [reads.handle, misses.handle],
      [misses.handle, reads.handle],
      [reads.handle, misses.handle, reads.handle],
    ]) {
      warn.mockClear();
      await save(misses.file, await Bun.file(misses.file).text(), new Date(BEFORE_BOOT.getTime() + files++ * 1000));
      await watchHandle(sequence(...handles))({ event: event(), resolve: ok });
      expect(locations()).toEqual([misses.here]);
    }
  });

  test('is judged when the handle decides, not at the read', async () => {
    const seen: number[] = [];
    const { handle } = await app(handleSource('  event.locals.path = event.url.pathname;', '  event.locals.probe();', '  return resolve(event);'));
    await watchHandle(handle)({ event: { ...event(), locals: { probe: () => seen.push(warnings().length) } }, resolve: async () => (seen.push(warnings().length), ok()) });
    expect(seen).toEqual([0, 1]);
  });
});

describe('when a handle has called resolve()', () => {
  const reader = (when: string) => handleSource(`  ${when}`);

  test('a read after resolve() is silent, awaited or not', async () => {
    const { handle } = await app(reader('const response = resolve(event); event.locals.path = event.url.pathname; await response; return event.url.pathname && response;'));
    await watchHandle(handle)({ event: event(), resolve: ok });
    expect(warnings()).toEqual([]);
  });

  test('transformPage and work left running after the handle returned are silent', async () => {
    const { handle } = await app(
      [
        'export const late: Promise<unknown>[] = [];',
        handleSource(
          '  late.push(Bun.sleep(20).then(() => event.url.pathname));',
          "  if (event.url.search) return new Response('blocked');",
          '  return resolve(event, { transformPage: ({ html }) => html + event.url.pathname });',
        ),
      ].join('\n'),
    );
    const response = await watchHandle(handle)({ event: event(), resolve: ok });
    expect(await response.text()).toBe('blocked');
    const transformed = watchHandle(handle)({
      event: event('/user/:id', new URL('http://localhost/user/1')),
      resolve: async (_event, opts) => new Response(await opts!.transformPage!({ html: 'page ', done: true })),
    });
    expect(await (await transformed).text()).toBe('page /user/1');
    await Bun.sleep(40);
    expect(warnings()).toEqual([]);
  });

  test('an inner handle still warns while the outer one waits, and the outer one stays silent after it', async () => {
    const outer = await app(reader('const response = await resolve(event); event.locals.path = event.url.pathname; return response;'));
    // The inner handle blocks the request, so the final resolve() never runs.
    const inner = await app(reader("await Bun.sleep(1); return event.url.pathname ? new Response('blocked') : resolve(event); // HERE"));
    for (const [nested, name] of [
      [sequence(outer.handle, inner.handle), 'flat'],
      [sequence(outer.handle, sequence(sequence(noCache, inner.handle), noCache)), 'nested'],
    ] as const) {
      warn.mockClear();
      await save(inner.file, await Bun.file(inner.file).text(), new Date(BEFORE_BOOT.getTime() + files++ * 1000));
      const response = await watchHandle(nested)({ event: event(), resolve: ok });
      expect(await response.text(), name).toBe('blocked');
      expect(locations(), name).toEqual([inner.here]);
    }
  });

  test('an outer handle that reads before resolve() warns too, and concurrent requests do not mix', async () => {
    const slow = await app(reader('await Bun.sleep(event.locals.wait); event.locals.path = event.url.pathname; return resolve(event); // HERE'));
    const after = await app(reader('const response = await resolve(event); event.locals.path = event.url.pathname; return response;'));
    const watched = watchHandle(sequence(slow.handle, after.handle));
    await Promise.all([20, 0, 10].map((wait) => watched({ event: { ...event(), locals: { wait } }, resolve: () => Bun.sleep(15).then(ok) })));
    expect(locations()).toEqual([slow.here]);
  });

  test('sequence() keeps its order and its option merging', async () => {
    const order: string[] = [];
    const step =
      (name: string): Handle =>
      async ({ event, resolve }) => {
        order.push(`${name} in`);
        const response = await resolve(event, { transformPage: ({ html }) => `${name}(${html})` });
        order.push(`${name} out`);
        return response;
      };
    const run = async (handle: Handle) =>
      (await handle({ event: event(), resolve: async (_event, opts) => new Response(await opts!.transformPage!({ html: 'x', done: true })) })).text();
    const composed = sequence(step('a'), sequence(step('b'), step('c')));
    const plain = await run(composed);
    const plainOrder = order.splice(0);
    expect(await run(watchHandle(composed))).toBe(plain);
    expect(order).toEqual(plainOrder);
  });

  test('an error from a handle reaches the caller', async () => {
    const { handle } = await app(reader("throw new Error('from the app');"));
    expect(async () => watchHandle(handle)({ event: event(), resolve: ok })).toThrow('from the app');
  });
});

describe('the ignore comment', () => {
  const read = 'event.locals.path = event.url.pathname;';
  test.each([
    ['a line comment on the same line', [`  ${read} // mochi-ignore-pathname: only logged`]],
    ['a block comment on the same line', [`  /* mochi-ignore-pathname: only logged */ ${read}`]],
    ['a line comment above', ['  // mochi-ignore-pathname: only logged', `  ${read}`]],
    ['a block comment above', ['  /* mochi-ignore-pathname: only logged */', `  ${read}`]],
    ['no reason', ['  // mochi-ignore-pathname', `  ${read}`]],
  ])('%s silences the read', async (_name, body) => {
    const { handle } = await app(handleSource(...body, '  return resolve(event);'));
    await watchHandle(handle)({ event: event(), resolve: ok });
    expect(warnings()).toEqual([]);
  });

  test.each([
    ['two lines above', ['  // mochi-ignore-pathname: too far', '', `  ${read} // HERE`]],
    ['at the end of the line above, which is that line’s own', [`  ${read} // mochi-ignore-pathname: only logged`, `  ${read} // HERE`]],
    ['outside a comment', [`  event.locals.note = 'mochi-ignore-pathname'; ${read} // HERE`]],
    ['with another name', [`  ${read} // HERE mochi-ignore-pathnames`]],
  ])('it does not count %s', async (_name, body) => {
    const { handle, here } = await app(handleSource(...body, '  return resolve(event);'));
    await watchHandle(handle)({ event: event(), resolve: ok });
    expect(locations()).toEqual([here]);
  });
});

// The running copy of an edited handle keeps its old line numbers until a restart.
describe('an edit during a session', () => {
  const lines = ['  // mochi-ignore-pathname: only logged', '  event.locals.path = event.url.pathname;', '  return resolve(event);'];
  const later = (n: number) => new Date(Date.now() + n * 1000);

  test('checks the line again, and an edit that fixes, silences or moves it does not warn', async () => {
    const { handle, file } = await app(handleSource(...lines));
    const watched = watchHandle(handle);
    const run = async () => {
      warn.mockClear();
      await watched({ event: event(), resolve: ok });
      return locations();
    };
    const here = `${relForDisplay(file)}:4`;
    expect(await run()).toEqual([]);

    await save(file, handleSource('  // no longer silenced', ...lines.slice(1)), later(1));
    expect(await run()).toEqual([here]);
    expect(await run()).toEqual([]);

    await save(file, handleSource('  // no longer silenced', '  event.locals.path = event.route;', '  return resolve(event);'), later(2));
    expect(await run()).toEqual([]);

    await save(file, handleSource(...lines), later(3));
    expect(await run()).toEqual([]);

    await save(file, handleSource('  // no longer silenced', '  event.locals.added = true;', ...lines.slice(1)), later(4));
    expect(await run()).toEqual([]);
  });
});

describe('a request never breaks', () => {
  test('a missing source file, a frozen URL and a replaced URL stay silent', async () => {
    const { handle, file } = await app(handleSource('  event.locals.path = event.url.pathname;', '  return resolve(event);'));
    rmSync(file);
    const seen = event();
    expect((await watchHandle(handle)({ event: seen, resolve: ok })).status).toBe(200);
    expect(seen.locals.path).toBe('/user/1');
    const frozen = event('/user/:id', Object.freeze(new URL(HREF)));
    await watchHandle(handle)({ event: frozen, resolve: ok });
    expect(frozen.locals.path).toBe('/user/1');
    await watchHandle(handle)({ event: { ...event(), url: { pathname: '/custom' } as URL }, resolve: ok });
    expect(warnings()).toEqual([]);
  });

  test('restores the error-stack settings', async () => {
    const { handle } = await app(handleSource('  event.locals.path = event.url.pathname;', '  return resolve(event);'));
    const before = [Error.prepareStackTrace, Error.stackTraceLimit];
    await watchHandle(handle)({ event: event(), resolve: ok });
    expect(warnings()).toHaveLength(1);
    expect([Error.prepareStackTrace, Error.stackTraceLimit]).toEqual(before);
  });
});

describe('event still behaves like a plain object', () => {
  test('keys, spread, JSON, equality, printing and writing', async () => {
    const plain = event();
    const seen = event();
    await watchHandle(({ event: given, resolve }) => {
      expect(given).toBe(seen);
      expect(Object.keys(given)).toEqual(Object.keys(plain));
      expect(Bun.inspect(given)).toBe(Bun.inspect(plain));
      expect(inspect(given)).toBe(inspect(plain));
      expect(JSON.stringify(given)).toBe(JSON.stringify(plain));
      const copy = { ...given };
      expect(Object.getOwnPropertyDescriptor(copy, 'route')).toEqual(Object.getOwnPropertyDescriptor(plain, 'route')!);
      expect(Object.getOwnPropertySymbols(copy)).toEqual([]);
      (given as { route: string }).route = '/changed';
      expect(given.route).toBe('/changed');
      return resolve(given);
    })({ event: seen, resolve: ok });
  });

  test('printing the event does not count as reading the route', async () => {
    const { handle, here } = await app(handleSource('  Bun.inspect(event);', '  if (event.url.pathname === "/admin") return null; // HERE', '  return resolve(event);'));
    await watchHandle(handle)({ event: event(), resolve: ok });
    expect(locations()).toEqual([here]);
  });
});

describe('event.url still behaves like a URL', () => {
  const watchedUrl = (): URL => {
    const url = new URL(HREF);
    void watchHandle(ok)({ event: event('/user/:id', url), resolve: ok });
    expect(Object.hasOwn(url, 'pathname')).toBe(true);
    return url;
  };
  const uses: Array<[string, (url: URL) => unknown]> = [
    [
      'every property',
      (url) => ['href', 'origin', 'protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash'].map((key) => url[key as keyof URL]),
    ],
    ['searchParams', (url) => [url.searchParams.get('q'), (url.searchParams.set('q', '2'), url.href)]],
    ['writing the pathname', (url) => ((url.pathname = '/a b/../c'), [url.pathname, url.href])],
    ['writing href', (url) => ((url.href = 'https://other.test/z'), [url.pathname, url.host])],
    ['instanceof and the class tag', (url) => [url instanceof URL, Object.prototype.toString.call(url), Object.getPrototypeOf(url) === URL.prototype]],
    ['strings', (url) => [String(url), `${url}`, url.toString(), url.toJSON(), JSON.stringify({ url })]],
    ['keys, entries and a spread', (url) => [Object.keys(url), Object.entries(url), { ...url }, Object.assign({}, url), 'pathname' in url]],
    ['a relative URL and a clone', (url) => [new URL('/x', url).href, new URL('../y', url).href, new URL(url).pathname, URL.parse('z', url)?.href]],
    [
      'Request, redirect and URLPattern',
      (url) => [new Request(url).url, Response.redirect(url.href).headers.get('location'), new URLPattern({ pathname: '/user/:id' }).exec(url)?.pathname.groups],
    ],
    ['inspection', (url) => [Bun.inspect(url), inspect(url)]],
    [
      'equality',
      (url) => [Bun.deepEquals(url, new URL(HREF)), Bun.deepEquals(url, new URL(HREF), true), isDeepStrictEqual(url, new URL(HREF)), Bun.deepEquals(url, new URL('http://x.test'))],
    ],
    [
      'structuredClone',
      (url) => {
        try {
          return structuredClone(url);
        } catch (err) {
          return String(err);
        }
      },
    ],
  ];

  test.each(uses)('%s', (_name, use) => {
    expect(use(watchedUrl())).toEqual(use(new URL(HREF)));
  });

  test('a detached getter and a revoked receiver fail the way the native one does', () => {
    const derived = (url: URL) => Object.create(url) as URL;
    expect(() => derived(new URL(HREF)).pathname).toThrow(TypeError);
    expect(() => derived(watchedUrl()).pathname).toThrow(TypeError);
  });
});

describe('protect() and blockedMessage()', () => {
  const context = (route: string | null = '/user/:id'): MochiProtectionContext => ({ kind: 'page', route, params: { id: '1' }, url: new URL(HREF), request: new Request(HREF) });
  type Callbacks = Pick<ResolvedProtectionOptions, 'protect'> & { blockedMessage: (ctx: MochiProtectionContext) => string };
  const watched = (callbacks: Partial<Callbacks>) => watchProtection(callbacks as unknown as ResolvedProtectionOptions) as unknown as Callbacks;

  test('warns for the pathname and names route', async () => {
    const { file, ...callbacks } = await app<Callbacks>(
      [
        'export const protect = ({ url: { pathname }, kind }: any) => {',
        "  if (kind === 'api') return true;",
        "  return pathname.startsWith('/admin');",
        '};',
        'export const blockedMessage = (ctx: any) =>',
        '  `${ctx.url.pathname} ${ctx.params.id}`;',
      ].join('\n'),
    );
    const { protect, blockedMessage } = watched(callbacks);
    expect(protect!(context())).toBe(false);
    expect(blockedMessage(context())).toBe('/user/1 1');
    const start = (line: number) => `${relForDisplay(file)}:${line} reads \`url.pathname\`, but never \`route\`, on the route '/user/:id'.`;
    expect(warnings()).toEqual([expect.stringContaining(start(1)), expect.stringContaining(start(6))]);
    expect(warnings()[0]).toContain('check `route` too');
  });

  test('stays silent when the call reads the route', async () => {
    const both = watched(await app<Callbacks>('export const protect = ({ url, route }: any) => [url.pathname, route].some((p) => p?.startsWith("/user"));'));
    expect(both.protect!(context())).toBe(true);
    const short = watched(await app<Callbacks>('export const protect = (ctx: any) => ctx.url.pathname.startsWith("/user") || ctx.route?.startsWith("/user");'));
    expect(short.protect!(context())).toBe(true);
    expect(warnings()).toEqual([]);
  });

  test('protect() does not vouch for blockedMessage(), which gets the same context', async () => {
    const { protect, blockedMessage } = watched(
      await app<Callbacks>('export const protect = (ctx: any) => ctx.route !== null;\nexport const blockedMessage = (ctx: any) => ctx.url.pathname;'),
    );
    const ctx = context();
    protect!(ctx);
    blockedMessage(ctx);
    expect(locations()).toHaveLength(1);
  });

  test('stays silent on an exact route, in the fallback, behind a comment and for the other fields', async () => {
    const { protect } = watched(await app<Callbacks>('export const protect = ({ url }: any) => url.pathname === "/admin";'));
    protect!(context('/user'));
    protect!(context(null));
    const ignored = watched(await app<Callbacks>('// mochi-ignore-pathname: only the wording\nexport const blockedMessage = ({ url }: any) => url.pathname;'));
    ignored.blockedMessage(context());
    const other = watched(
      await app<Callbacks>('export const protect = (ctx: any) => { Bun.inspect(ctx); return ctx.kind === "api" || ctx.params.id === "2" || ctx.url.search === ""; };'),
    );
    other.protect!(context());
    expect(warnings()).toEqual([]);
  });

  test('the context looks the same, and a string message and a missing protect() stay as they are', () => {
    const ctx = context();
    watchProtection({
      protect: (seen: MochiProtectionContext) => {
        expect(Object.keys(seen)).toEqual(Object.keys(ctx));
        expect({ ...seen }).toEqual(ctx);
        expect(Bun.inspect(seen)).toBe(Bun.inspect(ctx));
        return true;
      },
    } as ResolvedProtectionOptions).protect!(ctx);
    const plain = watchProtection({ blockedMessage: 'text' } as ResolvedProtectionOptions);
    expect(plain.protect).toBeUndefined();
    expect(plain.blockedMessage).toBe('text');
  });
});

test('a bundle with a sourcemap reports the original line', async () => {
  const { here, file } = await app(
    [
      `import { watchHandle } from ${JSON.stringify(path.join(import.meta.dir, 'pathnameWarning.ts'))};`,
      'interface Unused { gone: true }',
      'export const handle = watchHandle(async ({ event, resolve }) => {',
      '  event.locals.path = event.url.pathname; // HERE',
      '  return resolve(event);',
      '});',
    ].join('\n'),
  );
  const outdir = path.join(dir, 'dist');
  const built = await Bun.build({ entrypoints: [file], target: 'bun', outdir, sourcemap: 'linked', minify: true });
  const { handle } = (await import(built.outputs[0]!.path)) as { handle: Handle };
  await handle({ event: event(), resolve: ok });
  expect(locations()).toEqual([here]);
});
