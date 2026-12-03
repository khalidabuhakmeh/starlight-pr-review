// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  codeSourceLine,
  defaultClientAdapter,
  defaultTheme,
  observeTabPanelChanges,
  previewUrlFor,
  resolveClientAdapter,
  resolveServerAdapter,
  sidebarLabelForFolder,
  sidebarOrderForFolder,
  tabPanelVariantLabel,
  themeVars,
  STARLIGHT_FONT,
} from "../src/adapters/defaults.js";
import site, { theme as fallbackTheme } from "virtual:starlight-pr-review/client-adapter";
import { clientAdapter, clientThemeVars, installClientAdapter } from "../src/client/adapter.js";
import { codeLineMap } from "../src/client/nav.js";
import { hunkRendering } from "../src/client/rendered.js";

const tabs = (hiddenSecond = true) => `<starlight-tabs>
  <div class="tablist-wrapper"><ul role="tablist"><li><a role="tab" id="t1" aria-selected="true"><svg></svg> Alpha</a></li><li><a role="tab" id="t2" aria-selected="false">Beta</a></li></ul></div>
  <div role="tabpanel" id="p1" aria-labelledby="t1"><p id="in1" data-pr-src="a.md" data-pr-lines="5-6">one</p></div>
  <div role="tabpanel" id="p2" aria-labelledby="t2" ${hiddenSecond ? "hidden" : ""}><p id="in2" data-pr-src="a.md" data-pr-lines="9-10">two</p></div>
</starlight-tabs>`;
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("default: Starlight Tabs as variant blocks", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    installClientAdapter();
  });
  it("detects a hidden tab panel and labels it with its tab", () => {
    document.body.innerHTML = tabs();
    expect(tabPanelVariantLabel(document.getElementById("p2")!)).toBe("In tab Beta");
    expect(tabPanelVariantLabel(document.getElementById("p1")!)).toBeUndefined(); // shown
    expect(tabPanelVariantLabel(document.getElementById("in2")!)).toBeUndefined(); // only the panel itself
    document.body.innerHTML = `<div role="tabpanel" hidden></div>`; // not inside starlight-tabs
    expect(tabPanelVariantLabel(document.querySelector("div")!)).toBeUndefined();
    document.body.innerHTML = `<starlight-tabs><div role="tabpanel" hidden></div></starlight-tabs>`;
    expect(tabPanelVariantLabel(document.querySelector("[role=tabpanel]")!)).toBe("In another tab");
  });
  it("hunks inside a hidden panel are 'other-version' with the tab label, and visible once shown", () => {
    document.body.innerHTML = tabs();
    const h = { newStart: 9, newEnd: 9, removed: [], region: "body" as const };
    expect(hunkRendering(document, "a.md", h)).toEqual({ state: "other-version", label: "In tab Beta" });
    document.getElementById("p2")!.removeAttribute("hidden");
    expect(hunkRendering(document, "a.md", h)).toEqual({ state: "visible" });
  });
  it("re-checks when a panel's hidden attribute changes (synced tabs), ignoring other attributes", async () => {
    document.body.innerHTML = tabs();
    const fn = vi.fn();
    const off = observeTabPanelChanges(fn);
    document.getElementById("p2")!.removeAttribute("hidden");
    document.getElementById("p1")!.setAttribute("hidden", "true");
    await flush();
    expect(fn).toHaveBeenCalled();
    fn.mockClear();
    document.getElementById("in1")!.setAttribute("hidden", "");
    document.getElementById("p1")!.setAttribute("data-x", "1");
    await flush();
    expect(fn).not.toHaveBeenCalled();
    off();
    document.getElementById("p1")!.removeAttribute("hidden");
    await flush();
    expect(fn).not.toHaveBeenCalled();
  });
});

