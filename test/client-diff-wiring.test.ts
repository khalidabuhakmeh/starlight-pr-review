// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, DiffResponse } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn(), createDraft: vi.fn(), updateDraft: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { clearSourceOnly } = await import("../src/client/rendered.js");

const P = "src/content/docs/x/page.md";
const hunk = (index: number, over: Record<string, unknown>) => ({ index, newStart: 1, newEnd: 1, addedLines: [], removed: [], sectionHeadingLine: null, sectionTitle: null, fingerprint: `h${index}`.padEnd(20, "0"), viewed: false, ...over });
const state = (head = "h1"): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 4 },
    pr: { number: 7, title: "T", author: "a", url: "https://github.com/o/r/pull/7", headRefOid: head, baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "me", avatarUrl: "" }, drift: { ok: true, localHead: head, prHead: head, checkedAt: null },
    files: [{ path: P, status: "modified", additions: 4, deletions: 2, isPage: true, url: "/x/page/", diffUrl: "https://github.com/o/r/pull/7/files#diff-x", viewed: false, githubViewed: null, title: "Page", hunks: [
      hunk(0, { newStart: 2, newEnd: 3, region: "frontmatter", frontmatterKeys: ["title", "sidebar.order"] }),
      hunk(1, { newStart: 5, newEnd: 6 }),
      hunk(2, { newStart: 20, newEnd: 21 }), // no block on the page: source only
      hunk(3, { newStart: 31, newEnd: 30, removed: [{ afterNewLine: 30, oldStart: 40, count: 2 }] }), // a deletion with nothing nearby
    ] }],
  }) as unknown as ApiState;
