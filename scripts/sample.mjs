#!/usr/bin/env node
// Local sample: review a GitHub PR on its rendered site, using this repo's plugin source.
// DRY RUN means only that the plugin never writes to GitHub. The PR's own site code (astro config, integrations,
// components) still runs on this machine with your local access; the trust gate below is what controls that.
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { appendLineOnce, removeSafe, writeFresh } from "./lib/safe-fs.mjs";
import { TRUST_QUERY, UNTRUSTED_WARNING, SITE_CONFIG_NAMES, decideTrust, describeTrust, needsInstall, parseRepo } from "../src/cli/lib.mjs";

const execFileP = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const die = (m) => { console.error(`sample: ${m}`); process.exit(1); };
const read = async (cmd, args, cwd) => (await execFileP(cmd, args, { cwd, maxBuffer: 1 << 28, shell: false })).stdout.trim();
const run = (cmd, args, cwd, env = process.env) => new Promise((res, rej) => {
  // npm is a .cmd shim on Windows and needs a shell; the arguments passed here are fixed strings.
  const c = spawn(cmd, args, { cwd, stdio: "inherit", env, shell: process.platform === "win32" && cmd === "npm" });
  c.on("error", rej);
  c.on("exit", (code) => (code === 0 ? res() : rej(new Error(`${cmd} ${args.join(" ")} exited ${code}`))));
});

// ---- args ----
const argv = process.argv.slice(2);
let pr, repoArg, port = 4401, allowUntrusted = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--repo") repoArg = argv[++i];
  else if (a.startsWith("--repo=")) repoArg = a.slice(7);
  else if (a === "--port") port = Number(argv[++i]);
  else if (a.startsWith("--port=")) port = Number(a.slice(7));
  else if (a === "--allow-untrusted-code") allowUntrusted = true;
  else if (/^\d+$/.test(a) && pr === undefined) pr = a;
  else die(`unknown argument: ${a}\nUsage: npm run sample -- <pr> [--repo owner/name] [--port <n>] [--allow-untrusted-code]`);
}
if (!pr) die("missing PR number.\nUsage: npm run sample -- <pr> [--repo owner/name] [--port <n>] [--allow-untrusted-code]");
if (!Number.isInteger(port) || port < 1024 || port > 65535) die("port must be an integer in 1024-65535");
if (port === 4321 || port === 4400) die(`port ${port} is reserved; pick another`);

let slug = repoArg || process.env.SAMPLE_REPO;
if (!slug) {
  try { slug = JSON.parse(fs.readFileSync(path.join(root, ".sample.local.json"), "utf8")).repo; } catch { /* none */ }
}
if (!slug) die("no repo. Pass --repo owner/name, set SAMPLE_REPO, or put {\"repo\":\"owner/name\"} in .sample.local.json");
let owner, name;
try { ({ owner, repo: name } = parseRepo(slug)); } catch (e) { die(e.message); }
slug = `${owner}/${name}`;

const canListen = (p, host) => new Promise((res) => {
  const s = net.createServer();
  s.once("error", (e) => res(e?.code === "EADDRNOTAVAIL" || e?.code === "EAFNOSUPPORT"));
  s.listen({ port: p, host, exclusive: true }, () => s.close(() => res(true)));
});
if (!(await canListen(port, "127.0.0.1")) || !(await canListen(port, "::1"))) die(`port ${port} is busy; use --port`);

// ---- trust ----
let info;
try {
  info = JSON.parse(await read("gh", ["api", "graphql", "-f", `query=${TRUST_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${pr}`])).data?.repository?.pullRequest;
} catch (e) { die(`cannot determine trust of PR #${pr} (${String(e.message).split("\n")[0]}); refusing`); }
const trust = decideTrust({ info, pr, allowFlag: allowUntrusted, isTTY: false, env: { PR_REVIEW_ALLOW_UNTRUSTED: allowUntrusted ? pr : undefined } });
console.log(`trust: ${trust.trusted ? "TRUSTED" : "UNTRUSTED"} - ${describeTrust(info)}`);
if (!trust.allowed) { console.error(UNTRUSTED_WARNING(pr, info)); die(`refused: ${allowUntrusted ? trust.reason : "pass --allow-untrusted-code to override"}`); }
const meta = JSON.parse(await read("gh", ["pr", "view", pr, "--repo", slug, "--json", "baseRefName,headRefOid"]));

