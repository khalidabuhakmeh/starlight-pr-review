/**
 * HTTP contract between the drawer (client/*) and the dev-server review API (server/api.ts, T1.8).
 *
 * - Base path: `window.__PR_REVIEW__.prefix` ("/__pr-review"). Every request sends the header
 *   `x-pr-review-secret: <window.__PR_REVIEW__.secret>`; request bodies are JSON (≤ 1 MB).
 * - Routing is exact-match on "METHOD /path" (server/channel.ts), so ids travel in the query or body, never in the path.
 * - Errors are non-2xx with `{ error: string, details?: unknown }`:
 *   403 channel/guard denial · 409 drift (local HEAD ≠ PR head, or a draft commit ≠ PR head) · 413 body too large ·
 *   422 validation error or GitHub rejection (GitHub's message verbatim, e.g. "Can not approve your own pull request").
 * - No runtime imports: this file is safe for the client bundle.
 */
import type { ChannelStatus, Draft, DriftStatus, FileStatus, PrMeta, ReviewEvent, SubmittedRound } from "./types.js";

export interface ApiRemovedSummary {
  /** New-side line the removal follows (0 = before the first line of the file). */
  afterNewLine: number;
  /** Old-side line number of the first removed line. */
  oldStart: number;
  /** Number of removed lines (the text itself is a P2 concern, D11). */
  count: number;
}

export interface ApiHunk {
  index: number;
  newStart: number;
  /** Inclusive; newStart - 1 when the hunk only removes lines. */
  newEnd: number;
  addedLines: number[];
  removed: ApiRemovedSummary[];
  /** Nearest Markdown heading at or above newStart (source line, frontmatter included), or null above the first heading. */
  sectionHeadingLine: number | null;
  /** Plain heading text from the source (badges and inline markup stripped). Display only; never used to build ids. */
  sectionTitle: string | null;
  /** Content fingerprint (path + removed/added line text + duplicate index, 20 hex). Stable when the hunk shifts; changes when its text changes. Empty string when the file has no patch. */
  fingerprint: string;
  /** True when this change is in the Viewed bucket (local mark, or the file is Viewed on GitHub and nothing is recorded locally). */
  viewed: boolean;
  /**
   * "frontmatter" when every changed line of this hunk sits inside the page's leading `---` ... `---` block (added lines
   * against the PR head, removed lines against the base; so a pure deletion is judged on the old side). Context lines
   * around the change may reach into the body. "body" otherwise; always "body" for non-page files.
   * The server always sets it; typed optional so older mocks keep compiling (absent = "body").
   */
  region?: "frontmatter" | "body";
  /** frontmatter hunks only: top-level or nested ("sidebar.order") keys whose value changed in this hunk. Absent when none could be determined (e.g. unparseable YAML). */
  frontmatterKeys?: string[];
}

