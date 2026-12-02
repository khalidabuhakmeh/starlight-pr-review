/** The "Threads" section of the panel: teammates' review threads grouped by file and section, with reply and resolve. */
import type { ApiFile, ApiReviewThread, ApiState } from "../shared/api.js";
import type { Draft } from "../shared/types.js";
import { MAX_COMMENT_CHARS } from "../shared/format-body.js";
import type { Gate } from "./ctx.js";
import { actorLabel } from "./avatar.js";
import { askInline } from "./confirm.js";
import { button, h, icon } from "./dom.js";
import { renderBody, safeHref } from "./rich-text.js";
import { shortPath } from "./ctx.js";
import type { ThreadStore } from "./threads.js";
import { session } from "./storage.js";

const OPEN_KEY = "pr-review:threads-open";

export interface ThreadsDeps {
  store: ThreadStore;
  getState(): ApiState | undefined;
  gate(path: string): Gate;
  writable(): boolean;
  flash(msg: string, kind?: "info" | "err"): void;
  /** Take the reviewer to the thread's line (same page: scroll + highlight; other page: navigate). */
  goTo(t: ApiReviewThread): void;
  /** Edit one of the viewer's own pending replies (opens the composer on that draft). */
  editDraft?(d: Draft): void;
}

export const lineLabel = (t: ApiReviewThread) =>
  t.subjectType === "FILE" ? "file comment" : t.isOutdated ? `outdated (was line ${t.originalLine ?? "?"})` : t.startLine && t.line && t.startLine !== t.line ? `lines ${t.startLine}–${t.line}` : `line ${t.line ?? t.originalLine ?? "?"}`;

