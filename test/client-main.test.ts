// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
};
const urls = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map((c) => String(c[0]));

async function loadMain() {
  vi.resetModules();
  delete (window as any).__PR_REVIEW_MAIN__;
  return import("../src/client/main.js");
}

// main.ts registers page-level listeners once per module instance; remove them between tests
const added: Array<[EventTarget, string, EventListenerOrEventListenerObject]> = [];
const origs = new Map<EventTarget, EventTarget["addEventListener"]>();
beforeEach(() => {
  for (const t of [window, document]) {
    const orig = t.addEventListener.bind(t);
    origs.set(t, t.addEventListener);
    t.addEventListener = ((type: string, l: EventListenerOrEventListenerObject, o?: any) => {
      added.push([t, type, l]);
      return orig(type, l, o);
    }) as any;
  }
  document.body.replaceChildren();
  sessionStorage.clear();
  localStorage.clear();
  (window as any).__PR_REVIEW__ = { prefix: "/__pr-review" };
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  for (const [t, type, l] of added.splice(0)) t.removeEventListener(type, l);
  origs.forEach((f, t) => (t.addEventListener = f));
  document.querySelectorAll("pr-review-host").forEach((h) => h.remove());
  vi.unstubAllGlobals();
});

describe("main: bootstrap only while review mode is on", () => {
  it("makes no requests at all while review mode is off", async () => {
    const f = vi.fn(async () => json(200, {}));
    vi.stubGlobal("fetch", f);
    await loadMain();
    window.dispatchEvent(new CustomEvent("pr-review:toggle"));
    document.dispatchEvent(new Event("astro:page-load"));
    await flush();
    expect(f).not.toHaveBeenCalled();
    expect(document.querySelector("pr-review-host")).toBeNull();
  });

  it("bootstraps when review mode turns on (and again never while already on)", async () => {
    const f = vi.fn(async (url: string) =>
      url.endsWith("/bootstrap") ? json(200, { secret: "s", prefix: "/__pr-review" }) : url.endsWith("/status") ? json(200, { enabled: true }) : json(404, { error: "nope" }),
    );
    vi.stubGlobal("fetch", f);
    localStorage.setItem("pr-review:mock", "0");
    await loadMain();
    expect(f).not.toHaveBeenCalled();
    sessionStorage.setItem("pr-review:on", "1");
    window.dispatchEvent(new CustomEvent("pr-review:toggle"));
    await flush();
    expect(urls(f).filter((u) => u.endsWith("/bootstrap"))).toHaveLength(1);
    document.dispatchEvent(new Event("astro:page-load"));
    await flush();
    expect(urls(f).filter((u) => u.endsWith("/bootstrap"))).toHaveLength(1);
  });

  it("bootstraps on page load when sessionStorage already says on", async () => {
    const f = vi.fn(async (url: string) => (url.endsWith("/bootstrap") ? json(200, { secret: "s" }) : url.endsWith("/status") ? json(200, { enabled: true }) : json(404, { error: "x" })));
    vi.stubGlobal("fetch", f);
    sessionStorage.setItem("pr-review:on", "1");
    await loadMain();
    await flush();
    expect(urls(f).some((u) => u.endsWith("/bootstrap"))).toBe(true);
  });

  it("a 403 bootstrap is not retried in a loop; the data-free /status reason is shown", async () => {
    const f = vi.fn(async (url: string) =>
      url.endsWith("/bootstrap") ? json(403, { error: "disabled" }) : json(200, { enabled: false, reason: "non-loopback" }),
    );
    vi.stubGlobal("fetch", f);
    sessionStorage.setItem("pr-review:on", "1");
    await loadMain();
    await flush();
    document.dispatchEvent(new Event("astro:page-load"));
    await flush();
    expect(urls(f).filter((u) => u.endsWith("/bootstrap"))).toHaveLength(1);
    expect(urls(f).filter((u) => u.endsWith("/status"))).toHaveLength(1);
    const host = document.querySelector("pr-review-host")!;
    expect(host.shadowRoot!.textContent).toContain("non-loopback");
  });

  it("turning review mode off restores history.scrollRestoration saved by a change navigation", async () => {
    const f = vi.fn(async (url: string) => (url.endsWith("/bootstrap") ? json(200, { secret: "s" }) : url.endsWith("/status") ? json(200, { enabled: true }) : json(404, { error: "x" })));
    vi.stubGlobal("fetch", f);
    sessionStorage.setItem("pr-review:on", "1");
    await loadMain();
    await flush();
    history.scrollRestoration = "manual"; // as the head script leaves it mid-navigation
    sessionStorage.setItem("pr-review:sr", "auto");
    sessionStorage.removeItem("pr-review:on");
    window.dispatchEvent(new CustomEvent("pr-review:toggle"));
    await flush();
    expect(history.scrollRestoration).toBe("auto");
    expect(sessionStorage.getItem("pr-review:sr")).toBeNull();
  });
});