export interface ApiFile {
  /** Repo-relative new path, e.g. "src/content/docs/guides/foo.md". Matches `data-pr-src`. */
  path: string;
  /** Old path for renames. */
  previousPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  /** True for .md/.mdx files under the Starlight docs content dir (rendered pages). */
  isPage: boolean;
  /** Site route for pages, e.g. "/guides/foo/" (shared/url-map.ts). */
  url?: string;
  /** Route of the old path for renames, when it differs. */
  previousUrl?: string;
  /** GitHub "Files changed" deep link: https://github.com/<repo>/pull/<n>/files#diff-<sha256(path)>. */
  diffUrl: string;
  /** Pages only: frontmatter `title` at the PR head, else `sidebar.label`, else the prettified last path segment. Undefined for non-page files. */
  title?: string;
  /** Renamed pages only: the title at the base commit, when it differs from `title`. */
  previousTitle?: string;
  /** Pages only: sidebar area for grouping, e.g. { key: "guides/advanced", label: "Guides › Advanced" }. First segment under the docs dir, plus the second when it is a folder. Each label comes from the adapter's `sectionLabel` hook; by default the Starlight sidebar group for that folder, else the prettified folder name. Pages directly in the docs root have none. `order` is the section's position in the site's Starlight sidebar (0-based, top-level entry); set only when the server has the sidebar config and it mentions the folder. The drawer lists groups in that order. */
  section?: { key: string; label: string; order?: number };
  /** Hunks in file order. Empty when no patch is available (then only FILE comments are possible). */
  hunks: ApiHunk[];
  /** Binary files only (see ApiBinary). */
  binary?: ApiBinary;
  /** Non-page TEXT files only (e.g. astro.config.mjs): GitHub's unified-diff patch (hunks without the file header), capped at ~200 KB (cut at a line boundary). Never set for pages or binaries. */
  patch?: string;
  /** Set when the file can't take anchored comments at all. */
  disabled?: "deleted";
  /** Every change viewed, or (for a file without hunks) the file itself is marked viewed. */
  viewed: boolean;
  /** GitHub's per-file Viewed state for the current user; null when unknown (the read failed). */
  githubViewed: GithubViewedState | null;
}
/** Metadata for files GitHub shows without a patch (images and other binaries). Additive; absent for text files. */
export interface ApiBinary {
  /** "image": previewable through GET /blob (svg, png, jpg, gif, webp, avif). "other": metadata only. */
  kind: "image" | "other";
  /** Content-Type GET /blob serves; images only. */
  mime?: string;
  /** Size at the PR head, in bytes (absent when the file does not exist there, i.e. deleted). */
  headBytes?: number;
  /** Size at the merge-base, in bytes (absent when the file does not exist there, i.e. added). Renames: of the previous path. */
  baseBytes?: number;
  /** PR-head .md/.mdx files that reference this file (by relative path or basename), at most 40. `url`/`title` are set when the page is also a rendered page. */
  usedOn?: { path: string; url: string; title?: string; line: number }[];
}
export type GithubViewedState = "VIEWED" | "UNVIEWED" | "DISMISSED";
/** Counts changes (hunks); a file without hunks counts as one unit. */
export interface ViewedProgress {
  viewed: number;
  total: number;
}

/** Header a page sends with every API request: the `binding` it got from GET /state. A request bound to another PR is answered with 409 { code: "reload-required", pr }. */
export const BINDING_HEADER = "x-pr-review-binding";

/** `details` of the 409 for a request bound to a PR that is no longer the active one. */
export interface ReloadRequiredDetails {
  code: "reload-required";
  /** The PR the server is on now; null when the checkout has no PR. */
  pr: number | null;
}

export interface ApiState {
  /** The server's Viewed epoch and the version of every Viewed unit that was ever written (see ViewedRequest.cas). Absent in mock mode. */
  viewedEpoch?: number;
  viewedVersions?: Record<string, number>;
  /** The PR this data is for ("owner/name#n"). The page keeps it and sends it back in BINDING_HEADER. */
  binding: string;
  status: ChannelStatus;
  /** "owner/name" of the repo the PR lives in. */
  repo: string;
  /** Docs content directory relative to the git root, with a trailing slash, e.g. "src/content/docs/". Strip it from `ApiFile.path` for display. */
  contentPrefix: string;
  /** `author` is the PR creator's login (unchanged); `prAuthor` adds the avatar. */
  pr: PrMeta & { title: string; author: string };
  /** The PR creator. `avatarUrl` is a 64px GitHub avatar URL ("" when unknown). */
  prAuthor: { login: string; avatarUrl: string };
  viewer: { login: string; avatarUrl: string };
  dryRun: boolean;
  drift: DriftStatus;
  /** In GitHub's "Files changed" order. */
  files: ApiFile[];
  drafts: Draft[];
  reviewId: string | null;
  rounds: SubmittedRound[];
  progress: ViewedProgress;
}

/** `details` of the 422 that GET /state answers when no PR could be determined for the checkout. */
export interface NoPrDetails {
  code: "no-pr";
  repo: string;
  /** Current branch; null when HEAD is detached. */
  branch: string | null;
  head: string | null;
  /** What was tried, in order. */
  tried: string[];
  candidates: number[];
  /** Several open PRs matched and none was picked: what each is, so the reviewer can choose. */
  candidateInfo?: Array<{ number: number; title: string; base: string; headRepo: string | null }>;
}

