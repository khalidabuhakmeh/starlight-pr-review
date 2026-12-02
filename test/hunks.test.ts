import { describe, expect, it } from "vitest";
import { HunkIndex, parsePatch } from "../src/server/pr/hunks.js";

const MULTI = [
  "@@ -1,4 +1,5 @@ title",
  " a",
  "-b",
  "+B",
  "+B2",
  " c",
  " d",
  "@@ -20,3 +21,2 @@ later",
  " x",
  "-y",
  " z",
  "@@ -40,2 +40,3 @@",
  " p",
  "+q",
  " r",
].join("\n");

describe("parsePatch", () => {
  it("parses multiple hunks with new-side ranges, added lines and removed blocks", () => {
    const h = parsePatch(MULTI);
    expect(h).toHaveLength(3);
    expect(h[0]).toMatchObject({ newStart: 1, newLines: 5, newEnd: 5, addedLines: [2, 3] });
    expect(h[0]!.removed).toEqual([{ afterNewLine: 1, oldStart: 2, lines: ["b"] }]);
    expect(h[1]).toMatchObject({ newStart: 21, newEnd: 22, addedLines: [] });
    expect(h[1]!.removed).toEqual([{ afterNewLine: 21, oldStart: 21, lines: ["y"] }]);
    expect(h[2]).toMatchObject({ newStart: 40, newEnd: 42, addedLines: [41] });
  });

  it("handles a new file (-0,0) and omitted counts", () => {
    const h = parsePatch("@@ -0,0 +1,3 @@\n+one\n+two\n+three");
    expect(h).toEqual([expect.objectContaining({ oldStart: 0, oldLines: 0, newStart: 1, newLines: 3, addedLines: [1, 2, 3], removed: [] })]);
    const one = parsePatch("@@ -1 +1 @@\n-old\n+new");
    expect(one[0]).toMatchObject({ newStart: 1, newLines: 1, addedLines: [1] });
    expect(one[0]!.removed[0]).toMatchObject({ afterNewLine: 0, lines: ["old"] });
  });

  it("a rename with edits only has hunks for the edits, keyed on the new path", () => {
    const idx = new HunkIndex([{ filename: "new/name.md", status: "renamed", patch: "@@ -5,3 +5,3 @@\n a\n-b\n+c\n d" }]);
    expect(idx.classify("new/name.md", 6, 6).kind).toBe("line");
    expect(idx.classify("old/name.md", 6, 6)).toEqual({ kind: "disabled", reason: "not-in-pr" });
    expect(idx.classify("new/name.md", 1, 1)).toEqual({ kind: "file", reason: "outside-hunk" });
  });

  it("renamed with no content change has no patch -> FILE", () => {
    expect(new HunkIndex([{ filename: "b.md", status: "renamed" }]).classify("b.md", 1)).toEqual({ kind: "file", reason: "no-patch" });
  });

  it("ignores '\\ No newline at end of file' markers without shifting line numbers", () => {
    const h = parsePatch("@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+c\n\\ No newline at end of file\n@@ -10,2 +10,2 @@\n x\n+y\n z");
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({ newStart: 1, newEnd: 2, addedLines: [2] });
    expect(h[1]).toMatchObject({ newStart: 10, newEnd: 11, addedLines: [11] });
  });

  it("tolerates CRLF and file headers", () => {
    const h = parsePatch("diff --git a/x b/x\r\nindex 1..2 100644\r\n--- a/x\r\n+++ b/x\r\n@@ -1,1 +1,2 @@\r\n a\r\n+b\r\n");
    expect(h).toHaveLength(1);
    expect(h[0]!.addedLines).toEqual([2]);
  });

  it("an empty string and a context line with stripped space are fine", () => {
    expect(parsePatch("")).toEqual([]);
    expect(parsePatch("@@ -1,3 +1,3 @@\n a\n\n-b\n+c")[0]).toMatchObject({ newEnd: 3, addedLines: [3] });
  });
});

describe("classify", () => {
  const idx = new HunkIndex([
    { filename: "a.md", status: "modified", patch: MULTI },
    { filename: "gone.md", status: "removed", patch: "@@ -1,2 +0,0 @@\n-a\n-b" },
    { filename: "big.png", status: "added" },
  ]);
  it("single line and range inside one hunk (context lines count)", () => {
    expect(idx.classify("a.md", 2, 2)).toMatchObject({ kind: "line", hunk: { index: 0 } });
    expect(idx.classify("a.md", 1, 5)).toMatchObject({ kind: "line", hunk: { index: 0 } });
    expect(idx.classify("a.md", 41)).toMatchObject({ kind: "line", hunk: { index: 2 } });
  });
  it("range spanning two hunks falls back to FILE (A7)", () => {
    expect(idx.classify("a.md", 4, 22)).toEqual({ kind: "file", reason: "spans-hunks" });
    expect(idx.classify("a.md", 1, 42)).toEqual({ kind: "file", reason: "spans-hunks" });
  });
  it("lines outside any hunk, or a range poking out of one, are FILE", () => {
    expect(idx.classify("a.md", 10, 10)).toEqual({ kind: "file", reason: "outside-hunk" });
    expect(idx.classify("a.md", 4, 8)).toEqual({ kind: "file", reason: "outside-hunk" });
    expect(idx.classify("a.md", 0, 1)).toEqual({ kind: "file", reason: "outside-hunk" });
    expect(idx.classify("a.md", 5, 3)).toEqual({ kind: "file", reason: "outside-hunk" });
  });
  it("deleted files are disabled; unknown paths are disabled; no-patch is FILE", () => {
    expect(idx.classify("gone.md", 1)).toEqual({ kind: "disabled", reason: "deleted" });
    expect(idx.classify("zzz.md", 1)).toEqual({ kind: "disabled", reason: "not-in-pr" });
    expect(idx.classify("big.png", 1)).toEqual({ kind: "file", reason: "no-patch" });
  });
});
