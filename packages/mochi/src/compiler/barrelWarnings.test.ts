import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { RegistryCompiler } from './RegistryCompiler';
import { RegistryCore, type RegistryOptions } from '../runtime/registryCore';
import type { BarrelMetafile } from './barrelDetect';
import { logger } from '../utils/log';

// Registry-glue coverage for the barrel warning: detection itself is unit-tested
// in barrelDetect.test.ts, but the dev/build branching here is wrapped in a
// swallow-everything try/catch, so a wiring regression would vanish silently
// without these.

const BARREL = 'node_modules/somebarrel/dist/index.js';

function metafile(bytes = 100 * 1024): BarrelMetafile {
  return {
    inputs: { [BARREL]: { bytes } },
    outputs: { 'out.js': { inputs: { [BARREL]: { bytesInOutput: 0 } } } },
  };
}

function makeCompiler(opts: RegistryOptions = {}): RegistryCompiler {
  return new RegistryCompiler(new RegistryCore({ development: false, ...opts }));
}

function detect(compiler: RegistryCompiler, mf: BarrelMetafile): void {
  compiler['warnOnBarrelImports'](mf);
}

const warnSpy = spyOn(logger, 'warn').mockImplementation(() => {});

afterEach(() => {
  warnSpy.mockClear();
});

describe('warnOnBarrelImports', () => {
  test('a live server logs immediately, once per package, and flush stays a no-op', () => {
    const compiler = makeCompiler();
    detect(compiler, metafile());
    detect(compiler, metafile());
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]![0])).toContain('somebarrel');

    // Nothing was buffered, so the build-only flush must not double-report.
    compiler.flushBarrelWarnings();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test('a buffering (build-mode) compiler stays silent until flush, then emits one grouped summary', () => {
    const compiler = makeCompiler({ bufferBarrelWarnings: true });
    detect(compiler, metafile());
    expect(warnSpy).not.toHaveBeenCalled();

    compiler.flushBarrelWarnings();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]![0])).toContain('1 heavy barrel import');

    compiler.flushBarrelWarnings();
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  test('barrelWarnings: false disables detection entirely', () => {
    const compiler = makeCompiler({ barrelWarnings: false });
    detect(compiler, metafile());
    expect(warnSpy).not.toHaveBeenCalled();
  });

  test('an explicit minBytes: 0 is honored instead of falling back to the 50 KB default', () => {
    const compiler = makeCompiler({ barrelWarnings: { minBytes: 0 } });
    detect(compiler, metafile(1024));
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});