describe("default: code lines", () => {
  it("Expressive Code lines with offset = total - rendered", () => {
    expect(defaultClientAdapter.codeLineSelector).toBe(".ec-line");
    expect(defaultClientAdapter.codeLineOffset(3, 2)).toBe(1);
    expect(codeSourceLine(defaultClientAdapter, 12, 3, 2, 0)).toBe(14);
    expect(codeSourceLine(defaultClientAdapter, 25, 3, 3, 2)).toBe(28);
  });
  it("codeLineMap uses an installed adapter's selector and offset", () => {
    document.body.innerHTML = `<div id="b" data-pr-src="a.md" data-pr-lines="10-14" data-pr-code-lines="4"><i class="ln">a</i><i class="ln">b</i></div>`;
    const b = document.getElementById("b")!;
    expect(codeLineMap(b)).toEqual([]);
    installClientAdapter({ codeLineSelector: ".ln", codeLineOffset: () => 10 });
    expect(codeLineMap(b)!.map((m) => m.line)).toEqual([21, 22]);
    installClientAdapter();
  });
});

describe("default: theme", () => {
  it("accent and font follow Starlight", () => {
    expect(defaultTheme).toEqual({ accent: "var(--sl-color-accent)", font: STARLIGHT_FONT });
    // Defaults live in the drawer stylesheet; nothing is set inline unless the site overrides it.
    expect(themeVars(undefined)).toEqual({});
    expect(clientThemeVars()).toEqual({});
  });
  it("an adapter theme overrides per token and reaches the page", () => {
    expect(themeVars({ accent: "hotpink" })).toEqual({ "--prr-site-accent": "hotpink" });
    installClientAdapter({}, { font: "Georgia" });
    // Overrides go on the host as --prr-site-*; the stylesheet falls back to Starlight's font if they are invalid or missing.
    expect(clientThemeVars()).toEqual({ "--prr-site-font": "Georgia" });
    installClientAdapter();
  });
});

