/** Default comment range for a block that is only partly inside the diff. */
export interface Span {
  start: number;
  end: number;
}
export interface HunkSpan {
  newStart: number;
  newEnd: number;
}

/**
 * The largest contiguous part of `block` that lies inside ONE hunk (a range that crosses a hunk edge cannot be an inline
 * comment). null when the block touches no hunk (it stays a file-level comment). `snapped` is false when the block is
 * already entirely inside a hunk.
 */
export function snapToHunks(block: Span, hunks: HunkSpan[]): (Span & { snapped: boolean }) | null {
  let best: Span | null = null;
  for (const h of hunks) {
    if (h.newEnd < h.newStart) continue; // a pure deletion has no new-side lines
    const start = Math.max(block.start, h.newStart);
    const end = Math.min(block.end, h.newEnd);
    if (end < start) continue;
    if (!best || end - start > best.end - best.start) best = { start, end };
  }
  return best ? { ...best, snapped: best.start !== block.start || best.end !== block.end } : null;
}
