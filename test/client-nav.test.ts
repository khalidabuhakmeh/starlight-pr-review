// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { changeList, codeLineMap, findGotoTarget, findImageTarget, findTarget, goToLine, resolveHeadingId, stepChange } from "../src/client/nav.js";
import { changeLabel, currentFileIndex, groupSections } from "../src/client/panel.js";
import type { ApiFile, ApiHunk } from "../src/shared/api.js";

const P = "src/content/docs/x/page.mdx";
const hunk = (i: number, s: number, e: number, sec: number | null, extra: Partial<ApiHunk> = {}): ApiHunk => ({
  index: i, newStart: s, newEnd: e, addedLines: [], removed: [], sectionHeadingLine: sec, sectionTitle: sec ? `Sec ${sec}` : null, fingerprint: "", viewed: false, ...extra,
});

function page() {
  document.body.innerHTML = `
  <div class="sl-markdown-content">
    <h2 id="intro-id" data-pr-heading-line="3" data-pr-src="${P}" data-pr-lines="3-3">Intro</h2>
    <p id="p1" data-pr-src="${P}" data-pr-lines="5-6">para</p>
    <table><tbody>
      <tr id="r1" data-pr-src="${P}" data-pr-lines="10-10"><td>a</td></tr>
      <tr id="r2" data-pr-src="${P}" data-pr-lines="11-11"><td>b</td></tr>
    </tbody></table>
    <div class="expressive-code" id="ec" data-pr-src="${P}" data-pr-lines="20-25" data-pr-code-lines="4" data-pr-first="x">
      <span class="ec-line" id="l0">a</span><span class="ec-line" id="l1">b</span><span class="ec-line" id="l2">c</span>
    </div>
    <p id="p2" data-pr-src="other.md" data-pr-lines="5-6">other file</p>
  </div>`;
}

describe("findTarget", () => {
  it("picks the first tagged element overlapping the hunk", () => {
    page();
    expect(findTarget(document, P, hunk(0, 6, 7, 3))?.el.id).toBe("p1");
    expect(findTarget(document, P, hunk(0, 11, 11, 3))?.el.id).toBe("r2");
    expect(findTarget(document, P, hunk(0, 9, 10, 3))?.el.id).toBe("r1");
  });
  it("ignores other files and returns null when nothing overlaps", () => {
    page();
    expect(findTarget(document, P, hunk(0, 100, 101, 3))).toBeNull();
    expect(findTarget(document, "nope.md", hunk(0, 5, 5, 3))).toBeNull();
  });
  it("maps Expressive Code lines with t = codeLines - rendered (title offset 1)", () => {
    page();
    // fence at 20, 4 source code lines, 3 rendered -> t=1; rendered i => 20+1+i+1 = 22,23,24
    expect(codeLineMap(document.getElementById("ec")!)!.map((m) => m.line)).toEqual([22, 23, 24]);
    const t = findTarget(document, P, hunk(0, 23, 24, 3))!;
    expect(t.el.id).toBe("ec");
    expect(t.lines.map((l) => l.id)).toEqual(["l1", "l2"]);
  });
  it("falls back to the code block itself when the change is the fence", () => {
    page();
    const t = findTarget(document, P, hunk(0, 20, 20, 3))!;
    expect(t.el.id).toBe("ec");
    expect(t.lines).toEqual([]);
  });
  it("maps a pure deletion to the block containing / following afterNewLine", () => {
    page();
    const del = (after: number) => hunk(0, after + 1, after, 3, { removed: [{ afterNewLine: after, oldStart: 1, count: 2 }] });
    expect(findTarget(document, P, del(5))?.el.id).toBe("p1"); // inside the paragraph
    expect(findTarget(document, P, del(8))?.el.id).toBe("r1"); // gap -> next block
    expect(findTarget(document, P, del(30))?.el.id).toBe("ec"); // after everything -> last block
    expect(findTarget(document, P, del(0))?.el.id).toBe("intro-id");
    const inCode = findTarget(document, P, del(22))!;
    expect(inCode.lines.map((l) => l.id)).toEqual(["l0"]);
  });
});

describe("resolveHeadingId", () => {
  it("returns the real heading id for a source line", () => {
    page();
    expect(resolveHeadingId(document, 3)).toBe("intro-id");
    expect(resolveHeadingId(document, 4)).toBeNull();
  });
});