/** GET /checkout: where the reviewer's checkout is now, compared with the PR being reviewed. */
export interface CheckoutStatus {
  branch: string | null;
  head: string | null;
  /** The branch (or detached commit) differs from the one the PR was detected for. */
  changed: boolean;
  /** The open PR of the new checkout; null when there is none (or when nothing changed). */
  pr: { number: number; headRefName: string; url: string } | null;
  /** The lookup itself failed (not "no PR"). */
  error?: string;
  /** The PR under review. */
  reviewing: number;
  /** PR_REVIEW_PR pins the PR, so branch changes are not watched. */
  pinned: boolean;
  checkedAt: string;
}

export interface CreateDraftRequest {
  path: string;
  /** Required unless `subject` is "file", where it is optional and ignored. */
  startLine?: number;
  /** Required unless `subject` is "file", where it is optional and ignored. */
  endLine?: number;
  /**
   * "file": a whole-file comment no matter which hunks the file has (the hunk index is not consulted; an added file's line 1
   * would otherwise classify as LINE). Always a FILE thread; the draft has kind "file" and startLine = endLine = 0 (not
   * line-anchored), and the body's Source permalink has no #L anchor. Deleted files are still 422. Omit it for the usual
   * classification of startLine..endLine.
   */
  subject?: "file";
  /** The reviewer's comment (Markdown). */
  body: string;
  /** Replacement text for exactly startLine..endLine, without fences; "" deletes the lines (D3). */
  suggestion?: string;
  /** The rendered text the reviewer selected; quoted in FILE-level comments (D4). */
  quote?: string;
  /**
   * "LEFT" anchors the comment to the OLD side of the diff: `startLine`/`endLine` are old-file line numbers and must sit inside
   * ONE hunk's old range (deleted or context lines), else 422 (there is no FILE fallback on this path). `suggestion` with
   * LEFT is 422 (GitHub does not allow suggestions on removed lines). Not combinable with `subject: "file"`. Omit for RIGHT (default).
   */
  side?: "LEFT";
}
export interface CreateDraftResponse {
  draft: Draft;
  classification: { kind: "line" | "file"; reason?: string };
  /** True when PR_REVIEW_DRY_RUN=1: the write was recorded, not sent to GitHub. */
  dryRun?: boolean;
}

/** One line of a unified diff. SECURITY: `text` is untrusted source text; render with textContent only. */
export interface ApiDiffLine {
  type: "add" | "del" | "ctx";
  /** Old-file line number (del, ctx). */
  oldNo?: number;
  /** New-file line number (add, ctx). */
  newNo?: number;
  text: string;
  /** The line is followed by `\ No newline at end of file`. */
  noNewline?: boolean;
}
/** `index` equals `ApiHunk.index` of the same file. */
export interface ApiDiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  region: "frontmatter" | "body";
  lines: ApiDiffLine[];
}
/** GET /diff?path. 422 path not in this PR; 413 (details: { diffUrl }) when the response would exceed ~1 MB. */
export interface DiffResponse {
  path: string;
  previousPath?: string;
  hunks: ApiDiffHunk[];
}

export interface UpdateDraftRequest {
  draftId: string;
  body: string;
  suggestion?: string;
}
export interface UpdateDraftResponse {
  draft: Draft;
  dryRun?: boolean;
}

export interface DeleteDraftRequest {
  draftId: string;
}

export interface ClassifyResponse {
  kind: "line" | "file" | "disabled";
  reason?: string;
}

export interface SourceResponse {
  path: string;
  start: number;
  end: number;
  /** Exact source lines at HEAD (no trailing newline per line; the repo uses LF). */
  lines: string[];
}

