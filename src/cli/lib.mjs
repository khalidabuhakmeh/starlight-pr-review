// Pure helpers for the review launcher (unit-tested in test/review-launcher.test.ts).
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";

export const MIN_PORT = 4400;
export const SITE_CONFIG_NAMES = ["astro.config.mjs", "astro.config.ts", "astro.config.js", "astro.config.mts", "astro.config.cjs", "astro.config.cts"];
export const REVIEW_CONFIG_NAME = "astro.review.config.mjs";
/** The only file names read as a repo config (in the site dir). Nothing else is ever imported on its behalf. */
export const REPO_CONFIG_NAMES = ["starlight-pr-review.config.mjs", "starlight-pr-review.config.js", "starlight-pr-review.config.mts", "starlight-pr-review.config.ts"];
export const REPO_CONFIG_ORIGINS = ["pr", "local"];

export function parseArgs(argv) {
  const out = { pr: null, dryRun: false, clean: false, refresh: false, help: false, allowUntrusted: false, noRepoConfig: false, repoConfigFrom: "pr", printOnly: false, ignoreLock: false, port: null, repo: null, site: null };
  const positional = [];
  let repoFromGiven = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repo-config-from" || a.startsWith("--repo-config-from=")) {
      let v;
      if (a.includes("=")) v = a.slice(a.indexOf("=") + 1);
      else { v = argv[++i]; if (v === undefined || v.startsWith("-")) return { error: "--repo-config-from needs a value (pr or local)" }; }
      if (!REPO_CONFIG_ORIGINS.includes(v)) return { error: `--repo-config-from must be one of ${REPO_CONFIG_ORIGINS.join(", ")}, got ${JSON.stringify(v)}` };
      out.repoConfigFrom = v;
      repoFromGiven = true;
    } else if (a === "--no-repo-config") out.noRepoConfig = true;
    else if (a === "--repo" || a === "--site" || a === "--port" || a.startsWith("--repo=") || a.startsWith("--site=") || a.startsWith("--port=")) {
      const name = a.startsWith("--repo") ? "repo" : a.startsWith("--port") ? "port" : "site";
      let v;
      if (a.includes("=")) v = a.slice(a.indexOf("=") + 1);
      else { v = argv[++i]; if (v === undefined || v.startsWith("-")) return { error: `--${name} needs a value` }; }
      if (!v) return { error: `--${name} needs a value` };
      if (name === "port") {
        if (!/^\d+$/.test(v) || Number(v) < 1 || Number(v) > 65535) return { error: `--port must be 1-65535, got ${JSON.stringify(v)}` };
        out.port = Number(v);
      } else if (name === "repo") {
        const r = parseRepo(v);
        if (!r) return { error: `--repo must look like owner/name, got ${JSON.stringify(v)}` };
        out.repo = r;
      } else {
        const bad = siteError(v);
        if (bad) return { error: bad };
        out.site = normalizeSite(v);
      }
    } else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--print-only") out.printOnly = true
    else if (a === "--ignore-lock") out.ignoreLock = true;
    else if (a === "--clean") out.clean = true;
    else if (a === "--refresh") out.refresh = true;
    else if (a === "--allow-untrusted-code") out.allowUntrusted = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a.startsWith("-")) return { error: `Unknown flag: ${a}` };
    else positional.push(a);
  }
  if (out.help) return out;
  if (out.noRepoConfig && repoFromGiven) return { error: "--no-repo-config and --repo-config-from cannot be combined" };
  if (positional.length > 1) return { error: `Expected at most one PR number, got ${positional.length}` };
  if (positional.length === 1) {
    if (!/^\d+$/.test(positional[0])) return { error: `Invalid PR number: ${JSON.stringify(positional[0])}` };
    out.pr = positional[0];
  } else if (out.clean) return { error: "--clean needs a PR number" };
  return out; // pr === null: the launcher detects the PR of the current branch or HEAD commit
}

