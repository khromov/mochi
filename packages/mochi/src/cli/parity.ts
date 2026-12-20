import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CLI = path.join(import.meta.dir, 'cli.js');

/** Stands for the server's own origin in request headers and bodies, and replaces it in recorded responses. */
export const ORIGIN = '<origin>';
/** Replaces the server's own `host:port` in recorded responses, where it appears without the scheme. */
export const HOST = '<host>';

/** Attributes whose value is minted per request, so two correct servers never render the same bytes for them. */
export const VOLATILE_ATTRIBUTES: readonly string[] = ['signed-props', 'nonce'];

export type CompileMode = 'bytecode' | 'aot';

export interface ParityRequest {
  /** Path and query, e.g. `/robots.txt`. Also the exchange's key unless `name` is set. */
  path: string;
  name?: string;
  method?: string;
  /** `ORIGIN` in a value is replaced by the server's origin. */
  headers?: Record<string, string>;
  body?: string;
  /** Repeats the request with the validator the response carried, recorded under `<key> revalidated`. */
  revalidate?: boolean;
  /** Fetches the same-origin scripts, stylesheets, images and server islands an HTML response references. */
  follow?: boolean;
  /** Opens a WebSocket, sends each message once open, and records frames until `frames` arrive or the socket closes. */
  websocket?: { send: string[]; frames: number };
}

export interface Exchange {
  key: string;
  status: number;
  headers: Record<string, string | null>;
  validator: 'etag' | 'last-modified' | 'both' | 'none';
  body: string;
}

export interface ParityDifference {
  key: string;
  field: string;
  production: string | number | null;
  binary: string | number | null;
}

export interface ParityServer {
  origin: string;
  output(): string;
  stop(): Promise<void>;
}

export interface StartOptions {
  /** Extra environment for the server; both servers of a comparison should get the same. */
  env?: Record<string, string>;
  /** Path whose answer (any status) means the server is up. Default `/`. */
  readyPath?: string;
  timeoutMs?: number;
}

const COMPARED_HEADERS = ['content-type', 'cache-control', 'content-disposition', 'location', 'content-range'];

export function freePort(): number {
  const listener = Bun.listen({ hostname: '127.0.0.1', port: 0, socket: { data() {} } });
  const port = listener.port;
  listener.stop(true);
  return port;
}

/** Runs `mochi-framework build` in `app` with the given flags, e.g. `['--compile', '--aot', '--outfile', file]`. */
export async function buildApp(app: string, flags: string[] = []): Promise<void> {
  const proc = Bun.spawn([process.execPath, CLI, 'build', ...flags], {
    cwd: app,
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, NODE_ENV: 'production' },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) {
    throw new Error(`mochi-framework build ${flags.join(' ')} exited ${code}:\n${stdout}\n${stderr}`);
  }
}

export async function compileApp(app: string, mode: CompileMode, outfile: string, flags: string[] = []): Promise<string> {
  await buildApp(app, ['--compile', '--outfile', outfile, ...(mode === 'aot' ? ['--aot'] : []), ...flags]);
  return outfile;
}

/** Copies an app beside itself, without build output, so a test can build it without touching the checkout. */
export function copyApp(app: string): string {
  const copy = mkdtempSync(path.join(app, '.mochi-parity-'));
  for (const name of readdirSync(app)) {
    // tsconfig.json stays behind so a relative `extends` still resolves: Bun finds the original by walking up.
    const skip = name === 'node_modules' || name === '.mochi' || name.startsWith('.mochi-') || name === '.db' || name === '.git' || name === 'tsconfig.json';
    if (!skip) {
      cpSync(path.join(app, name), path.join(copy, name), { recursive: true });
    }
  }
  return copy;
}

export function startProduction(app: string, entry = 'src/index.ts', options: StartOptions = {}): Promise<ParityServer> {
  return start([process.execPath, entry], app, options);
}

