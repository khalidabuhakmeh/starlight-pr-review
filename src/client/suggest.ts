/** Suggestion editor (D3, D27): exact source lines in a textarea plus a live line diff. No rendered preview. */
import { diffStats, lineDiff } from "../shared/line-diff.js";
import { api, type ApiError } from "./api.js";
import { h } from "./dom.js";

export class SuggestEditor {
  readonly el = h("div", "suggest");
  private ta = h("textarea", "mono");
  private diffEl = h("pre", "diff");
  private warn = h("div", "banner warn");
  private status = h("div", "meta");
  private original: string[] = [];
  private loaded = false;
  private disposed = false;

  constructor(
    private path: string,
    private start: number,
    private end: number,
    private initial: string | undefined,
    private onChange: () => void,
  ) {
    this.ta.rows = Math.min(12, Math.max(3, end - start + 2));
    this.ta.spellcheck = false;
    this.ta.setAttribute("wrap", "off");
    this.ta.setAttribute("aria-label", `Suggested replacement for lines ${start}–${end}`);
    this.ta.disabled = true;
    this.warn.hidden = true;
    this.warn.setAttribute("role", "status");
    this.status.textContent = "Loading the exact source lines…";
    this.diffEl.setAttribute("aria-label", "Diff of the suggestion against the source");
    this.ta.addEventListener("input", () => {
      this.refresh();
      this.onChange();
    });
    this.el.append(
      h("div", "meta", `Edit the text that will replace line${end > start ? "s" : ""} ${start}${end > start ? `–${end}` : ""} of ${path.split("/").pop()}. Empty = delete the lines.`),
      this.status,
      this.warn,
      this.ta,
      this.diffEl,
    );
  }

  /** Ignore a pending source fetch (composer closed or range changed). */
  dispose() {
    this.disposed = true;
  }

  async load() {
    try {
      const src = await api.source(this.path, this.start, this.end);
      if (this.disposed) return;
      this.original = src.lines;
      this.ta.value = this.initial ?? src.lines.join("\n");
      this.ta.disabled = false;
      this.loaded = true;
      this.status.textContent = "";
    } catch (e) {
      if (this.disposed) return;
      this.status.textContent = `Could not load the source: ${(e as ApiError).error ?? e}`;
      this.status.className = "banner err";
    }
    this.refresh();
    this.onChange();
  }

  get ready() {
    return this.loaded;
  }
  /** The suggestion exactly as typed (LF). "" means delete the lines. */
  value(): string {
    return this.ta.value;
  }
  /** True when the text equals the source (a no-op suggestion). */
  unchanged(): boolean {
    return this.ta.value === this.original.join("\n");
  }
  focus() {
    this.ta.focus();
  }

  private refresh() {
    const text = this.ta.value;
    const crInSource = this.original.some((l) => l.includes("\r"));
    this.warn.hidden = !(crInSource || text.includes("\r"));
    this.warn.textContent = "Carriage returns (CRLF) detected. The repo uses LF; the suggestion is sent exactly as shown, so check that the lines still match.";
    const b = text === "" ? [] : text.split("\n");
    const d = lineDiff(this.original, b);
    const st = diffStats(d);
    this.diffEl.replaceChildren();
    if (!this.loaded) return;
    this.diffEl.append(h("div", "meta", st.added || st.removed ? `+${st.added} −${st.removed}` : "No change from the source"));
    for (const x of d) {
      const row = h("div", `dl dl-${x.op}`);
      row.textContent = (x.op === "add" ? "+" : x.op === "del" ? "−" : " ") + x.text;
      this.diffEl.append(row);
    }
  }
}
