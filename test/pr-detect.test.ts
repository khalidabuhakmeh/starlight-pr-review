import { describe, expect, it, vi } from "vitest";
import os from "node:os";
import { detectPr, detectPrDetailed, PrNotFoundError } from "../src/server/pr/detect.js";
import { createTransport } from "../src/server/github/transport.js";
import { createSwitchWatcher } from "../src/server/pr/switch.js";
import { pickForCommit } from "../src/shared/pr-detect.mjs";
import { ghFromFetch } from "./helpers/gh-fake.js";

const A = "a".repeat(40);
const B = "b".repeat(40);
const repo = { owner: "o", name: "r" };
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const pull = (number: number, ref: string, sha: string, state = "open") => ({ number, state, head: { sha, ref }, base: { ref: "main" }, html_url: `https://x/${number}`, labels: [] });

type Fx = { branch?: string | null; sha?: string; ghPrView?: unknown | null; rest?: Record<string, unknown>; origin?: string };
/** A fake local checkout (git + gh CLI) and a fake GitHub REST API behind the real `gh api` transport. */
function setup(fx: Fx) {
  const calls: string[][] = [];
  const run = (async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    if (cmd === "gh") {
      if (fx.ghPrView) return { code: 0, stdout: JSON.stringify(fx.ghPrView), stderr: "" };
      return { code: 1, stdout: "", stderr: "no pull requests found" };
    }
    if (args[0] === "symbolic-ref") return fx.branch ? { code: 0, stdout: `${fx.branch}\n`, stderr: "" } : { code: 1, stdout: "", stderr: "" };
    if (args[0] === "rev-parse") return { code: 0, stdout: `${fx.sha ?? A}\n`, stderr: "" };
    if (args[0] === "remote") return { code: 0, stdout: fx.origin ?? "git@github.com:o/r.git", stderr: "" };
    return { code: 1, stdout: "", stderr: "" };
  }) as any;
  const urls: string[] = [];
  const fetchMock = vi.fn(async (url: string) => {
    const p = url.replace("https://api.example", "");
    urls.push(p);
    const hit = Object.entries(fx.rest ?? {}).find(([k]) => p === k);
    return hit ? json(hit[1]) : json({ message: "Not Found" }, 404);
  });
  const transport = createTransport({ root: os.tmpdir(), pr: "detect", dryRun: false, ghRun: ghFromFetch(fetchMock as any) });
  return { run, transport, calls, urls, detect: (env: NodeJS.ProcessEnv = {}) => detectPrDetailed(repo, transport, { env, run }) };
}
const ghView = (n: number, ref: string, state = "OPEN") => ({ number: n, headRefOid: A, headRefName: ref, baseRefName: "main", url: "u", labels: [], state });

