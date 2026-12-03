/** The drafts list in the drawer (edit / retry / delete). */
import type { Draft } from "../shared/types.js";
import { type ApiError } from "./api.js";
import { askInline } from "./confirm.js";
import { button, h } from "./dom.js";
import { locLabel, rangeLabel, shortPath, type Ctx } from "./ctx.js";
import { findTarget, normPath } from "./nav.js";
import { flushViewed } from "./viewed-flush.js";
import type { Composer } from "./composer.js";

export class DraftList {
  readonly el = h("div", "draft-list");
  private busy = new Set<string>();
  private unsub: () => void;
  private disposed = false;

  constructor(
    private ctx: Ctx,
    private composer: Composer,
  ) {
    this.unsub = ctx.drafts.subscribe(() => this.render());
    this.render();
  }

  dispose() {
    this.disposed = true;
    this.unsub();
  }

  private go(d: Draft) {
    const f = this.ctx.getState()?.files.find((x) => x.path === d.path);
    if (!f) return;
    if (d.startLine < 1) {
      // a whole-file comment has no line: open the file's page, or the diff for a file that is not a page
      if (f.url && normPath(f.url) !== normPath(location.pathname)) {
        flushViewed();
        location.assign(f.url);
      }
      else if (!f.url) window.open(f.diffUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (!f.url) return;
    if (normPath(f.url) === normPath(location.pathname)) {
      this.ctx.showTarget(findTarget(document, d.path, { newStart: d.startLine, newEnd: d.endLine, removed: [] }));
    } else {
      flushViewed();
      location.assign(f.url);
    }
  }

  private async act(d: Draft, fn: () => Promise<unknown>, okMsg?: string) {
    this.busy.add(d.draftId);
    this.render();
    try {
      await fn();
      if (okMsg && !this.disposed) this.ctx.flash(okMsg);
    } catch (e) {
      if (!this.disposed) this.ctx.flash(`${(e as ApiError).error ?? e}`, "err");
    } finally {
      this.busy.delete(d.draftId);
      if (!this.disposed) this.render();
    }
  }

  render() {
    const list = this.ctx.drafts.list();
    this.el.replaceChildren();
    if (!list.length) return;
    this.el.append(h("h2", "panel-h", `Your drafts (${list.length})`));
    const ul = h("ul", "drafts-ul");
    for (const d of list) {
      const li = h("li", `draft st-${d.status}`);
      li.dataset.draftId = d.draftId;
      const top = h("div", "bar");
      top.append(
        h("span", `chip kind-${d.kind}`, d.kind === "line" ? "Inline" : d.kind === "reply" ? "Reply" : "File"),
        Object.assign(button(d.startLine < 1 ? `${shortPath(d.path).split("/").pop()} (whole file)` : d.side === "LEFT" ? `${shortPath(d.path).split("/").pop()} · line ${rangeLabel(d.startLine, d.endLine)} (removed)` : `${shortPath(d.path).split("/").pop()}:${rangeLabel(d.startLine, d.endLine)}`, () => this.go(d), "draft-go"), { title: d.path }),
        h("span", "grow"),
        h("span", `status st-${d.status}`, this.busy.has(d.draftId) ? "syncing…" : d.status === "synced" ? "synced" : d.status),
      );
      li.append(top);
      const text = d.body.trim() || (d.suggestion !== undefined ? "(suggestion only)" : "");
      li.append(h("div", "draft-body", text.length > 180 ? text.slice(0, 179) + "…" : text));
      if (d.suggestion !== undefined) li.append(h("div", "meta", d.suggestion === "" ? "Suggests deleting the lines" : "Includes a suggested change"));
      if (d.error) li.append(Object.assign(h("div", "banner err", d.error), { role: "alert" }));
      const acts = h("div", "bar");
      const busy = this.busy.has(d.draftId);
      const edit = button("Edit", () => this.composer.edit(d));
      const del = button("Delete", () =>
        askInline(acts, { message: `Delete this draft comment on ${locLabel(d.path, d.startLine, d.endLine)}?`, confirmLabel: "Delete", onConfirm: () => void this.act(d, () => this.ctx.drafts.remove(d.draftId)) }, del),
      );
      edit.disabled = del.disabled = busy;
      acts.append(edit);
      if (d.status === "error" || d.status === "local") {
        const retry = button("Retry", () => void this.act(d, () => this.ctx.drafts.update(d.draftId, d.body, d.suggestion), "Draft synced."));
        retry.disabled = busy;
        acts.append(retry);
      }
      acts.append(del);
      li.append(acts);
      ul.append(li);
    }
    this.el.append(ul);
  }
}
