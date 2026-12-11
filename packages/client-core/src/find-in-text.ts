/**
 * Find-in-chat matching. Pure: the UI hands in the text of one block as its run of text
 * segments (one per DOM text node) and maps the returned points back onto those nodes.
 */

export interface SegmentPoint {
  /** Index into the segments array. */
  segment: number;
  /** UTF-16 offset inside that segment. */
  offset: number;
}

/** One match; `end` is exclusive and may sit at the very end of its segment. */
export interface SegmentMatch {
  start: SegmentPoint;
  end: SegmentPoint;
}

/**
 * Lower-case and turn every whitespace character into a plain space, without changing the
 * length, so offsets in the folded text are offsets in the original.
 */
export function foldForFind(text: string): string {
  const spaced = text.replace(/\s/g, " ");
  const lower = spaced.toLowerCase();
  if (lower.length === spaced.length) return lower;
  // A few characters lower-case to more than one code unit (İ); keep those as they are.
  let out = "";
  for (const unit of spaced.split("")) {
    const folded = unit.toLowerCase();
    out += folded.length === 1 ? folded : unit;
  }
  return out;
}

/**
 * Case-insensitive, non-overlapping matches of `query` in the text formed by joining
 * `segments`. A match may span segments (text split by inline formatting).
 */
export function findInSegments(segments: readonly string[], query: string, limit = Infinity): SegmentMatch[] {
  const needle = foldForFind(query);
  if (!needle || limit <= 0) return [];
  const starts: number[] = [];
  let haystack = "";
  for (const segment of segments) {
    starts.push(haystack.length);
    haystack += foldForFind(segment);
  }
  const matches: SegmentMatch[] = [];
  let segment = 0;
  const segmentEnd = (index: number) => starts[index + 1] ?? haystack.length;
  for (let at = haystack.indexOf(needle); at !== -1 && matches.length < limit; at = haystack.indexOf(needle, at + needle.length)) {
    while (segmentEnd(segment) <= at) segment++;
    const start = { segment, offset: at - starts[segment]! };
    const last = at + needle.length - 1;
    let endSegment = segment;
    while (segmentEnd(endSegment) <= last) endSegment++;
    matches.push({ start, end: { segment: endSegment, offset: last + 1 - starts[endSegment]! } });
  }
  return matches;
}

/** Next (`1`) or previous (`-1`) match index, wrapping; `-1` when there are no matches. */
export function stepFindIndex(current: number, count: number, direction: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return direction === 1 ? 0 : count - 1;
  return (current + direction + count) % count;
}

/** Keep the current match where it was when the match list is rebuilt. */
export function clampFindIndex(current: number, count: number): number {
  if (count <= 0) return -1;
  return Math.min(Math.max(current, 0), count - 1);
}

/** The bar's count text: "" before typing, "No results", or "3 of 12". */
export function findCountLabel(query: string, current: number, count: number): string {
  if (!query) return "";
  if (count <= 0) return "No results";
  return `${clampFindIndex(current, count) + 1} of ${count}`;
}
