// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiFile } from "../src/shared/api.js";
import { formatBytes, openImageDiff, renderBinaryPreview, renderTextDiff, sizeDelta, type BlobPreviewDeps } from "../src/client/blob-preview.js";

const P = "src/content/docs/x/images/pic.svg";
const file = (over: Partial<ApiFile> = {}): ApiFile => ({
  path: P, status: "modified", additions: 0, deletions: 0, isPage: false, diffUrl: "https://github.com/o/r/pull/1/files#diff-abc", hunks: [], viewed: false, githubViewed: null,
  binary: { kind: "image", mime: "image/svg+xml", headBytes: 2048, baseBytes: 1024, usedOn: [{ path: "src/content/docs/x/page.md", url: "/x/page/", title: "The Page", line: 7 }] },
  ...over,
});

let n = 0;
let revoked: string[];
let deps: BlobPreviewDeps & { calls: string[] };
beforeEach(() => {
  n = 0;
  revoked = [];
  (URL as any).createObjectURL = vi.fn(() => `blob:test/${++n}`);
  (URL as any).revokeObjectURL = vi.fn((u: string) => revoked.push(u));
  const calls: string[] = [];
  deps = {
    calls,
    api: { blob: vi.fn(async (path: string, side: string) => new Blob([`<svg>${side}</svg>`], { type: "image/svg+xml" })) },
    onComment: vi.fn(),
    onNavigate: vi.fn(),
  } as any;
  document.body.innerHTML = '<button id="opener">open</button><div id="host"></div>';
});
afterEach(() => vi.restoreAllMocks());

const tick = () => new Promise((r) => setTimeout(r, 0));
const host = () => document.getElementById("host")!;
const key = (target: Element, k: string, init: KeyboardEventInit = {}) => target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init }));
const loadImgs = () => host().querySelectorAll("img").forEach((i) => i.dispatchEvent(new Event("load")));

describe("helpers", () => {
  it("formats sizes and deltas", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(sizeDelta(1024, 2048)).toBe("+1.0 KB (+100%)");
    expect(sizeDelta(2048, 1024)).toBe("−1.0 KB (−50%)");
    expect(sizeDelta(5, 5)).toBe("no size change");
    expect(sizeDelta(undefined, 5)).toBeUndefined();
  });
});

describe("renderBinaryPreview", () => {
  it("shows a thumbnail from a blob: URL (revoked once loaded), sizes, used-on and actions", async () => {
    const row = renderBinaryPreview(file(), deps);
    document.body.append(row);
    await tick();
    const img = row.querySelector<HTMLImageElement>("img")!;
    expect(img.src).toBe("blob:test/1");
    expect(deps.api.blob).toHaveBeenCalledWith(P, "head", expect.anything());
    img.dispatchEvent(new Event("load"));
    expect(revoked).toEqual(["blob:test/1"]);
    expect(row.textContent).not.toContain("Modified"); // the row above says it; the card does not repeat it
    expect(row.textContent).toContain("1.0 KB → 2.0 KB");
    expect(row.textContent).toContain("+1.0 KB");
    const link = row.querySelector<HTMLAnchorElement>(".pbp-link")!;
    link.click();
    expect(deps.onNavigate).toHaveBeenCalledWith("/x/page/", "src/content/docs/x/page.md", 7);
    [...row.querySelectorAll("button")].find((b) => b.getAttribute("aria-label")?.startsWith("Comment on"))!.click();
    expect(deps.onComment).toHaveBeenCalledWith(P);
  });
  it("a deleted image previews its base version", async () => {
    const row = renderBinaryPreview(file({ status: "removed", binary: { kind: "image", baseBytes: 10 } }), deps);
    await tick();
    expect(deps.api.blob).toHaveBeenCalledWith(P, "base", expect.anything());
    expect(row.textContent).not.toContain("Deleted");
  });
  it("other binaries get type, size and a GitHub link, and no fetch", async () => {
    const row = renderBinaryPreview(file({ path: "a/b/font.woff2", status: "added", binary: { kind: "other", headBytes: 4096 } }), deps);
    await tick();
    expect(deps.api.blob).not.toHaveBeenCalled();
    expect(row.querySelector(".pbp-tile")!.textContent).toBe("WOFF2");
    expect(row.textContent).toContain("4.0 KB");
    expect(row.querySelector<HTMLAnchorElement>("a.pbp-gh")!.href).toContain("https://github.com/o/r/pull/1/files");
  });
  it("only links same-origin routes", () => {
    const f = file();
    f.binary!.usedOn = [{ path: "x.md", url: "javascript:alert(1)", line: 1 }, { path: "y.md", url: "//evil.example/", line: 1 }];
    const row = renderBinaryPreview(f, deps);
    expect(row.querySelectorAll("a.pbp-link").length).toBe(0);
  });
  it("opens the viewer through onOpen, else a default overlay", async () => {
    const onOpen = vi.fn();
    const row = renderBinaryPreview(file(), { ...deps, onOpen });
    row.querySelector<HTMLButtonElement>(".pbp-thumb")!.click();
    expect(onOpen).toHaveBeenCalled();
    const row2 = renderBinaryPreview(file(), deps);
    document.body.append(row2);
    row2.querySelector<HTMLButtonElement>(".pbp-thumb")!.click();
    expect(document.querySelector(".pbv-overlay .pbv")).toBeTruthy();
  });
});

