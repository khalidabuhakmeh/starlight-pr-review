/**
 * GitHub comment bodies. The server is the single place that builds them (the client imports this only for previews).
 * No marker handling here: server/api.ts appends the hidden draft marker with withMarker().
 */
export const MAX_COMMENT_CHARS = 65_536;

/** A backtick fence longer than any backtick run in `text` (minimum 3). */
export function fenceFor(text: string, min = 3): string {
  let longest = 0;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(Math.max(min, longest + 1));
}

/** ```suggestion block replacing exactly the selected lines. "" deletes them. Content is preserved byte for byte. */
export function suggestionBlock(suggestion: string): string {
  const f = fenceFor(suggestion);
  return suggestion === "" ? `${f}suggestion\n${f}` : `${f}suggestion\n${suggestion}\n${f}`;
}

function join(parts: Array<string | undefined>): string {
  return parts.filter((p): p is string => p !== undefined && p !== "").join("\n\n");
}

/** LINE comment: the comment, optionally followed by a suggestion block. */
export function formatLineBody(o: { body: string; suggestion?: string }): string {
  return join([o.body.replace(/\s+$/, ""), o.suggestion === undefined ? undefined : suggestionBlock(o.suggestion)]);
}

export function permalink(o: { owner: string; repo: string; sha: string; path: string; startLine: number; endLine: number }): string {
  const path = o.path.split("/").map(encodeURIComponent).join("/");
  // startLine < 1: a whole-file comment (CreateDraftRequest.subject "file"): link to the file itself, no #L anchor
  const range = o.startLine < 1 ? "" : o.endLine > o.startLine ? `#L${o.startLine}-L${o.endLine}` : `#L${o.startLine}`;
  return `https://github.com/${o.owner}/${o.repo}/blob/${o.sha}/${path}${range}`;
}

/**
 * Automatic quotes go in a fenced `text` block, never a blockquote: inside a fence `@user`, `#123` and Markdown are inert,
 * so nobody is notified and nothing cross-references. Fence is longer than any backtick run in the text.
 */
export function quoteBlock(text: string): string {
  const t = text.replace(/\r\n/g, "\n").replace(/\s+$/, "");
  const f = fenceFor(t);
  return `**Quoted text**\n\n${f}text\n${t}\n${f}`;
}

/** Safe inline code for automatic strings (file paths ...): delimiter longer than any backtick run, padded if the text starts/ends with one. */
export function inlineCode(s: string): string {
  const t = s.replace(/\r?\n/g, " ");
  let longest = 0;
  for (const m of t.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  const d = "`".repeat(longest + 1);
  const pad = t.startsWith("`") || t.endsWith("`") ? " " : "";
  return `${d}${pad}${t}${pad}${d}`;
}

/** FILE comment (D4; `startLine` 0 = whole file, no line anchor): comment, quote of the selection, permalink, and a suggestion as a "Proposed text" block. */
export function formatFileBody(o: {
  body: string;
  quote?: string;
  suggestion?: string;
  owner: string;
  repo: string;
  sha: string;
  path: string;
  startLine: number;
  endLine: number;
}): string {
  const link = permalink(o);
  const proposed = o.suggestion === undefined ? undefined : (() => {
    const f = fenceFor(o.suggestion);
    return `**Proposed text**\n\n${f}text\n${o.suggestion}\n${f}`;
  })();
  return join([
    o.body.replace(/\s+$/, ""),
    o.quote ? quoteBlock(o.quote) : undefined,
    `Source: ${link}`,
    proposed,
  ]);
}
