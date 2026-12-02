// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiFile, ApiHunk, ApiState } from "../src/shared/api.js";

const viewedApi = vi.fn();
vi.mock("../src/client/api.js", () => ({ api: { viewed: (...a: unknown[]) => viewedApi(...a) }, isMock: () => false }));
const { Panel } = await import("../src/client/panel.js");
const { ViewedStore } = await import("../src/client/viewed.js");
const { computeProgress, applyViewed, nextChange } = await import("../src/client/viewed-model.js");
const { shortcutFor, dialogOpen } = await import("../src/client/keys.js");

let n = 0;
const hunk = (index: number, viewed = false): ApiHunk => ({
  index, newStart: index * 10 + 1, newEnd: index * 10 + 2, addedLines: [], removed: [], sectionHeadingLine: 1, sectionTitle: "Sec",
  fingerprint: `fp${++n}`.padEnd(20, "0"), viewed,
});
const file = (path: string, hunks: ApiHunk[], extra: Partial<ApiFile> = {}): ApiFile =>
  ({ path, status: "modified", additions: 1, deletions: 0, isPage: true, url: `/${path}/`, diffUrl: "https://x", hunks, viewed: hunks.length > 0 && hunks.every((h) => h.viewed), githubViewed: null, ...extra }) as ApiFile;
const mkState = (files: ApiFile[]): ApiState => ({ files, progress: computeProgress(files), drafts: [] }) as unknown as ApiState;

function setup(files: ApiFile[]) {
  const state = mkState(files);
  const store = new ViewedStore(() => state);
  const errors: string[] = [];
  store.onError = (m) => errors.push(m);
  const panel = new Panel({ onChange() {}, viewed: store });
  document.body.replaceChildren(panel.root);
  store.subscribe(() => panel.render(state.files));
  panel.render(state.files);
  return { state, store, panel, errors };
}
const flush = () => new Promise((r) => setTimeout(r, 0));
const text = (p: { root: HTMLElement }) => p.root.textContent!;
const resp = (state: ApiState, paths: string[]) => ({
  files: paths.map((p) => { const f = state.files.find((x) => x.path === p)!; return { path: p, viewed: f.viewed, githubViewed: f.githubViewed }; }),
  progress: computeProgress(state.files),
});

beforeEach(() => {
  viewedApi.mockReset();
  sessionStorage.clear();
  location.pathname !== "/" && history.replaceState(null, "", "/");
});

describe("viewed model", () => {
  it("counts changes, with a hunk-less file as one unit", () => {
    expect(computeProgress([file("a", [hunk(0, true), hunk(1)]), file("b", [], { viewed: true }), file("c", [])])).toEqual({ viewed: 2, total: 4 });
  });
  it("viewing every change marks the file viewed, and unviewing one reverts it", () => {
    const a = file("a", [hunk(0), hunk(1)]);
    const st = mkState([a]);
    applyViewed(st, { fingerprints: [a.hunks[0]!.fingerprint], viewed: true });
    expect(a.viewed).toBe(false);
    applyViewed(st, { fingerprints: [a.hunks[1]!.fingerprint], viewed: true });
    expect(a.viewed).toBe(true);
    expect(st.progress).toEqual({ viewed: 2, total: 2 });
    applyViewed(st, { paths: ["a"], viewed: false });
    expect(a.hunks.every((h) => !h.viewed)).toBe(true);
  });
  it("next unviewed skips viewed changes, wraps, and works when the cursor itself was just viewed", () => {
    const files = [file("a", [hunk(0, true), hunk(1)]), file("b", [hunk(0, true)]), file("c", [hunk(0), hunk(1, true)])];
    expect(nextChange(files, { path: "a", hunkIndex: 0 }, 1, false)).toEqual({ fileIndex: 0, hunkIndex: 1 });
    expect(nextChange(files, { path: "a", hunkIndex: 1 }, 1, false)).toEqual({ fileIndex: 2, hunkIndex: 0 });
    expect(nextChange(files, { path: "c", hunkIndex: 0 }, 1, false)).toEqual({ fileIndex: 0, hunkIndex: 1 }); // wraps
    expect(nextChange(files, { path: "a", hunkIndex: 1 }, -1, false)).toEqual({ fileIndex: 2, hunkIndex: 0 });
    expect(nextChange(files, { path: "a", hunkIndex: 1 }, 1, true)).toEqual({ fileIndex: 1, hunkIndex: 0 }); // include viewed
  });
  it("returns null when nothing unviewed is left", () => {
    expect(nextChange([file("a", [hunk(0, true)])], { path: "a", hunkIndex: 0 }, 1, false)).toBeNull();
  });
  it("starts from the current page when there is no cursor", () => {
    const files = [file("a", [hunk(0)]), file("b", [hunk(0), hunk(1)])];
    expect(nextChange(files, null, 1, false, "/b/")).toEqual({ fileIndex: 1, hunkIndex: 0 });
    expect(nextChange(files, null, -1, false, "/b/")).toEqual({ fileIndex: 0, hunkIndex: 0 });
  });
});