export interface EnclosingResponse {
  path: string;
  start: number;
  end: number;
  /** "jsx" for an MDX component (e.g. <Version>, <Tabs>), "block" for a plain Markdown block. */
  kind: "jsx" | "block";
  name?: string;
}

export interface SubmitRequest {
  event: ReviewEvent;
  body: string;
  /**
   * Set after a 409 with `details.stale`: submit anyway. Comments made on an older commit stay on that commit and GitHub
   * may show them as outdated. Never causes unsynced stale drafts to be synced.
   */
  acknowledgeStale?: boolean;
}
export interface SubmitResponse {
  round: SubmittedRound;
  url?: string;
  dryRun?: boolean;
  /** "ok": every synced draft was confirmed on the remote pending review before submitting. "skipped-dry-run": no remote read in DRY_RUN. */
  remoteCheck?: "ok" | "skipped-dry-run";
}

/** A synced draft whose comment no longer exists on the remote pending review (deleted on github.com, or the review itself was deleted). */
export interface MissingDraft {
  draftId: string;
  path: string;
  line: number;
}
/**
 * 409 details of POST /submit when remote reconciliation finds missing comments. Nothing was posted. Show the list and
 * offer "Repair" (POST /submit/repair), then let the reviewer press Submit again.
 */
/** A draft made on a commit that is no longer the PR head. */
export interface StaleDraft {
  draftId: string;
  path: string;
  line: number;
  /** Full SHA the draft was made on. */
  commitSha: string;
}
export interface SubmitBlockedDetails {
  missing: MissingDraft[];
  /** True when the pending review itself is gone (a new one will be created by repair). */
  reviewStale: boolean;
  repair: "POST /submit/repair";
  /** Synced drafts on an older commit (409, no GitHub write). Resubmit with `acknowledgeStale: true` to go ahead. */
  stale?: StaleDraft[];
  acknowledge?: "resubmit with acknowledgeStale: true";
}
export interface RepairResponse {
  /** Drafts re-added to the (possibly new) pending review from the stored drafts. */
  repaired: MissingDraft[];
  /** Missing drafts that were NOT re-added because they were made on an older commit than the PR head. */
  skipped?: Array<MissingDraft & { reason: "made on an older commit" }>;
  reviewId: string;
  dryRun?: boolean;
}

/**
 * POST /viewed (T1.17). Batch: any mix of change fingerprints and whole-file paths. `paths` toggles every change of the
 * file (or the file itself when it has no hunks). 422 for fingerprints/paths that are not part of this PR.
 * 409 with `details: { reason: "pr-updated", indexedHead, prHead }` (nothing written, locally or on GitHub) when the PR head on
 * GitHub is newer than the head the hunk index was built from: the fingerprints may belong to hunks the reviewer never saw.
 * Local checkout drift alone does NOT block it. Same condition as `ApiState.drift.indexStale`.
 * Local state is updated first; GitHub's per-file Viewed is synced only on transitions (all changes viewed -> mark,
 * not all viewed while VIEWED -> unmark). A GitHub failure keeps the local state and is reported per file in `syncError`.
 */
