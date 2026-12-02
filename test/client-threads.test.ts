// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiReviewThread, ApiState, ThreadsResponse } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), threadReply: vi.fn(), threadResolve: vi.fn(), classify: vi.fn(), deleteDraft: vi.fn(), updateDraft: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { saveCache } = await import("../src/client/state-cache.js");
const { safeAvatarUrl, avatar, actorLabel } = await import("../src/client/avatar.js");
const { renderBody, safeHref } = await import("../src/client/rich-text.js");
const { groupThreads, sortThreads, lineLabel } = await import("../src/client/threads-panel.js");

const AV = "https://avatars.githubusercontent.com/u/1?s=64";
describe("avatars", () => {
  it("accepts only https://avatars.githubusercontent.com/", () => {
    expect(safeAvatarUrl(AV)).toBe(AV);
    for (const bad of [
      "http://avatars.githubusercontent.com/u/1", "https://avatars.githubusercontent.com.evil.test/u/1", "https://evil.test/avatars.githubusercontent.com/u/1",
      "https://avatars.githubusercontent.com@evil.test/u/1", "https://user:pw@avatars.githubusercontent.com/u/1", "https://avatars.githubusercontent.com:8443/u/1",
      "javascript:alert(1)", "data:image/svg+xml,<svg/>", "//avatars.githubusercontent.com/u/1", "https://githubusercontent.com/u/1", "", undefined, null,
    ]) expect(safeAvatarUrl(bad as string)).toBeNull();
  });
  it("renders a lazy, referrer-less <img> with the login as alt text; anything else falls back to an initial", () => {
    const img = avatar({ login: "octocat", avatarUrl: AV }, 20) as HTMLImageElement;
    expect(img.tagName).toBe("IMG");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.alt).toBe("@octocat");
    const bad = avatar({ login: "mallory", avatarUrl: "https://evil.test/a.png" });
    expect(bad.tagName).toBe("SPAN");
    expect(bad.textContent).toBe("M");
    expect(bad.querySelector("img")).toBeNull();
  });
  it("tags Bot accounts", () => {
    const w = actorLabel({ login: "hubot", avatarUrl: AV, type: "Bot" });
    expect(w.querySelector(".bot-tag")!.textContent).toBe("bot");
    expect(actorLabel({ login: "octocat", avatarUrl: AV, type: "User" }).querySelector(".bot-tag")).toBeNull();
  });
});

describe("comment bodies are text only", () => {
  it("never creates elements from markup in a body", () => {
    const el = renderBody('<img src=x onerror="alert(1)"> <script>alert(2)</script> <a href="javascript:alert(3)">x</a> **bold** <b>b</b>');
    expect(el.querySelector("img, script, b, a")).toBeNull();
    expect(el.textContent).toContain("<img src=x onerror");
    expect(el.textContent).toContain("<script>alert(2)</script>");
  });
  it("builds only the light formatting: code spans, fenced blocks, line breaks, checked links", () => {
    const el = renderBody("Use `net10.0` here.\nSecond line\n\n```suggestion\nnew <b>text</b>\n```\n\nSee [docs](https://learn.microsoft.com/x) and https://example.com/a.\n[bad](javascript:alert(1)) data:text/html,x");
    expect(el.querySelector("code.rt-code")!.textContent).toBe("net10.0");
    expect(el.querySelector("br")).not.toBeNull();
    expect(el.querySelector("pre.rt-pre")!.textContent).toBe("new <b>text</b>");
    expect(el.querySelector(".rt-label")!.textContent).toBe("Suggested change");
    const links = [...el.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(["https://learn.microsoft.com/x", "https://example.com/a"]);
    for (const a of links) expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(el.textContent).toContain("[bad](javascript:alert(1))");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("https://ok.test/")).toBe("https://ok.test/");
  });
  it("caps very long bodies", () => {
    expect(renderBody("x".repeat(100000)).textContent!.length).toBeLessThanOrEqual(4001);
  });
});

