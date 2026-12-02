// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { BAR_ATTR, DOCK_CSS, markDockBars } from "../src/client/dock.js";

afterEach(() => {
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("style");
});

describe("dock page rules", () => {
  it("cover Starlight's header markup across versions (header.header, .page > header, body > header)", () => {
    for (const sel of ["header.header", ".page > header", "body > header"]) expect(DOCK_CSS).toContain(`html[data-pr-review-dock] ${sel}`);
    expect(DOCK_CSS).toContain("padding-inline-end: var(--prr-dock-w, 0px)"); // the page itself always reflows
  });
  it("finds the known bars without marking anything", () => {
    document.body.innerHTML = `<div class="page"><header class="header"></header></div>`;
    expect(markDockBars(document)).toBe(1);
    expect(document.querySelector(`[${BAR_ATTR}]`)).toBeNull();
  });
  it("marks an unknown fixed full-width top bar (any tag), sized by --sl-nav-height when the site declares it", () => {
    document.documentElement.style.setProperty("--sl-nav-height", "3.5rem");
    document.body.innerHTML = `<div id="bar" style="position:fixed;top:0"></div><nav id="side" style="position:fixed;top:0"></nav>`;
    const rect = (h: number, w: number) => () => ({ top: 0, left: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
    document.getElementById("bar")!.getBoundingClientRect = rect(56, innerWidth);
    document.getElementById("side")!.getBoundingClientRect = rect(400, 200); // not a top bar
    expect(markDockBars(document)).toBe(1);
    expect(document.getElementById("bar")!.hasAttribute(BAR_ATTR)).toBe(true);
    expect(document.getElementById("side")!.hasAttribute(BAR_ATTR)).toBe(false);
  });
  it("degrades quietly: no bar at all means zero marks and no throw", () => {
    document.body.innerHTML = `<main>just content</main>`;
    expect(markDockBars(document)).toBe(0);
  });
});
