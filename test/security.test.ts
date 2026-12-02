import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { itLink, symlinkDir } from "./helpers/symlink.js";
import { createChannel } from "../src/server/channel.js";
import { confinePath, run, writeBodyFile } from "../src/server/exec.js";
import { configHostIsLoopback, Guard, isLoopbackAddress } from "../src/server/guard.js";
import { clearSecrets, createLogger, redact, redactString, registerSecret } from "../src/server/log.js";

const GHP = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const PAT = "github_pat_" + "11ABCDEFG0abcdefghij_KLMNOPQRSTUVWXYZ0123456789";

describe("redactor", () => {
  afterEach(() => clearSecrets());
  it("masks every token format", () => {
    for (const t of [GHP, "gho_" + "x".repeat(36), "ghu_" + "y".repeat(36), "ghs_" + "z".repeat(36), "ghr_" + "w".repeat(36), PAT]) {
      expect(redactString(`before ${t} after`)).toBe("before [REDACTED] after");
    }
  });
  it("masks the exact registered value, in strings and deep objects", () => {
    registerSecret("my-very-custom-token-value");
    const out = redact({ a: ["x my-very-custom-token-value y"], nested: { Authorization: "Bearer abc", ok: 1 } });
    expect(JSON.stringify(out)).not.toContain("my-very-custom-token-value");
    expect(out.nested.Authorization).toBe("[REDACTED]");
    expect(out.nested.ok).toBe(1);
  });
  it("masks Authorization header text and Error messages, survives cycles", () => {
    const o: any = { msg: "Authorization: Bearer abcdef123456" };
    o.self = o;
    const r = redact(o);
    expect(r.msg).not.toContain("abcdef123456");
    expect(r.self).toBe(r);
    expect(redact(new Error(`boom ${GHP}`)).message).not.toContain(GHP);
  });
  it("logger redacts", () => {
    const lines: string[] = [];
    const log = createLogger({ info: (s: string) => lines.push(s), warn: () => {}, error: () => {} });
    log.info("token", GHP, { t: PAT });
    expect(lines.join()).not.toMatch(/ghp_|github_pat_/);
  });
});

describe("token", () => {
  it("the package has no token handling: no Authorization header, no `gh auth token`", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
    const src = walk("src/server").filter((f) => f.endsWith(".ts"));
    for (const f of src) {
      const text = readFileSync(f, "utf8");
      expect(text, f).not.toMatch(/GITHUB_TOKEN|api\.github\.com|authHeader|"auth", "token"/);
      expect(text.replace(/\/\/.*|\/\*[\s\S]*?\*\//g, ""), f).not.toMatch(/authorization:\s/i);
    }
  });
});

describe("exec", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "prr-")));
  });
  it("confinePath accepts paths under .astro/pr-review and rejects ../", () => {
    expect(confinePath("12/state.json", { root })).toBe(join(root, ".astro/pr-review/12/state.json"));
    expect(() => confinePath("../../etc/passwd", { root })).toThrow(/escapes/);
    expect(() => confinePath("/etc/passwd", { root })).toThrow(/escapes/);
    expect(() => confinePath("a/../../x", { root })).toThrow(/escapes/);
  });
  itLink("confinePath rejects symlink escapes", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "prr-out-")));
    mkdirSync(join(root, ".astro/pr-review"), { recursive: true });
    symlinkDir(outside, join(root, ".astro/pr-review/link"));
    expect(() => confinePath("link/x.json", { root })).toThrow(/escapes/);
    expect(() => confinePath("link", { root })).toThrow(/escapes/);
  });
  itLink("rejects when .astro/pr-review itself is a symlink out of the project", () => {
    const outside = realpathSync(mkdtempSync(join(tmpdir(), "prr-out-")));
    mkdirSync(join(root, ".astro"), { recursive: true });
    symlinkDir(outside, join(root, ".astro/pr-review"));
    expect(() => confinePath("x", { root })).toThrow(/outside the project/);
  });
  it("writeBodyFile is 0600 under tmp and deleted on dispose", () => {
    const f = writeBodyFile("hello", { root });
    expect(f.path.startsWith(join(root, ".astro/pr-review/tmp"))).toBe(true);
    expect(readFileSync(f.path, "utf8")).toBe("hello");
    // POSIX modes are not enforced on Windows (files report 0o666); the cleanup assertions below still run there.
    if (process.platform !== "win32") expect(statSync(f.path).mode & 0o777).toBe(0o600);
    f.dispose();
    expect(existsSync(f.path)).toBe(false);
  });
  it("run only allows gh/git and never uses a shell", async () => {
    expect(() => run("sh" as any, ["-c", "id"])).toThrow(/not allowed/);
    const r = await run("git", ["--version; echo injected"]);
    expect(r.code).not.toBe(0);
    expect(r.stdout).not.toContain("injected");
    expect((await run("git", ["--version"])).stdout).toMatch(/^git version/);
  });
});

