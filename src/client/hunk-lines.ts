/** One description of where a change sits in the file, shared by the drawer rows, the diff modal and the screen-reader announcement. */
import type { ApiFile, ApiHunk } from "../shared/api.js";

type FileLike = Pick<ApiFile, "status"> & Partial<Pick<ApiFile, "additions">>;

const lines = (n: number) => `${n} line${n === 1 ? "" : "s"}`;

/** Lines removed by a pure deletion (at least 1: a deletion always removed something). */
export const removedLines = (h: Pick<ApiHunk, "removed">): number => h.removed.reduce((s, r) => s + r.count, 0) || 1;

/**
 * "lines 5–32" / "line 7", or for a pure deletion:
 *  - "15 lines removed (whole file)": the page is deleted, or nothing is left of it;
 *  - "2 lines removed at the top": removed before the first line (never "after line 0" or a negative line);
 *  - "2 lines removed after line 12".
 */
export function describeLines(h: Pick<ApiHunk, "newStart" | "newEnd" | "removed">, file?: FileLike): string {
  if (h.newEnd >= h.newStart) return h.newStart === h.newEnd ? `line ${h.newStart}` : `lines ${h.newStart}–${h.newEnd}`;
  const n = removedLines(h);
  const after = h.removed[0]?.afterNewLine ?? h.newEnd;
  if (file && (file.status === "removed" || (file.additions === 0 && after < 1))) return `${lines(n)} removed (whole file)`;
  if (!(after >= 1)) return `${lines(n)} removed at the top`;
  return `${lines(n)} removed after line ${after}`;
}
