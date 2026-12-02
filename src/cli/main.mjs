#!/usr/bin/env node
// PR review launcher. See --help.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { promisify } from "node:util";
import {
  MIN_PORT, TRUST_QUERY, UNTRUSTED_WARNING, assertWorktreeSafe, decideTrust, describeTrust, sensitiveChanges, assertInside, cacheDir, fetchRefspec, fetchUrl,
  detectSite, findConfigFile, guardedRels, needsInstall, sitePaths, validateSite, REVIEW_CONFIG_NAME, parseArgs, parseRepo, passthroughEnv, prRef, reviewConfigSource, worktreePath,
} from "./lib.mjs";

const pexec = promisify(execFile);
const HELP = `Usage: starlight-pr-review <pr-number> [--repo owner/name] [--site <dir>] [--refresh] [--overlay-from=worktree|head] [--allow-untrusted-code] [--dry-run]
       starlight-pr-review --clean <pr-number> [--dry-run]

Opens a PR in a throwaway git worktree with the pr-review plugin overlaid, then starts the
dev server there. Your own checkout is never switched or modified.

Repo: --repo owner/name, else PR_REVIEW_REPO, else the 'origin' remote of the current checkout.
Site: --site <dir> is the repo-relative directory holding astro.config.*. Without it, it is detected in YOUR checkout:
      the current directory, else the repo root, else the only first-level subdirectory that has one.
Env: PR_REVIEW_CACHE (default ~/.cache/pr-review),
     other PR_REVIEW_* variables are passed to the dev server.
Flags:
  --repo owner/name      repository that owns the PR
  --site <dir>           site directory, relative to the repo root (no '..', no symlinks)
  --refresh              re-fetch the PR head, reset the worktree to it, re-apply the overlay
  --overlay-from=...     'worktree' (default) copies the plugin from your working tree; 'head' from committed HEAD
  --clean <n>            remove the worktree, the fetched ref and prune
  --allow-untrusted-code allow a PR from an outsider (fork PR whose author is not OWNER/MEMBER/COLLABORATOR). Requires
                         confirmation: type the PR number, or set PR_REVIEW_ALLOW_UNTRUSTED=<n> without a TTY.
                         READ THE SECURITY SECTION OF THE PLUGIN README FIRST: the PR's code runs as you.
  --dry-run              print every command without running it

Note: the fetched ref (refs/pr-review/<owner>-<repo>/pr-<n>) and the worktree metadata live in YOUR repo's
object store/.git directory. They are not branches. --clean removes them.
Overlay files are left as plain untracked files in the throwaway worktree (no exclude/config files are written).
`;

const opts = parseArgs(process.argv.slice(2));
if (opts.help) { console.log(HELP); process.exit(0); }
if (opts.error) { console.error(`${opts.error}\n\n${HELP}`); process.exit(1); }

const dry = opts.dryRun;
const q = (a) => a.map((x) => (/^[\w@%+=:,./-]+$/.test(x) ? x : JSON.stringify(x))).join(" ");
async function run(cmd, args, o = {}) {
  if (dry) { console.log(`[dry-run] ${o.cwd ? `(cd ${o.cwd}) ` : ""}${cmd} ${q(args)}`); return { stdout: "" }; }
  return pexec(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...o, shell: false });
}
async function read(cmd, args, o = {}) { // read-only; also runs in dry-run
  return (await pexec(cmd, args, { ...o, shell: false })).stdout.trim();
}
const log = (m) => console.log(dry ? `[dry-run] ${m}` : m);

async function resolveRepo() {
  if (opts.repo) return opts.repo;
  const fromEnv = parseRepo(process.env.PR_REVIEW_REPO);
  if (process.env.PR_REVIEW_REPO && !fromEnv) throw new Error(`Invalid PR_REVIEW_REPO: ${process.env.PR_REVIEW_REPO}`);
  if (fromEnv) return fromEnv;
  try {
    const r = parseRepo(await read("git", ["remote", "get-url", "origin"]));
    if (r) return r;
  } catch { /* fall through */ }
  throw new Error("Could not resolve the repo. Pass --repo owner/name (or set PR_REVIEW_REPO).");
}

function canListen(port, host) {
  return new Promise((res) => {
    const s = net.createServer();
    // EADDRNOTAVAIL/EAFNOSUPPORT: this address family is not available here, so it cannot conflict either
    s.once("error", (e) => res(e?.code === "EADDRNOTAVAIL" || e?.code === "EAFNOSUPPORT"));
    s.listen({ port, host, exclusive: true }, () => s.close(() => res(true)));
  });
}
/** Free only if the port can be bound on every loopback address `astro dev` may use (it binds ::1 by default). */
async function portFree(port) {
  return (await canListen(port, "127.0.0.1")) && (await canListen(port, "::1"));
}
async function firstFreePort() {
  for (let p = MIN_PORT; p < MIN_PORT + 200; p++) if (await portFree(p)) return p;
  throw new Error("No free port found");
}

