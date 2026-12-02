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

describe("groups: pages first, other files last", () => {
  it("Pages comes first even when the home page is not the first file", () => {
    const fs = [page("g/a.md", "/guides/a/"), page("index.mdx", "/")];
    expect(groupFiles(fs as never).map((x) => x.label)).toEqual(["Pages", "Guides"]);
  });
  it("orders page groups before 'Other files', and puts the home page under 'Pages'", () => {
    const g = groupFiles(files() as never);
    expect(g.map((x) => x.label)).toEqual(["Pages", "Guides", "Other files"]);
    expect(g[0]!.files.map((f) => f.path)).toEqual(["src/content/docs/index.mdx"]);
  });
  it("renders in that order in the drawer", async () => {
    const d = await mount();
    expect([...d.shadow.querySelectorAll("li.group")].map((e) => e.textContent)).toEqual(["Pages", "Guides", "Other files"]);
  });
});

describe("one-line file rows", () => {
  it("arrow, fixed status text, title + muted path on one line, +/- and the Viewed toggle last", async () => {
    const d = await mount();
    const head = li(d, "src/content/docs/guides/a.md").querySelector(".file-head")!;
    expect([...head.children].map((c) => c.className.split(" ")[0])).toEqual(["twisty", "chip", "fname", "counts", "vcheck"]);
    expect(head.querySelector(".chip")!.textContent).toBe("Modified");
    expect(head.querySelector(".fname a.link")!.textContent).toBe("Alpha");
    expect(head.querySelector(".ftail")!.textContent).toBe("/guides/a/");
    expect(head.querySelector(".fname")!.getAttribute("title")).toContain("Alpha");
    expect((head.lastElementChild as HTMLInputElement).type).toBe("checkbox");
    expect(head.lastElementChild!.getAttribute("aria-label")).toBe("Mark src/content/docs/guides/a.md as viewed");
  });
  it("a rename shows 'old → new' in the path slot; no third line", async () => {
    const d = await mount();
    const row = li(d, "src/content/docs/guides/new-name.md");
    expect(row.querySelector(".ftail")!.textContent).toBe("/guides/old-name/ → /guides/new-name/");
    expect(row.querySelector(".rename")).toBeNull();
    expect(row.querySelector(".chip")!.textContent).toBe("Renamed");
  });
  it("a deleted page says so in the status and the tooltip, not in a note line", async () => {
    const d = await mount();
    const row = li(d, "src/content/docs/guides/gone.md");
    expect(row.querySelector(".chip")!.textContent).toBe("Deleted");
    expect(row.querySelector(".note")).toBeNull();
    expect(row.querySelector(".fname")!.getAttribute("title")).toContain("no longer exists");
  });
  it("the whole row expands (name area included), but the Viewed toggle does not", async () => {
    const d = await mount();
    (d.viewed as unknown as { windowMs: number }).windowMs = 0; // this test is about the row, not the coalescing window
    const path = "src/content/docs/guides/a.md";
    const expanded = () => li(d, path).querySelector(".twisty")!.getAttribute("aria-expanded");
    const start = expanded();
    li(d, path).querySelector<HTMLElement>(".fname")!.click();
    expect(expanded()).not.toBe(start);
    li(d, path).querySelector<HTMLElement>(".counts")!.click();
    expect(expanded()).toBe(start);
    const mid = expanded();
    li(d, path).querySelector<HTMLInputElement>(".file-check")!.click();
    expect(expanded()).toBe(mid); // ticking Viewed never toggles the row
  });
});

describe("empty sections are not shown", () => {
  it("Viewed is hidden while nothing is viewed, and Threads is one muted line", async () => {
    const d = await mount();
    const toggles = [...d.shadow.querySelectorAll<HTMLElement>(".bucket-toggle")].filter((b) => !b.hidden);
    expect(toggles.map((b) => b.textContent)).toEqual([]);
    expect(d.shadow.querySelector(".threads-none")!.textContent).toContain("No review threads");
    expect(d.shadow.querySelector(".threads-toggle")).toBeNull();
  });
  it("Viewed appears as soon as something is viewed", async () => {
    const s = state();
    (s.files[2] as any).hunks = [hunk(0, true)];
    const d = await mount(s);
    const t = [...d.shadow.querySelectorAll<HTMLElement>(".bucket-toggle")].find((b) => !b.hidden && b.textContent!.includes("Viewed"));
    expect(t).toBeDefined();
  });
});

