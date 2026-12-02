// @vitest-environment jsdom
/**
 * A fixture adapter that reproduces a site-specific setup (version-gated blocks, per-folder YAML labels, casing overrides,
 * a PR preview URL) must produce what the built-in hooks produced before they became pluggable.
 */
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import matter from "gray-matter";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { previewUrlFor, resolveServerAdapter } from "../src/adapters/defaults.js";
import type { ClientAdapter, PrReviewAdapter } from "../src/adapters/types.js";
import { installClientAdapter } from "../src/client/adapter.js";
import { codeLineMap } from "../src/client/nav.js";
import { hunkRendering } from "../src/client/rendered.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";
import type { ApiState } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";

// ---- the fixture adapter ----
const CHANGE_EVENT = "variant-change";
const versionLabel = (since: string | null, until: string | null) =>
  since && until ? `In ${since}–${until}` : since ? `In ${since}+` : until ? `Up to ${until}` : "In another version";

const client: ClientAdapter = {
  hiddenVariantLabel: (el) =>
    el.matches(".variant-block[data-since][data-until], .variant-block") && el.hasAttribute("hidden")
      ? versionLabel(el.getAttribute("data-since"), el.getAttribute("data-until"))
      : undefined,
  observeVariantChanges(onChange) {
    document.addEventListener(CHANGE_EVENT, onChange);
    return () => document.removeEventListener(CHANGE_EVENT, onChange);
  },
  codeLineSelector: ".ec-line",
  codeLineOffset: (total, rendered) => total - rendered,
};

const server: PrReviewAdapter = {
  labelCasing: { guides: "Guides Hub", api: "API" },
  async sectionLabel({ folder, readFile }) {
    const text = await readFile(`${folder}/_meta.yml`);
    if (text === undefined) return undefined;
    try {
      const l = (matter(`---\n${text}\n---`, {}).data as any)?.label;
      return typeof l === "string" && l.trim() ? l.trim() : undefined;
    } catch {
      return undefined;
    }
  },
  previewUrl: ({ pr, path, anchor }) => `https://docs-${pr}.example.test/${path}${anchor ? "#" + anchor : ""}`,
};

describe("fixture adapter: client behaviour", () => {
  const P = "src/content/docs/x/page.md";
  beforeEach(() => installClientAdapter(client));
  afterEach(() => {
    installClientAdapter();
    document.body.innerHTML = "";
  });
  const h = { newStart: 5, newEnd: 6, removed: [], region: "body" as const };
  const page = (attrs: string) =>
    (document.body.innerHTML = `<main><section class="variant-block" hidden ${attrs}><p data-pr-src="${P}" data-pr-lines="5-6">x</p></section></main>`);

  it("labels hidden variant blocks like the original picker did", () => {
    const cases: Array<[string, string]> = [
      ['data-since="8.0"', "In 8.0+"],
      ['data-since="7.0" data-until="7.4"', "In 7.0–7.4"],
      ['data-until="7.4"', "Up to 7.4"],
      ["", "In another version"],
    ];
    for (const [attrs, label] of cases) {
      page(attrs);
      expect(hunkRendering(document, P, h)).toEqual({ state: "other-version", label });
    }
  });

  it("a shown block is visible; any other hiding is not a variant", () => {
    page('data-since="8.0"');
    document.querySelector(".variant-block")!.removeAttribute("hidden");
    expect(hunkRendering(document, P, h)).toEqual({ state: "visible" });
    document.body.innerHTML = `<main><div style="display:none"><p data-pr-src="${P}" data-pr-lines="5-6">x</p></div></main>`;
    expect(hunkRendering(document, P, h)).toEqual({ state: "none" });
  });

  it("re-checks on the custom change event, and unsubscribes", () => {
    const fn = vi.fn();
    const off = client.observeVariantChanges!(fn);
    document.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: { product: "p", version: "8.0" } }));
    expect(fn).toHaveBeenCalledTimes(1);
    off();
    document.dispatchEvent(new CustomEvent(CHANGE_EVENT));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("code lines: source line = fence + 1 + i + (total - rendered)", () => {
    document.body.innerHTML = `<div class="expressive-code" data-pr-src="${P}" data-pr-lines="12-16" data-pr-code-lines="3"><span class="ec-line">a</span><span class="ec-line">b</span></div>`;
    expect(codeLineMap(document.querySelector(".expressive-code")!)!.map((m) => m.line)).toEqual([14, 15]);
    document.body.innerHTML = `<div class="expressive-code" data-pr-src="${P}" data-pr-lines="25-29" data-pr-code-lines="3"><span class="ec-line">a</span><span class="ec-line">b</span><span class="ec-line">c</span></div>`;
    expect(codeLineMap(document.querySelector(".expressive-code")!)!.map((m) => m.line)[2]).toBe(28);
  });
});

