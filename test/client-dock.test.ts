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
  const rect = (h: number, w: number) => () => ({ top: 0, left: 0, width: w, height: h, right: w, bottom: h, x: 0, y: 0, toJSON() {} }) as DOMRect;
  const bar = (el: Element, h = 56, w = innerWidth) => ((el as HTMLElement).getBoundingClientRect = rect(h, w));
  it("finds renamed Starlight-like markup: a fixed <header> that no known selector covers", () => {
    document.documentElement.style.setProperty("--sl-nav-height", "3.5rem");
    document.body.innerHTML = `<div id="wrap"><div><header id="h" class="something-else" style="position:fixed;top:0"></header></div></div><nav id="side" style="position:fixed;top:0"></nav>`;
    bar(document.getElementById("h")!);
    bar(document.getElementById("side")!, 400, 200); // a fixed side nav is not a top bar
    expect(markDockBars(document)).toBe(1);
    expect(document.getElementById("h")!.hasAttribute(BAR_ATTR)).toBe(true);
    expect(document.getElementById("side")!.hasAttribute(BAR_ATTR)).toBe(false);
  });
  it("accepts a sticky landmark and [role=banner]", () => {
    document.body.innerHTML = `<div id="b" role="banner" style="position:sticky;top:0"></div>`;
    bar(document.getElementById("b")!);
    expect(markDockBars(document)).toBe(1);
  });
  it("never touches a fixed <div> announcement or cookie bar, the dev toolbar, or our own host", () => {
    document.body.innerHTML = `<div id="ann" style="position:fixed;top:0">Sale!</div><div id="cookie" class="cookie-bar" style="position:fixed;top:0"></div>
      <astro-dev-toolbar id="dev" style="position:fixed;top:0"><header id="devh" style="position:fixed;top:0"></header></astro-dev-toolbar>
      <pr-review-host id="host" style="position:fixed;top:0"><nav id="hostnav" style="position:fixed;top:0"></nav></pr-review-host>`;
    for (const id of ["ann", "cookie", "dev", "devh", "host", "hostnav"]) bar(document.getElementById(id)!, 40);
    expect(markDockBars(document)).toBe(0);
    expect(document.querySelectorAll(`[${BAR_ATTR}]`)).toHaveLength(0);
    for (const id of ["ann", "cookie", "dev", "host"]) expect(document.getElementById(id)!.getAttribute("style")).not.toMatch(/width|inset/);
  });
  it("degrades quietly: no bar at all means zero marks and no throw", () => {
    document.body.innerHTML = `<main>just content</main>`;
    expect(markDockBars(document)).toBe(0);
  });
});