describe("panel buckets", () => {
  it("renders progress, To review, and a collapsed Viewed bucket with a count", () => {
    const { panel } = setup([file("a", [hunk(0, true), hunk(1)]), file("b", [hunk(0, true)])]);
    expect(text(panel)).toContain("2 of 3 changes viewed");
    expect(text(panel)).toContain("To review (1 file)");
    expect(text(panel)).toContain("Viewed (2)");
    expect(panel.root.querySelector(".bucket-toggle")!.getAttribute("aria-expanded")).toBe("false");
    expect(panel.root.querySelectorAll("li.file")).toHaveLength(1); // only a (b is in the collapsed Viewed bucket)
    expect(panel.root.querySelector(".bar-fill")!.getAttribute("style")).toContain("67%");
  });

  it("checking a change moves it to Viewed; a fully viewed file leaves To review; unchecking brings it back", async () => {
    const files = [file("a", [hunk(0), hunk(1)])];
    const { state, panel } = setup(files);
    panel.root.querySelector<HTMLButtonElement>(".twisty")!.click(); // expand
    viewedApi.mockImplementation(async () => resp(state, ["a"]));
    const boxes = () => [...panel.root.querySelectorAll<HTMLInputElement>("li.change input.vcheck")];
    expect(boxes()).toHaveLength(2);
    boxes()[0]!.click();
    expect(viewedApi).toHaveBeenLastCalledWith({ fingerprints: [files[0]!.hunks[0]!.fingerprint], viewed: true }); // optimistic: before the response
    expect(text(panel)).toContain("1 of 2 changes viewed");
    expect(boxes()).toHaveLength(1);
    await flush();
    expect(text(panel)).toContain("Viewed (1)");
    boxes()[0]!.click();
    await flush();
    expect(files[0]!.viewed).toBe(true);
    expect(text(panel)).toContain("2 of 2 changes viewed");
    expect(text(panel)).toContain("Nothing left to review");
    expect(panel.root.querySelectorAll(".files")[0]!.children).toHaveLength(0);
    // open the Viewed bucket, then uncheck a change
    panel.root.querySelector<HTMLButtonElement>(".bucket-toggle")!.click();
    expect(panel.root.querySelectorAll("li.file")).toHaveLength(1);
    panel.root.querySelector<HTMLButtonElement>(".twisty")!.click();
    panel.root.querySelector<HTMLInputElement>("li.change input.vcheck")!.click();
    await flush();
    expect(files[0]!.viewed).toBe(false);
    expect(text(panel)).toContain("1 of 2 changes viewed");
    expect(text(panel)).toContain("To review (1 file)");
  });

  it("the file checkbox posts the path once and moves the whole file", async () => {
    const files = [file("a", [hunk(0), hunk(1)]), file("b", [hunk(0)])];
    const { state, panel } = setup(files);
    viewedApi.mockImplementation(async () => resp(state, ["a"]));
    panel.root.querySelector<HTMLInputElement>("li.file[data-path=a] .file-check")!.click();
    expect(viewedApi).toHaveBeenCalledTimes(1);
    expect(viewedApi).toHaveBeenCalledWith({ paths: ["a"], viewed: true });
    await flush();
    expect(files[0]!.viewed).toBe(true);
    expect(text(panel)).toContain("2 of 3 changes viewed");
    expect(panel.root.querySelectorAll("li.file")).toHaveLength(1);
  });

  it("rolls back on error and keeps local state when only the GitHub sync failed", async () => {
    const files = [file("a", [hunk(0)])];
    const { state, panel, errors, store } = setup(files);
    viewedApi.mockRejectedValueOnce({ status: 500, error: "boom" });
    panel.root.querySelector<HTMLInputElement>(".file-check")!.click();
    expect(files[0]!.viewed).toBe(true); // optimistic
    await flush();
    expect(files[0]!.viewed).toBe(false);
    expect(files[0]!.hunks[0]!.viewed).toBe(false);
    expect(state.progress).toEqual({ viewed: 0, total: 1 });
    expect(errors[0]).toContain("boom");
    expect(text(panel)).toContain("0 of 1 changes viewed");

    viewedApi.mockResolvedValueOnce({ files: [{ path: "a", viewed: true, githubViewed: "UNVIEWED", syncError: "GitHub is down" }], progress: { viewed: 1, total: 1 } });
    panel.root.querySelector<HTMLInputElement>(".file-check")!.click();
    await flush();
    expect(files[0]!.viewed).toBe(true); // local state kept
    expect(store.syncErrors.get("a")).toBe("GitHub is down");
    panel.root.querySelector<HTMLButtonElement>(".bucket-toggle")!.click();
    expect(text(panel)).toContain("GitHub is down");
  });

  it("shows the GitHub Viewed indicator and keeps bucket state across re-renders", () => {
    const { panel, state } = setup([file("a", [hunk(0, true)], { githubViewed: "VIEWED" }), file("b", [hunk(0)])]);
    panel.root.querySelector<HTMLButtonElement>(".bucket-toggle")!.click();
    expect(panel.root.querySelector(".gh-viewed")!.getAttribute("title")).toBe("Marked Viewed on GitHub");
    const p2 = new Panel({ onChange() {} }); // a fresh panel (e.g. after a navigation) restores the bucket from sessionStorage
    p2.render(state.files);
    expect(p2.root.querySelector(".bucket-toggle")!.getAttribute("aria-expanded")).toBe("true");
  });
});