const P = "src/content/docs/x/page.md";
const Q = "src/content/docs/y/other.md";
const actor = (login: string, type: "User" | "Bot" = "User") => ({ login, avatarUrl: AV, type });
const cm = (id: string, login: string, body: string, type: "User" | "Bot" = "User") => ({ id, author: actor(login, type), body, createdAt: "2026-11-20T10:00:00Z", url: `https://github.com/o/r/pull/9#discussion_${id}`, pending: false });
const th = (id: string, path: string, line: number | null, over: Partial<ApiReviewThread> = {}, comments = [cm(`c-${id}`, "octocat", `body ${id}`)]): ApiReviewThread => ({
  id, path, line, startLine: null, originalLine: line, diffSide: "RIGHT", subjectType: "LINE", isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, comments, ...over,
});
const THREADS = (): ThreadsResponse => ({
  threads: [th("r1", P, 5, { isResolved: true }), th("o1", P, null, { isOutdated: true, originalLine: 3 }), th("u1", P, 5, {}, [cm("a", "octocat", "Please check `x`"), cm("b", "hubot", "ok", "Bot")]), th("u2", Q, 2)],
  reviews: [], comments: [], fetchedAt: "2026-11-20T10:00:00Z", cached: false,
});

describe("thread grouping and order", () => {
  it("unresolved first (current before outdated), resolved last; grouped by file in PR order", () => {
    const ts = THREADS().threads;
    expect(sortThreads(ts).map((t) => t.id)).toEqual(["u1", "u2", "o1", "r1"]);
    const files = [{ path: Q, title: "Other", hunks: [] }, { path: P, title: "Page", hunks: [{ index: 0, newStart: 4, newEnd: 6, sectionTitle: "Intro", sectionHeadingLine: 1 }] }] as never[];
    const g = groupThreads(ts, files);
    expect(g.map((x) => [x.title, x.sections.map((s) => [s.title, s.threads.map((t) => t.id)])])).toEqual([
      ["Other", [["Elsewhere on the page", ["u2"]]]],
      ["Page", [["Intro", ["u1", "r1"]], ["Outdated", ["o1"]]]],
    ]);
  });
  it("labels lines, ranges, outdated and file threads", () => {
    expect(lineLabel(th("a", P, 5))).toBe("line 5");
    expect(lineLabel(th("a", P, 8, { startLine: 5 }))).toBe("lines 5–8");
    expect(lineLabel(th("a", P, null, { isOutdated: true, originalLine: 3 }))).toBe("outdated (was line 3)");
    expect(lineLabel(th("a", P, null, { subjectType: "FILE" }))).toBe("file comment");
  });
});

// ---------------- the drawer ----------------
const state = (): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 1 },
    pr: { number: 9, title: "T", author: "alice", url: "https://github.com/o/r/pull/9", headRefOid: "h", baseRefName: "main", labels: [] },
    prAuthor: { login: "alice", avatarUrl: AV }, viewer: { login: "me", avatarUrl: "https://evil.test/me.png" }, drift: { ok: true, localHead: "h", prHead: "h", checkedAt: null },
    files: [
      { path: P, status: "modified", additions: 1, deletions: 0, isPage: true, url: "/x/page/", diffUrl: "https://x", viewed: false, githubViewed: null, title: "Page", hunks: [{ index: 0, newStart: 5, newEnd: 6, addedLines: [5], removed: [], sectionHeadingLine: 1, sectionTitle: "Intro", fingerprint: "f".padEnd(20, "0"), viewed: false }] },
      { path: Q, status: "modified", additions: 1, deletions: 0, isPage: true, url: "/y/other/", diffUrl: "https://y", viewed: false, githubViewed: null, title: "Other", hunks: [] },
    ],
  }) as unknown as ApiState;
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
let drawer: InstanceType<typeof Drawer> | undefined;
const mount = async (s = state()) => {
  history.replaceState(null, "", "/x/page/");
  document.body.innerHTML = `<main><p id="a" data-pr-src="${P}" data-pr-lines="5-6">first</p></main>`;
  api.status.mockResolvedValue({ enabled: true });
  api.state.mockResolvedValue(s);
  drawer = new Drawer();
  document.body.append(drawer.host);
  void drawer.load();
  await flush();
  return drawer;
};
beforeEach(() => {
  document.body.replaceChildren();
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  api.threads.mockResolvedValue(THREADS());
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
  vi.unstubAllGlobals();
});
const openThreads = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>(".threads-toggle")!.click();

