// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), classify: vi.fn(), createDraft: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { saveCache } = await import("../src/client/state-cache.js");

const IMG = "src/content/docs/guides/fundamentals/images/diagram.svg";
const CFG = "astro/astro.config.mjs";
const BIN = "src/assets/font.woff2";
const PAGE_SRC = "src/content/docs/guides/fundamentals/index.md";

const file = (path: string, extra: Record<string, unknown> = {}) => ({ path, status: "modified", additions: 1, deletions: 1, isPage: false, diffUrl: `https://github.com/o/r/pull/9/files#diff-${path}`, hunks: [], viewed: false, githubViewed: null, ...extra });
const mk = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 3 },
    pr: { number: 9, title: "T", author: "a", url: "https://github.com/o/r/pull/9", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" },
    drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [
      file(IMG, { binary: { kind: "image", mime: "image/svg+xml", headBytes: 2048, baseBytes: 1024, usedOn: [{ path: PAGE_SRC, url: "/guides/fundamentals/", title: "Fundamentals", line: 68 }] } }),
      file(CFG, { patch: "@@ -1,2 +1,2 @@\n a\n-old\n+new\n" }),
      file(BIN, { binary: { kind: "other", headBytes: 5000 } }),
    ],
  }) as unknown as ApiState;

const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async (state = mk()) => {
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(state);
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
const esc = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }));

beforeEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  api.classify.mockResolvedValue({ kind: "file", reason: "no-patch" });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: "image/svg+xml" }), { status: 200, headers: { "content-type": "image/svg+xml" } })));
  URL.createObjectURL = vi.fn(() => "blob:x");
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.unstubAllGlobals();
});
const commentBtn = (d: { shadow: ShadowRoot }) => [...row(d, IMG).querySelectorAll<HTMLButtonElement>(".pbp-actions button")].find((b) => b.getAttribute("aria-label")?.startsWith("Comment on") === true)!;
const row = (d: { shadow: ShadowRoot }, path: string) => d.shadow.querySelector<HTMLElement>(`li.file[data-path="${path}"]`)!;

describe("non-page rows", () => {
  it("renders an image thumbnail widget, a text diff toggle, and binary metadata, per file kind", async () => {
    const d = await mount();
    const img = row(d, IMG);
    expect(img.querySelector(".pbp[data-pr-binary=image] button.pbp-thumb")).not.toBeNull();
    expect(img.textContent).toContain("Used on");
    expect(img.querySelector("button.diff-toggle")).toBeNull();

    const cfg = row(d, CFG);
    expect(cfg.querySelector(".pbp")).toBeNull();
    const toggle = cfg.querySelector<HTMLButtonElement>("button.diff-toggle")!;
    expect(toggle.textContent).toBe("Show diff");
    expect(toggle.querySelector("svg.icon")).not.toBeNull(); // same icon as a change row's Diff button
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(cfg.querySelector(".pbd")).toBeNull(); // lazy
    toggle.click();
    expect(toggle.textContent).toBe("Hide diff");
    expect(cfg.querySelector(".pbd-table")!.textContent).toContain("+new".slice(1)); // text rendered through textContent
    expect(cfg.querySelector(".diff-box")!.hasAttribute("hidden")).toBe(false);
    toggle.click();
    expect(cfg.querySelector<HTMLElement>(".diff-box")!.hidden).toBe(true);

    const bin = row(d, BIN);
    expect(bin.querySelector(".pbp[data-pr-binary=other]")).not.toBeNull();
    expect(bin.querySelector("button.pbp-thumb")).toBeNull();
    expect(bin.textContent).toMatch(/4\.9 KB|5000|KB/);
  });

  it("keeps the preview widget (and its loaded thumbnail) across re-renders", async () => {
    const d = await mount();
    const w1 = row(d, IMG).querySelector(".pbp");
    d.viewed.set({ paths: [CFG], viewed: true }); // re-renders the list
    await flush();
    expect(row(d, IMG).querySelector(".pbp")).toBe(w1);
  });
});

describe("viewer hosting and Esc order", () => {
  it("opens the viewer inside the drawer's own layer and Esc closes viewer, then composer, then collapses the drawer", async () => {
    const d = await mount();
    row(d, IMG).querySelector<HTMLButtonElement>("button.pbp-thumb")!.click();
    const wrap = d.shadow.querySelector(".viewer-wrap")!;
    expect(wrap.querySelector("[role=dialog][aria-modal=true]")).not.toBeNull();
    // a composer is open underneath too
    commentBtn(d).click();
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(false);
    const aside = d.shadow.querySelector("aside")!;

    esc();
    expect(d.shadow.querySelector(".viewer-wrap")).toBeNull(); // 1. viewer
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(false);
    expect(aside.classList.contains("collapsed")).toBe(false);
    esc();
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(true); // 2. composer
    expect(aside.classList.contains("collapsed")).toBe(false);
    esc();
    expect(aside.classList.contains("collapsed")).toBe(true); // 3. drawer
  });

  it("shortcuts are ignored while the viewer is open", async () => {
    const d = await mount();
    row(d, IMG).querySelector<HTMLButtonElement>("button.pbp-thumb")!.click();
    const before = (window as any).__x;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "?", shiftKey: true, bubbles: true }));
    expect(d.shadow.querySelector(".help")).toBeNull();
    void before;
  });
});

