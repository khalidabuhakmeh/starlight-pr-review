import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ApiState, CreateDraftResponse } from "../src/shared/api.js";
import { formatFileBody, permalink } from "../src/shared/format-body.js";
import { buildSummary } from "../src/shared/summary.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import type { RouteCtx, RouteHandler } from "../src/server/channel.js";
import { HttpError } from "../src/server/errors.js";
import { extractDraftId, withMarker } from "../src/server/github/client.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const HEAD = "a".repeat(40);
const P = "src/content/docs/";
const ADDED = `${P}fx/new.md`;
const MODIFIED = `${P}fx/mod.md`;
const files: PrFile[] = [
  { filename: ADDED, status: "added", additions: 3, deletions: 0, patchSource: "api", patch: "@@ -0,0 +1,3 @@\n+a\n+b\n+c" }, // line 1 is inside the hunk
  { filename: MODIFIED, status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c" },
  { filename: `${P}fx/gone.md`, status: "removed", additions: 0, deletions: 3, patchSource: "api", patch: "@@ -1,3 +0,0 @@\n-a\n-b\n-c" },
];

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

describe("CreateDraftRequest.subject: \"file\"", () => {
  let fake: Fake;
  let deps: ApiDeps;
  let client: any;
  let seq: number;
  let remote: Map<string, { id: string; body: string }>;
  const create = (b: object) => fake.call("POST /drafts", { path: ADDED, body: "hello", ...b });

  beforeEach(() => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-subject-")));
    seq = 0;
    remote = new Map();
    client = {
      reviewId: undefined,
      getOrCreatePendingReview: vi.fn(async () => ({ id: "R1", commitOid: HEAD, adopted: false })),
      addThread: vi.fn(async ({ draftId, body }: any) => {
        const n = ++seq;
        remote.set(draftId, { id: `C${n}`, body: withMarker(draftId, body) });
        return { threadId: `T${n}`, commentId: `C${n}`, adopted: false };
      }),
      updateComment: vi.fn(async (cid: string, draftId: string, body: string) => void remote.set(draftId, { id: cid, body: withMarker(draftId, body) })),
      deleteComment: vi.fn(async (cid: string) => {
        for (const [k, v] of remote) if (v.id === cid) remote.delete(k);
      }),
      submit: vi.fn(async () => ({ id: "R1", state: "COMMENTED", url: "u" })),
      findCommentByMarker: vi.fn(async () => null),
      readPending: vi.fn(async () => ({ review: { id: "R1", commitOid: HEAD, adopted: true }, comments: [...remote.values()] })),
    };
    deps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me", dryRun: false, files, index: new HunkIndex(files), store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }), client, viewedStates: null, readSource: async () => "a\nb\nc\n",
    };
    fake = new Fake();
    registerApi(fake as any, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps, now: () => new Date("2026-12-02T10:00:00Z") });
  });

  it("added file: line 1 without subject is a LINE thread (unchanged); with subject \"file\" it is a FILE thread with no line", async () => {
    const line = await create({ startLine: 1, endLine: 1 });
    expect((line.body as CreateDraftResponse).classification.kind).toBe("line");
    expect(client.addThread.mock.calls[0][0]).toMatchObject({ subjectType: "LINE", line: 1 });

    const file = await create({ subject: "file" });
    expect(file.status).toBe(200);
    const resp = file.body as CreateDraftResponse;
    expect(resp.classification).toEqual({ kind: "file", reason: "whole-file" });
    expect(resp.draft).toMatchObject({ kind: "file", startLine: 0, endLine: 0, status: "synced", path: ADDED });
    const arg = client.addThread.mock.calls[1][0];
    expect(arg.subjectType).toBe("FILE");
    expect(arg.line).toBeUndefined();
    expect(arg.startLine).toBeUndefined();
  });

  it("ignores a supplied range when subject is \"file\", even one inside a hunk", async () => {
    await create({ subject: "file", startLine: 2, endLine: 3 });
    expect(client.addThread.mock.calls[0][0]).toMatchObject({ subjectType: "FILE" });
    expect(client.addThread.mock.calls[0][0].line).toBeUndefined();
    expect(deps.store.read().drafts[0]).toMatchObject({ startLine: 0, endLine: 0 });
  });

  it("modified file with subject \"file\" is FILE; unknown subject, deleted and unknown files are 422", async () => {
    expect((await create({ path: MODIFIED, subject: "file" })).body.draft.kind).toBe("file");
    expect(client.addThread.mock.calls[0][0].subjectType).toBe("FILE");
    expect((await create({ subject: "line" })).status).toBe(422);
    const gone = await create({ path: `${P}fx/gone.md`, subject: "file" });
    expect(gone.status).toBe(422);
    expect(gone.body.error).toMatch(/deleted/);
    expect((await create({ path: `${P}fx/nope.md`, subject: "file" })).status).toBe(422);
    expect(client.addThread).toHaveBeenCalledTimes(1);
  });

  it("still requires a line range without subject", async () => {
    expect((await create({})).status).toBe(422);
  });

  it("keeps the drift / fresh-head checks", async () => {
    deps.drift = new DriftGuard({ getLocalHead: async () => "b".repeat(40), getPrHead: async () => HEAD });
    const r = await create({ subject: "file" });
    expect(r.status).toBe(409);
    expect(client.addThread).not.toHaveBeenCalled();
  });

  it("body: comment, quote, permalink without #L, then Proposed text", async () => {
    await create({ subject: "file", body: "whole file note", quote: "the quoted `text`", suggestion: "replacement" });
    const body: string = client.addThread.mock.calls[0][0].body;
    expect(body).toBe(
      [
        "whole file note",
        "**Quoted text**\n\n```text\nthe quoted `text`\n```",
        `Source: https://github.com/o/r/blob/${HEAD}/${ADDED.split("/").map(encodeURIComponent).join("/")}`,
        "**Proposed text**\n\n```text\nreplacement\n```",
      ].join("\n\n"),
    );
    expect(body).not.toContain("#L");
    expect(formatFileBody({ body: "x", owner: "o", repo: "r", sha: "s", path: "a b.md", startLine: 0, endLine: 0 })).toBe("x\n\nSource: https://github.com/o/r/blob/s/a%20b.md");
    expect(permalink({ owner: "o", repo: "r", sha: "s", path: "a.md", startLine: 3, endLine: 5 })).toBe("https://github.com/o/r/blob/s/a.md#L3-L5"); // anchored links unchanged
  });

  it("update, delete, reconciliation/repair and submit handle a line-less file draft; the summary counts it", async () => {
    const d = (await create({ subject: "file" })).body.draft;
    const up = await fake.call("POST /drafts/update", { draftId: d.draftId, body: "edited", suggestion: "new text" });
    expect(up.status).toBe(200);
    expect(client.updateComment).toHaveBeenCalledOnce();
    const sent: string = client.updateComment.mock.calls[0][2];
    expect(sent).toContain("edited");
    expect(sent).toContain("**Proposed text**");
    expect(sent).not.toContain("#L");
    expect(up.body.draft).toMatchObject({ kind: "file", startLine: 0, endLine: 0, body: "edited" });

    // someone deleted it on github.com -> submit blocks listing it (line 0), repair re-adds it as a FILE thread
    remote.clear();
    const blocked = await fake.call("POST /submit", { event: "COMMENT", body: "" });
    expect(blocked.status).toBe(409);
    expect(blocked.body.details.missing).toEqual([{ draftId: d.draftId, path: ADDED, line: 0 }]);
    expect((await fake.call("POST /submit/repair", {})).body.repaired).toHaveLength(1);
    expect(client.addThread.mock.calls.at(-1)![0]).toMatchObject({ subjectType: "FILE", path: ADDED });
    expect(client.addThread.mock.calls.at(-1)![0].line).toBeUndefined();

    const state = (await fake.call("GET /state")).body as ApiState;
    expect(buildSummary(state.drafts, state.files, { contentPrefix: state.contentPrefix })).toBe("1 comment on 1 page.\n\n- `fx/new.md`: 1 comment (0 inline, 1 file-level)");

    const sub = await fake.call("POST /submit", { event: "COMMENT", body: "" });
    expect(sub.status).toBe(200);
    expect(sub.body.round.draftIds).toEqual([d.draftId]);
  });

  it("delete removes the remote comment and the draft", async () => {
    const d = (await create({ subject: "file" })).body.draft;
    expect((await fake.call("POST /drafts/delete", { draftId: d.draftId })).status).toBe(200);
    expect(client.deleteComment).toHaveBeenCalledWith(d.ghCommentId);
    expect(deps.store.read().drafts).toEqual([]);
    expect(extractDraftId([...remote.values()][0]?.body)).toBeUndefined();
  });
});
