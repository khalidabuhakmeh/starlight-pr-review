import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import prReview from "../src/index.js";
import { resetRegistrations } from "../src/internal.js";
import { itFileLink, itLink } from "./helpers/symlink.js";
import { REPO_CONFIG_NAMES, decideTrust, parseArgs, repoConfigLine, repoConfigOrigin, resolveRepoConfig, validateRepoConfig, reviewConfigSource, sensitiveChanges } from "../src/cli/lib.mjs";

// Astro's real (Vite-based) config loader. It is not a public export, so it is imported by file URL (test only).
const astroDir = path.dirname(createRequire(import.meta.url).resolve("astro/package.json"));
const loadConfigWithVite: (o: { configPath: string; fs: typeof fs; root: string }) => Promise<any> = async (o) =>
  (await import(/* @vite-ignore */ pathToFileURL(path.join(astroDir, "dist/core/config/vite-load.js")).href)).loadConfigWithVite(o);

let tmp: string, cache: string, wt: string, local: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "repocfg-"));
  cache = path.join(tmp, "cache"); wt = path.join(cache, "o-r-pr-1"); local = path.join(tmp, "checkout");
  fs.mkdirSync(wt, { recursive: true }); fs.mkdirSync(local, { recursive: true });
});
// Every test's temp tree lives under `tmp`; remove it even when the test failed (retry EBUSY/EPERM on Windows).
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); });
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const put = (root: string, rel: string, body = "export default {};\n") => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), body); };
const fork = { isCrossRepository: true, authorAssociation: "NONE", author: { login: "x" }, headRepositoryOwner: { login: "x" } };
const same = { isCrossRepository: false, authorAssociation: "NONE", author: { login: "x" } };

describe("flags", () => {
  it("defaults to the PR copy", () => expect(parseArgs([])).toMatchObject({ repoConfigFrom: "pr", noRepoConfig: false }));
  it("parses --repo-config-from (both spellings) and --no-repo-config", () => {
    expect(parseArgs(["--repo-config-from=local"])).toMatchObject({ repoConfigFrom: "local" });
    expect(parseArgs(["--repo-config-from", "local"])).toMatchObject({ repoConfigFrom: "local" });
    expect(parseArgs(["--no-repo-config"])).toMatchObject({ noRepoConfig: true });
  });
  it("rejects bad values and the contradictory combination", () => {
    expect((parseArgs(["--repo-config-from=remote"]) as any).error).toMatch(/pr, local/);
    expect((parseArgs(["--repo-config-from"]) as any).error).toMatch(/needs a value/);
    expect((parseArgs(["--no-repo-config", "--repo-config-from=local"]) as any).error).toMatch(/cannot be combined/);
  });
});

describe("origin decision and the trust gate", () => {
  it("trusted PR, default: PR copy", () => {
    const t = decideTrust({ info: same, pr: "1", allowFlag: false });
    expect(repoConfigOrigin({ trustAllowed: t.allowed })).toBe("pr");
  });
  it("untrusted PR without the flag: never the PR copy (and the launcher refuses before this anyway)", () => {
    const t = decideTrust({ info: fork, pr: "1", allowFlag: false });
    expect(t.allowed).toBe(false);
    expect(repoConfigOrigin({ trustAllowed: t.allowed })).toBe("off");
  });
  it("untrusted PR explicitly allowed (--allow-untrusted-code + confirmation): PR copy by default, local on request", () => {
    const t = decideTrust({ info: fork, pr: "1", allowFlag: true, env: { PR_REVIEW_ALLOW_UNTRUSTED: "1" } });
    expect(t.allowed).toBe(true);
    expect(repoConfigOrigin({ trustAllowed: t.allowed })).toBe("pr");
    expect(repoConfigOrigin({ from: "local", trustAllowed: t.allowed })).toBe("local");
  });
  it("local works whatever the trust result; --no-repo-config beats everything", () => {
    expect(repoConfigOrigin({ from: "local", trustAllowed: false })).toBe("local");
    expect(repoConfigOrigin({ noRepoConfig: true, trustAllowed: true })).toBe("off");
    expect(repoConfigOrigin({ noRepoConfig: true, from: "local", trustAllowed: true })).toBe("off");
  });
});

