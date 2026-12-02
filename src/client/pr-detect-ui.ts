/** "No PR found" empty state and the branch-switch notice. Pure DOM builders; the drawer decides when to show them. */
import type { CheckoutStatus, NoPrDetails } from "../shared/api.js";
import { h } from "./dom.js";
import type { ApiError } from "./api.js";

export function noPrDetails(e: unknown): NoPrDetails | null {
  const er = e as ApiError | undefined;
  const d = er?.details as Partial<NoPrDetails> | undefined;
  return er?.status === 422 && d?.code === "no-pr" && Array.isArray(d.tried) ? (d as NoPrDetails) : null;
}

const code = (t: string) => Object.assign(h("code"), { textContent: t });

/** What the reviewer is on right now, e.g. "branch feature/x at 1a2b3c4" or "detached HEAD at 1a2b3c4". */
export function describeCheckout(branch: string | null, head: string | null): string {
  const at = head ? ` at ${head.slice(0, 7)}` : "";
  return branch ? `branch ${branch}${at}` : `detached HEAD${at}`;
}

export function renderNoPr(d: NoPrDetails, onRetry: () => Promise<void>): HTMLElement {
  const root = h("section", "empty no-pr");
  root.setAttribute("role", "region");
  root.setAttribute("aria-label", "No pull request found");
  root.append(h("h2", "empty-title", "No pull request found for this checkout"));
  root.append(h("p", "empty-where", `${d.repo}: you are on ${describeCheckout(d.branch, d.head)}.`));
  if (d.candidates.length) {
    root.append(h("p", "empty-why", "Several open PRs match and none was picked. Choose one with PR_REVIEW_PR=<number> or the CLI:"));
    const list = h("ul", "empty-candidates");
    for (const c of d.candidateInfo?.length ? d.candidateInfo : d.candidates.map((number) => ({ number, title: "", base: "?", headRepo: null }))) {
      list.append(h("li", undefined, `#${c.number}${c.title ? ` ${c.title}` : ""} (base ${c.base}${c.headRepo ? `, from ${c.headRepo}` : ""})`));
    }
    root.append(list);
  }
  const tried = h("ul", "empty-tried");
  for (const t of d.tried) tried.append(h("li", undefined, t));
  root.append(h("p", "empty-label", "What was tried"), tried);
  const fix = h("ul", "empty-fix");
  const li1 = h("li");
  li1.append("Push the branch and open a PR for it, then press Retry.");
  const li2 = h("li");
  li2.append("Or restart the dev server with ", code("PR_REVIEW_PR=<number>"), ".");
  const li3 = h("li");
  li3.append("Or run the CLI with a number: ", code("npx starlight-pr-review <number>"), ".");
  fix.append(li1, li2, li3);
  root.append(h("p", "empty-label", "How to fix it"), fix);
  const row = h("div", "bar");
  const btn = h("button", "primary", "Retry");
  btn.type = "button";
  btn.title = "Look for a PR again (runs gh once)";
  const status = h("span", "empty-status");
  status.setAttribute("role", "status");
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    status.textContent = "Looking…";
    try {
      await onRetry();
    } finally {
      btn.disabled = false;
      status.textContent = "";
    }
  });
  row.append(btn, status);
  root.append(row);
  return root;
}

/** The notice text, or null when nothing needs saying. `drafts` = unsent drafts of the PR under review. */
export function switchNoticeText(s: CheckoutStatus | null, drafts: number): string | null {
  if (!s || s.pinned || !s.changed) return null;
  if (s.error) return null; // the lookup failed; stay quiet rather than claim anything about the new branch
  if (s.pr && s.pr.number === s.reviewing) return null;
  const where = s.branch ? `branch ${s.branch}` : `commit ${s.head?.slice(0, 7) ?? "?"}`;
  const kept = drafts ? ` Your ${drafts} unsent draft${drafts === 1 ? " is" : "s are"} kept for PR #${s.reviewing}.` : "";
  return s.pr ? `You switched to ${where} (PR #${s.pr.number}). Reload to review it.${kept}` : `You switched to ${where}, which has no open PR. Reload to see your options.${kept}`;
}

export function renderSwitchNotice(text: string, onReload: () => Promise<void>): HTMLElement {
  const b = h("div", "banner note switch-notice");
  b.setAttribute("role", "status");
  const msg = h("span", "grow", text);
  const btn = h("button", "reload", "Reload");
  btn.type = "button";
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    try {
      await onReload();
    } finally {
      btn.disabled = false;
    }
  });
  b.append(msg, btn);
  return b;
}