/** Returns {owner, repo} or null. Handles SSH, ssh://, HTTPS, and plain owner/repo. */
export function parseRepo(input) {
  if (!input) return null;
  const s = String(input).trim();
  let m = s.match(/^(?:git@|ssh:\/\/git@)[^:/]+[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (!m) m = s.match(/^https?:\/\/(?:[^@/]+@)?[^/]+\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (!m) m = s.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
  if (!m) return null;
  const [, owner, repo] = m;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo) || owner === ".." || repo === "..") return null;
  return { owner, repo };
}

export function cacheDir(env = process.env) {
  return path.resolve(env.PR_REVIEW_CACHE || path.join(os.homedir(), ".cache", "pr-review"));
}
export const worktreeName = (owner, repo, pr) => `${owner}-${repo}-pr-${pr}`;
export const worktreePath = (cache, owner, repo, pr) => path.join(cache, worktreeName(owner, repo, pr));
export const prRef = (owner, repo, pr) => `refs/pr-review/${owner}-${repo}/pr-${pr}`;
export const fetchUrl = (owner, repo) => `https://github.com/${owner}/${repo}.git`;
export const fetchRefspec = (owner, repo, pr) => `+pull/${pr}/head:${prRef(owner, repo, pr)}`;

/** True only if target is strictly inside cache (no traversal). */
export function isInside(cache, target) {
  const rel = path.relative(path.resolve(cache), path.resolve(target));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}
export function assertInside(cache, target) {
  if (!isInside(cache, target)) throw new Error(`Refusing path outside cache dir: ${target}`);
  return path.resolve(target);
}

/**
 * @param {string} [configFile]
 * @param {string} [integrationUrl] file URL of this package's integration entry (outside the PR worktree)
 * @param {string | null} [repoConfigSpecifier]
 * @param {{libUrl?: string, label?: string} | null} [repoConfigMeta]
 */
export function reviewConfigSource(configFile = "astro.config.mjs", integrationUrl = "file:///integration/index.ts", repoConfigSpecifier = null, repoConfigMeta = null) {
  if (!SITE_CONFIG_NAMES.includes(configFile)) throw new Error(`Unsupported site config file: ${configFile}`);
  const meta = repoConfigSpecifier ? { libUrl: repoConfigMeta?.libUrl ?? "file:///cli/lib.mjs", label: repoConfigMeta?.label ?? "the repo config" } : null;
  // The repo config is validated in the wrapper, where its default export is first visible (it may be TypeScript, which
  // only the config loader can evaluate). Only adapter and sidebar come out; yieldToSite is last so no config can turn the guard off.
  const repoImport = meta ? `import { validateRepoConfig } from ${JSON.stringify(meta.libUrl)};\nimport repoConfig from ${JSON.stringify(repoConfigSpecifier)};\n` : "";
  const repoOpts = meta
    ? `const reviewOptions = { ...validateRepoConfig(repoConfig, ${JSON.stringify(meta.label)}), yieldToSite: true };
`
    : "";
  return `// Generated by the PR review launcher. Untracked; never part of the PR.
import base from ${JSON.stringify(`./${configFile}`)};
import prReview from ${JSON.stringify(integrationUrl)};
${repoImport}
${repoOpts}const config = typeof base === "function" ? await base() : base;
export default {
  ...config,
  integrations: [...(config.integrations ?? []), prReview(${meta ? "reviewOptions" : "{ yieldToSite: true }"})],
};
`;
}

/** Only objects made by literals/Object.create(null): class instances (and exotic objects) are rejected. */
const isPlainObject = (v) => {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
/** Total: never throws, whatever the value (bigint, symbol, circular, hostile getters/proxies). */
const kind = (v) => {
  try {
    if (v === null) return "null";
    if (Array.isArray(v)) return "an array";
    switch (typeof v) {
      case "function": return "a function";
      case "object": return Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null ? "an object" : "a class instance or other non-plain object";
      case "string": return `string ${JSON.stringify(v.length > 40 ? `${v.slice(0, 40)}...` : v)}`;
      case "symbol": return "a symbol";
      case "bigint": return `bigint ${String(v)}n`;
      default: return `${typeof v} ${String(v)}`;
    }
  } catch { return "an unreadable value"; }
};
/** Read each own enumerable string-keyed property ONCE into a fresh object (getters run once; `__proto__` stays a data key). */
const snapshot = (o) => {
  const out = {};
  for (const k of Object.keys(o)) Object.defineProperty(out, k, { value: o[k], enumerable: true, writable: true, configurable: true });
  return out;
};
// Warnings are remembered process-wide (globalThis, so a re-evaluated module or a config reload does not repeat them).
const WARNED = Symbol.for("starlight-pr-review.repo-config.warned");
const defaultWarn = (m) => {
  const seen = (globalThis[WARNED] ??= new Set());
  if (seen.has(m)) return;
  seen.add(m);
  console.warn(m);
};
const REPO_CONFIG_KEYS = ["adapter", "sidebar"];
const ADAPTER_KEYS = ["sectionLabel", "labelCasing", "previewUrl", "theme", "client"];
const THEME_KEYS = ["accent", "font"];

/**
 * Check the default export of a repo config and return the options to hand to prReview ({adapter?, sidebar?}).
 * Wrong types throw an error naming the file (`label`) and the field; unknown keys only warn (likely typos).
 * Shapes follow PrReviewAdapter in src/adapters/types.ts. `client` is a path or package specifier of a module; the
 * ClientAdapter hooks live in that module, not inline.
 */
export function validateRepoConfig(input, label, warn = defaultWarn) {
  const bad = (field, want, got) => { throw new Error(`Invalid repo config ${label}: ${field} must be ${want}, got ${kind(got)}.`); };
  if (!isPlainObject(input)) throw new Error(`Invalid repo config ${label}: the default export must be a plain object like { adapter }, got ${kind(input)}.`);
  // Snapshot first, then validate and return the snapshot: what is checked is exactly what is passed on.
  const cfg = snapshot(input);
  for (const k of Object.keys(cfg)) if (!REPO_CONFIG_KEYS.includes(k)) warn(`repo config ${label}: unknown option "${k}" is ignored (known: ${REPO_CONFIG_KEYS.join(", ")}).`);
  const out = {};
  if (cfg.adapter !== undefined) {
    if (!isPlainObject(cfg.adapter)) bad("adapter", "a plain object", cfg.adapter);
    const a = snapshot(cfg.adapter);
    for (const k of Object.keys(a)) if (!ADAPTER_KEYS.includes(k)) warn(`repo config ${label}: unknown adapter option "${k}" is ignored (known: ${ADAPTER_KEYS.join(", ")}).`);
    if (a.sectionLabel !== undefined && typeof a.sectionLabel !== "function") bad("adapter.sectionLabel", "a function", a.sectionLabel);
    if (a.labelCasing !== undefined) {
      if (!isPlainObject(a.labelCasing)) bad("adapter.labelCasing", "a plain object of strings", a.labelCasing);
      a.labelCasing = snapshot(a.labelCasing);
      for (const [k, v] of Object.entries(a.labelCasing)) if (typeof v !== "string") bad(`adapter.labelCasing.${k}`, "a string", v);
    }
    if (a.previewUrl !== undefined && typeof a.previewUrl !== "string" && typeof a.previewUrl !== "function") bad("adapter.previewUrl", "a string pattern or a function", a.previewUrl);
    if (a.theme !== undefined) {
      if (!isPlainObject(a.theme)) bad("adapter.theme", "a plain object", a.theme);
      a.theme = snapshot(a.theme);
      for (const k of Object.keys(a.theme)) if (!THEME_KEYS.includes(k)) warn(`repo config ${label}: unknown adapter.theme option "${k}" is ignored (known: ${THEME_KEYS.join(", ")}).`);
      for (const k of THEME_KEYS) if (a.theme[k] !== undefined && typeof a.theme[k] !== "string") bad(`adapter.theme.${k}`, "a string", a.theme[k]);
    }
    if (a.client !== undefined && (typeof a.client !== "string" || a.client === "")) bad("adapter.client", "a non-empty string (path or package specifier of a client adapter module)", a.client);
    out.adapter = a;
  }
  if (cfg.sidebar !== undefined) {
    if (!Array.isArray(cfg.sidebar)) bad("sidebar", "an array", cfg.sidebar);
    // Array.from ignores Symbol.species, so the copy is always a real Array; check the copy, pass the copy.
    const copy = Array.from(cfg.sidebar);
    if (!Array.isArray(copy)) bad("sidebar", "an array", copy);
    out.sidebar = copy;
  }
  return out;
}

export function sha256Hex(buf, createHash) {
  return createHash("sha256").update(buf).digest("hex");
}

/** Decide whether npm ci must run. */
export function needsInstall({ nodeModulesExists, storedHash, currentHash }) {
  if (!nodeModulesExists) return true;
  if (!storedHash) return true;
  return storedHash !== currentHash;
}

export function passthroughEnv(env, pr, repoSlug, { stripToken = false, dryRun = false } = {}) {
  const out = { ...env };
  if (stripToken) { delete out.GH_TOKEN; delete out.GITHUB_TOKEN; }
  out.PR_REVIEW_PR = pr;
  out.PR_REVIEW_REPO = repoSlug;
  if (dryRun) out.PR_REVIEW_DRY_RUN = "1";
  return out;
}

// ---- trust gate (security: reviewing runs the PR's code) ----
export const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
export const TRUST_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){ pullRequest(number:$number){ isCrossRepository authorAssociation author{login} headRepositoryOwner{login} } } }`;

/** Trusted = same-repo branch (author has push access) OR author is OWNER/MEMBER/COLLABORATOR. Fails closed. */
export function isTrusted(info) {
  if (!info || typeof info !== "object") return false;
  if (info.isCrossRepository === false) return true;
  return TRUSTED_ASSOCIATIONS.has(info.authorAssociation);
}

export function describeTrust(info) {
  const who = info?.author?.login ?? "unknown author";
  const from = info?.isCrossRepository === false ? "a branch in the base repo" : `a fork (${info?.headRepositoryOwner?.login ?? "deleted fork"})`;
  return `${who} (${info?.authorAssociation ?? "NONE"}) via ${from}`;
}

export const UNTRUSTED_WARNING = (pr, info) => `REFUSING to run PR #${pr}: ${describeTrust(info)}.
Reviewing runs the PR's code on your machine as your user: npm install scripts, astro.config.mjs, integrations and
components all execute. That includes the ability to use your GitHub login (e.g. via \`gh auth token\`).
Review outsider PRs in a Codespace or devcontainer, or on github.com.
To run it here anyway: pass --allow-untrusted-code and confirm (type the PR number, or set PR_REVIEW_ALLOW_UNTRUSTED=${pr} without a TTY).`;

/**
 * Pure decision. Returns {trusted, allowed, needsConfirm, reason}.
 *  - trusted PRs are allowed.
 *  - untrusted PRs need --allow-untrusted-code AND confirmation (typed number on a TTY, or env == PR number).
 * `confirmed` is the result of the interactive prompt (TTY only); callers pass undefined if not asked.
 */
/** @param {{info: any, pr: string, allowFlag: boolean, env?: Record<string, string | undefined>, isTTY?: boolean, confirmed?: boolean}} o */
export function decideTrust({ info, pr, allowFlag, env = process.env, isTTY = false, confirmed }) {
  if (isTrusted(info)) return { trusted: true, allowed: true, needsConfirm: false, reason: "trusted" };
  if (!allowFlag) return { trusted: false, allowed: false, needsConfirm: false, reason: "untrusted: pass --allow-untrusted-code" };
  if (isTTY) {
    if (confirmed === undefined) return { trusted: false, allowed: false, needsConfirm: true, reason: "confirmation required" };
    return confirmed
      ? { trusted: false, allowed: true, needsConfirm: false, reason: "untrusted, explicitly allowed" }
      : { trusted: false, allowed: false, needsConfirm: false, reason: "confirmation did not match" };
  }
  if (env.PR_REVIEW_ALLOW_UNTRUSTED === String(pr)) return { trusted: false, allowed: true, needsConfirm: false, reason: "untrusted, explicitly allowed (env)" };
  return { trusted: false, allowed: false, needsConfirm: false, reason: "untrusted: PR_REVIEW_ALLOW_UNTRUSTED must equal the PR number when there is no TTY" };
}

/** Notice for PRs that change build/runtime code (printed for every PR before `npm ci`). `site` is the repo-relative site dir. */
export function sensitivePatterns(site = ".") {
  const pre = site === "." ? "" : `${site.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/`;
  return [new RegExp(`^${pre}package\\.json$`), new RegExp(`^${pre}package-lock\\.json$`), new RegExp(`^${pre}starlight-pr-review\\.config\\.[cm]?[jt]s$`), new RegExp(`^${pre}astro\\.config\\.[cm]?[jt]s$`), new RegExp(`^${pre}patches/`)];
}
export function sensitiveChanges(files, site = ".") {
  const res = sensitivePatterns(site);
  return files.filter((f) => res.some((re) => re.test(f)));
}

/** On Windows `docs\\site` is an ordinary spelling of `docs/site`; elsewhere a backslash is a forbidden character. */
const winSlashes = (s) => (process.platform === "win32" ? s.replace(/\\/g, "/") : s);
// ---- site directory: where astro.config.* lives, relative to the repo root ----
/** Returns an error string, or null when `v` is an acceptable repo-relative site dir. Purely lexical. */
export function siteError(v) {
  const s = winSlashes(String(v));
  if (s === "" ) return "--site must not be empty";
  if (s.includes("\0") || s.includes("\\")) return `--site contains forbidden characters: ${JSON.stringify(s)}`;
  if (path.posix.isAbsolute(s) || path.win32.isAbsolute(s)) return `--site must be relative to the repo root, got ${JSON.stringify(s)}`;
  if (s.split("/").includes("..")) return `--site must not contain '..', got ${JSON.stringify(s)}`;
  return null;
}
/** "./docs//site/" -> "docs/site"; "." stays ".". */
export function normalizeSite(v) {
  const n = path.posix.normalize(winSlashes(String(v))).replace(/\/+$/, "");
  return n === "" ? "." : n;
}
/** Full validation against the reviewer's checkout: lexical rules, inside the repo, no symlink at any level, is a directory. */
export function validateSite(topLevel, site) {
  const bad = siteError(site);
  if (bad) throw new Error(bad);
  const rel = normalizeSite(site);
  if (rel === ".") return rel;
  let cur = path.resolve(topLevel);
  for (const part of rel.split("/")) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code === "ENOENT") throw new Error(`--site directory does not exist in this checkout: ${rel}`); throw e; }
    if (st.isSymbolicLink()) throw new Error(`--site must not go through a symlink: ${path.relative(topLevel, cur)}`);
    if (!st.isDirectory()) throw new Error(`--site is not a directory: ${rel}`);
  }
  const back = path.relative(fs.realpathSync(topLevel), fs.realpathSync(cur));
  if (back.startsWith("..") || path.isAbsolute(back)) throw new Error(`--site resolves outside the repo: ${rel}`);
  return rel;
}
export function findConfigFile(dir) {
  for (const n of SITE_CONFIG_NAMES) {
    try { if (fs.lstatSync(path.join(dir, n)).isFile()) return n; } catch { /* next */ }
  }
  return null;
}
/**
 * Locate the site in the REVIEWER's checkout (never the PR tree). Order: cwd, repo root, the single first-level subdirectory
 * that has an astro config. Returns {site, configFile}. Throws asking for --site when nothing (or more than one) matches.
 */
