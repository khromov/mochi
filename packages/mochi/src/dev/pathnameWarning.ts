import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import type { MochiProtectionContext, ResolvedProtectionOptions } from '../protection/types';
import { sequence, sequencedHandles, type Handle } from '../runtime/hooks';
import { requestContext } from '../runtime/requestContext';
import { isWarmablePattern } from '../runtime/warmup';
import { relForDisplay, toPosixPath } from '../utils';
import { logger } from '../utils/log';

interface PathnameRead {
  file: string;
  line: number;
}

/** One call of user code that can still block the request. It closes when that code reads the route or has decided. */
interface Decision {
  route: string;
  /** How this code spells the route, for the message. */
  routeField: 'event.route' | 'route';
  open: boolean;
  reads: PathnameRead[];
}

const DOCS_URL = 'https://mochi.fast/docs/middleware/#pathname-warning';
const IGNORE_ON_LINE = /(?:\/\/|\/\*).*\bmochi-ignore-pathname\b/;
// Only a line of its own counts above a read, or a trailing comment would also silence the line below it.
const IGNORE_ABOVE = /^\s*(?:\/\/|\/\*).*\bmochi-ignore-pathname\b/;
// `pathname… || event.route…` stops before the route when the pathname matches, so the rest of the statement counts too.
const ROUTE_IN_STATEMENT = /^[^;{}]*\.route\b/;
const PATHNAME = /\bpathname\b/;

// The event and the request context share one `URL`, so who is reading comes from the async context and not from the object.
const decisions = new AsyncLocalStorage<Decision>();
const nativePathname = Object.getOwnPropertyDescriptor(URL.prototype, 'pathname')!;
/** Modification time of the file each `file:line` was last checked in, so that an edit checks it again. */
const checked = new Map<string, number>();

/** Without a `:param` or `*` a route runs only for its own pathname, and without a route there is nothing better to check. */
const canMismatch = (route: string | null | undefined): route is string => typeof route === 'string' && !isWarmablePattern(route);

/** Wraps `handle` so that deciding on the pathname without the route logs a warning. Each handle of a `sequence()` is judged alone. */
export function watchHandle(handle: Handle): Handle {
  const handles = sequencedHandles.get(handle);
  if (handles) {
    return sequence(...handles.map(watchHandle));
  }
  return async ({ event, resolve }) => {
    const { route } = event;
    if (!canMismatch(route)) {
      return handle({ event, resolve });
    }
    watchUrl(event.url);
    watchRoute(event);
    watchRoute(requestContext.getStore());
    const decision: Decision = { route, routeField: 'event.route', open: true, reads: [] };
    try {
      return await decisions.run(decision, () =>
        handle({
          event,
          resolve(next, opts) {
            settle(decision);
            return resolve(next, opts);
          },
        }),
      );
    } finally {
      settle(decision);
    }
  };
}

/** Wraps `protect()` and `blockedMessage()` in the same check. */
export function watchProtection(options: ResolvedProtectionOptions): ResolvedProtectionOptions {
  const { protect, blockedMessage } = options;
  return {
    ...options,
    protect: protect && ((ctx) => watchCallback(ctx, () => protect.call(options, ctx))),
    blockedMessage: typeof blockedMessage === 'function' ? (ctx) => watchCallback(ctx, () => blockedMessage.call(options, ctx)) : blockedMessage,
  };
}

function watchCallback<T>(ctx: MochiProtectionContext, callback: () => T): T {
  const { route } = ctx;
  if (!canMismatch(route)) {
    return callback();
  }
  watchUrl(ctx.url);
  watchRoute(ctx);
  const decision: Decision = { route, routeField: 'route', open: true, reads: [] };
  try {
    return decisions.run(decision, callback);
  } finally {
    settle(decision);
  }
}

function watchUrl(url: URL): void {
  try {
    if (Object.hasOwn(url, 'pathname')) {
      return;
    }
    Object.defineProperty(url, 'pathname', {
      configurable: true,
      get(this: URL): string {
        recordRead();
        return nativePathname.get!.call(this) as string;
      },
      set(this: URL, value: string) {
        nativePathname.set!.call(this, value);
      },
    });
  } catch {
    // Middleware may pass on a frozen URL, which then goes unwatched.
  }
}