/** Copies the binary into an empty temporary directory, with only `beside` (paths relative to `app`) next to it, and starts it there. */
export async function startBinary(binary: string, options: StartOptions & { app?: string; beside?: string[] } = {}): Promise<ParityServer> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mochi-parity-bin-'));
  const copy = path.join(dir, path.basename(binary));
  copyFileSync(binary, copy);
  chmodSync(copy, 0o755);
  for (const file of options.beside ?? []) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    cpSync(path.join(options.app ?? '.', file), path.join(dir, file), { recursive: true });
  }
  const server = await start([copy], dir, options).catch((error: unknown) => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  });
  return {
    ...server,
    stop: async () => {
      await server.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    },
  };
}

async function start(cmd: string[], cwd: string, options: StartOptions): Promise<ParityServer> {
  const port = freePort();
  const origin = `http://127.0.0.1:${port}`;
  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    // HOST binds apps that read it to loopback, so Windows Firewall doesn't prompt for each new executable.
    env: { ...process.env, NODE_ENV: 'production', PORT: String(port), HOST: '127.0.0.1', ...options.env },
  });
  let output = '';
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) {
      output = (output + decoder.decode(chunk, { stream: true })).slice(-16_000);
    }
  };
  // Drained continuously, as a logging server blocks once a full pipe stops being read.
  void drain(proc.stdout);
  void drain(proc.stderr);
  const stop = async () => {
    proc.kill();
    await proc.exited;
  };
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`${cmd.join(' ')} exited ${proc.exitCode} before it answered:\n${output}`);
    }
    try {
      // A short timeout, as Windows takes about 2 s to refuse a connection to a closed localhost port.
      await fetch(`${origin}${options.readyPath ?? '/'}`, { redirect: 'manual', signal: AbortSignal.timeout(250) });
      return { origin, output: () => output, stop };
    } catch {
      await Bun.sleep(50);
    }
  }
  await stop();
  throw new Error(`${cmd.join(' ')} did not answer on ${origin}:\n${output}`);
}

/** Sends every request to the server and records the parts of each answer a comparison looks at. */
export async function capture(server: ParityServer, requests: readonly ParityRequest[]): Promise<Exchange[]> {
  const exchanges: Exchange[] = [];
  for (const request of requests) {
    const key = request.name ?? request.path;
    if (request.websocket) {
      exchanges.push(await websocketExchange(server.origin, key, request));
      continue;
    }
    const headers = withOrigin(request.headers ?? {}, server.origin);
    const init = { method: request.method, headers, body: request.body?.replaceAll(ORIGIN, server.origin) };
    const { exchange, response, text } = await httpExchange(server.origin, key, request.path, init);
    exchanges.push(exchange);
    if (request.revalidate) {
      const etag = response.headers.get('etag');
      const lastModified = response.headers.get('last-modified');
      const condition: Record<string, string> = etag ? { 'if-none-match': etag } : lastModified ? { 'if-modified-since': lastModified } : {};
      exchanges.push((await httpExchange(server.origin, `${key} revalidated`, request.path, { ...init, headers: { ...headers, ...condition } })).exchange);
    }
    if (request.follow && text !== undefined && exchange.headers['content-type']?.includes('text/html')) {
      exchanges.push(...(await follow(server.origin, key, references(text, server.origin))));
    }
  }
  return exchanges;
}

function withOrigin(headers: Record<string, string>, origin: string): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => [name, value.replaceAll(ORIGIN, origin)]));
}

async function httpExchange(origin: string, key: string, url: string, init: RequestInit) {
  const response = await fetch(`${origin}${url}`, { ...init, redirect: 'manual', signal: AbortSignal.timeout(15_000) });
  const bytes = new Uint8Array(await response.arrayBuffer());
  let text: string | undefined;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    text = undefined;
  }
  const headers: Record<string, string | null> = {};
  for (const name of COMPARED_HEADERS) {
    const value = response.headers.get(name);
    headers[name] = value === null ? null : ownAddress(value, origin);
  }
  const etag = response.headers.has('etag');
  const lastModified = response.headers.has('last-modified');
  const exchange: Exchange = {
    key,
    status: response.status,
    headers,
    validator: etag && lastModified ? 'both' : etag ? 'etag' : lastModified ? 'last-modified' : 'none',
    body:
      text === undefined
        ? `sha256:${new Bun.CryptoHasher('sha256').update(bytes).digest('hex')} (${bytes.length} bytes)`
        : normalise(text, origin, headers['content-type'] ?? null),
  };
  return { exchange, response, text };
}

