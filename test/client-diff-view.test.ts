// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiDiffHunk, DiffResponse } from "../src/shared/api.js";
import { createDiffLoader, disposeHunkDiff, frontmatterSummary, renderDiffNote, renderHunkDiff } from "../src/client/diff-view.js";

const hunk = (over: Partial<ApiDiffHunk> = {}): ApiDiffHunk => ({
  index: 2, header: "@@ -40,3 +40,3 @@ ## Heading", oldStart: 40, oldLines: 3, newStart: 40, newLines: 3, region: "body",
  lines: [
    { type: "ctx", oldNo: 40, newNo: 40, text: "keep" },
    { type: "del", oldNo: 41, text: "old line" },
    { type: "add", newNo: 41, text: "new line", noNewline: true },
  ],
  ...over,
});
let host: HTMLElement;
beforeEach(() => {
  document.body.innerHTML = '<div id="host"></div>';
  host = document.getElementById("host")!;
});
const rows = (r: HTMLElement) => [...r.querySelectorAll<HTMLElement>(".pdv-row")];

describe("renderHunkDiff", () => {
  it("renders both gutters, markers, styling classes and the no-newline marker", () => {
    const r = renderHunkDiff(hunk(), { canComment: () => true });
    host.append(r);
    const rs = rows(r);
    expect(rs.map((x) => x.className)).toEqual(["pdv-row pdv-ctx", "pdv-row pdv-del", "pdv-row pdv-add"]);
    expect(rs.map((x) => [...x.querySelectorAll(".pdv-no")].map((n) => n.textContent))).toEqual([["40", "40"], ["41", ""], ["", "41"]]);
    expect(rs.map((x) => x.querySelector(".pdv-mark")!.textContent)).toEqual(["", "−", "+"]);
    expect(rs[2]!.querySelector(".pdv-nonl")!.textContent).toBe("\\ No newline at end of file");
    expect(rs[0]!.querySelector(".pdv-nonl")).toBeNull();
    expect(r.querySelector(".pdv-range")!.textContent).toBe("@@ -40,3 +40,3 @@");
    expect(r.querySelector(".pdv-scroll")!.getAttribute("role")).toBe("region");
    expect(r.querySelector("style")!.textContent).toContain("--prr-");
  });
  it("labels each line for assistive tech", () => {
    const r = renderHunkDiff(hunk(), { canComment: () => true });
    expect(rows(r).map((x) => x.getAttribute("aria-label"))).toEqual(["Unchanged line 40: keep", "Removed line 41: old line", "Added line 41: new line (no newline at end of file)"]);
    expect(r.querySelectorAll("button.pdv-plus")[1]!.getAttribute("aria-label")).toBe("Comment on removed line 41");
  });
  it("shows the frontmatter tag and summary", () => {
    const r = renderHunkDiff(hunk({ region: "frontmatter", ...({ frontmatterKeys: ["title"] } as object) }), { canComment: () => true });
    expect(r.querySelector(".pdv-tag")!.textContent).toBe("Frontmatter");
    expect(frontmatterSummary({ region: "frontmatter", frontmatterKeys: ["title", "sidebar.order"] })).toBe("title, sidebar.order changed");
    expect(frontmatterSummary({ region: "frontmatter" })).toBe("Frontmatter changed");
    expect(frontmatterSummary({ region: "body", frontmatterKeys: ["x"] })).toBe("");
  });
  it("wrap mode toggles the class", () => {
    expect(renderHunkDiff(hunk(), { canComment: () => true, wrap: true }).classList.contains("pdv-wrap")).toBe(true);
  });
  it("reflects long-line overflow with a data attribute on the frame", () => {
    const r = renderHunkDiff(hunk(), { canComment: () => true });
    const scroll = r.querySelector<HTMLElement>(".pdv-scroll")!;
    Object.defineProperty(scroll, "scrollWidth", { value: 900, configurable: true });
    Object.defineProperty(scroll, "clientWidth", { value: 300, configurable: true });
    scroll.dispatchEvent(new Event("scroll"));
    expect((r.querySelector(".pdv-frame") as HTMLElement).dataset.moreRight).toBe("true");
  });
});