describe("threads in the drawer", () => {
  it("loads lazily after /state and shows a loading state first", async () => {
    let release!: (v: ThreadsResponse) => void;
    api.threads.mockReturnValue(new Promise<ThreadsResponse>((r) => (release = r)));
    const d = await mount();
    expect(api.state).toHaveBeenCalledTimes(1);
    expect(api.threads).toHaveBeenCalledTimes(1);
    openThreads(d);
    expect(d.shadow.querySelector(".thread-loading")!.textContent).toContain("Loading teammates' threads");
    release(THREADS());
    await flush();
    expect(d.shadow.querySelector(".thread-loading")).toBeNull();
    expect(d.shadow.querySelectorAll("article.thread")).toHaveLength(4);
    expect(d.shadow.querySelector(".threads-toggle")!.textContent).toContain("3 unresolved"); // u1, u2 and the outdated o1; r1 is resolved
  });

  it("a failing /threads is an error with Retry, and the rest of the drawer keeps working", async () => {
    api.threads.mockRejectedValueOnce({ status: 502, error: "GitHub is down" });
    const d = await mount();
    openThreads(d);
    expect(d.shadow.querySelector(".threads .banner.err")!.textContent).toContain("GitHub is down");
    api.threads.mockResolvedValue(THREADS());
    [...d.shadow.querySelectorAll<HTMLButtonElement>(".threads button")].find((b) => b.textContent === "Retry")!.click();
    await flush();
    expect(d.shadow.querySelectorAll("article.thread").length).toBe(4);
    expect(d.shadow.querySelector("li.file")).not.toBeNull();
  });

  it("renders bodies as text with avatars, a bot tag and no markup from the body", async () => {
    const t = THREADS();
    t.threads[0]!.comments[0]!.body = '<img src=x onerror="alert(1)"> hi';
    api.threads.mockResolvedValue(t);
    const d = await mount();
    openThreads(d);
    const sr = d.shadow;
    expect(sr.querySelector(".threads img[src='x']")).toBeNull();
    expect(sr.querySelector(".threads")!.textContent).toContain('<img src=x onerror="alert(1)">');
    for (const img of sr.querySelectorAll<HTMLImageElement>("img.avatar")) expect(img.src.startsWith("https://avatars.githubusercontent.com/")).toBe(true);
    [...sr.querySelectorAll<HTMLButtonElement>(".thread-actions button")].find((b) => /repl/.test(b.textContent!))!.click(); // expand u1
    expect(sr.querySelector(".thread .bot-tag")!.textContent).toBe("bot");
  });

  it("puts the PR author's and the viewer's avatar in the header; an unacceptable avatar URL falls back to an initial", async () => {
    const d = await mount();
    const mine = d.shadow.querySelector(".who-me .avatar")!;
    expect(mine.tagName).toBe("SPAN");
    expect(mine.textContent).toBe("M");
    expect((d.shadow.querySelector(".who-by img.avatar") as HTMLImageElement).alt).toBe("@alice");
  });

  it("anchors bubbles only for current RIGHT-side threads on this page; outdated, resolved-elsewhere and other pages stay in the panel", async () => {
    const d = await mount();
    const target = document.getElementById("a")!;
    target.getBoundingClientRect = () => ({ left: 100, right: 500, top: 50, bottom: 90, width: 400, height: 40 }) as DOMRect;
    d.shadow.querySelector("aside")!.getBoundingClientRect = () => ({ left: 1000 }) as DOMRect;
    d.threads.data = THREADS();
    (d as unknown as { bubbles: { rebuild(): void } }).bubbles.rebuild();
    const bubbles = [...d.shadow.querySelectorAll<HTMLButtonElement>("button.bubble")];
    expect(bubbles).toHaveLength(1); // r1 + u1 share the block; o1 is outdated; u2 is on another page
    expect(bubbles[0]!.querySelector(".bubble-n")!.textContent).toBe("2");
    expect(bubbles[0]!.getAttribute("aria-label")).toContain("2 review threads");
    bubbles[0]!.click();
    expect(d.shadow.querySelector("article.thread[data-thread-id=u1]")).not.toBeNull();
  });
});