const topLevel = await read("git", ["rev-parse", "--show-toplevel"]);
const cache = cacheDir();
const { owner, repo } = await resolveRepo();
const slug = `${owner}/${repo}`;
const wt = assertInside(cache, worktreePath(cache, owner, repo, opts.pr));
const ref = prRef(owner, repo, opts.pr);
// The site dir comes from --site or from the REVIEWER's checkout, never from the PR tree.
let site, configFile;
try {
  if (opts.site) { site = validateSite(topLevel, opts.site); configFile = findConfigFile(path.join(topLevel, site)); }
  else ({ site, configFile } = detectSite(topLevel, process.cwd()));
} catch (e) { console.error(e.message); process.exit(1); }
if (!configFile) { console.error(`No astro.config.* found in ${site === "." ? "the repo root" : site}; pass --site <dir>.`); process.exit(1); }
const P = sitePaths(site);
const astroDir = path.join(wt, P.siteDirRel);

if (opts.clean) {
  log(`cleaning ${wt}`);
  await run("git", ["worktree", "remove", "--force", wt], { cwd: topLevel });
  await run("git", ["update-ref", "-d", ref], { cwd: topLevel });
  await run("git", ["worktree", "prune"], { cwd: topLevel });
  if (!dry && fs.existsSync(wt)) fs.rmSync(assertInside(cache, wt), { recursive: true, force: true });
  process.exit(0);
}

// 1. Resolve PR
const ghArgs = ["pr", "view", opts.pr, "--repo", slug, "--json", "number,headRefOid,headRefName,baseRefName,url"];
let info;
if (dry) { console.log(`[dry-run] gh ${q(ghArgs)}`); info = { headRefOid: "<headRefOid>", url: `https://github.com/${slug}/pull/${opts.pr}` }; }
else info = JSON.parse(await read("gh", ghArgs));
log(`repo ${slug}  PR #${opts.pr}  head ${info.headRefOid}`);

// 1b. Trust gate: reviewing executes the PR's code (npm ci scripts, astro.config.mjs, integrations) as YOU.
let trustInfo;
try {
  trustInfo = JSON.parse(await read("gh", ["api", "graphql", "-f", `query=${TRUST_QUERY}`, "-f", `owner=${owner}`, "-f", `name=${repo}`, "-F", `number=${opts.pr}`])).data?.repository?.pullRequest;
} catch (e) {
  console.error(`Cannot determine whether PR #${opts.pr} is trusted (${e.message.split("\n")[0]}); refusing.`);
  process.exit(1);
}
const isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY);
let trust = decideTrust({ info: trustInfo, pr: opts.pr, allowFlag: opts.allowUntrusted, isTTY });
log(`trust: ${trust.trusted ? "TRUSTED" : "UNTRUSTED"} - ${describeTrust(trustInfo)}${trust.trusted ? "" : ` -> ${dry ? "would " : ""}${trust.reason}`}`);
if (!trust.trusted && !trust.allowed) {
  if (trust.needsConfirm && !dry) {
    console.error(UNTRUSTED_WARNING(opts.pr, trustInfo));
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const answer = (await rl.question(`Type ${opts.pr} to run this PR's code on your machine: `)).trim();
    rl.close();
    trust = decideTrust({ info: trustInfo, pr: opts.pr, allowFlag: true, isTTY, confirmed: answer === String(opts.pr) });
  }
  if (!trust.allowed && !dry) {
    if (!trust.needsConfirm && !opts.allowUntrusted) console.error(UNTRUSTED_WARNING(opts.pr, trustInfo));
    else console.error(`Refused: ${trust.reason}`);
    process.exit(1);
  }
}
const stripToken = !trust.trusted; // only reachable when explicitly allowed (or --dry-run)

// 2. Fetch + worktree
await run("git", ["fetch", fetchUrl(owner, repo), fetchRefspec(owner, repo, opts.pr)], { cwd: topLevel });
if (!dry) fs.mkdirSync(cache, { recursive: true });
const exists = fs.existsSync(path.join(wt, ".git"));
if (!exists) {
  await run("git", ["worktree", "prune"], { cwd: topLevel });
  await run("git", ["worktree", "add", "--detach", wt, info.headRefOid], { cwd: topLevel });
} else {
  // reuse: move to current head (also the --refresh path); overlay is untracked so reset is safe
  await run("git", ["checkout", "--detach", "--force", info.headRefOid], { cwd: wt });
  await run("git", ["reset", "--hard", info.headRefOid], { cwd: wt });
}

