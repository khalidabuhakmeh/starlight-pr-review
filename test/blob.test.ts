import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ApiState } from "../src/shared/api.js";
import type { PrFile } from "../src/shared/types.js";
import { registerApi, type ApiDeps } from "../src/server/api.js";
import { BLOB_CSP, createChannel } from "../src/server/channel.js";
import { Guard } from "../src/server/guard.js";
import { createBlobAccess, lineReferences, type BlobAccess } from "../src/server/pr/blobs.js";
import { DriftGuard } from "../src/server/pr/drift.js";
import { HunkIndex } from "../src/server/pr/hunks.js";
import { StateStore } from "../src/server/state.js";

const P = "src/content/docs/";
const HEAD = "a".repeat(40);
const SECRET = "s3cret-value-1234567890";
const IMG = `${P}x/images/pic.svg`;
const files: PrFile[] = [
  { filename: IMG, status: "modified", additions: 0, deletions: 0, patchSource: "none" },
  { filename: `${P}x/images/new.png`, status: "added", additions: 0, deletions: 0, patchSource: "none" },
  { filename: `${P}x/images/gone.gif`, status: "removed", additions: 0, deletions: 0, patchSource: "none" },
  { filename: `${P}x/images/b.webp`, status: "renamed", previous_filename: `${P}x/images/a.webp`, additions: 0, deletions: 0, patchSource: "none" },
  { filename: `${P}x/images/big.png`, status: "added", additions: 0, deletions: 0, patchSource: "none" },
  { filename: `${P}x/images/vec.psd`, status: "added", additions: 0, deletions: 0, patchSource: "none" },
  { filename: "astro/astro.config.mjs", status: "modified", additions: 1, deletions: 1, patchSource: "api", patch: "@@ -1,2 +1,2 @@\n-a\n+b\n c" },
  { filename: "astro/big.json", status: "modified", additions: 5, deletions: 0, patchSource: "api", patch: "@@ -1,1 +1,2 @@\n" + "+x".repeat(150_000) + "\n+y\n" },
  { filename: `${P}x/page.md`, status: "modified", additions: 1, deletions: 0, patchSource: "api", patch: "@@ -1,1 +1,2 @@\n a\n+b" },
  { filename: "astro/public/rename-only.txt", status: "renamed", previous_filename: "astro/public/old.txt", additions: 0, deletions: 0, patchSource: "none" },
  // "Extensions" that are Object.prototype members must not pass the image allowlist (warp finding)
  ...["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"].map(
    (ext): PrFile => ({ filename: `${P}x/payload.${ext}`, status: "added", additions: 0, deletions: 0, patchSource: "none" }),
  ),
];
const bytes: Record<string, Buffer> = {
  [`head:${IMG}`]: Buffer.from("<svg>HEAD</svg>"),
  [`base:${IMG}`]: Buffer.from("<svg>BASE!!</svg>"),
  [`head:${P}x/images/new.png`]: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 255, 254]),
  [`base:${P}x/images/gone.gif`]: Buffer.from("GIF89a"),
  [`head:${P}x/images/b.webp`]: Buffer.from("NEW"),
  [`base:${P}x/images/a.webp`]: Buffer.from("OLD"),
};
const calls: string[] = [];
const blobs: BlobAccess = {
  async size(side, path) {
    calls.push(`size:${side}:${path}`);
    if (path.endsWith("big.png")) return 11 * 1024 * 1024;
    return bytes[`${side}:${path}`]?.length ?? null;
  },
  async read(side, path) {
    calls.push(`read:${side}:${path}`);
    return bytes[`${side}:${path}`] ?? null;
  },
  async references(path) {
    calls.push(`refs:${path}`);
    return path === IMG ? [{ path: `${P}x/page.md`, line: 7 }, { path: "docs/README.md", line: 1 }] : [];
  },
};

