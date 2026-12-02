// Finds the PR for a checkout. Shared by the dev plugin (src/server/pr/detect.ts) and the launcher CLI (src/cli/main.mjs).
// Plain ES module with no imports, so the CLI can load it without a build. Everything external is injected:
//   run(cmd, args, {cwd}) -> {code, stdout, stderr}   (only `gh` and `git`, fixed argv, never a shell)
//   rest(method, path)    -> {status, body}           (GitHub REST through `gh api`)
// Branch names and SHAs come from git and are data: a SHA must be hex, a branch only ever goes into one argv element or a
// URL-encoded query value.

export const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const GH_FIELDS = "number,headRefOid,headRefName,baseRefName,url,labels,state";
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

/** Parse SSH (`git@host:o/r.git`, `ssh://git@host/o/r`) and HTTPS remotes (optional credentials). */
export function parseRemoteUrl(url) {
  const u = String(url).trim();
  const m = /^(?:[\w.-]+@)?[\w.-]+:(?!\/\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(u) ?? /^(?:ssh|https?|git):\/\/(?:[^@/]+@)?[^/:]+(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(u);
  return m ? { owner: m[1], name: m[2] } : null;
}

const infoOf = (p) => ({ number: p.number, title: String(p.title ?? ""), base: p.base?.ref ?? "?", headRepo: p.head?.repo?.full_name ?? null });
const describeInfo = (c) => `#${c.number}${c.title ? ` "${c.title}"` : ""} (base ${c.base}${c.headRepo ? `, from ${c.headRepo}` : ""})`;
const CHOOSE = "Choose one: set PR_REVIEW_PR=<number>, or run the CLI with a number (npx starlight-pr-review <number>).";

export class PrNotFoundError extends Error {
  /** @param {string} message @param {{branch: string|null, sha: string|null, tried: string[], slug: string, candidates?: number[], candidateInfo?: Array<{number: number, title: string, base: string, headRepo: string|null}>, incomplete?: boolean}} info */
  constructor(message, info) {
    super(message);
    this.name = "PrNotFoundError";
    this.code = "no-pr";
    this.branch = info.branch;
    this.sha = info.sha;
    this.tried = info.tried;
    this.slug = info.slug;
    this.candidates = info.candidates ?? [];
    this.candidateInfo = info.candidateInfo ?? [];
    /** A lookup failed for a reason other than "not found" (rate limit, network): the answer may be wrong, retry later. */
    this.incomplete = info.incomplete === true;
  }
}

function fromGh(j) {
  return {
    number: j.number,
    headRefOid: j.headRefOid,
    baseRefName: j.baseRefName,
    headRefName: j.headRefName,
    url: j.url,
    labels: (j.labels ?? []).map((l) => (typeof l === "string" ? l : l.name)),
  };
}
export function fromRest(j) {
  return {
    number: j.number,
    headRefOid: j.head.sha,
    baseRefName: j.base.ref,
    headRefName: j.head.ref,
    url: j.html_url,
    labels: (j.labels ?? []).map((l) => l.name),
  };
}

/** The checkout's current branch (null when detached) and HEAD commit (null when not a valid hex SHA). */
export async function readCheckout(run, cwd) {
  const b = await run("git", ["symbolic-ref", "--short", "-q", "HEAD"], { cwd });
  const name = b.code === 0 ? b.stdout.trim() : "";
  const branch = name && !/[\0\r\n]/.test(name) ? name : null;
  const h = await run("git", ["rev-parse", "HEAD"], { cwd });
  const sha = h.code === 0 && SHA_RE.test(h.stdout.trim()) ? h.stdout.trim().toLowerCase() : null;
  return { branch, sha };
}

/**
 * Choose among open PRs returned for a commit: those whose head is exactly HEAD win over those that merely contain it;
 * with several, the one whose head ref is the current branch; otherwise ambiguous (never guess).
 * @returns {{pr: any} | {ambiguous: number[]} | null}
 */
export function pickForCommit(prs, sha, branch) {
  const open = (Array.isArray(prs) ? prs : []).filter((p) => p && p.state === "open" && p.head?.sha && p.base?.ref);
  if (!open.length) return null;
  const exact = open.filter((p) => String(p.head.sha).toLowerCase() === sha);
  const pool = exact.length ? exact : open;
  if (pool.length === 1) return { pr: pool[0] };
  const byRef = branch ? pool.filter((p) => p.head.ref === branch) : [];
  if (byRef.length === 1) return { pr: byRef[0] };
  const sorted = [...pool].sort((a, b) => a.number - b.number);
  return { ambiguous: sorted.map((p) => p.number), infos: sorted.map(infoOf) };
}

const PER_PAGE = 100;
/** More than this many pages (of PER_PAGE) is "too many to be sure": the caller refuses to guess. */
export const MAX_PAGES = 10;

/**
 * Every page of a list endpoint, `per_page=100`, by page loop (works with any transport; no Link headers needed).
 * @returns {Promise<{status: number, items: any[], complete: boolean}>} status of the first page; complete=false when a later page failed or the cap was hit
 */
export async function listAll(rest, path) {
  const sep = path.includes("?") ? "&" : "?";
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const r = await rest("GET", `${path}${sep}per_page=${PER_PAGE}&page=${page}`);
    if (r.status !== 200 || !Array.isArray(r.body)) return { status: page === 1 ? r.status : 0, items, complete: false };
    items.push(...r.body);
    if (r.body.length < PER_PAGE) return { status: 200, items, complete: true };
  }
  return { status: 200, items, complete: false };
}

const short = (s) => (s ? s.slice(0, 7) : "?");

/**
 * Order: forced number (PR_REVIEW_PR) -> `gh pr view` for the current branch -> REST pulls?head=<owner>:<branch>&state=open
 * -> REST commits/<sha>/pulls (detached HEAD, or nothing found by branch). Throws PrNotFoundError listing what was tried.
 * @returns {Promise<{meta: any, via: "env"|"branch-gh"|"branch-rest"|"commit", reason: string, branch: string|null, sha: string|null}>}
 */
export async function findPr(repo, { run, rest, cwd, env = process.env, checkout } = {}) {
  const slug = `${repo.owner}/${repo.name}`;
  const forced = env.PR_REVIEW_PR?.trim();
  if (forced !== undefined && forced !== "" && !/^\d+$/.test(forced)) throw new Error("PR_REVIEW_PR must be a PR number");
  const co = checkout ?? (await readCheckout(run, cwd));
  const { branch, sha } = co;

  if (forced) {
    const gh = await run("gh", ["pr", "view", forced, "--repo", slug, "--json", GH_FIELDS], { cwd });
    if (gh.code === 0) {
      try {
        const m = fromGh(JSON.parse(gh.stdout));
        if (m.number && m.headRefOid) return { meta: m, via: "env", reason: `PR_REVIEW_PR=${forced}`, branch, sha };
      } catch { /* fall through to REST */ }
    }
    const r = await rest("GET", `/repos/${slug}/pulls/${forced}`);
    if (r.status === 200) return { meta: fromRest(r.body), via: "env", reason: `PR_REVIEW_PR=${forced}`, branch, sha };
    throw new Error(`PR #${forced} not found in ${slug} (HTTP ${r.status})`);
  }

  const tried = ["PR_REVIEW_PR is not set"];
  let incomplete = false;
  if (branch) {
    const gh = await run("gh", ["pr", "view", "--repo", slug, "--json", GH_FIELDS], { cwd });
    let note = `gh pr view for branch ${branch}: no PR`;
    let viaGh = null;
    if (gh.code === 0) {
      try {
        const j = JSON.parse(gh.stdout);
        const m = fromGh(j);
        if (m.number && m.headRefOid) {
          if (!j.state || j.state === "OPEN") viaGh = m;
          else note = `gh pr view for branch ${branch}: #${m.number} is ${String(j.state).toLowerCase()}, not open`;
        }
      } catch { /* treat as none */ }
    }
    tried.push(viaGh ? `gh pr view for branch ${branch}: #${viaGh.number}` : note);

    // `gh pr view` names one PR even when several are open for the branch (e.g. against different bases), so the list is always read.
    const owners = new Set([repo.owner]);
    const origin = await run("git", ["remote", "get-url", "origin"], { cwd });
    const o = origin.code === 0 ? parseRemoteUrl(origin.stdout) : null;
    if (o) owners.add(o.owner);
    const open = new Map();
    for (const owner of owners) {
      const r = await listAll(rest, `/repos/${slug}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`);
      for (const p of r.items) if (p && p.number && (!p.state || p.state === "open")) open.set(p.number, p);
      if (!r.complete) {
        if (r.status === 200 || r.items.length) {
          // some matches were seen but not all of them (page cap or a failed later page): whether there is a second one is unknown
          tried.push(`open PRs with head ${owner}:${branch}: the list could not be read completely`);
          throw new PrNotFoundError(`Could not read every open PR with head ${owner}:${branch} in ${slug} (more than ${MAX_PAGES * PER_PAGE} or a failed page), so none was picked.\n${CHOOSE}`, { branch, sha, tried, slug, candidates: [...open.keys()].sort((a, b) => a - b), incomplete: true });
        }
        if (r.status !== 404) incomplete = true;
      }
    }
    if (viaGh) open.set(viaGh.number, open.get(viaGh.number) ?? null);
    if (open.size > 1) {
      const pulls = [...open.values()].filter(Boolean);
      const infos = pulls.map(infoOf).sort((a, b) => a.number - b.number);
      if (infos.length < open.size) infos.push(...[...open.keys()].filter((n) => !pulls.some((p) => p.number === n)).map((n) => ({ number: n, title: "", base: "?", headRepo: null })));
      infos.sort((a, b) => a.number - b.number);
      tried.push(`open PRs with head ${[...owners].map((x) => `${x}:${branch}`).join(" or ")}: ${infos.length}`);
      const msg = `Several open PRs have branch ${branch} as their head in ${slug}, so none was picked:\n${infos.map((c) => `  - ${describeInfo(c)}`).join("\n")}\n${CHOOSE}`;
      throw new PrNotFoundError(msg, { branch, sha, tried, slug, candidates: infos.map((c) => c.number), candidateInfo: infos, incomplete });
    }
    if (viaGh) return { meta: viaGh, via: "branch-gh", reason: `open PR for branch ${branch}`, branch, sha };
    if (open.size === 1) return { meta: fromRest([...open.values()][0]), via: "branch-rest", reason: `open PR for branch ${branch}`, branch, sha };
    tried.push(`open PRs with head ${[...owners].map((x) => `${x}:${branch}`).join(" or ")}: none`);
  } else {
    tried.push("branch lookup skipped: detached HEAD");
  }

  let candidates = [];
  let candidateInfo = [];
  if (sha) {
    const all = await listAll(rest, `/repos/${slug}/commits/${sha}/pulls`);
    const r = { status: all.status, body: all.items };
    if (r.status === 200 && !all.complete) {
      tried.push(`open PRs for commit ${short(sha)}: the list could not be read completely`);
      throw new PrNotFoundError(`Could not read every PR for commit ${short(sha)} in ${slug} (more than ${MAX_PAGES * PER_PAGE} or a failed page), so none was picked.\n${CHOOSE}`, { branch, sha, tried, slug, incomplete: true });
    }
    if (r.status === 200) {
      const pick = pickForCommit(r.body, sha, branch);
      if (pick && "pr" in pick) {
        const exact = String(pick.pr.head.sha).toLowerCase() === sha;
        return {
          meta: fromRest(pick.pr),
          via: "commit",
          reason: exact ? `open PR whose head is commit ${short(sha)}` : `open PR containing commit ${short(sha)}`,
          branch,
          sha,
        };
      }
      if (pick) {
        candidates = pick.ambiguous;
        candidateInfo = pick.infos;
        tried.push(`open PRs for commit ${short(sha)}: several (${candidates.map((n) => `#${n}`).join(", ")}) and none matches the branch`);
      } else tried.push(`open PRs for commit ${short(sha)}: none`);
    } else {
      if (r.status !== 404) incomplete = true;
      tried.push(`open PRs for commit ${short(sha)}: GitHub answered HTTP ${r.status}`);
    }
  } else tried.push("commit lookup skipped: HEAD is not a readable commit");

  const where = branch ? `branch ${branch} (HEAD ${short(sha)})` : `detached HEAD ${short(sha)}`;
  const msg = `No open PR found for ${where} in ${slug}.\nTried:\n${tried.map((t) => `  - ${t}`).join("\n")}\n` +
    `Choose a PR: set PR_REVIEW_PR=<number>, or run the CLI with a number (npx starlight-pr-review <number>). ` +
    `Or push the branch and open a PR for it.`;
  throw new PrNotFoundError(msg, { branch, sha, tried, slug, candidates, candidateInfo, incomplete });
}