describe("shortcuts", () => {
  const ev = (key: string, extra: Record<string, unknown> = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, defaultPrevented: false, isComposing: false, ...extra }) as any;
  it("maps j k v V ?", () => {
    expect(shortcutFor(ev("j"))).toBe("next");
    expect(shortcutFor(ev("k"))).toBe("prev");
    expect(shortcutFor(ev("v"))).toBe("toggle");
    expect(shortcutFor(ev("V", { shiftKey: true }))).toBe("file");
    expect(shortcutFor(ev("?", { shiftKey: true }))).toBe("help");
    expect(shortcutFor(ev("J", { shiftKey: true }))).toBeNull();
  });
  it("ignores modifiers, dialogs, prevented events and IME composition", () => {
    expect(shortcutFor(ev("k", { metaKey: true }))).toBeNull(); // Cmd+K (Starlight search)
    expect(shortcutFor(ev("k", { ctrlKey: true }))).toBeNull();
    expect(shortcutFor(ev("j", { altKey: true }))).toBeNull();
    expect(shortcutFor(ev("/"))).toBeNull();
    expect(shortcutFor(ev("j"), true)).toBeNull();
    expect(shortcutFor(ev("j", { defaultPrevented: true }))).toBeNull();
    expect(shortcutFor(ev("j", { isComposing: true }))).toBeNull();
  });
  it("ignores keys typed in inputs, textareas, selects and contenteditable (including via composedPath)", () => {
    const mk = (tag: string) => document.createElement(tag);
    for (const tag of ["input", "textarea", "select"]) expect(shortcutFor(ev("j", { target: mk(tag) }))).toBeNull();
    const ce = mk("div");
    ce.setAttribute("contenteditable", "true");
    expect(shortcutFor(ev("v", { target: ce }))).toBeNull();
    const shadowInput = mk("textarea");
    expect(shortcutFor(ev("v", { target: mk("pr-review-host"), composedPath: () => [shadowInput, mk("div")] }))).toBeNull();
    expect(shortcutFor(ev("v", { target: document.body }))).toBe("toggle");
  });
  it("detects open dialogs (site <dialog open>, aria-modal, or our own modal)", () => {
    document.body.innerHTML = "";
    expect(dialogOpen(document)).toBe(false);
    document.body.innerHTML = "<dialog open></dialog>";
    expect(dialogOpen(document)).toBe(true);
    document.body.innerHTML = '<div role="dialog" aria-modal="true"></div>';
    expect(dialogOpen(document)).toBe(true);
    document.body.innerHTML = "";
    const host = document.createElement("div");
    const sr = host.attachShadow({ mode: "open" });
    sr.innerHTML = '<div class="modal-wrap"></div>';
    expect(dialogOpen(document, sr)).toBe(true);
  });
});
