import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import type { ResolvedProtectionOptions } from '../protection/types';
import { sequence, sequencedHandles, type Handle } from '../runtime/hooks';
import { requestContext } from '../runtime/requestContext';
import { isWarmablePattern } from '../runtime/warmup';
import { relForDisplay, toPosixPath } from '../utils';
import { logger } from '../utils/log';

/** One call of user code that can still block the request. It closes when that code reads the route or has decided. */
interface Decision {
  open: boolean;
  /** Each captured read costs a stack, and a loop over a list of paths can read a thousand times. */
  capturesLeft: number;
  reads: Array<{ file: string; line: number }>;
}

const DOCS_URL = 'https://mochi.fast/docs/middleware/#pathname-warning';
const IGNORE_ON_LINE = /(?:\/\/|\/\*)\s*mochi-ignore-pathname\b/;
/** The lines at the end of a text that hold nothing but comments. */
const COMMENT_AT_END = /(?:^[ \t]*(?:\/\/.*|\/\*(?:[^*]|\*(?!\/))*\*\/[ \t]*)\n)+(?![^])/m;

// The event and the request context share one `URL`, so who is reading comes from the async context and not from the object.
const decisions = new AsyncLocalStorage<Decision>();
const checked = new Set<string>();

/** Wraps `handle` so that deciding on the pathname without the route logs a warning. Each handle of a `sequence()` is judged alone. */
export function watchHandle(handle: Handle): Handle {
  const handles = sequencedHandles.get(handle);
  if (handles) {
    return sequence(...handles.map(watchHandle));
  }
  return ({ event, resolve }) =>
    judge(event, 'event.route', (decide) =>
      handle({
        event,
        resolve(next, opts) {
          decide();
          return resolve(next, opts);
        },
      }),
    );
}

/** Wraps `protect()` and `blockedMessage()` in the same check. */
export function watchProtection(options: ResolvedProtectionOptions): ResolvedProtectionOptions {
  const { protect, blockedMessage } = options;
  return {
    ...options,
    protect: protect && ((ctx) => judge(ctx, 'route', () => protect.call(options, ctx))),
    blockedMessage: typeof blockedMessage === 'function' ? (ctx) => judge(ctx, 'route', () => blockedMessage.call(options, ctx)) : blockedMessage,
  };
}

/** Must return and throw exactly as `call` does, or development would hide a bug that production has. */
function judge<T>(target: { url: URL; route: string | null }, routeField: string, call: (decide: () => void) => T): T {
  const route = target?.route;
  // Without a `:param` or `*` the pathname is always right, and without a route there is nothing better to check.
  if (typeof route !== 'string' || isWarmablePattern(route) || !watch(target)) {
    return call(() => {});
  }
  const decision: Decision = { open: true, capturesLeft: 20, reads: [] };
  const decide = (): void => {
    if (decision.open) {
      decision.open = false;
      for (const read of decision.reads) {
        try {
          report(read, route, routeField);
        } catch {
          // Without the source there is no comment to honour, and the request must go on.
        }
      }
    }
  };
  let result: T | undefined;
  try {
    result = decisions.run(decision, call, decide);
    return result instanceof Promise ? (result.finally(decide) as T) : result;
  } finally {
    if (!(result instanceof Promise)) {
      decide();
    }
  }
}

/** Makes reads of the pathname and the route visible. Answers `false` when it cannot, such as for a frozen copy of the event. */
function watch(target: { url: URL; route: string | null }): boolean {
  try {
    watchPathname(target.url);
    watchRoute(target);
    const ctx = requestContext.getStore();
    if (ctx) {
      watchRoute(ctx);
    }
    const probe: Decision = { open: true, capturesLeft: 0, reads: [] };
    decisions.run(probe, () => target.route);
    return !probe.open;
  } catch {
    return false;
  }
}

function watchPathname(url: URL): void {
  // A subclass may define its own `pathname`, which an accessor on the instance would hide.
  if (Object.getPrototypeOf(url) !== URL.prototype || Object.hasOwn(url, 'pathname')) {
    return;
  }
  Object.defineProperty(url, 'pathname', {
    configurable: true,
    get() {
      recordRead();
      return Reflect.get(Object.getPrototypeOf(url) as URL, 'pathname', this) as string;
    },
    set(value: string) {
      Reflect.set(Object.getPrototypeOf(url) as URL, 'pathname', value, this);
    },
  });
}

function watchRoute(target: { route: string | null }): void {
  const field = Object.getOwnPropertyDescriptor(target, 'route');
  if (!field || !('value' in field)) {
    return;
  }
  if (!(inspect.custom in target)) {
    // `console.log` prints an accessor as `[Getter]`, and only one copy per event keeps a circular event recognisable.
    const printed = {};
    Object.defineProperty(target, inspect.custom, { configurable: true, value: () => decisions.exit(() => Object.assign(printed, target)) });
  }
  Object.defineProperty(target, 'route', {
    enumerable: true,
    configurable: true,
    get() {
      const decision = decisions.getStore();
      if (decision) {
        decision.open = false;
      }
      return field.value as unknown;
    },
    set(value: unknown) {
      field.value = value;
    },
  });
}

function recordRead(): void {
  const decision = decisions.getStore();
  if (!decision?.open || decision.capturesLeft === 0) {
    return;
  }
  decision.capturesLeft--;
  try {
    const frames = captureStack();
    // From the stack and not `import.meta.dir`, so that a bundle with a sourcemap compares original paths on both sides.
    const ownFile = frames[0]!.getFileName()!;
    const reader = frames.find((frame) => !frame.isNative() && frame.getFileName() !== ownFile);
    const file = toPosixPath(reader?.getFileName() ?? '');
    const frameworkDir = `${path.posix.dirname(path.posix.dirname(toPosixPath(ownFile)))}/`;
    // A read by Mochi or by a dependency is not one that the app can fix.
    if (path.isAbsolute(file) && !file.startsWith(frameworkDir) && !file.includes('/node_modules/')) {
      decision.reads.push({ file, line: reader!.getLineNumber()! });
    }
  } catch {
    // Without a stack there is no line to name.
  }
}

function captureStack(): NodeJS.CallSite[] {
  const { prepareStackTrace, stackTraceLimit } = Error;
  try {
    Error.stackTraceLimit = 10;
    Error.prepareStackTrace = (_error, callSites) => callSites;
    return new Error().stack as unknown as NodeJS.CallSite[];
  } finally {
    Error.prepareStackTrace = prepareStackTrace;
    Error.stackTraceLimit = stackTraceLimit;
  }
}

function report({ file, line }: Decision['reads'][number], route: string, routeField: string): void {
  const location = `${relForDisplay(file)}:${line}`;
  if (checked.has(location)) {
    return;
  }
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  checked.add(location);
  // No comment on one read is longer, and the pattern is slow on a file with thousands of comment lines.
  const above = lines.slice(Math.max(0, line - 50), line - 1).map((text) => `${text}\n`);
  if (IGNORE_ON_LINE.test(lines[line - 1] ?? '') || above.join('').match(COMMENT_AT_END)?.[0].includes('mochi-ignore-pathname')) {
    return;
  }
  logger.warn(
    `${location} reads \`url.pathname\`, but never \`${routeField}\`, on the route '${route}'. ` +
      `The path in the URL can point to a different page than the one that the visitor gets. ` +
      `If this line blocks a page, check \`${routeField}\` first, then the pathname. ` +
      `If it does not, put this comment above the line: // mochi-ignore-pathname: <reason>. More: ${DOCS_URL}`,
  );
}
