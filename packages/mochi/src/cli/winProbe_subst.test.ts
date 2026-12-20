// TEMPORARY: Windows-only facts for the PR #460 review; removed before merge.
import { afterAll, expect, test } from 'bun:test';
import { cleanup, probe } from './winProbe';

afterAll(cleanup);

test.skipIf(process.platform !== 'win32')(
  'probe subst',
  async () => {
    await probe('subst');
    expect(true).toBe(true);
  },
  58_000,
);