function watchRoute(target: { route: string | null } | undefined): void {
  const field = target && Object.getOwnPropertyDescriptor(target, 'route');
  if (!field || !('value' in field) || !field.configurable || !Object.isExtensible(target)) {
    return;
  }
  let value: unknown = field.value;
  Object.defineProperty(target, 'route', {
    enumerable: true,
    configurable: true,
    get() {
      const decision = decisions.getStore();
      if (decision) {
        decision.open = false;
      }
      return value;
    },
    set(next: unknown) {
      value = next;
    },
  });
  // `console.log` prints an accessor as `[Getter]`, so print a copy, made where its reads do not count.
  Object.defineProperty(target, inspect.custom, { configurable: true, value: () => decisions.exit(() => ({ ...target })) });
}

function recordRead(): void {
  const decision = decisions.getStore();
  if (!decision?.open) {
    return;
  }
  try {
    const reader = findReader();
    if (reader) {
      decision.reads.push(reader);
    }
  } catch {
    // Without a stack there is no line to name, and the request must go on.
  }
}

/** The first user frame above the read, or `undefined` when Mochi or a dependency did the reading. */
function findReader(): PathnameRead | undefined {
  const { prepareStackTrace, stackTraceLimit } = Error;
  let frames: NodeJS.CallSite[];
  try {
    Error.stackTraceLimit = 10;
    Error.prepareStackTrace = (_error, callSites) => callSites;
    const holder: { stack?: unknown } = {};
    Error.captureStackTrace(holder);
    frames = holder.stack as NodeJS.CallSite[];
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
  // From the stack and not `import.meta.dir`, so that a bundle with a sourcemap compares original paths on both sides.
  const ownFile = frames[0]!.getFileName()!;
  const reader = frames.find((frame) => !frame.isNative() && frame.getFileName() !== ownFile);
  const file = toPosixPath(reader?.getFileName() ?? '');
  const line = reader?.getLineNumber();
  const frameworkDir = `${path.posix.dirname(path.posix.dirname(toPosixPath(ownFile)))}/`;
  if (!line || !path.isAbsolute(file) || file.startsWith(frameworkDir) || file.includes('/node_modules/')) {
    return undefined;
  }
  return { file, line };
}

function settle(decision: Decision): void {
  if (!decision.open) {
    return;
  }
  decision.open = false;
  for (const read of decision.reads) {
    try {
      report(read, decision);
    } catch {
      // Without the source there is no comment to honour, so stay silent.
    }
  }
}

function report({ file, line: reported }: PathnameRead, { route, routeField }: Decision): void {
  const modified = statSync(file).mtimeMs;
  if (checked.get(`${file}:${reported}`) === modified) {
    return;
  }
  checked.set(`${file}:${reported}`, modified);

  const lines = readFileSync(file, 'utf8').split('\n');
  // Bun reports a destructured parameter on the first statement of the body, and a destructuring over several lines on its last one.
  const mentioned = lines.findLastIndex((text, index) => index < reported && PATHNAME.test(text)) + 1;
  // Middleware is not hot-swapped, so after an edit the running code can name a line that now holds something else.
  if (mentioned !== reported && modified > performance.timeOrigin) {
    return;
  }
  const line = mentioned || reported;
  const source = lines[line - 1] ?? '';
  const statement = [source.slice(source.search(PATHNAME)), ...lines.slice(line)].join('\n');
  if (IGNORE_ON_LINE.test(source) || IGNORE_ABOVE.test(lines[line - 2] ?? '') || ROUTE_IN_STATEMENT.test(statement)) {
    return;
  }
  logger.warn(
    `${relForDisplay(file)}:${line} reads \`url.pathname\`, but never \`${routeField}\`, on the route '${route}'. ` +
      `The path in the URL can point to a different page than the one that the visitor gets. ` +
      `If this line blocks a page, check \`${routeField}\` too. If it does not, put this comment above it: // mochi-ignore-pathname: <reason>. ` +
      `More: ${DOCS_URL}`,
  );
}