describe("resolveRepoConfig", () => {
  it("returns null when there is no file", () => expect(resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toBeNull());
  it("PR origin: relative specifier, relative path, sha256 of the bytes", () => {
    put(wt, "docs/starlight-pr-review.config.mjs", "export default { x: 1 };\n");
    const c = resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "docs" })!;
    expect(c).toMatchObject({ name: "starlight-pr-review.config.mjs", origin: "pr", rel: "docs/starlight-pr-review.config.mjs", specifier: "./starlight-pr-review.config.mjs", sha256: sha("export default { x: 1 };\n") });
  });
  it("local origin reads the reviewer's checkout, ignores the PR's copy, imports by absolute file URL", () => {
    put(wt, "starlight-pr-review.config.mjs", "PR");
    put(local, "starlight-pr-review.config.ts", "LOCAL");
    const c = resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "." })!;
    expect(c.sha256).toBe(sha("LOCAL"));
    expect(c.specifier).toBe(pathToFileURL(path.join(local, "starlight-pr-review.config.ts")).href);
    expect(c.origin).toBe("local");
  });
  it("accepts exactly the four listed names", () => {
    for (const n of REPO_CONFIG_NAMES) { const d = fs.mkdtempSync(path.join(tmp, "n-")); put(d, n); expect(resolveRepoConfig({ origin: "local", topLevel: d, wt, cache, site: "." })?.name).toBe(n); }
    expect(REPO_CONFIG_NAMES).toEqual(["starlight-pr-review.config.mjs", "starlight-pr-review.config.js", "starlight-pr-review.config.mts", "starlight-pr-review.config.ts"]);
  });
  it("ignores other names (cjs, cts, json, prefixed)", () => {
    for (const n of ["starlight-pr-review.config.cjs", "starlight-pr-review.config.cts", "starlight-pr-review.config.json", "x-starlight-pr-review.config.mjs", "pr-review.config.mjs"]) put(wt, n);
    expect(resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toBeNull();
  });
  it("refuses two candidate files", () => {
    put(wt, "starlight-pr-review.config.mjs"); put(wt, "starlight-pr-review.config.ts");
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toThrow(/Several/);
  });
  it("refuses a directory with a listed name", () => {
    fs.mkdirSync(path.join(wt, "starlight-pr-review.config.mjs"));
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toThrow(/not a regular file/);
  });
  itFileLink("refuses a symlink at the config path (PR origin)", () => {
    const secret = path.join(tmp, "secret.mjs"); fs.writeFileSync(secret, "export default {}");
    fs.symlinkSync(secret, path.join(wt, "starlight-pr-review.config.mjs"));
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "." })).toThrow(/symlink/);
  });
  itFileLink("refuses a symlink at the config path (local origin)", () => {
    const other = path.join(tmp, "other.mjs"); fs.writeFileSync(other, "export default {}");
    fs.symlinkSync(other, path.join(local, "starlight-pr-review.config.mjs"));
    expect(() => resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "." })).toThrow(/symlink/);
  });
  itLink("refuses a symlinked parent directory (PR and local origin)", () => {
    const real = path.join(tmp, "real"); put(real, "starlight-pr-review.config.mjs");
    for (const root of [wt, local]) fs.symlinkSync(real, path.join(root, "docs"), process.platform === "win32" ? "junction" : "dir");
    expect(() => resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "docs" })).toThrow(/symlink/);
    expect(() => resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "docs" })).toThrow(/symlink/);
  });
});

describe("printed hash line", () => {
  it("shows relative path, origin and the full sha256", () => {
    put(wt, "site/starlight-pr-review.config.mjs", "abc");
    const line = repoConfigLine(resolveRepoConfig({ origin: "pr", topLevel: local, wt, cache, site: "site" })!);
    expect(line).toBe(`repo config: site/starlight-pr-review.config.mjs (PR copy) sha256 ${sha("abc")}`);
    put(local, "starlight-pr-review.config.js", "abc");
    expect(repoConfigLine(resolveRepoConfig({ origin: "local", topLevel: local, wt, cache, site: "." })!)).toBe(`repo config: starlight-pr-review.config.js (local checkout copy) sha256 ${sha("abc")}`);
  });
});

