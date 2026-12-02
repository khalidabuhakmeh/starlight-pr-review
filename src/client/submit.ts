/** Submit dialog (D25). The server is the source of truth for "a submit is in flight" (409). */
import { buildSummary } from "../shared/summary.js";
import type { ReviewEvent } from "../shared/types.js";
import type { StaleDraft, SubmitBlockedDetails } from "../shared/api.js";
import { api, type ApiError } from "./api.js";
import { button, h } from "./dom.js";
import type { Ctx } from "./ctx.js";

const EVENTS: Array<[ReviewEvent, string, string]> = [
  ["COMMENT", "Comment", "Posts your comments without approving or blocking."],
  ["APPROVE", "Approve", "Marks the PR as ready to merge. GitHub refuses this on your own PR."],
  ["REQUEST_CHANGES", "Request changes", "Blocks merging until the author addresses them."],
];

/** "3 comments · 1 suggestion · 2 replies" */
export function draftCounts(drafts: Array<{ kind: string; suggestion?: string }>): string {
  const replies = drafts.filter((d) => d.kind === "reply").length;
  const comments = drafts.length - replies;
  const suggestions = drafts.filter((d) => d.suggestion !== undefined).length;
  const p = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const parts = [p(comments, "comment")];
  if (suggestions) parts.push(p(suggestions, "suggestion"));
  if (replies) parts.push(p(replies, "reply").replace("replys", "replies"));
  return parts.join(" · ");
}

export class SubmitDialog {
  private root?: HTMLElement;
  private inFlight = false;
  private unsub?: () => void;
  private destroyed = false;

  constructor(private ctx: Ctx) {}

  close() {
    if (this.inFlight) return;
    this.teardown();
  }

  /** Final: removes the dialog even mid-request; the request's continuation then does nothing. */
  destroy() {
    this.destroyed = true;
    this.teardown();
  }

  private teardown() {
    this.unsub?.();
    this.unsub = undefined;
    this.root?.remove();
    this.root = undefined;
  }

  get isOpen() {
    return !!this.root;
  }