describe("GET /blob and /state binary metadata", () => {
  let server: http.Server;
  let port: number;
  let guard: Guard;
  let deps: ApiDeps;

  beforeEach(async () => {
    calls.length = 0;
    const root = realpathSync(mkdtempSync(join(tmpdir(), "prr-blob-")));
    guard = new Guard();
    const channel = createChannel({ guard, secret: SECRET });
    deps = {
      repo: { owner: "o", name: "r" },
      pr: { number: 1, headRefOid: HEAD, baseRefName: "main", url: "u", labels: [], title: "T", author: "me" },
      viewer: "me",
      dryRun: false,
      viewedStates: null,
      files,
      index: new HunkIndex(files),
      store: new StateStore({ root, repo: "o/r", pr: 1 }),
      drift: new DriftGuard({ getLocalHead: async () => HEAD, getPrHead: async () => HEAD }),
      client: {} as any,
      readSource: async (p) => (p === `${P}x/page.md` ? "---\ntitle: The Page\n---\n# h\n" : Promise.reject(new Error("nope"))),
      blobs,
    };
    registerApi(channel, { root, contentPrefix: "src/content/docs/", loadDeps: async () => deps });
    server = http.createServer((req, res) => channel.middleware(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as any).port;
    guard.setBound({ address: "127.0.0.1", port });
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  const get = (path: string, headers?: Record<string, string>) =>
    new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
      const r = http.request({ host: "127.0.0.1", port, path: `/__pr-review${path}`, headers: { host: `localhost:${port}`, "x-pr-review-secret": SECRET, "x-pr-review-binding": "o/r#1", ...headers } }, (res) => {
        const cs: Buffer[] = [];
        res.on("data", (c) => cs.push(c));
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(cs) }));
      });
      r.on("error", reject);
      r.end();
    });
  const q = (path: string, side = "head") => `/blob?path=${encodeURIComponent(path)}&side=${side}`;
  const lockedDown = (h: http.IncomingHttpHeaders) => {
    expect(h["content-security-policy"]).toBe(BLOB_CSP);
    expect(h["content-security-policy"]).toBe("default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["cache-control"]).toBe("no-store");
    expect(h["content-disposition"]).toMatch(/^inline; filename="[\w. -]+"$/);
  };

  it("serves both sides as raw bytes with the lockdown headers", async () => {
    const head = await get(q(IMG));
    expect(head.status).toBe(200);
    expect(head.headers["content-type"]).toBe("image/svg+xml");
    expect(head.body.toString()).toBe("<svg>HEAD</svg>");
    expect(head.headers["content-disposition"]).toBe('inline; filename="pic.svg"');
    lockedDown(head.headers);
    const base = await get(q(IMG, "base"));
    expect(base.body.toString()).toBe("<svg>BASE!!</svg>");
    expect(base.headers["content-type"]).toBe("image/svg+xml");
  });

  it("is binary-safe", async () => {
    const r = await get(q(`${P}x/images/new.png`));
    expect([...r.body]).toEqual([0x89, 0x50, 0x4e, 0x47, 0, 255, 254]);
    expect(r.headers["content-type"]).toBe("image/png");
  });

  it("added files have no base, deleted files have no head (404)", async () => {
    expect((await get(q(`${P}x/images/new.png`, "base"))).status).toBe(404);
    expect((await get(q(`${P}x/images/gone.gif`, "head"))).status).toBe(404);
    expect((await get(q(`${P}x/images/gone.gif`, "base"))).body.toString()).toBe("GIF89a");
  });

  it("a renamed file reads its previous path on the base side", async () => {
    const r = await get(q(`${P}x/images/b.webp`, "base"));
    expect(r.body.toString()).toBe("OLD");
    expect(calls).toContain(`read:base:${P}x/images/a.webp`);
    expect((await get(q(`${P}x/images/b.webp`, "head"))).body.toString()).toBe("NEW");
  });

  it("confines the path to files in the PR (422) and never accepts a rev", async () => {
    for (const p of ["../../etc/passwd", "/etc/passwd", `${P}x/../../x.svg`, "astro/public/not-in-pr.png", "a\0.png", `${IMG}:evil`, "HEAD~1:x.png"]) {
      const r = await get(q(p));
      expect(r.status, p).toBe(422);
      lockedDown(r.headers);
    }
    expect((await get(`/blob?path=${encodeURIComponent(IMG)}&side=${HEAD}`)).status).toBe(422);
    expect((await get(`/blob?path=${encodeURIComponent(IMG)}&side=main`)).status).toBe(422);
    expect((await get(`/blob?path=${encodeURIComponent(IMG)}&side=head&rev=HEAD~5`)).status).toBe(200);
    expect(calls.every((c) => !c.includes("HEAD~"))).toBe(true);
    expect((await get(`/blob?side=head`)).status).toBe(422);
  });

  it("allowlists content types: other files get 415", async () => {
    for (const p of [`${P}x/images/vec.psd`, "astro/astro.config.mjs", `${P}x/page.md`]) {
      const r = await get(q(p));
      expect(r.status, p).toBe(415);
      lockedDown(r.headers);
    }
  });

  it("Object.prototype member names are not image extensions (415, never served)", async () => {
    for (const ext of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      const p = `${P}x/payload.${ext}`;
      const r = await get(q(p));
      expect(r.status, p).toBe(415);
      lockedDown(r.headers);
    }
  });

  it("caps the size at 10 MB (413)", async () => {
    const r = await get(q(`${P}x/images/big.png`));
    expect(r.status).toBe(413);
    lockedDown(r.headers);
    expect(calls.some((c) => c.startsWith("read:"))).toBe(false);
  });

  it("requires the channel secret, Host check and guard", async () => {
    const noSecret = await get(q(IMG), { "x-pr-review-secret": "" });
    expect(noSecret.status).toBe(403);
    expect(noSecret.body.toString()).not.toContain("HEAD");
    lockedDown(noSecret.headers);
    expect((await get(q(IMG), { "x-pr-review-secret": "wrong" })).status).toBe(403);
    expect((await get(q(IMG), { host: "evil.example" })).status).toBe(403);
    expect((await get(q(IMG), { origin: "http://evil.example" })).status).toBe(403);
    guard.setBound({ address: "::", port });
    const off = await get(q(IMG));
    expect(off.status).toBe(403);
    lockedDown(off.headers);
  });

  describe("/state", () => {
    const state = async () => JSON.parse((await get("/state")).body.toString()) as ApiState;
    const by = (s: ApiState, p: string) => s.files.find((f) => f.path === p)!;

    it("adds binary metadata with sizes and usedOn (pages only, with url/title/line)", async () => {
      const s = await state();
      expect(by(s, IMG).binary).toEqual({
        kind: "image",
        mime: "image/svg+xml",
        headBytes: 15,
        baseBytes: 17,
        usedOn: [{ path: `${P}x/page.md`, url: "/x/page/", title: "The Page", line: 7 }],
      });
      expect(by(s, `${P}x/images/new.png`).binary).toMatchObject({ kind: "image", headBytes: 7 });
      expect(by(s, `${P}x/images/new.png`).binary!.baseBytes).toBeUndefined();
      expect(by(s, `${P}x/images/gone.gif`).binary).toMatchObject({ kind: "image", baseBytes: 6 });
      expect(by(s, `${P}x/images/gone.gif`).binary!.headBytes).toBeUndefined();
      expect(by(s, `${P}x/images/b.webp`).binary).toMatchObject({ headBytes: 3, baseBytes: 3 });
      expect(by(s, `${P}x/images/vec.psd`).binary).toMatchObject({ kind: "other" });
      expect(by(s, `${P}x/images/vec.psd`).binary!.mime).toBeUndefined();
    });

    it("computes metadata once per deps instance (warm /state is cheap)", async () => {
      await state();
      const n = calls.length;
      await state();
      expect(calls.length).toBe(n);
    });

    it("patch only for non-page text files, capped; never on pages, binaries or plain renames", async () => {
      const s = await state();
      expect(by(s, "astro/astro.config.mjs").patch).toBe("@@ -1,2 +1,2 @@\n-a\n+b\n c");
      expect(by(s, "astro/astro.config.mjs").binary).toBeUndefined();
      const big = by(s, "astro/big.json").patch!;
      expect(big.length).toBeLessThanOrEqual(200 * 1024);
      expect(big.startsWith("@@ -1,1 +1,2 @@")).toBe(true);
      expect(by(s, `${P}x/page.md`).patch).toBeUndefined();
      expect(by(s, `${P}x/page.md`).binary).toBeUndefined();
      expect(by(s, IMG).patch).toBeUndefined();
      expect(by(s, "astro/public/rename-only.txt").binary).toBeUndefined();
    });
  });
});

