export interface Finding {
  target: string;
  property: string;
  pathname: string;
  count: number;
  /** Trace file and state index of the first occurrence, for `bombadil browser inspect` and `--reproduce`. */
  trace: string;
  state: number;
  /** Up to `MAX_SAMPLES` distinct extractor snapshots taken at a violating state. */
  samples: string[];
}

export interface TraceSummary {
  states: number;
  findings: Finding[];
}

interface TraceState {
  index: number;
  metadata?: {
    state: { url: string };
    violations: { name: string; violation: unknown }[];
  };
}

const MAX_SAMPLES = 3;
const SAMPLE_LENGTH = 300;

// A violation nests one node per temporal operator; only the nodes that evaluated a condition carry `snapshots`.
function collectSnapshots(node: unknown, into: Map<string, unknown>): void {
  if (Array.isArray(node)) {
    for (const item of node) {
      collectSnapshots(item, into);
    }
    return;
  }
  if (node === null || typeof node !== 'object') {
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === 'snapshots' && Array.isArray(value)) {
      for (const snapshot of value as { name: string | null; index: number; value: unknown }[]) {
        into.set(snapshot.name ?? `#${snapshot.index}`, snapshot.value);
      }
    } else {
      collectSnapshots(value, into);
    }
  }
}

function sampleOf(violation: unknown): string {
  const snapshots = new Map<string, unknown>();
  collectSnapshots(violation, snapshots);
  const text = JSON.stringify(Object.fromEntries(snapshots));
  return text.length > SAMPLE_LENGTH ? `${text.slice(0, SAMPLE_LENGTH)}…` : text;
}

function pathnameOf(url: string): string {
  return URL.parse(url)?.pathname ?? url;
}

/** Folds the JSON lines of `bombadil trace --json` into one finding per property and page. */
export function summarizeTrace(jsonLines: string, target: string, trace: string): TraceSummary {
  const findings = new Map<string, Finding>();
  let states = 0;
  for (const line of jsonLines.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    const state = JSON.parse(line) as TraceState;
    // A run that died mid-way ends with an error record that has no metadata.
    if (!state.metadata) {
      continue;
    }
    states++;
    for (const { name, violation } of state.metadata.violations) {
      const pathname = pathnameOf(state.metadata.state.url);
      const key = `${name}\n${pathname}`;
      const finding = findings.get(key) ?? { target, property: name, pathname, count: 0, trace, state: state.index, samples: [] };
      finding.count++;
      const sample = sampleOf(violation);
      if (finding.samples.length < MAX_SAMPLES && !finding.samples.includes(sample)) {
        finding.samples.push(sample);
      }
      findings.set(key, finding);
    }
  }
  return { states, findings: [...findings.values()] };
}

/** Merges the findings of several traces of one target, keeping the first trace that showed each. */
export function mergeFindings(perTrace: Finding[][]): Finding[] {
  const merged = new Map<string, Finding>();
  for (const finding of perTrace.flat()) {
    const key = `${finding.property}\n${finding.pathname}`;
    const existing = merged.get(key);
    if (!existing) {
      merged.set(key, { ...finding, samples: [...finding.samples] });
      continue;
    }
    existing.count += finding.count;
    for (const sample of finding.samples) {
      if (existing.samples.length < MAX_SAMPLES && !existing.samples.includes(sample)) {
        existing.samples.push(sample);
      }
    }
  }
  return [...merged.values()].sort((a, b) => b.count - a.count);
}

export interface TargetResult {
  target: string;
  url: string;
  spec: string;
  states: number;
  findings: Finding[];
  /** Set when Bombadil or the app failed, as opposed to a property being violated. */
  error?: string;
}

const cell = (text: string) => text.replaceAll('|', '\\|').replaceAll('\n', ' ');

export function renderReport(results: TargetResult[]): string {
  const lines = ['# Fuzz report', '', '| Target | States | Findings | Status |', '| --- | ---: | ---: | --- |'];
  for (const result of results) {
    const status = result.error ? `error: ${cell(result.error)}` : result.findings.length > 0 ? 'violations' : 'ok';
    lines.push(`| ${result.target} | ${result.states} | ${result.findings.length} | ${status} |`);
  }
  for (const result of results) {
    if (result.findings.length === 0) {
      continue;
    }
    lines.push('', `## ${result.target}`, '', `\`${result.spec}\` against ${result.url}`, '');
    for (const finding of result.findings) {
      lines.push(`- **${finding.property}** on \`${finding.pathname}\`, ${finding.count} state(s). First seen at state ${finding.state} of \`${finding.trace}\`.`);
      for (const sample of finding.samples) {
        lines.push(`  - \`${sample.replaceAll('`', "'")}\``);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