describe("groupSections / labels", () => {
  it("groups hunks by heading line in first-appearance order with change numbers", () => {
    const g = groupSections([
      hunk(0, 4, 5, 3), hunk(1, 9, 9, null),
      hunk(2, 12, 11, 3, { removed: [{ afterNewLine: 12, oldStart: 12, count: 3 }] }),
    ]);
    expect(g.map((s) => [s.headingLine, s.title, s.changes.map((c) => c.label)])).toEqual([
      [3, "Sec 3", ["Change 1 · lines 4–5", "Change 3 · 3 lines removed after line 12"]],
      [null, "Top of page", ["Change 2 · line 9"]],
    ]);
  });
  it("labels singular removals", () => {
    expect(changeLabel(hunk(0, 2, 1, 1, { removed: [{ afterNewLine: 1, oldStart: 2, count: 1 }] }), 1)).toBe("Change 1 · 1 line removed after line 1");
  });
});

describe("current page + stepping", () => {
  const f = (path: string, url: string | undefined, hunks: ApiHunk[], isPage = true) => ({ path, url, hunks, isPage, status: "modified" }) as unknown as ApiFile;
  const files = [f("a.md", "/a/", [hunk(0, 1, 1, 1), hunk(1, 5, 5, 1)]), f("pkg.json", undefined, [], false), f("b.md", "/b/", [hunk(0, 2, 2, 1)])];
  it("matches by route, then by data-pr-src", () => {
    expect(currentFileIndex(files, "/b", new Set())).toBe(2);
    expect(currentFileIndex(files, "/zzz/", new Set(["a.md"]))).toBe(0);
    expect(currentFileIndex(files, "/zzz/", new Set())).toBe(-1);
  });
  it("walks changes across pages and wraps", () => {
    const list = changeList(files);
    expect(list).toEqual([{ fileIndex: 0, hunkIndex: 0 }, { fileIndex: 0, hunkIndex: 1 }, { fileIndex: 2, hunkIndex: 0 }]);
    expect(stepChange(files, list, { path: "a.md", hunkIndex: 1 }, 1)).toBe(2);
    expect(stepChange(files, list, { path: "b.md", hunkIndex: 0 }, 1)).toBe(0);
    expect(stepChange(files, list, { path: "a.md", hunkIndex: 0 }, -1)).toBe(2);
    expect(stepChange(files, list, null, 1)).toBe(0);
  });
});

describe("image targets ('Used on')", () => {
  const Q = "src/content/docs/x/page.md";
  function imgPage() {
    document.body.innerHTML = `
      <p id="before" data-pr-src="${Q}" data-pr-lines="60-60">before</p>
      <p id="para" data-pr-src="${Q}" data-pr-lines="68-68"><img id="pic" data-pr-src="${Q}" data-pr-lines="68-68" alt="d"></p>
      <figure id="fig" data-pr-src="${Q}" data-pr-lines="70-71"><picture><img id="pic2" data-pr-src="${Q}" data-pr-lines="70-71" alt="e"></picture></figure>
      <p id="other" data-pr-src="${Q}" data-pr-lines="80-80">after</p>`;
  }
  const none = { newStart: 68, newEnd: 68, removed: [] };
  it("the generic search lands on the paragraph, the image search on the <img>", () => {
    imgPage();
    expect(findTarget(document, Q, none)?.el.id).toBe("para"); // why a dedicated image resolver is needed
    expect(findImageTarget(document, Q, 68)?.el.id).toBe("pic");
    expect(findImageTarget(document, Q, 71)?.el.id).toBe("pic2"); // inside a figure/picture
  });
  it("an image request prefers the image; anything else, or no image at that line, falls back to the block", () => {
    imgPage();
    expect(findGotoTarget(document, { path: Q, kind: "image", lo: 68, hi: 68 }, none)?.el.id).toBe("pic");
    expect(findGotoTarget(document, { path: Q, lo: 68, hi: 68 }, none)?.el.id).toBe("para");
    expect(findGotoTarget(document, { path: Q, kind: "image", lo: 80, hi: 80 }, { newStart: 80, newEnd: 80, removed: [] })?.el.id).toBe("other");
    expect(findImageTarget(document, Q, 80)).toBeNull();
    expect(findImageTarget(document, "other/path.md", 68)).toBeNull();
  });
  it("same-page goToLine with kind image targets the <img> and sends no navigation", () => {
    imgPage();
    history.replaceState(null, "", "/here/");
    let got: Element | null = null;
    goToLine("/here/", Q, 68, (t) => (got = t?.el ?? null), { kind: "image" });
    expect(got).toBe(document.getElementById("pic"));
    expect(sessionStorage.getItem("pr-review:goto")).toBeNull();
  });
  it("cross-page goToLine records the image intent for the next page", () => {
    sessionStorage.clear();
    history.replaceState(null, "", "/here/");
    try {
      goToLine("/there/", Q, 68, () => {}, { kind: "image" });
    } catch {
      /* jsdom: navigation is not implemented */
    }
    expect(JSON.parse(sessionStorage.getItem("pr-review:goto")!)).toEqual({ path: Q, hunkIndex: -1, lo: 68, hi: 68, kind: "image" });
  });
});
