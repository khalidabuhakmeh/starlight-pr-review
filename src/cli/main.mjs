#!/usr/bin/env node
// PR review launcher. See --help.
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import readline from "node:readline/promises";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PrNotFoundError, findPr } from "../shared/pr-detect.mjs";
import {
  MIN_PORT, TRUST_QUERY, UNTRUSTED_WARNING, assertWorktreeSafe, decideTrust, describeTrust, sensitiveChanges, assertInside, cacheDir, fetchRefspec, fetchUrl,
  detectSite, findConfigFile, guardedRels, needsInstall, sitePaths, validateSite, integrationUrl, writeFileNoFollow, repoConfigOrigin, resolveRepoConfig, repoConfigLine, DRY_RUN_NOTICE, REVIEW_CONFIG_NAME, parseArgs, parseRepo, passthroughEnv, prRef, reviewConfigSource, worktreePath,
} from "./lib.mjs";

const win = process.platform === "win32";
const pexec = promisify(execFile);
const HELP = `Usage: starlight-pr-review [pr-number] [--repo owner/name] [--site <dir>] [--port <n>] [--refresh] [--dry-run] [--allow-untrusted-code] [--ignore-lock]
                           [--repo-config-from=pr|local] [--no-repo-config]
       starlight-pr-review --clean <pr-number> [--print-only]

Opens a PR in a throwaway git worktree, installs its dependencies, and starts the dev server there with the
review plugin loaded from this package. Your own checkout is never switched or modified.

PR: pass a number, or leave it out to review the open PR of the branch your checkout is on (found with gh, else by the
    commit HEAD points at, which also works on a detached HEAD). PR_REVIEW_PR=<n> is honoured too. The CLI prints which
    PR it picked and why. If none is found it stops and lists what it tried.
Repo: --repo owner/name, else PR_REVIEW_REPO, else the 'origin' remote of the current checkout.
Site: --site <dir> is the repo-relative directory holding astro.config.*. Without it, it is detected in YOUR checkout:
      the current directory, else the repo root, else the only first-level subdirectory that has one.
Env: PR_REVIEW_CACHE (default ~/.cache/pr-review),
     other PR_REVIEW_* variables are passed to the dev server.
Flags:
  --repo owner/name      repository that owns the PR
  --site <dir>           site directory, relative to the repo root (no '..', no symlinks)
  --port <n>             dev server port (default: first free port from ${MIN_PORT})
  --refresh              re-fetch the PR head and reset the worktree to it
  --dry-run              the review plugin never writes to GitHub (sets PR_REVIEW_DRY_RUN=1). It does NOT sandbox the PR's
                         own site code (Astro config, integrations, components): that still runs locally with your access;
                         the trust gate controls that
  --ignore-lock          accepted for compatibility; astro dev is always started with --ignore-lock
  --clean <n>            remove the worktree, the fetched ref and prune
  --print-only           print every command without running it
  --allow-untrusted-code allow a PR from an outsider (fork PR whose author is not OWNER/MEMBER/COLLABORATOR). Requires
                         confirmation: type the PR number, or set PR_REVIEW_ALLOW_UNTRUSTED=<n> without a TTY.
                         It also lets the PR's own repo config (starlight-pr-review.config.*) run; see --repo-config-from.
                         READ THE SECURITY SECTION OF THE PLUGIN README FIRST: the PR's code runs as you.
  --repo-config-from=pr|local
                         which copy of starlight-pr-review.config.{mjs,js,mts,ts} (in the site dir) to load. 'pr' (default)
                         is the PR's own file and is code that runs as you, so it is used only for PRs that pass the trust
                         gate. 'local' reads the file from YOUR checkout: the safe choice for untrusted PRs you allowed.
                         Note: --allow-untrusted-code also lets the PR's repo config run; add --repo-config-from=local
                         to use your own copy instead.
  --no-repo-config       do not load any repo config
  -h, --help             show this help

Dependencies are installed with 'npm ci --ignore-scripts'.
Note: the fetched ref (refs/pr-review/<owner>-<repo>/pr-<n>) and the worktree metadata live in YOUR repo's
object store/.git directory. They are not branches. --clean removes them.
`;