describe("calmer header", () => {
  it("line 1 is 'PR #5 · title' with a link; line 2 is '@author · Dry run · n/m viewed' with a thin bar", async () => {
    const d = await mount();
    const h1 = d.shadow.querySelector(".head-line .title")!;
    expect(h1.textContent).toBe("PR #5 · Every change type in one PR");
    expect(h1.querySelector("a.pr-link")!.getAttribute("href")).toBe("https://github.com/o/r/pull/5");
    const line = d.shadow.querySelector(".meta-line")!;
    expect(line.querySelector(".who-by .actor-login")!.textContent).toBe("@alice");
    expect(line.querySelector(".dry")!.textContent).toBe("Dry run");
    expect(line.querySelector("span.meta")!.textContent).toBe("0/5 viewed");
    expect(d.shadow.querySelector(".hbar")!.getAttribute("aria-valuemax")).toBe("5");
  });
  it("'as you' is absent when you are the author, and a tooltip when you are not", async () => {
    const d = await mount();
    expect(d.shadow.querySelector(".who-me")).toBeNull();
    d.destroy();
    drawer = undefined;
    const s = state();
    s.viewer = { login: "bob", avatarUrl: "" } as never;
    const d2 = await mount(s);
    expect(d2.shadow.querySelector(".who-me")!.getAttribute("title")).toBe("You are reviewing as @bob");
    expect(d2.shadow.querySelector(".meta-line")!.textContent).not.toContain("reviewing as");
  });
  it("Prev and Next are arrow buttons with tooltips; include-viewed lives in the shortcuts popover", async () => {
    const d = await mount();
    const [prev, next] = [...d.shadow.querySelectorAll<HTMLButtonElement>(".seg button")];
    expect([prev!.textContent, next!.textContent]).toEqual(["", ""]); // SVG icons, not text glyphs
    expect([prev!, next!].every((b) => b.querySelectorAll("svg[viewBox='0 0 16 16']").length === 1 && b.classList.contains("icon-btn"))).toBe(true);
    expect(prev!.getAttribute("aria-label")).toBe("Previous unviewed change");
    expect(prev!.title).toBe("Previous unviewed change (k)");
    expect(d.shadow.querySelector("header .opt")).toBeNull();
    d.shadow.querySelector<HTMLButtonElement>("button.help-btn")!.click();
    const cb = d.shadow.querySelector<HTMLInputElement>(".help .opt input")!;
    cb.checked = true;
    cb.dispatchEvent(new Event("change"));
    expect(sessionStorage.getItem("pr-review:incl-viewed")).toBe("1");
  });
  it("the tip is one muted line with a × that retires it for good", async () => {
    const d = await mount();
    const tip = d.shadow.querySelector(".banner.tip")!;
    expect(tip.textContent).toContain("move between changes");
    tip.querySelector<HTMLButtonElement>("button.x")!.click();
    expect(d.shadow.querySelector(".banner.tip")).toBeNull();
    expect(localStorage.getItem("pr-review:hint-seen")).toBe("1");
  });
});

describe("image card", () => {
  it("no repeated status badge; the actions are text links: Compare · Comment · GitHub", async () => {
    const d = await mount();
    const card = li(d, "src/assets/logo.svg").querySelector(".pbp")!;
    expect(card.querySelector(".pbp-badge")).toBeNull();
    expect([...card.querySelectorAll(".pbp-actions > *")].map((e) => e.textContent)).toEqual(["Compare", "Comment", "GitHub"]);
    expect(card.querySelector(".pbp-thumb")).not.toBeNull();
  });
});

describe("quiet styling", () => {
  const css = readFileSync("src/client/styles.css", "utf8");
  const rule = (sel: string) => [...css.matchAll(new RegExp(`(?:^|\\n)${sel.replace(/[.[\]()]/g, "\\$&")} \\{([^}]*)\\}`, "g"))].map((m) => m[1]).join(" ");
  it("buttons, chips, the tip and the current file carry no border or frame", () => {
    expect(rule("button")).toMatch(/border:\s*0/);
    expect(rule(".chip")).toMatch(/border:\s*0/);
    expect(rule(".banner.tip")).toMatch(/border:\s*0/);
    expect(css).not.toMatch(/li\.file\.current \{[^}]*(box-shadow|border)/);
  });
  it("keeps a visible focus ring and a visible boundary only on inputs and the primary button", () => {
    expect(css).toMatch(/button:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--prr-accent\)/);
    expect(rule("input.filter:focus")).toMatch(/border-color:\s*var\(--prr-accent\)/);
    expect(rule("button.primary")).toMatch(/background:\s*var\(--prr-primary-bg\)/);
  });
  it("uses the type scale 13/12 and no bare --sl-font", () => {
    expect(css).not.toMatch(/var\(--sl-font(-mono)?\)/);
    expect(rule(".fname a.link")).toMatch(/font-weight:\s*500/);
    expect(rule(".title")).toMatch(/font-weight:\s*500/);
  });
});