export interface ViewedCas {
  base: number;
  epoch: number;
  id: string;
  /**
   * The ids of the earlier requests for this unit that were still unanswered when this intent was queued behind them (the one in flight, and
   * what that one itself superseded), newest first. `base` is the version expected AFTER all of them applied. Each listed id the server has
   * NOT applied never will be: it is cancelled (a tombstone) and the expected version drops by one for each, so the write applies on
   * `base - (number not applied)`. A cancelled id that arrives later writes nothing.
   */
  supersedes?: string[];
}
/** POST /viewed/status: did the server apply these intents (answers were lost)? */
export interface ViewedStatusRequest {
  queries: Array<{ unit: string; id: string }>;
}
export interface ViewedStatusResponse {
  epoch: number;
  /** `version` is the unit's CURRENT version; `appliedAt` (applied ids only) the version right after that intent applied. They differ when another write came in between. */
  units: Record<string, { state: "applied" | "cancelled" | "unapplied"; version: number; appliedAt?: number }>;
}
export interface ViewedRequest {
  fingerprints?: string[];
  paths?: string[];
  viewed: boolean;
  /**
   * Compare-and-set data, one entry per unit the request touches (`f:<fingerprint>` per change, `p:<path>` for a file without changes; a path
   * entry lists every change of that path). `base` is the unit's version the client last saw, `epoch` the server epoch it saw it in, `id` a
   * unique token for the intent. The server applies a unit only when epoch and base match its own (or the id was already applied: a replay);
   * otherwise it reports a `conflict` and writes nothing. Absent = unconditional (in-process callers).
   */
  cas?: Record<string, ViewedCas>;
}
export interface ViewedFileResult {
  path: string;
  /** All changes of this file are viewed after the request. */
  viewed: boolean;
  githubViewed: GithubViewedState | null;
  syncError?: string;
  /** At least one change of this file was NOT applied because the server's version differed from the one the client based the write on (someone or something wrote it since). The toggle did not stick: the client must show the server's state. A replay of an already applied intent is not a conflict. */
  conflict?: boolean;
  /** An entry of this request was cancelled: a newer intent superseded it before it arrived. Nothing was written. */
  cancelled?: boolean;
}
export interface ViewedResponse {
  files: ViewedFileResult[];
  progress: ViewedProgress;
  /** The server epoch and, for every unit this request applied (or replayed), the version right after that write. Conflicting and cancelled units get none. */
  epoch?: number;
  versions?: Record<string, number>;
  dryRun?: boolean;
}

/**
 * GET /threads (T1.19). Everything from GitHub that other people wrote on this PR.
 *
 * SECURITY: every `body` is UNTRUSTED text from other users, raw Markdown (our `pr-review:draft` markers are stripped).
 * The server never returns `bodyHTML`. The client must render bodies as text (textContent / escaped), with at most light
 * formatting it builds itself (code spans, line breaks, links whose scheme it checks), and must never use innerHTML on them.
 * Avatar URLs are GitHub-hosted image URLs; set them only as `<img src>`.
 */
export interface ApiActor {
  login: string;
  /** 64px avatar URL ("" for a deleted account). */
  avatarUrl: string;
  type: "User" | "Bot";
}
export interface ApiThreadComment {
  /** GraphQL node id. For the viewer's own pending comments this equals Draft.ghCommentId. */
  id: string;
  author: ApiActor;
  /** Raw Markdown, untrusted. Markers stripped. */
  body: string;
  createdAt: string;
  url: string;
  /** Belongs to the viewer's pending (unsubmitted) review. */
  pending: boolean;
}
export interface ApiReviewThread {
  /** GraphQL node id (use as `threadId`). */
  id: string;
  path: string;
  /** Current line (null when outdated or a FILE thread). */
  line: number | null;
  startLine: number | null;
  /** Line in the commit the thread was made on. */
  originalLine: number | null;
  diffSide: "LEFT" | "RIGHT";
  subjectType: "LINE" | "FILE";
  isResolved: boolean;
  isOutdated: boolean;
  viewerCanResolve: boolean;
  viewerCanUnresolve: boolean;
  viewerCanReply: boolean;
  /** Oldest first; all of them (paginated). */
  comments: ApiThreadComment[];
}
export interface ApiReviewSummary {
  id: string;
  author: ApiActor;
  /** Submitted reviews only (never PENDING). */
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED";
  /** Untrusted raw Markdown; reviews with an empty body are omitted. */
  body: string;
  submittedAt: string | null;
  url: string;
}
/** A comment in the PR conversation tab. */
export interface ApiIssueComment {
  id: string;
  author: ApiActor;
  body: string;
  createdAt: string;
  url: string;
}
export interface ThreadsResponse {
  threads: ApiReviewThread[];
  reviews: ApiReviewSummary[];
  comments: ApiIssueComment[];
  /** When the server fetched this from GitHub (ISO). */
  fetchedAt: string;
  /** True when served from the in-memory cache. `?refresh=1` forces a fetch. */
  cached: boolean;
}