export function detectSite(topLevel, cwd = process.cwd()) {
  const root = path.resolve(topLevel);
  const here = path.resolve(cwd);
  const rel = path.relative(root, here);
  if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel) && findConfigFile(here)) {
    const site = validateSite(root, rel.split(path.sep).join("/"));
    return { site, configFile: findConfigFile(path.join(root, site)) };
  }
  const rootCfg = findConfigFile(root);
  if (rootCfg) return { site: ".", configFile: rootCfg };
  const hits = [];
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith(".") || e.name === "node_modules") continue;
    if (findConfigFile(path.join(root, e.name))) hits.push(e.name);
  }
  if (hits.length === 1) return { site: validateSite(root, hits[0]), configFile: findConfigFile(path.join(root, hits[0])) };
  throw new Error(hits.length > 1
    ? `Found astro configs in several directories (${hits.join(", ")}); pass --site <dir>.`
    : "Could not find astro.config.* in the current directory, the repo root or a single first-level subdirectory; pass --site <dir>.");
}
/** Every path derived from the site dir (all repo-relative, posix separators). */
export function sitePaths(site) {
  const s = normalizeSite(site);
  const j = (...p) => (s === "." ? path.posix.join(...p) : path.posix.join(s, ...p));
  const reviewConfigRel = j(REVIEW_CONFIG_NAME);
  const prefixes = [];
  if (s !== ".") { let acc = ""; for (const part of s.split("/")) { acc = acc ? `${acc}/${part}` : part; prefixes.push(acc); } }
  const guarded = [...prefixes, reviewConfigRel, j("node_modules"), j(".astro"), j(".astro/pr-review-launcher.json")];
  return { site: s, siteDirRel: s, reviewConfigRel, nodeModulesRel: j("node_modules"), astroCacheRel: j(".astro"), stateRel: j(".astro/pr-review-launcher.json"), lockRel: j("package-lock.json"), guarded };
}

