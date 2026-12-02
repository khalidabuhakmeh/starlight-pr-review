// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { groupFiles } = await import("../src/client/panel.js");

const hunk = (i: number, viewed = false) => ({ index: i, newStart: 5, newEnd: 6, addedLines: [5], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: `h${i}`.padEnd(20, "0"), viewed });
const page = (path: string, url: string, over: Record<string, unknown> = {}) => ({ path, status: "modified", additions: 3, deletions: 1, isPage: true, url, diffUrl: "https://x", viewed: false, githubViewed: null, title: path.split("/").pop()!.replace(".md", ""), hunks: [hunk(0)], ...over });
const files = () => [
  { path: "src/assets/logo.svg", status: "added", additions: 7, deletions: 0, isPage: false, diffUrl: "https://github.com/o/r/pull/5/files#logo", hunks: [], viewed: false, githubViewed: null, binary: { kind: "image", headBytes: 448 } },
  page("src/content/docs/index.mdx", "/", { title: "Home" }),
  page("src/content/docs/guides/a.md", "/guides/a/", { title: "Alpha" }),
  page("src/content/docs/guides/new-name.md", "/guides/new-name/", { title: "Renamed page", status: "renamed", previousPath: "src/content/docs/guides/old-name.md", previousUrl: "/guides/old-name/" }),
  page("src/content/docs/guides/gone.md", "/guides/gone/", { title: "Gone", status: "removed", disabled: "deleted", hunks: [] }),
];
const state = (over: Partial<ApiState> = {}): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 4 },
    pr: { number: 5, title: "Every change type in one PR", author: "alice", url: "https://github.com/o/r/pull/5", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "alice", avatarUrl: "" }, viewer: { login: "alice", avatarUrl: "" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: files(), ...over,
  }) as unknown as ApiState;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async (s = state()) => {
  history.replaceState(null, "", "/guides/a/");
  document.body.innerHTML = `<main><p data-pr-src="src/content/docs/guides/a.md" data-pr-lines="5-6">a</p></main>`;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(s);
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  drawer?.destroy(); // a second mount in one test must not leave the first drawer's timers running
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.unstubAllGlobals();
});
const li = (d: { shadow: ShadowRoot }, path: string) => d.shadow.querySelector<HTMLElement>(`li.file[data-path="${path}"]`)!;


const css = readFileSync("src/client/styles.css", "utf8");
const rule = (sel: string) => css.split("\n").filter((l) => l.startsWith(sel + " {") || l.includes(`, ${sel} {`) || l.startsWith(`${sel}, `)).join("\n");