describe("detectPr order", () => {
  it("1. PR_REVIEW_PR wins over the branch", async () => {
    const s = setup({ branch: "feature/x", ghPrView: ghView(7, "other") });
    const r = await s.detect({ PR_REVIEW_PR: "7" });
    expect(r).toMatchObject({ via: "env", meta: { number: 7 } });
    expect(s.calls.find((c) => c[0] === "gh")).toEqual(["gh", "pr", "view", "7", "--repo", "o/r", "--json", expect.any(String)]);
  });
  it("1b. PR_REVIEW_PR falls back to REST and rejects non-numbers / unknown PRs", async () => {
    const s = setup({ branch: "b", rest: { "/repos/o/r/pulls/9": pull(9, "b", A) } });
    expect((await s.detect({ PR_REVIEW_PR: "9" })).meta.number).toBe(9);
    await expect(s.detect({ PR_REVIEW_PR: "9; rm" })).rejects.toThrow(/PR number/);
    await expect(s.detect({ PR_REVIEW_PR: "10" })).rejects.toThrow(/PR #10 not found/);
  });
  it("2. current branch via gh pr view, reported with the reason", async () => {
    const s = setup({ branch: "feature/x", ghPrView: ghView(12, "feature/x") });
    expect(await s.detect()).toMatchObject({ via: "branch-gh", reason: "open PR for branch feature/x", meta: { number: 12 } });
    expect(s.urls).toEqual([]); // no REST needed
  });
  it("2b. gh says the branch's PR is merged: not used; REST by branch is asked next", async () => {
    const s = setup({ branch: "feature/x", ghPrView: ghView(5, "feature/x", "MERGED"), rest: { "/repos/o/r/pulls?head=o%3Afeature%2Fx&state=open": [pull(6, "feature/x", A)] } });
    expect(await s.detect()).toMatchObject({ via: "branch-rest", meta: { number: 6 } });
  });
  it("3. REST by branch: tries the repo owner and the origin owner; branch is URL-encoded", async () => {
    const s = setup({ branch: "fix/a b&c=d", origin: "git@github.com:me/r.git", rest: { "/repos/o/r/pulls?head=me%3Afix%2Fa%20b%26c%3Dd&state=open": [pull(3, "fix/a b&c=d", A)] } });
    expect(await s.detect()).toMatchObject({ via: "branch-rest", meta: { number: 3, headRefName: "fix/a b&c=d" } });
    expect(s.urls.length).toBe(2);
  });
  it("4. detached HEAD: by commit, the open PR whose head is HEAD", async () => {
    const s = setup({ branch: null, rest: { [`/repos/o/r/commits/${A}/pulls`]: [pull(2, "x", B), pull(3, "y", A), pull(4, "z", A, "closed")] } });
    const r = await s.detect();
    expect(r).toMatchObject({ via: "commit", meta: { number: 3 }, reason: `open PR whose head is commit ${A.slice(0, 7)}` });
    expect(s.calls.filter((c) => c[0] === "gh")).toEqual([]); // no `gh pr view` while detached
  });
  it("4b. by commit when the branch lookup finds nothing: the single open PR containing HEAD", async () => {
    const s = setup({ branch: "local-only", rest: { [`/repos/o/r/commits/${A}/pulls`]: [pull(8, "topic", B)] } });
    expect(await s.detect()).toMatchObject({ via: "commit", meta: { number: 8 }, reason: `open PR containing commit ${A.slice(0, 7)}` });
  });
  it("4c. several containing PRs: the one whose head ref matches the branch", async () => {
    const s = setup({ branch: "topic", rest: { [`/repos/o/r/commits/${A}/pulls`]: [pull(8, "other", B), pull(9, "topic", B)] } });
    expect((await s.detect()).meta.number).toBe(9);
  });
  it("4d. several and no ref match: ambiguous, fails with the candidates instead of guessing", async () => {
    const s = setup({ branch: null, rest: { [`/repos/o/r/commits/${A}/pulls`]: [pull(8, "p", B), pull(9, "q", B)] } });
    const e = await s.detect().catch((x) => x);
    expect(e).toBeInstanceOf(PrNotFoundError);
    expect(e.candidates).toEqual([8, 9]);
    expect(e.message).toMatch(/several \(#8, #9\)/);
  });
  it("5. nothing found: message lists what was tried and how to pick a PR", async () => {
    const s = setup({ branch: "feature/x", rest: { [`/repos/o/r/commits/${A}/pulls`]: [] } });
    const e = await s.detect().catch((x) => x);
    expect(e).toBeInstanceOf(PrNotFoundError);
    expect(e).toMatchObject({ incomplete: false, branch: "feature/x", sha: A, code: "no-pr" });
    expect(e.message).toContain("No open PR found for branch feature/x");
    for (const t of ["PR_REVIEW_PR is not set", "gh pr view for branch feature/x", "open PRs with head o:feature/x", `open PRs for commit ${A.slice(0, 7)}: none`]) expect(e.message).toContain(t);
    expect(e.message).toContain("PR_REVIEW_PR=<number>");
    expect(e.message).toContain("npx starlight-pr-review <number>");
  });
  it("5b. detached HEAD with no PR says so", async () => {
    const e = await setup({ branch: null, rest: { [`/repos/o/r/commits/${A}/pulls`]: [] } }).detect().catch((x) => x);
    expect(e.message).toContain(`detached HEAD ${A.slice(0, 7)}`);
    expect(e.message).toContain("detached HEAD");
  });
  it("detectPr still returns plain PR metadata", async () => {
    const s = setup({ branch: "f", ghPrView: ghView(1, "f") });
    expect((await detectPr(repo, s.transport, { env: {}, run: s.run })).number).toBe(1);
  });
});

describe("security", () => {
  it("a HEAD that is not hex is never put into an API path", async () => {
    const s = setup({ branch: null, sha: "../../../etc/passwd; rm -rf" });
    const e = await s.detect().catch((x) => x);
    expect(e).toBeInstanceOf(PrNotFoundError);
    expect(s.urls).toEqual([]);
    expect(e.message).toContain("commit lookup skipped");
  });
  it("a hostile branch name stays one argv element / one encoded query value, and no shell is involved", async () => {
    const evil = "x$(touch pwn)`id`;&|";
    const s = setup({ branch: evil });
    await s.detect().catch(() => undefined);
    for (const c of s.calls) expect(["gh", "git"]).toContain(c[0]);
    for (const u of s.urls) if (u.includes("head=")) expect(u).toContain(encodeURIComponent(`o:${evil}`));
    expect(s.urls.every((u) => !/[`$;|]/.test(u.split("?")[0]!))).toBe(true);
  });
  it("branch names with newlines are ignored as data (treated as detached)", async () => {
    const s = setup({ branch: "a\nb" });
    const e = await s.detect().catch((x) => x);
    expect(e.branch).toBeNull();
  });
});

describe("pickForCommit", () => {
  it("ignores closed PRs and malformed entries", () => {
    expect(pickForCommit([pull(1, "a", A, "closed"), null, {}], A, "a")).toBeNull();
    expect(pickForCommit("nope", A, null)).toBeNull();
  });
  it("prefers an exact head match over containment", () => {
    expect(pickForCommit([pull(1, "a", B), pull(2, "b", A)], A, null)).toMatchObject({ pr: { number: 2 } });
  });
});

describe("branch switch watcher", () => {
  const mk = (fx: Fx, baseline = { branch: "feature/x" as string | null, sha: A as string | null }) => {
    const s = setup(fx);
    const watch = createSwitchWatcher({ root: os.tmpdir(), repo, rest: (m, p) => s.transport.rest(m, p), reviewing: 12, baseline, run: s.run });
    return { s, watch };
  };
  it("same branch: no notice and no gh/REST traffic", async () => {
    const { s, watch } = mk({ branch: "feature/x" });
    expect(await watch.status()).toMatchObject({ changed: false, pr: null, reviewing: 12 });
    expect(s.calls.filter((c) => c[0] === "gh")).toEqual([]);
    expect(s.urls).toEqual([]);
  });
  it("new branch with another PR: reported once per change (debounced)", async () => {
    const { s, watch } = mk({ branch: "other", ghPrView: ghView(30, "other") });
    const a = await watch.status();
    const b = await watch.status();
    const c = await watch.status();
    expect(a).toMatchObject({ changed: true, branch: "other", pr: { number: 30 } });
    expect(b.pr?.number).toBe(30);
    expect(c.pr?.number).toBe(30);
    expect(s.calls.filter((x) => x[0] === "gh").length).toBe(1);
  });
  it("new branch without a PR: changed with pr null and no error", async () => {
    const { watch } = mk({ branch: "scratch" });
    expect(await watch.status()).toMatchObject({ changed: true, pr: null, branch: "scratch" });
  });
  it("a different branch is looked up again; a lookup error is retried after the TTL, not forever", async () => {
    let t = 0;
    const s = setup({ branch: "a1" });
    const rest = vi.fn(async () => ({ status: 500, body: {} }));
    const watch = createSwitchWatcher({ root: os.tmpdir(), repo, rest, reviewing: 12, baseline: { branch: "feature/x", sha: A }, run: s.run, now: () => t });
    await watch.status();
    const n = rest.mock.calls.length;
    await watch.status();
    expect(rest.mock.calls.length).toBe(n); // cached
    t = 31_000;
    await watch.status();
    expect(rest.mock.calls.length).toBeGreaterThan(n);
  });
});
