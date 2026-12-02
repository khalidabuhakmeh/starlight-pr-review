import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { writeBodyFile } from "../src/server/exec.js";
import { isReadOnlyGh, isReadOnlyRest, syntheticGraphql } from "../src/server/github/dry-run.js";
import { createTransport } from "../src/server/github/transport.js";
import { ghFromFetch } from "./helpers/gh-fake.js";
import { clearSecrets, registerSecret } from "../src/server/log.js";

const TOKEN = "ghp_" + "Zz9Yy8Xx7Ww6Vv5Uu4Tt3Ss2Rr1Qq0Pp9Oo";
const M_THREAD = `mutation($input:AddPullRequestReviewThreadInput!){ addPullRequestReviewThread(input:$input){ thread{ id } } }`;

describe("DRY_RUN transport", () => {
  let root: string;
  let fetchMock: ReturnType<typeof vi.fn>;
  let runMock: ReturnType<typeof vi.fn>;
  const mk = (dryRun = true) =>
    createTransport({ root, pr: 7, dryRun, ghRun: ghFromFetch(fetchMock as any), run: runMock as any, now: () => new Date("2026-12-02T10:00:00.000Z") });
  const files = () => readdirSync(join(root, ".astro/pr-review/7/dry-run"));

  beforeEach(() => {
    clearSecrets();
    registerSecret(TOKEN);
    root = realpathSync(mkdtempSync(join(tmpdir(), "prr-dry-")));
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { viewer: { login: "me" } } }), { status: 200 }));
    runMock = vi.fn(async () => ({ code: 0, stdout: "", stderr: "" }));
  });

  it("lets GraphQL queries and GET through", async () => {
    const t = mk();
    expect((await t.graphql("query{viewer{login}}")).body.data.viewer.login).toBe("me");
    await t.rest("GET", "/repos/o/r/pulls/1/files");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]![1].headers.authorization).toBeUndefined(); // the plugin never sends credentials; gh does
  });

  it("makes no network call for mutations, non-GET REST or gh writes, and records them", async () => {
    const t = mk();
    const vars = { input: { pullRequestId: "PR", path: "a.md", line: 3, side: "RIGHT", body: `hi\n<!-- pr-review:draft:aaaaaaaa-1111 -->\nAuthorization: Bearer ${TOKEN}` } };
    const r = await t.graphql(M_THREAD, vars);
    await t.rest("POST", "/repos/o/r/pulls/1/reviews", { body: `x ${TOKEN}` });
    await t.rest("DELETE", "/repos/o/r/issues/comments/9");
    await t.gh(["pr", "comment", "1", "--repo", "o/r"]);
    await t.gh(["api", "-X", "POST", "repos/o/r/issues/1/comments", "-f", "body=hi"]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(runMock).not.toHaveBeenCalled();
    expect(r.body.data.addPullRequestReviewThread.thread.id).toBe("DRY_THREAD_aaaaaaaa-1111");
    expect(files().length).toBe(5);
  });

  it("recorded files hold the full payload but no token", async () => {
    const t = mk();
    const bf = writeBodyFile(`comment body ${TOKEN}`, { root });
    await t.graphql(M_THREAD, { input: { path: "a.md", body: `b ${TOKEN}` } });
    await t.gh(["pr", "comment", "1"], bf.path);
    bf.dispose();
    const all = files().map((f) => readFileSync(join(root, ".astro/pr-review/7/dry-run", f), "utf8")).join("\n");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toMatch(/ghp_/);
    expect(all).toContain("comment body");
    expect(all).toContain("addPullRequestReviewThread");
    expect(files().every((f) => /^20261202T100000000Z.*\.json$/.test(f))).toBe(true);
  });

  it("synthetic IDs are stable per draftId", () => {
    const q = (id: string, body: string) => syntheticGraphql(M_THREAD, { input: { path: "p", body: `${body}\n<!-- pr-review:draft:${id} -->` } }, 7);
    const a1 = q("abcdef12-0000", "one").data.addPullRequestReviewThread.thread;
    const a2 = q("abcdef12-0000", "edited").data.addPullRequestReviewThread.thread;
    const b = q("fedcba98-0000", "one").data.addPullRequestReviewThread.thread;
    expect(a1.id).toBe(a2.id);
    expect(a1.id).not.toBe(b.id);
    expect(a1.id.startsWith("DRY_")).toBe(true);
    expect(a1.comments.nodes[0].id.startsWith("DRY_")).toBe(true);
  });

  it("render-only POST /markdown and gh read commands are not intercepted", async () => {
    const t = mk();
    await t.rest("POST", "/markdown", { text: "a", mode: "gfm" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await t.gh(["pr", "view", "--repo", "o/r", "--json", "number"]);
    await t.gh(["api", "markdown", "-f", "text=a", "-f", "mode=gfm"]);
    expect(runMock).toHaveBeenCalledTimes(2);
    expect(isReadOnlyGh(["api", "repos/o/r/pulls"])).toBe(true);
    expect(isReadOnlyGh(["api", "graphql", "-f", "query=mutation{x}"])).toBe(false);
    expect(isReadOnlyGh(["pr", "review", "1", "--approve"])).toBe(false);
    expect(isReadOnlyRest("PATCH", "/x")).toBe(false);
  });

  it("the render-only exception is narrow: exactly gh api markdown -f text/mode, POST /markdown with only text/mode", async () => {
    const md = (...a: string[]) => isReadOnlyGh(["api", "markdown", ...a]);
    expect(md("-f", "text=a <!-- x --> b", "-f", "mode=gfm")).toBe(true);
    expect(md("-f", "text=a")).toBe(true);
    expect(md("-X", "POST", "-f", "text=a", "-f", "mode=gfm")).toBe(true);
    expect(md()).toBe(false); // no text
    expect(md("-f", "mode=gfm")).toBe(false);
    expect(md("-f", "text=a", "-f", "context=o/r")).toBe(false); // extra field
    expect(md("-f", "text=a", "-f", "mode=evil")).toBe(false);
    expect(md("-f", "text=a", "-f", "text=b")).toBe(false); // duplicate
    expect(md("-f", "text=a", "--input", "-")).toBe(false);
    expect(md("-f", "text=a", "-X", "DELETE")).toBe(false);
    expect(md("-f", "text=a", "--hostname", "evil")).toBe(false);
    expect(md("-F", "text=@secret.txt")).toBe(false); // -F reads files
    expect(isReadOnlyGh(["api", "markdown/raw", "-f", "text=a"])).toBe(false);
    expect(isReadOnlyGh(["api", "repos/o/r/pulls/1/reviews", "-f", "text=a"])).toBe(false);
    expect(isReadOnlyRest("POST", "/markdown", { text: "a", mode: "gfm" })).toBe(true);
    expect(isReadOnlyRest("POST", "/markdown", { text: "a" })).toBe(true);
    expect(isReadOnlyRest("POST", "/markdown", { text: "a", context: "o/r" })).toBe(false);
    expect(isReadOnlyRest("POST", "/markdown", {})).toBe(false);
    expect(isReadOnlyRest("POST", "/markdown")).toBe(false);
    expect(isReadOnlyRest("POST", "/markdown/raw", { text: "a" })).toBe(false);
    expect(isReadOnlyRest("PUT", "/markdown", { text: "a" })).toBe(false);
    expect(isReadOnlyRest("POST", "/markdown?x=1", { text: "a" })).toBe(false);
    // and the transport really records a non-conforming call instead of sending it
    const t = mk();
    await t.rest("POST", "/markdown", { text: "a", context: "o/r" });
    expect(fetchMock).not.toHaveBeenCalled();
    await t.gh(["api", "markdown", "-f", "text=a", "-f", "context=o/r"]);
    expect(runMock).not.toHaveBeenCalled();
  });

  it("without dry-run, mutations hit the network", async () => {
    const t = mk(false);
    await t.graphql(M_THREAD, {});
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(readdirSync(root).includes(".astro")).toBe(false);
  });
});
