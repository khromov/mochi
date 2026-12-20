// TEMPORARY: Windows-only facts for the PR #460 review; removed before merge.
import { afterAll, expect, test } from 'bun:test';
import { cleanup, probe } from './winProbe';

afterAll(cleanup);

test.skipIf(process.platform !== 'win32')(
  'probe lower',
  async () => {
    await probe('lower');
    expect(true).toBe(true);
  },
  58_000,
);
