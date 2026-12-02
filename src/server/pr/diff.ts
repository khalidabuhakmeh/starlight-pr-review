import type { ApiDiffHunk, ApiDiffLine } from "../../shared/api.js";

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * Parse a unified diff into hunks WITH line text. Mirrors `parsePatch` (server/pr/hunks.ts) exactly (same header regex, same
 * termination rule), so `hunks[i]` is the same hunk as `ApiHunk.index === i`. `region` is filled in by the caller.
 * The text is raw and untrusted; it is returned as data only and never interpreted.
 */
export function parseDiffHunks(patch: string): ApiDiffHunk[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const hunks: ApiDiffHunk[] = [];
  let i = 0;
  while (i < lines.length) {
    const m = HEADER.exec(lines[i]!);
    if (!m) {
      i++;
      continue;
    }
    const oldStart = Number(m[1]);
    const oldLines = m[2] === undefined ? 1 : Number(m[2]);
    const newStart = Number(m[3]);
    const newLines = m[4] === undefined ? 1 : Number(m[4]);
    const out: ApiDiffLine[] = [];
    let oldNo = oldStart;
    let newNo = newStart;
    let oldLeft = oldLines;
    let newLeft = newLines;
    const header = lines[i]!;
    i++;
    while (i < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i]!.startsWith("\\"))) {
      const l = lines[i]!;
      const c = l[0];
      if (c === "\\") {
        const prev = out[out.length - 1];
        if (prev) prev.noNewline = true;
        i++;
        continue;
      }
      if (c === "-") {
        out.push({ type: "del", oldNo, text: l.slice(1) });
        oldNo++;
        oldLeft--;
      } else if (c === "+") {
        out.push({ type: "add", newNo, text: l.slice(1) });
        newNo++;
        newLeft--;
      } else {
        out.push({ type: "ctx", oldNo, newNo, text: c === " " ? l.slice(1) : l });
        oldNo++;
        newNo++;
        oldLeft--;
        newLeft--;
      }
      i++;
    }
    hunks.push({ index: hunks.length, header, oldStart, oldLines, newStart, newLines, region: "body", lines: out });
  }
  return hunks;
}
