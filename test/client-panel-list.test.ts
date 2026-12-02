// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { ApiFile } from "../src/shared/api.js";
import { fileSection, fileTail, fileTitle, groupFiles, matchesFilter, Panel } from "../src/client/panel.js";

const f = (path: string, url: string | undefined, extra: Record<string, unknown> = {}): ApiFile =>
  ({ path, url, isPage: !!url, status: "modified", additions: 1, deletions: 0, diffUrl: "https://x", hunks: [], viewed: false, githubViewed: null, ...extra }) as ApiFile;

describe("file list labels", () => {
  it("uses the server title, else a prettified last route segment, else the file name", () => {
    expect(fileTitle(f("a.md", "/guides/ui/logout/", { title: "Logout" }))).toBe("Logout");
    expect(fileTitle(f("a.md", "/guides/upgrades/v7_4-to-v8_0/"))).toBe("V7 4 to v8 0");
    expect(fileTitle(f("astro/package.json", undefined))).toBe("package.json");
    expect(fileTail(f("a.md", "/x/y/"))).toBe("/x/y/");
    expect(fileTail(f("src/a.png", undefined))).toBe("src");
  });
  it("groups by the server section, else by the first two route segments, in first-appearance order", () => {
    const files = [
      f("1", "/guides/ui/logout/"),
      f("2", "/bff/overview/", { section: { key: "bff", label: "BFF" } }),
      f("3", "/guides/ui/login/"),
      f("4", undefined),
    ];
    expect(fileSection(files[0]!)).toEqual({ key: "guides/ui", label: "Guides › Ui" });
    expect(groupFiles(files).map((g) => [g.label, g.files.map((x) => x.path)])).toEqual([
      ["Guides › Ui", ["1", "3"]],
      ["BFF", ["2"]],
      ["Other files", ["4"]],
    ]);
  });
  it("the filter matches title, route and path with every term", () => {
    const x = f("src/content/docs/guides/ui/logout/index.md", "/guides/ui/logout/", { title: "Logout" });
    expect(matchesFilter(x, "")).toBe(true);
    expect(matchesFilter(x, "logout")).toBe(true);
    expect(matchesFilter(x, "ui  LOGOUT")).toBe(true);
    expect(matchesFilter(x, "logout bff")).toBe(false);
  });
});

describe("panel list", () => {
  const files = [f("p/a.md", "/s/a/", { title: "Alpha" }), f("p/b.md", "/s/b/", { title: "Beta" }), f("p/c.md", "/t/c/", { title: "Gamma" })];
  it("renders titles with sticky group headings, and the filter narrows the list without losing focus", () => {
    const panel = new Panel({ onChange() {} });
    document.body.replaceChildren(panel.root);
    panel.render(files);
    expect([...panel.root.querySelectorAll("li.group")].map((g) => g.textContent)).toEqual(["S", "T"]);
    expect([...panel.root.querySelectorAll(".fname a.link")].map((a) => a.textContent)).toEqual(["Alpha", "Beta", "Gamma"]);
    const input = panel.root.querySelector<HTMLInputElement>("input.filter")!;
    input.focus();
    input.value = "gam";
    input.dispatchEvent(new Event("input"));
    expect([...panel.root.querySelectorAll(".fname a.link")].map((a) => a.textContent)).toEqual(["Gamma"]);
    expect(panel.root.querySelector("input.filter")).toBe(input); // not re-created: typing keeps focus
    input.value = "zzz";
    input.dispatchEvent(new Event("input"));
    expect(panel.root.textContent).toContain("No files match the filter.");
  });
  it("marks the current page and offers go-to-current only when there is one", () => {
    history.replaceState(null, "", "/s/b/");
    const panel = new Panel({ onChange() {} });
    document.body.replaceChildren(panel.root);
    Element.prototype.scrollIntoView = () => {};
    panel.render(files);
    expect(panel.root.querySelector("li.file.current")!.getAttribute("aria-current")).toBe("page");
    expect(panel.root.querySelector<HTMLElement>("button.go-current")!.hidden).toBe(false);
    history.replaceState(null, "", "/elsewhere/");
    panel.render(files);
    expect(panel.root.querySelector<HTMLElement>("button.go-current")!.hidden).toBe(true);
  });
});
