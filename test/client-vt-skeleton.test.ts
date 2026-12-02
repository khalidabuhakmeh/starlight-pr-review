// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => false,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { VT_HEAD_SCRIPT, SKELETON_CSS } = await import("../src/client/vt.js");
const { Drawer } = await import("../src/client/drawer.js");
const { installClientAdapter } = await import("../src/client/adapter.js");

const listeners: Array<[string, EventListener]> = [];
const run = () => new Function(VT_HEAD_SCRIPT)();
const fire = (type: string, vt: unknown) => {
  const e = new Event(type) as any;
  e.viewTransition = vt;
  window.dispatchEvent(e);
};
const vt = () => ({ types: new Set<string>(), finished: new Promise<void>(() => {}) });
const aside = () => document.querySelector("pr-review-host")!.shadowRoot!.querySelector<HTMLElement>("aside.sk")!;
const PLANTED = `<img src=x onerror="window.__PWNED__=1"><script>window.__PWNED__=2</script><aside class="sk">planted</aside>`;

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  document.body.innerHTML = `<main class="main-pane"><p>page</p></main>`;
  document.documentElement.removeAttribute("style");
  delete (window as any).__PWNED__;
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation(((t: string, l: EventListener, o?: any) => {
    listeners.push([t, l]);
    return add(t, l, o);
  }) as any);
  sessionStorage.setItem("pr-review:on", "1");
});
afterEach(() => {
  for (const [t, l] of listeners.splice(0)) window.removeEventListener(t, l);
  vi.restoreAllMocks();
  document.querySelector("pr-review-host")?.remove();
  installClientAdapter();
});

describe("the head script never restores stored HTML", () => {
  it("planted markup in the old drawer-html key is deleted unparsed, and never inserted or run", () => {
    const imgs = vi.spyOn(document, "createElement");
    sessionStorage.setItem("pr-review:drawer-html", PLANTED);
    run();
    expect(sessionStorage.getItem("pr-review:drawer-html")).toBeNull(); // deleted at startup
    fire("pageswap", vt());
    fire("pagereveal", vt());
    const host = document.querySelector("pr-review-host")!;
    expect(host.shadowRoot!.querySelector("img, script")).toBeNull();
    expect(document.querySelector("img, script")).toBeNull();
    expect(host.shadowRoot!.textContent).not.toContain("planted");
    expect(imgs.mock.calls.map((c) => c[0])).not.toContain("img");
    expect(imgs.mock.calls.map((c) => c[0])).not.toContain("script");
    expect((window as any).__PWNED__).toBeUndefined();
  });
  it("the key is removed even with review mode off", () => {
    sessionStorage.removeItem("pr-review:on");
    sessionStorage.setItem("pr-review:drawer-html", PLANTED);
    run();
    expect(sessionStorage.getItem("pr-review:drawer-html")).toBeNull();
  });
  it("a navigation writes nothing back: pageswap stores no drawer HTML", () => {
    run();
    document.body.append(Object.assign(document.createElement("pr-review-host"), {}));
    fire("pageswap", vt());
    expect(sessionStorage.getItem("pr-review:drawer-html")).toBeNull();
  });
  it("the head script source parses no stored data as HTML", () => {
    expect(VT_HEAD_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|DOMParser|new Function|eval\(/);
  });
  it("the skeleton's CSS is a constant with no url() or @import", () => {
    expect(SKELETON_CSS).not.toMatch(/url\(|@import|expression/);
  });
});

describe("the skeleton drawer", () => {
  const reveal = () => {
    if (localStorage.getItem("pr-review:collapsed") === null) localStorage.setItem("pr-review:collapsed", "0"); // jsdom is 1024px wide: unset would mean the slim rail
    run();
    fire("pagereveal", vt());
  };
  it("is a placeholder built from DOM APIs: inert, a frame, a header and rows, and no text", () => {
    reveal();
    const host = document.querySelector("pr-review-host")!;
    expect(host.hasAttribute("data-placeholder")).toBe(true);
    expect(host.hasAttribute("inert")).toBe(true);
    expect(aside().querySelectorAll(".sk-head .sk-bar")).toHaveLength(3);
    expect(aside().querySelectorAll(".sk-row").length).toBeGreaterThan(3);
    expect(aside().textContent).toBe("");
  });
  it("takes its width from the validated stored value", () => {
    localStorage.setItem("pr-review:width", "500");
    reveal();
    expect(aside().style.getPropertyValue("--sk-w")).toBe("500px");
  });
  it("falls back to 380px for an invalid value, and clamps to the drawer's real min and max", () => {
    for (const [v, want] of [["<img src=x onerror=1>", "380px"], ["abc", "380px"], ["-5", "380px"], ["0", "380px"], ["100", "280px"], ["999999", `${Math.round(innerWidth * 0.9)}px`], ["500px; background:url(x)", "500px"]] as const) {
      document.querySelector("pr-review-host")?.remove();
      localStorage.setItem("pr-review:width", v);
      reveal();
      expect(aside().style.getPropertyValue("--sk-w")).toBe(want);
      expect(aside().getAttribute("style")).not.toMatch(/url\(|background/);
      for (const [t, l] of listeners.splice(0)) window.removeEventListener(t, l);
    }
    document.querySelector("pr-review-host")?.remove();
    localStorage.removeItem("pr-review:width");
    reveal();
    expect(aside().style.getPropertyValue("--sk-w")).toBe("380px");
  });
  it("collapsed is a boolean: the slim rail; docked reserves room on the page", () => {
    localStorage.setItem("pr-review:collapsed", "1");
    localStorage.setItem("pr-review:dock", "1");
    reveal();
    expect(aside().classList.contains("col")).toBe(true);
    expect(aside().style.getPropertyValue("--sk-w")).toBe("34px");
    expect(document.documentElement.style.paddingInlineEnd).toBe("34px");
  });
  it("overlay and expanded by default: no page padding", () => {
    localStorage.setItem("pr-review:collapsed", "0");
    reveal();
    expect(aside().classList.contains("col")).toBe(false);
    expect(document.documentElement.style.paddingInlineEnd).toBe("");
  });
  it("the real drawer replaces it: same host, placeholder marks and early padding gone", async () => {
    localStorage.setItem("pr-review:collapsed", "0");
    localStorage.setItem("pr-review:dock", "1");
    reveal();
    const host = document.querySelector("pr-review-host")!;
    api.status.mockResolvedValue({ enabled: true });
    api.state.mockResolvedValue({ status: { enabled: true }, repo: "o/r", dryRun: true, rounds: [], drafts: [], progress: { viewed: 0, total: 0 }, pr: { number: 1, title: "T", author: "a", url: "https://github.com/o/r/pull/1", headRefOid: "h", baseRefName: "main", labels: [] }, prAuthor: { login: "a" }, viewer: { login: "a" }, drift: { ok: true }, files: [] } as unknown as ApiState);
    api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
    const d = new Drawer();
    expect(d.host).toBe(host); // adopted, so the view transition keeps morphing the same element
    expect(host.hasAttribute("data-placeholder")).toBe(false);
    expect(host.hasAttribute("inert")).toBe(false);
    expect(host.shadowRoot!.querySelector("aside.sk")).toBeNull();
    expect(host.shadowRoot!.querySelector("aside.drawer")).not.toBeNull();
    expect(document.documentElement.getAttribute("data-pr-review-dock")).toBe(""); // the real dock takes over
    d.destroy();
  });
});