const opts = parseArgs(process.argv.slice(2));
if (opts.help) { console.log(HELP); process.exit(0); }
if (opts.error) { console.error(`${opts.error}\n\n${HELP}`); process.exit(1); }

const printOnly = opts.printOnly;
const dry = printOnly; // --print-only: show commands without running them. (--dry-run is the server mode: the plugin never writes to GitHub)
const q = (a) => a.map((x) => (/^[\w@%+=:,./-]+$/.test(x) ? x : JSON.stringify(x))).join(" ");
async function run(cmd, args, o = {}) {
  if (dry) { console.log(`[print-only] ${o.cwd ? `(cd ${o.cwd}) ` : ""}${cmd} ${q(args)}`); return { stdout: "" }; }
  // win32: npm is a .cmd shim, which Node refuses to spawn directly (CVE-2024-27980). Fixed, literal arguments only.
  const viaShell = win && cmd === "npm";
  return pexec(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...o, shell: viaShell });
}
async function read(cmd, args, o = {}) { // read-only; also runs in dry-run
  return (await pexec(cmd, args, { ...o, shell: false })).stdout.trim();
}
const log = (m) => console.log(dry ? `[print-only] ${m}` : m);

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
// PR: an explicit number wins; otherwise detect it from the reviewer's checkout (same rules as the plugin).
let prReason = "given on the command line";
if (opts.pr === null) {
  const ghRun = async (cmd, args, o = {}) => {
    try { const r = await pexec(cmd, args, { ...o, shell: false, maxBuffer: 64 * 1024 * 1024 }); return { code: 0, stdout: r.stdout, stderr: r.stderr }; }
    catch (e) { return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? String(e.message ?? e) }; }
  };
  const rest = async (method, apiPath) => {
    const r = await ghRun("gh", ["api", apiPath, "--method", method, "-H", "Accept: application/vnd.github+json"], { cwd: topLevel });
    if (r.code === 0) { try { return { status: 200, body: JSON.parse(r.stdout) }; } catch { return { status: 0, body: null }; } }
    const m = /HTTP (\d{3})/.exec(r.stderr);
    return { status: m ? Number(m[1]) : 0, body: null };
  };
  try {
    const found = await findPr({ owner, name: repo }, { run: ghRun, rest, cwd: topLevel, env: process.env });
    opts.pr = String(found.meta.number);
    prReason = found.reason;
  } catch (e) {
    console.error(e instanceof PrNotFoundError ? `${e.message}\n\nExample: npx starlight-pr-review 123` : `Could not determine the PR: ${e.message}`);
    process.exit(1);
  }
} else if (process.env.PR_REVIEW_PR?.trim() && process.env.PR_REVIEW_PR.trim() !== opts.pr) {
  prReason = `given on the command line; PR_REVIEW_PR=${process.env.PR_REVIEW_PR.trim()} is ignored`;
}
if (!opts.clean) console.log(`Reviewing #${opts.pr} (${prReason})`);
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
if (dry) { console.log(`[print-only] gh ${q(ghArgs)}`); info = { headRefOid: "<headRefOid>", url: `https://github.com/${slug}/pull/${opts.pr}` }; }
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

