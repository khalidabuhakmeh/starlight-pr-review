import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, ReplyResponse, ResolveResponse, SubmitResponse, ThreadsResponse } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { GitHubClient, withMarker } from "../src/server/github/client.js";
import { ghFromFetch } from "./helpers/gh-fake.js";
import { createTransport, type HttpResult, type Transport } from "../src/server/github/transport.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const HEAD = "a".repeat(40);
const ok = <T,>(body: T): HttpResult<T> => ({ status: 200, headers: {}, body });
const actor = (login: string, type = "User") => ({ __typename: type, login, avatarUrl: `https://avatars.example/${login}?s=64` });
const gqlComment = (id: string, login: string, body: string, state = "SUBMITTED", type = "User") => ({ id, body, createdAt: "2026-12-01T10:00:00Z", url: `https://github.com/o/r/pull/1#c-${id}`, state, author: actor(login, type) });
const gqlThread = (id: string, comments: any[], more?: { hasNextPage: boolean; endCursor: string | null }, extra: object = {}) => ({
  id, path: "a.md", line: 3, startLine: null, originalLine: 3, diffSide: "RIGHT", subjectType: "LINE", isResolved: false, isOutdated: false,
  viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, comments: { nodes: comments, pageInfo: more ?? { hasNextPage: false, endCursor: null } }, ...extra,
});

