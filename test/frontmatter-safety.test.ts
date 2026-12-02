import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ApiState, DiffResponse } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { parseDiffHunks } from "../src/server/pr/diff.js";
import { boundedEqual, changedFrontmatterKeys, MAX_FRONTMATTER_CHARS } from "../src/server/pr/frontmatter.js";
import { findMergeBase, isObjectId, mergeBaseReader } from "../src/server/pr/merge-base.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const HEAD = "a".repeat(40);
const P = "src/content/docs/";
const PAGE = `${P}fx/bomb.md`;

/** ~1 KB of nested aliases that would expand to 10^6+ nodes. */
function bomb(): string {
  const lines = ['a: &a0 ["x","x","x","x","x","x","x","x","x","x"]'];
  for (let i = 1; i < 8; i++) lines.push(`l${i}: &a${i} [${Array(10).fill(`*a${i - 1}`).join(",")}]`);
  lines.push("title: old");
  return lines.join("\n");
}
const doc = (fm: string) => `---\n${fm}\n---\nbody\n`;

describe("frontmatter alias bomb", () => {
  const lines = (fm: string) => fm.split("\n").length;
  it("is small, and yields no keys, quickly", () => {
    const oldFm = bomb();
    const newFm = oldFm.replace("title: old", "title: new");
    expect(oldFm.length).toBeLessThan(1500);
    const patch = `@@ -1,${lines(oldFm) + 2} +1,${lines(oldFm) + 2} @@\n ---\n-title: old\n+title: new\n ---`;
    const h = parseDiffHunks(patch)[0]!;
    const t0 = performance.now();
    expect(changedFrontmatterKeys(h, doc(oldFm), doc(newFm))).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(100);
  }, 2000);
  it("an oversized block is skipped (no keys), a normal one still reports keys", () => {
    const big = "title: old\n" + "x: " + "y".repeat(MAX_FRONTMATTER_CHARS) + "\n";
    const h = parseDiffHunks("@@ -1,5 +1,5 @@\n ---\n-title: old\n+title: new\n ---")[0]!;
    expect(changedFrontmatterKeys(h, doc(big), doc(big.replace("title: old", "title: new")))).toEqual([]);
    expect(changedFrontmatterKeys(h, doc("title: old\nx: 1"), doc("title: new\nx: 1"))).toEqual(["title"]);
  });
  it("boundedEqual: equal/unequal structures, depth and node budgets report 'changed'", () => {
    expect(boundedEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] })).toBe(true);
    expect(boundedEqual({ a: [1, { b: 2 }] }, { a: [1, { b: 3 }] })).toBe(false);
    let deepA: any = 1;
    let deepB: any = 1;
    for (let i = 0; i < 100; i++) (deepA = [deepA]), (deepB = [deepB]);
    expect(boundedEqual(deepA, deepB)).toBe(false); // over the depth limit: "changed"
    const wide = Array.from({ length: 20_000 }, (_, i) => ({ i }));
    expect(boundedEqual(wide, wide.map((x) => ({ ...x })))).toBe(false); // over the node budget
  });

  it("/state and /diff stay responsive with the bomb present", async () => {
    const oldFm = bomb();
    const newFm = oldFm.replace("title: old", "title: new");
    const n = lines(oldFm) + 2;
    const files: PrFile[] = [{ filename: PAGE, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: `@@ -1,${n} +1,${n} @@\n ---\n-title: old\n+title: new\n ---` }];
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-bomb-")));
    const routes = new Map<string, RouteHandler>();
    const chan = { route: (m: string, p: string, h: RouteHandler) => void routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) };
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: {} as any,
      readSource: async () => doc(newFm), readMergeBaseSource: async () => doc(oldFm),
    };
    registerApi(chan as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
    const call = async (spec: string, q: Record<string, string> = {}) => {
      const [method, path] = spec.split(" ") as [string, string];
      try {
        return ((await routes.get(spec)!({ method, path, query: new URLSearchParams(q), body: undefined } as RouteCtx)) as any).body;
      } catch (e) {
        if (e instanceof HttpError) return { error: e.message };
        throw e;
      }
    };
    const t0 = performance.now();
    const s = (await call("GET /state")) as ApiState;
    const d = (await call("GET /diff", { path: PAGE })) as DiffResponse;
    expect(performance.now() - t0).toBeLessThan(500);
    expect(s.files[0]!.hunks[0]!.region).toBe("frontmatter");
    expect(s.files[0]!.hunks[0]!.frontmatterKeys).toBeUndefined();
    expect(d.hunks[0]!.region).toBe("frontmatter");
  }, 3000);
});

