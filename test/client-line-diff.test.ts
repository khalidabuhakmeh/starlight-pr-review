import { describe, expect, it } from "vitest";
import { diffStats, lineDiff } from "../src/shared/line-diff.js";

const fmt = (d: ReturnType<typeof lineDiff>) => d.map((x) => (x.op === "eq" ? " " : x.op === "add" ? "+" : "-") + x.text).join("|");

describe("lineDiff", () => {
  it("identical input is all eq", () => expect(fmt(lineDiff(["a", "b"], ["a", "b"]))).toBe(" a| b"));
  it("detects a changed line", () => expect(fmt(lineDiff(["a", "b", "c"], ["a", "B", "c"]))).toBe(" a|-b|+B| c"));
  it("detects insertion and deletion", () => {
    expect(fmt(lineDiff(["a", "c"], ["a", "b", "c"]))).toBe(" a|+b| c");
    expect(fmt(lineDiff(["a", "b", "c"], ["a", "c"]))).toBe(" a|-b| c");
  });
  it("handles an empty suggestion (delete everything) and empty source", () => {
    expect(fmt(lineDiff(["x", "y"], []))).toBe("-x|-y");
    expect(fmt(lineDiff([], ["x"]))).toBe("+x");
  });
  it("is whitespace-exact", () => {
    expect(diffStats(lineDiff(["a "], ["a"]))).toEqual({ added: 1, removed: 1 });
  });
  it("uses LCS for interleaved changes", () => {
    expect(fmt(lineDiff(["a", "b", "c", "d"], ["b", "x", "d", "e"]))).toBe("-a| b|-c|+x| d|+e");
  });
  it("falls back for huge inputs without hanging", () => {
    const a = Array.from({ length: 3000 }, (_, i) => `a${i}`);
    const b = Array.from({ length: 3000 }, (_, i) => `b${i}`);
    expect(diffStats(lineDiff(a, b))).toEqual({ added: 3000, removed: 3000 });
  });
});
