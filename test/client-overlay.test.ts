// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangeBar } from "../src/client/changebar.js";
import { Highlighter } from "../src/client/nav.js";

const rect = (left: number, top: number, right: number, bottom: number) => ({ left, top, right, bottom, width: right - left, height: bottom - top, x: left, y: top }) as DOMRect;
const block = (r: DOMRect) => {
  const el = document.createElement("p");
  el.getBoundingClientRect = () => r;
  document.body.append(el);
  return el;
};
beforeEach(() => {
  vi.stubGlobal("innerHeight", 900);
  vi.stubGlobal("innerWidth", 1440);
  vi.stubGlobal("requestAnimationFrame", (f: FrameRequestCallback) => setTimeout(() => f(0), 0));
  Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
const outerRight = (b: HTMLElement) => parseFloat(b.style.left) + parseFloat(b.style.width);

describe("highlight box and the drawer", () => {
  it("is clipped at the drawer's edge when the drawer is expanded, and stays a closed rectangle", () => {
    const layer = document.createElement("div");
    document.body.append(layer);
    let limit = 1060 - 8; // drawer's left edge minus 8px
    const hl = new Highlighter(layer, () => limit);
    hl.show({ el: block(rect(400, 200, 1300, 320)), lines: [] }, 60000, "none");
    const box = layer.querySelector<HTMLElement>(".hl")!;
    expect(outerRight(box)).toBeLessThanOrEqual(limit);
    expect(outerRight(box)).toBeGreaterThan(limit - 6); // as far as the page area allows
    expect(parseFloat(box.style.left)).toBe(397); // left stroke is still drawn (a closed rectangle)
    expect(box.style.display).toBe("");
    // collapsed: the full width is back
    limit = 1440;
    hl.reposition();
    expect(outerRight(box)).toBe(1303);
    // expanded again, via a resize of the drawer
    limit = 900;
    hl.reposition();
    expect(outerRight(box)).toBeLessThanOrEqual(900);
    hl.dispose();
  });

  it("hides when the whole target is under the drawer", () => {
    const layer = document.createElement("div");
    document.body.append(layer);
    const hl = new Highlighter(layer, () => 500);
    hl.show({ el: block(rect(600, 100, 900, 160)), lines: [] }, 60000, "none");
    expect(layer.querySelector<HTMLElement>(".hl")!.style.display).toBe("none");
    hl.dispose();
  });
});

describe("change bar placement", () => {
  const actions = { isViewed: () => false, toggle() {}, markAndNext() {}, next() {}, message: () => null };
  const mk = (limit: number) => {
    const layer = document.createElement("div");
    document.body.append(layer);
    const proto = HTMLElement.prototype;
    Object.defineProperty(proto, "offsetWidth", { configurable: true, get: () => 300 });
    Object.defineProperty(proto, "offsetHeight", { configurable: true, get: () => 32 });
    return { layer, bar: new ChangeBar(layer, () => limit) };
  };
  afterEach(() => {
    delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
  });
  const pos = (layer: HTMLElement) => {
    const el = layer.querySelector<HTMLElement>(".changebar")!;
    return { left: parseFloat(el.style.left), top: parseFloat(el.style.top), el };
  };

  it("prefers just below the block, right-aligned to it, with a gap from the stroke", () => {
    const { layer, bar } = mk(1052);
    bar.show({ el: block(rect(380, 300, 900, 380)), lines: [] }, actions);
    const p = pos(layer);
    expect(p.top).toBe(380 + 10); // below the block's bottom edge, clear of the stroke
    expect(p.left).toBe(900 - 300); // right edges aligned
    bar.dispose();
  });

  it("flips above only when below would go off-screen", () => {
    const { layer, bar } = mk(1052);
    bar.show({ el: block(rect(380, 780, 900, 880)), lines: [] }, actions);
    const p = pos(layer);
    expect(p.top).toBe(780 - 10 - 32);
    expect(p.top + 32).toBeLessThan(780); // never over the block's own text
    bar.dispose();
  });

  it("never overlaps the drawer, and stays inside the viewport", () => {
    const { layer, bar } = mk(1052); // drawer's left edge at 1060
    bar.show({ el: block(rect(380, 300, 1300, 380)), lines: [] }, actions); // the block runs under the drawer
    const p = pos(layer);
    expect(p.left + 300).toBeLessThanOrEqual(1060 - 12 + 8);
    expect(p.left + 300).toBeLessThanOrEqual(1052 - 4);
    expect(p.left).toBeGreaterThanOrEqual(8);
    bar.dispose();
  });

  it("with the drawer collapsed it may use the full width", () => {
    const { layer, bar } = mk(1440);
    bar.show({ el: block(rect(380, 300, 1300, 380)), lines: [] }, actions);
    expect(pos(layer).left).toBe(1300 - 300);
    bar.dispose();
  });
});

describe("the visible edge follows what the drawer actually occupies", () => {
  it("expanded: the drawer's left edge; collapsed: the rail's left edge (never the full width); both minus the clearance", async () => {
    vi.stubGlobal("innerWidth", 1440);
    const { Drawer } = await import("../src/client/drawer.js");
    const d = new Drawer();
    document.body.append(d.host);
    const aside = d.shadow.querySelector("aside")!;
    aside.classList.remove("collapsed");
    aside.style.setProperty("--prr-w", "380px");
    expect(d.visibleRight()).toBe(1440 - 380 - 8);
    aside.style.setProperty("--prr-w", "500px"); // resized
    expect(d.visibleRight()).toBe(1440 - 500 - 8);
    aside.classList.add("collapsed");
    expect(d.visibleRight()).toBe(1440 - 34 - 8); // the rail, not 1440
    d.destroy();
  });

  it("the change bar and the highlight stay clear of the rail when collapsed, and of the drawer when expanded", async () => {
    vi.stubGlobal("innerWidth", 1440);
    const { Drawer } = await import("../src/client/drawer.js");
    const d = new Drawer();
    document.body.append(d.host);
    const aside = d.shadow.querySelector("aside")!;
    const layer = d.layer;
    const wide = block(rect(380, 300, 1430, 380)); // a block that runs to the right edge of the window
    const actions = { isViewed: () => false, toggle() {}, markAndNext() {}, next() {}, message: () => null };
    Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => 300 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 32 });
    for (const [collapsed, edge] of [[true, 1440 - 34], [false, 1440 - 380]] as const) {
      aside.classList.toggle("collapsed", collapsed);
      d.highlighter.show({ el: wide, lines: [] }, 60000, "none");
      (d as unknown as { bar: ChangeBar }).bar.show({ el: wide, lines: [] }, actions);
      const box = layer.querySelector<HTMLElement>(".hl")!;
      const bar = layer.querySelector<HTMLElement>(".changebar")!;
      expect(parseFloat(box.style.left) + parseFloat(box.style.width)).toBeLessThanOrEqual(edge - 8);
      expect(parseFloat(bar.style.left) + 300).toBeLessThanOrEqual(edge - 8);
    }
    delete (HTMLElement.prototype as { offsetWidth?: number }).offsetWidth;
    delete (HTMLElement.prototype as { offsetHeight?: number }).offsetHeight;
    d.destroy();
  });
});