describe("comment affordance", () => {
  it("added/context lines comment on RIGHT with newNo; deleted lines on LEFT with oldNo", () => {
    const onLineComment = vi.fn();
    const r = renderHunkDiff(hunk(), { canComment: () => true, onLineComment });
    host.append(r);
    const plus = r.querySelectorAll<HTMLButtonElement>("button.pdv-plus");
    plus[0]!.click();
    plus[1]!.click();
    plus[2]!.click();
    expect(onLineComment.mock.calls).toEqual([["RIGHT", 40, "keep"], ["LEFT", 41, "old line"], ["RIGHT", 41, "new line"]]);
  });
  it("is disabled when canComment() is false, and re-evaluated on hover and click", () => {
    let ok = false;
    const onLineComment = vi.fn();
    const r = renderHunkDiff(hunk(), { canComment: () => ok, onLineComment });
    host.append(r);
    const plus = [...r.querySelectorAll<HTMLButtonElement>("button.pdv-plus")];
    expect(plus.every((b) => b.disabled)).toBe(true);
    plus[0]!.click();
    expect(onLineComment).not.toHaveBeenCalled();
    ok = true;
    plus[0]!.closest(".pdv-lines")!.dispatchEvent(new Event("pointerover", { bubbles: true }));
    expect(plus.every((b) => !b.disabled)).toBe(true);
    plus[0]!.click();
    expect(onLineComment).toHaveBeenCalledTimes(1);
    ok = false; // went stale between hover and click
    plus[1]!.click();
    expect(onLineComment).toHaveBeenCalledTimes(1);
    expect(plus[1]!.disabled).toBe(true);
  });
  it("is disabled without a callback and the buttons are real, focusable buttons", () => {
    const r = renderHunkDiff(hunk(), { canComment: () => true });
    const b = r.querySelector<HTMLButtonElement>("button.pdv-plus")!;
    expect(b.disabled).toBe(true);
    expect(b.type).toBe("button");
    expect(b.tabIndex).toBe(0);
  });
  it("keyboard: Enter/Space on a focused + fires (native button click)", () => {
    const onLineComment = vi.fn();
    const r = renderHunkDiff(hunk(), { canComment: () => true, onLineComment });
    host.append(r);
    const b = r.querySelectorAll<HTMLButtonElement>("button.pdv-plus")[1]!;
    b.focus();
    expect(document.activeElement).toBe(b);
    b.click(); // jsdom maps activation keys to click; the handler is on click
    expect(onLineComment).toHaveBeenCalledWith("LEFT", 41, "old line");
  });
});

describe("untrusted text", () => {
  const evil = [
    "<img src=x onerror=alert(1)>",
    "<script>window.__pwned=1</script>",
    "</style><b id=x>bold</b>",
    '"><svg onload=alert(1)>',
  ];
  it("stays text: no elements are created from line text, header or labels", () => {
    const h = hunk({
      header: "@@ -1,1 +1,1 @@ <img src=x onerror=alert(1)>",
      lines: evil.map((t, i) => ({ type: "add" as const, newNo: i + 1, text: t })),
    });
    const r = renderHunkDiff(h, { canComment: () => true, onLineComment: () => {} });
    host.append(r);
    expect(r.querySelector("img, b, #x")).toBeNull();
    expect([...r.querySelectorAll("svg")].every((s) => s.classList.contains("pdv-plus-icon") && s.parentElement!.classList.contains("pdv-plus"))).toBe(true); // only the gutter icon
    expect(r.querySelectorAll("script").length).toBe(0);
    expect([...r.querySelectorAll(".pdv-text")].map((n) => n.textContent)).toEqual(evil);
    expect((window as any).__pwned).toBeUndefined();
    // the only elements are the ones the component made
    const tags = new Set([...r.querySelectorAll("*")].map((e) => e.tagName.toLowerCase()));
    expect([...tags].sort()).toEqual(["button", "div", "path", "span", "style", "svg"]);
  });
  it("renderDiffNote only links https URLs and as plain anchors", () => {
    const ok = renderDiffNote("Too large", { href: "https://github.com/o/r/pull/1/files#diff-x", label: "Open on GitHub" });
    expect(ok.querySelector("a")!.rel).toContain("noopener");
    expect(renderDiffNote("x", { href: "javascript:alert(1)", label: "go" }).querySelector("a")).toBeNull();
  });
});

describe("dispose", () => {
  it("disables comments and removes listeners; idempotent", () => {
    const onLineComment = vi.fn();
    const r = renderHunkDiff(hunk(), { canComment: () => true, onLineComment });
    host.append(r);
    const b = r.querySelector<HTMLButtonElement>("button.pdv-plus")!;
    disposeHunkDiff(r);
    disposeHunkDiff(r);
    expect(b.disabled).toBe(true);
    b.disabled = false;
    b.click();
    expect(onLineComment).not.toHaveBeenCalled();
  });
});

