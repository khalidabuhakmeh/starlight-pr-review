// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installClientAdapter } from "../src/client/adapter.js";
import { renderedText, targetFromElement } from "../src/client/gutter.js";
import { setDirection, VT_HEAD_SCRIPT } from "../src/client/vt.js";

const P = "src/content/docs/x/page.mdx";
const block = (cls: string) => `<div id="ec" data-pr-src="${P}" data-pr-lines="20-25" data-pr-code-lines="4" data-pr-first="x">
  <span class="${cls}" id="l0"><b id="tok">alpha</b></span><span class="${cls}" id="l1">beta</span><span class="${cls}" id="l2">gamma</span></div>`;

afterEach(() => installClientAdapter());

describe("gutter honours the client adapter", () => {
  it("defaults unchanged: .ec-line, offset = total - rendered", () => {
    document.body.innerHTML = block("ec-line");
    const t = targetFromElement(document.getElementById("tok"))!;
    expect([t.kind, t.start, t.end, t.quote]).toEqual(["code", 22, 22, "alpha"]);
    expect(renderedText(document.getElementById("ec")!)).toBe("alpha\nbeta\ngamma");
  });
  it("custom selector and offset", () => {
    document.body.innerHTML = block("cl");
    expect(targetFromElement(document.getElementById("tok"))!.kind).toBe("block"); // not a code line by default
    installClientAdapter({ codeLineSelector: ".cl", codeLineOffset: () => 5 });
    const t = targetFromElement(document.getElementById("l1"))!;
    expect([t.kind, t.start, t.end]).toEqual(["code", 20 + 1 + 1 + 5, 27]);
    expect(renderedText(document.getElementById("ec")!)).toBe("alpha\nbeta\ngamma");
  });
});

describe("cross-page positioning (head script) honours the adapter", () => {
  const listeners: Array<[string, EventListener]> = [];
  let scrolled: string[];
  beforeEach(() => {
    sessionStorage.clear();
    document.head.innerHTML = "";
    scrolled = [];
    Element.prototype.scrollIntoView = function (this: Element) {
      scrolled.push(this.id);
    };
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
    delete (window as any).__PR_EARLY__;
  });
  const go = (lo: number) => {
    sessionStorage.setItem("pr-review:goto", JSON.stringify({ path: P, hunkIndex: 0, lo, hi: lo }));
    new Function(VT_HEAD_SCRIPT)();
    const e = new Event("pagereveal") as any;
    e.viewTransition = { types: new Set(), finished: new Promise(() => {}) };
    window.dispatchEvent(e);
  };

  it("defaults unchanged", () => {
    document.body.innerHTML = block("ec-line");
    setDirection("forward"); // persists the default rule
    go(22); // 20+1+i+(4-3) => i=0
    expect(scrolled).toEqual(["l0"]);
  });
  it("no persisted rule behaves as the default", () => {
    document.body.innerHTML = block("ec-line");
    go(23);
    expect(scrolled).toEqual(["l1"]);
  });
  it("the head script uses the persisted selector with the DEFAULT offset rule (approximate), never the adapter's function", () => {
    document.body.innerHTML = block("cl");
    installClientAdapter({ codeLineSelector: ".cl", codeLineOffset(total: number, rendered: number) { return total - rendered + 2; } });
    setDirection("forward");
    expect(JSON.parse(sessionStorage.getItem("pr-review:code-lines")!)).toEqual({ sel: ".cl" }); // data only
    go(22); // default rule: 20+1+i+(4-3) => i=0 (the adapter's +2 is applied later, once it has loaded)
    expect(scrolled).toEqual(["l0"]);
  });
  it("a planted function string is never executed, and an old stored `off` key is ignored", () => {
    document.body.innerHTML = block("ec-line");
    (window as any).__PWNED__ = 0;
    sessionStorage.setItem("pr-review:code-lines", JSON.stringify({ sel: ".ec-line", off: "function(){window.__PWNED__=1;return 99}" }));
    go(23);
    expect((window as any).__PWNED__).toBe(0);
    expect(scrolled).toEqual(["l1"]); // default rule
    delete (window as any).__PWNED__;
  });
  it("a non-string or invalid selector falls back safely", () => {
    document.body.innerHTML = block("ec-line");
    sessionStorage.setItem("pr-review:code-lines", JSON.stringify({ sel: 5 }));
    go(22);
    expect(scrolled).toEqual(["l0"]);
  });
  it("a selector that does not parse falls back to the default one (inside try/catch)", () => {
    document.body.innerHTML = block("ec-line");
    sessionStorage.setItem("pr-review:code-lines", JSON.stringify({ sel: "[[[" }));
    go(22);
    expect(scrolled).toEqual(["l0"]);
  });
  it("a closure-based adapter offset is applied once the adapter has loaded (exact position)", async () => {
    const { findGotoTarget } = await import("../src/client/nav.js");
    document.body.innerHTML = block("cl");
    const extra = 2; // a closure variable: it cannot survive being turned into source text
    installClientAdapter({ codeLineSelector: ".cl", codeLineOffset: (total: number, rendered: number) => total - rendered + extra });
    const t = findGotoTarget(document, { path: P, lo: 25, hi: 25 }, { newStart: 25, newEnd: 25, removed: [] })!; // 20+1+i+3 = 25 => i=1
    expect(t.lines.map((e) => e.textContent)).toEqual(["beta"]);
  });
});
