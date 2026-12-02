// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { renderedText, targetFromElement, truncate } from "../src/client/gutter.js";

const P = "src/content/docs/x/page.mdx";
function page() {
  document.body.innerHTML = `
  <h2 id="h" data-pr-src="${P}" data-pr-lines="3-3">Title <span data-shb-badge>NEW</span><a class="sl-anchor-link">#</a></h2>
  <p id="p" data-pr-src="${P}" data-pr-lines="5-6">  Some   <em>rendered</em>
  text </p>
  <table><tbody><tr id="tr" data-pr-src="${P}" data-pr-lines="10-10"><td id="td">cell</td></tr></tbody></table>
  <div class="expressive-code" id="ec" data-pr-src="${P}" data-pr-lines="20-25" data-pr-code-lines="4" data-pr-first="x">
    <span class="ec-line" id="l0"><span id="tok">alpha</span></span><span class="ec-line" id="l1">beta</span><span class="ec-line" id="l2">gamma</span></div>
  <div id="plain">untagged</div>`;
}
describe("targetFromElement", () => {
  it("targets the block with its source range and a cleaned quote", () => {
    page();
    const t = targetFromElement(document.querySelector("#p em"))!;
    expect([t.path, t.start, t.end, t.kind, t.quote]).toEqual([P, 5, 6, "block", "Some rendered text"]);
    expect(targetFromElement(document.getElementById("td"))).toMatchObject({ start: 10, end: 10, kind: "block", quote: "cell" });
  });
  it("strips badges and anchor links from headings", () => {
    page();
    expect(renderedText(document.getElementById("h")!)).toBe("Title");
  });
  it("targets an individual code line (title offset t=1)", () => {
    page();
    const t = targetFromElement(document.getElementById("tok"))!;
    expect([t.kind, t.start, t.end, t.quote]).toEqual(["code", 22, 22, "alpha"]);
    expect(targetFromElement(document.getElementById("l2"))).toMatchObject({ kind: "code", start: 24 });
    expect(targetFromElement(document.getElementById("ec"))).toMatchObject({ kind: "block", start: 20, end: 25, quote: "alpha\nbeta\ngamma" });
  });
  it("ignores untagged content", () => {
    page();
    expect(targetFromElement(document.getElementById("plain"))).toBeNull();
    expect(targetFromElement(null)).toBeNull();
  });
  it("truncates long quotes to about 300 chars", () => {
    const q = truncate("x".repeat(1000));
    expect(q.length).toBe(300);
    expect(q.endsWith("…")).toBe(true);
  });
});
