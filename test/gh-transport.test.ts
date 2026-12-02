import { mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { assertEndpoint, createGhApi, parseInclude, type GhRunner } from "../src/server/github/gh-api.js";
import { isValidHost, parseRemoteHost, resolveHost } from "../src/server/github/host.js";
import { createTransport } from "../src/server/github/transport.js";

const resp = (status: number, headers: Record<string, string>, body: string | Buffer = "") =>
  Buffer.concat([Buffer.from(`HTTP/2.0 ${status} X\r\n${Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`), Buffer.from(body)]);
const ok = (stdout: Buffer | string, code = 0) => ({ code, stdout: Buffer.from(stdout), stderr: "" });

describe("gh api transport", () => {
  it("REST GET: argv is a fixed array with --hostname, --include and no body", async () => {
    const run = vi.fn<GhRunner>(async () => ok(resp(200, { ETag: '"abc"', "X-RateLimit-Remaining": "4999" }, '{"a":1}')));
    const api = createGhApi({ host: "ghe.example.com", run });
    const r = await api.rest("GET", "/repos/o/r/pulls/1?x=1");
    expect(r).toEqual({ status: 200, headers: { etag: '"abc"', "x-ratelimit-remaining": "4999" }, body: { a: 1 } });
    const [cmd, args, opts] = run.mock.calls[0]!;
    expect(cmd).toBe("gh");
    expect(args.slice(0, 3)).toEqual(["api", "/repos/o/r/pulls/1?x=1", "--method"]);
    expect(args).toContain("--include");
    expect(args.slice(args.indexOf("--hostname"), args.indexOf("--hostname") + 2)).toEqual(["--hostname", "ghe.example.com"]);
    expect(args).not.toContain("--input");
    expect(opts!.input).toBeUndefined();
  });

  it("REST body goes over stdin, never argv", async () => {
    const run = vi.fn<GhRunner>(async () => ok(resp(201, {}, '{"id":9}')));
    const api = createGhApi({ host: "github.com", run });
    const secretish = "x".repeat(100_000);
    const r = await api.rest("POST", "/repos/o/r/issues/1/comments", { body: secretish });
    expect(r.status).toBe(201);
    const [, args, opts] = run.mock.calls[0]!;
    expect(args.slice(args.indexOf("--input"), args.indexOf("--input") + 2)).toEqual(["--input", "-"]);
    expect(JSON.parse(opts!.input!)).toEqual({ body: secretish });
    expect(args.join(" ").length).toBeLessThan(500);
    expect(args).not.toContain("-F");
    expect(args).not.toContain("-f");
  });

  it("passes Accept for raw content and returns binary bodies byte for byte", async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x0d, 0x0a, 0x0d, 0x0a, 0x80]);
    const run = vi.fn<GhRunner>(async () => ok(resp(200, { "Content-Type": "application/octet-stream" }, png)));
    const api = createGhApi({ host: "github.com", run });
    const r = await api.rest("GET", "/repos/o/r/contents/a.png?ref=abc", undefined, { accept: "application/vnd.github.raw+json", binary: true });
    expect(Buffer.isBuffer(r.body)).toBe(true);
    expect((r.body as Buffer).equals(png)).toBe(true);
    expect(run.mock.calls[0]![1]).toContain("Accept: application/vnd.github.raw+json");
  });

  it("returns non-2xx responses with status and GitHub's message", async () => {
    const run = vi.fn<GhRunner>(async () => ({ code: 1, stdout: resp(404, {}, '{"message":"Not Found"}'), stderr: "gh: Not Found (HTTP 404)" }));
    const r = await createGhApi({ host: "github.com", run }).rest("GET", "/repos/o/nope");
    expect(r.status).toBe(404);
    expect(r.body).toEqual({ message: "Not Found" });
  });

  it("surfaces REST rate limits as a transient error with the reset time", async () => {
    const run = vi.fn<GhRunner>(async () => ({ code: 1, stdout: resp(403, { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": "1800000000" }, '{"message":"API rate limit exceeded"}'), stderr: "" }));
    await expect(createGhApi({ host: "github.com", run }).rest("GET", "/repos/o/r")).rejects.toMatchObject({ name: "GitHubError", message: expect.stringMatching(/rate limit exceeded.*2027/), info: { status: 403, transient: true } });
  });

  it("GraphQL: query and variables go over stdin as JSON, no -F, short argv", async () => {
    const run = vi.fn<GhRunner>(async () => ok(resp(200, {}, '{"data":{"viewer":{"login":"me"}}}')));
    const api = createGhApi({ host: "github.com", run });
    const query = "query($n:Int!){ viewer{login} } # " + "q".repeat(60_000);
    const r = await api.graphql(query, { n: 1, path: "@/etc/passwd" });
    expect(r.body.data.viewer.login).toBe("me");
    const [, args, opts] = run.mock.calls[0]!;
    expect(args.slice(0, 2)).toEqual(["api", "graphql"]);
    expect(args.slice(args.indexOf("--input"), args.indexOf("--input") + 2)).toEqual(["--input", "-"]);
    expect(args).not.toContain("-F");
    expect(args.join(" ")).not.toContain("qqqq");
    expect(JSON.parse(opts!.input!)).toEqual({ query, variables: { n: 1, path: "@/etc/passwd" } });
  });

  it("GraphQL errors in a non-zero exit are still parsed", async () => {
    const run = vi.fn<GhRunner>(async () => ({ code: 1, stdout: resp(200, {}, '{"errors":[{"message":"boom"}]}'), stderr: "gh: boom" }));
    const r = await createGhApi({ host: "github.com", run }).graphql("query{x}");
    expect(r.body.errors[0].message).toBe("boom");
  });

  it("a missing or unauthenticated gh is an error carrying gh's message", async () => {
    const run = vi.fn<GhRunner>(async () => ({ code: 4, stdout: Buffer.alloc(0), stderr: "To get started with GitHub CLI, please run:  gh auth login\n" }));
    await expect(createGhApi({ host: "github.com", run }).graphql("query{x}")).rejects.toThrow(/gh auth login/);
  });

  it("a timeout (runner reports -1) is a transient error and the timeout is passed to the runner", async () => {
    const run = vi.fn<GhRunner>(async () => ({ code: -1, stdout: Buffer.alloc(0), stderr: "timed out" }));
    const api = createGhApi({ host: "github.com", run, timeoutMs: 1234 });
    await expect(api.rest("GET", "/repos/o/r")).rejects.toMatchObject({ info: { transient: true } });
    expect(run.mock.calls[0]![2]!.timeoutMs).toBe(1234);
  });

  it("caps concurrent gh processes", async () => {
    let active = 0;
    let peak = 0;
    const run: GhRunner = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return ok(resp(200, {}, "{}"));
    };
    const api = createGhApi({ host: "github.com", run, maxConcurrency: 3 });
    await Promise.all(Array.from({ length: 20 }, (_, i) => api.rest("GET", `/repos/o/r/pulls/${i}`)));
    expect(peak).toBe(3);
  });

  it("pagination loops keep working over the transport (page 1 full, page 2 short)", async () => {
    const { loadFiles } = await import("../src/server/pr/files.js");
    const mk = (n: number, off = 0) => JSON.stringify(Array.from({ length: n }, (_, i) => ({ filename: `f${off + i}`, status: "modified", additions: 0, deletions: 0 })));
    const run = vi.fn<GhRunner>(async (_c, args) => ok(resp(200, {}, args[1]!.includes("page=1") ? mk(2) : mk(1, 2))));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-gh-")));
    const t = createTransport({ root, pr: 1, dryRun: false, ghRun: run, host: "github.com" });
    const files = await loadFiles({ transport: t, repo: { owner: "o", name: "r" }, pr: 1, headSha: "a".repeat(40), baseRef: "main", perPage: 2 });
    expect(files.map((f) => f.filename)).toEqual(["f0", "f1", "f2"]);
    expect(run).toHaveBeenCalledTimes(2);
  });
});

describe("argument injection", () => {
  const run = vi.fn<GhRunner>(async () => ok(resp(200, {}, "{}")));
  const api = createGhApi({ host: "github.com", run });
  it.each(["--hostname", "-X", "repos/o/r", "//evil.example/x", "https://evil.example/x", "/repos/o/r --jq .", "/repos/{owner}/{repo}", "/repos/o/../../x", "/repos/o/r\n--method", "/repos/o/r#x", "/repos\\o", ""])("rejects path %j", async (p) => {
    await expect(api.rest("GET", p)).rejects.toThrow(/invalid GitHub API path/);
    expect(run).not.toHaveBeenCalled();
  });
  it("rejects odd methods and Accept headers", async () => {
    await expect(api.rest("GET --input /etc/passwd", "/repos/o/r")).rejects.toThrow(/method/);
    await expect(api.rest("GET", "/repos/o/r", undefined, { accept: "x\r\nAuthorization: y" })).rejects.toThrow(/Accept/);
  });
  it("accepts what encodeURIComponent produces", () => {
    expect(() => assertEndpoint(`/repos/o/r/contents/${["a b", "ü.md", "x'(1)!*"].map(encodeURIComponent).join("/")}?ref=abc`)).not.toThrow();
    expect(() => assertEndpoint(`/repos/o/r/compare/${"a".repeat(40)}...${"b".repeat(40)}`)).not.toThrow();
  });
  it("rejects hosts that could become flags", () => {
    expect(() => createGhApi({ host: "--hostname", run })).toThrow(/invalid GitHub host/);
    expect(isValidHost("ghe.corp.example:8443")).toBe(true);
    expect(isValidHost("-x")).toBe(false);
  });
});

describe("host", () => {
  it("parses hosts from remotes", () => {
    expect(parseRemoteHost("git@ghe.example.com:o/r.git")).toBe("ghe.example.com");
    expect(parseRemoteHost("https://user:pw@GitHub.com/o/r.git")).toBe("github.com");
    expect(parseRemoteHost("ssh://git@ghe.example.com:2222/o/r")).toBe("ghe.example.com");
    expect(parseRemoteHost("https://ghe.example.com:8443/o/r")).toBe("ghe.example.com:8443");
    expect(parseRemoteHost("nonsense")).toBeNull();
  });
  it("GH_HOST wins over the remote; the remote wins over the default", async () => {
    const run = vi.fn(async () => ({ code: 0, stdout: "git@ghe.example.com:o/r.git\n", stderr: "" }));
    expect(await resolveHost({ env: { GH_HOST: "Other.example.com" }, run: run as any })).toBe("other.example.com");
    expect(run).not.toHaveBeenCalled();
    expect(await resolveHost({ env: {}, run: run as any })).toBe("ghe.example.com");
    expect(await resolveHost({ env: {}, run: (async () => ({ code: 1, stdout: "", stderr: "" })) as any })).toBe("github.com");
    await expect(resolveHost({ env: { GH_HOST: "-x" } })).rejects.toThrow(/GH_HOST/);
  });
});

describe("parseInclude", () => {
  it("handles LF-only separators and rejects non-HTTP output", () => {
    expect(parseInclude(Buffer.from("HTTP/1.1 200 OK\nA: b\n\nbody"))).toMatchObject({ status: 200, headers: { a: "b" } });
    expect(parseInclude(Buffer.from("gh: nope"))).toBeNull();
  });
});

describe("dry run over the gh transport", () => {
  it("reads go through gh, writes never spawn a process", async () => {
    const run = vi.fn<GhRunner>(async () => ok(resp(200, {}, '{"data":{}}')));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-gh-dry-")));
    const t = createTransport({ root, pr: 3, dryRun: true, ghRun: run, host: "github.com", now: () => new Date("2026-12-02T10:00:00.000Z") });
    await t.graphql("query{viewer{login}}");
    await t.rest("GET", "/repos/o/r/pulls/3");
    expect(run).toHaveBeenCalledTimes(2);
    await t.graphql("mutation($input:X!){ addPullRequestReviewThread(input:$input){ thread{ id } } }", { input: {} });
    await t.rest("POST", "/repos/o/r/issues/3/comments", { body: "x" });
    await t.rest("DELETE", "/repos/o/r/issues/comments/1");
    expect(run).toHaveBeenCalledTimes(2);
    expect(readdirSync(join(root, ".astro/pr-review/3/dry-run")).length).toBe(3);
  });
});
