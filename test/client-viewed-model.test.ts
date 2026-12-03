// @vitest-environment jsdom
// Seeded model test: the real ViewedStore against the real POST /viewed (+ /viewed/status) routes, with a hostile network and other writers.
// INVARIANT, after the queue drains, for every unit, scoped to the user's LATEST action on it:
//   the value the page shows equals the server's value, OR
//   a visible notice (conflict / "not saved" / "unsure") fired AFTER that latest action had been issued (a notice about an earlier action
//   never excuses a later one: acting on the unit again, or reloading / navigating, resets the exemption), OR
//   another writer wrote the unit after that latest action AND the page shows a value it legitimately knew: what the user last did, or what
//   it last saw from the server (a reload / navigation / notice reload). Anything else is a silent mismatch.
// Also: the durable queue is empty and the number of requests is bounded (no resend loops).
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { registerApi } from "../src/server/api.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";
import type { ApiState, ViewedResponse } from "../src/shared/api.js";

const HEAD = "a".repeat(40);
const net: { call?: (b: any) => Promise<ViewedResponse>; status?: (b: any) => Promise<any>; state?: () => Promise<ApiState>; keepalive?: (b: any, onFail?: () => void) => boolean } = {};
vi.mock("../src/client/api.js", () => ({
  api: { viewed: (b: any) => net.call!(b), viewedStatus: (b: any) => net.status!(b), state: () => net.state!() },
  viewedKeepalive: (b: any, f?: () => void) => net.keepalive!(b, f),
  isMock: () => false,
}));
const { ViewedStore } = await import("../src/client/viewed.js");

const names = ["src/content/docs/a.md", "src/content/docs/b.md"];
const QUEUE = "pr-review:viewed-queue";
const SEEDS = Number(process.env.MODEL_SEEDS) || 400;
const BASE_SEED = Number(process.env.MODEL_BASE_SEED) || 20261204;

/** mulberry32: a tiny seeded PRNG */
const prng = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
/** Lets every promise-only continuation run (the server, the store and the fake network use no timers). */
const barrier = async () => { for (let i = 0; i < 3; i++) await new Promise<void>((r) => setImmediate(r)); };

let postLog: ((b: any, r: ViewedResponse) => void) | undefined;
function server() {
  const files = names.map((filename, i) => ({ filename, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: `@@ -1,2 +1,2 @@\n ctx\n-o${i}\n+n${i}` }));
  const deps: any = {
    repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" }, viewer: "me", dryRun: false, files, index: new HunkIndex(files as any),
    store: new StateStore({ root: realpathSync(mkdtempSync(join(tmpdir(), "prr-model-"))), repo: "o/r", pr: 1 }),
    drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
    client: { setFilesViewed: async () => ({ failed: new Map() }), listViewedStates: async () => new Map() }, viewedStates: new Map(), readSource: async () => "",
  };
  const routes = new Map<string, any>();
  registerApi({ route: (m: string, p: string, h: any) => routes.set(`${m} ${p}`, h), status: () => ({ enabled: true }) } as any, { root: realpathSync(mkdtempSync(join(tmpdir(), "prr-modelr-"))), contentPrefix: "src/content/docs/", loadDeps: async () => deps });
  const call = async (route: string, body?: unknown) => (await routes.get(route)({ method: route.split(" ")[0], path: route.split(" ")[1], query: new URLSearchParams(), body })).body;
  const loadState = async (): Promise<ApiState> => {
    const st = (await call("GET /state")) as ApiState;
    return JSON.parse(JSON.stringify({ ...st, files: st.files.map((f) => ({ ...f, isPage: true, url: `/${f.path}/` })) }));
  };
  const unitOf = (i: number) => `f:${deps.index.get(names[i]!).hunks[0].fingerprint}`;
  const onServer = (i: number) => deps.store.read().viewedChanges[deps.index.get(names[i]!).hunks[0].fingerprint] !== undefined;
  const post = async (b: any) => {
    const r = (await call("POST /viewed", b)) as ViewedResponse;
    postLog?.(b, r);
    return r;
  };
  return { post, status: (b: any) => call("POST /viewed/status", b), loadState, unitOf, onServer };
}

interface Parked { b: any; run: () => Promise<ViewedResponse>; resolve: (r: ViewedResponse) => void; reject: (e: unknown) => void; lose: boolean }