/** Scripted GitHub: serves the read queries from `world`, records which operations were called. */
class World {
  threads: any[] = [];
  reviews: any[] = [];
  issue: any[] = [];
  extraComments: Record<string, any[][]> = {};
  calls: string[] = [];
  threadPageSize = 2;
  transport(): Transport {
    const graphql = vi.fn(async (q: string, v: any = {}) => {
      const op = /query|mutation/.test(q) ? (/\{\s*(\w+)/.exec(q.slice(q.indexOf("{")))?.[1] ?? "?") : "?";
      this.calls.push(q.includes("reviewThreads(first") ? "threads" : q.includes("reviews(first") ? "reviews" : q.includes("comments(first:100,after:$after){ nodes{ id body createdAt url ") && q.includes("pullRequest(number") ? "issue" : op);
      if (q.includes("reviewThreads(first")) {
        const start = v.after ? Number(v.after) : 0;
        const nodes = this.threads.slice(start, start + this.threadPageSize);
        const end = start + nodes.length;
        return ok({ data: { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage: end < this.threads.length, endCursor: String(end) } } } } } });
      }
      if (q.includes("reviews(first")) return ok({ data: { repository: { pullRequest: { reviews: { nodes: this.reviews, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
      if (q.includes("... on PullRequestReviewThread")) {
        const pages = this.extraComments[v.id]!;
        const i = v.after ? Number(v.after) : 0;
        return ok({ data: { node: { comments: { nodes: pages[i], pageInfo: { hasNextPage: i + 1 < pages.length, endCursor: String(i + 1) } } } } });
      }
      if (q.includes("pullRequest(number:$number){\n    comments(first:100")) return ok({ data: { repository: { pullRequest: { comments: { nodes: this.issue, pageInfo: { hasNextPage: false, endCursor: null } } } } } });
      throw new Error("unexpected query " + q.slice(0, 60));
    });
    return { dryRun: false, graphql, rest: vi.fn(), gh: vi.fn() } as any;
  }
}
const mkClient = (w: World) => new GitHubClient({ transport: w.transport(), repo: { owner: "o", name: "r" }, pr: 1, sleep: async () => undefined });

describe("GitHubClient.listThreads", () => {
  let w: World;
  beforeEach(() => (w = new World()));

  it("paginates threads and each thread's comments, requests no bodyHTML", async () => {
    w.threads = Array.from({ length: 5 }, (_, i) => gqlThread(`T${i}`, [gqlComment(`C${i}`, "maartenba", `body ${i}`)]));
    w.threads[1] = gqlThread("T1", [gqlComment("C1a", "alice", "one"), gqlComment("C1b", "bob", "two")], { hasNextPage: true, endCursor: "0" });
    w.extraComments["T1"] = [[gqlComment("C1c", "carol", "three")], [gqlComment("C1d", "dave", "four")]];
    const c = mkClient(w);
    const r = await c.listThreads();
    expect(r.threads.map((t) => t.id)).toEqual(["T0", "T1", "T2", "T3", "T4"]);
    expect(r.threads[1]!.comments.map((x) => x.id)).toEqual(["C1a", "C1b", "C1c", "C1d"]);
    expect(w.calls.filter((x) => x === "threads")).toHaveLength(3); // 5 threads, page size 2
    const sent = ((c as any).t.graphql as ReturnType<typeof vi.fn>).mock.calls.map((x) => x[0]).join("\n");
    expect(sent).not.toMatch(/bodyHTML|bodyText/);
  });

  it("maps thread fields, authors, bots and the pending flag", async () => {
    w.threads = [
      gqlThread("T1", [gqlComment("C1", "copilot-pull-request-reviewer", "x", "SUBMITTED", "Bot"), gqlComment("C2", "me", "mine", "PENDING")], undefined, { line: null, originalLine: 9, isOutdated: true, isResolved: true, diffSide: "LEFT", viewerCanResolve: false }),
    ];
    w.threads.push(gqlThread("T2", [{ ...gqlComment("C3", "x", "y"), author: null }]));
    const r = await mkClient(w).listThreads();
    expect(r.threads[0]).toMatchObject({ id: "T1", path: "a.md", line: null, originalLine: 9, diffSide: "LEFT", subjectType: "LINE", isResolved: true, isOutdated: true, viewerCanResolve: false, viewerCanUnresolve: true, viewerCanReply: true });
    expect(r.threads[0]!.comments[0]).toEqual({ id: "C1", author: { login: "copilot-pull-request-reviewer", avatarUrl: "https://avatars.example/copilot-pull-request-reviewer?s=64", type: "Bot" }, body: "x", createdAt: "2026-12-01T10:00:00Z", url: "https://github.com/o/r/pull/1#c-C1", pending: false });
    expect(r.threads[0]!.comments[1]).toMatchObject({ author: { login: "me", type: "User" }, pending: true });
    expect(r.threads[1]!.comments[0]!.author).toEqual({ login: "ghost", avatarUrl: "", type: "User" }); // deleted account
  });

  it("strips pr-review markers from every body", async () => {
    w.threads = [gqlThread("T1", [gqlComment("C1", "me", withMarker("aaaaaaaa-1111-2222", "hello **there**\n\nsecond"), "PENDING")])];
    w.reviews = [{ id: "R1", state: "COMMENTED", body: withMarker("bbbbbbbb-1", "summary"), submittedAt: "2026-12-01T10:00:00Z", url: "u", author: actor("wcabus") }];
    w.issue = [{ id: "I1", body: "hi <!-- pr-review:draft:cccccccc-3 -->", createdAt: "t", url: "u", author: actor("ProgrammerAL") }];
    const r = await mkClient(w).listThreads();
    expect(r.threads[0]!.comments[0]!.body).toBe("hello **there**\n\nsecond");
    expect(r.reviews[0]!.body).toBe("summary");
    expect(r.comments[0]!.body).toBe("hi");
    expect(JSON.stringify(r)).not.toContain("pr-review:draft");
  });

  it("returns review summaries (non-empty, submitted only) and conversation comments with avatars", async () => {
    w.reviews = [
      { id: "R1", state: "APPROVED", body: "LGTM", submittedAt: "t", url: "u1", author: actor("maartenba") },
      { id: "R2", state: "COMMENTED", body: "", submittedAt: "t", url: "u2", author: actor("wcabus") },
      { id: "R3", state: "COMMENTED", body: "  \n", submittedAt: "t", url: "u3", author: actor("wcabus") },
      { id: "R4", state: "PENDING", body: "draft summary", submittedAt: null, url: "u4", author: actor("me") },
      { id: "R5", state: "COMMENTED", body: "bot says", submittedAt: "t", url: "u5", author: actor("copilot-pull-request-reviewer", "Bot") },
    ];
    w.issue = [{ id: "I1", body: "thanks", createdAt: "t", url: "iu", author: actor("ProgrammerAL") }];
    const r = await mkClient(w).listThreads();
    expect(r.reviews.map((x) => x.id)).toEqual(["R1", "R5"]);
    expect(r.reviews[1]).toMatchObject({ state: "COMMENTED", author: { type: "Bot", avatarUrl: expect.stringContaining("copilot") }, submittedAt: "t", url: "u5" });
    expect(r.comments).toEqual([{ id: "I1", author: { login: "ProgrammerAL", avatarUrl: "https://avatars.example/ProgrammerAL?s=64", type: "User" }, body: "thanks", createdAt: "t", url: "iu" }]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
class Fake {
  routes = new Map<string, RouteHandler>();
  route(m: string, p: string, h: RouteHandler) {
    this.routes.set(`${m} ${p}`, h);
  }
  status() {
    return { enabled: true, dryRun: false };
  }
  async call(spec: string, input: { query?: Record<string, string>; body?: unknown } = {}) {
    const h = this.routes.get(spec);
    if (!h) throw new Error("no route " + spec);
    const [method, path] = spec.split(" ") as [string, string];
    try {
      const r = (await h({ method, path, query: new URLSearchParams(input.query ?? {}), body: input.body } as RouteCtx)) ?? {};
      return { status: r.status ?? 200, body: r.body as any };
    } catch (e) {
      if (e instanceof HttpError) return { status: e.status, body: { error: e.message, details: e.details } as any };
      throw e;
    }
  }
}

const files: PrFile[] = [{ filename: "a.md", status: "modified", additions: 1, deletions: 0, patchSource: "api", patch: "@@ -1,3 +1,3 @@\n a\n b\n c" }];
const apiThread = (id: string, extra: object = {}) => ({
  id, path: "a.md", line: 3, startLine: null, originalLine: 3, diffSide: "RIGHT", subjectType: "LINE", isResolved: false, isOutdated: false,
  viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, comments: [{ id: `${id}-c1`, author: { login: "maartenba", avatarUrl: "av", type: "User" }, body: "please fix", createdAt: "t", url: "u", pending: false }], ...extra,
});

describe("thread API (T1.19)", () => {
  let fake: Fake;
  let deps: ApiDeps;
  let client: any;
  let remote: { pending: Map<string, { id: string; body: string }>; threads: any[]; listCalls: number };
  let prHead: string;
  let localHead: string;

  beforeEach(() => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-threads-")));
    prHead = HEAD;
    localHead = HEAD;
    remote = { pending: new Map(), threads: [apiThread("T1"), apiThread("T2", { viewerCanResolve: false }), apiThread("T3", { isResolved: true, viewerCanUnresolve: false }), apiThread("T4", { viewerCanReply: false })], listCalls: 0 };
    let seq = 0;
    client = {
      reviewId: undefined,
      getOrCreatePendingReview: vi.fn(async () => ({ id: "R1", commitOid: HEAD, adopted: false })),
      addThread: vi.fn(),
      addReply: vi.fn(async ({ draftId, body }: any) => {
        const id = `RC${++seq}`;
        remote.pending.set(draftId, { id, body: withMarker(draftId, body) });
        return { commentId: id, adopted: false };
      }),
      updateComment: vi.fn(async (cid: string, draftId: string, body: string) => {
        remote.pending.set(draftId, { id: cid, body: withMarker(draftId, body) });
      }),
      deleteComment: vi.fn(async (cid: string) => {
        for (const [k, v] of remote.pending) if (v.id === cid) remote.pending.delete(k);
      }),
      submit: vi.fn(async () => ({ id: "R1", state: "COMMENTED", url: "u" })),
      findCommentByMarker: vi.fn(async () => null),
      readPending: vi.fn(async () => ({ review: { id: "R1", commitOid: HEAD, adopted: true }, comments: [...remote.pending.values()].map((x) => ({ id: x.id, body: x.body })) })),
      setFileViewed: vi.fn(),
      listViewedStates: vi.fn(),
      listThreads: vi.fn(async () => {
        remote.listCalls++;
        return { threads: structuredClone(remote.threads), reviews: [], comments: [] };
      }),
      setThreadResolved: vi.fn(async (id: string, resolved: boolean) => {
        remote.threads.find((t) => t.id === id)!.isResolved = resolved;
        return resolved;
      }),
    };
    deps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "alice" },
      viewer: "me",
      avatars: { viewer: "https://avatars.example/me", author: "https://avatars.example/alice" },
      dryRun: false,
      files,
      index: new HunkIndex(files),
      store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => localHead, getPrHead: async () => prHead }),
      client,
      viewedStates: null,
      readSource: async () => "a\nb\nc\n",
    };
    fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps, now: () => new Date("2026-12-02T10:00:00Z") });
  });

  const reply = (threadId: string, body = "thanks, done") => fake.call("POST /threads/reply", { body: { threadId, body } });
  const threads = async (q: Record<string, string> = {}) => (await fake.call("GET /threads", { query: q })).body as ThreadsResponse;

  it("/state carries the PR author and viewer avatars; pr.author stays a string", async () => {
    const s = (await fake.call("GET /state")).body as ApiState;
    expect(s.pr.author).toBe("alice");
    expect(s.prAuthor).toEqual({ login: "alice", avatarUrl: "https://avatars.example/alice" });
    expect(s.viewer).toEqual({ login: "me", avatarUrl: "https://avatars.example/me" });
    expect(client.listThreads).not.toHaveBeenCalled(); // /state never loads threads
  });

  it("GET /threads caches in memory and ?refresh=1 refetches", async () => {
    const a = await threads();
    expect(a).toMatchObject({ cached: false, threads: expect.any(Array) });
    expect(a.threads).toHaveLength(4);
    expect((await threads()).cached).toBe(true);
    expect(remote.listCalls).toBe(1);
    remote.threads.push(apiThread("T5"));
    const b = await threads({ refresh: "1" });
    expect(b.cached).toBe(false);
    expect(b.threads).toHaveLength(5);
    expect(remote.listCalls).toBe(2);
  });

  it("no bodyHTML anywhere in /state, /threads or write responses", async () => {
    const out = [await fake.call("GET /state"), await fake.call("GET /threads"), await reply("T1"), await fake.call("POST /threads/resolve", { body: { threadId: "T1", resolved: true } })];
    for (const r of out) expect(JSON.stringify(r.body)).not.toMatch(/bodyHTML/i);
  });

  describe("reply", () => {
    it("is drafted into the pending review, stored as a reply draft, synced, reconciled and submitted", async () => {
      await threads();
      const r = await reply("T1", "thanks, done");
      expect(r.status).toBe(200);
      const d = (r.body as ReplyResponse).draft;
      expect(d).toMatchObject({ kind: "reply", threadId: "T1", ghThreadId: "T1", status: "synced", path: "a.md", body: "thanks, done", ghCommentId: "RC1" });
      expect(client.getOrCreatePendingReview).toHaveBeenCalledWith(HEAD);
      expect(client.addReply).toHaveBeenCalledWith({ draftId: d.draftId, threadId: "T1", body: "thanks, done" });
      expect(client.addThread).not.toHaveBeenCalled();
      // it shows in the drafts list and in the cached threads as pending
      expect(((await fake.call("GET /state")).body as ApiState).drafts.map((x) => x.draftId)).toEqual([d.draftId]);
      const cached = await threads();
      expect(cached.cached).toBe(true);
      expect(cached.threads[0]!.comments.at(-1)).toMatchObject({ id: "RC1", pending: true, body: "thanks, done", author: { login: "me", avatarUrl: "https://avatars.example/me" } });
      // reconciliation: someone deleted the reply on github.com -> 409 with it listed as missing; repair re-adds it
      remote.pending.clear();
      const blocked = await fake.call("POST /submit", { body: { event: "COMMENT", body: "" } });
      expect(blocked.status).toBe(409);
      expect(blocked.body.details.missing).toEqual([{ draftId: d.draftId, path: "a.md", line: 3 }]);
      expect(client.submit).not.toHaveBeenCalled();
      expect((await fake.call("POST /submit/repair", { body: {} })).body.repaired).toHaveLength(1);
      expect(client.addReply).toHaveBeenCalledTimes(2);
      // submit counts it
      const sub = await fake.call("POST /submit", { body: { event: "COMMENT", body: "" } });
      expect(sub.status).toBe(200);
      expect((sub.body as SubmitResponse).round.draftIds).toEqual([d.draftId]);
      expect(client.submit).toHaveBeenCalledOnce();
      expect(((await fake.call("GET /state")).body as ApiState).drafts).toEqual([]);
      expect((await threads()).cached).toBe(false); // cache dropped on submit
    });

    it("needs no drift check and ignores the commit it was made on (submit never calls it stale)", async () => {
      localHead = "b".repeat(40); // local checkout differs from the PR head: line drafts would 409
      expect((await reply("T1")).status).toBe(200);
      prHead = "c".repeat(40); // PR moved on
      localHead = prHead;
      const sub = await fake.call("POST /submit", { body: { event: "COMMENT", body: "" } });
      expect(sub.status).toBe(200);
    });

    it("update and delete work like for other drafts, and the cached comment follows", async () => {
      await threads();
      const d = ((await reply("T1")).body as ReplyResponse).draft;
      const up = await fake.call("POST /drafts/update", { body: { draftId: d.draftId, body: "edited" } });
      expect(up.status).toBe(200);
      expect(client.updateComment).toHaveBeenCalledWith("RC1", d.draftId, "edited");
      expect((await threads()).threads[0]!.comments.at(-1)!.body).toBe("edited");
      expect((await fake.call("POST /drafts/delete", { body: { draftId: d.draftId } })).status).toBe(200);
      expect(client.deleteComment).toHaveBeenCalledWith("RC1");
      expect((await threads()).threads[0]!.comments).toHaveLength(1);
    });

    it("validates: unknown thread 422 (after one refresh), no reply permission 422, empty and oversized body 422", async () => {
      await threads();
      const before = remote.listCalls;
      const u = await reply("PRRT_nope");
      expect(u.status).toBe(422);
      expect(u.body.error).toMatch(/unknown thread/);
      expect(remote.listCalls).toBe(before + 1); // refreshed once before giving up
      expect((await reply("T4")).status).toBe(422);
      expect((await reply("T1", "")).status).toBe(422);
      expect((await reply("T1", "   ")).status).toBe(422);
      expect((await reply("T1", "x".repeat(65_537))).status).toBe(422);
      expect((await fake.call("POST /threads/reply", { body: { body: "x" } })).status).toBe(422);
      expect(client.addReply).not.toHaveBeenCalled();
      expect(((await fake.call("GET /state")).body as ApiState).drafts).toEqual([]);
    });

    it("a reply to a thread created after the first fetch is found by the refresh", async () => {
      await threads();
      remote.threads.push(apiThread("T9"));
      expect((await reply("T9")).status).toBe(200);
    });
  });

  describe("resolve / unresolve", () => {
    const resolve = (threadId: string, resolved: boolean) => fake.call("POST /threads/resolve", { body: { threadId, resolved } });
    it("resolves and unresolves, updating the cache without a refetch", async () => {
      await threads();
      const r = await resolve("T1", true);
      expect(r.body as ResolveResponse).toEqual({ threadId: "T1", isResolved: true, changed: true });
      expect(client.setThreadResolved).toHaveBeenCalledWith("T1", true);
      const c = await threads();
      expect(c.cached).toBe(true);
      expect(c.threads[0]!.isResolved).toBe(true);
      expect((await resolve("T1", false)).body).toMatchObject({ isResolved: false, changed: true });
      expect((await threads()).threads[0]!.isResolved).toBe(false);
      expect(remote.listCalls).toBe(1);
    });
    it("only acts when GitHub allows it", async () => {
      expect((await resolve("T2", true)).status).toBe(422); // viewerCanResolve false
      expect((await resolve("T3", false)).status).toBe(422); // viewerCanUnresolve false
      expect(client.setThreadResolved).not.toHaveBeenCalled();
    });
    it("is a no-op when already in that state; unknown thread and bad input are 422", async () => {
      expect((await resolve("T3", true)).body).toMatchObject({ isResolved: true, changed: false });
      expect(client.setThreadResolved).not.toHaveBeenCalled();
      expect((await resolve("PRRT_nope", true)).status).toBe(422);
      expect((await fake.call("POST /threads/resolve", { body: { threadId: "T1", resolved: "yes" } })).status).toBe(422);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe("DRY_RUN records every new mutation", () => {
  it("reply and resolve go through the recorder, never to the network", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-threads-dry-")));
    const fetchMock = vi.fn(async (_u: any, init: any) => {
      const q = JSON.parse(init.body).query as string;
      let data: any;
      if (q.includes("reviews(states:PENDING")) data = { viewer: { login: "me" }, repository: { pullRequest: { reviews: { nodes: [] } } } };
      else if (q.includes("reviewThreads(first")) data = { repository: { pullRequest: { reviewThreads: { nodes: [gqlThread("T1", [gqlComment("C1", "maartenba", "fix")])], pageInfo: { hasNextPage: false, endCursor: null } } } } };
      else if (q.includes("reviews(first")) data = { repository: { pullRequest: { reviews: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
      else if (q.includes("comments(first:100")) data = { repository: { pullRequest: { comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } } } };
      else if (q.includes("viewer{ login avatarUrl")) data = { viewer: { login: "me", avatarUrl: "av" }, repository: { pullRequest: { id: "PR1", headRefOid: HEAD, baseRefOid: "b", author: { login: "alice", avatarUrl: "aav" } } } };
      else throw new Error("a mutation reached the network: " + q.slice(0, 80));
      return new Response(JSON.stringify({ data }), { status: 200 });
    });
    const transport = createTransport({ root, pr: 1, dryRun: true, ghRun: ghFromFetch(fetchMock as any), run: vi.fn() as any,  now: () => new Date("2026-12-02T10:00:00.000Z") });
    const gh = new GitHubClient({ transport, repo: { owner: "o", name: "r" }, pr: 1, sleep: async () => undefined });
    await gh.loadPullRequest();
    expect(gh.viewerAvatarUrl).toBe("av");
    expect(gh.authorAvatarUrl).toBe("aav");

    {
      const fake = new Fake();
      const d: ApiDeps = {
        repo: { owner: "o", name: "r" }, pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "alice" }, viewer: "me", dryRun: true, files, index: new HunkIndex(files),
        store: new StateStore({ root, repo: "o/r", pr: 1 }), drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client: gh, viewedStates: null, readSource: async () => "",
      };
      registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => d });
      const rep = await fake.call("POST /threads/reply", { body: { threadId: "T1", body: "ok" } });
      expect(rep.status).toBe(200);
      expect(rep.body).toMatchObject({ dryRun: true, draft: { kind: "reply", status: "synced", threadId: "T1" } });
      const res = await fake.call("POST /threads/resolve", { body: { threadId: "T1", resolved: true } });
      expect(res.body).toEqual({ threadId: "T1", isResolved: true, changed: true, dryRun: true });
      expect(((await fake.call("GET /threads")).body as ThreadsResponse).threads[0]!.isResolved).toBe(true);
    }
    const dir = join(root, ".astro/pr-review/1/dry-run");
    const names = readdirSync(dir).sort();
    expect(names.some((n) => n.endsWith("addPullRequestReview.json"))).toBe(true);
    const replyRec = JSON.parse(readFileSync(join(dir, names.find((n) => n.endsWith("addPullRequestReviewThreadReply.json"))!), "utf8"));
    expect(replyRec.variables.input).toMatchObject({ pullRequestReviewId: "DRY_REVIEW_1", pullRequestReviewThreadId: "T1" });
    expect(replyRec.variables.input.body).toMatch(/^ok\n\n<!-- pr-review:draft:[0-9a-f-]+ -->$/);
    const resRec = JSON.parse(readFileSync(join(dir, names.find((n) => n.endsWith("resolveReviewThread.json"))!), "utf8"));
    expect(resRec.variables).toEqual({ threadId: "T1" });
  });
});
