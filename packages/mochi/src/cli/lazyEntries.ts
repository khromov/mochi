import type { MochiBuildOptions } from './build';
import type { RunTestsOptions } from './testing';

// Re-exported from the package root, so the imports stay lazy and are dropped from a compiled binary; see
// `runtime/compilerLoader.ts`.
export async function build(options: MochiBuildOptions): Promise<void> {
  if (process.env.MOCHI_STANDALONE !== '1') {
    const builder = await import('./build');
    return builder.build(options);
  }
  throw new Error('build() is not part of a compiled binary.');
}

export async function runTests(options: RunTestsOptions = {}): Promise<void> {
  if (process.env.MOCHI_STANDALONE !== '1') {
    const testing = await import('./testing');
    return testing.runTests(options);
  }
  throw new Error('runTests() is not part of a compiled binary.');
}