// 3. Review config (the plugin itself is loaded from this package, never from the PR tree)
{
  const prCfg = path.join(astroDir, configFile);
  const origin = repoConfigOrigin({ noRepoConfig: opts.noRepoConfig, from: opts.repoConfigFrom, trustAllowed: trust.allowed });
  let repoCfg = null;
  if (origin !== "off") {
    if (printOnly) {
      // nothing exists yet in --print-only (no worktree is made); look at the local copy only
      repoCfg = origin === "local" ? resolveRepoConfig({ origin, topLevel, wt, cache, site }) : null;
      if (origin === "pr") console.log(`[print-only] repo config: the PR's copy would be read from the worktree`);
    } else repoCfg = resolveRepoConfig({ origin, topLevel, wt, cache, site });
    if (!repoCfg && origin === "local" && printOnly) console.log(`[print-only] repo config: --repo-config-from=local would fail: no starlight-pr-review.config.{mjs,js,mts,ts} in ${site === "." ? "your checkout root" : site} of your checkout.`);
    if (!repoCfg && origin === "local" && !printOnly) { console.error(`--repo-config-from=local: no starlight-pr-review.config.{mjs,js,mts,ts} in ${site === "." ? "your checkout root" : site} of your checkout.`); process.exit(1); }
  }
  if (opts.noRepoConfig) log("repo config: disabled (--no-repo-config)");
  else if (origin === "off") log("repo config: none used (the PR did not pass the trust gate; pass --repo-config-from=local to use your checkout's copy)");
  else if (repoCfg) log(repoConfigLine(repoCfg));
  else if (!printOnly) log("repo config: none found");
  const cfgSrc = reviewConfigSource(configFile, integrationUrl(path.dirname(fileURLToPath(import.meta.url))), repoCfg?.specifier ?? null, repoCfg ? { libUrl: pathToFileURL(fileURLToPath(import.meta.url).replace(/main\.mjs$/, "lib.mjs")).href, label: repoCfg.rel } : null);
  if (!printOnly) {
    // the PR tree must carry the config file the reviewer's checkout has, as a regular file
    if (!fs.existsSync(prCfg) || fs.lstatSync(prCfg).isSymbolicLink()) throw new Error(`The PR does not contain a regular file at ${path.posix.join(P.siteDirRel, configFile)}`);
    writeFileNoFollow(path.join(wt, P.reviewConfigRel), cfgSrc);
  } else console.log(`[print-only] write ${path.join(wt, P.reviewConfigRel)}`);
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
  await run("npm", ["ci", "--ignore-scripts"], { cwd: astroDir, stdio: "inherit", env: passthroughEnv(process.env, opts.pr, slug, { stripToken, dryRun: opts.dryRun }) }).catch((e) => { throw new Error(`npm ci failed: ${e.message}`); });
  if (!dry) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    writeFileNoFollow(stateFile, JSON.stringify({ lockHash: currentHash }));
    console.log(`npm ci took ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  }
} else log("dependencies up to date");

// 5. Dev server
safe();
let port = opts.port ?? MIN_PORT;
if (!dry) {
  if (opts.port) { if (!(await portFree(port))) { console.error(`Port ${port} is in use.`); process.exit(1); } }
  else port = await firstFreePort();
}
// Run the PR worktree's own Astro CLI with node directly. Going through npx left an orphan: the npx/npm-exec wrapper does
// not forward signals, so stopping the launcher killed the wrapper while `astro dev` kept the port.
const astroCli = path.join(astroDir, "node_modules", "astro", "bin", "astro.mjs");
const devArgs = [astroCli, "dev", "--config", REVIEW_CONFIG_NAME, "--port", String(port), "--ignore-lock"];
console.log(`Worktree: ${wt}\nURL: http://localhost:${port}/`);
if (opts.dryRun) console.log(DRY_RUN_NOTICE);
if (dry) { console.log(`[print-only] (cd ${astroDir}) PR_REVIEW_PR=${opts.pr}${opts.dryRun ? " PR_REVIEW_DRY_RUN=1" : ""} PR_REVIEW_REPO=${slug} node ${q(devArgs)}`); process.exit(0); }
// Own process group on POSIX, so a stop signal reaches Astro and anything it spawned, not just the direct child.
const posix = process.platform !== "win32";
const child = spawn(process.execPath, devArgs, {
  cwd: astroDir, stdio: "inherit", shell: false, detached: posix, env: passthroughEnv(process.env, opts.pr, slug, { stripToken, dryRun: opts.dryRun }),
});
const stop = (s) => {
  try {
    if (posix) process.kill(-child.pid, s);
    else spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); // tree kill
  } catch {
    child.kill(s);
  }
};
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => stop(s));
child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