describe("createDiffLoader", () => {
  const resp = (path: string): DiffResponse => ({ path, hunks: [hunk()] });
  it("fetches once per path (in flight and cached) and exposes peek", async () => {
    const api = { diff: vi.fn(async (p: string) => resp(p)) };
    const l = createDiffLoader(api);
    const [a, b] = await Promise.all([l.load("a.md"), l.load("a.md")]);
    expect(a).toBe(b);
    await l.load("a.md");
    await l.load("b.md");
    expect(api.diff).toHaveBeenCalledTimes(2);
    expect(l.peek("a.md")).toBe(a);
    expect(l.peek("zzz")).toBeUndefined();
    l.invalidate();
    await l.load("a.md");
    expect(api.diff).toHaveBeenCalledTimes(3);
  });
  it("does not cache failures", async () => {
    const api = { diff: vi.fn().mockRejectedValueOnce({ status: 413, error: "big" }).mockResolvedValue(resp("a.md")) };
    const l = createDiffLoader(api);
    await expect(l.load("a.md")).rejects.toMatchObject({ status: 413 });
    await expect(l.load("a.md")).resolves.toMatchObject({ path: "a.md" });
  });
  it("dispose aborts in-flight requests, drops late answers and refuses new loads", async () => {
    let signal: AbortSignal | undefined;
    let finish!: (r: DiffResponse) => void;
    const api = { diff: vi.fn((p: string, s?: AbortSignal) => ((signal = s), new Promise<DiffResponse>((res) => (finish = res)))) };
    const l = createDiffLoader(api);
    const p = l.load("a.md");
    expect(signal!.aborted).toBe(false);
    l.dispose();
    l.dispose();
    expect(signal!.aborted).toBe(true);
    finish(resp("a.md"));
    await p;
    expect(l.peek("a.md")).toBeUndefined();
    await expect(l.load("b.md")).rejects.toMatchObject({ status: 0 });
    expect(api.diff).toHaveBeenCalledTimes(1);
  });
});

describe("createDiffLoader: invalidate() generations", () => {
  const resp = (tag: string): DiffResponse => ({ path: tag, hunks: [] });
  const deferred = () => {
    let res!: (r: DiffResponse) => void;
    const p = new Promise<DiffResponse>((r) => (res = r));
    return { p, res };
  };
  it("an older generation answering after a newer one never overwrites it", async () => {
    const A = deferred();
    const B = deferred();
    const api = { diff: vi.fn().mockReturnValueOnce(A.p).mockReturnValueOnce(B.p) };
    const l = createDiffLoader(api);
    const a = l.load("x.md");
    l.invalidate();
    const b = l.load("x.md");
    expect(api.diff).toHaveBeenCalledTimes(2);
    B.res(resp("B"));
    await b;
    expect(l.peek("x.md")).toMatchObject({ path: "B" });
    A.res(resp("A"));
    await a;
    expect(l.peek("x.md")).toMatchObject({ path: "B" });
    await expect(l.load("x.md")).resolves.toMatchObject({ path: "B" }); // and the cache still serves B
  });
  it("invalidate() during A's request leaves peek() empty until B arrives; A's late answer is ignored; the old request is aborted", async () => {
    const A = deferred();
    const B = deferred();
    const signals: (AbortSignal | undefined)[] = [];
    const api = { diff: vi.fn((_p: string, s?: AbortSignal) => (signals.push(s), signals.length === 1 ? A.p : B.p)) };
    const l = createDiffLoader(api);
    l.load("x.md");
    l.invalidate();
    expect(signals[0]!.aborted).toBe(true);
    A.res(resp("A"));
    await A.p;
    await Promise.resolve();
    expect(l.peek("x.md")).toBeUndefined();
    const b = l.load("x.md");
    expect(signals[1]!.aborted).toBe(false);
    B.res(resp("B"));
    await b;
    expect(l.peek("x.md")).toMatchObject({ path: "B" });
  });
  it("a failure of an old generation does not evict the new generation's cache entry", async () => {
    const A = deferred();
    const B = deferred();
    const api = { diff: vi.fn().mockReturnValueOnce(A.p.then(() => Promise.reject({ status: 0, error: "aborted" }))).mockReturnValueOnce(B.p) };
    const l = createDiffLoader(api);
    const a = l.load("x.md").catch(() => "failed");
    l.invalidate();
    const b = l.load("x.md");
    A.res(resp("A"));
    expect(await a).toBe("failed");
    B.res(resp("B"));
    await b;
    await l.load("x.md");
    expect(api.diff).toHaveBeenCalledTimes(2);
  });
});