// ---- checkout ----
const clone = path.join(root, ".sandbox", `${owner}__${name}`);
// Script-owned state lives outside the PR tree, so a PR can never redirect or pre-plant it.
const stateFile = path.join(root, ".sandbox", ".state", `${owner}__${name}.json`);
if (!fs.existsSync(path.join(clone, ".git"))) {
  fs.mkdirSync(path.dirname(clone), { recursive: true });
  await run("gh", ["repo", "clone", slug, clone], root);
}
if (await read("git", ["status", "--porcelain", "--untracked-files=no"], clone)) die(`${clone} has tracked changes; clean it or delete it`);
await run("git", ["fetch", "origin", `pull/${pr}/head`], clone);
const sha = await read("git", ["rev-parse", "FETCH_HEAD"], clone);
await run("git", ["fetch", "origin", meta.baseRefName], clone);
await run("git", ["checkout", "--detach", sha], clone);

// ---- install ----
const env = { ...process.env, PR_REVIEW_REPO: slug, PR_REVIEW_PR: pr, PR_REVIEW_DRY_RUN: "1" };
// Defense in depth, not isolation: the plugin itself never reads a token (all GitHub access goes through `gh`, which
// uses its own login), and the PR's site code still runs as you.
delete env.GH_TOKEN; delete env.GITHUB_TOKEN;
const lock = path.join(clone, "package-lock.json");
const hasLock = fs.existsSync(lock);
const currentHash = hasLock ? createHash("sha256").update(fs.readFileSync(lock)).digest("hex") : "no-lockfile";
let storedHash;
try { storedHash = JSON.parse(fs.readFileSync(stateFile, "utf8")).lockHash; } catch { /* none */ }
if (needsInstall({ nodeModulesExists: fs.existsSync(path.join(clone, "node_modules")), storedHash, currentHash })) {
  await run("npm", [hasLock ? "ci" : "install", "--ignore-scripts"], clone, env);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ lockHash: currentHash }));
}
try { removeSafe(clone, ".astro"); } catch (e) { die(e.message); } // stale renders; a planted link is removed, not followed

// ---- wrapper config ----
const siteCfg = SITE_CONFIG_NAMES.find((n) => fs.existsSync(path.join(clone, n)));
if (!siteCfg) die("no astro.config.* in the repo root");
const CFG = "astro.review.config.mjs";
try { writeFresh(clone, CFG, `// Generated by scripts/sample.mjs. Untracked.
import base from ${JSON.stringify(pathToFileURL(path.join(clone, siteCfg)).href)};
import prReview from ${JSON.stringify(pathToFileURL(path.join(root, "src", "index.ts")).href)};

const config = typeof base === "function" ? await base() : base;
export default { ...config, integrations: [prReview(), ...(config.integrations ?? [])] };
`);
appendLineOnce(clone, path.join(".git", "info", "exclude"), CFG);
} catch (e) { die(e.message); }

// ---- changed page URL (best effort) ----
let pageUrl = `http://127.0.0.1:${port}/`;
try {
  const files = (await read("gh", ["api", `repos/${slug}/pulls/${pr}/files`, "--paginate", "--jq", '.[] | select(.status != "removed") | .filename'])).split("\n");
  const m = files.map((f) => /^src\/content\/docs\/(.+?)(?:\/index)?\.mdx?$/.exec(f)).find(Boolean);
  if (m) pageUrl = `http://127.0.0.1:${port}/${m[1] === "index" ? "" : m[1] + "/"}`;
} catch { /* ignore */ }

// ---- launch ----
const astroCli = path.join(clone, "node_modules", "astro", "bin", "astro.mjs");
if (!fs.existsSync(astroCli)) die("astro is not installed in the checkout");
console.log(`\nReviewing ${slug}#${pr} @ ${sha.slice(0, 7)} (DRY RUN: the plugin never writes to GitHub; the PR\'s site code still runs locally with your access)\nPage: ${pageUrl}\nCtrl-C to stop.\n`);
const posix = process.platform !== "win32";
const child = spawn(process.execPath, [astroCli, "dev", "--config", CFG, "--port", String(port), "--host", "127.0.0.1", "--ignore-lock"], {
  cwd: clone, stdio: "inherit", shell: false, detached: posix, env,
});
const stop = (s) => {
  try {
    if (posix) process.kill(-child.pid, s);
    else spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); // tree kill: child.kill leaves grandchildren
  } catch { child.kill(s); }
};
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => stop(s));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