describe("guard", () => {
  it("accepts loopback, rejects 0.0.0.0, ::, and a LAN IP", () => {
    for (const a of ["::1", "127.0.0.1", "127.5.5.5", "localhost", "[::1]", "::ffff:127.0.0.1"]) expect(isLoopbackAddress(a), a).toBe(true);
    for (const a of ["0.0.0.0", "::", "192.168.1.20", "10.0.0.5", "8.8.8.8", "::ffff:192.168.1.1", "", "evil.com", "127.0.0.1.evil.com"]) {
      expect(isLoopbackAddress(a), a).toBe(false);
    }
  });
  it("is denied until a loopback bind is confirmed", () => {
    const g = new Guard();
    expect(g.enabled).toBe(false);
    expect(g.status()).toEqual({ enabled: false, reason: "pending" });
    g.setBound({ address: "::", port: 4321 });
    expect(g.enabled).toBe(false);
    expect(g.status()).toEqual({ enabled: false, reason: "non-loopback" });
    g.setBound({ address: "::1", port: 4321 });
    expect(g.enabled).toBe(true);
    expect([...g.allowedHosts()].sort()).toEqual(["127.0.0.1:4321", "[::1]:4321", "localhost:4321"]);
  });
  it("config host indicator", () => {
    expect(configHostIsLoopback(undefined)).toBe(true);
    expect(configHostIsLoopback(false)).toBe(true);
    expect(configHostIsLoopback(true)).toBe(false);
    expect(configHostIsLoopback("0.0.0.0")).toBe(false);
    expect(configHostIsLoopback("127.0.0.1")).toBe(true);
  });
});

