// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "s".repeat(64);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function fresh() {
  vi.resetModules();
  return import("../src/client/api.js");
}

describe("client bootstrap", () => {
  beforeEach(() => {
    (window as any).__PR_REVIEW__ = { prefix: "/__pr-review" };
    localStorage.clear();
  });

  it("fetches the secret once, keeps it in memory and sends it as a header", async () => {
    const fetchMock = vi.fn(async (url: string) => (url.endsWith("/bootstrap") ? json(200, { secret: SECRET, prefix: "/__pr-review" }) : json(200, { ok: 1 })));
    vi.stubGlobal("fetch", fetchMock);
    const { api } = await fresh();
    await api.state(); // bound requests wait for the page's first state
    await api.classify("a.md", 1, 1);
    await api.source("a.md", 1, 1);
    const urls = fetchMock.mock.calls.map((c) => c[0]);
    expect(urls.filter((u) => String(u).endsWith("/bootstrap"))).toHaveLength(1);
    const call = (fetchMock.mock.calls as unknown as any[][]).find((c) => String(c[0]).includes("/classify"))!;
    expect(call[1].headers["x-pr-review-secret"]).toBe(SECRET);
    expect(JSON.stringify((window as any).__PR_REVIEW__)).not.toContain(SECRET);
  });

  it("under --host the bootstrap is 403 and status() reports the data-free disabled status", async () => {
    vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.endsWith("/bootstrap") ? json(403, { error: "disabled: non-loopback" }) : json(200, { enabled: false, reason: "non-loopback" }))));
    const { api } = await fresh();
    expect(await api.status()).toEqual({ enabled: false, reason: "non-loopback" });
    await expect(api.state()).rejects.toMatchObject({ status: 403 });
  });

  it("a failed bootstrap is not cached", async () => {
    const f = vi.fn().mockResolvedValueOnce(json(403, { error: "x" })).mockResolvedValue(json(200, { secret: SECRET }));
    vi.stubGlobal("fetch", f);
    const fresh2 = fresh();
    const { bootstrap } = await fresh2;
    const { api } = await fresh2;
    await expect(api.state()).rejects.toMatchObject({ status: 403 }); // the first state settles the binding (unbound), and the failed bootstrap is not cached
    await expect(bootstrap()).resolves.toMatchObject({ secret: SECRET });
  });
});
