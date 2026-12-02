/** Comment composer (D9): classification, quote, enclosing-component option, suggestion, save. Lives in the drawer. */
import { formatFileBody, formatLineBody, MAX_COMMENT_CHARS } from "../shared/format-body.js";
import type { EnclosingResponse } from "../shared/api.js";
import type { Draft } from "../shared/types.js";
import { api, isMock, type ApiError } from "./api.js";
import { button, h, icon } from "./dom.js";
import { rangeLabel, shortPath, type Ctx } from "./ctx.js";
import type { GutterTarget } from "./gutter.js";
import { SuggestEditor } from "./suggest.js";

interface Session {
  path: string;
  start: number;
  end: number;
  quote: string;
  edit?: Draft;
  /** A comment on the whole file (an image, a config file): no line range, no quote. */
  fileLevel?: boolean;
  /** The block the reviewer clicked, when only part of it is inside a hunk (`start`/`end` default to that part). */
  block?: { start: number; end: number };
  snap?: { start: number; end: number };
  /** "LEFT": the lines are OLD-file line numbers (a removed line). No suggestions on that side. */
  side?: "LEFT";
}

const OUTCOMES: Record<string, string> = {
  "outside-hunk": "File-level comment (not on a changed line)",
  "spans-hunks": "File-level comment (the range crosses more than one changed hunk)",
  "no-patch": "File-level comment (GitHub shows no diff for this file)",
  "file-level": "Whole-file comment (no line)",
};

export class Composer {
  readonly el = h("div", "composer");
  private s?: Session;
  private kind: "line" | "file" | "unknown" = "unknown";
  private suggest?: SuggestEditor;
  private body = h("textarea");
  private counter = h("span", "meta");
  private classEl = h("div", "classify");
  private errEl = h("div", "banner err");
  private preview = h("pre", "preview");
  private save = h("button", "primary", "Save comment");
  private quoteTa = h("textarea", "mono");
  private suggestHost = h("div");
  private enclosingBtn = h("span");
  private saving = false;
  private saveHint = h("div", "meta save-hint");
  private quoteBox = h("details", "quote");
  private previewBox = h("details", "preview-box");
  private destroyed = false;
  private seq = 0;
  /** The control that opened the composer, and a key to find its replacement if it was re-rendered. */
  private opener?: HTMLElement;
  private openerKey?: string;
  private confirming = false;
  private actionsEl = h("div");
  private confirmEl = h("div");
  private unState?: () => void;
  private gateShown = false;
  /** What the form held when it opened: `dirty()` compares every editable field against this. */
  private base = { body: "", suggestion: undefined as string | undefined, quote: "", start: 0, end: 0 };
  /** A new PR head arrived while the composer was open: Save waits until the new index says where the comment lands. */
  private headPending = false;
  private unmapped = false;
  private note = "";
  private copyBtn = h("button");

