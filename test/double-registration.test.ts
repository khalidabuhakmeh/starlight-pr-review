import { afterEach, describe, expect, it, vi } from "vitest";
import path from "node:path";
import { pathToFileURL } from "node:url";
import prReview, { starlightPrReview } from "../src/index.js";
import { resetRegistrations } from "../src/internal.js";

/** Runs the setup hooks the way Astro does: one shared, growing integration list; addIntegration pushes onto it. */
function runSite(build: (add: (i: any) => void) => any[], adapters: Record<string, unknown> = {}) {
  const integrations: any[] = [];
  const logs = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const calls = { toolbar: 0, inject: 0, vite: [] as any[] };
  const root = pathToFileURL(path.resolve("/tmp/guard-site") + path.sep);
  const config: any = { root, srcDir: pathToFileURL(path.resolve("/tmp/guard-site/src") + path.sep), integrations, markdown: { processor: { name: "unified", options: { rehypePlugins: [] } } } };
  const add = (i: any) => integrations.push(i);
  for (const i of build(add)) integrations.push(i);
  const owners: any[] = [];
  for (let n = 0; n < integrations.length; n++) {
    const i = integrations[n];
    if (i.name === "starlight-host") {
      i.hooks["astro:config:setup"]({ addIntegration: add });
      continue;
    }
    if (i.name !== "pr-review") continue;
    const before = calls.toolbar;
    i.hooks["astro:config:setup"]({
      command: "dev", config, logger: logs,
      addDevToolbarApp: () => { calls.toolbar++; },
      injectScript: () => { calls.inject++; },
      updateConfig: (c: any) => calls.vite.push(c),
    });
    if (calls.toolbar > before) owners.push(i);
  }
  return { logs, calls, integrations, adapters };
}

/** A stand-in for Starlight: its own integration whose setup runs the plugin's config:setup hook. */
function starlightHost(opts?: any) {
  return {
    name: "starlight-host",
    hooks: {
      "astro:config:setup": ({ addIntegration }: any) => {
        (starlightPrReview(opts).hooks["config:setup"] as any)({ config: {}, addIntegration });
      },
    },
  };
}

const siteAdapter = { client: "./site-client.ts", theme: { accent: "red" } } as any;
const loadedModule = (calls: any) => {
  const plugin = calls.vite.flatMap((c: any) => c.vite.plugins)[0];
  return plugin.load("\0virtual:starlight-pr-review/client-adapter") as string;
};

describe("double registration guard", () => {
  afterEach(() => resetRegistrations());

  it("Astro 7 passes copies of the integrations: the launcher alone still activates", () => {
    const own = prReview({ yieldToSite: true });
    const copy = { name: own.name, hooks: { ...own.hooks } }; // a copy, not the same object
    const calls = { toolbar: 0 };
    const logs = { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const root = pathToFileURL(path.resolve("/tmp/guard-copy") + path.sep);
    const config: any = { root, srcDir: pathToFileURL(path.resolve("/tmp/guard-copy/src") + path.sep), integrations: [copy], markdown: { processor: { name: "unified", options: { rehypePlugins: [] } } } };
    (own.hooks["astro:config:setup"] as any)({ command: "dev", config, logger: logs, addDevToolbarApp: () => { calls.toolbar++; }, injectScript: () => {}, updateConfig: () => {} });
    expect(calls.toolbar).toBe(1);
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it("single registration activates and does not warn", () => {
    const r = runSite(() => [starlightHost({ adapter: siteAdapter })]);
    expect(r.calls.toolbar).toBe(1);
    expect(r.logs.warn).not.toHaveBeenCalled();
  });

  it("site via Starlight, launcher appended: the site wins and the launcher warns once", () => {
    const r = runSite(() => [starlightHost({ adapter: siteAdapter }), prReview({ yieldToSite: true })]);
    expect(r.calls.toolbar).toBe(1);
    expect(r.calls.vite).toHaveLength(1);
    expect(r.logs.warn).toHaveBeenCalledTimes(1);
    expect(loadedModule(r.calls)).toContain("site-client.ts");
    expect(loadedModule(r.calls)).toContain('"accent":"red"');
  });

  it("launcher first, site via Starlight afterwards: the site still wins", () => {
    const r = runSite(() => [prReview({ yieldToSite: true }), starlightHost({ adapter: siteAdapter })]);
    expect(r.logs.warn).toHaveBeenCalledTimes(1);
    expect(r.calls.toolbar).toBe(1); // toolbar app is not registered twice
    expect(loadedModule(r.calls)).toContain("site-client.ts");
  });

  it("raw site integration and launcher, either order", () => {
    for (const order of [0, 1]) {
      resetRegistrations();
      const site = prReview({ adapter: siteAdapter });
      const launcher = prReview({ yieldToSite: true });
      const r = runSite(() => (order ? [launcher, site] : [site, launcher]));
      expect(r.logs.warn).toHaveBeenCalledTimes(1);
      expect(loadedModule(r.calls)).toContain("site-client.ts");
    }
  });

  it("two site registrations: the first wins, the second warns once", () => {
    const r = runSite(() => [prReview({ adapter: siteAdapter }), prReview({ adapter: { client: "./other.ts" } })]);
    expect(r.calls.toolbar).toBe(1);
    expect(r.logs.warn).toHaveBeenCalledTimes(1);
    expect(loadedModule(r.calls)).toContain("site-client.ts");
  });

  it("a launcher alone activates normally", () => {
    const r = runSite(() => [prReview({ yieldToSite: true })]);
    expect(r.calls.toolbar).toBe(1);
    expect(r.logs.warn).not.toHaveBeenCalled();
  });

  it("the losing instance serves no API or middleware", () => {
    const loser = prReview({ yieldToSite: true });
    runSite(() => [prReview({ adapter: siteAdapter }), loser]);
    const use = vi.fn();
    (loser.hooks["astro:server:setup"] as any)({ server: { middlewares: { use }, config: { root: "/tmp/guard-site" } }, logger: { error: vi.fn() } });
    expect(use).not.toHaveBeenCalled();
  });
});
