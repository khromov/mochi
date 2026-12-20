// startup.ts reads framework migrations from these folders on disk, which a compiled binary doesn't carry. They are empty
// today; an internal migration has to ship as a `with { type: 'text' }` import instead, as cache/migrations/index.ts does.
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import path from 'node:path';

test('no framework migration is read from a directory', () => {
  for (const dialect of ['sqlite', 'postgres']) {
    const dir = path.join(import.meta.dir, dialect);
    expect(readdirSync(dir).filter((name) => name.endsWith('.sql'))).toEqual([]);
  }
});