const diff = (): DiffResponse => ({
  path: P,
  hunks: [0, 1, 2, 3].map((i) => ({
    index: i, header: `@@ -${i + 1},2 +${i + 1},2 @@`, oldStart: i + 1, oldLines: 2, newStart: i + 1, newLines: 2, region: i === 0 ? "frontmatter" : "body",
    lines: [{ type: "ctx", oldNo: i + 1, newNo: i + 1, text: "same" }, { type: "del", oldNo: i + 2, text: "old text" }, { type: "add", newNo: i + 2, text: "new text" }],
  })),
}) as unknown as DiffResponse;

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
let fetchMock: ReturnType<typeof vi.fn>;
const mount = async (s = state()) => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<main><p id="a" data-pr-src="${P}" data-pr-lines="5-6">rendered</p></main>`;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(s);
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  clearSourceOnly();
  Object.values(api).forEach((m) => m.mockReset());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.classify.mockResolvedValue({ kind: "line" });
  fetchMock = vi.fn(async () => new Response(JSON.stringify(diff()), { status: 200, headers: { "content-type": "application/json" } }));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.unstubAllGlobals();
});
const row = (d: { shadow: ShadowRoot }, i: number) => d.shadow.querySelectorAll<HTMLElement>("li.change")[i]!;
const diffBtn = (d: { shadow: ShadowRoot }, i: number) => row(d, i).querySelector<HTMLButtonElement>(".change-diff-btn")!;
const diffCalls = () => fetchMock.mock.calls.filter((c) => String(c[0]).includes("/diff")).length;

const modal = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLElement>(".dm");
const closeModal = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>(".dm .dm-close")!.click();

describe("Diff button on a change row", () => {
  it("loads lazily on first open, renders the hunk in the modal, caches, and disposes the widget on close", async () => {
    const d = await mount();
    expect(diffCalls()).toBe(0); // nothing is fetched until a diff is asked for
    diffBtn(d, 1).click();
    await flush();
    expect(diffCalls()).toBe(1);
    expect(modal(d)!.querySelector(".pdv .pdv-row.pdv-add .pdv-text")!.textContent).toBe("new text");
    expect(row(d, 1).querySelector(".pdv")).toBeNull(); // never inside the drawer row
    const widget = modal(d)!.querySelector(".pdv")!;
    closeModal(d);
    expect(modal(d)).toBeNull();
    expect(widget.isConnected).toBe(false);
    diffBtn(d, 1).click(); // reopen: from the loader's cache
    await flush();
    expect(diffCalls()).toBe(1);
    expect(modal(d)!.querySelector(".pdv")).not.toBeNull();
  });

  it("tears the modal and the loader down with the drawer", async () => {
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    const widget = d.shadow.querySelector(".pdv")!;
    d.destroy();
    expect(widget.isConnected).toBe(false);
    drawer = undefined;
  });

  it("a diff that is still loading when the modal closes never renders", async () => {
    let release!: (r: Response) => void;
    fetchMock.mockImplementationOnce(() => new Promise<Response>((r) => (release = r)));
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    closeModal(d);
    release(new Response(JSON.stringify(diff()), { status: 200 }));
    await flush();
    expect(d.shadow.querySelector(".pdv .pdv-row")).toBeNull();
  });

  it("a 413 shows a note with the GitHub link; other failures say what failed", async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "too big", details: { diffUrl: "https://github.com/o/r/pull/7/files" } }), { status: 413 }));
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    const note = modal(d)!.querySelector(".pdv-note")!;
    expect(note.textContent).toContain("too large");
    expect(note.querySelector("a")!.getAttribute("href")).toBe("https://github.com/o/r/pull/7/files");
  });
});

describe("labels", () => {
  it("Frontmatter with the changed keys, Source only where the page shows nothing, and nothing for rendered changes", async () => {
    const d = await mount();
    expect(row(d, 0).querySelector(".tag-fm")!.textContent).toBe("Frontmatter");
    expect(row(d, 0).querySelector(".tag-fm")!.getAttribute("title")).toContain("title, sidebar.order changed");
    expect(row(d, 1).querySelector(".tag")).toBeNull(); // a tagged paragraph covers 5-6
    expect(row(d, 2).querySelector(".tag-src")!.textContent).toBe("Source only");
    expect(row(d, 3).querySelector(".tag-src")!.textContent).toBe("Source only"); // deletion with no block next to it
  });
});

describe("navigating to a change the page cannot show", () => {
  const link = (d: { shadow: ShadowRoot }, i: number) => row(d, i).querySelector<HTMLButtonElement>("button.change-link")!;
  it("frontmatter and source-only changes open their diff in the drawer, with no apology note", async () => {
    const d = await mount();
    for (const i of [0, 2, 3]) {
      link(d, i).click();
      await flush();
      expect(modal(d)!.querySelector(".pdv")).not.toBeNull();
      expect(row(d, i).querySelector(".pdv")).toBeNull();
      closeModal(d);
    }
    expect(d.shadow.querySelector(".banner.note")).toBeNull();
    expect(d.shadow.querySelector(".banner.err")).toBeNull();
    // the modal header keeps the file-level actions
    link(d, 0).click();
    await flush();
    const head = modal(d)!.querySelector(".dm-head")!;
    expect([...head.querySelectorAll("button")].map((b) => b.textContent)).toContain("Comment on the file");
    expect(head.querySelector("a")!.getAttribute("href")).toContain("github.com/o/r/pull/7/files");
  });
  it("a change the page does show is highlighted on the page instead", async () => {
    const d = await mount();
    link(d, 1).click();
    await flush();
    expect(d.shadow.querySelector(".hl")).not.toBeNull();
    expect(modal(d)).toBeNull();
  });
  it("the d shortcut and the change bar's Diff button open the current change's diff", async () => {
    const d = await mount();
    link(d, 1).click();
    await flush();
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true, composed: true }));
    await flush();
    expect(modal(d)!.querySelector(".pdv")).not.toBeNull();
    closeModal(d);
    const bar = [...d.shadow.querySelectorAll<HTMLButtonElement>(".changebar button")].find((b) => b.textContent!.includes("Diff"))!;
    bar.click();
    await flush();
    expect(modal(d)!.querySelector(".pdv")).not.toBeNull();
  });
});

describe("commenting from the diff", () => {
  const open = async (d: InstanceType<typeof Drawer>) => {
    diffBtn(d, 1).click();
    await flush();
  };
  const plus = (d: { shadow: ShadowRoot }, side: string) => d.shadow.querySelector<HTMLButtonElement>(`.pdv button.pdv-plus[data-side=${side}]`)!;

  it("RIGHT: the normal flow, suggestions available", async () => {
    const d = await mount();
    await open(d);
    plus(d, "RIGHT").click();
    await flush();
    const c = d.shadow.querySelector(".composer")!;
    expect(c.hasAttribute("hidden")).toBe(false);
    expect(c.querySelector<HTMLElement>(".suggest-btn")!.hidden).toBe(false);
    expect(api.classify).toHaveBeenLastCalledWith(P, 2, 2);
    expect(c.querySelector(".classify")!.textContent).toBe("Inline on line 2");
  });

  it("LEFT: labelled as removed, no Suggest, classified on the old side, and saved with side:LEFT", async () => {
    api.createDraft.mockImplementation(async (r: { startLine: number }) => ({ draft: { draftId: "d", path: P, startLine: r.startLine, endLine: r.startLine, kind: "line", side: "LEFT", body: "why removed?", commitSha: "h", createdAt: "t", status: "synced" }, classification: { kind: "line" } }));
    const d = await mount();
    await open(d);
    plus(d, "LEFT").click();
    await flush();
    const c = d.shadow.querySelector(".composer")!;
    expect(c.textContent).toContain("(removed)");
    expect(c.querySelector(".classify")!.textContent).toBe("Inline on removed line 3");
    expect(c.querySelector<HTMLElement>(".suggest-btn")!.hidden).toBe(true);
    expect(api.classify).toHaveBeenLastCalledWith(P, 3, 3, "LEFT");
    const ta = c.querySelector<HTMLTextAreaElement>("textarea:not(.mono)")!;
    ta.value = "why removed?";
    ta.dispatchEvent(new Event("input"));
    c.querySelector<HTMLButtonElement>("button.primary")!.click();
    await flush();
    expect(api.createDraft).toHaveBeenCalledWith(expect.objectContaining({ path: P, startLine: 3, endLine: 3, side: "LEFT", body: "why removed?" }));
    expect("suggestion" in api.createDraft.mock.calls[0]![0]).toBe(false);
    expect(d.shadow.querySelector(".draft-go")!.textContent).toBe("page.md · line 3 (removed)");
  });

  it("the gate blocks it while the data is cached or the index is stale", async () => {
    const s = state();
    s.drift = { ...s.drift, indexStale: true, indexedHead: "o", prHead: "n" };
    const d = await mount(s);
    await open(d);
    expect(plus(d, "LEFT").disabled).toBe(true);
    plus(d, "LEFT").click();
    expect(d.shadow.querySelector(".composer")!.hasAttribute("hidden")).toBe(true);
  });

  it("editing a LEFT draft keeps Suggest hidden; a 422 shows the server's reason and keeps the text", async () => {
    const s = state();
    s.drafts = [{ draftId: "L1", path: P, startLine: 3, endLine: 3, kind: "line", side: "LEFT", body: "first words", commitSha: "h1", createdAt: "t", status: "synced" } as never];
    const d = await mount(s);
    [...d.shadow.querySelectorAll<HTMLButtonElement>(".draft button")].find((b) => b.textContent === "Edit")!.click();
    const c = d.shadow.querySelector(".composer")!;
    expect(c.querySelector<HTMLElement>(".suggest-btn")!.hidden).toBe(true);
    api.updateDraft.mockRejectedValueOnce({ status: 422, error: "Suggestions are not allowed on removed lines" });
    const ta = c.querySelector<HTMLTextAreaElement>("textarea:not(.mono)")!;
    ta.value = "edited words";
    ta.dispatchEvent(new Event("input"));
    c.querySelector<HTMLButtonElement>("button.primary")!.click();
    await flush();
    expect(c.querySelector(".banner.err")!.textContent).toContain("Suggestions are not allowed on removed lines");
    expect(c.hasAttribute("hidden")).toBe(false);
    expect(ta.value).toBe("edited words");
  });
});

describe("the diff cache follows the PR head", () => {
  it("a new head invalidates the loader and re-renders an open diff from fresh data", async () => {
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    expect(diffCalls()).toBe(1);
    const fresh = state("h2");
    fresh.files[0]!.hunks[1]!.newStart = 6; // the change moved
    api.state.mockResolvedValue(fresh);
    await d.reloadState();
    await flush();
    expect(diffCalls()).toBe(2);
    expect(modal(d)!.querySelector(".pdv .pdv-row")).not.toBeNull();
  });
  it("the same head keeps the cache", async () => {
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    api.state.mockResolvedValue(state("h1"));
    await d.reloadState();
    await flush();
    expect(diffCalls()).toBe(1);
  });
});

describe("blocks hidden in an inactive tab do not count as rendered", () => {
  const mountWith = async (html: string) => {
    history.replaceState(null, "", "/x/page/");
    document.body.innerHTML = html;
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue(state());
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    return drawer;
  };
  const link = (d: { shadow: ShadowRoot }, i: number) => row(d, i).querySelector<HTMLButtonElement>("button.change-link")!;
  const HTML = `<main><starlight-tabs><div role="tablist"><a role="tab" id="t1" aria-selected="true">Alpha</a><a role="tab" id="t2" aria-selected="false">Beta</a></div><div role="tabpanel" id="p1" aria-labelledby="t1"></div><div role="tabpanel" id="p2" aria-labelledby="t2" hidden><p id="a" data-pr-src="${P}" data-pr-lines="5-6">beta only</p></div></starlight-tabs></main>`;

  it("labels the hunk 'Other version' with the tab, and navigating opens its diff instead of pointing at nothing", async () => {
    const d = await mountWith(HTML);
    expect(row(d, 1).querySelector(".tag-src")!.textContent).toBe("Other version");
    expect(row(d, 1).querySelector(".tag-src")!.getAttribute("title")).toContain("In tab Beta");
    link(d, 1).click();
    await flush();
    expect(modal(d)!.querySelector(".pdv")).not.toBeNull();
    expect(d.shadow.querySelector(".hl")).toBeNull();
  });

  it("a block hidden any other way is plain 'Source only'", async () => {
    const d = await mountWith(`<main><div style="display:none"><p data-pr-src="${P}" data-pr-lines="5-6">x</p></div></main>`);
    expect(row(d, 1).querySelector(".tag-src")!.textContent).toBe("Source only");
  });

  it("switching the tab flips the label and the navigation target", async () => {
    const d = await mountWith(HTML);
    expect(row(d, 1).querySelector(".tag-src")).not.toBeNull();
    document.querySelector("#p2")!.removeAttribute("hidden"); // the tab is now shown; the observer re-checks
    await flush();
    expect(row(d, 1).querySelector(".tag")).toBeNull();
    link(d, 1).click();
    await flush();
    expect(d.shadow.querySelector(".hl")).not.toBeNull();
    expect(modal(d)).toBeNull();
  });

  it("a block inside a closed <details> is still rendered, and navigating opens it", async () => {
    const d = await mountWith(`<main><details id="dt"><summary>more</summary><p id="a" data-pr-src="${P}" data-pr-lines="5-6">in a closed details</p></details></main>`);
    expect(row(d, 1).querySelector(".tag")).toBeNull();
    link(d, 1).click();
    await flush();
    expect((document.getElementById("dt") as HTMLDetailsElement).open).toBe(true);
  });
});

describe("source-only labels belong to one {repo, pr, head}", () => {
  it("a new head starts clean, and so does a different PR served from a reused port", async () => {
    const { recordSourceOnly, renderingOf, sourceOnlyIdentity } = await import("../src/client/rendered.js");
    const s1 = state("h1");
    document.body.innerHTML = `<p data-pr-src="${P}" data-pr-lines="5-6">x</p>`;
    history.replaceState(null, "", "/x/page/");
    recordSourceOnly(document, s1.files, sourceOnlyIdentity(s1));
    expect(renderingOf(P, { index: 2, region: undefined })).toEqual({ kind: "source" });
    // a new head: another page was recorded under the old one; the new identity sees nothing of it
    history.replaceState(null, "", "/other/");
    const s2 = state("h2");
    recordSourceOnly(document, s2.files, sourceOnlyIdentity(s2));
    expect(renderingOf(P, { index: 2, region: undefined })).toBeUndefined();
    // another PR on the same origin
    const s3 = state("h2");
    s3.pr.number = 99;
    recordSourceOnly(document, s3.files, sourceOnlyIdentity(s3));
    expect(renderingOf(P, { index: 2, region: undefined })).toBeUndefined();
  });
  it("is cleared with the other per-PR and per-head state", async () => {
    const { clearPerPrState, clearStaleChangeState } = await import("../src/client/state-cache.js");
    sessionStorage.setItem("pr-review:source-only", "{}");
    clearStaleChangeState();
    expect(sessionStorage.getItem("pr-review:source-only")).toBeNull();
    sessionStorage.setItem("pr-review:source-only", "{}");
    clearPerPrState();
    expect(sessionStorage.getItem("pr-review:source-only")).toBeNull();
  });
});

describe("a head change never rebuilds diffs from the old hunks", () => {
  it("a hunk that becomes frontmatter shows the new label and a fresh diff, not the old ones", async () => {
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    expect(row(d, 1).querySelector(".tag")).toBeNull();
    const old = modal(d)!.querySelector(".pdv")!;
    const fresh = state("h2");
    Object.assign(fresh.files[0]!.hunks[1]!, { region: "frontmatter", frontmatterKeys: ["description", "date"] });
    api.state.mockResolvedValue(fresh);
    await d.reloadState();
    await flush();
    expect(row(d, 1).querySelector(".tag-fm")!.textContent).toBe("Frontmatter");
    expect(modal(d)!.querySelector(".dm-meta .tag-sum")!.textContent).toBe("description, date changed");
    expect(old.isConnected).toBe(false); // the old widget was disposed
    expect(modal(d)!.querySelector(".pdv .pdv-row")).not.toBeNull(); // rebuilt from the new load
    expect(diffCalls()).toBe(2);
  });
});

describe("an element with `hidden` never counts as rendered", () => {
  it("directly inside a <details>, closed or open", async () => {
    const { hunkRendering } = await import("../src/client/rendered.js");
    document.body.innerHTML = `<details id="d"><summary>s</summary><p hidden data-pr-src="${P}" data-pr-lines="5-6">x</p></details>`;
    const h = { newStart: 5, newEnd: 6, removed: [], region: undefined } as never;
    expect(hunkRendering(document, P, h).state).toBe("none"); // closed
    (document.getElementById("d") as HTMLDetailsElement).open = true;
    expect(hunkRendering(document, P, h).state).toBe("none"); // open
    document.body.innerHTML = `<details open><summary>s</summary><p data-pr-src="${P}" data-pr-lines="5-6">shown</p></details>`;
    expect(hunkRendering(document, P, h).state).toBe("visible");
  });
});

describe("a different PR with the same head SHA", () => {
  it("disposes the open diff and loads the new PR's diff fresh (a reused port, or the same branch on another base)", async () => {
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    const old = modal(d)!.querySelector(".pdv")!;
    expect(diffCalls()).toBe(1);
    const other = state("h1"); // identical head
    other.pr.number = 99;
    api.state.mockResolvedValue(other);
    await d.reloadState();
    await flush();
    expect(old.isConnected).toBe(false);
    expect(diffCalls()).toBe(2);
    expect(modal(d)!.querySelector(".pdv .pdv-row")).not.toBeNull();
  });
  it("the same base branch moved to another base also counts", async () => {
    const d = await mount();
    diffBtn(d, 1).click();
    await flush();
    const other = state("h1");
    other.pr.baseRefName = "release";
    api.state.mockResolvedValue(other);
    await d.reloadState();
    await flush();
    expect(diffCalls()).toBe(2);
  });
});
