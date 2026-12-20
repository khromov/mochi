import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type Exchange, type ParityServer, ORIGIN, capture, compareExchanges } from './parity';

const dir = mkdtempSync(path.join(os.tmpdir(), 'mochi-parity-unit-'));
const untyped = path.join(dir, 'CNAME');
writeFileSync(untyped, 'example.com\n');

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  routes: { '/static': new Response(Bun.file(untyped)) },
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === '/handler') {
      return new Response(Bun.file(untyped));
    }
    if (url.pathname === '/page') {
      return new Response(`<a href="${url.origin}/x" signed-props="${crypto.randomUUID()}" data-keep="1"><script nonce="${crypto.randomUUID()}"></script></a>`, {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    return Response.json({ origin: url.origin, echo: req.headers.get('x-origin') });
  },
});
const target: ParityServer = { origin: `http://127.0.0.1:${server.port}`, output: () => '', stop: async () => {} };

afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

function exchange(overrides: Partial<Exchange>): Exchange {
  return { key: '/', status: 200, headers: { 'content-type': 'text/plain' }, validator: 'none', body: 'same', ...overrides };
}

describe('capture', () => {
  test('replaces the server origin and per-request attributes, and nothing else', async () => {
    const [page, json] = await capture(target, [{ path: '/page' }, { path: '/json', headers: { 'x-origin': ORIGIN } }]);
    expect(page!.body).toBe('<a href="<origin>/x" signed-props="<signed-props>" data-keep="1"><script nonce="<nonce>"></script></a>');
    expect(JSON.parse(json!.body)).toEqual({ origin: ORIGIN, echo: ORIGIN });
  });

  // Pins the Bun behaviour behind `untypedDisposition()`: when this fails, Bun changed and the known difference can go.
  test('Bun names an untyped file served from a fetch handler, but not from a static route', async () => {
    const [handler, fromStatic] = await capture(target, [{ path: '/handler' }, { path: '/static' }]);
    expect(handler!.headers['content-disposition']).toBe('inline; filename="CNAME"');
    expect(fromStatic!.headers['content-disposition']).toBeNull();
  });
});

describe('compareExchanges', () => {
  test('is empty for identical exchanges', () => {
    expect(compareExchanges([exchange({})], [exchange({})])).toEqual([]);
  });

  test('reports each differing field, with an excerpt around the first differing byte of a body', () => {
    const production = [exchange({ key: '/a', body: 'hello world' }), exchange({ key: '/gone' })];
    const binary = [exchange({ key: '/a', status: 500, validator: 'etag', headers: { 'content-type': 'text/html' }, body: 'hello there' }), exchange({ key: '/new' })];
    expect(compareExchanges(production, binary)).toEqual([
      { key: '/a', field: 'status', production: 200, binary: 500 },
      { key: '/a', field: 'validator', production: 'none', binary: 'etag' },
      { key: '/a', field: 'content-type', production: 'text/plain', binary: 'text/html' },
      { key: '/a', field: 'body', production: '@6: hello world', binary: '@6: hello there' },
      { key: '/gone', field: 'missing', production: 200, binary: null },
      { key: '/new', field: 'missing', production: null, binary: 200 },
    ]);
  });
});