describe("comment and navigate callbacks", () => {
  it("'Comment on this file' opens a whole-file FILE composer once /state is confirmed", async () => {
    const d = await mount();
    commentBtn(d).click();
    const c = d.shadow.querySelector(".composer")!;
    expect(c.hasAttribute("hidden")).toBe(false);
    expect(c.textContent).toContain("Whole-file comment");
    expect(c.textContent).toContain("Whole-file comment (no line)");
    expect(c.querySelector(".range")!.hasAttribute("hidden")).toBe(true);
  });

  it("is disabled while the drawer shows cached data (read-only), with the reason", async () => {
    saveCache(mk());
    let release!: (s: ApiState) => void;
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockReturnValue(new Promise<ApiState>((r) => (release = r)));
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    commentBtn(drawer).click();
    expect(drawer.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(true);
    expect(drawer.shadow.textContent).toContain("Syncing with the dev server");
    // viewing still works while unconfirmed
    row(drawer, IMG).querySelector<HTMLButtonElement>("button.pbp-thumb")!.click();
    expect(drawer.shadow.querySelector(".viewer-wrap")).not.toBeNull();
    release(mk());
    await flush();
  });

  it("is blocked while the index is stale", async () => {
    const s = mk();
    s.drift = { ...s.drift, indexStale: true, indexedHead: "o", prHead: "n" };
    const d = await mount(s);
    commentBtn(d).click();
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(true);
  });

  it("a 'Used on' link goes through change navigation: the page and the referencing line are stored for the next page", async () => {
    const d = await mount();
    const link = row(d, IMG).querySelector<HTMLAnchorElement>(".pbp-used a")!;
    link.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    expect(JSON.parse(sessionStorage.getItem("pr-review:goto")!)).toEqual({ path: PAGE_SRC, hunkIndex: -1, lo: 68, hi: 68, kind: "image" });
    expect(sessionStorage.getItem("pr-review:cursor")).toBeNull();
  });
});

describe("whole-file comments", () => {
  it("openFile sends subject:\"file\" with no lines, says 'Whole-file comment', previews the body without a line link, and offers no suggestion", async () => {
    const d = await mount();
    api.createDraft.mockResolvedValue({ draft: { draftId: "d1", path: IMG, startLine: 0, endLine: 0, kind: "file", body: "Looks good", commitSha: "h", createdAt: "t", status: "synced" }, classification: { kind: "file" } });
    commentBtn(d).click();
    const c = d.shadow.querySelector(".composer")!;
    expect(c.textContent).toContain("Whole-file comment");
    expect(c.querySelector<HTMLElement>(".suggest-btn")!.hidden).toBe(true);
    const ta = c.querySelector<HTMLTextAreaElement>("textarea:not(.mono)")!;
    ta.value = "Looks good";
    ta.dispatchEvent(new Event("input"));
    const preview = c.querySelector(".preview")!.textContent!;
    expect(preview).toContain("Source: https://github.com/o/r/blob/h/");
    expect(preview).not.toMatch(/#L\d/); // no line anchor
    c.querySelector<HTMLButtonElement>("button.primary")!.click();
    await flush();
    expect(api.createDraft).toHaveBeenCalledTimes(1);
    const req = api.createDraft.mock.calls[0]![0];
    expect(req).toEqual({ path: IMG, subject: "file", body: "Looks good" });
    expect("startLine" in req).toBe(false);
    expect(api.classify).not.toHaveBeenCalled();
  });

  it("line-less drafts are labelled 'whole file' (never :0 or :1) and open the page or the diff", async () => {
    const s = mk();
    s.drafts = [
      { draftId: "a", path: IMG, startLine: 0, endLine: 0, kind: "file", body: "on the image", commitSha: "h", createdAt: "t", status: "synced" } as never,
      { draftId: "b", path: CFG, startLine: 0, endLine: 0, kind: "file", body: "on the config", commitSha: "h", createdAt: "t", status: "synced" } as never,
    ];
    const d = await mount(s);
    const labels = [...d.shadow.querySelectorAll(".draft .draft-go")].map((b) => b.textContent);
    expect(labels).toEqual(["diagram.svg (whole file)", "astro.config.mjs (whole file)"]);
    for (const l of labels) expect(l).not.toMatch(/:\d/);
    const open = vi.fn();
    vi.stubGlobal("open", open);
    [...d.shadow.querySelectorAll<HTMLButtonElement>(".draft .draft-go")][1]!.click(); // not a page: the diff on GitHub
    expect(open).toHaveBeenCalledWith(expect.stringContaining("github.com/o/r/pull/9/files"), "_blank", "noopener,noreferrer");
  });

  it("editing a whole-file draft keeps it whole-file", async () => {
    const s = mk();
    s.drafts = [{ draftId: "a", path: IMG, startLine: 0, endLine: 0, kind: "file", body: "x", commitSha: "h", createdAt: "t", status: "synced" } as never];
    const d = await mount(s);
    [...d.shadow.querySelectorAll<HTMLButtonElement>(".draft button")].find((b) => b.textContent === "Edit")!.click();
    const c = d.shadow.querySelector(".composer")!;
    expect(c.textContent).toContain("Whole-file comment");
    expect(c.querySelector<HTMLElement>(".range")!.hidden).toBe(true);
  });
});
