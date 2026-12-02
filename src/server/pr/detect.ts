import type { PrMeta, RepoRef } from "../../shared/types.js";
import { run as realRun } from "../exec.js";
import type { Transport } from "../github/transport.js";
import { findPr, parseRemoteUrl as parse, type FoundPr } from "../../shared/pr-detect.mjs";

export { PrNotFoundError, readCheckout } from "../../shared/pr-detect.mjs";

type Run = typeof realRun;
export interface DetectDeps {
  env?: NodeJS.ProcessEnv;
  run?: Run;
  cwd?: string;
}

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export const parseRemoteUrl = (url: string): RepoRef | null => parse(url);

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

/**
 * PR_REVIEW_PR (validated digits) → `gh pr view` for the current branch → REST `pulls?head=<owner>:<branch>` → REST
 * `commits/<sha>/pulls` for the HEAD commit (detached HEAD, or nothing found by branch). Every gh call passes --repo.
 * Throws PrNotFoundError (with what was tried) when nothing matches.
 */
export async function detectPrDetailed(repo: RepoRef, transport: Transport, deps: DetectDeps = {}): Promise<FoundPr> {
  return findPr(repo, {
    run: deps.run ?? realRun,
    rest: (m, p) => transport.rest(m, p),
    cwd: deps.cwd,
    env: deps.env ?? process.env,
  });
}

export async function detectPr(repo: RepoRef, transport: Transport, deps: DetectDeps = {}): Promise<PrMeta> {
  return (await detectPrDetailed(repo, transport, deps)).meta;
}
