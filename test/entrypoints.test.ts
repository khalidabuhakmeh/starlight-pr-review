import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import prReview, { starlightPrReview } from "../src/index.js";
import { clientAdapterModuleSource, computeContentPrefix, shortPathWarning } from "../src/internal.js";

describe("entrypoints", () => {
  const ctx = (srcDir: string, command = "dev") => {
    const c: any = {
      command,
      addDevToolbarApp: vi.fn(),
      injectScript: vi.fn(),
      updateConfig: vi.fn(),
      logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
      config: { root: pathToFileURL(resolve(srcDir) + sep), srcDir: pathToFileURL(resolve(srcDir, "src") + sep), markdown: { processor: { name: "unified", options: { rehypePlugins: [] } } } },
    };
    return c;
  };
  afterEach(() => vi.unstubAllEnvs());

  it("computeContentPrefix is relative to the git root, for a root site and a nested one", () => {
    const top = realpathSync(mkdtempSync(join(tmpdir(), "prr-prefix-")));
    execFileSync("git", ["init", "-q"], { cwd: top });
    mkdirSync(join(top, "examples/site/src/content/docs"), { recursive: true });
    mkdirSync(join(top, "src/content/docs"), { recursive: true });
    expect(computeContentPrefix(join(top, "src"), top)).toBe("src/content/docs/");
    expect(computeContentPrefix(join(top, "examples/site/src"), join(top, "examples/site"))).toBe("examples/site/src/content/docs/");
    expect(computeContentPrefix(join(top, "examples/site/src"), top, top)).toBe("examples/site/src/content/docs/");
  }, 20_000); // spawns git (init plus two rev-parse); slow on Windows, but bounded

  it("adds the package root to vite.server.fs.allow in dev, keeping the workspace root and user entries", () => {
    const c = ctx("/tmp/site");
    c.config.vite = { server: { fs: { allow: ["/custom"] } } };
    (prReview().hooks["astro:config:setup"] as any)(c);
    const allow: string[] = c.updateConfig.mock.calls[0][0].vite.server.fs.allow;
    expect(allow).toContain("/custom");
    expect(allow.some((p) => p.replace(/\\/g, "/").replace(/\/$/, "") === fileURLToPath(new URL("../", import.meta.url)).replace(/\\/g, "/").replace(/\/$/, ""))).toBe(true);
    const d = ctx("/tmp/site");
    (prReview().hooks["astro:config:setup"] as any)(d);
    expect(d.updateConfig.mock.calls[0][0].vite.server.fs.allow.length).toBe(2); // workspace root + package root
  });

  it("prReview({ adapter }) registers a virtual client-adapter module with the site module and theme (dev only)", () => {
    const c = ctx("/tmp/site");
    (prReview({ adapter: { client: "./pr.client.ts", theme: { accent: "teal" } } }).hooks["astro:config:setup"] as any)(c);
    expect(c.updateConfig).toHaveBeenCalledOnce();
    const plugin = c.updateConfig.mock.calls[0][0].vite.plugins[0];
    const id = plugin.resolveId("virtual:starlight-pr-review/client-adapter");
    expect(id).toBe("\0virtual:starlight-pr-review/client-adapter");
    expect(plugin.resolveId("other")).toBeUndefined();
    const code = plugin.load(id);
    expect(code).toContain(`import site from ${JSON.stringify(resolve("/tmp/site/pr.client.ts").replace(/\\/g, "/"))}`);
    expect(code).toContain('"accent":"teal"');
    expect(c.injectScript.mock.calls.some((x: any[]) => String(x[1]).includes("client/main.ts"))).toBe(true);
    const b = ctx("/tmp/site", "build");
    (prReview().hooks["astro:config:setup"] as any)(b);
    expect(b.updateConfig).not.toHaveBeenCalled();
    vi.stubEnv("PR_REVIEW", "0");
    const off = ctx("/tmp/site");
    (prReview().hooks["astro:config:setup"] as any)(off);
    expect(off.updateConfig).not.toHaveBeenCalled();
  });
  it("without a client module the virtual module exports an empty site adapter; bare specifiers are kept", () => {
    expect(clientAdapterModuleSource(undefined, {})).toContain("const site = {}");
    const c = ctx("/tmp/site");
    (prReview({ adapter: { client: "my-pkg/client" } }).hooks["astro:config:setup"] as any)(c);
    expect(c.updateConfig.mock.calls[0][0].vite.plugins[0].load("\0virtual:starlight-pr-review/client-adapter")).toContain('from "my-pkg/client"');
  });
  it("starlightPrReview() is a Starlight plugin that adds the integration with the sidebar", () => {
    const addIntegration = vi.fn();
    const sidebar = [{ label: "Guides", items: [{ autogenerate: { directory: "guides" } }] }];
    const p = starlightPrReview({ adapter: { labelCasing: { x: "X" } } });
    expect(p.name).toBe("starlight-pr-review");
    p.hooks["config:setup"]({ config: { sidebar }, addIntegration });
    expect(addIntegration).toHaveBeenCalledOnce();
    expect(addIntegration.mock.calls[0][0].name).toBe("pr-review");
  });
});

describe("shortPathWarning", () => {
  it("warns on Windows when the root is a short (8.3) path that differs from its long form", () => {
    const w = shortPathWarning("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\site\\", "win32", () => "C:\\Users\\runneradmin\\AppData\\Local\\Temp\\site");
    expect(w).toMatch(/8\.3 short path/);
    expect(w).toContain("runneradmin");
  });
  it("is silent for matching paths (case-insensitive), other platforms, and unreadable roots", () => {
    expect(shortPathWarning("c:\\Site", "win32", () => "C:\\site")).toBeUndefined();
    expect(shortPathWarning("/a/b", "linux", () => "/x")).toBeUndefined();
    expect(shortPathWarning("C:\\gone", "win32", () => { throw new Error("ENOENT"); })).toBeUndefined();
  });
});