function ownAddress(text: string, origin: string): string {
  return text.replaceAll(origin, ORIGIN).replaceAll(new URL(origin).host, HOST);
}

function normalise(text: string, origin: string, contentType: string | null): string {
  const local = ownAddress(text, origin);
  if (!contentType?.includes('text/html')) {
    return local;
  }
  let rewriter = new HTMLRewriter();
  for (const name of VOLATILE_ATTRIBUTES) {
    rewriter = rewriter.on(`[${name}]`, {
      element(element) {
        element.setAttribute(name, `<${name}>`);
      },
    });
  }
  return rewriter.transform(local);
}

/** Fetches each referenced URL once, plus the modules the scripts among them import. */
async function follow(origin: string, key: string, queue: Map<string, string>): Promise<Exchange[]> {
  const exchanges: Exchange[] = [];
  const seen = new Set(queue.values());
  const transpiler = new Bun.Transpiler({ loader: 'js' });
  for (const [subKey, url] of queue) {
    const { exchange, text } = await httpExchange(origin, `${key} → ${subKey}`, url, {});
    exchanges.push(exchange);
    if (text === undefined || !exchange.headers['content-type']?.includes('javascript')) {
      continue;
    }
    for (const { path: specifier } of transpiler.scanImports(text)) {
      const target = URL.parse(specifier, new URL(url, origin));
      const next = target && target.pathname + target.search;
      if (next && target.origin === origin && !seen.has(next)) {
        seen.add(next);
        queue.set(next, next);
      }
    }
  }
  return exchanges;
}

/** Same-origin URLs an HTML page loads, keyed so that per-request tokens in them don't break pairing. */
function references(html: string, origin: string): Map<string, string> {
  const found = new Map<string, string>();
  const add = (key: string, url: string) => {
    let unique = key;
    for (let n = 2; found.has(unique); n++) {
      unique = `${key} #${n}`;
    }
    found.set(unique, url);
  };
  const sameOrigin = (value: string | null) => {
    if (!value) {
      return;
    }
    const url = URL.parse(value, origin);
    if (url?.origin === origin) {
      add(url.pathname + url.search, url.pathname + url.search);
    }
  };
  new HTMLRewriter()
    .on('script[src]', { element: (el) => sameOrigin(el.getAttribute('src')) })
    .on('link[href]', { element: (el) => sameOrigin(el.getAttribute('href')) })
    .on('img[src]', { element: (el) => sameOrigin(el.getAttribute('src')) })
    .on('mochi-hydratable-island[component-url]', { element: (el) => sameOrigin(el.getAttribute('component-url')) })
    .on('mochi-server-island', {
      element(el) {
        const island = `${el.getAttribute('data-asset-prefix') ?? '/_mochi'}/island/${encodeURIComponent(el.getAttribute('component-name') ?? '')}`;
        const signed = el.getAttribute('signed-props');
        add(signed ? `${island}?props=<signed-props>` : island, signed ? `${island}?${new URLSearchParams({ props: signed })}` : island);
        sameOrigin(el.getAttribute('css-url'));
      },
    })
    .transform(html);
  return found;
}

function websocketExchange(origin: string, key: string, request: ParityRequest): Promise<Exchange> {
  const { send, frames } = request.websocket!;
  const url = new URL(request.path, origin);
  url.protocol = 'ws:';
  const received: string[] = [];
  return new Promise((resolve) => {
    const socket = new WebSocket(url.href);
    const done = (status: number) => {
      clearTimeout(timer);
      socket.close();
      resolve({ key, status, headers: {}, validator: 'none', body: JSON.stringify(received) });
    };
    const timer = setTimeout(() => done(0), 10_000);
    socket.onopen = () => send.forEach((message) => socket.send(message));
    socket.onmessage = (event: MessageEvent) => {
      received.push(ownAddress(String(event.data), origin));
      if (received.length >= frames) {
        done(101);
      }
    };
    socket.onerror = () => done(0);
    socket.onclose = () => done(101);
  });
}

