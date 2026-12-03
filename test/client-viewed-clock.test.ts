// @vitest-environment jsdom
// A clock that moves back must never silently lose a Viewed intent, and a `superseded` answer is never a confirmation.
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerApi } from "../src/server/api.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";
import type { ApiState, ViewedResponse } from "../src/shared/api.js";

const HEAD = "a".repeat(40);
const holder: { call?: (b: any) => Promise<ViewedResponse> } = {};
vi.mock("../src/client/api.js", () => ({ api: { viewed: (b: any) => holder.call!(b) }, viewedKeepalive: () => false, isMock: () => false }));
const { ViewedStore } = await import("../src/client/viewed.js");

const T = 1_900_000_000_000;
const names = ["src/content/docs/a.md", "src/content/docs/b.md"];
let now: ReturnType<typeof vi.spyOn>;
const clock = (ms: number) => now.mockReturnValue(T + ms);

function setup() {
  const files = names.map((filename, i) => ({ filename, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: `@@ -1,2 +1,2 @@\n ctx\n-o${i}\n+n${i}` }));
  const deps: any = {
    repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" }, viewer: "me", dryRun: false, files, index: new HunkIndex(files as any),
    store: new StateStore({ root: realpathSync(mkdtempSync(join(tmpdir(), "prr-clock-"))), repo: "o/r", pr: 1 }),
    drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
    client: { setFilesViewed: vi.fn(async () => ({ failed: new Map() })), listViewedStates: vi.fn(async () => new Map()) }, viewedStates: new Map(), readSource: async () => "",
  };
  const routes = new Map<string, any>();
  registerApi({ route: (m: string, p: string, h: any) => routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) } as any, { root: realpathSync(mkdtempSync(join(tmpdir(), "prr-clockr-"))), contentPrefix: "src/content/docs/", loadDeps: async () => deps });
  const bodies: any[] = [];
  holder.call = async (b) => {
    bodies.push(b);
    return (await routes.get("POST /viewed")({ method: "POST", path: "/viewed", query: new URLSearchParams(), body: b })).body;
  };
  const state = { binding: "o/r#1", pr: { headRefOid: HEAD }, files: names.map((p) => ({ path: p, isPage: true, url: "/", status: "modified", hunks: [{ index: 0, fingerprint: deps.index.get(p).hunks[0].fingerprint, viewed: false }], viewed: false, githubViewed: null })), progress: { viewed: 0, total: 2 }, drafts: [] } as unknown as ApiState;
  const store = new ViewedStore(() => state, () => null);
  const errors: string[] = [];
  const lost: string[][] = [];
  store.onError = (m) => errors.push(m);
  store.onSuperseded = (p) => lost.push(p);
  const server = (i: number) => deps.store.read().viewedChanges[deps.index.get(names[i]!).hunks[0].fingerprint] !== undefined;
  return { deps, store, state, bodies, errors, lost, server };
}
const queue = () => JSON.parse(sessionStorage.getItem("pr-review:viewed-queue") ?? "null");

beforeEach(() => { sessionStorage.clear(); now = vi.spyOn(Date, "now"); clock(0); });
afterEach(() => now.mockRestore());

describe("clock rollback", () => {
  for (const [label, back] of [["3 s", 3_000], ["45 s", 45_000], ["5 min", 300_000]] as const) {
    it(`${label} between two intents: the later user action wins, nothing is lost silently`, async () => {
      const t = setup();
      clock(back);
      expect(await t.store.set({ paths: [names[0]!], viewed: true })).toBe(true);
      expect(t.server(0)).toBe(true);
      clock(0); // the clock moves back
      expect(await t.store.set({ paths: [names[0]!], viewed: false })).toBe(true);
      expect(t.server(0)).toBe(false); // the later action is the one that stuck
      expect(t.lost).toEqual([]);
      expect(t.errors).toEqual([]);
      expect(t.state.files[0]!.hunks[0]!.viewed).toBe(false);
      expect(queue()).toBeNull();
    });
  }
  it("keys within the tab keep growing across a small rollback, and are re-based on the clock after a big one", async () => {
    const t = setup();
    clock(10_000);
    await t.store.set({ paths: [names[0]!], viewed: true });
    const k1 = Object.values(t.bodies.at(-1).ords)[0] as number;
    clock(8_000); // 2 s back
    await t.store.set({ paths: [names[0]!], viewed: false });
    const k2 = Object.values(t.bodies.at(-1).ords)[0] as number;
    expect(k2).toBeGreaterThan(k1);
    clock(0); // now 8 s behind the last key: a real rollback
    await t.store.set({ paths: [names[0]!], viewed: true });
    const k3 = Object.values(t.bodies.at(-1).ords)[0] as number;
    expect(k3).toBe(T);
    expect(t.server(0)).toBe(true);
  });
});

describe("a superseded answer is not a confirmation", () => {
  it("the page is told, the entry leaves the queue, and it is never re-sent", async () => {
    const t = setup();
    const fp = t.deps.index.get(names[0]!).hunks[0].fingerprint;
    clock(0);
    await holder.call!({ fingerprints: [fp], viewed: false, ords: { [`f:${fp}`]: T + 2_000 } }); // another page's intent, applied: the newest word for this change (2 s ahead is within the allowance)
    t.bodies.length = 0;
    const ok = await t.store.set({ fingerprints: [fp], viewed: true }); // this page's key (clock T) is older than T+2000
    expect(ok).toBe(false);
    expect(t.lost).toEqual([[names[0]]]);
    expect(t.bodies).toHaveLength(1); // sent once, never looped
    expect(queue()).toBeNull();
    expect(t.server(0)).toBe(false); // the server's real state: the older intent did not stick
  });
  it("a superseded answer does not remove a still-newest intent that is queued or in flight", async () => {
    const t = setup();
    const fp = t.deps.index.get(names[0]!).hunks[0].fingerprint;
    clock(0);
    await holder.call!({ fingerprints: [fp], viewed: false, ords: { [`f:${fp}`]: T + 2_000 } });
    t.bodies.length = 0;
    // hold the first request so a newer local intent is made while it is in flight
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const inner = holder.call!;
    holder.call = async (b) => { await gate; return inner(b); };
    const first = t.store.set({ fingerprints: [fp], viewed: true }); // key (clock T) < T+2000: will be reported superseded
    clock(10_000);
    const second = t.store.set({ fingerprints: [fp], viewed: false }); // newer intent (key T+10000), queued behind it
    release();
    expect(await first).toBe(true); // not reported as lost: a newer intent for it exists
    expect(await second).toBe(true);
    expect(t.lost).toEqual([]);
    expect(t.server(0)).toBe(false);
    expect(t.bodies.length).toBeLessThanOrEqual(2);
    expect(queue()).toBeNull();
  });
});
