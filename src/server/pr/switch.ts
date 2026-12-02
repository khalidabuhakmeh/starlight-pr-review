import type { CheckoutStatus } from "../../shared/api.js";
import { findPr, PrNotFoundError, readCheckout, type Checkout, type RestLike } from "../../shared/pr-detect.mjs";
import { run as realRun } from "../exec.js";
import type { RepoRef } from "../../shared/types.js";

const key = (c: Checkout): string => (c.branch !== null ? `branch:${c.branch}` : `detached:${c.sha ?? "?"}`);
/** A failed lookup (e.g. gh offline) is retried after this long; a definite answer is kept until the checkout changes again. */
const ERROR_TTL_MS = 30_000;

export interface SwitchWatcher {
  /** Reads the local branch (one cheap `git` call). `gh` runs only when the branch/detached commit differs from the one being reviewed, and once per such change. */
  status(): Promise<CheckoutStatus>;
}

/**
 * Notices that the reviewer moved the checkout to another branch while the server runs. Never switches anything itself:
 * it only reports which PR (if any) the new checkout belongs to.
 */
export function createSwitchWatcher(o: {
  root: string;
  repo: RepoRef;
  rest: RestLike;
  reviewing: number;
  baseline: Checkout;
  run?: typeof realRun;
  now?: () => number;
}): SwitchWatcher {
  const run = o.run ?? realRun;
  const now = o.now ?? Date.now;
  const base = key(o.baseline);
  let cached: { k: string; at: number; p: Promise<Pick<CheckoutStatus, "pr" | "error">>; failed?: boolean } | undefined;

  const lookup = async (co: Checkout): Promise<Pick<CheckoutStatus, "pr" | "error">> => {
    try {
      const f = await findPr(o.repo, { run: run as any, rest: o.rest, cwd: o.root, env: { ...process.env, PR_REVIEW_PR: "" }, checkout: co });
      return { pr: { number: f.meta.number, headRefName: f.meta.headRefName ?? "", url: f.meta.url ?? "" } };
    } catch (e) {
      if (e instanceof PrNotFoundError) return e.incomplete ? { pr: null, error: "GitHub could not be reached for the lookup" } : { pr: null };
      return { pr: null, error: (e as Error).message };
    }
  };

  return {
    async status() {
      const co = await readCheckout(run as any, o.root);
      const k = key(co);
      const checkedAt = new Date(now()).toISOString();
      const common = { branch: co.branch, head: co.sha, reviewing: o.reviewing, pinned: false, checkedAt };
      if (k === base) {
        cached = undefined;
        return { ...common, changed: false, pr: null };
      }
      if (!cached || cached.k !== k || (cached.failed && now() - cached.at > ERROR_TTL_MS)) {
        const entry: NonNullable<typeof cached> = { k, at: now(), p: lookup(co) };
        entry.p.then((r) => { if (r.error) entry.failed = true; });
        cached = entry;
      }
      const r = await cached.p;
      return { ...common, changed: true, ...r };
    },
  };
}