  open() {
    if (this.root || this.destroyed) return;
    const ctx = this.ctx;
    if (ctx.writable?.() === false) return; // read-only: cached data or a stale diff
    const st = ctx.getState();
    if (!st) return;
    const root = (this.root = h("div", "modal-wrap"));
    const dlg = h("div", "modal");
    dlg.setAttribute("role", "dialog");
    dlg.setAttribute("aria-modal", "true");
    dlg.setAttribute("aria-label", "Submit review");
    root.append(dlg);
    ctx.shadow.append(root);
    let event: ReviewEvent = "COMMENT";
    const summary = h("textarea");
    summary.rows = 7;
    summary.setAttribute("aria-label", "Review summary");
    const draftsBox = h("div", "dlg-drafts");
    const errBox = h("div", "banner err");
    errBox.hidden = true;
    errBox.setAttribute("role", "alert");
    const repairBox = h("div", "banner err repair");
    repairBox.hidden = true;
    repairBox.setAttribute("role", "alert");
    const staleBox = h("div", "banner err stale");
    staleBox.hidden = true;
    staleBox.setAttribute("role", "alert");
    const okBox = h("div", "banner ok");
    okBox.hidden = true;
    okBox.setAttribute("role", "status");
    const go = h("button", "primary", "Submit review");
    go.type = "button";
    const asComment = button("Submit as Comment instead", () => {
      event = "COMMENT";
      radios.COMMENT.checked = true;
      void send();
    });
    asComment.hidden = true;
    const radios = {} as Record<ReviewEvent, HTMLInputElement>;
    const evRow = h("div", "events");
    for (const [v, label, why] of EVENTS) {
      const l = h("label", `radio choice choice-${v.toLowerCase()}`);
      const r = h("input");
      r.type = "radio";
      r.name = "pr-review-event";
      r.checked = v === event;
      r.addEventListener("change", () => (event = v));
      radios[v] = r;
      const txt = h("span", "choice-text");
      txt.append(h("strong", "", label), h("small", "", why));
      l.append(r, txt);
      evRow.append(l);
    }

    const generated = () => {
      const s = ctx.getState()!;
      return buildSummary(ctx.drafts.list(), s.files, { contentPrefix: s.contentPrefix });
    };
    const refresh = () => {
      const s = ctx.getState()!;
      // not pre-filled: the generated summary is the placeholder, and is what gets posted while the box stays empty
      summary.placeholder = `Optional. Leave empty to post this summary:\n\n${generated()}`;
      draftsBox.replaceChildren();
      const bad = ctx.drafts.unsynced();
      const total = ctx.drafts.list().length;
      draftsBox.append(h("div", "meta", `${total ? draftCounts(ctx.drafts.list()) : "No comments yet. This posts only the summary."}${s.dryRun ? " · DRY RUN: nothing is posted to GitHub" : ""}`));
      if (bad.length) {
        const b = h("div", "banner err");
        b.setAttribute("role", "alert");
        b.append(`${bad.length} draft${bad.length === 1 ? " is" : "s are"} not synced to GitHub. Retry them, or delete/edit them, before submitting.`);
        const ul = h("ul");
        for (const d of bad) ul.append(h("li", "", `${d.path.split("/").pop()}${d.startLine < 1 ? " (whole file)" : `:${d.startLine}`}${d.error ? ` — ${d.error}` : ` (${d.status})`}`));
        b.append(ul, button("Retry all", () => void retryAll()));
        draftsBox.append(b);
      }
      const gate = !s.drift.ok;
      if (gate) draftsBox.append(Object.assign(h("div", "banner err", "Local checkout is not at the PR head; fix the drift (see the drawer header) before submitting."), { role: "alert" }));
      go.disabled = this.inFlight || repairing || bad.length > 0 || gate;
      go.title = this.inFlight ? "Submitting…" : bad.length ? "Retry unsynced drafts first" : gate ? "Drift detected" : "";
    };
    const retryAll = async () => {
      for (const d of ctx.drafts.unsynced()) {
        if (this.root !== root) return;
        try {
          await ctx.drafts.update(d.draftId, d.body, d.suggestion);
        } catch {
          /* the draft list shows the error */
        }
      }
      if (this.root === root) refresh();
    };

    let repairing = false;
    const showBlocked = (d: SubmitBlockedDetails) => {
      repairBox.replaceChildren();
      repairBox.hidden = false;
      repairBox.append(
        d.reviewStale
          ? "Your pending review was deleted on GitHub, so its comments are gone. Nothing was submitted. Restoring creates a new pending review from your local drafts."
          : `${d.missing.length} comment${d.missing.length === 1 ? " is" : "s are"} missing from your pending review on GitHub (deleted there?). Nothing was submitted.`,
      );
      const ul = h("ul");
      for (const m of d.missing) ul.append(h("li", "", `${m.path.split("/").pop()}:${m.line}`));
      const restore = button("Restore missing comments", () => void repair(restore));
      repairBox.append(ul, restore);
    };
    /** The server refuses a removed-line (LEFT) comment that carries a suggestion; list those so they can be fixed or dropped. */
    const leftBox = h("div", "banner err left-suggestions");
    leftBox.hidden = true;
    leftBox.setAttribute("role", "alert");
    const showLeft = (list: Array<{ draftId: string; path: string; line: number }>) => {
      leftBox.replaceChildren("Nothing was submitted. These comments are on removed lines, which cannot carry a suggested change. Edit them (the suggestion is dropped) or delete them:");
      const ul = h("ul");
      for (const x of list) {
        const li = h("li", "", `${x.path.split("/").pop()} · line ${x.line} (removed) `);
        const d = ctx.drafts.list().find((y) => y.draftId === x.draftId);
        if (d && ctx.editDraft)
          li.append(
            button("Edit", () => {
              this.close();
              ctx.editDraft!(d);
            }),
            button("Delete", () => void ctx.drafts.remove(x.draftId).then(() => (li.remove(), refresh())).catch((e: ApiError) => (errBox.hidden = false, (errBox.textContent = e.error ?? String(e))))),
          );
        ul.append(li);
      }
      leftBox.append(ul);
      leftBox.hidden = false;
    };
    const showStale = (list: StaleDraft[]) => {
      staleBox.replaceChildren(
        `${list.length} comment${list.length === 1 ? " was" : "s were"} made on an older commit than the PR's current head. Nothing was submitted. If you submit anyway they stay on their original commit and GitHub may show them as outdated.`,
      );
      const ul = h("ul");
      for (const d of list) ul.append(h("li", "", `${d.path.split("/").pop()}:${d.line} (made on ${d.commitSha.slice(0, 7)})`));
      staleBox.append(
        ul,
        button("Submit anyway", () => void send(true)),
        button("Cancel", () => {
          staleBox.hidden = true; // delete or recreate them from the draft list, then submit again
        }),
      );
      staleBox.hidden = false;
    };
    const repair = async (btn: HTMLButtonElement) => {
      if (repairing || this.root !== root) return;
      if (ctx.writable?.() === false) {
        errBox.hidden = false;
        errBox.textContent = "Read-only right now (the review data is syncing or the PR changed). Refresh the review and try again.";
        return;
      }
      repairing = true;
      btn.disabled = true;
      btn.textContent = "Restoring…";
      errBox.hidden = true;
      try {
        const r = await api.repair();
        if (this.root !== root) return;
        await ctx.reloadState();
        if (this.root !== root) return;
        repairBox.hidden = true;
        okBox.hidden = false;
        okBox.replaceChildren(`Restored ${r.repaired.length} comment${r.repaired.length === 1 ? "" : "s"}${r.dryRun ? " (DRY RUN)" : ""}. Nothing has been submitted yet: review the summary and press Submit review.`);
        if (r.skipped?.length) {
          const ul = h("ul");
          for (const m of r.skipped) ul.append(h("li", "", `${m.path.split("/").pop()}:${m.line} not restored: ${m.reason}. Delete it or recreate it on the current commit.`));
          okBox.append(h("div", "meta", `${r.skipped.length} comment${r.skipped.length === 1 ? " was" : "s were"} skipped:`), ul);
        }
      } catch (e) {
        if (this.root !== root) return;
        const er = e as ApiError;
        btn.disabled = false;
        btn.textContent = "Restore missing comments";
        errBox.hidden = false;
        errBox.textContent = `${er.error ?? String(e)}`;
      } finally {
        repairing = false;
        if (this.root === root) refresh();
      }
    };

    const send = async (acknowledgeStale = false) => {
      if (this.inFlight) return; // double-click guard (the server answers 409 for a concurrent submit)
      if (ctx.writable?.() === false) {
        errBox.hidden = false;
        errBox.textContent = "Read-only right now (the review data is syncing or the PR changed). Refresh the review and try again.";
        return;
      }
      this.inFlight = true;
      errBox.hidden = true;
      repairBox.hidden = true;
      staleBox.hidden = true;
      leftBox.hidden = true;
      okBox.hidden = true;
      asComment.hidden = true;
      go.textContent = "Submitting…";
      refresh();
      try {
        const r = await api.submit({ event, body: summary.value.trim() ? summary.value : generated(), ...(acknowledgeStale ? { acknowledgeStale: true } : {}) });
        if (this.root !== root) {
          // dialog was destroyed while the request ran: record the outcome only
          ctx.drafts.replaceAll([]);
          ctx.getState()?.rounds.push(r.round);
          return;
        }
        okBox.hidden = false;
        okBox.replaceChildren(
          ctx.getState()?.dryRun ? `DRY RUN: review of ${r.round.draftIds.length} comment(s) was NOT sent to GitHub (event ${r.round.event}).` : `Review submitted (${r.round.event}). `,
        );
        if (r.remoteCheck === "skipped-dry-run") okBox.append(h("div", "meta", "Remote check skipped in DRY RUN."));
        if (r.url && /^https?:/.test(r.url)) {
          const a = h("a", "", r.url);
          a.href = r.url;
          a.target = "_blank";
          a.rel = "noreferrer noopener";
          okBox.append(a);
        }
        ctx.drafts.replaceAll([]);
        const s = ctx.getState();
        if (s) s.rounds.push(r.round);
        go.hidden = true;
        cancel.textContent = "Close";
      } catch (e) {
        if (this.root !== root) return;
        const er = e as ApiError;
        errBox.hidden = false;
        errBox.textContent = `${er.error ?? String(e)}`;
        if (event !== "COMMENT" && er.status === 422) asComment.hidden = false;
        const blocked = er.status === 409 ? (er.details as SubmitBlockedDetails | undefined) : undefined;
        if (blocked && Array.isArray(blocked.stale) && blocked.stale.length) showStale(blocked.stale);
        else if (blocked && Array.isArray(blocked.missing) && blocked.missing.length) showBlocked(blocked);
        const left = er.status === 409 ? (er.details as { leftSuggestions?: Array<{ draftId: string; path: string; line: number }> } | undefined)?.leftSuggestions : undefined;
        if (Array.isArray(left) && left.length) showLeft(left);
        if (er.status === 409) await ctx.reloadState(); // drafts may have changed server-side
        go.textContent = "Submit review";
      } finally {
        this.inFlight = false;
        if (this.root === root) refresh();
      }
    };

    go.addEventListener("click", () => void send());
    const cancel = button("Cancel", () => this.close());
    dlg.append(
      h("h2", "", `Submit review for PR #${st.pr.number}`),
      h("div", "consequence", `Posts as @${st.viewer?.login ?? "you"} on #${st.pr.number}${st.pr?.author ? ` · notifies @${st.pr.author}` : ""}`),
      evRow,
      h("label", "meta", "Summary (editable)"),
      summary,
      draftsBox,
      errBox,
      repairBox,
      staleBox,
      leftBox,
      okBox,
      Object.assign(h("div", "bar"), {}),
    );
    const bar = dlg.lastElementChild as HTMLElement;
    bar.append(cancel, h("span", "grow"), asComment, go);
    this.unsub = ctx.drafts.subscribe(refresh);
    root.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        this.close();
      }
    });
    root.addEventListener("click", (e) => {
      if (e.target === root) this.close();
    });
    refresh();
    summary.focus();
  }
}
