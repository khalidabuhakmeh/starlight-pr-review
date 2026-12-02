// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

type Deferred<T> = { promise: Promise<T>; resolve(v: T): void; reject(e: unknown): void };
const deferred = <T,>(): Deferred<T> => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
};

const status = vi.fn();
const state = vi.fn();
const classify = vi.fn();
vi.mock("../src/client/api.js", () => ({
  api: { status: () => status(), state: () => state(), classify: (...a: unknown[]) => classify(...a) },
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");

const fixture = (): ApiState =>
  ({
    status: { enabled: true },
    repo: "o/r",
    pr: { number: 1, title: "t", author: "a", url: "https://github.com/o/r/pull/1", headRefOid: "abc" },
    viewer: { login: "me" },
    dryRun: true,
    drift: { ok: true, localHead: "abc", prHead: "abc", checkedAt: null },
    files: [],
    drafts: [],
    reviewId: null,
    rounds: [],
  }) as unknown as ApiState;

const flush = () => new Promise((r) => setTimeout(r, 0));
const hosts = () => document.querySelectorAll("pr-review-host").length;

// count listener balance for the events the drawer/gutter use
const tracked = ["mousemove", "scroll", "resize", "keydown"];
let live: Map<string, number>;
const spies: Array<() => void> = [];
function spyOn(target: EventTarget) {
  const add = target.addEventListener.bind(target);
  const rem = target.removeEventListener.bind(target);
  const ids = new WeakMap<object, number>();
  let n = 0;
  const id = (l: any) => (typeof l === "function" || typeof l === "object" ? (ids.get(l) ?? (ids.set(l, ++n), n)) : 0);
  target.addEventListener = ((t: string, l: any, o?: any) => {
    if (tracked.includes(t)) live.set(`${t}#${id(l)}`, (live.get(`${t}#${id(l)}`) ?? 0) + 1);
    return add(t, l, o);
  }) as any;
  target.removeEventListener = ((t: string, l: any, o?: any) => {
    if (tracked.includes(t)) {
      const k = `${t}#${id(l)}`;
      const c = (live.get(k) ?? 0) - 1;
      if (c <= 0) live.delete(k);
      else live.set(k, c);
    }
    return rem(t, l, o);
  }) as any;
  spies.push(() => {
    target.addEventListener = add as any;
    target.removeEventListener = rem as any;
  });
}

beforeEach(() => {
  document.body.replaceChildren();
  live = new Map();
  [status, state, classify].forEach((m) => m.mockReset());
  spyOn(document);
  spyOn(window);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0) as unknown as number);
  vi.stubGlobal("cancelAnimationFrame", (n: number) => clearTimeout(n));
  sessionStorage.clear();
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  spies.splice(0).forEach((f) => f());
  vi.unstubAllGlobals();
});

const mountLike = () => {
  const d = new Drawer();
  document.body.append(d.host);
  void d.load();
  return d;
};

describe("Drawer host styles", () => {
  it("keeps the page's light/dark color scheme despite the inline all: initial", () => {
    const d = new Drawer();
    expect(d.host.style.getPropertyValue("color-scheme")).toBe("inherit");
    d.destroy();
  });
});

describe("Drawer lifecycle", () => {
  it("destroy() before /state resolves: no listeners, no host, nothing appended later", async () => {
    const st = deferred<ApiState>();
    status.mockResolvedValue({ enabled: true });
    state.mockReturnValue(st.promise);
    const d = mountLike();
    await flush(); // status resolved, /state pending
    expect(live.size).toBe(2); // Esc handler + shortcuts so far
    d.destroy();
    expect(hosts()).toBe(0);
    st.resolve(fixture());
    await flush();
    await flush();
    expect(hosts()).toBe(0);
    expect(live.size).toBe(0);
    expect(d.host.shadowRoot!.querySelector(".gutter-btn")).toBeNull();
    expect(d.state).toBeUndefined();
  });

  it("destroy() while /status is pending is also a no-op afterwards", async () => {
    const s = deferred<{ enabled: boolean }>();
    status.mockReturnValue(s.promise);
    const d = mountLike();
    d.destroy();
    s.resolve({ enabled: true });
    await flush();
    expect(d.state).toBeUndefined(); // /state is asked for together with /status, but its answer is ignored after destroy
    expect(live.size).toBe(0);
  });

  it("on → off → on with both responses landing late leaves one drawer and one set of listeners", async () => {
    const a = deferred<ApiState>();
    const b = deferred<ApiState>();
    status.mockResolvedValue({ enabled: true });
    state.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const d1 = mountLike();
    await flush();
    d1.destroy();
    const d2 = mountLike();
    await flush();
    b.resolve(fixture()); // newer response first
    await flush();
    a.resolve(fixture()); // stale response
    await flush();
    await flush();
    expect(hosts()).toBe(1);
    expect(document.querySelector("pr-review-host")).toBe(d2.host);
    // d2: Esc + shortcuts + gutter (mousemove, scroll, resize) + thread bubbles (scroll, resize) = 7; d1 contributes nothing
    expect([...live.keys()].map((k) => k.split("#")[0]).sort()).toEqual(["keydown", "keydown", "mousemove", "resize", "resize", "scroll", "scroll"]);
    d2.destroy();
    expect(live.size).toBe(0);
  });

  it("destroy() is idempotent and balances every listener", async () => {
    status.mockResolvedValue({ enabled: true });
    state.mockResolvedValue(fixture());
    const d = mountLike();
    await flush();
    await flush();
    expect(live.size).toBe(7);
    d.destroy();
    d.destroy();
    expect(live.size).toBe(0);
    expect(hosts()).toBe(0);
  });

  it("a classify that finishes after the composer is closed or the drawer destroyed does nothing", async () => {
    status.mockResolvedValue({ enabled: true });
    const s = fixture();
    s.files = [{ path: "p.md", status: "modified", additions: 1, deletions: 0, isPage: true, url: "/p/", diffUrl: "", hunks: [] }] as any;
    state.mockResolvedValue(s);
    const c = deferred<{ kind: "line" }>();
    classify.mockReturnValue(c.promise);
    const d = mountLike();
    await flush();
    await flush();
    const composer = (d as any).composer;
    composer.open({ path: "p.md", start: 1, end: 1, quote: "q", el: document.body, kind: "block", label: "p.md:1" });
    composer.close();
    d.destroy();
    c.resolve({ kind: "line" });
    await flush();
    expect(composer.el.textContent).toBe("");
    composer.open({ path: "p.md", start: 1, end: 1, quote: "q", el: document.body, kind: "block", label: "x" }); // ignored after destroy
    expect(composer.isOpen).toBe(false);
  });

  it("the gutter cannot be restarted after stop()", async () => {
    status.mockResolvedValue({ enabled: true });
    state.mockResolvedValue(fixture());
    const d = mountLike();
    await flush();
    await flush();
    d.destroy();
    (d as any).gutter.start();
    expect(live.size).toBe(0);
  });
});
