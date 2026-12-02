import { createHash } from "node:crypto";
import type { Classification, Hunk, PrFile, RemovedBlock } from "../../shared/types.js";

const HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Parse a unified diff (GitHub `patch`, or `git diff` output) into hunks with new-side ranges. */
export function parsePatch(patch: string): Hunk[] {
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const hunks: Hunk[] = [];
  let i = 0;
  while (i < lines.length) {
    const m = HEADER.exec(lines[i]!);
    if (!m) {
      i++; // file headers (diff --git, index, ---, +++) before the first hunk
      continue;
    }
    const oldStart = Number(m[1]);
    const oldLines = m[2] === undefined ? 1 : Number(m[2]);
    const newStart = Number(m[3]);
    const newLines = m[4] === undefined ? 1 : Number(m[4]);
    const hunk: Hunk = { index: hunks.length, header: lines[i]!, oldStart, oldLines, newStart, newLines, newEnd: newStart + newLines - 1, addedLines: [], removed: [], addedText: [] };
    let oldNo = oldStart;
    let newNo = newStart;
    let oldLeft = oldLines;
    let newLeft = newLines;
    let block: RemovedBlock | null = null;
    i++;
    while (i < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i]!.startsWith("\\"))) {
      const l = lines[i]!;
      const c = l[0];
      if (c === "\\") {
        i++; // "\ No newline at end of file": consumes no line number
        continue;
      }
      if (c === "-") {
        if (!block) {
          block = { afterNewLine: newNo - 1, oldStart: oldNo, lines: [] };
          hunk.removed.push(block);
        }
        block.lines.push(l.slice(1));
        oldNo++;
        oldLeft--;
      } else if (c === "+") {
        hunk.addedLines.push(newNo);
        hunk.addedText.push(l.slice(1));
        newNo++;
        newLeft--;
        block = null;
      } else {
        // context line (' ' or an empty line whose leading space was stripped)
        oldNo++;
        newNo++;
        oldLeft--;
        newLeft--;
        block = null;
      }
      i++;
    }
    hunks.push(hunk);
  }
  return hunks;
}

export interface FileHunks {
  path: string;
  status: PrFile["status"];
  hunks: Hunk[];
  hasPatch: boolean;
}

/**
 * Content fingerprint of every hunk of one file: sha256(path \n removed lines \n--- \n added lines), 20 hex chars.
 * Context lines and line numbers are excluded, so a hunk keeps its identity when it shifts. Identical hunks within a
 * file get a duplicate index mixed in (the 1st stays as is, the 2nd gets "#1", ...), so they stay distinct.
 */
export function hunkFingerprints(path: string, hunks: Hunk[]): string[] {
  const seen = new Map<string, number>();
  return hunks.map((h) => {
    const base = `${path}\n${h.removed.flatMap((b) => b.lines).join("\n")}\n---\n${h.addedText.join("\n")}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return createHash("sha256").update(n === 0 ? base : `${base}\n#${n}`).digest("hex").slice(0, 20);
  });
}

export function fileHunks(file: Pick<PrFile, "filename" | "status" | "patch">): FileHunks {
  const hunks = file.patch ? parsePatch(file.patch) : [];
  hunkFingerprints(file.filename, hunks).forEach((fp, i) => (hunks[i]!.fingerprint = fp));
  return { path: file.filename, status: file.status, hunks, hasPatch: !!file.patch };
}

/**
 * Index of every changed file's hunks. `classify` returns a LINE target only when the whole range sits inside ONE
 * hunk on the new (RIGHT) side. GitHub accepts cross-hunk ranges but we don't (A7): those become FILE.
 */
export class HunkIndex {
  private byPath = new Map<string, FileHunks>();
  constructor(files: Array<Pick<PrFile, "filename" | "status" | "patch">> = []) {
    for (const f of files) this.byPath.set(f.filename, fileHunks(f));
  }
  get(path: string): FileHunks | undefined {
    return this.byPath.get(path);
  }
  paths(): string[] {
    return [...this.byPath.keys()];
  }
  classify(path: string, start: number, end: number = start): Classification {
    const f = this.byPath.get(path);
    if (!f) return { kind: "disabled", reason: "not-in-pr" };
    if (f.status === "removed") return { kind: "disabled", reason: "deleted" };
    if (!f.hasPatch) return { kind: "file", reason: "no-patch" };
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return { kind: "file", reason: "outside-hunk" };
    const containing = f.hunks.filter((h) => h.newLines > 0 && start >= h.newStart && end <= h.newEnd);
    if (containing.length === 1) return { kind: "line", hunk: containing[0]! };
    const touches = f.hunks.filter((h) => h.newLines > 0 && start <= h.newEnd && end >= h.newStart);
    return { kind: "file", reason: touches.length > 1 ? "spans-hunks" : "outside-hunk" };
  }
  /**
   * Same as `classify` for the OLD (LEFT) side: `start`..`end` are old-file line numbers and must sit inside ONE hunk's old
   * range (its deleted or context lines). Pure additions (oldLines 0) take none.
   */
  classifyLeft(path: string, start: number, end: number = start): Classification {
    const f = this.byPath.get(path);
    if (!f) return { kind: "disabled", reason: "not-in-pr" };
    if (f.status === "removed") return { kind: "disabled", reason: "deleted" };
    if (!f.hasPatch) return { kind: "file", reason: "no-patch" };
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) return { kind: "file", reason: "outside-hunk" };
    const oldEnd = (h: Hunk) => h.oldStart + h.oldLines - 1;
    const containing = f.hunks.filter((h) => h.oldLines > 0 && start >= h.oldStart && end <= oldEnd(h));
    if (containing.length === 1) return { kind: "line", hunk: containing[0]! };
    const touches = f.hunks.filter((h) => h.oldLines > 0 && start <= oldEnd(h) && end >= h.oldStart);
    return { kind: "file", reason: touches.length > 1 ? "spans-hunks" : "outside-hunk" };
  }
}

export function classify(files: Array<Pick<PrFile, "filename" | "status" | "patch">>, path: string, start: number, end?: number): Classification {
  return new HunkIndex(files).classify(path, start, end);
}

export function classifyLeft(files: Array<Pick<PrFile, "filename" | "status" | "patch">>, path: string, start: number, end?: number): Classification {
  return new HunkIndex(files).classifyLeft(path, start, end);
}
