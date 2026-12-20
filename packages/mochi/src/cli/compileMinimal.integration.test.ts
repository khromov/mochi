// The create-mochi templates pair with the last release, so their compiled-binary parity is checked here rather than in their own tests.
import { beforeAll, describe, expect, test } from 'bun:test';
import path from 'node:path';
import { compareVersions } from './checkEnvironment';
import { MIN_COMPILE_BUN_VERSION } from './compileFeatures';
import { type CompileMode, type ParityResult, checkParity, embeddedValidator } from './parity';

const APP = path.join(import.meta.dir, '..', '..', '..', 'minimal');
const MODES: CompileMode[] = process.env.MOCHI_TEST_AOT === '0' ? ['bytecode'] : ['bytecode', 'aot'];

describe.skipIf(!compareVersions(Bun.version, MIN_COMPILE_BUN_VERSION))('minimal app compiled with build --compile', () => {
  let result: ParityResult;
  const answer = (mode: CompileMode, key: string) => result.binaries[mode]!.find((exchange) => exchange.key === key)!;

  beforeAll(async () => {
    result = await checkParity({
      app: APP,
      modes: MODES,
      requests: [{ path: '/', follow: true }, { path: '/health' }, { path: '/favicon.ico', revalidate: true }, { path: '/missing/' }],
    });
  }, 300_000);

  test.each(MODES)('the %s binary answers like the production server', (mode) => {
    expect(result.differences[mode]).toEqual(['/ → /favicon.ico', '/favicon.ico', '/favicon.ico revalidated'].map(embeddedValidator));
  });

  test.each(MODES)('the %s binary renders Hello world', (mode) => {
    expect(answer(mode, '/').status).toBe(200);
    expect(answer(mode, '/').body).toContain('Hello Mochi!');
  });

  test.each(MODES)('the %s binary reports ok on /health', (mode) => {
    expect(answer(mode, '/health').status).toBe(200);
    expect(JSON.parse(answer(mode, '/health').body)).toEqual({ status: 'ok' });
  });
});