async function scenario(seed: number): Promise<void> {
  const rnd = prng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  const log: string[] = [];
  const note = (m: string) => log.push(m);
  sessionStorage.clear();
  const srv = server();
  let requests = 0;
  const parked: Parked[] = [];
  const parkedKA: Array<() => Promise<unknown>> = [];
  const setPromises = new Set<Promise<unknown>>();

  postLog = (b, r) => note(`     server: ${b.viewed ? "mark" : "unmark"} ${Object.entries(b.cas ?? {}).map(([u, c]: any) => `${u.slice(2, 6)}:${c.id.slice(0, 4)}@${c.base}${c.supersedes ? `<${c.supersedes.slice(0, 4)}` : ""}`).join(",")} -> ${r.files.map((f) => `${f.path.slice(-4)}:${f.conflict ? "CONFLICT" : f.cancelled ? "CANCELLED" : "ok"}`).join(",")} v=${JSON.stringify(Object.values(r.versions ?? {}))}`);
  net.state = () => srv.loadState();
  net.status = (b) => srv.status(b);
  net.call = (b) => {
    requests++;
    const mode = rnd();
    const label = Object.values(b.cas ?? {}).map((c: any) => `${c.id.slice(0, 4)}@${c.base}${c.supersedes ? `<${c.supersedes.slice(0, 4)}` : ""}`).join(",");
    if (mode < 0.4) { note(`  net: request ${b.viewed ? "mark" : "unmark"} [${label}] delivered`); return srv.post(b); }
    if (mode < 0.55) { note(`  net: request ${b.viewed ? "mark" : "unmark"} [${label}] answer LOST (applied)`); return srv.post(b).then(() => { throw { status: 0, error: "network" }; }); }
    if (mode < 0.65) { note(`  net: request ${b.viewed ? "mark" : "unmark"} [${label}] LOST (not applied)`); return Promise.reject({ status: 0, error: "network" }); }
    note(`  net: request ${b.viewed ? "mark" : "unmark"} [${label}] DELAYED`);
    return new Promise<ViewedResponse>((resolve, reject) => parked.push({ b, run: () => srv.post(b), resolve, reject, lose: rnd() < 0.3 }));
  };
  net.keepalive = (b) => {
    const mode = rnd();
    if (mode < 0.25) { note("  keepalive: not sent"); return false; }
    if (mode < 0.45) { note("  keepalive: sent, lost"); return true; }
    note("  keepalive: sent (delivery pending)");
    parkedKA.push(() => srv.post(b));
    return true;
  };

  // per unit: how many times the user acted on it (toggle, or a reload / navigation which gives a fresh view), the action count at which a
  // visible notice last fired, the value the user last asked for, and the value the page last knew from the server
  const actions = [0, 0];
  const noticedAt = [-1, -1];
  const latestIntent = [false, false];
  const seen = [false, false];
  const unitOfPath = (p: string) => names.indexOf(p);
  const notice = (paths: string[]) => paths.forEach((p) => { const i = unitOfPath(p); if (i >= 0) noticedAt[i] = actions[i]!; });
  const freshView = (state: ApiState) => { for (let i = 0; i < 2; i++) seen[i] = state.files[i]!.hunks[0]!.viewed; };

  let pageNo = 0;
  const makePage = async () => {
    const no = ++pageNo;
    const state = await srv.loadState();
    const store = new ViewedStore(() => state, () => null);
    // what the drawer does on a notice: show it, reload /state, keep unanswered intents on top
    const reload = () => void srv.loadState().then((fresh) => { Object.assign(state, fresh); store.overlay(state); freshView(state); });
    store.onConflict = (paths) => {
      note(`  page ${no}: CONFLICT shown for ${paths.map((p) => p.slice(-4)).join(",")}`);
      notice(paths);
      reload();
    };
    store.onUnsure = (paths) => {
      note(`  page ${no}: UNSURE shown for ${paths.map((p) => p.slice(-4)).join(",")}`);
      notice(paths);
      reload();
    };
    store.onError = (m) => note(`  page ${no}: error shown: ${m}`);
    store.onStale = () => { note(`  page ${no}: stale notice`); notice(names); };
    return { no, state, store };
  };
  let P = await makePage();
  const lastOwn = [-1, -1];
  const lastForeign = [-1, -1];
  const track = (p: Promise<unknown>) => { setPromises.add(p); void p.finally(() => setPromises.delete(p)); };

  const releaseOne = async (k: number) => {
    const r = parked.splice(k, 1)[0]!;
    if (r.lose) {
      const applied = rnd() < 0.5;
      note(`  net: released a delayed request: ${applied ? "applied" : "dropped"}, answer LOST`);
      if (applied) await r.run().catch(() => {});
      r.reject({ status: 0, error: "network" });
    } else {
      note("  net: released a delayed request");
      r.run().then(r.resolve, r.reject);
    }
    await barrier();
  };

  const events = 6 + Math.floor(rnd() * 10);
  for (let ev = 0; ev < events; ev++) {
    const r = rnd();
    if (r < 0.5) {
      const i = Math.floor(rnd() * 2);
      const v = rnd() < 0.5;
      note(`[${ev}] page ${P.no}: toggle unit ${i} -> ${v ? "marked" : "unmarked"}`);
      lastOwn[i] = ev;
      actions[i]!++;
      latestIntent[i] = v;
      track(P.store.set({ paths: [names[i]!], viewed: v }));
    } else if (r < 0.65) {
      const i = Math.floor(rnd() * 2);
      const v = rnd() < 0.5;
      const st = await srv.loadState();
      note(`[${ev}] another writer: unit ${i} -> ${v ? "marked" : "unmarked"}`);
      lastForeign[i] = ev;
      await srv.post({ paths: [names[i]!], viewed: v, cas: { [srv.unitOf(i)]: { base: st.viewedVersions?.[srv.unitOf(i)] ?? 0, epoch: st.viewedEpoch!, id: `foreign-${seed}-${ev}`.slice(0, 40) } } });
    } else if (r < 0.8) {
      if (parked.length) { note(`[${ev}] network: release one delayed request`); await releaseOne(Math.floor(rnd() * parked.length)); }
    } else if (r < 0.85) {
      if (parkedKA.length) { note(`[${ev}] network: deliver a keepalive`); await parkedKA.splice(Math.floor(rnd() * parkedKA.length), 1)[0]!().catch(() => {}); }
    } else if (r < 0.9) {
      note(`[${ev}] page ${P.no}: reloads /state (unanswered intents stay on top)`);
      Object.assign(P.state, await srv.loadState());
      P.store.overlay(P.state);
      freshView(P.state);
      actions[0]!++;
      actions[1]!++; // a fresh view: earlier notices no longer explain anything
    } else if (r < 0.95) {
      note(`[${ev}] page ${P.no}: navigates away (flush) and the next page loads and replays`);
      P.store.flush();
      P.store.dispose();
      P = await makePage();
      track(P.store.resume(P.state));
      freshView(P.state); // what the new page shows once it has replayed
      actions[0]!++;
      actions[1]!++;
    } else {
      note(`[${ev}] page ${P.no}: flush (keepalive only)`);
      P.store.flush();
    }
    await barrier();
  }

  // drain: deliver everything still on the network (in random order), until the store is idle
  for (let round = 0; round < 60; round++) {
    while (parked.length) await releaseOne(Math.floor(rnd() * parked.length));
    while (parkedKA.length) await parkedKA.splice(Math.floor(rnd() * parkedKA.length), 1)[0]!().catch(() => {});
    await barrier();
    if (!setPromises.size && !parked.length && !parkedKA.length) break;
  }
  await barrier();

  const fail = (why: string) => { throw new Error(`seed ${seed}: ${why}\n${log.join("\n")}`); };
  if (setPromises.size || parked.length) fail("the queue did not drain");
  if (requests > 12 + 8 * events) fail(`too many requests (${requests}): a resend loop?`);
  if (sessionStorage.getItem(QUEUE) !== null) fail(`the durable queue is not empty: ${sessionStorage.getItem(QUEUE)}`);
  for (let i = 0; i < 2; i++) {
    const shown = P.state.files[i]!.hunks[0]!.viewed;
    const server_ = srv.onServer(i);
    if (shown === server_) continue;
    if (noticedAt[i]! >= actions[i]!) continue; // a notice fired after the user's latest action on this unit
    if (lastForeign[i]! > lastOwn[i]! && (shown === latestIntent[i] || shown === seen[i])) continue; // another writer wrote after it; the page shows something it legitimately knew
    fail(`unit ${i} shows ${shown ? "marked" : "unmarked"} but the server has ${server_ ? "marked" : "unmarked"}; no notice after the latest action (${actions[i]} actions, last notice at ${noticedAt[i]}), foreign=${lastForeign[i]} own=${lastOwn[i]} intent=${latestIntent[i]} seen=${seen[i]}`);
  }
}

describe("model: the page converges to the server, or the user sees a conflict", () => {
  it(`${SEEDS} seeded scenarios (toggles, delayed / lost / reordered answers, other writers, navigation with replay, keepalive)`, async () => {
    for (let n = 0; n < SEEDS; n++) await scenario(BASE_SEED + n);
  }, 900_000);
});

describe("model: fixed regression seeds (each once failed and was fixed in the product code)", () => {
  const found: Array<[number, string]> = [
    [20261256, "(found by an earlier revision of this model) a disposed page wrote its entry back into the shared queue"],
    [20261281, "(found by an earlier revision of this model) the retried request was rolled back after its answer was lost again, although the server had applied it"],
    [20261312, "(found by an earlier revision of this model) a batch sent an old value under a newer intent's id and base"],
    [1064, "a retry of a superseding intent compared the version to base instead of base minus the requests it supersedes"],
    [424277, "a lost request that had been applied was reported unsure and then mismatched"],
    [428817, "an intent queued behind a replayed request, itself behind a request of the previous page: a chain of two unapplied predecessors"],
  ];
  for (const [seed, why] of found) it(`seed ${seed}: ${why}`, async () => { await scenario(seed); });
});
