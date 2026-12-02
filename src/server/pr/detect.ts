import type { PrMeta, RepoRef } from "../../shared/types.js";
import { run as realRun } from "../exec.js";
import type { Transport } from "../github/transport.js";

type Run = typeof realRun;
export interface DetectDeps {
  env?: NodeJS.ProcessEnv;
  run?: Run;
  cwd?: string;
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

/** Parse SSH (`git@github.com:o/r.git`, `ssh://git@github.com/o/r`) and HTTPS (with optional credentials) remotes. */
export function parseRemoteUrl(url: string): RepoRef | null {
  const u = url.trim();
  const m = /^(?:[\w.-]+@)?[\w.-]+:(?!\/\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(u) ?? /^(?:ssh|https?|git):\/\/(?:[^@/]+@)?[^/:]+(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(u);
  return m ? { owner: m[1]!, name: m[2]! } : null;
}

export async function detectRepo(deps: DetectDeps = {}): Promise<RepoRef & { source: "env" | "gh" | "origin" }> {
  const env = deps.env ?? process.env;
  const run = deps.run ?? realRun;
  const forced = env.PR_REVIEW_REPO?.trim();
  if (forced) {
    if (!REPO_RE.test(forced)) throw new Error("PR_REVIEW_REPO must look like owner/repo");
    const [owner, name] = forced.split("/");
    return { owner: owner!, name: name!, source: "env" };
  }
  const gh = await run("gh", ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"], { cwd: deps.cwd });
  const nwo = gh.stdout.trim();
  if (gh.code === 0 && REPO_RE.test(nwo)) {
    const [owner, name] = nwo.split("/");
    return { owner: owner!, name: name!, source: "gh" };
  }
  const git = await run("git", ["remote", "get-url", "origin"], { cwd: deps.cwd });
  const parsed = git.code === 0 ? parseRemoteUrl(git.stdout) : null;
  if (parsed) return { ...parsed, source: "origin" };
  throw new Error("Could not determine the GitHub repo: set PR_REVIEW_REPO=owner/repo");
}

const GH_FIELDS = "number,headRefOid,headRefName,baseRefName,url,labels";

function fromGh(j: any): PrMeta {
  return {
    number: j.number,
    headRefOid: j.headRefOid,
    baseRefName: j.baseRefName,
    headRefName: j.headRefName,
    url: j.url,
    labels: (j.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
  };
}
function fromRest(j: any): PrMeta {
  return {
    number: j.number,
    headRefOid: j.head.sha,
    baseRefName: j.base.ref,
    headRefName: j.head.ref,
    url: j.html_url,
    labels: (j.labels ?? []).map((l: any) => l.name),
  };
}

/**
 * PR_REVIEW_PR (validated digits) → `gh pr view` → REST `pulls?head=<owner>:<branch>`.
 * Every gh call passes --repo.
 */
export async function detectPr(repo: RepoRef, transport: Transport, deps: DetectDeps = {}): Promise<PrMeta> {
  const env = deps.env ?? process.env;
  const run = deps.run ?? realRun;
  const slug = `${repo.owner}/${repo.name}`;
  const forced = env.PR_REVIEW_PR?.trim();
  if (forced !== undefined && forced !== "" && !/^\d+$/.test(forced)) throw new Error("PR_REVIEW_PR must be a PR number");

  const ghArgs = ["pr", "view", ...(forced ? [forced] : []), "--repo", slug, "--json", GH_FIELDS];
  const gh = await run("gh", ghArgs, { cwd: deps.cwd });
  if (gh.code === 0) {
    try {
      const m = fromGh(JSON.parse(gh.stdout));
      if (m.number && m.headRefOid) return m;
    } catch {
      /* fall through to REST */
    }
  }

  if (forced) {
    const r = await transport.rest("GET", `/repos/${slug}/pulls/${forced}`);
    if (r.status === 200) return fromRest(r.body);
    throw new Error(`PR #${forced} not found in ${slug} (HTTP ${r.status})`);
  }

  const br = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: deps.cwd });
  const branch = br.stdout.trim();
  if (br.code !== 0 || !branch || branch === "HEAD") throw new Error("No PR found: detached HEAD. Set PR_REVIEW_PR=<number>");
  const owners = new Set([repo.owner]);
  const origin = await run("git", ["remote", "get-url", "origin"], { cwd: deps.cwd });
  const o = origin.code === 0 ? parseRemoteUrl(origin.stdout) : null;
  if (o) owners.add(o.owner);
  for (const owner of owners) {
    const r = await transport.rest("GET", `/repos/${slug}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=open`);
    if (r.status === 200 && Array.isArray(r.body) && r.body.length) return fromRest(r.body[0]);
  }
  throw new Error(`No open PR found for branch ${branch} in ${slug}. Set PR_REVIEW_PR=<number>`);
}