// ---- symlink-safe paths inside the PR worktree ----
/**
 * Refuse symlinks anywhere between the worktree root and `target`, and make sure the real worktree is inside the real
 * cache dir. Components that do not exist yet are fine (they will be created as real directories).
 */
export function assertSafeInTree(cache, wt, target) {
  const realCache = fs.realpathSync(cache);
  const realWt = fs.realpathSync(wt);
  if (path.relative(realCache, realWt).startsWith("..") || path.relative(realCache, realWt) === "" || path.isAbsolute(path.relative(realCache, realWt))) {
    throw new Error(`Refusing: worktree resolves outside the cache dir: ${wt}`);
  }
  const rel = path.relative(path.resolve(wt), path.resolve(target));
  if (rel === "" ) return path.resolve(target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error(`Refusing path outside worktree: ${target}`);
  let cur = path.resolve(wt);
  for (const part of rel.split(path.sep)) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code === "ENOENT") break; throw e; }
    if (st.isSymbolicLink()) throw new Error(`Refusing: ${path.relative(wt, cur)} in the PR worktree is a symlink`);
  }
  // deepest existing ancestor must really live inside the worktree
  let probe = path.resolve(target);
  while (!fs.existsSync(probe)) probe = path.dirname(probe);
  const realProbe = fs.realpathSync(probe);
  const back = path.relative(realWt, realProbe);
  if (back.startsWith("..") || path.isAbsolute(back)) throw new Error(`Refusing: ${target} resolves outside the worktree`);
  return path.resolve(target);
}