/** POST /threads/reply: adds the reply to the viewer's pending review (posts on Submit) and stores it as a Draft of kind "reply". 422 for an unknown thread, a thread you can't reply to, an empty or >65,536-char body. */
export interface ReplyRequest {
  threadId: string;
  body: string;
}
export interface ReplyResponse {
  draft: Draft;
  dryRun?: boolean;
}

/**
 * POST /threads/resolve: IMMEDIATE mutation (not part of the pending review). The client confirms first.
 * 422 when the thread is unknown or viewerCanResolve/viewerCanUnresolve is false. Already in the requested state = no-op (changed: false).
 */
export interface ResolveRequest {
  threadId: string;
  resolved: boolean;
}
export interface ResolveResponse {
  threadId: string;
  isResolved: boolean;
  changed: boolean;
  dryRun?: boolean;
}

/** Endpoint table: "METHOD /path" relative to the prefix. */
export const API = {
  /** -> ChannelStatus. Served (data-free) even while the guard denies everything else. */
  status: "GET /status",
  /** -> ApiState */
  state: "GET /state",
  /** ?path&start&end[&side=LEFT] -> ClassifyResponse (composer shows inline vs file-level, and why). side=LEFT classifies old-side line numbers. */
  classify: "GET /classify",
  /** ?path&start&end -> SourceResponse (changed files only, path-confined) */
  source: "GET /source",
  /** ?path&line -> EnclosingResponse (range of the MDX component or block containing the line) */
  enclosing: "GET /source/enclosing",
  /** CreateDraftRequest -> CreateDraftResponse */
  createDraft: "POST /drafts",
  /** UpdateDraftRequest -> UpdateDraftResponse */
  updateDraft: "POST /drafts/update",
  /** DeleteDraftRequest -> { ok: true, dryRun?: boolean } */
  deleteDraft: "POST /drafts/delete",
  /** SubmitRequest -> SubmitResponse. 409 with details: SubmitBlockedDetails when synced comments went missing remotely. */
  submit: "POST /submit",
  /** -> CheckoutStatus. Reads the local branch; asks GitHub only after the branch changed, once per change. */
  checkout: "GET /checkout",
  /** -> ApiState. Re-runs PR detection for the current checkout (empty-state Retry, or Reload after a branch switch). */
  redetect: "POST /redetect",
  /** ViewedRequest -> ViewedResponse. No drift check (viewed state is not anchored to lines). */
  viewed: "POST /viewed",
  /** ViewedStatusRequest -> ViewedStatusResponse. Whether the server applied / cancelled given intent ids (after a lost answer). */
  viewedStatus: "POST /viewed/status",
  /** ?refresh=1 -> ThreadsResponse. Cached in memory; deliberately not part of /state. */
  threads: "GET /threads",
  /** ReplyRequest -> ReplyResponse. Drafts of kind "reply" are updated/deleted with /drafts/update and /drafts/delete. No drift check. */
  threadReply: "POST /threads/reply",
  /** ResolveRequest -> ResolveResponse. Immediate. */
  threadResolve: "POST /threads/resolve",
  /**
   * ?path&side=head|base -> raw bytes (NOT JSON), images only. `path` must be a file in this PR; side `head` = PR head,
   * `base` = merge-base of PR base and head (a renamed file reads its previousPath). Auth is the usual secret HEADER, so the
   * client fetches it and renders through a `blob:` object URL. 422 bad path/side, 404 no such side, 413 > 10 MB,
   * 415 not an allowlisted image type. Every response carries CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox`,
   * nosniff, no-store and Content-Disposition inline.
   */
  blob: "GET /blob",
  /** ?path -> DiffResponse. Parsed unified diff (typed lines, both line numbers) of a file in this PR; cached per file; JSON text only. */
  diff: "GET /diff",
  /** {} -> RepairResponse. Re-adds the missing synced drafts (recreating the pending review if needed); does not submit. */
  repair: "POST /submit/repair",
} as const;

export type ApiEndpoint = (typeof API)[keyof typeof API];