/** Lists every way `binary` answered differently from `production`; an empty list means parity. */
export function compareExchanges(production: readonly Exchange[], binary: readonly Exchange[]): ParityDifference[] {
  const differences: ParityDifference[] = [];
  const byKey = new Map(binary.map((exchange) => [exchange.key, exchange]));
  for (const expected of production) {
    const actual = byKey.get(expected.key);
    byKey.delete(expected.key);
    if (!actual) {
      differences.push({ key: expected.key, field: 'missing', production: expected.status, binary: null });
      continue;
    }
    const fields: [string, string | number | null, string | number | null][] = [
      ['status', expected.status, actual.status],
      ['validator', expected.validator, actual.validator],
      ...COMPARED_HEADERS.map((name): [string, string | null, string | null] => [name, expected.headers[name] ?? null, actual.headers[name] ?? null]),
    ];
    for (const [field, a, b] of fields) {
      if (a !== b) {
        differences.push({ key: expected.key, field, production: a, binary: b });
      }
    }
    if (expected.body !== actual.body) {
      differences.push({ key: expected.key, field: 'body', ...excerpt(expected.body, actual.body) });
    }
  }
  for (const extra of byKey.values()) {
    differences.push({ key: extra.key, field: 'missing', production: null, binary: extra.status });
  }
  return differences;
}

function excerpt(a: string, b: string): { production: string; binary: string } {
  let i = 0;
  while (i < a.length && a[i] === b[i]) {
    i++;
  }
  const from = Math.max(0, i - 60);
  return { production: `@${i}: ${a.slice(from, i + 80)}`, binary: `@${i}: ${b.slice(from, i + 80)}` };
}

export interface ParityOptions {
  /** The app's project directory; it is copied first, so the checkout stays untouched. */
  app: string;
  requests: readonly ParityRequest[];
  entry?: string;
  modes?: readonly CompileMode[];
  /** Paths relative to the app placed beside the binary, e.g. `.env`, or `public` when the build doesn't embed it. */
  beside?: string[];
  env?: Record<string, string>;
  readyPath?: string;
}

export interface ParityResult {
  production: Exchange[];
  binaries: Partial<Record<CompileMode, Exchange[]>>;
  differences: Partial<Record<CompileMode, ParityDifference[]>>;
}

/** Builds the app the normal way and as each binary, runs the same requests against all of them and compares. */
export async function checkParity(options: ParityOptions): Promise<ParityResult> {
  const app = copyApp(options.app);
  const start = { env: options.env, readyPath: options.readyPath };
  try {
    const binaries: [CompileMode, string][] = [];
    for (const mode of options.modes ?? ['bytecode', 'aot']) {
      binaries.push([mode, await compileApp(app, mode, path.join(app, `server-${mode}${process.platform === 'win32' ? '.exe' : ''}`))]);
    }
    await buildApp(app);
    const result: ParityResult = { production: await captureWith(startProduction(app, options.entry, start), options.requests), binaries: {}, differences: {} };
    for (const [mode, binary] of binaries) {
      const exchanges = await captureWith(startBinary(binary, { ...start, app, beside: options.beside }), options.requests);
      result.binaries[mode] = exchanges;
      result.differences[mode] = compareExchanges(result.production, exchanges);
    }
    return result;
  } finally {
    rmSync(app, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Starts a server, captures the requests and always stops it. */
export async function captureWith(starting: Promise<ParityServer>, requests: readonly ParityRequest[]): Promise<Exchange[]> {
  const server = await starting;
  try {
    return await capture(server, requests);
  } finally {
    await server.stop();
  }
}

/** An embedded file has no modification time, so a binary validates a public file with a build-time ETag where Bun sends `Last-Modified` from disk. */
export function embeddedValidator(key: string): ParityDifference {
  return { key, field: 'validator', production: 'last-modified', binary: 'etag' };
}

/**
 * Bun adds `Content-Disposition: inline; filename="<name>"` to an untyped file served from a fetch handler but not from a
 * static route, and a binary serves public files from a handler, overriding the embedded name with a bare `inline`.
 */
export function untypedDisposition(key: string): ParityDifference {
  return { key, field: 'content-disposition', production: null, binary: 'inline' };
}