const safe = () => { if (!dry) assertWorktreeSafe(cache, wt, guardedRels(site)); };
safe(); // PR-controlled symlinks must not redirect any write below

// 3. Overlay
const src = path.join(topLevel, P.pluginRel);
const dest = path.join(wt, P.pluginRel);
const keep = (p) => { const rel = path.relative(src, p).split(path.sep)[0]; return rel !== "spikes" && rel !== "test"; };
log(`overlay ${P.pluginRel} (from ${opts.overlayFrom}) -> ${dest}`);
if (!dry) {
  assertInside(cache, dest);
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (opts.overlayFrom === "worktree") {
    fs.cpSync(src, dest, { recursive: true, filter: keep });
  } else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pr-review-overlay-"));
    try {
      const tar = path.join(tmp, "plugin.tar");
      await pexec("git", ["archive", "--format=tar", `--output=${tar}`, "HEAD", "--", P.pluginRel], { cwd: topLevel, shell: false });
      await pexec("tar", ["-xf", tar, "-C", tmp], { shell: false });
      fs.cpSync(path.join(tmp, P.pluginRel), dest, { recursive: true, filter: (p) => keep(p.replace(path.join(tmp, P.pluginRel), src)) });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  // the PR tree must carry the config file the reviewer's checkout has, as a regular file
  const prCfg = path.join(astroDir, configFile);
  if (!fs.existsSync(prCfg) || fs.lstatSync(prCfg).isSymbolicLink()) throw new Error(`The PR does not contain a regular file at ${path.posix.join(P.siteDirRel, configFile)}`);
  fs.writeFileSync(path.join(wt, P.reviewConfigRel), reviewConfigSource(configFile));
} else {
  console.log(`[dry-run] write ${path.join(wt, P.reviewConfigRel)}`);
}

// 4. Dependencies
safe();
{ // informational: the PR changes build/runtime code
  let changed = [];
  try { changed = (await read("gh", ["api", `repos/${slug}/pulls/${opts.pr}/files`, "--paginate", "--jq", ".[].filename"])).split("\n").filter(Boolean); } catch { /* best effort */ }
  const hot = sensitiveChanges(changed, site);
  if (hot.length) console.warn(`NOTICE: this PR changes build or runtime code that is about to run on your machine (npm ci, Astro config):\n  ${hot.join("\n  ")}`);
}
const lock = path.join(astroDir, "package-lock.json");
const stateFile = path.join(astroDir, ".astro", "pr-review-launcher.json");
const currentHash = !dry && fs.existsSync(lock) ? createHash("sha256").update(fs.readFileSync(lock)).digest("hex") : "<lock-hash>";
let storedHash;
try { storedHash = JSON.parse(fs.readFileSync(stateFile, "utf8")).lockHash; } catch { /* none */ }
if (dry || needsInstall({ nodeModulesExists: fs.existsSync(path.join(astroDir, "node_modules")), storedHash, currentHash })) {
  const t0 = Date.now();
  await run("npm", ["ci"], { cwd: astroDir, stdio: "inherit", env: passthroughEnv(process.env, opts.pr, slug, { stripToken }) }).catch((e) => { throw new Error(`npm ci failed: ${e.message}`); });
  if (!dry) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, JSON.stringify({ lockHash: currentHash }));
    console.log(`npm ci took ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
} else log("dependencies up to date");

// 5. Dev server
safe();
const port = dry ? MIN_PORT : await firstFreePort();
// Run the PR worktree's own Astro CLI with node directly. Going through npx left an orphan: the npx/npm-exec wrapper does
// not forward signals, so stopping the launcher killed the wrapper while `astro dev` kept the port.
const astroCli = path.join(astroDir, "node_modules", "astro", "bin", "astro.mjs");
const devArgs = [astroCli, "dev", "--config", REVIEW_CONFIG_NAME, "--port", String(port), "--ignore-lock"];
console.log(`Worktree: ${wt}\nURL: http://localhost:${port}/`);
if (dry) { console.log(`[dry-run] (cd ${astroDir}) PR_REVIEW_PR=${opts.pr} PR_REVIEW_REPO=${slug} node ${q(devArgs)}`); process.exit(0); }
// Own process group on POSIX, so a stop signal reaches Astro and anything it spawned, not just the direct child.
const posix = process.platform !== "win32";
const child = spawn(process.execPath, devArgs, {
  cwd: astroDir, stdio: "inherit", shell: false, detached: posix, env: passthroughEnv(process.env, opts.pr, slug, { stripToken }),
});
const stop = (s) => {
  try {
    if (posix) process.kill(-child.pid, s);
    else child.kill(s);
  } catch {
    child.kill(s);
  }
};
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => stop(s));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
