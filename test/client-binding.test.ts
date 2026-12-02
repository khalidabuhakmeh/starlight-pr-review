// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "s".repeat(64);
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const flush = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0)); };
const stateBody = (binding = "o/r#5") => ({ binding, repo: "o/r", pr: { number: 5 }, files: [], drafts: [] });
const reload = (pr: number | null) => json(409, { error: "reload", details: { code: "reload-required", pr } });

async function fresh() {
  vi.resetModules();
  const api = await import("../src/client/api.js");
  const diff = await import("../src/client/diff-view.js");
  const blob = await import("../src/client/blob-preview.js");
  return { ...api, defaultDiffApi: diff.defaultDiffApi, defaultBlobApi: blob.defaultBlobApi };
}
/** fetch mock: /bootstrap, a controllable /state, and a handler for the rest. */
function server(other: (url: string, init: any) => Response | Promise<Response>) {
  let release!: (r: Response) => void;
  const statePending = new Promise<Response>((r) => (release = r));
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const f = vi.fn(async (url: string, init: any = {}) => {
    calls.push({ url: String(url), headers: init.headers ?? {} });
    if (String(url).endsWith("/bootstrap")) return json(200, { secret: SECRET, prefix: "/__pr-review" });
    if (String(url).includes("/state")) return statePending;
    return other(String(url), init);
  });
  vi.stubGlobal("fetch", f);
  return { calls, release, f, ofKind: (k: string) => calls.filter((c) => c.url.includes(k)) };
}

describe("a page's bound requests wait for its binding", () => {
  beforeEach(() => {
    (window as any).__PR_REVIEW__ = { prefix: "/__pr-review" };
    localStorage.clear();
  });

  it("a diff prefetch fired from cached state before /state arrives is deferred, then sent with the binding", async () => {
    const s = server(() => json(200, { hunks: [] }));
    const { api, bootstrap, defaultDiffApi } = await fresh();
    const seen = vi.fn();
    api.onReloadRequired(seen);
    const statePromise = api.state();
    const prefetch = defaultDiffApi(bootstrap).diff("a.md");
    await flush();
    expect(s.ofKind("/diff")).toHaveLength(0); // nothing went out bare
    s.release(json(200, stateBody()));
    await statePromise;
    await prefetch;
    const sent = s.ofKind("/diff");
    expect(sent).toHaveLength(1);
    expect(sent[0]!.headers["x-pr-review-binding"]).toBe("o/r#5");
    expect(seen).not.toHaveBeenCalled();
  });

  it("the same holds for a prefetch made before api.state() was even called, and for blob and call() requests", async () => {
    const s = server((url) => (url.includes("/blob") ? new Response(new Uint8Array([1]), { status: 200, headers: { "content-type": "image/png" } }) : json(200, { ok: 1 })));
    const { api, bootstrap, defaultDiffApi, defaultBlobApi } = await fresh();
    const early = [defaultDiffApi(bootstrap).diff("a.md"), defaultBlobApi(bootstrap).blob("a.png", "head"), api.classify("a.md", 1, 1)];
    await flush();
    expect([...s.ofKind("/diff"), ...s.ofKind("/blob"), ...s.ofKind("/classify")]).toHaveLength(0);
    const st = api.state();
    s.release(json(200, stateBody()));
    await st;
    await Promise.all(early);
    for (const k of ["/diff", "/blob", "/classify"]) expect(s.ofKind(k)[0]!.headers["x-pr-review-binding"], k).toBe("o/r#5");
  });

  it("a 409 that names the page's own PR does not show the Reload notice", async () => {
    const s = server(() => reload(5));
    const { api, bootstrap, defaultDiffApi } = await fresh();
    const seen = vi.fn();
    api.onReloadRequired(seen);
    const st = api.state();
    s.release(json(200, stateBody()));
    await st;
    await expect(api.classify("a.md", 1, 1)).rejects.toMatchObject({ status: 409 });
    await expect(defaultDiffApi(bootstrap).diff("a.md")).rejects.toMatchObject({ status: 409 });
    expect(seen).not.toHaveBeenCalled();
  });

  it("a real mismatch still shows it (api calls, diff and blob)", async () => {
    const s = server((url) => (url.includes("/blob") ? reload(9) : reload(9)));
    const { api, bootstrap, defaultDiffApi, defaultBlobApi } = await fresh();
    const seen = vi.fn();
    api.onReloadRequired(seen);
    const st = api.state();
    s.release(json(200, stateBody()));
    await st;
    await expect(api.classify("a.md", 1, 1)).rejects.toBeTruthy();
    expect(seen).toHaveBeenCalledWith(9);
    seen.mockClear();
    await expect(defaultDiffApi(bootstrap).diff("a.md")).rejects.toBeTruthy();
    await expect(defaultBlobApi(bootstrap).blob("a.png", "head")).rejects.toBeTruthy();
    expect(seen).toHaveBeenCalledTimes(2);
    expect(seen).toHaveBeenLastCalledWith(9);
  });

  it("no PR any more (pr null) is also a mismatch", async () => {
    const s = server(() => reload(null));
    const { api } = await fresh();
    const seen = vi.fn();
    api.onReloadRequired(seen);
    const st = api.state();
    s.release(json(200, stateBody()));
    await st;
    await api.classify("a.md", 1, 1).catch(() => undefined);
    expect(seen).toHaveBeenCalledWith(null);
  });

  it("an unbound 409 never shows the notice (the first state failed, so the page has no binding)", async () => {
    const s = server(() => reload(9));
    const { api } = await fresh();
    const seen = vi.fn();
    api.onReloadRequired(seen);
    const st = api.state().catch((e) => e);
    s.release(json(422, { error: "no pr", details: { code: "no-pr" } }));
    await st;
    await api.classify("a.md", 1, 1).catch(() => undefined); // goes out unbound: nothing was waiting for a binding that never comes
    expect(seen).not.toHaveBeenCalled();
    expect(s.ofKind("/classify")[0]!.headers["x-pr-review-binding"]).toBeUndefined();
  });

  it("a request that left unbound and got 409 once the page has its binding waits and retries once, silently", async () => {
    let n = 0;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r)); // the server answers the bare request only after the state has bound the page
    const s = server(async (url) => {
      if (url.includes("/redetect")) {
        if (++n === 1) {
          await gate;
          return reload(5);
        }
        return json(200, stateBody());
      }
      return json(200, {});
    });
    const { api } = await fresh();
    const seen = vi.fn();
    api.onReloadRequired(seen);
    const red = api.redetect(); // may go out unbound (the Retry path)
    await flush();
    const st = api.state();
    s.release(json(200, stateBody()));
    await st;
    open();
    await red;
    const sent = s.ofKind("/redetect");
    expect(sent).toHaveLength(2);
    expect(sent[0]!.headers["x-pr-review-binding"]).toBeUndefined();
    expect(sent[1]!.headers["x-pr-review-binding"]).toBe("o/r#5");
    expect(seen).not.toHaveBeenCalled();
  });
});