describe("reply and resolve go through the write gate", () => {
  const replyBtn = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>("article.thread[data-thread-id=u1] .thread-reply")!;
  const resolveBtn = (d: { shadow: ShadowRoot }) => d.shadow.querySelector<HTMLButtonElement>("article.thread[data-thread-id=u1] .thread-resolve")!;

  it("a reply becomes a draft in the pending review, shown in the drafts list and under the thread", async () => {
    const d = await mount();
    openThreads(d);
    api.threadReply.mockImplementation(async (threadId: string, body: string) => ({ draft: { draftId: "d1", path: P, startLine: 5, endLine: 5, kind: "reply", body, threadId, commitSha: "h", createdAt: "t", status: "synced" }, dryRun: true }));
    replyBtn(d).click();
    const ta = d.shadow.querySelector<HTMLTextAreaElement>("article.thread[data-thread-id=u1] textarea")!;
    ta.value = "Thanks, fixed.";
    ta.dispatchEvent(new Event("input"));
    d.shadow.querySelector<HTMLButtonElement>("article.thread[data-thread-id=u1] .thread-replybox button.primary")!.click();
    await flush();
    expect(api.threadReply).toHaveBeenCalledWith("u1", "Thanks, fixed.");
    expect(d.shadow.querySelector(".draft-list")!.textContent).toContain("Reply");
    expect(d.shadow.querySelector("article.thread[data-thread-id=u1]")!.textContent).toContain("your reply");
    expect(d.shadow.querySelector(".foot-count")!.textContent).toBe("1 draft comment");
  });

  it("resolve asks first and only then calls the API (immediate on GitHub)", async () => {
    const d = await mount();
    openThreads(d);
    api.threadResolve.mockResolvedValue({ threadId: "u1", isResolved: true, changed: true, dryRun: true });
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    resolveBtn(d).click();
    const ask = d.shadow.querySelector("article.thread[data-thread-id=u1] .inline-confirm")!;
    expect(ask.textContent).toContain("immediately");
    expect(confirm).not.toHaveBeenCalled(); // inline, never window.confirm
    expect(api.threadResolve).not.toHaveBeenCalled();
    [...ask.querySelectorAll("button")].find((b) => b.textContent === "Cancel")!.click();
    expect(d.shadow.querySelector(".inline-confirm")).toBeNull();
    expect(api.threadResolve).not.toHaveBeenCalled();
    resolveBtn(d).click();
    [...d.shadow.querySelectorAll<HTMLButtonElement>(".inline-confirm button")].find((b) => b.textContent === "Resolve")!.click();
    await flush();
    expect(api.threadResolve).toHaveBeenCalledWith("u1", true);
    expect(d.shadow.querySelector("article.thread[data-thread-id=u1]")!.classList.contains("resolved")).toBe(true);
  });

  it("both are disabled, with the reason, while the drawer shows cached data", async () => {
    saveCache(state());
    let release!: (s: ApiState) => void;
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockReturnValue(new Promise<ApiState>((r) => (release = r)));
    history.replaceState(null, "", "/x/page/");
    drawer = new Drawer();
    document.body.append(drawer.host);
    void drawer.load();
    await flush();
    api.threads.mockResolvedValue(THREADS());
    await drawer.threads.load(); // reading is allowed while read-only
    openThreads(drawer);
    expect(replyBtn(drawer).disabled).toBe(true);
    expect(resolveBtn(drawer).disabled).toBe(true);
    expect(replyBtn(drawer).title).toContain("Syncing");
    await expect(drawer.threads.reply("u1", "x")).rejects.toMatchObject({ error: expect.stringContaining("Syncing") });
    await expect(drawer.threads.resolve("u1", true)).rejects.toBeTruthy();
    expect(api.threadReply).not.toHaveBeenCalled();
    expect(api.threadResolve).not.toHaveBeenCalled();
    release(state());
    await flush();
    expect(replyBtn(drawer).disabled).toBe(false);
  });

  it("both are disabled while the index is stale", async () => {
    const s = state();
    s.drift = { ...s.drift, indexStale: true, indexedHead: "o", prHead: "n" };
    const d = await mount(s);
    openThreads(d);
    expect(replyBtn(d).disabled).toBe(true);
    expect(resolveBtn(d).disabled).toBe(true);
    await expect(d.threads.reply("u1", "x")).rejects.toBeTruthy();
    expect(api.threadReply).not.toHaveBeenCalled();
  });

  it("respects the permissions GitHub reports", async () => {
    const t = THREADS();
    t.threads[2]!.viewerCanReply = false;
    t.threads[2]!.viewerCanResolve = false;
    api.threads.mockResolvedValue(t);
    const d = await mount();
    openThreads(d);
    expect(replyBtn(d)).toBeNull();
    expect(resolveBtn(d)).toBeNull();
  });
});

