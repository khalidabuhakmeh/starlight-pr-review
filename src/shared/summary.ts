/**
 * Pre-drafted review summary (D25). Pure. P2/P3 fill the optional slots (viewed pages, notes link);
 * until then they are simply absent from the text.
 */
import { inlineCode } from "./format-body.js";

export interface SummaryDraft {
  path: string;
  kind: "line" | "file" | "reply";
}
export interface SummaryFile {
  path: string;
  url?: string;
}
export interface SummarySlots {
  /** Docs content prefix stripped from displayed paths (the `contentPrefix` of /state). Absent = paths are shown in full. */
  contentPrefix?: string;
  /** P2: pages marked Viewed (D6). */
  viewed?: string[];
  /** P3: link to the uploaded notes (D17). */
  notesUrl?: string;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Path without the docs content prefix (e.g. "src/content/docs/"); other paths are returned unchanged. */
export function shortName(path: string, contentPrefix: string): string {
  return contentPrefix && path.startsWith(contentPrefix) ? path.slice(contentPrefix.length) : path;
}

export function buildSummary(drafts: SummaryDraft[], files: SummaryFile[], slots: SummarySlots = {}): string {
  const order = new Map(files.map((f, i) => [f.path, i]));
  const per = new Map<string, { line: number; file: number; reply: number }>();
  for (const d of drafts) {
    const c = per.get(d.path) ?? { line: 0, file: 0, reply: 0 };
    c[d.kind]++;
    per.set(d.path, c);
  }
  const lines: string[] = [];
  if (!drafts.length) lines.push("No inline comments.");
  else {
    lines.push(`${plural(drafts.length, "comment")} on ${plural(per.size, "page")}.`, "");
    const rows = [...per].sort((a, b) => (order.get(a[0]) ?? 1e9) - (order.get(b[0]) ?? 1e9) || a[0].localeCompare(b[0]));
    for (const [path, c] of rows) {
      const parts = [c.file ? `${c.line} inline, ${c.file} file-level` : "", c.reply ? plural(c.reply, "reply").replace("replys", "replies") : ""].filter(Boolean);
      const detail = parts.length ? ` (${c.reply && !c.file ? `${c.line} inline, ` : ""}${parts.join(", ")})` : "";
      lines.push(`- ${inlineCode(shortName(path, slots.contentPrefix ?? ""))}: ${plural(c.line + c.file + c.reply, "comment")}${detail}`);
    }
  }
  if (slots.viewed?.length) lines.push("", `Viewed: ${slots.viewed.map((p) => inlineCode(shortName(p, slots.contentPrefix ?? ""))).join(", ")}`);
  if (slots.notesUrl) lines.push("", `Notes: ${slots.notesUrl}`);
  return lines.join("\n");
}
