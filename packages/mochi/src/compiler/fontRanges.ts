// Kept apart from fontImportAttributes.ts, which imports svelte/compiler: the server runtime needs only these.
import type { CodepointRange } from './cssAst';

/** Sorted, disjoint ranges covering the same codepoints as `ranges`. */
export function mergeRanges(ranges: CodepointRange[]): CodepointRange[] {
  const merged: CodepointRange[] = [];
  for (const range of ranges.toSorted((a, b) => a.lo - b.lo || a.hi - b.hi)) {
    const last = merged[merged.length - 1];
    if (last && range.lo <= last.hi + 1) {
      last.hi = Math.max(last.hi, range.hi);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/** The kept codepoints of every subsetted face on a page, by lowercased family, in the shape the dev-mode browser check reads. */
export function rangesByFamily(faces: { family: string; ranges: CodepointRange[] }[]): Record<string, [number, number][]> {
  const collected = new Map<string, CodepointRange[]>();
  for (const face of faces) {
    const key = face.family.toLowerCase();
    collected.set(key, [...(collected.get(key) ?? []), ...face.ranges]);
  }
  const out: Record<string, [number, number][]> = {};
  for (const [family, ranges] of collected) {
    out[family] = mergeRanges(ranges).map((range) => [range.lo, range.hi]);
  }
  return out;
}