describe("old side is read at the MERGE-BASE, not the base branch tip", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  it("main advances (changing the same frontmatter) after the feature diverged: keys reflect the PR's own change", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "prr-mb-")));
    git(cwd, "init", "-q", "-b", "main");
    const file = "src/content/docs/fx/p.md";
    mkdirSync(join(cwd, "src/content/docs/fx"), { recursive: true });
    const put = (fm: string) => writeFileSync(join(cwd, file), `---\n${fm}\n---\nbody\n`);
    put("title: T\ndescription: d0\norder: 1");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "base");
    git(cwd, "checkout", "-qb", "feature");
    put("title: T\ndescription: d1\norder: 1"); // the PR changes description only
    git(cwd, "commit", "-qam", "feature");
    git(cwd, "checkout", "-q", "main");
    put("title: T2\nbanner: x\ndescription: d0\norder: 9"); // main moves on: title, a new key above, order (old line numbers shift)
    git(cwd, "commit", "-qam", "main moved");
    const tip = git(cwd, "rev-parse", "main");
    const head = git(cwd, "rev-parse", "feature");
    const mb = await findMergeBase(cwd, [tip], head);
    expect(mb).toBe(git(cwd, "rev-parse", "main~1"));
    const patch = git(cwd, "diff", "-U1", mb!, head, "--", file);
    const files: PrFile[] = [{ filename: file, status: "modified", additions: 1, deletions: 1, patchSource: "git", patch }];
    const read = mergeBaseReader(cwd, async () => mb);
    const atTip = (p: string) => git(cwd, "show", `${tip}:${p}`);
    const atHead = (p: string) => git(cwd, "show", `${head}:${p}`) + "\n";
    const run = async (readOld: (p: string) => Promise<string>) => {
      const routes = new Map<string, RouteHandler>();
      const chan = { route: (m: string, p: string, h: RouteHandler) => void routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) };
      const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-mb2-")));
      const deps: ApiDeps = {
        repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
        viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
        drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: {} as any,
        readSource: async (p) => atHead(p), readMergeBaseSource: readOld,
      };
      registerApi(chan as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
      return (((await routes.get("GET /state")!({ method: "GET", path: "/state", query: new URLSearchParams(), body: undefined } as RouteCtx)) as any).body as ApiState).files[0]!.hunks[0]!;
    };
    const right = await run(read);
    expect(right).toMatchObject({ region: "frontmatter", frontmatterKeys: ["description"] });
    // the bug this guards against: comparing with the moved base tip invents "title"/"order" changes
    const wrong = await run(async (p) => atTip(p) + "\n");
    expect(wrong.frontmatterKeys).not.toEqual(["description"]); // shifted lines point at other keys
  });
});

describe("alias bombs in titleOf and _meta.yml", () => {
  it("/state stays inside a time bound when the page frontmatter and its folder _meta.yml are both bombs", async () => {
    const b = bomb();
    const files: PrFile[] = [{ filename: PAGE, status: "modified", additions: 1, deletions: 0, patchSource: "api", patch: "@@ -8,2 +8,3 @@\n a\n+b\n c" }];
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-bomb2-")));
    const routes = new Map<string, RouteHandler>();
    const chan = { route: (m: string, p: string, h: RouteHandler) => void routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) };
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: {} as any,
      readSource: async (p) => (p.endsWith("_meta.yml") ? `${b}\nlabel: *a7` : `---\n${b}\nslug: s\n---\n# H\n`),
    };
    registerApi(chan as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
    const t0 = performance.now();
    const s = ((await routes.get("GET /state")!({ method: "GET", path: "/state", query: new URLSearchParams(), body: undefined } as RouteCtx)) as any).body as ApiState;
    expect(performance.now() - t0).toBeLessThan(500);
    expect(s.files).toHaveLength(1);
  }, 3000);
});

