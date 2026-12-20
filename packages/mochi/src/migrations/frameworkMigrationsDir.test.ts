// Nothing reads these folders at runtime, and a compiled binary doesn't carry them: a framework migration ships only
// through its `with { type: 'text' }` import in internal.ts, so a file added here without one would never be applied.
import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { INTERNAL_MIGRATIONS } from './internal';

test('every framework migration file is imported into the internal set', () => {
  for (const dialect of ['sqlite', 'postgres'] as const) {
    const dir = path.join(import.meta.dir, dialect);
    const files = readdirSync(dir)
      .filter((name) => name.endsWith('.sql'))
      .sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    expect(INTERNAL_MIGRATIONS[dialect]).toEqual(files.map((filename) => ({ filename, contents: readFileSync(path.join(dir, filename), 'utf8') })));
  }
});