const libUrl = pathToFileURL(path.resolve("src/cli/lib.mjs")).href;
describe("generated wrapper", () => {
  it("without a repo config it is the plain wrapper", () => {
    const src = reviewConfigSource("astro.config.mjs", "file:///i/index.js");
    expect(src).not.toContain("repoConfig");
    expect(src).toContain("prReview({ yieldToSite: true })");
  });
  it("imports and validates the repo config, with the guard forced last", () => {
    const src = reviewConfigSource("astro.config.mjs", "file:///i/index.js", "./starlight-pr-review.config.mjs", { libUrl, label: "docs/starlight-pr-review.config.mjs" });
    expect(src).toContain('import repoConfig from "./starlight-pr-review.config.mjs";');
    expect(src).toContain(`import { validateRepoConfig } from ${JSON.stringify(libUrl)};`);
    expect(src).toContain('{ ...validateRepoConfig(repoConfig, "docs/starlight-pr-review.config.mjs"), yieldToSite: true }');
    expect(src).toContain("prReview(reviewOptions)");
    expect(src).toContain('import base from "./astro.config.mjs";');
  });
  it("embeds a local file URL verbatim (JSON-escaped)", () => {
    const url = pathToFileURL("/a b/starlight-pr-review.config.ts").href;
    expect(reviewConfigSource("astro.config.mjs", "file:///i/index.js", url, { libUrl, label: "x" })).toContain(`import repoConfig from ${JSON.stringify(url)};`);
  });
  it("hands the validated adapter/sidebar to the integration; a config cannot disable the guard", async () => {
    const dir = fs.mkdtempSync(path.join(tmp, "w-"));
    fs.writeFileSync(path.join(dir, "astro.config.mjs"), "export default { integrations: [{ name: 'site' }] };");
    fs.writeFileSync(path.join(dir, "starlight-pr-review.config.mjs"), "export default { adapter: { labelCasing: { a: 'A' } }, sidebar: [1], yieldToSite: false };");
    fs.writeFileSync(path.join(dir, "integration.mjs"), "export default (o) => ({ name: 'pr-review', o });");
    fs.writeFileSync(path.join(dir, "astro.review.config.mjs"), reviewConfigSource("astro.config.mjs", pathToFileURL(path.join(dir, "integration.mjs")).href, "./starlight-pr-review.config.mjs", { libUrl, label: "starlight-pr-review.config.mjs" }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const mod = await import(pathToFileURL(path.join(dir, "astro.review.config.mjs")).href);
    expect(mod.default.integrations[1].o).toEqual({ adapter: { labelCasing: { a: "A" } }, sidebar: [1], yieldToSite: true });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('unknown option "yieldToSite"'));
    warn.mockRestore();
  });
});

describe("validateRepoConfig", () => {
  const L = "docs/starlight-pr-review.config.mjs";
  const warn = () => vi.fn();
  it("accepts a full, correct config", () => {
    const adapter = { sectionLabel: () => "x", labelCasing: { api: "API" }, previewUrl: "https://p/{pr}", theme: { accent: "red", font: "serif" }, client: "./c.ts" };
    expect(validateRepoConfig({ adapter, sidebar: [] }, L, warn())).toEqual({ adapter, sidebar: [] });
    expect(validateRepoConfig({ adapter: { previewUrl: () => undefined } }, L, warn())).toBeTruthy();
    expect(validateRepoConfig({}, L, warn())).toEqual({});
  });
  it.each([[null], [undefined], [42], ["str"], [[]], [() => ({})]])("rejects a non-object default export (%s)", (v) => {
    expect(() => validateRepoConfig(v, L, warn())).toThrow(new RegExp(`Invalid repo config ${L.replace(/\./g, "\\.")}: the default export must be a plain object`));
  });
  it.each([
    [{ adapter: 3 }, "adapter must be a plain object"],
    [{ adapter: "x" }, "adapter must be a plain object"],
    [{ adapter: [] }, "adapter must be a plain object"],
    [{ adapter: { sectionLabel: "no" } }, "adapter.sectionLabel must be a function"],
    [{ adapter: { labelCasing: "no" } }, "adapter.labelCasing must be a plain object of strings"],
    [{ adapter: { labelCasing: { api: 1 } } }, "adapter.labelCasing.api must be a string"],
    [{ adapter: { previewUrl: 5 } }, "adapter.previewUrl must be a string pattern or a function"],
    [{ adapter: { theme: "red" } }, "adapter.theme must be a plain object"],
    [{ adapter: { theme: { accent: 1 } } }, "adapter.theme.accent must be a string"],
    [{ adapter: { theme: { font: {} } } }, "adapter.theme.font must be a string"],
    [{ adapter: { client: {} } }, "adapter.client must be a non-empty string"],
    [{ adapter: { client: "" } }, "adapter.client must be a non-empty string"],
    [{ sidebar: "nav" }, "sidebar must be an array"],
    [{ sidebar: {} }, "sidebar must be an array"],
  ])("rejects %j", (cfg, msg) => {
    expect(() => validateRepoConfig(cfg, L, warn())).toThrow(`Invalid repo config ${L}: ${msg}`);
  });
  it("rejects class instances (config and adapter), accepts null-prototype objects", () => {
    class Cfg { adapter = {}; }
    class Ad { client = "./c.ts"; }
    expect(() => validateRepoConfig(new Cfg(), L, warn())).toThrow(`Invalid repo config ${L}: the default export must be a plain object`);
    expect(() => validateRepoConfig({ adapter: new Ad() }, L, warn())).toThrow(`Invalid repo config ${L}: adapter must be a plain object, got a class instance`);
    expect(() => validateRepoConfig({ adapter: { theme: new Map() } }, L, warn())).toThrow("adapter.theme must be a plain object");
    const np = Object.assign(Object.create(null), { adapter: Object.assign(Object.create(null), { client: "./c.ts", theme: Object.assign(Object.create(null), { accent: "red" }) }) });
    expect(validateRepoConfig(np, L, warn())).toEqual({ adapter: { client: "./c.ts", theme: { accent: "red" } } });
  });
  it("snapshots before validating: a getter that changes between reads cannot smuggle a different value", () => {
    let reads = 0;
    const adapter = { get client() { return ++reads === 1 ? "./ok.ts" : 42; } };
    const out = validateRepoConfig({ adapter }, L, warn()) as any;
    expect(out.adapter.client).toBe("./ok.ts");
    expect(reads).toBe(1);
    expect(out.adapter).not.toBe(adapter);
    let top = 0;
    const cfg = { get adapter() { return ++top === 1 ? { client: "./a.ts" } : "evil"; } };
    expect((validateRepoConfig(cfg, L, warn()) as any).adapter).toEqual({ client: "./a.ts" });
    expect(top).toBe(1);
  });
  it("keeps functions by reference and copies sidebar shallowly", () => {
    const sectionLabel = () => "x"; const sidebar = [{ label: "a" }];
    const out = validateRepoConfig({ adapter: { sectionLabel }, sidebar }, L, warn()) as any;
    expect(out.adapter.sectionLabel).toBe(sectionLabel);
    expect(out.sidebar).not.toBe(sidebar);
    expect(out.sidebar[0]).toBe(sidebar[0]);
  });
  it("sidebar from an Array subclass with a hostile Symbol.species still arrives as a real Array with the same items", () => {
    // @ts-expect-error deliberately incompatible species
    class Evil extends Array { static get [Symbol.species]() { return Object; } }
    const sidebar = Evil.from([{ label: "a" }, { label: "b" }]);
    const out = validateRepoConfig({ sidebar }, L, warn()) as any;
    expect(Array.isArray(out.sidebar)).toBe(true);
    expect(Object.getPrototypeOf(out.sidebar)).toBe(Array.prototype);
    expect(out.sidebar).toHaveLength(2);
    expect(out.sidebar[0]).toBe(sidebar[0]);
    expect(out.sidebar[1]).toBe(sidebar[1]);
  });
  it("describes bigint, symbols and circular values without throwing", () => {
    const circ: any = {}; circ.self = circ;
    expect(() => validateRepoConfig({ adapter: { client: 10n } }, L, warn())).toThrow(`Invalid repo config ${L}: adapter.client must be a non-empty string`);
    expect(() => validateRepoConfig({ adapter: { theme: { accent: Symbol("s") } } }, L, warn())).toThrow(`${L}: adapter.theme.accent must be a string, got a symbol`);
    expect(() => validateRepoConfig({ adapter: { previewUrl: circ } }, L, warn())).toThrow(`${L}: adapter.previewUrl must be a string pattern or a function, got an object`);
    expect(() => validateRepoConfig({ sidebar: circ }, L, warn())).toThrow(`${L}: sidebar must be an array, got an object`);
    expect(() => validateRepoConfig(10n, L, warn())).toThrow(`${L}: the default export must be a plain object`);
    expect(() => validateRepoConfig(Symbol("x"), L, warn())).toThrow(`${L}: the default export must be a plain object`);
    expect(() => validateRepoConfig(circ.self, L, warn())).not.toThrow(); // circular but valid shape: no keys of concern besides "self"
  });
  it("prints each warning once per process (reload-safe)", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const label = `dedupe-${Math.random()}.config.mjs`;
    validateRepoConfig({ oops: 1 }, label); validateRepoConfig({ oops: 1 }, label);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });
  it("warns (does not fail) on unknown keys at each level", () => {
    const w = vi.fn();
    validateRepoConfig({ adaptor: {}, adapter: { prviewUrl: "x", theme: { colour: "r" } } }, L, w);
    const msgs = w.mock.calls.map((c) => c[0]).join("\n");
    expect(msgs).toContain('unknown option "adaptor"');
    expect(msgs).toContain('unknown adapter option "prviewUrl"');
    expect(msgs).toContain('unknown adapter.theme option "colour"');
    expect(msgs).toContain(L);
  });
  it("the wrapper fails with the actionable error when the file's export is wrong", async () => {
    const dir = fs.mkdtempSync(path.join(tmp, "bad-"));
    fs.writeFileSync(path.join(dir, "astro.config.mjs"), "export default {};");
    fs.writeFileSync(path.join(dir, "starlight-pr-review.config.mjs"), "export default { adapter: { sectionLabel: 'x' } };");
    fs.writeFileSync(path.join(dir, "integration.mjs"), "export default () => ({ name: 'pr-review' });");
    fs.writeFileSync(path.join(dir, "astro.review.config.mjs"), reviewConfigSource("astro.config.mjs", pathToFileURL(path.join(dir, "integration.mjs")).href, "./starlight-pr-review.config.mjs", { libUrl, label: "docs/starlight-pr-review.config.mjs" }));
    await expect(import(pathToFileURL(path.join(dir, "astro.review.config.mjs")).href)).rejects.toThrow("docs/starlight-pr-review.config.mjs: adapter.sectionLabel must be a function");
  });
});