describe("channel", () => {
  let server: http.Server;
  let port: number;
  let guard: Guard;
  let channel: ReturnType<typeof createChannel>;
  const SECRET = "s3cret-value-1234567890";

  beforeEach(async () => {
    guard = new Guard();
    channel = createChannel({ guard, secret: SECRET, maxBodyBytes: 1024 });
    channel.route("POST", "/echo", ({ body }) => ({ body: { got: body } }));
    server = http.createServer((req, res) => channel.middleware(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as any).port;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  function req(opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string }) {
    return new Promise<{ status: number; json: any }>((resolve, reject) => {
      const r = http.request(
        { host: "127.0.0.1", port, method: opts.method ?? "GET", path: opts.path ?? "/__pr-review/status", headers: opts.headers },
        (res) => {
          const cs: Buffer[] = [];
          res.on("data", (c) => cs.push(c));
          res.on("end", () => {
            const t = Buffer.concat(cs).toString();
            let json: any;
            try {
              json = JSON.parse(t);
            } catch {
              json = t;
            }
            resolve({ status: res.statusCode!, json });
          });
        },
      );
      r.on("error", reject);
      r.end(opts.body);
    });
  }
  const good = () => ({ host: `localhost:${port}`, "x-pr-review-secret": SECRET });
  const goodPost = () => ({ ...good(), origin: `http://localhost:${port}`, "content-type": "application/json" });
  const post = (headers: Record<string, string>, body: string) => req({ method: "POST", path: "/__pr-review/echo", headers, body });

  it("serves only a data-free status while the guard is not loopback", async () => {
    guard.setBound({ address: "::", port });
    expect(await req({ headers: { host: "192.168.1.9:4321" } })).toEqual({ status: 200, json: { enabled: false, reason: "non-loopback" } });
    expect((await req({ path: "/__pr-review/other", headers: good() })).status).toBe(403);
    expect((await post(goodPost(), "{}")).status).toBe(403);
  });

  it("bootstrap is never served while the guard is not loopback (the secret is never exposed)", async () => {
    guard.setBound({ address: "::", port });
    const r = await req({ path: "/__pr-review/bootstrap", headers: { host: `localhost:${port}`, "sec-fetch-site": "same-origin" } });
    expect(r.status).toBe(403);
    expect(JSON.stringify(r.json)).not.toContain(SECRET);
  });

  it("is denied before the server has started", async () => {
    expect((await req({ headers: good() })).json).toEqual({ enabled: false, reason: "pending" });
    expect((await post(goodPost(), "{}")).status).toBe(403);
  });

  describe("when loopback", () => {
    beforeEach(() => guard.setBound({ address: "127.0.0.1", port }));

    it("accepts a correct request on every allowed Host form", async () => {
      for (const h of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) {
        const r = await req({ headers: { ...good(), host: h } });
        expect(r.status, h).toBe(200);
        expect(r.json).toEqual({ enabled: true });
      }
    });
    it("rejects a bad Host (DNS rebinding), including a wrong port", async () => {
      for (const h of ["evil.com", `evil.com:${port}`, `localhost:${port + 1}`, "localhost"]) {
        expect((await req({ headers: { ...good(), host: h } })).status, h).toBe(403);
      }
    });
    it("rejects bad Origin; POST without Origin is 403", async () => {
      expect((await req({ headers: { ...good(), origin: "http://evil.com" } })).status).toBe(403);
      expect((await req({ headers: { ...good(), origin: `https://localhost:${port}` } })).status).toBe(403);
      const { origin: _o, ...noOrigin } = goodPost();
      expect((await post(noOrigin, "{}")).status).toBe(403);
      expect((await post({ ...goodPost(), origin: "http://evil.com" }, "{}")).status).toBe(403);
    });
    it("rejects missing or wrong secret", async () => {
      const { "x-pr-review-secret": _s, ...noSecret } = good();
      expect((await req({ headers: noSecret })).status).toBe(403);
      expect((await req({ headers: { ...good(), "x-pr-review-secret": "wrong" } })).status).toBe(403);
      expect((await req({ headers: { ...good(), "x-pr-review-secret": SECRET + "x" } })).status).toBe(403);
    });
    it("accepts JSON, rejects non-JSON (415) and malformed JSON (400)", async () => {
      expect(await post(goodPost(), '{"a":1}')).toEqual({ status: 200, json: { got: { a: 1 } } });
      expect((await post({ ...goodPost(), "content-type": "text/plain" }, "hi")).status).toBe(415);
      expect((await post({ ...goodPost(), "content-type": "application/x-www-form-urlencoded" }, "a=1")).status).toBe(415);
      expect((await post(goodPost(), "{nope")).status).toBe(400);
    });
    it("caps the body while streaming (413)", async () => {
      expect((await post(goodPost(), JSON.stringify({ x: "a".repeat(4096) }))).status).toBe(413);
    });
    it("caps chunked bodies that have no Content-Length (413)", async () => {
      const status = await new Promise<number>((resolve) => {
        const r = http.request(
          { host: "127.0.0.1", port, method: "POST", path: "/__pr-review/echo", headers: { ...goodPost(), "transfer-encoding": "chunked" } },
          (res) => {
            res.resume();
            resolve(res.statusCode!);
          },
        );
        r.on("error", () => resolve(-1));
        r.write('{"x":"' + "a".repeat(700));
        setTimeout(() => {
          r.write("b".repeat(700));
          r.end('"}');
        }, 20);
      });
      expect(status).toBe(413);
    });
    it("404 for unknown routes", async () => {
      expect((await req({ path: "/__pr-review/nope", headers: good() })).status).toBe(404);
    });
    it("the injected script carries no secret", () => {
      expect(channel.scriptSource()).not.toContain(SECRET);
      expect(channel.scriptSource()).toContain("/__pr-review");
    });
    describe("GET /bootstrap", () => {
      const boot = (h: Record<string, string>) => req({ path: "/__pr-review/bootstrap", headers: { host: `localhost:${port}`, ...h } });
      it("hands the secret to a same-origin fetch, uncached and without CORS headers", async () => {
        const r = await new Promise<http.IncomingMessage & { body: string }>((resolve) => {
          http.get({ host: "127.0.0.1", port, path: "/__pr-review/bootstrap", headers: { host: `localhost:${port}`, "sec-fetch-site": "same-origin" } }, (res) => {
            let b = "";
            res.on("data", (c) => (b += c));
            res.on("end", () => resolve(Object.assign(res, { body: b })));
          });
        });
        expect(r.statusCode).toBe(200);
        expect(JSON.parse(r.body)).toMatchObject({ secret: SECRET, prefix: "/__pr-review" });
        expect(r.headers["cache-control"]).toBe("no-store");
        expect(Object.keys(r.headers).filter((k) => k.startsWith("access-control-"))).toEqual([]);
      });
      it("is refused without Sec-Fetch-Site: same-origin (cross-site, same-site, none, absent)", async () => {
        for (const v of ["cross-site", "same-site", "none", undefined]) {
          expect((await boot(v ? { "sec-fetch-site": v } : {})).status, String(v)).toBe(403);
        }
      });
      it("is refused for a bad Host or a bad Origin", async () => {
        expect((await boot({ host: "evil.com", "sec-fetch-site": "same-origin" })).status).toBe(403);
        expect((await boot({ "sec-fetch-site": "same-origin", origin: "http://evil.com" })).status).toBe(403);
      });
    });
  });
});
