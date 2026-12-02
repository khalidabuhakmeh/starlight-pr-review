// Shared jsdom harness for the navigation-blocker tests: a mocked API, a controllable IntersectionObserver and a Drawer on a page with
// four changed blocks.
import { vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

export const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn(), classify: vi.fn(), viewed: vi.fn() };

export class MockIO {
  static all: MockIO[] = [];
  els = new Set<Element>();
  constructor(public cb: (es: IntersectionObserverEntry[]) => void, public opts: IntersectionObserverInit = {}) { MockIO.all.push(this); }
  observe(e: Element) { this.els.add(e); }
  unobserve(e: Element) { this.els.delete(e); }
  disconnect() { this.els.clear(); }
}
const live = () => MockIO.all.filter((o) => o.els.size);
/** the anchor-line observer of the latest build (three per build: line, band, visibility) */
export const lineIO = () => live().slice(-3)[0]!;
export const spans = (el: Element, on = true, height = 120) => lineIO().cb([{ target: el, isIntersecting: on, intersectionRatio: on ? 1 : 0, boundingClientRect: { top: 100, height } } as unknown as IntersectionObserverEntry]);

export const P = "src/content/docs/x/page.md";
export const hunk = (index: number, over: Record<string, unknown> = {}) => ({ index, newStart: 5 + index * 10, newEnd: 6 + index * 10, addedLines: [5], removed: [], sectionHeadingLine: index < 2 ? 1 : 12, sectionTitle: index < 2 ? "Intro" : "Later", fingerprint: `h${index}`.padEnd(20, "0"), viewed: false, ...over });
export const state = (head = "h"): ApiState =>
  ({
    status: { enabled: true }, repo: "o/r", dryRun: true, reviewId: null, rounds: [], drafts: [], progress: { viewed: 0, total: 4 },
    pr: { number: 7, title: "T", author: "a", url: "https://github.com/o/r/pull/7", headRefOid: head, baseRefName: "main", labels: [] },
    prAuthor: { login: "a", avatarUrl: "" }, viewer: { login: "a", avatarUrl: "" }, drift: { ok: true, localHead: head, prHead: head, checkedAt: null },
    files: [{ path: P, status: "modified", additions: 4, deletions: 0, isPage: true, url: "/x/page/", diffUrl: "https://x", viewed: false, githubViewed: null, title: "Page", hunks: [hunk(0), hunk(1), hunk(2), hunk(3)] }],
  }) as unknown as ApiState;
export const PAGE = `<main>${[0, 1, 2, 3].map((i) => `<p id="b${i}" data-pr-src="${P}" data-pr-lines="${5 + i * 10}-${6 + i * 10}">block ${i}</p>`).join("")}</main>`;

export const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function stubs() {
  MockIO.all = [];
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((m) => m.mockReset());
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
  api.classify.mockResolvedValue({ kind: "line" });
  api.viewed.mockResolvedValue({ files: [], progress: { viewed: 1, total: 4 } });
  vi.stubGlobal("IntersectionObserver", MockIO);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ path: P, hunks: [] }))));
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (this: HTMLElement) {
    return (this.closest("[hidden]") ? [] : [{}]) as unknown as DOMRectList;
  });
}
export const key = (k: string) => document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, composed: true }));
export const rows = (d: { shadow: ShadowRoot }) => [...d.shadow.querySelectorAll<HTMLElement>("li.change")];
export const currentHunks = (d: { shadow: ShadowRoot }) => rows(d).filter((r) => r.getAttribute("aria-current") === "true").map((r) => r.dataset.hunk);