describe("merge-base object ids", () => {
  it("only 40- or 64-hex ids are usable; anything else is unavailable (the caller falls back to the base branch read)", async () => {
    expect(isObjectId("a".repeat(40))).toBe(true);
    expect(isObjectId("A".repeat(64))).toBe(true);
    for (const bad of ["", "main", "a".repeat(39), "a".repeat(41), "--upload-pack=x", `${"a".repeat(40)}\n--x`, "a".repeat(40) + "/../x", undefined, 5]) expect(isObjectId(bad), String(bad)).toBe(false);
    await expect(mergeBaseReader(process.cwd(), async () => "--output=/tmp/x")("a.md")).rejects.toThrow(/no usable merge-base/);
    expect(await findMergeBase(process.cwd(), ["HEAD"], "HEAD")).toSatisfy(isObjectId);
  });
  it("an unusable merge-base falls back to readBaseSource for region/keys", async () => {
    const oldFm = "title: old";
    const files: PrFile[] = [{ filename: PAGE, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: "@@ -1,3 +1,3 @@\n ---\n-title: old\n+title: new\n ---" }];
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-mb3-")));
    const routes = new Map<string, RouteHandler>();
    const chan = { route: (m: string, p: string, h: RouteHandler) => void routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) };
    const deps: ApiDeps = {
      repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: {} as any,
      readSource: async () => doc("title: new"), readBaseSource: async () => doc(oldFm), readMergeBaseSource: mergeBaseReader(process.cwd(), async () => "not-a-sha"),
    };
    registerApi(chan as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
    const s = ((await routes.get("GET /state")!({ method: "GET", path: "/state", query: new URLSearchParams(), body: undefined } as RouteCtx)) as any).body as ApiState;
    expect(s.files[0]!.hunks[0]).toMatchObject({ region: "frontmatter", frontmatterKeys: ["title"] });
  });
});

describe("previousTitle is read at the merge-base", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  it("main retitles the old file after the PR diverged: the title shown is the one at the merge-base", async () => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "prr-pt-")));
    git(cwd, "init", "-q", "-b", "main");
    const dir = join(cwd, "src/content/docs/fx");
    mkdirSync(dir, { recursive: true });
    const OLD = `${P}fx/old-name.md`;
    const NEW = `${P}fx/new-name.md`;
    writeFileSync(join(cwd, OLD), "---\ntitle: Title at merge-base\n---\nbody\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "base");
    git(cwd, "checkout", "-qb", "feature");
    git(cwd, "mv", OLD, NEW);
    writeFileSync(join(cwd, NEW), "---\ntitle: Brand new title\n---\nbody\n");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "rename + retitle");
    git(cwd, "checkout", "-q", "main");
    writeFileSync(join(cwd, OLD), "---\ntitle: Title on the moved main\n---\nbody\n");
    git(cwd, "commit", "-qam", "main retitles");
    const tip = git(cwd, "rev-parse", "main");
    const head = git(cwd, "rev-parse", "feature");
    const mb = (await findMergeBase(cwd, [tip], head))!;
    const files: PrFile[] = [{ filename: NEW, previous_filename: OLD, status: "renamed", additions: 1, deletions: 1, patchSource: "api", patch: "@@ -1,3 +1,3 @@\n ---\n-title: Title at merge-base\n+title: Brand new title\n ---" }];
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-pt2-")));
    const routes = new Map<string, RouteHandler>();
    const chan = { route: (m: string, p: string, h: RouteHandler) => void routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) };
    const mkDeps = (withMb: boolean): ApiDeps => ({
      repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, viewedStates: null, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: {} as any,
      readSource: async () => git(cwd, "show", `${head}:${NEW}`) + "\n",
      readBaseSource: async (p) => git(cwd, "show", `${tip}:${p}`) + "\n", // the moved base branch tip
      ...(withMb ? { readMergeBaseSource: mergeBaseReader(cwd, async () => mb) } : {}),
    });
    const stateOf = async (deps: ApiDeps) => {
      routes.clear();
      registerApi(chan as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
      return ((await routes.get("GET /state")!({ method: "GET", path: "/state", query: new URLSearchParams(), body: undefined } as RouteCtx)) as any).body as ApiState;
    };
    expect((await stateOf(mkDeps(true))).files[0]).toMatchObject({ title: "Brand new title", previousTitle: "Title at merge-base" });
    // without a merge-base reader it falls back to the base branch read
    expect((await stateOf(mkDeps(false))).files[0]!.previousTitle).toBe("Title on the moved main");
  });
});