describe("real integration + registration guard", () => {
  afterEach(() => resetRegistrations());
  const mkConfig = (adapter: any) => {
    const dir = fs.mkdtempSync(path.join(tmp, "g-"));
    fs.writeFileSync(path.join(dir, "astro.config.mjs"), "export default {};");
    return { dir, repoOptions: validateRepoConfig({ adapter }, "starlight-pr-review.config.mjs") };
  };
  const setup = (integration: any, config: any) => {
    const calls = { toolbar: 0, vite: [] as any[] };
    const logs = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    integration.hooks["astro:config:setup"]({ command: "dev", config, logger: logs, addDevToolbarApp: () => { calls.toolbar++; }, injectScript: () => {}, updateConfig: (c: any) => calls.vite.push(c) });
    return { calls, logs };
  };
  it("site registers the plugin and a repo config supplies options: the site's adapter wins, the launcher's stays inert", () => {
    const root = pathToFileURL(path.resolve(tmp, "guard-site") + path.sep);
    const base: any = { root, srcDir: pathToFileURL(path.resolve(tmp, "guard-site/src") + path.sep), markdown: { processor: { name: "unified", options: { rehypePlugins: [] } } } };
    const siteAdapter = { client: "./site-client.ts", theme: { accent: "red" } };
    const { repoOptions } = mkConfig({ client: "./repo-client.ts", theme: { accent: "blue" } });
    const launcher = prReview({ ...repoOptions, yieldToSite: true });
    const site = prReview({ adapter: siteAdapter as any });
    const integrations: any[] = [];
    const config = { ...base, integrations };
    // Astro order: the launcher's wrapper appends its integration after the site's own
    integrations.push(site, launcher);
    const a = setup(site, config);
    const b = setup(launcher, config);
    expect(a.calls.toolbar).toBe(1);
    expect(b.calls.toolbar).toBe(0);
    const src = a.calls.vite.flatMap((c: any) => c.vite.plugins)[0].load("\0virtual:starlight-pr-review/client-adapter") as string;
    expect(src).toContain("site-client.ts");
    expect(src).not.toContain("repo-client.ts");
    expect(src).toContain("red");
    expect(b.calls.vite).toHaveLength(0);
    expect(b.logs.warn).toHaveBeenCalledWith(expect.stringContaining("second registration stays inert"));
  });
  it("no site registration: the launcher registers with the repo config's adapter", () => {
    const root = pathToFileURL(path.resolve(tmp, "guard-solo") + path.sep);
    const { repoOptions } = mkConfig({ client: "./repo-client.ts", theme: { accent: "blue" } });
    const launcher = prReview({ ...repoOptions, yieldToSite: true });
    const config: any = { root, srcDir: pathToFileURL(path.resolve(tmp, "guard-solo/src") + path.sep), integrations: [launcher], markdown: { processor: { name: "unified", options: { rehypePlugins: [] } } } };
    const r = setup(launcher, config);
    expect(r.calls.toolbar).toBe(1);
    expect(r.calls.vite.flatMap((c: any) => c.vite.plugins)[0].load("\0virtual:starlight-pr-review/client-adapter")).toContain("repo-client.ts");
  });
});