describe("lineReferences", () => {
  const md = `${P}a/b/page.mdx`;
  const target = `${P}a/b/images/pic.svg`;
  it("matches relative paths, public-style absolute paths and bare names", () => {
    expect(lineReferences(md, "![x](./images/pic.svg)", target)).toBe(true);
    expect(lineReferences(md, 'import pic from "./images/pic.svg";', target)).toBe(true);
    expect(lineReferences(md, '<img src="images/pic.svg" />', target)).toBe(true);
    expect(lineReferences(md, "![x](pic.svg)", target)).toBe(true);
  });
  it("rejects other files with a similar name or another directory", () => {
    expect(lineReferences(md, "![x](./images/other-pic.svg)", target)).toBe(false);
    expect(lineReferences(md, "![x](../elsewhere/images/pic.svg)", target)).toBe(false);
    expect(lineReferences(md, "![x](./images/pic.svg.png)", target)).toBe(false);
  });
});

describe("createBlobAccess against a real git repo", () => {
  const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
  it("reads bytes unchanged from head and merge-base, sizes, and finds references", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "prr-git-")));
    git(dir, "init", "-q", "-b", "main");
    mkdirSync(join(dir, "docs/images"), { recursive: true });
    writeFileSync(join(dir, "docs/images/p.png"), Buffer.from([0, 1, 2, 255, 254, 0]));
    writeFileSync(join(dir, "docs/a.md"), "x\n![p](./images/p.png)\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "base");
    const base = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-qb", "feature");
    writeFileSync(join(dir, "docs/images/p.png"), Buffer.from([9, 8, 7, 0, 0, 0, 200]));
    writeFileSync(join(dir, "docs/b.mdx"), "![](/docs/images/p.png)\nunrelated p.png2\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "head");
    const head = git(dir, "rev-parse", "HEAD");
    git(dir, "checkout", "-q", "main");
    writeFileSync(join(dir, "docs/main-only.txt"), "m");
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "main moved");
    const acc = createBlobAccess({ cwd: dir, headSha: head, mergeBase: async () => git(dir, "merge-base", "main", head) });
    expect([...(await acc.read("head", "docs/images/p.png"))!]).toEqual([9, 8, 7, 0, 0, 0, 200]);
    expect([...(await acc.read("base", "docs/images/p.png"))!]).toEqual([0, 1, 2, 255, 254, 0]);
    expect(await acc.size("base", "docs/images/p.png")).toBe(6);
    expect(await acc.size("head", "docs/images/p.png")).toBe(7);
    expect(await acc.size("head", "docs/missing.png")).toBeNull();
    expect(await acc.size("base", "docs/b.mdx")).toBeNull(); // added later
    expect(base).toBe(git(dir, "merge-base", "main", head)); // base side is the merge-base, not main's tip
    expect(await acc.size("base", "docs/main-only.txt")).toBeNull();
    const refs = await acc.references("docs/images/p.png");
    expect(refs).toEqual([{ path: "docs/a.md", line: 2 }, { path: "docs/b.mdx", line: 1 }]);
    // run from a subdirectory (as the launcher does for astro/): paths are still repo-relative
    const sub = createBlobAccess({ cwd: join(dir, "docs"), headSha: head, mergeBase: async () => null });
    expect(await sub.references("docs/images/p.png")).toEqual(refs);
    // a non-hex "sha" is refused outright
    const evil = createBlobAccess({ cwd: dir, headSha: "--output=/tmp/x", mergeBase: async () => "HEAD~1" });
    expect(await evil.size("head", "docs/a.md")).toBeNull();
    expect(await evil.read("base", "docs/a.md")).toBeNull();
  });
});
