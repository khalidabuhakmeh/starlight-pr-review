// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "s".repeat(64);
const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { "content-type": "application/json" } });
beforeEach(() => { (window as any).__PR_REVIEW__ = { prefix: "/__pr-review" }; localStorage.clear(); vi.resetModules(); });

describe("viewedKeepalive", () => {
  it("is a keepalive POST /viewed carrying the secret and the page's binding", async () => {
    const calls: { url: string; init: any }[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: any = {}) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/bootstrap")) return json({ secret: SECRET, prefix: "/__pr-review" });
      if (String(url).includes("/state")) return json({ binding: "o/r#5", repo: "o/r", pr: { number: 5 }, files: [], drafts: [] });
      return json({});
    }));
    const { api, viewedKeepalive } = await import("../src/client/api.js");
    expect(viewedKeepalive({ paths: ["a"], viewed: true })).toBe(false); // not bootstrapped / unbound: nothing is sent
    await api.state();
    calls.length = 0;
    expect(viewedKeepalive({ paths: ["a"], viewed: true })).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/__pr-review/viewed");
    expect(calls[0]!.init.keepalive).toBe(true);
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.init.headers["x-pr-review-binding"]).toBe("o/r#5");
    expect(calls[0]!.init.headers["x-pr-review-secret"]).toBe(SECRET);
    expect(JSON.parse(calls[0]!.init.body)).toEqual({ paths: ["a"], viewed: true });
  });
});