  constructor(private ctx: Ctx) {
    this.el.hidden = true;
    this.el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        this.requestClose();
      }
    });
  }

  get isOpen() {
    return !this.el.hidden;
  }

  /** `snap`: the part of the block inside one hunk; it becomes the default range, with an explicit way back to the whole block. */
  open(t: GutterTarget, snap?: { start: number; end: number }) {
    this.begin(snap ? { path: t.path, start: snap.start, end: snap.end, quote: t.quote, block: { start: t.start, end: t.end }, snap } : { path: t.path, start: t.start, end: t.end, quote: t.quote });
  }
  private applyRange?: (a: number, b: number) => void;

  /** "Snap to changed lines" / "Use the whole block": shown only when the block sticks out of its hunk. */
  private snapRow(s: Session): HTMLElement {
    const row = h("div", "bar snap-row");
    if (!s.block || !s.snap || s.edit) {
      row.hidden = true;
      return row;
    }
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Range to comment on");
    const mk = (label: string, a: number, b: number) => {
      const btn = button(`${label} (${rangeLabel(a, b)})`, () => {
        this.applyRange?.(a, b);
        sync();
      });
      btn.dataset.start = String(a);
      btn.dataset.end = String(b);
      return btn;
    };
    const snap = mk("Snap to changed lines", s.snap.start, s.snap.end);
    const whole = mk("Use the whole block", s.block.start, s.block.end);
    const sync = () => {
      snap.setAttribute("aria-pressed", String(s.start === s.snap!.start && s.end === s.snap!.end));
      whole.setAttribute("aria-pressed", String(s.start === s.block!.start && s.end === s.block!.end));
    };
    row.append(snap, whole, h("span", "meta", "The block sticks out of the changed lines; a range that crosses them posts as a file-level comment."));
    queueMicrotask(sync);
    return row;
  }

  /** Shift-click on another block of the same page: widen the range to cover it. Returns whether it was used. */
  extend(t: { path: string; start: number; end: number }): boolean {
    const s = this.s;
    if (!this.isOpen || !s || s.fileLevel || s.side || s.edit || s.path !== t.path || !this.applyRange) return false;
    this.applyRange(Math.min(s.start, t.start), Math.max(s.end, t.end));
    return true;
  }

  /** A comment on a removed line (old side), from the source diff. */
  openLeft(path: string, line: number, text: string) {
    this.begin({ path, start: line, end: line, quote: text, side: "LEFT" });
  }
  /** A comment on a line of the new side, from the source diff. */
  openLine(path: string, line: number, text: string) {
    this.begin({ path, start: line, end: line, quote: text });
  }

  /** FILE-level comment on a whole file, e.g. an image from the file list. */
  openFile(path: string) {
    // not line-anchored: the server makes it a FILE thread whatever hunks the file has (an added file's line 1 would be LINE)
    this.begin({ path, start: 0, end: 0, quote: "", fileLevel: true });
  }
  edit(d: Draft) {
    this.begin({ path: d.path, start: d.startLine, end: d.endLine, quote: d.quote ?? "", edit: d, fileLevel: d.kind === "file" && d.startLine < 1, side: d.side });
  }

  /** Unsaved work: any text or suggestion in a new comment; a change from the saved draft when editing. */
  dirty(): boolean {
    const s = this.s;
    if (!s) return false;
    const b = this.base;
    const sug = this.suggest ? (this.suggest.ready ? this.suggest.value() : b.suggestion) : undefined;
    if (this.quoteTa.value !== b.quote || s.start !== b.start || s.end !== b.end) return true;
    if (s.edit) return this.body.value !== b.body || sug !== b.suggestion;
    return this.body.value.trim() !== "" || (this.suggest !== undefined && (!this.suggest.ready || !this.suggest.unchanged()));
  }

  /** Every user-initiated close (Cancel, ×, Escape): asks first when there is something to lose. A second Escape means "keep editing". */
  requestClose() {
    if (!this.s) return;
    if (this.confirming) return this.keepEditing();
    if (!this.dirty()) return this.close();
    this.confirming = true;
    this.actionsEl.hidden = true;
    this.confirmEl.hidden = false;
    this.confirmEl.querySelector<HTMLElement>("button:not(.primary)")?.focus();
  }

  /** The PR head moved: keep everything the reviewer typed, gate Save until the new state says where the comment lands. */
  headMoved() {
    if (!this.s) return;
    this.headPending = true;
    this.refresh();
  }

  /** The new head's state is in: re-classify the path and range against the new index. */
  async headArrived() {
    const s = this.s;
    if (!s || !this.headPending) return;
    const my = ++this.seq;
    const prev = s.edit ? s.edit.kind : this.kind;
    let mapped = true;
    if (!(s.edit?.kind === "reply" || s.fileLevel)) {
      try {
        const c = isMock() ? { kind: "line" as const } : await (s.side ? api.classify(s.path, s.start, s.end, s.side) : api.classify(s.path, s.start, s.end));
        if (my !== this.seq || this.s !== s) return;
        const kind = c.kind === "disabled" ? "file" : c.kind;
        mapped = kind === prev || prev === "unknown";
        if (mapped && !s.edit) this.showClass(kind, (c as { reason?: string }).reason, c.kind === "disabled");
      } catch {
        if (my !== this.seq || this.s !== s) return;
        mapped = false;
      }
    }
    this.headPending = false;
    this.unmapped = !mapped;
    this.note = mapped && !(s.edit?.kind === "reply") ? "PR updated. Check the lines are still right." : "";
    this.refresh();
  }

  private async copyText() {
    const parts = [this.body.value];
    const sug = this.suggestion();
    if (sug !== undefined) parts.push("```suggestion\n" + sug + "\n```");
    const text = parts.filter(Boolean).join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      this.ctx.flash("Copied your text.", "info");
    } catch {
      this.body.focus();
      this.body.select();
      this.ctx.flash("Could not copy automatically; your text is selected.", "info");
    }
  }

  private keepEditing() {
    this.confirming = false;
    this.confirmEl.hidden = true;
    this.actionsEl.hidden = false;
    this.body.focus();
  }

  /** A stable description of a control, to find it again after a re-render. */
  private keyOf(e: Element): string {
    const owner = e.closest("[data-thread-id],[data-diff-key],[data-draft-id],[data-path],[data-hunk]") as HTMLElement | null;
    const own = e as HTMLElement;
    return [e.tagName, e.className, e.getAttribute("aria-label") ?? own.dataset?.hint ?? "", own.dataset?.side ?? "", own.dataset?.line ?? "", owner ? Object.values(owner.dataset).join("|") : "", e.getAttribute("aria-label") ? "" : (e.textContent ?? "").trim().slice(0, 40)].join("¦");
  }

  private restoreFocus(wasInside: boolean) {
    const a = this.ctx.shadow.activeElement ?? document.activeElement;
    // only take focus back when it was in the composer (or nowhere): never pull it away from something the reviewer moved to
    if (!wasInside && a && a !== document.body && a.isConnected) return;
    let t = this.opener;
    if (t && !t.isConnected && this.openerKey) {
      const key = this.openerKey;
      t = [this.ctx.shadow, document].flatMap((r) => [...r.querySelectorAll(t!.tagName)]).find((e) => this.keyOf(e) === key) as HTMLElement | undefined;
    }
    if (t?.isConnected && !t.hasAttribute("disabled")) t.focus();
    else this.ctx.focusFallback?.();
  }

  /** Closes without asking (Save, and closes forced by a head change or teardown). Focus goes back to what opened the composer. */
  close() {
    this.seq++; // invalidates any in-flight classify
    const a = this.ctx.shadow.activeElement ?? document.activeElement;
    const wasInside = !a || a === document.body || this.el.contains(a);
    const was = !this.el.hidden;
    if (was) this.ctx.composing?.(false);
    this.el.hidden = true;
    this.el.replaceChildren();
    this.s = undefined;
    this.confirming = false;
    this.headPending = false;
    this.unmapped = false;
    this.unState?.();
    this.unState = undefined;
    this.suggest?.dispose();
    this.suggest = undefined;
    if (was && !this.destroyed) this.restoreFocus(wasInside);
    this.opener = undefined;
  }

  /** Final: closes, and later open()/edit() calls are ignored. */
  destroy() {
    this.destroyed = true;
    this.close();
  }

  private begin(s: Session) {
    if (this.destroyed) return;
    this.suggest?.dispose();
    if (!this.s) {
      const a = this.ctx.shadow.activeElement ?? document.activeElement;
      this.opener = a instanceof HTMLElement && a !== document.body && !this.el.contains(a) ? a : undefined;
      this.openerKey = this.opener ? this.keyOf(this.opener) : undefined;
    }
    this.confirming = false;
    this.ctx.expand();
    this.ctx.composing?.(true);
    this.s = s;
    this.saving = false;
    this.suggest = undefined;
    this.kind = s.edit ? (s.edit.kind === "reply" ? "line" : s.edit.kind) : "unknown"; // a reply edits body text only (no suggestion fence, no quote)
    this.el.hidden = false;
    this.body = h("textarea");
    this.body.rows = 4;
    // A removed-line draft cannot carry a suggestion: keep its text, as a plain code block in the comment.
    const moved = !!s.edit && s.side === "LEFT" && s.edit.suggestion !== undefined;
    this.body.value = moved ? `${s.edit!.body}${s.edit!.body ? "\n\n" : ""}\`\`\`\n${s.edit!.suggestion}\n\`\`\`` : (s.edit?.body ?? "");
    this.headPending = false;
    this.unmapped = false;
    this.note = moved ? "Suggestions aren't allowed on removed lines, so your suggested text was moved into the comment." : "";
    this.body.placeholder = "Leave a comment (Markdown)";
    this.body.setAttribute("aria-label", "Comment");
    this.body.addEventListener("input", () => this.refresh());
    this.quoteTa = h("textarea", "mono");
    this.quoteTa.rows = 2;
    this.quoteTa.value = s.quote;
    this.quoteTa.setAttribute("aria-label", "Quoted text for file-level comments");
    this.quoteTa.addEventListener("input", () => this.refresh());
    this.saveHint = h("div", "meta save-hint");
    this.saveHint.setAttribute("aria-live", "polite");
    this.errEl = h("div", "banner err");
    this.errEl.hidden = true;
    this.errEl.setAttribute("role", "alert");
    this.classEl = h("div", "classify", "Checking where this will post…");
    this.suggestHost = h("div");
    this.enclosingBtn = h("span");
    this.save = h("button", "primary", s.edit ? "Update comment" : "Save comment");
    this.save.type = "button";
    this.save.addEventListener("click", () => void this.submit());
    this.preview = h("pre", "preview");

    const head = h("div", "bar");
    head.append(
      Object.assign(h("strong", "grow"), { textContent: `${s.edit ? "Edit comment · " : ""}${shortPath(s.path)}${s.fileLevel ? " · Whole-file comment" : `:${rangeLabel(s.start, s.end)}${s.side ? " (removed)" : ""}`}` }),
      Object.assign(button("", () => this.requestClose(), "x"), {}),
    );
    head.lastElementChild!.append(icon("close"));
    head.lastElementChild!.setAttribute("aria-label", "Close composer (Esc)");
    const gate = this.ctx.gate(s.path);
    const headLabel = head.firstElementChild as HTMLElement;
    const range = h("details", "range");
    const rangeRow = h("div", "bar");
    const mkNum = (v: number, label: string) => {
      const i = h("input", "num");
      i.type = "number";
      i.min = "1";
      i.value = String(v);
      i.disabled = !!s.edit;
      i.setAttribute("aria-label", label);
      return i;
    };
    const from = mkNum(s.start, "First source line");
    const to = mkNum(s.end, "Last source line");
    const onRange = () => {
      const a = Math.max(1, Math.floor(Number(from.value)) || s.start);
      const b = Math.max(a, Math.floor(Number(to.value)) || a);
      from.value = String(a);
      to.value = String(b);
      if (a === s.start && b === s.end) return;
      s.start = a;
      s.end = b;
      headLabel.textContent = `${shortPath(s.path)}:${rangeLabel(a, b)}${s.side ? " (removed)" : ""}`;
      this.kind = "unknown";
      void this.classify();
      if (this.suggest) {
        this.suggest.dispose();
        this.suggest = undefined;
        this.toggleSuggest();
      }
      this.refresh();
    };
    this.applyRange = (a, b) => {
      from.value = String(a);
      to.value = String(b);
      onRange();
    };
    from.addEventListener("change", onRange);
    to.addEventListener("change", onRange);
    rangeRow.append(h("span", "meta", "Lines"), from, h("span", "meta", "to"), to);
    range.append(h("summary", "", "Change range"), rangeRow);
    range.hidden = !!s.fileLevel;
    const details = (this.quoteBox = h("details", "quote"));
    details.hidden = true; // only a file-level comment quotes text; shown once the outcome is known
    details.append(h("summary", "", "Quoted text"), h("div", "meta", "Sent with the comment so it makes sense outside the diff."), this.quoteTa);
    const actions = h("div", "bar composer-actions");
    const sug = button(s.edit?.suggestion !== undefined ? "Suggested change (on)" : "Suggest a change", () => this.toggleSuggest(), "suggest-btn");
    sug.hidden = !!s.fileLevel || !!s.side; // no lines to suggest a change to; and no suggestions on a removed line
    actions.append(sug, this.enclosingBtn, h("span", "grow"), button("Cancel", () => this.requestClose()), this.save);
    this.actionsEl = actions;
    const confirmEl = (this.confirmEl = h("div", "bar discard-confirm"));
    confirmEl.hidden = true;
    confirmEl.setAttribute("role", "alertdialog");
    confirmEl.setAttribute("aria-label", "Discard your changes?");
    confirmEl.append(h("strong", "grow", "Discard your changes?"), button("Keep editing", () => this.keepEditing()), button("Discard", () => this.close(), "danger")); 
    const scroll = h("div", "composer-scroll");
    this.el.replaceChildren(head, scroll);
    if (!gate.ok) {
      const g = h("div", "banner err");
      g.setAttribute("role", "alert");
      g.append(gate.reason);
      if (gate.commands) g.append(Object.assign(h("code"), { textContent: gate.commands }));
      scroll.append(g);
    }
    const countBar = h("div", "bar");
    countBar.append(this.counter);
    const snapRow = this.snapRow(s);
    this.previewBox = h("details", "preview-box");
    this.previewBox.append(h("summary", "", "Preview the final comment"), this.preview);
    scroll.append(this.classEl, snapRow, this.body, countBar, this.suggestHost, this.errEl, details, this.previewBox, range);
    // Save/Cancel stay in view however long the form gets
    const foot = h("div", "composer-foot");
    this.copyBtn = button("Copy text", () => void this.copyText(), "copy-text");
    this.copyBtn.hidden = true;
    foot.append(this.saveHint, this.copyBtn, actions, confirmEl);
    this.unState?.();
    this.unState = this.ctx.onStateChange?.(() => this.refresh());
    this.el.append(foot);
    this.base = { body: this.body.value, suggestion: moved ? undefined : s.edit?.suggestion, quote: this.quoteTa.value, start: s.start, end: s.end };
    this.refresh();
    if (s.edit?.suggestion !== undefined && !moved) this.toggleSuggest(true);
    void this.classify();
    void this.findEnclosing();
    this.el.scrollIntoView({ block: "nearest" });
    this.body.focus();
  }

  private async classify() {
    const s = this.s;
    if (!s) return;
    const my = ++this.seq;
    if (s.fileLevel) return this.showClass("file", "file-level");
    if (s.edit?.kind === "reply") {
      this.classEl.className = "classify reply";
      this.classEl.textContent = "Posts as a reply in the existing thread when you submit the review.";
      this.classEl.dataset.kind = "reply";
      return this.refresh();
    }
    if (s.edit) return this.showClass(s.edit.kind === "line" ? "line" : "file");
    try {
      const c = isMock() ? { kind: "line" as const } : await (s.side ? api.classify(s.path, s.start, s.end, s.side) : api.classify(s.path, s.start, s.end));
      if (my !== this.seq || this.s !== s) return;
      this.showClass(c.kind === "disabled" ? "file" : c.kind, c.reason, c.kind === "disabled");
    } catch (e) {
      if (my !== this.seq || this.s !== s) return;
      this.classEl.textContent = `Could not classify: ${(e as ApiError).error ?? e}`;
    }
  }

  private showClass(kind: "line" | "file", reason?: string, disabled = false) {
    const s = this.s!;
    this.kind = kind;
    if (!this.headPending) this.unmapped = false; // an adjusted range that maps again
    this.classEl.className = `classify ${kind}`;
    // outcome first: what will happen, then (briefly) why
    this.classEl.textContent = disabled
      ? `This file can't take comments (${reason}).`
      : kind === "line"
        ? `Inline on ${s.side ? "removed " : ""}${s.start === s.end ? "line" : "lines"} ${rangeLabel(s.start, s.end)}`
        : (OUTCOMES[reason ?? ""] ?? "File-level comment");
    this.classEl.dataset.kind = kind;
    this.quoteBox.hidden = !(kind === "file" && !s.fileLevel);
    this.refresh();
  }

  private async findEnclosing() {
    const s = this.s;
    if (!s || s.edit || s.fileLevel || s.side || !/\.mdx$/.test(s.path) || isMock()) return;
    try {
      const e: EnclosingResponse = await api.enclosing(s.path, s.start);
      if (this.destroyed || this.s !== s || e.kind !== "jsx" || (e.start === s.start && e.end === s.end)) return;
      this.enclosingBtn.replaceChildren(
        button(`Comment on the whole <${e.name ?? "component"}> (lines ${rangeLabel(e.start, e.end)})`, () => {
          s.start = e.start;
          s.end = e.end;
          this.begin({ ...s, quote: s.quote });
        }, "enclosing-btn"),
      );
    } catch {
      /* optional feature */
    }
  }

  private toggleSuggest(forceOpen = false) {
    const s = this.s!;
    if (this.suggest && !forceOpen) {
      this.suggest.dispose();
      this.suggest = undefined;
      this.suggestHost.replaceChildren();
      this.refresh();
      return;
    }
    this.suggest = new SuggestEditor(s.path, s.start, s.end, s.edit?.suggestion, () => this.refresh());
    this.suggestHost.replaceChildren(this.suggest.el);
    void this.suggest.load();
  }

  private suggestion(): string | undefined {
    return this.suggest?.ready ? this.suggest.value() : undefined;
  }

  /** Final GitHub body, built with the same pure functions the server uses (preview only). */
  private bodyPreview(): string {
    const st = this.ctx.getState()!;
    const s = this.s!;
    const [owner = "", repo = ""] = st.repo.split("/");
    const sug = this.suggestion();
    return this.kind === "file"
      ? formatFileBody({ body: this.body.value, quote: this.quoteTa.value || undefined, suggestion: sug, owner, repo, sha: st.pr.headRefOid, path: s.path, startLine: s.fileLevel ? 0 : s.start, endLine: s.fileLevel ? 0 : s.end })
      : formatLineBody({ body: this.body.value, suggestion: sug });
  }

  private refresh() {
    const s = this.s;
    if (!s) return;
    const text = this.ctx.getState() ? this.bodyPreview() : this.body.value;
    const len = text.length;
    this.counter.textContent = `${len.toLocaleString()} / ${MAX_COMMENT_CHARS.toLocaleString()}`;
    this.counter.className = len > MAX_COMMENT_CHARS ? "meta over" : "meta";
    this.preview.hidden = this.suggestion() === undefined && this.kind !== "file";
    this.previewBox.hidden = this.preview.hidden;
    this.preview.textContent = this.preview.hidden ? "" : text;
    const sug = this.suggestion();
    const empty = !this.body.value.trim() && sug === undefined;
    const noop = sug !== undefined && !this.body.value.trim() && this.suggest!.unchanged();
    const gate = this.ctx.gate(s.path);
    if (gate.ok && this.gateShown) {
      this.gateShown = false;
      this.errEl.hidden = true;
    }
    const loading = this.suggest !== undefined && !this.suggest.ready;
    this.save.disabled = this.saving || !gate.ok || this.headPending || this.unmapped || empty || noop || len > MAX_COMMENT_CHARS || this.kind === "unknown" || loading;
    // always say WHY Save is off (a title alone is invisible to keyboard and touch users)
    const why = this.saving
      ? ""
      : !gate.ok
        ? gate.reason
        : this.headPending
          ? "The PR was updated. Checking where your comment lands…"
          : this.unmapped
            ? "These lines changed in the new commit. Adjust the range, or copy your text."
            : this.kind === "unknown"
          ? "Checking where this will post…"
          : loading
            ? "Loading the exact source lines…"
            : empty
              ? "Write a comment or a suggestion to save."
              : noop
                ? "The suggestion equals the current text; change it or add a comment."
                : len > MAX_COMMENT_CHARS
                  ? `Too long for GitHub: ${len.toLocaleString()} of ${MAX_COMMENT_CHARS.toLocaleString()} characters.`
                  : "";
    this.save.title = why;
    this.copyBtn.hidden = !this.unmapped;
    this.saveHint.textContent = why || this.note;
    this.saveHint.hidden = !(why || this.note);
  }

  private async submit() {
    const s = this.s;
    if (!s || this.saving) return;
    // the gate is checked at the moment of the write, not only when Save was last enabled
    const gate = this.ctx.gate(s.path);
    if (!gate.ok) {
      this.errEl.hidden = false;
      this.errEl.textContent = gate.reason;
      this.gateShown = true;
      this.refresh();
      return;
    }
    this.saving = true;
    this.save.textContent = "Saving…";
    this.errEl.hidden = true;
    this.refresh();
    const sug = this.suggestion();
    try {
      if (s.edit) await this.ctx.drafts.update(s.edit.draftId, this.body.value, sug);
      else
        await this.ctx.drafts.create({
          path: s.path,
          ...(s.fileLevel ? { subject: "file" as const } : { startLine: s.start, endLine: s.end, ...(s.side ? { side: s.side } : {}) }),
          body: this.body.value,
          ...(sug !== undefined ? { suggestion: sug } : {}),
          ...(this.quoteTa.value ? { quote: this.quoteTa.value } : {}),
        });
      if (this.s === s) this.close(); // the composer may have been closed/replaced/destroyed while saving
      this.ctx.flash(this.ctx.getState()?.dryRun ? "Draft saved (DRY RUN: not sent to GitHub)." : "Draft saved to your pending review.", "info");
    } catch (e) {
      const er = e as ApiError;
      const persisted = !!(er.details as { draft?: Draft } | undefined)?.draft;
      if (persisted) {
        if (this.s === s) this.close();
        this.ctx.flash(`GitHub rejected the comment: ${er.error}. It is kept as a draft you can retry, edit or delete.`, "err");
        return;
      }
      if (this.s !== s) return;
      this.saving = false;
      this.save.textContent = s.edit ? "Update comment" : "Save comment";
      this.errEl.hidden = false;
      this.errEl.textContent = `${er.status ? `(${er.status}) ` : ""}${er.error ?? String(e)}`;
      this.refresh();
    }
  }
}