describe("TypeScript repo configs through Astro's real config loader", () => {
  const cases = [["ts"], ["mts"]] as const;
  for (const [ext] of cases) for (const origin of ["pr", "local"] as const) {
    it(`.${ext}, ${origin} origin: adapter arrives in the options`, async () => {
      const name = `starlight-pr-review.config.${ext}`;
      const site = fs.mkdtempSync(path.join(tmp, "ts-site-"));
      const other = fs.mkdtempSync(path.join(tmp, "ts-local-"));
      const body = `import type { PrReviewAdapter } from "starlight-pr-review";\nconst adapter: PrReviewAdapter = { client: "./c.ts", theme: { accent: "teal" }, previewUrl: (c) => "https://x/" + c.pr };\nexport default { adapter } satisfies { adapter: PrReviewAdapter };\n`.replace('import type { PrReviewAdapter } from "starlight-pr-review";\n', "type PrReviewAdapter = Record<string, unknown>;\n");
      fs.writeFileSync(path.join(site, "astro.config.mjs"), "export default { integrations: [] };");
      fs.writeFileSync(path.join(site, "integration.mjs"), "export default (o) => ({ name: 'pr-review', o });");
      const cfgFile = path.join(origin === "pr" ? site : other, name);
      fs.writeFileSync(cfgFile, body);
      const specifier = origin === "pr" ? `./${name}` : pathToFileURL(cfgFile).href;
      const configPath = path.join(site, "astro.review.config.mjs");
      fs.writeFileSync(configPath, reviewConfigSource("astro.config.mjs", pathToFileURL(path.join(site, "integration.mjs")).href, specifier, { libUrl, label: name }));
      const loaded: any = await loadConfigWithVite({ configPath, fs, root: site });
      const opts = loaded.integrations.find((i: any) => i.name === "pr-review").o;
      expect(opts.yieldToSite).toBe(true);
      expect(opts.adapter.client).toBe("./c.ts");
      expect(opts.adapter.theme).toEqual({ accent: "teal" });
      expect(typeof opts.adapter.previewUrl).toBe("function");
    }, 60_000);
  }
  it("loads with this package's real integration entry too", async () => {
    const site = fs.mkdtempSync(path.join(tmp, "ts-real-"));
    fs.writeFileSync(path.join(site, "astro.config.mjs"), "export default { integrations: [] };");
    fs.writeFileSync(path.join(site, "starlight-pr-review.config.ts"), "export default { adapter: { theme: { accent: 'teal' } as { accent: string } } };");
    const configPath = path.join(site, "astro.review.config.mjs");
    fs.writeFileSync(configPath, reviewConfigSource("astro.config.mjs", pathToFileURL(path.resolve("src/index.ts")).href, "./starlight-pr-review.config.ts", { libUrl, label: "starlight-pr-review.config.ts" }));
    const loaded: any = await loadConfigWithVite({ configPath, fs, root: site });
    expect(loaded.integrations.map((i: any) => i.name)).toContain("pr-review");
  }, 60_000);
});

describe("sensitive-change notice", () => {
  it("flags a changed repo config", () => expect(sensitiveChanges(["docs/starlight-pr-review.config.ts", "docs/readme.md"], "docs")).toEqual(["docs/starlight-pr-review.config.ts"]));
});
