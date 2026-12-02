// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiFile } from "../src/shared/api.js";
import { disposeBinaryPreview, renderBinaryPreview, type BlobPreviewDeps } from "../src/client/blob-preview.js";
import { Panel } from "../src/client/panel.js";

const img = (path: string): ApiFile => ({ path, status: "added", additions: 0, deletions: 0, isPage: false, diffUrl: "https://github.com/o/r/pull/1/files", hunks: [], viewed: false, githubViewed: null, binary: { kind: "image", mime: "image/png", headBytes: 10 } }) as ApiFile;
const png = () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" });

type Pending = { path: string; signal?: AbortSignal; resolve(b: Blob): void; reject(e: unknown): void };
let pending: Pending[];
let observers: Array<{ cb: IntersectionObserverCallback; disconnect: ReturnType<typeof vi.fn>; target?: Element }>;
const deps = (): BlobPreviewDeps => ({
  api: { blob: (path, _side, signal) => new Promise<Blob>((resolve, reject) => pending.push({ path, signal, resolve, reject })) },
  onComment() {},
  onNavigate() {},
});
const seen = () => observers.forEach((o) => o.cb([{ isIntersecting: true } as IntersectionObserverEntry], o as unknown as IntersectionObserver));
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  pending = [];
  observers = [];
  vi.stubGlobal("IntersectionObserver", class {
    disconnect = vi.fn();
    cb: IntersectionObserverCallback;
    target?: Element;
    constructor(cb: IntersectionObserverCallback) { this.cb = cb; observers.push(this as never); }
    observe(t: Element) { this.target = t; }
  });
  URL.createObjectURL = vi.fn(() => `blob:${Math.random()}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => vi.unstubAllGlobals());

describe("thumbnail teardown", () => {
  it("disposed before the fetch resolves: no object URL is ever created, the fetch is aborted, the observer is gone", async () => {
    const w = renderBinaryPreview(img("a.png"), deps());
    document.body.append(w);
    seen(); // scrolled into view: the fetch starts
    expect(pending).toHaveLength(1);
    w.remove();
    disposeBinaryPreview(w);
    expect(pending[0]!.signal!.aborted).toBe(true);
    pending[0]!.resolve(png()); // a late answer
    await flush();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(URL.revokeObjectURL).not.toHaveBeenCalled(); // nothing was created, so nothing is left to revoke
    expect(w.querySelector<HTMLImageElement>("img.pbp-img")!.getAttribute("src")).toBeNull();
  });

  it("disposed while still observing: the observer is disconnected and no fetch ever starts", () => {
    const w = renderBinaryPreview(img("a.png"), deps());
    disposeBinaryPreview(w);
    expect(observers[0]!.disconnect).toHaveBeenCalled();
    seen();
    expect(pending).toHaveLength(0);
  });

  it("disposed after the URL was created but before the image loaded: the URL is revoked", async () => {
    const w = renderBinaryPreview(img("a.png"), deps());
    document.body.append(w);
    seen();
    pending[0]!.resolve(png());
    await flush();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    const url = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.results[0]!.value as string;
    expect(URL.revokeObjectURL).not.toHaveBeenCalled(); // still waiting for load/error
    disposeBinaryPreview(w);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(url);
    disposeBinaryPreview(w); // idempotent
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  });

  it("a normal load still revokes the URL once, on the load event", async () => {
    const w = renderBinaryPreview(img("a.png"), deps());
    document.body.append(w);
    seen();
    pending[0]!.resolve(png());
    await flush();
    w.querySelector("img.pbp-img")!.dispatchEvent(new Event("load"));
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    disposeBinaryPreview(w);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1); // nothing left outstanding
  });
});

describe("panel teardown", () => {
  it("destroying the panel with several thumbnails pending revokes every URL and disconnects every observer", async () => {
    const panel = new Panel({ onChange() {}, blob: deps() });
    document.body.replaceChildren(panel.root);
    const files = ["a.png", "b.png", "c.png", "d.png"].map(img);
    panel.render(files);
    expect(observers).toHaveLength(4);
    seen();
    expect(pending).toHaveLength(4);
    pending[0]!.resolve(png()); // one already has a URL (image not loaded yet)
    await flush();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    panel.dispose();
    expect(observers.every((o) => o.disconnect.mock.calls.length > 0)).toBe(true);
    expect(pending.every((p) => p.signal!.aborted)).toBe(true);
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
    for (const p of pending.slice(1)) p.resolve(png()); // late answers
    await flush();
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1); // none created after teardown
  });

  it("rows that are filtered out are disposed; a row that stays keeps its widget", async () => {
    const panel = new Panel({ onChange() {}, blob: deps() });
    document.body.replaceChildren(panel.root);
    panel.render(["keep.png", "drop.png"].map(img));
    seen();
    const input = panel.root.querySelector<HTMLInputElement>("input.filter")!;
    const widgetOf = (name: string) => panel.root.querySelector(`li.file[data-path="${name}"] .pbp`);
    const keep = widgetOf("keep.png");
    input.value = "keep";
    input.dispatchEvent(new Event("input"));
    expect(widgetOf("keep.png")).toBe(keep);
    const dropSignal = pending.find((p) => p.path === "drop.png")!.signal!;
    expect(dropSignal.aborted).toBe(true);
    expect(pending.find((p) => p.path === "keep.png")!.signal!.aborted).toBe(false);
  });
});
