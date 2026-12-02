import { afterEach, describe, expect, it, vi } from "vitest";
import prReview from "../src/index.js";
import path from "node:path";
import { pathToFileURL } from "node:url";

function run(command: string) {
  const rehypePlugins: unknown[] = [];
  const ctx: any = {
    command,
    addDevToolbarApp: vi.fn(),
    injectScript: vi.fn(),
    updateConfig: vi.fn(),
    logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    config: { root: pathToFileURL(path.resolve("/tmp/site") + path.sep), srcDir: pathToFileURL(path.resolve("/tmp/site/src") + path.sep), markdown: { processor: { name: "unified", options: { rehypePlugins } } } },
  };
  (prReview().hooks["astro:config:setup"] as any)(ctx);
  return { ctx, rehypePlugins };
}

function expectNoop({ ctx, rehypePlugins }: ReturnType<typeof run>) {
  expect(ctx.addDevToolbarApp).not.toHaveBeenCalled();
  expect(ctx.injectScript).not.toHaveBeenCalled();
  expect(ctx.updateConfig).not.toHaveBeenCalled();
  expect(ctx.logger.info).not.toHaveBeenCalled();
  expect(rehypePlugins).toHaveLength(0);
}

describe("prReview integration", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("does nothing for build", () => expectNoop(run("build")));

  it("does nothing in dev when PR_REVIEW=0", () => {
    vi.stubEnv("PR_REVIEW", "0");
    expectNoop(run("dev"));
  });

  it("registers the toolbar app in dev", () => {
    const { ctx } = run("dev");
    expect(ctx.addDevToolbarApp).toHaveBeenCalledOnce();
    expect(ctx.logger.info).toHaveBeenCalledOnce();
  });
});