/** Every location the launcher writes to or lets npm write to inside the PR worktree, for the given site dir. */
export const guardedRels = (site) => sitePaths(site).guarded;
export function assertWorktreeSafe(cache, wt, rels) {
  if (!Array.isArray(rels)) throw new Error("assertWorktreeSafe needs the guarded paths (use guardedRels(site))");
  for (const r of rels) assertSafeInTree(cache, wt, path.join(wt, r));
}

/** This package's integration entry as a file URL: dist/index.js when built, else src/index.ts. Lives outside any PR worktree. */
export function integrationUrl(cliDir) {
  const root = path.resolve(cliDir, "..", "..");
  const dist = path.join(root, "dist", "index.js");
  return pathToFileURL(fs.existsSync(dist) ? dist : path.join(root, "src", "index.ts")).href;
}

/**
 * Write a launcher-owned file inside the PR worktree without following a PR-committed symlink:
 * lstat (refuse symlinks and non-files), remove a stale regular file, then create exclusively ("wx").
 */
export function writeFileNoFollow(file, content) {
  let st = null;
  try { st = fs.lstatSync(file); } catch (e) { if (e.code !== "ENOENT") throw e; }
  if (st) {
    if (st.isSymbolicLink()) throw new Error(`Refusing to write through a symlink: ${file}`);
    if (!st.isFile()) throw new Error(`Refusing to overwrite a non-file: ${file}`);
    fs.unlinkSync(file);
  }
  fs.writeFileSync(file, content, { flag: "wx", mode: 0o600 });
}