describe("openImageDiff", () => {
  const open = async (f = file(), o = {}) => {
    (document.getElementById("opener") as HTMLElement).focus();
    const h = openImageDiff(f, deps, host(), o);
    await tick();
    return h;
  };
  const mode = () => host().querySelector(".pbv-stage")!.className;

  it("loads both sides as blob URLs and renders 2-up with dimensions and the size delta", async () => {
    await open();
    const imgs = [...host().querySelectorAll<HTMLImageElement>("img")];
    expect(imgs.map((i) => i.dataset.side)).toEqual(["base", "head"]);
    expect(imgs.every((i) => i.src.startsWith("blob:"))).toBe(true);
    Object.defineProperty(imgs[0], "naturalWidth", { value: 100 });
    Object.defineProperty(imgs[0], "naturalHeight", { value: 50 });
    Object.defineProperty(imgs[1], "naturalWidth", { value: 120 });
    Object.defineProperty(imgs[1], "naturalHeight", { value: 60 });
    loadImgs();
    const text = host().textContent!;
    expect(text).toContain("Before");
    expect(text).toContain("After");
    expect(text).toContain("100 × 50 → 120 × 60 px");
    expect(text).toContain("1.0 KB → 2.0 KB, +1.0 KB (+100%)");
  });

  it("switches modes with the buttons and the 1/2/3 keys", async () => {
    const h = await open();
    expect(mode()).toContain("pbv-mode-2up");
    key(host().querySelector(".pbv")!, "2");
    expect(mode()).toContain("pbv-mode-swipe");
    expect(host().querySelector('[role="slider"]')).toBeTruthy();
    key(host().querySelector(".pbv")!, "3");
    expect(mode()).toContain("pbv-mode-onion");
    const range = host().querySelector<HTMLInputElement>("input[type=range]")!;
    range.value = "25";
    range.dispatchEvent(new Event("input"));
    expect(host().querySelector<HTMLElement>(".pbv-layer-head")!.style.opacity).toBe("0.25");
    key(host().querySelector(".pbv")!, "1");
    expect(mode()).toContain("pbv-mode-2up");
    host().querySelector<HTMLButtonElement>('[data-mode="swipe"]')!.click();
    expect(mode()).toContain("pbv-mode-swipe");
    h.setMode("2up");
    expect(mode()).toContain("pbv-mode-2up");
  });

  it("swipe divider moves with the keyboard", async () => {
    await open(file(), { mode: "swipe" });
    const s = host().querySelector<HTMLElement>('[role="slider"]')!;
    key(s, "ArrowRight");
    expect(s.getAttribute("aria-valuenow")).toBe("52");
    key(s, "Home");
    expect(host().querySelector<HTMLElement>(".pbv-layer-head")!.style.clipPath).toBe("inset(0px 0px 0px 0%)");
  });

  it("switches backgrounds", async () => {
    await open();
    host().querySelector<HTMLButtonElement>('[data-bg="dark"]')!.click();
    expect(mode()).toContain("pbv-bg-dark");
  });

  it("added and deleted images show one labelled side and no mode switcher", async () => {
    await open(file({ status: "added", binary: { kind: "image", headBytes: 9 } }));
    expect(deps.api.blob).toHaveBeenCalledTimes(1);
    expect(deps.api.blob).toHaveBeenCalledWith(P, "head");
    expect(host().textContent).toContain("Added");
    expect(host().querySelector('[role="radiogroup"][aria-label="Comparison mode"]')).toBeNull();
    host().innerHTML = "";
    (deps.api.blob as any).mockClear();
    await open(file({ status: "removed", binary: { kind: "image", baseBytes: 9 } }));
    expect(deps.api.blob).toHaveBeenCalledWith(P, "base");
    expect(host().textContent).toContain("Deleted");
  });

  it("revokes every object URL on close, removes itself and restores focus", async () => {
    const onClose = vi.fn();
    const h = await open(file(), { onClose });
    expect(revoked).toEqual([]);
    h.close();
    expect(revoked.sort()).toEqual(["blob:test/1", "blob:test/2"]);
    expect(host().querySelector(".pbv")).toBeNull();
    expect(document.activeElement?.id).toBe("opener");
    expect(onClose).toHaveBeenCalledOnce();
    h.close();
    expect(revoked.length).toBe(2); // idempotent
  });

  it("revokes a URL that finishes loading after close", async () => {
    let resolve!: (b: Blob) => void;
    (deps.api.blob as any).mockImplementation(() => new Promise<Blob>((r) => (resolve = r)));
    const h = openImageDiff(file({ status: "added", binary: { kind: "image" } }), deps, host());
    h.close();
    resolve(new Blob(["x"], { type: "image/png" }));
    await tick();
    expect(revoked).toEqual(["blob:test/1"]);
  });

  it("refuses a blob that is not an allowlisted image type", async () => {
    (deps.api.blob as any).mockResolvedValue(new Blob(["<script>"], { type: "text/html" }));
    openImageDiff(file({ status: "added", binary: { kind: "image" } }), deps, host());
    await tick();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(host().querySelector("img")).toBeNull();
    expect(host().textContent).toMatch(/Couldn't load/);
  });

  it("shows a message when one side fails", async () => {
    (deps.api.blob as any).mockImplementation(async (_p: string, s: string) => {
      if (s === "base") throw { status: 404, error: "nope" };
      return new Blob(["x"], { type: "image/png" });
    });
    await open();
    expect(host().textContent).toContain("This version does not exist.");
  });

  it("Esc closes; Tab and Shift+Tab are trapped", async () => {
    await open();
    const root = host().querySelector<HTMLElement>(".pbv")!;
    const items = [...root.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input, [tabindex]:not([tabindex="-1"])')].filter((x) => x.tabIndex >= 0);
    const first = items[0]!;
    const last = items[items.length - 1]!;
    last.focus();
    const ev = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    last.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(first);
    first.focus();
    const back = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    first.dispatchEvent(back);
    expect(back.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(last);
    key(root, "Escape");
    expect(host().querySelector(".pbv")).toBeNull();
  });

  it("'Used on' navigates (closing first) and the comment button calls onComment", async () => {
    await open();
    host().querySelector<HTMLAnchorElement>("a.pbp-link")!.click();
    expect(deps.onNavigate).toHaveBeenCalledWith("/x/page/", "src/content/docs/x/page.md", 7);
    expect(host().querySelector(".pbv")).toBeNull();
    await open();
    [...host().querySelectorAll("button")].find((b) => b.textContent === "Comment on this file")!.click();
    expect(deps.onComment).toHaveBeenCalledWith(P);
  });

  it("never injects markup: hostile names and titles stay text", async () => {
    const f = file({ path: 'a/<img src=x onerror=alert(1)>.svg' });
    f.binary!.usedOn = [{ path: "p.md", url: "/ok/", title: "<script>alert(1)</script>", line: 1 }];
    await open(f);
    expect(host().querySelector("script")).toBeNull();
    expect(host().querySelectorAll("img[onerror]").length).toBe(0);
    expect(host().querySelector(".pbv-name")!.textContent).toContain("<img src=x onerror=alert(1)>");
  });
});

describe("renderTextDiff", () => {
  it("renders line numbers, markers and classes", () => {
    const el = renderTextDiff("@@ -3,3 +3,3 @@ ctx\n a\n-b\n+c\n d\n\\ No newline at end of file");
    const rows = [...el.querySelectorAll("tbody tr")];
    expect(rows.map((r) => r.className)).toEqual(["pbd-hunk", "pbd-ctx", "pbd-del", "pbd-add", "pbd-ctx", "pbd-meta"]);
    const nums = (r: Element) => [...r.querySelectorAll(".pbd-num")].map((x) => x.textContent);
    expect(nums(rows[1]!)).toEqual(["3", "3"]);
    expect(nums(rows[2]!)).toEqual(["4", ""]);
    expect(nums(rows[3]!)).toEqual(["", "4"]);
    expect(nums(rows[4]!)).toEqual(["5", "5"]);
    expect(rows[3]!.querySelector(".pbd-text")!.textContent).toBe("c");
  });
  it("keeps hostile patch lines as text (no elements created)", () => {
    const evil = '@@ -1,1 +1,2 @@ <b>x</b>\n-<script>alert(1)</script>\n+<img src=x onerror="alert(1)">\n <svg onload=alert(1)>';
    const el = renderTextDiff(evil);
    document.body.append(el);
    expect(el.querySelector("img, script, svg, b")).toBeNull();
    expect(el.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(el.textContent).toContain("<script>alert(1)</script>");
    expect(el.querySelectorAll("[onerror], [onload]").length).toBe(0);
  });
});
