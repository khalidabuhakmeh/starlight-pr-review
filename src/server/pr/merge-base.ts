import { run } from "../exec.js";

/** First ref (in order) that has a merge-base with `head`; null when none does. */
export async function findMergeBase(cwd: string, refs: string[], head: string): Promise<string | null> {
  for (const ref of refs) {
    if (!ref) continue;
    const r = await run("git", ["merge-base", ref, head], { cwd });
    if (r.code === 0 && isObjectId(r.stdout.trim())) return r.stdout.trim();
  }
  return null;
}

/** A full object id: 40 hex (SHA-1) or 64 hex (SHA-256). Anything else never reaches `git show` or the contents API. */
export const isObjectId = (s: unknown): s is string => typeof s === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(s);

/**
 * Reader for old-side text: `git show <merge-base>:<path>`. GitHub's patch describes old lines at the MERGE-BASE of the PR's
 * base and head, so anything that maps old line numbers to source (frontmatter keys, region) must read it, never the base branch tip.
 */
export function mergeBaseReader(cwd: string, mergeBase: () => Promise<string | null>, fallback?: (sha: string, path: string) => Promise<string>) {
  let p: Promise<string | null> | undefined;
  const once = () => (p ??= mergeBase().catch(() => null));
  return async (path: string): Promise<string> => {
    const mb = await once();
    if (!isObjectId(mb)) throw new Error("no usable merge-base"); // callers fall back to the base-branch read
    const r = await run("git", ["show", `${mb}:${path}`], { cwd });
    if (r.code === 0) return r.stdout;
    if (fallback) return fallback(mb, path);
    throw new Error(`cannot read ${path} at the merge-base`);
  };
}
