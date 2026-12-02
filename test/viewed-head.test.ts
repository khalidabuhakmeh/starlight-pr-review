import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withBatch } from "./helpers/viewed-fake.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, ViewedResponse } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const P = "src/content/docs/";
const OLD = "a".repeat(40);
const NEW = "b".repeat(40);
const LOCAL = "c".repeat(40);

class Fake {
  routes = new Map<string, RouteHandler>();
  route(m: string, p: string, h: RouteHandler) {
    this.routes.set(`${m} ${p}`, h);
  }
  status() {
    return { enabled: true };
  }
  async call(spec: string, body?: unknown) {
    const [method, path] = spec.split(" ") as [string, string];
    try {
      const r = (await this.routes.get(spec)!({ method, path, query: new URLSearchParams(), body } as RouteCtx)) ?? {};
      return { status: r.status ?? 200, body: r.body as any };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, details: e.details } as any };
      throw e;
    }
  }
}
const hunk = (start: number, tag: string) => `@@ -${start},2 +${start},2 @@\n ctx\n-old ${tag}\n+new ${tag}`;
const mkFiles = (a2 = "A2"): PrFile[] => [
  { filename: `${P}fx/a.md`, status: "modified", additions: 2, deletions: 2, patchSource: "api", patch: [hunk(3, "A1"), hunk(30, a2)].join("\n") },
  { filename: `${P}fx/b.md`, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: hunk(5, "B1") },
];
const A = `${P}fx/a.md`;

describe("POST /viewed guards against a PR head newer than the hunk index", () => {
  let fake: Fake;
  let deps: ApiDeps;
  let client: any;
  let heads: { local: string; pr: string };
  let root: string;
  const fps = (p: string) => deps.index.get(p)!.hunks.map((h) => h.fingerprint!);
  const post = (b: object) => fake.call("POST /viewed", b);
  const state = async () => (await fake.call("GET /state")).body as ApiState;
  const writes = () => deps.store.read();

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "prr-vhead-")));
    heads = { local: OLD, pr: OLD };
    client = withBatch({ setFileViewed: vi.fn(async () => undefined), listViewedStates: vi.fn(async () => new Map()) });
    const files = mkFiles();
    deps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: OLD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => heads.local, getPrHead: async () => heads.pr }), client, viewedStates: new Map(), readSource: async () => "# T\n",
    };
    fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
  });

  it("409 pr-updated with zero local writes and zero GitHub calls when the remote head moved", async () => {
    const a = fps(A);
    await post({ fingerprints: [a[0]!], viewed: true }); // fine while heads agree
    const before = JSON.stringify(writes());
    heads.pr = NEW;
    for (const b of [{ fingerprints: [a[1]!], viewed: true }, { paths: [A], viewed: true }, { fingerprints: [a[0]!], viewed: false }]) {
      const r = await post(b);
      expect(r.status).toBe(409);
      expect(r.body.details).toEqual({ reason: "pr-updated", indexedHead: OLD, prHead: NEW });
    }
    expect(JSON.stringify(writes())).toBe(before);
    expect(client.setFileViewed).not.toHaveBeenCalled();
  });

  it("local checkout drift alone does not block: marks persist and sync on transition as before", async () => {
    heads.local = LOCAL; // local HEAD != PR head, remote head == indexed head
    const [h1, h2] = fps(A) as [string, string];
    expect((await post({ fingerprints: [h1], viewed: true })).status).toBe(200);
    expect(client.setFileViewed).not.toHaveBeenCalled();
    const r = (await post({ fingerprints: [h2], viewed: true })).body as ViewedResponse;
    expect(client.setFileViewed).toHaveBeenCalledWith(A, true);
    expect(r.files[0]).toMatchObject({ viewed: true, githubViewed: "VIEWED" });
    expect(Object.keys(writes().viewedChanges)).toHaveLength(2);
  });

  it("a request queued behind a slow write is checked after it acquires the mutex, not before", async () => {
    const [h1] = fps(A) as [string, ...string[]];
    // hold the write mutex with a slow GitHub write: delete of a synced draft
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered!: () => void;
    const started = new Promise<void>((r) => (entered = r));
    await deps.store.update((st) => void st.drafts.push({ draftId: "d1", path: A, startLine: 4, endLine: 4, kind: "line", body: "b", commitSha: OLD, createdAt: "t", status: "synced", ghCommentId: "C1" }));
    (deps.client as any).deleteComment = vi.fn(async () => {
      entered();
      await gate;
    });
    const slow = fake.call("POST /drafts/delete", { draftId: "d1" });
    await started;
    const checks = vi.spyOn(deps.drift, "check");
    const queued = post({ fingerprints: [h1], viewed: true }); // head is still OLD right now
    await new Promise((r) => setTimeout(r, 20));
    expect(checks).not.toHaveBeenCalled(); // not verified while waiting
    const before = JSON.stringify(deps.store.read().viewedChanges);
    heads.pr = NEW; // the author pushes while the request waits
    release();
    await slow;
    const r = await queued;
    expect(r.status).toBe(409);
    expect(r.body.details).toEqual({ reason: "pr-updated", indexedHead: OLD, prHead: NEW });
    expect(JSON.stringify(deps.store.read().viewedChanges)).toBe(before);
    expect(client.setFileViewed).not.toHaveBeenCalled();
  });

  it("fails closed (502, no write) when the PR head cannot be read", async () => {
    deps.drift = new DriftGuard({ getLocalHead: async () => OLD, getPrHead: async () => { throw new Error("offline"); } });
    const r = await post({ fingerprints: [fps(A)[0]!], viewed: true });
    expect(r.status).toBe(502);
    expect(Object.keys(writes().viewedChanges)).toHaveLength(0);
  });

  it("after a re-index to the new head, vanished fingerprints get 422 and unchanged ones still work", async () => {
    const [h1, h2] = fps(A) as [string, string];
    heads.pr = NEW;
    expect((await post({ fingerprints: [h1], viewed: true })).status).toBe(409);
    const next = mkFiles("A2-edited"); // new commit: hunk 2's text changed
    Object.assign(deps, { pr: { ...deps.pr, headRefOid: NEW }, files: next, index: new HunkIndex(next) }); // what a server restart does
    const gone = await post({ fingerprints: [h2], viewed: true });
    expect(gone.status).toBe(422);
    expect(gone.body.details.unknownFingerprints).toEqual([h2]);
    expect((await post({ fingerprints: [h1], viewed: true })).status).toBe(200); // unchanged hunk
  });

  it("/state reports indexStale additively", async () => {
    let s = await state();
    expect(s.drift.indexStale).toBeUndefined();
    heads.local = LOCAL; // local drift is not index staleness
    await deps.drift.check(); // /state serves the last status; the poller or a write would have refreshed it
    expect((await state()).drift.indexStale).toBeUndefined();
    heads.pr = NEW;
    await deps.drift.check();
    s = await state();
    expect(s.drift).toMatchObject({ ok: false, prHead: NEW, indexStale: true, indexedHead: OLD });
  });
});