describe("a synced reply is shown once", () => {
  const BODY = "Thanks, fixed it in the next push.";
  async function replyAndRefresh() {
    const d = await mount();
    openThreads(d);
    api.threadReply.mockImplementation(async (threadId: string, body: string) => ({ draft: { draftId: "d1", path: P, startLine: 5, endLine: 5, kind: "reply", body, threadId, ghCommentId: "gh1", commitSha: "h", createdAt: "t", status: "synced" }, dryRun: true }));
    d.shadow.querySelector<HTMLButtonElement>("article.thread[data-thread-id=u1] .thread-reply")!.click();
    const ta = d.shadow.querySelector<HTMLTextAreaElement>("article.thread[data-thread-id=u1] textarea")!;
    ta.value = BODY;
    ta.dispatchEvent(new Event("input"));
    d.shadow.querySelector<HTMLButtonElement>("article.thread[data-thread-id=u1] .thread-replybox button.primary")!.click();
    await flush();
    // the server now echoes the reply among the thread's comments (pending until submit)
    const t = THREADS();
    t.threads[2]!.comments.push({ ...cm("gh1", "me", BODY), pending: true });
    api.threads.mockResolvedValue(t);
    await d.threads.load(true);
    await flush();
    return d;
  }
  const occurrences = (d: { shadow: ShadowRoot }) => [...d.shadow.querySelectorAll("article.thread[data-thread-id=u1] .rt")].filter((e) => e.textContent === BODY).length;

  it("after reply + refresh, expanded or collapsed, the reply renders exactly once, marked pending", async () => {
    const d = await replyAndRefresh();
    const toggle = (re: RegExp) => [...d.shadow.querySelectorAll<HTMLButtonElement>("article.thread[data-thread-id=u1] .thread-actions button")].find((b) => re.test(b.textContent!))!.click();
    expect(occurrences(d)).toBe(1); // expanded (replying expanded the card)
    toggle(/Collapse/);
    expect(occurrences(d)).toBe(1); // collapsed: the pending reply is still listed, once
    toggle(/2 replies/);
    expect(occurrences(d)).toBe(1); // expanded again
    const box = [...d.shadow.querySelectorAll("article.thread[data-thread-id=u1] .thread-comment.mine")].find((e) => e.textContent!.includes(BODY))!;
    expect(box.textContent).toContain("pending");
  });

  it("the draft's Edit and Delete stay attached to the single rendering", async () => {
    const d = await replyAndRefresh();
    const card = d.shadow.querySelector("article.thread[data-thread-id=u1]")!;
    card.querySelector<HTMLButtonElement>(".reply-edit")!.click();
    const composer = d.shadow.querySelector(".composer")!;
    expect(composer.hasAttribute("hidden")).toBe(false);
    expect(composer.querySelector<HTMLTextAreaElement>("textarea:not(.mono)")!.value).toBe(BODY);
    composer.querySelector<HTMLButtonElement>(".composer-foot button:not(.primary):not(.suggest-btn):not(.copy-text)")!.click(); // Cancel
    api.deleteDraft.mockResolvedValue({ ok: true });
    card.querySelector<HTMLButtonElement>(".reply-delete")!.click();
    [...card.querySelectorAll<HTMLButtonElement>(".inline-confirm button")].find((b) => b.textContent === "Delete")!.click();
    await flush();
    expect(api.deleteDraft).toHaveBeenCalledWith("d1");
    expect(d.shadow.querySelector(".foot-count")!.textContent).toBe("No comments yet");
  });

  it("before the server echoes it, the local draft is shown (with its controls) once", async () => {
    const d = await mount();
    openThreads(d);
    d.drafts.add({ draftId: "d2", path: P, startLine: 5, endLine: 5, kind: "reply", body: BODY, threadId: "u1", commitSha: "h", createdAt: "t", status: "synced" } as never);
    d.shadow.querySelector<HTMLElement>("article.thread[data-thread-id=u1]")!;
    expect(occurrences(d)).toBe(1);
    expect(d.shadow.querySelector("article.thread[data-thread-id=u1] .reply-edit")).not.toBeNull();
  });
});