export const DRY_RUN_NOTICE = "DRY RUN: the review plugin will not write to GitHub. This does not sandbox the PR's own site code (Astro config, integrations, components), which still runs on this machine with your access; the trust gate controls that.";

// ---- repo config (starlight-pr-review.config.*): code, so it is handled like the PR's own code ----
/**
 * Which copy of the repo config to use. Pure.
 *  - --no-repo-config: none.
 *  - --repo-config-from=local: the reviewer's checkout, whatever the trust level (safe for untrusted PRs).
 *  - default (pr): the PR's copy, only when the trust gate let the PR through (trusted, or explicitly allowed with
 *    --allow-untrusted-code). If the gate did not pass (only reachable under --print-only), no file is used.
 * @param {{noRepoConfig?: boolean, from?: string, trustAllowed: boolean}} o
 */
export function repoConfigOrigin({ noRepoConfig = false, from = "pr", trustAllowed }) {
  if (noRepoConfig) return "off";
  if (from === "local") return "local";
  return trustAllowed ? "pr" : "off";
}

/** Walk `parts` below `base`, refusing a symlink at any level (missing components stop the walk). */
function assertNoSymlinks(base, parts, label) {
  let cur = path.resolve(base);
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try { st = fs.lstatSync(cur); } catch (e) { if (e.code === "ENOENT") return; throw e; }
    if (st.isSymbolicLink()) throw new Error(`Refusing repo config: ${label} ${path.relative(base, cur) || part} is a symlink`);
  }
}