describe("fonts never fall back to the browser serif", () => {
  it("never references --sl-font or --sl-font-mono without a fallback, and the drawer host sets its font family", async () => {
    const { readFileSync, readdirSync } = await import("node:fs");
    const { join } = await import("node:path");
    const dir = join(process.cwd(), "src", "client");
    const files = readdirSync(dir).filter((f) => /\.(ts|css)$/.test(f));
    const sources = [...files.map((f) => [f, readFileSync(join(dir, f), "utf8")] as const), ["defaults.ts", readFileSync(join(process.cwd(), "src", "adapters", "defaults.ts"), "utf8")] as const];
    for (const [f, src] of sources) expect(src, f).not.toMatch(/var\(--sl-font(-mono)?\)/);
    const css = readFileSync(join(dir, "styles.css"), "utf8");
    const host = css.slice(css.indexOf(":host {"), css.indexOf("}", css.indexOf(":host {")));
    expect(host).toMatch(/font:\s*13px\/1\.4\s*var\(--prr-font\)/);
    expect(host).toMatch(/--prr-font: var\(--prr-site-font, var\(--sl-font, var\(--sl-font-system,[^;]*\)\)\), var\(--sl-font-system,/);
    expect(host).toMatch(/--prr-accent: var\(--prr-site-accent, var\(--sl-color-accent/);
  });
});

describe("client adapter resolution", () => {
  it("every hook is optional and falls back; the alias resolves to an empty site module", () => {
    expect(resolveClientAdapter()).toEqual(defaultClientAdapter);
    expect(resolveClientAdapter({ codeLineSelector: undefined })).toEqual(defaultClientAdapter);
    const r = resolveClientAdapter({ hiddenVariantLabel: () => "X" });
    expect(r.hiddenVariantLabel(document.body)).toBe("X");
    expect(r.observeVariantChanges).toBe(defaultClientAdapter.observeVariantChanges);
    expect(site).toEqual({});
    expect(fallbackTheme).toEqual({});
    expect(clientAdapter().codeLineSelector).toBe(".ec-line");
  });
});

describe("default: section labels", () => {
  const sidebar = [
    { label: "Guides", items: [{ autogenerate: { directory: "guides" } }] },
    { label: "Reference", items: [{ label: "Manual", slug: "x" }, { label: "Deep", items: [{ autogenerate: { directory: "/deep/dir/" } }] }] },
    { label: "Own", autogenerate: { directory: "own" } },
  ];
  it("maps a folder to the sidebar group that autogenerates it", () => {
    expect(sidebarLabelForFolder(sidebar, "guides")).toBe("Guides");
    expect(sidebarLabelForFolder(sidebar, "deep/dir")).toBe("Deep");
    expect(sidebarLabelForFolder(sidebar, "own")).toBe("Own");
    expect(sidebarLabelForFolder(sidebar, "nope")).toBeUndefined();
    expect(sidebarLabelForFolder(undefined, "guides")).toBeUndefined();
  });
  it("maps a folder to the index of the top-level sidebar entry that holds it", () => {
    expect(sidebarOrderForFolder(sidebar, "guides")).toBe(0);
    expect(sidebarOrderForFolder(sidebar, "deep/dir")).toBe(1);
    expect(sidebarOrderForFolder(sidebar, "own")).toBe(2);
    expect(sidebarOrderForFolder(sidebar, "nope")).toBeUndefined();
    expect(sidebarOrderForFolder(undefined, "guides")).toBeUndefined();
    expect(resolveServerAdapter({}, sidebar).orderFor("own")).toBe(2);
    expect(resolveServerAdapter().orderFor("own")).toBeUndefined();
  });
  const base = (folder: string) => ({ folder, name: folder.split("/").pop()!, contentPrefix: "src/content/docs/", readFile: async () => undefined });
  it("uses the sidebar label, else the prettified folder name", async () => {
    const r = resolveServerAdapter({}, sidebar);
    expect(await r.labelFor(base("guides"))).toBe("Guides");
    expect(await r.labelFor(base("getting-started_guide"))).toBe("Getting started guide");
    expect(await resolveServerAdapter().labelFor(base("guides"))).toBe("Guides");
  });
});

describe("adapter overrides", () => {
  const base = { folder: "api/v2", name: "v2", contentPrefix: "src/content/docs/", readFile: async (p: string) => (p === "api/v2/label.txt" ? "From file" : undefined) };
  it("sectionLabel sees the context and can return a label, or undefined for the fallback", async () => {
    const seen: any[] = [];
    const r = resolveServerAdapter({ sectionLabel: (c) => (seen.push(c), c.readFile("api/v2/label.txt")) }, [{ label: "S", autogenerate: { directory: "api/v2" } }]);
    expect(await r.labelFor(base)).toBe("From file");
    expect(seen[0]).toMatchObject({ folder: "api/v2", name: "v2", fallback: "V2", sidebarLabel: "S", contentPrefix: "src/content/docs/" });
    expect(await resolveServerAdapter({ sectionLabel: () => undefined }).labelFor(base)).toBe("V2");
    expect(await resolveServerAdapter({ sectionLabel: () => { throw new Error("x"); } }).labelFor(base)).toBe("V2");
  });
  it("labelCasing overrides the prettified name only", async () => {
    const r = resolveServerAdapter({ labelCasing: { api: "API" } });
    expect(await r.labelFor({ ...base, folder: "api", name: "api" })).toBe("API");
    expect(await r.labelFor({ ...base, folder: "other", name: "other" })).toBe("Other");
  });
  it("previewUrl: none by default; pattern or function", () => {
    expect(resolveServerAdapter().previewUrl(1, "/a/")).toBeUndefined();
    expect(resolveServerAdapter({ previewUrl: "https://pr-{pr}.example.test/{path}" }).previewUrl(12, "/guides/x/")).toBe("https://pr-12.example.test/guides/x/");
    expect(resolveServerAdapter({ previewUrl: "https://pr-{pr}.example.test/{path}" }).previewUrl(12, "/")).toBe("https://pr-12.example.test/");
    expect(resolveServerAdapter({ previewUrl: (c) => `${c.pr}:${c.route}:${c.path}` }).previewUrl(3, "/a/b/")).toBe("3:/a/b/:a/b/");
    expect(previewUrlFor((c) => (c.anchor ? `#${c.anchor}` : undefined), { pr: 1, route: "/", path: "", anchor: "z" })).toBe("#z");
    expect(resolveServerAdapter({ previewUrl: () => { throw new Error("x"); } }).previewUrl(1, "/")).toBeUndefined();
  });
  it("theme and client path are carried", () => {
    const r = resolveServerAdapter({ theme: { accent: "red" }, client: "./pr-review.client.ts" });
    expect(r.theme).toEqual({ accent: "red", font: STARLIGHT_FONT });
    expect(r.client).toBe("./pr-review.client.ts");
  });
});