describe("controls look like controls", () => {
  it("Current page is a toggle: aria-pressed flips on click and resets when the filter changes", async () => {
    const d = await mount();
    const b = d.shadow.querySelector<HTMLButtonElement>("button.go-current")!;
    expect(b.getAttribute("aria-pressed")).toBe("false");
    b.click();
    expect(b.getAttribute("aria-pressed")).toBe("true");
    const i = d.shadow.querySelector<HTMLInputElement>("input.filter")!;
    i.value = "a";
    i.dispatchEvent(new Event("input"));
    expect(b.getAttribute("aria-pressed")).toBe("false");
    expect(css).toMatch(/button\[aria-pressed="true"\]:not\(:disabled\) \{ background: color-mix\(in srgb, var\(--prr-accent\)/);
  });
  it("icon buttons hold one SVG and no text glyph; accessible names stay", async () => {
    const d = await mount();
    const pick = (sel: string) => d.shadow.querySelector<HTMLButtonElement>(sel)!;
    for (const b of [...d.shadow.querySelectorAll<HTMLButtonElement>(".seg button"), pick(".head-line button[aria-label^=Collapse]"), pick(".rail button"), pick(".banner.tip button.x")]) {
      expect(b.classList.contains("icon-btn")).toBe(true);
      expect(b.textContent).toBe("");
      expect(b.children).toHaveLength(1);
      const svg = b.firstElementChild as SVGElement;
      expect(svg.tagName.toLowerCase()).toBe("svg");
      expect(svg.getAttribute("viewBox")).toBe("0 0 16 16");
      expect(svg.getAttribute("aria-hidden")).toBe("true");
      expect(b.getAttribute("aria-label")).toBeTruthy();
    }
    expect(pick("button.x").getAttribute("aria-label")).toBe("Dismiss tip");
    expect(pick(".head-line button[aria-label^=Collapse]").getAttribute("aria-label")).toBe("Collapse PR review (Esc)");
    expect(rule(".icon-btn")).toMatch(/width: 28px; height: 28px/);
    expect(rule(".icon-btn svg")).toContain("display: block");
  });
  it("secondary buttons are filled at rest; Dock is one of them", () => {
    expect(css).toMatch(/button:where\(:not\(:disabled\)\) \{ background: var\(--prr-fill\)/);
    expect(css).toMatch(/button:active:not\(:disabled\) \{ background: var\(--prr-fill-active\)/);
  });
  it("Viewed is a disclosure button with a chevron and aria-expanded", async () => {
    const d = await mount();
    const t = d.shadow.querySelector<HTMLButtonElement>(".bucket-toggle")!;
    expect(t.querySelector("svg")).not.toBeNull();
    expect(t.textContent).toBe("Viewed (0)");
    expect(t.getAttribute("aria-expanded")).toBe("false");
  });
  it("text inputs look like text boxes: fill, hairline border, 6px radius, focus ring, muted placeholder", () => {
    expect(css).toMatch(/textarea, select \{ background: var\(--prr-input-bg\); color: var\(--prr-text\); border: 1px solid var\(--prr-input-border\); border-radius: 6px/);
    expect(css).toMatch(/input\.filter:focus \{ outline: 2px solid var\(--prr-accent\)/);
    expect(css).toMatch(/::placeholder, textarea::placeholder \{ color: var\(--prr-muted\)/);
  });
});

describe("labels look like labels", () => {
  it("status chips share one badge: Added / Modified / Renamed / Deleted keep their class", async () => {
    const d = await mount();
    const by = (c: string) => d.shadow.querySelector(`.chip.${c}`)!.textContent;
    expect([by("chip-added"), by("chip-modified"), by("chip-renamed"), by("chip-removed")]).toEqual(["Added", "Modified", "Renamed", "Deleted"]);
    expect(rule(".chip")).toContain("width: 68px"); // a fixed column keeps the titles aligned
    expect(css).toMatch(/\.chip, \.tag, \.meta-line \.dry, [^{]*\{[^}]*padding: 1px 6px; border: 0; border-radius: 5px; font-size: 11px;[^}]*font-weight: 500/);
    expect(css).toMatch(/\.chip-added \{ background: var\(--prr-ok-bg\); color: var\(--prr-ok-fg\)/);
    expect(css).toMatch(/\.chip-removed \{ background: var\(--prr-bad-bg\); color: var\(--prr-bad-fg\)/);
  });
  it("Frontmatter is a tag badge; Dry run is a warning badge; shortcuts are keys", async () => {
    const s = state();
    s.files[2]!.hunks = [{ ...hunk(0), region: "frontmatter" }] as never;
    const d = await mount(s);
    const tw = d.shadow.querySelector<HTMLButtonElement>('li.file[data-path="src/content/docs/guides/a.md"] .twisty')!;
    if (tw.getAttribute("aria-expanded") !== "true") tw.click();
    const tag = d.shadow.querySelector(".tag.tag-fm")!;
    expect(tag.textContent).toBe("Frontmatter");
    const dry = d.shadow.querySelector(".meta-line .dry")!;
    expect(dry.textContent).toBe("Dry run");
    expect(css).toMatch(/\.meta-line \.dry \{ background: var\(--prr-warn-bg\); color: var\(--prr-warn-fg\)/);
    const kbds = [...d.shadow.querySelectorAll(".banner.tip kbd")].map((k) => k.textContent);
    expect(kbds).toEqual(["j", "k", "v", "?"]);
    expect(rule("kbd")).toMatch(/border: 1px solid[^;]*; border-bottom-width: 2px; border-radius: 4px; background: var\(--prr-fill\)/);
  });
});

describe("collapsed rail", () => {
  const vt = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLElement>(".rail .vt")!;
  const railBtn = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>(".rail button")!;
  it("shows #n · title and names the expand button after the PR", async () => {
    const d = await mount();
    expect(vt(d).textContent).toBe("#5 · Every change type in one PR");
    expect(railBtn(d).getAttribute("aria-label")).toBe("Expand review of PR #5: Every change type in one PR");
    expect(railBtn(d).title).toBe("Expand review of PR #5: Every change type in one PR");
    expect(vt(d).title).toBe("#5 · Every change type in one PR");
  });
  it("falls back to PR review before the state loads and when the API is off", async () => {
    const early = new Drawer();
    document.body.append(early.host);
    const e = early.host.shadowRoot!;
    expect(e.querySelector(".rail .vt")!.textContent).toBe("PR review");
    early.destroy();
    api.status.mockResolvedValue({ enabled: false, reason: "host" });
    const off = new Drawer();
    document.body.append(off.host);
    void off.load();
    await flush();
    expect(off.shadow.querySelector(".rail .vt")!.textContent).toBe("PR review");
    expect(off.shadow.querySelector(".rail button")!.getAttribute("aria-label")).toBe("Expand PR review");
    off.destroy();
  });
  it("sets the title as text, never as HTML", async () => {
    const s = state();
    s.pr.title = '<img src=x onerror="window.__pwned=1"> & <b>bold</b>';
    const d = await mount(s);
    expect(vt(d).textContent).toBe('#5 · <img src=x onerror="window.__pwned=1"> & <b>bold</b>');
    expect(d.shadow.querySelector(".rail img, .rail b")).toBeNull();
  });
  it("is one vertical line, truncated with an ellipsis", () => {
    const r = rule(".rail .vt");
    for (const p of ["writing-mode: vertical-rl", "white-space: nowrap", "overflow: hidden", "text-overflow: ellipsis", "min-height: 0", "max-height: 100%"]) expect(r).toContain(p);
  });
  it("shows the count as text with a thin track, and a check at 100%", async () => {
    const d = await mount();
    const prog = d.shadow.querySelector<HTMLElement>(".rail .rail-prog")!;
    const total = prog.getAttribute("aria-valuemax")!;
    expect(prog.querySelector(".rail-count")!.textContent).toBe(`0/${total}`);
    expect(prog.getAttribute("role")).toBe("progressbar");
    expect([prog.getAttribute("aria-valuemin"), prog.getAttribute("aria-valuenow")]).toEqual(["0", "0"]);
    expect(prog.getAttribute("aria-valuetext")).toBe(`0 of ${total} changes viewed`);
    expect(prog.title).toBe(`0 of ${total} changes viewed`);
    expect(prog.querySelector<HTMLElement>(".rail-done")!.hidden).toBe(true);
    expect(rule(".rail-track")).toContain("width: 3px");
    const s = state();
    for (const f of s.files as any[]) { f.viewed = true; for (const h of f.hunks) h.viewed = true; }
    const d2 = await mount(s);
    const p2 = d2.shadow.querySelector<HTMLElement>(".rail .rail-prog")!;
    expect(p2.classList.contains("done")).toBe(true);
    expect(p2.querySelector<HTMLElement>(".rail-done")!.hidden).toBe(false);
    expect(p2.querySelector(".rail-done svg")).not.toBeNull();
    expect(p2.getAttribute("aria-valuetext")).toMatch(/of .* changes viewed/);
  });
});