/**
 * Find and read the repo config of `origin` ("pr" = the PR worktree, "local" = the reviewer's checkout).
 * Returns null when there is none, else {name, rel, origin, file, sha256, specifier}.
 * Only REPO_CONFIG_NAMES are looked at; a symlink at the file or any parent, a non-regular file, or two candidate names
 * at once is an error. `specifier` is what the generated wrapper imports: "./<name>" for the PR copy (it sits next to the
 * wrapper), an absolute file URL for the local copy.
 */
export function resolveRepoConfig({ origin, topLevel, wt, cache, site }) {
  if (origin !== "pr" && origin !== "local") throw new Error(`Unknown repo config origin: ${origin}`);
  const s = normalizeSite(site);
  const siteParts = s === "." ? [] : s.split("/");
  const root = origin === "pr" ? wt : topLevel;
  if (origin === "pr") assertSafeInTree(cache, wt, path.join(wt, ...siteParts));
  assertNoSymlinks(root, siteParts, "directory");
  const dir = path.join(root, ...siteParts);
  const found = [];
  for (const name of REPO_CONFIG_NAMES) {
    let st = null;
    try { st = fs.lstatSync(path.join(dir, name)); } catch (e) { if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e; }
    if (!st) continue;
    if (st.isSymbolicLink()) throw new Error(`Refusing repo config: ${path.posix.join(s, name)} is a symlink`);
    if (!st.isFile()) throw new Error(`Refusing repo config: ${path.posix.join(s, name)} is not a regular file`);
    found.push(name);
  }
  if (found.length > 1) throw new Error(`Several repo configs found (${found.join(", ")}); keep exactly one.`);
  if (!found.length) return null;
  const name = found[0];
  const file = path.join(dir, name);
  // O_NOFOLLOW where available closes the lstat/read gap; the content hash is of exactly the bytes read here.
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(file, flags);
  let buf;
  try { buf = fs.readFileSync(fd); } finally { fs.closeSync(fd); }
  return {
    name, origin, file,
    rel: path.posix.join(s, name),
    sha256: sha256Hex(buf, createHash),
    specifier: origin === "pr" ? `./${name}` : pathToFileURL(file).href,
  };
}

/** The line printed before the dev server starts: relative path, origin and sha256. */
export const repoConfigLine = (c) => `repo config: ${c.rel} (${c.origin === "pr" ? "PR" : "local checkout"} copy) sha256 ${c.sha256}`;