describe("fixture adapter: server behaviour", () => {
  const HEAD = "a".repeat(40);
  const P = "src/content/docs/";
  const f = (filename: string): PrFile => ({ filename, status: "modified", additions: 1, deletions: 0, patchSource: "none" });
  const files = [f(`${P}guides/upgrades/v8.md`), f(`${P}guides/overview/some-thing_here.md`), f(`${P}api/index.mdx`), f(`${P}api/broken/page.md`), f(`${P}guides/index.mdx`), f(`${P}index.mdx`)];
  const SRC: Record<string, string> = {
    [`${P}guides/upgrades/_meta.yml`]: 'label: "Upgrading"\ncollapsed: true\norder: 17\n',
    [`${P}api/broken/_meta.yml`]: "label: [oops\n",
  };
  class Fake {
    routes = new Map<string, RouteHandler>();
    route(m: string, p: string, hd: RouteHandler) {
      this.routes.set(`${m} ${p}`, hd);
    }
    status() {
      return { enabled: true };
    }
    async state() {
      return ((await this.routes.get("GET /state")!({ method: "GET", path: "/state", query: new URLSearchParams() } as RouteCtx)) as any).body as ApiState;
    }
  }
  const run = async (adapter?: PrReviewAdapter) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-eq-")));
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: {} as any, viewedStates: null,
      readSource: async (p: string) => {
        if (!(p in SRC)) throw new Error("no such file " + p);
        return SRC[p]!;
      },
    };
    const fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: P, loadDeps: async () => deps, adapter });
    return fake.state();
  };
  const section = (s: ApiState, tail: string) => s.files.find((x) => x.path.endsWith(tail))!.section;

  it("YAML labels and casing overrides give the original section labels", async () => {
    const s = await run(server);
    expect(section(s, "upgrades/v8.md")).toEqual({ key: "guides/upgrades", label: "Guides Hub › Upgrading" });
    expect(section(s, "some-thing_here.md")).toEqual({ key: "guides/overview", label: "Guides Hub › Overview" });
    expect(section(s, "api/index.mdx")).toEqual({ key: "api", label: "API" });
    expect(section(s, "guides/index.mdx")).toEqual({ key: "guides", label: "Guides Hub" });
    expect(section(s, "broken/page.md")).toEqual({ key: "api/broken", label: "API › Broken" }); // unparseable YAML falls back
    expect(section(s, "docs/index.mdx")).toBeUndefined();
  });

  it("the preview URL pattern matches the original builder", () => {
    const r = resolveServerAdapter(server);
    expect(r.previewUrl(1332, "/guides/start/")).toBe("https://docs-1332.example.test/guides/start/");
    expect(r.previewUrl(7, "/")).toBe("https://docs-7.example.test/");
    expect(previewUrlFor(server.previewUrl, { pr: 7, route: "/a/", path: "a/", anchor: "top" })).toBe("https://docs-7.example.test/a/#top");
    expect(previewUrlFor("https://docs-{pr}.example.test/{path}", { pr: 7, route: "/a/", path: "a/" })).toBe("https://docs-7.example.test/a/");
  });
});
