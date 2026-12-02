/** Pure mappers from GraphQL nodes to the T1.19 API shapes. Bodies are raw Markdown; `bodyHTML` is never requested. */
import type { ApiActor, ApiIssueComment, ApiReviewSummary, ApiReviewThread, ApiThreadComment } from "../../shared/api.js";

const MARKER_ANY = /<!--\s*pr-review:draft:[0-9a-fA-F-]+\s*-->/g;
/** Strip our idempotency markers (and the whitespace they leave behind) from a body that came from GitHub. */
export const cleanBody = (b: unknown): string => (typeof b === "string" ? b.replace(MARKER_ANY, "").replace(/\s+$/, "") : "");

export function mapActor(a: any): ApiActor {
  return { login: typeof a?.login === "string" ? a.login : "ghost", avatarUrl: typeof a?.avatarUrl === "string" ? a.avatarUrl : "", type: a?.__typename === "Bot" ? "Bot" : "User" };
}

export function mapThreadComment(c: any): ApiThreadComment {
  return { id: c.id, author: mapActor(c.author), body: cleanBody(c.body), createdAt: c.createdAt ?? "", url: c.url ?? "", pending: c.state === "PENDING" };
}

export function mapThread(t: any, comments: any[]): ApiReviewThread {
  return {
    id: t.id,
    path: t.path ?? "",
    line: t.line ?? null,
    startLine: t.startLine ?? null,
    originalLine: t.originalLine ?? null,
    diffSide: t.diffSide === "LEFT" ? "LEFT" : "RIGHT",
    subjectType: t.subjectType === "FILE" ? "FILE" : "LINE",
    isResolved: !!t.isResolved,
    isOutdated: !!t.isOutdated,
    viewerCanResolve: !!t.viewerCanResolve,
    viewerCanUnresolve: !!t.viewerCanUnresolve,
    viewerCanReply: !!t.viewerCanReply,
    comments: comments.map(mapThreadComment),
  };
}

export function mapReview(r: any): ApiReviewSummary | null {
  const body = cleanBody(r.body);
  if (!body.trim() || r.state === "PENDING") return null;
  return { id: r.id, author: mapActor(r.author), state: r.state, body, submittedAt: r.submittedAt ?? null, url: r.url ?? "" };
}

export function mapIssueComment(c: any): ApiIssueComment | null {
  const body = cleanBody(c.body);
  return body.trim() ? { id: c.id, author: mapActor(c.author), body, createdAt: c.createdAt ?? "", url: c.url ?? "" } : null;
}
