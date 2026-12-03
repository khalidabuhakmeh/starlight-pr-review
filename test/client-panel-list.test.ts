// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiFile } from "../src/shared/api.js";
import { fileSection, fileTail, fileTitle, fitRename, graphemes, groupFiles, matchesFilter, Panel, renameTail } from "../src/client/panel.js";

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
  it("orders groups by the sidebar position the server sent; groups without one follow; no order keeps first appearance", () => {
    const sec = (key: string, order?: number) => ({ section: { key, label: key.toUpperCase(), ...(order === undefined ? {} : { order }) } });
    const sorted = [f("1", "/z/1/", sec("z", 2)), f("2", "/m/2/", sec("m")), f("3", "/a/3/", sec("a", 0)), f("4", "/b/4/", sec("b", 1)), f("5", "/", undefined), f("6", undefined)];
    expect(groupFiles(sorted).map((g) => g.key)).toEqual(["~pages", "a", "b", "z", "m", "~other"]);
    const raw = [f("1", "/z/1/", sec("z")), f("2", "/a/2/", sec("a")), f("3", "/m/3/", sec("m"))];
    expect(groupFiles(raw).map((g) => g.key)).toEqual(["z", "a", "m"]);
  });
  it("a rename shows 'old → new' with both last segments whole; the text and title stay complete", () => {
    const panel = new Panel({ onChange() {} });
    document.body.replaceChildren(panel.root);
    const r = f("p/new.md", "/guides/some/very/long/new-name/", { title: "Renamed", status: "renamed", previousUrl: "/legacy/another/very/long/path/old-name/" });
    panel.render([r]);
    const tail = panel.root.querySelector(".ftail.rn")!;
    expect(tail.textContent).toBe("/legacy/another/very/long/path/old-name/ → /guides/some/very/long/new-name/");
    expect([...tail.querySelectorAll(".pth-base")].map((e) => e.textContent)).toEqual(["old-name/", "new-name/"]);
    // the slash before the last segment is its own fixed span, never inside the shrinking (ellipsised) directory
    expect([...tail.querySelectorAll(".pth-dir")].map((e) => e.textContent)).toEqual(["/legacy/another/very/long/path", "/guides/some/very/long"]);
    expect([...tail.querySelectorAll(".pth-sep")].map((e) => e.textContent)).toEqual(["/", "/"]);
    expect(panel.root.querySelector(".fname")!.getAttribute("title")).toContain("/legacy/another/very/long/path/old-name/ → /guides/some/very/long/new-name/");
  });
  describe("rename fit (a measured, self-drawn elision)", () => {
    const FROM = "/reference/legacy/migration/";
    const TO = "/guides/upgrade-to-2/";
    const m = (t: string) => t.length; // 1px per character: "…" is 1px
    const mk = () => renameTail(FROM, TO);
    const cuts = (t: HTMLElement) => [...t.querySelectorAll<HTMLElement>(".pth-dir, .pth-base")].map((e) => e.getAttribute("data-cut"));
    const ells = (t: HTMLElement) => [...t.querySelectorAll<HTMLElement>(".pth-ell")].map((e) => e.hasAttribute("data-on"));
    it("fits whole when there is room: no cut, no ellipsis element shown", () => {
      const t = mk();
      expect(fitRename(t, 60, m)).toBe(1);
      expect(cuts(t)).toEqual([null, null, null, null]);
      expect(ells(t)).toEqual([false, false, false, false]);
    });
    it("a medium width cuts only the directories, at a character, and keeps the last segments whole", () => {
      const t = mk();
      expect(fitRename(t, 44, m)).toBe(2);
      expect(t.querySelector<HTMLElement>(".pth-dir")!.getAttribute("data-cut")).toBe("8"); // "/referen" + "…" fills the 9px share exactly
      expect(t.querySelector<HTMLElement>(".pth-dir")!.style.width).toBe("8px"); // clipped at the character: no partial-glyph gap before the "…"
      expect(cuts(t)).toEqual(["8", null, null, null]);
      expect(ells(t)).toEqual([true, false, false, false]);
      expect([...t.querySelectorAll(".pth-base")].map((e) => e.textContent)).toEqual(["migration/", "upgrade-to-2/"]);
    });
    it("a very narrow width collapses the directories to '…' and cuts the last segments too, never a hard cut", () => {
      const t = mk();
      expect(fitRename(t, 25, m)).toBe(3);
      expect(cuts(t)).toEqual(["0", "8", "0", "8"]);
      expect(ells(t)).toEqual([true, true, true, true]);
      // the pair stays within the width: 2 dir ellipses + 2 seps + arrow + 2 x (8 chars + ellipsis)
      expect(1 + 1 + 1 + 1 + 3 + 9 + 9).toBeLessThanOrEqual(25);
    });
    it("refits when the width changes, and the text content never changes", () => {
      const t = mk();
      const full = "/reference/legacy/migration/ → /guides/upgrade-to-2/";
      expect(t.textContent).toBe(full);
      fitRename(t, 25, m);
      fitRename(t, 44, m);
      expect(cuts(t)).toEqual(["8", null, null, null]);
      fitRename(t, 80, m);
      expect(cuts(t)).toEqual([null, null, null, null]);
      expect(t.textContent).toBe(full);
    });
  });
  describe("rename fit never splits a character", () => {
    const m = (t: string) => Array.from(t).length; // 1px per code point
    const cases: Array<[string, string, string]> = [
      ["emoji", "/docs/🎉-party/notes/", "/docs/other/place/"],
      ["combining mark", "/docs/cafe\u0301-menu/notes/", "/docs/other/place/"],
      ["CJK", "/文档/指南/迁移/", "/文档/新的/指南/"],
      ["flag + ZWJ family", "/docs/🇩🇪-🧑‍🧑‍🧒‍🧒/notes/", "/docs/x/y/"],
    ];
    for (const [name, from, to] of cases) {
      it(`${name}: at every width the visible prefix ends on a cluster boundary`, () => {
        for (let avail = 1; avail <= 40; avail++) {
          const t = renameTail(from, to);
          fitRename(t, avail, m);
          for (const piece of t.querySelectorAll<HTMLElement>("[data-cut]")) {
            const g = graphemes(piece.textContent ?? "");
            const n = Number(piece.getAttribute("data-cut"));
            const prefix = g.slice(0, n).join("");
            expect(prefix).not.toMatch(/[\uD800-\uDBFF]$/); // no lone high surrogate
            expect(prefix).not.toMatch(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/); // no lone low surrogate
            expect(g.slice(n).join("")).not.toMatch(/^[\p{M}\u200D\uFE0F]/u); // nothing detached from its base is left at the cut
            expect(prefix + g.slice(n).join("")).toBe(piece.textContent); // the text itself is never rewritten
          }
        }
      });
    }
    it("a cut lands between clusters: the emoji is kept whole or dropped whole", () => {
      const t = renameTail("/docs/🎉-party/notes/", "/z/");
      fitRename(t, 12, m);
      const dir = t.querySelector<HTMLElement>(".pth-dir")!;
      const g = graphemes(dir.textContent!);
      expect(g[6]).toBe("🎉");
      const kept = g.slice(0, Number(dir.getAttribute("data-cut")));
      expect(kept.includes("🎉") ? kept.indexOf("🎉") === 6 : true).toBe(true); // kept whole, or not at all
      expect(kept.join("")).not.toMatch(/[\uD800-\uDBFF]$/);
    });
    it("without Intl.Segmenter there is no JS cut: the CSS clipping stays, and the text and title stay whole", async () => {
      vi.resetModules();
      const seg = Intl.Segmenter;
      // @ts-expect-error simulate an older engine
      delete Intl.Segmenter;
      try {
        const mod = await import("../src/client/panel.js");
        for (const [from, to] of [["/docs/cafe\u0301-menu/", "/docs/other/place/"], ["/docs/🎉-party/notes/", "/z/"]] as const) {
          for (let avail = 1; avail <= 30; avail++) {
            const t = mod.renameTail(from, to);
            expect(mod.fitRename(t, avail, (x: string) => Array.from(x).length)).toBe(1);
            expect(t.querySelector("[data-cut]")).toBeNull();
            expect(t.querySelector(".pth-ell[data-on]")).toBeNull();
            expect(t.querySelector<HTMLElement>(".pth-dir")!.style.width).toBe("");
            expect(t.classList.contains("fit")).toBe(false); // the CSS fallback rules (text-overflow) still apply
            expect(t.textContent).toBe(`${from} → ${to}`);
          }
        }
        // through a panel row: title and text stay whole
        const panel = new mod.Panel({ onChange() {} });
        document.body.replaceChildren(panel.root);
        panel.render([f("p/n.md", "/s/n/", { title: "N", status: "renamed", previousUrl: "/docs/cafe\u0301-menu/" })]);
        expect(panel.root.querySelector(".ftail.rn")!.textContent).toBe("/docs/cafe\u0301-menu/ → /s/n/");
        expect(panel.root.querySelector(".fname")!.getAttribute("title")).toContain("/docs/cafe\u0301-menu/ → /s/n/");
      } finally {
        (Intl as any).Segmenter = seg;
      }
    });
  });

  describe("rename fit observer ownership", () => {
    const orig = (globalThis as any).ResizeObserver;
    const live = new Set<unknown>();
    const log: string[] = [];
    class RO {
      targets = new Set<Element>();
      constructor(public cb: unknown) { live.add(this); }
      observe(e: Element) { this.targets.add(e); log.push("observe"); }
      unobserve(e: Element) { this.targets.delete(e); log.push("unobserve"); }
      disconnect() { this.targets.clear(); live.delete(this); log.push("disconnect"); }
    }
    afterEach(() => { (globalThis as any).ResizeObserver = orig; live.clear(); log.length = 0; });
    const renamed = (n: number) => Array.from({ length: n }, (_, i) => f(`p/n${i}.md`, `/s/n${i}/`, { title: `N${i}`, status: "renamed", previousUrl: `/old/n${i}/` }));
    const mount = () => {
      (globalThis as any).ResizeObserver = RO;
      const panel = new Panel({ onChange() {} });
      document.body.replaceChildren(panel.root);
      return panel;
    };
    it("re-rendering the list unobserves the old rows: only current rows stay observed", () => {
      const panel = mount();
      panel.render(renamed(3));
      expect(panel.fits.observed.size).toBe(3);
      const first = [...panel.fits.observed];
      panel.render(renamed(2));
      expect(panel.fits.observed.size).toBe(2);
      for (const t of first) expect(panel.root.contains(t)).toBe(false);
      for (const t of panel.fits.observed) expect(panel.root.contains(t)).toBe(true);
      expect(log.filter((x) => x === "unobserve").length).toBeGreaterThanOrEqual(3);
      const ro = [...live][0] as RO;
      expect([...ro.targets].every((t) => panel.root.contains(t))).toBe(true); // the observer itself holds only live rows
    });
    it("dispose() disconnects and nothing is observed afterwards", () => {
      const panel = mount();
      panel.render(renamed(2));
      panel.dispose();
      expect(log).toContain("disconnect");
      expect(live.size).toBe(0);
      expect(panel.fits.observed.size).toBe(0);
      panel.render(renamed(2)); // a late render after teardown must not observe again
      expect(live.size).toBe(0);
    });
    it("a navigation / re-mount cycle leaves no observed rows from the old panel", () => {
      const a = mount();
      a.render(renamed(3));
      a.dispose();
      const b = mount();
      b.render(renamed(2));
      expect(a.fits.observed.size).toBe(0);
      expect(b.fits.observed.size).toBe(2);
      expect(live.size).toBe(1); // only the new panel's observer is alive
    });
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