/** Unresolved first (current before outdated), then resolved; stable inside each class. */
export function sortThreads(ts: ApiReviewThread[]): ApiReviewThread[] {
  const rank = (t: ApiReviewThread) => (t.isResolved ? 2 : t.isOutdated ? 1 : 0);
  return ts.map((t, i) => [t, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
}

/** Section heading nearest above the thread's line, from the changed hunks we know (threads carry no heading info). */
export function sectionTitleFor(f: ApiFile | undefined, line: number | null): string {
  if (!f || line == null) return "Elsewhere on the page";
  let best: { start: number; title: string } | undefined;
  for (const hk of f.hunks) if (hk.sectionTitle && hk.newStart <= line && (!best || hk.newStart > best.start)) best = { start: hk.newStart, title: hk.sectionTitle };
  return best ? best.title.replace(/[`*_]/g, "") : "Elsewhere on the page";
}

export interface ThreadGroup {
  path: string;
  title: string;
  sections: Array<{ title: string; threads: ApiReviewThread[] }>;
}
export function groupThreads(threads: ApiReviewThread[], files: ApiFile[]): ThreadGroup[] {
  const by = new Map<string, ApiReviewThread[]>();
  for (const t of sortThreads(threads)) (by.get(t.path) ?? by.set(t.path, []).get(t.path)!).push(t);
  const order = new Map(files.map((f, i) => [f.path, i]));
  return [...by]
    .sort((a, b) => (order.get(a[0]) ?? 1e9) - (order.get(b[0]) ?? 1e9) || a[0].localeCompare(b[0]))
    .map(([path, ts]) => {
      const f = files.find((x) => x.path === path) as (ApiFile & { title?: string }) | undefined;
      const secs = new Map<string, ApiReviewThread[]>();
      for (const t of ts) {
        const k = t.isOutdated ? "Outdated" : sectionTitleFor(f, t.line);
        (secs.get(k) ?? secs.set(k, []).get(k)!).push(t);
      }
      return { path, title: f?.title ?? shortPath(path).split("/").pop() ?? path, sections: [...secs].map(([title, threads]) => ({ title, threads })) };
    });
}

export class ThreadsPanel {
  readonly root = h("section", "threads");
  private open = session().getItem(OPEN_KEY) === "1";
  private expanded = new Set<string>();
  private replying = new Set<string>();
  private drafts = new Map<string, string>();
  private disposed = false;
  private unsub: () => void;

  constructor(private d: ThreadsDeps) {
    this.unsub = d.store.subscribe(() => this.render());
    this.render();
  }
  dispose() {
    this.disposed = true;
    this.unsub();
  }

  /** Expand the section and the thread, scroll it into view (from a gutter bubble). */
  reveal(id: string) {
    this.open = true;
    session().setItem(OPEN_KEY, "1");
    this.expanded.add(id);
    this.render();
    this.root.querySelector(`[data-thread-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" });
  }

  render() {
    if (this.disposed) return;
    const { store } = this.d;
    const state = this.d.getState();
    if (store.status === "ready" && !store.threads().length) {
      // an empty section is not an accordion: one muted line
      this.root.replaceChildren(h("div", "meta threads-none", "No review threads on this PR yet."));
      return;
    }
    const n = store.unresolved();
    const head = button(`Threads${store.status === "ready" ? ` (${n} unresolved)` : ""}`, () => {
      this.open = !this.open;
      session().setItem(OPEN_KEY, this.open ? "1" : "0");
      this.render();
    }, "bucket-toggle threads-toggle");
    head.prepend(icon("chevron"));
    head.setAttribute("aria-expanded", String(this.open));
    this.root.replaceChildren(head);
    if (!this.open) return;
    if (store.status === "loading" || store.status === "idle") {
      const l = h("div", "meta thread-loading", "Loading teammates' threads…");
      l.setAttribute("role", "status");
      this.root.append(l);
      return;
    }
    if (store.status === "error") {
      const e = h("div", "banner err", `Couldn't load threads: ${store.error ?? "unknown error"}. `);
      e.setAttribute("role", "alert");
      e.append(button("Retry", () => void store.load(true)));
      this.root.append(e);
      return;
    }
    const threads = store.threads();
    if (!threads.length) {
      this.root.append(h("div", "meta empty", "No review threads on this PR yet."));
      return;
    }
    const files = state?.files ?? [];
    for (const g of groupThreads(threads, files)) {
      const sec = h("div", "thread-file");
      sec.append(h("div", "group", g.title));
      for (const s of g.sections) {
        if (g.sections.length > 1 || s.title !== "Elsewhere on the page") sec.append(h("div", "thread-section", s.title));
        for (const t of s.threads) sec.append(this.card(t, state));
      }
      this.root.append(sec);
    }
    const note = h("div", "meta", `Updated ${store.data?.cached ? "(cached) " : ""}${store.data?.fetchedAt ? new Date(store.data.fetchedAt).toLocaleTimeString() : ""}. `);
    note.append(button("Refresh", () => void store.load(true)));
    this.root.append(note);
  }

  private card(t: ApiReviewThread, state: ApiState | undefined): HTMLElement {
    const art = h("article", `thread${t.isResolved ? " resolved" : ""}${t.isOutdated ? " outdated" : ""}`);
    art.dataset.threadId = t.id;
    const first = t.comments[0];
    const top = h("div", "thread-top");
    if (first) top.append(actorLabel(first.author));
    top.append(h("span", "thread-line", lineLabel(t)));
    if (t.isResolved) top.append(h("span", "badge ok-badge", "resolved"));
    if (t.isOutdated) top.append(h("span", "badge", "outdated"));
    art.append(top);
    const open = this.expanded.has(t.id);
    // The server adds a synced reply to the thread's comments AND we hold it as a local draft: show it once.
    const drafts = this.d.store.repliesFor(t.id);
    const byComment = new Map(drafts.filter((d) => d.ghCommentId).map((d) => [d.ghCommentId!, d] as const));
    const shown = new Set<string>(); // draft ids already rendered
    const comments = open ? t.comments : t.comments.slice(0, 1);
    for (const c of comments) {
      const mine = byComment.get(c.id);
      const box = h("div", mine ? "thread-comment mine" : "thread-comment");
      if (c !== first) box.append(actorLabel(c.author, 16));
      if (c.pending || mine) box.append(h("span", "badge", "pending"));
      box.append(renderBody(c.body));
      if (mine) {
        shown.add(mine.draftId);
        box.append(this.draftControls(mine));
      }
      const href = safeHref(c.url);
      if (open && href && href.startsWith("https://github.com/")) {
        const a = h("a", "meta", "View on GitHub");
        a.href = href;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        box.append(a);
      }
      art.append(box);
    }
    // the rest: drafts the server has not echoed yet, and (when collapsed) synced replies hidden behind "n replies"
    for (const r of drafts) {
      if (shown.has(r.draftId)) continue;
      const c = r.ghCommentId ? t.comments.find((x) => x.id === r.ghCommentId) : undefined;
      const box = h("div", "thread-comment mine");
      box.append(h("span", "badge", r.status === "synced" ? "your reply · pending" : `your reply · ${r.status}`), renderBody(c?.body ?? r.body));
      if (r.error) box.append(Object.assign(h("div", "banner err", r.error), { role: "alert" }));
      box.append(this.draftControls(r));
      art.append(box);
      shown.add(r.draftId);
    }
    const more = t.comments.length - 1;
    const acts = h("div", "bar thread-actions");
    if (more > 0 || open) {
      acts.append(button(open ? "Collapse" : `${more} repl${more === 1 ? "y" : "ies"}`, () => {
        if (open) this.expanded.delete(t.id);
        else this.expanded.add(t.id);
        this.render();
      }));
    }
    const gate = this.d.gate(t.path);
    const blocked = !this.d.writable();
    const why = blocked ? (gate.ok ? "Read-only right now." : gate.reason) : "";
    if (t.viewerCanReply) {
      const b = button("Reply", () => {
        this.replying.add(t.id);
        this.expanded.add(t.id);
        this.render();
        (this.root.querySelector(`[data-thread-id="${CSS.escape(t.id)}"] textarea`) as HTMLTextAreaElement | null)?.focus();
      }, "thread-reply");
      b.disabled = blocked;
      b.title = why || "Add a reply to your pending review";
      acts.append(b);
    }
    const canResolve = t.isResolved ? t.viewerCanUnresolve : t.viewerCanResolve;
    if (canResolve) {
      const b = button(t.isResolved ? "Unresolve" : "Resolve", () => this.askResolve(t, b), "thread-resolve");
      b.disabled = blocked;
      b.title = why || (t.isResolved ? "Reopen this thread on GitHub (immediate)" : "Resolve this thread on GitHub (immediate)");
      acts.append(b);
    }
    acts.append(button("Go to line", () => this.d.goTo(t), "thread-go"));
    art.append(acts);
    if (blocked && why) art.append(h("div", "meta thread-why", why));
    if (this.replying.has(t.id)) art.append(this.replyBox(t, blocked));
    return art;
  }

  /** Edit / Delete for one of the viewer's own pending replies (they go through the write gate like every other draft write). */
  private draftControls(r: Draft): HTMLElement {
    const bar = h("div", "bar reply-controls");
    const blocked = !this.d.writable();
    const edit = button("Edit", () => this.d.editDraft?.(r), "reply-edit");
    const del = button("Delete", () => askInline(bar, { message: "Delete this pending reply?", confirmLabel: "Delete", onConfirm: () => void this.deleteReply(r) }, del), "reply-delete");
    edit.disabled = del.disabled = blocked || !this.d.editDraft;
    if (blocked) edit.title = del.title = "Read-only right now.";
    bar.append(edit, del);
    return bar;
  }

  private async deleteReply(r: Draft) {
    try {
      await this.d.store.removeReply(r.draftId);
    } catch (e) {
      this.d.flash(`Could not delete the reply: ${(e as { error?: string }).error ?? e}`, "err");
    }
  }

  private replyBox(t: ApiReviewThread, blocked: boolean): HTMLElement {
    const box = h("div", "thread-replybox");
    const ta = h("textarea");
    ta.rows = 3;
    ta.placeholder = "Reply (Markdown). Posts when you submit the review.";
    ta.setAttribute("aria-label", `Reply to ${t.comments[0]?.author.login ?? "thread"}`);
    ta.value = this.drafts.get(t.id) ?? "";
    const err = h("div", "banner err");
    err.hidden = true;
    err.setAttribute("role", "alert");
    const save = button("Add reply", () => void send(), "primary");
    const sync = () => {
      this.drafts.set(t.id, ta.value);
      save.disabled = blocked || !ta.value.trim() || ta.value.length > MAX_COMMENT_CHARS;
    };
    ta.addEventListener("input", sync);
    const send = async () => {
      save.disabled = true;
      err.hidden = true;
      try {
        await this.d.store.reply(t.id, ta.value);
        this.replying.delete(t.id);
        this.drafts.delete(t.id);
        this.d.flash(this.d.getState()?.dryRun ? "Reply added (DRY RUN: not sent to GitHub)." : "Reply added to your pending review.", "info");
      } catch (e) {
        err.hidden = false;
        err.textContent = (e as { error?: string }).error ?? String(e);
        sync();
      }
    };
    sync();
    const bar = h("div", "bar");
    bar.append(button("Cancel", () => {
      this.replying.delete(t.id);
      this.render();
    }), h("span", "grow"), save);
    box.append(ta, err, bar);
    return box;
  }

  /** Resolve changes GitHub at once, outside the pending review: ask first, in place. */
  private askResolve(t: ApiReviewThread, from: HTMLElement) {
    const acts = from.parentElement;
    if (!acts) return;
    const to = !t.isResolved;
    const dry = this.d.getState()?.dryRun ? " (DRY RUN: nothing changes on GitHub)" : "";
    askInline(
      acts,
      { message: `${to ? "Resolve" : "Reopen"} this thread on GitHub now? This takes effect immediately, outside your pending review.${dry}`, confirmLabel: to ? "Resolve" : "Reopen", danger: false, onConfirm: () => void this.resolve(t) },
      from,
    );
  }

  private async resolve(t: ApiReviewThread) {
    const to = !t.isResolved;
    if (!this.d.writable()) return this.d.flash(this.d.gate(t.path).ok ? "Read-only right now." : (this.d.gate(t.path) as { reason: string }).reason, "info");
    // the store flips the state at once (render + bubble); say so now, and undo the claim if GitHub refuses
    const done = this.d.store.resolve(t.id, to);
    this.d.flash(to ? "Thread resolved." : "Thread reopened.", "info");
    try {
      await done;
    } catch (e) {
      this.d.flash(`Could not ${to ? "resolve" : "reopen"} the thread, so it is ${to ? "open" : "resolved"} again: ${(e as { error?: string }).error ?? e}`, "err");
    }
  }
}
