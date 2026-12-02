/** Types shared by server and (later) client. No runtime imports: safe for the client bundle. */

export type ReviewEvent = "COMMENT" | "APPROVE" | "REQUEST_CHANGES";
/** "reply" = a reply to an existing review thread (T1.19); it carries `threadId` and is not anchored to lines. */
export type DraftKind = "line" | "file" | "reply";
export type DraftStatus = "local" | "syncing" | "synced" | "error";

export interface RepoRef {
  owner: string;
  name: string;
}

export interface Draft {
  draftId: string; // UUIDv4, also embedded in the body as <!-- pr-review:draft:<id> -->
  path: string;
  /** 1-based. `0` (both fields) = not line-anchored: a whole-file FILE comment (CreateDraftRequest.subject "file"). */
  startLine: number;
  endLine: number;
  kind: DraftKind;
  body: string;
  suggestion?: string;
  /** Rendered text the reviewer selected (quoted in FILE comments). */
  quote?: string;
  commitSha: string;
  createdAt: string; // ISO 8601 with UTC offset
  ghCommentId?: string;
  ghThreadId?: string;
  /** kind "reply" only: the existing review thread (GraphQL node id) this replies to. `path`/`startLine`/`endLine` are copied from the thread for display. */
  threadId?: string;
  /** "LEFT": anchored to the old side (`startLine`/`endLine` are old-file line numbers). Absent = RIGHT. */
  side?: "LEFT";
  status: DraftStatus;
  error?: string;
}

export interface SubmittedRound {
  reviewId: string;
  event: ReviewEvent;
  submittedAt: string;
  url?: string;
  draftIds: string[];
}

export interface StateFile {
  version: 1;
  repo: string; // owner/name
  pr: number;
  reviewId: string | null;
  drafts: Draft[];
  /**
   * Per-file viewed marks for files WITHOUT hunks (binary, pure renames), keyed by path. GitHub's own per-file state is
   * read live (cached in memory) and is not stored here.
   */
  viewed: Record<string, boolean>;
  /** Per-change viewed marks keyed by hunk fingerprint (survives new commits when the hunk text is unchanged). */
  viewedChanges: Record<string, { path: string; at: string }>;
  rounds: SubmittedRound[];
  updatedAt: string;
}

export interface PrMeta {
  number: number;
  headRefOid: string;
  baseRefName: string;
  headRefName?: string;
  url: string;
  labels: string[];
}

export type FileStatus = "added" | "removed" | "modified" | "renamed" | "copied" | "changed" | "unchanged";

export interface PrFile {
  filename: string; // new path
  status: FileStatus;
  previous_filename?: string;
  additions: number;
  deletions: number;
  patch?: string;
  /** where `patch` came from */
  patchSource: "api" | "git" | "none";
}

export interface RemovedBlock {
  /** New-side line the removal follows (0 = before the first line of the file). */
  afterNewLine: number;
  /** Old-side line number of the first removed line. */
  oldStart: number;
  lines: string[];
}

export interface Hunk {
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Last new-side line (inclusive); newStart-1 when the hunk has no new-side lines. */
  newEnd: number;
  addedLines: number[];
  removed: RemovedBlock[];
  /** Text of the added (`+`) lines, in order, without the marker. Used for the content fingerprint. */
  addedText: string[];
  /** Content fingerprint (see server/pr/hunks.ts), set by fileHunks(). */
  fingerprint?: string;
}

export type Classification =
  | { kind: "line"; hunk: Hunk }
  | { kind: "file"; reason: "no-patch" | "outside-hunk" | "spans-hunks" }
  | { kind: "disabled"; reason: "deleted" | "not-in-pr" };

export interface DriftStatus {
  ok: boolean;
  localHead: string | null;
  prHead: string | null;
  checkedAt: string | null;
  error?: string;
  /** /state only: the PR head on GitHub (`prHead`) is newer than the head this server's file/hunk index was built from. Line comments are refused and /viewed returns 409; reload with `npm run review -- <n> --refresh`. */
  indexStale?: boolean;
  /** /state only, with `indexStale`: the head the index was built from. */
  indexedHead?: string;
}

export type ChannelStatus =
  | { enabled: true; dryRun?: boolean }
  | { enabled: false; reason: "non-loopback" | "pending" | "no-address" };
