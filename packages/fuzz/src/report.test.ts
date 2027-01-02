import { expect, test } from 'bun:test';
import { mergeFindings, renderReport, summarizeTrace } from './report.ts';

const state = (index: number, url: string, violations: { name: string; violation: unknown }[] = []) =>
  JSON.stringify({ index, metadata: { state: { url }, violations }, payload_bytes: 0 });

// The shape `bombadil trace --json` gives an `always` over a thunk that read one cell.
const falseAt = (name: string, value: unknown) => ({
  Always: { violation: { False: { condition: '() => ok', snapshots: [{ index: 3, name, value }] } }, subformula: { Thunk: {} } },
});

test('one finding per property and page, with the first state and distinct samples', () => {
  const lines = [
    state(0, 'http://localhost:3333/'),
    state(1, 'http://localhost:3333/demos/a/', [{ name: 'countsAgree', violation: falseAt('todo', { left: 1 }) }]),
    state(2, 'http://localhost:3333/demos/a/?q=1', [{ name: 'countsAgree', violation: falseAt('todo', { left: 1 }) }]),
    state(3, 'http://localhost:3333/demos/a/', [{ name: 'countsAgree', violation: falseAt('todo', { left: 2 }) }]),
    state(4, 'http://localhost:3333/demos/b/', [{ name: 'countsAgree', violation: falseAt('todo', { left: 3 }) }]),
  ].join('\n');

  const summary = summarizeTrace(lines, 'todo', 'out/todo/run-0.bin');

  expect(summary.states).toBe(5);
  expect(summary.findings).toEqual([
    { target: 'todo', property: 'countsAgree', pathname: '/demos/a/', count: 3, trace: 'out/todo/run-0.bin', state: 1, samples: ['{"todo":{"left":1}}', '{"todo":{"left":2}}'] },
    { target: 'todo', property: 'countsAgree', pathname: '/demos/b/', count: 1, trace: 'out/todo/run-0.bin', state: 4, samples: ['{"todo":{"left":3}}'] },
  ]);
});

test('a run that died mid-way still reports the states it recorded', () => {
  const lines = [state(0, 'http://localhost:3333/'), JSON.stringify({ index: 1, error: 'browser crashed' }), ''].join('\n');
  expect(summarizeTrace(lines, 'site', 'run-0.bin')).toEqual({ states: 1, findings: [] });
});

test('an unnamed cell is sampled by its index, and a long sample is cut', () => {
  const lines = state(0, 'http://localhost:3333/', [
    { name: 'p', violation: { Always: { violation: { False: { snapshots: [{ index: 7, name: null, value: 'x'.repeat(400) }] } } } } },
  ]);
  const [finding] = summarizeTrace(lines, 'site', 'run-0.bin').findings;
  expect(finding!.samples[0]).toStartWith('{"#7":"xxx');
  expect(finding!.samples[0]).toEndWith('…');
  expect(finding!.samples[0]!.length).toBe(301);
});

test('findings of several traces merge by property and page, most frequent first', () => {
  const a = summarizeTrace(state(5, 'http://localhost:3333/x/', [{ name: 'p', violation: falseAt('cell', 1) }]), 't', 'run-0.bin').findings;
  const b = summarizeTrace(
    [
      state(2, 'http://localhost:3333/x/', [{ name: 'p', violation: falseAt('cell', 2) }]),
      state(3, 'http://localhost:3333/y/', [{ name: 'q', violation: falseAt('cell', 3) }]),
    ].join('\n'),
    't',
    'run-1.bin',
  ).findings;
  const c = summarizeTrace(state(9, 'http://localhost:3333/y/', [{ name: 'q', violation: falseAt('cell', 3) }]), 't', 'run-2.bin').findings;

  expect(mergeFindings([a, b, c, c])).toEqual([
    { target: 't', property: 'q', pathname: '/y/', count: 3, trace: 'run-1.bin', state: 3, samples: ['{"cell":3}'] },
    { target: 't', property: 'p', pathname: '/x/', count: 2, trace: 'run-0.bin', state: 5, samples: ['{"cell":1}', '{"cell":2}'] },
  ]);
});

test('the report lists every target and details only the ones with findings', () => {
  const report = renderReport([
    { target: 'todo', url: 'http://localhost:3334/todo/', spec: 'specs/todo.ts', states: 100, findings: [] },
    {
      target: 'site',
      url: 'http://localhost:3333/',
      spec: 'specs/site.ts',
      states: 200,
      findings: [{ target: 'site', property: 'islandsHydrate', pathname: '/demos/lazy/', count: 2, trace: 'out/site/run-1.bin', state: 40, samples: ['{"a":"`b`|c"}'] }],
    },
    { target: 'captcha', url: 'http://localhost:3333/demos/captcha/', spec: 'specs/captcha.ts', states: 0, findings: [], error: 'bombadil exited with 1' },
  ]);

  expect(report).toContain('| todo | 100 | 0 | ok |');
  expect(report).toContain('| site | 200 | 1 | violations |');
  expect(report).toContain('| captcha | 0 | 0 | error: bombadil exited with 1 |');
  expect(report).toContain('- **islandsHydrate** on `/demos/lazy/`, 2 state(s). First seen at state 40 of `out/site/run-1.bin`.');
  expect(report).toContain('  - `{"a":"\'b\'|c"}`');
  expect(report).not.toContain('## todo');
  expect(report).not.toContain('## captcha');
});
