import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";
import { titleFromPath } from "../src/shared/url-map.js";

const HEAD = "a".repeat(40);
const P = "src/content/docs/";
const f = (filename: string, extra: Partial<PrFile> = {}): PrFile => ({ filename, status: "modified", additions: 1, deletions: 0, patchSource: "none", ...extra });
const files: PrFile[] = [
  f(`${P}guides/upgrades/v8.md`),
  f(`${P}guides/overview/some-thing_here.md`),
  f(`${P}api/index.mdx`),
  f(`${P}api/broken/page.md`),
  f(`${P}guides/index.mdx`),
  f(`${P}index.mdx`),
  f(`${P}api/new-name.md`, { status: "renamed", previous_filename: `${P}api/old-name.md` }),
  f(`${P}api/same-title-new.md`, { status: "renamed", previous_filename: `${P}api/same-title-old.md` }),
  f(`${P}guides/gone.md`, { status: "removed" }),
  f("astro/public/img.png", { status: "added" }),
];
const SRC: Record<string, string> = {
  [`${P}guides/upgrades/v8.md`]: "---\ntitle: 'Upgrade to v8: the guide'\nsidebar:\n  label: Ignored\n---\n# x\n",
  [`${P}guides/overview/some-thing_here.md`]: "# no frontmatter\n",
  [`${P}api/index.mdx`]: "---\nsidebar:\n  label: API home\n---\nhi\n",
  [`${P}api/broken/page.md`]: "---\ntitle: [unclosed\n---\nbody\n",
  [`${P}guides/index.mdx`]: "---\ntitle: Guides\n---\n",
  [`${P}index.mdx`]: "---\ntitle: Home\n---\n",
  [`${P}api/new-name.md`]: "---\ntitle: New title\n---\n",
  [`${P}api/same-title-new.md`]: "---\ntitle: Same\n---\n",
};
const BASE: Record<string, string> = {
  [`${P}api/old-name.md`]: "---\ntitle: Old title\n---\n",
  [`${P}api/same-title-old.md`]: "---\ntitle: Same\n---\n",
};

class Fake {
  routes = new Map<string, RouteHandler>();
  route(m: string, p: string, h: RouteHandler) {
    this.routes.set(`${m} ${p}`, h);
  }
  status() {
    return { enabled: true };
  }
  async state() {
    const r = (await this.routes.get("GET /state")!({ method: "GET", path: "/state", query: new URLSearchParams() } as RouteCtx)) as any;
    return r.body as ApiState;
  }
}

describe("file titles and sections in /state", () => {
  const setup = (sidebar?: readonly unknown[]) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-titles-")));
    const readSource = vi.fn(async (p: string) => {
      if (!(p in SRC)) throw new Error("no such file " + p);
      return SRC[p]!;
    });
    const readBaseSource = vi.fn(async (p: string) => {
      if (!(p in BASE)) throw new Error("no such file " + p);
      return BASE[p]!;
    });
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: {} as any, viewedStates: null, readSource, readBaseSource,
    };
    const fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps, ...(sidebar ? { sidebar } : {}) });
    return { fake, readSource, readBaseSource };
  };
  const by = (s: ApiState, tail: string) => s.files.find((x) => x.path.endsWith(tail))!;

  it("title: frontmatter title, then sidebar.label, then the prettified path", async () => {
    const s = await setup().fake.state();
    expect(by(s, "upgrades/v8.md").title).toBe("Upgrade to v8: the guide"); // title beats sidebar.label
    expect(by(s, "api/index.mdx").title).toBe("API home"); // sidebar.label
    expect(by(s, "some-thing_here.md").title).toBe("Some thing here"); // no frontmatter
    expect(by(s, "broken/page.md").title).toBe("Page"); // malformed YAML never breaks /state
    expect(by(s, "guides/gone.md").title).toBe("Gone"); // removed: not read at head
    expect(titleFromPath(`${P}api/index.mdx`, P)).toBe("Api");
    expect(titleFromPath(`${P}guides/overview/index.md`, P)).toBe("Overview");
  });

  it("section.order: the site's sidebar position when the sidebar is known; absent without one", async () => {
    const sidebar = [{ label: "API", items: [{ autogenerate: { directory: "api" } }] }, { label: "Guides", items: [{ autogenerate: { directory: "guides" } }] }];
    const s = await setup(sidebar).fake.state();
    expect(by(s, "api/index.mdx").section).toMatchObject({ key: "api", order: 0 });
    expect(by(s, "upgrades/v8.md").section).toMatchObject({ key: "guides/upgrades", order: 1 }); // nested folder: the sidebar entry that holds it
    expect(by(s, "docs/index.mdx")?.section).toBeUndefined();
    const raw = await setup().fake.state();
    expect(by(raw, "api/index.mdx").section).toEqual({ key: "api", label: "Api" }); // raw prReview(): no order key at all
  });

  it("section: top folder plus sub-folder, labelled by the prettified folder name", async () => {
    const s = await setup().fake.state();
    expect(by(s, "upgrades/v8.md").section).toEqual({ key: "guides/upgrades", label: "Guides › Upgrades" });
    expect(by(s, "some-thing_here.md").section).toEqual({ key: "guides/overview", label: "Guides › Overview" });
    expect(by(s, "api/index.mdx").section).toEqual({ key: "api", label: "Api" });
    expect(by(s, "guides/index.mdx").section).toEqual({ key: "guides", label: "Guides" });
    expect(by(s, "broken/page.md").section).toEqual({ key: "api/broken", label: "Api › Broken" });
    expect(by(s, "docs/index.mdx").section).toBeUndefined(); // docs root: no section
  });

  it("renames: previousTitle only when the title changed", async () => {
    const s = await setup().fake.state();
    expect(by(s, "api/new-name.md")).toMatchObject({ title: "New title", previousTitle: "Old title" });
    expect(by(s, "same-title-new.md").title).toBe("Same");
    expect(by(s, "same-title-new.md").previousTitle).toBeUndefined();
    expect(by(s, "upgrades/v8.md").previousTitle).toBeUndefined();
  });

  it("non-page files have none of them", async () => {
    const img = by(await setup().fake.state(), "img.png");
    expect(img.title).toBeUndefined();
    expect(img.section).toBeUndefined();
    expect(img.previousTitle).toBeUndefined();
  });

  it("is cached with the PR data: a second /state reads nothing again", async () => {
    const { fake, readSource, readBaseSource } = setup();
    await fake.state();
    const a = readSource.mock.calls.length;
    const b = readBaseSource.mock.calls.length;
    await fake.state();
    expect(readSource.mock.calls.length).toBe(a);
    expect(readBaseSource.mock.calls.length).toBe(b);
  });
});
