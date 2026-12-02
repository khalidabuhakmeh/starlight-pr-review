/** Fixture ApiState for developing the client without the server (localStorage pr-review:mock=1, or /state 404). */
import type { ApiFile, ApiHunk, ApiReviewThread, ApiState, ThreadsResponse } from "../shared/api.js";
import { computeProgress } from "./viewed-model.js";

const PREFIX = "src/content/docs/";
const DOCS = `${PREFIX}guides`;
let fpSeq = 0;
const hunk = (index: number, newStart: number, newEnd: number, sec: number | null, title: string | null, extra: Partial<ApiHunk> = {}): ApiHunk => ({
  index,
  newStart,
  newEnd,
  addedLines: newEnd >= newStart ? Array.from({ length: newEnd - newStart + 1 }, (_, i) => newStart + i) : [],
  removed: [],
  sectionHeadingLine: sec,
  sectionTitle: title,
  fingerprint: (++fpSeq).toString(16).padStart(20, "0"),
  viewed: false,
  ...extra,
});
const gh = "https://github.com/acme/docs/pull/42/files#diff-";

/** `perPage` changes per page (default 2). 210 files x 2 pages-with-hunks is ~ 380 changes; used by perf checks. */
export function syntheticFiles(n = 123, perPage = 2): ApiFile[] {
  return Array.from({ length: n }, (_, i): ApiFile => {
    const isPage = i % 9 !== 8;
    const path = isPage ? `${DOCS}/synthetic/page-${i + 1}.md` : `src/assets/synthetic-${i + 1}.png`;
    return {
      path,
      status: i % 17 === 0 ? "added" : "modified",
      additions: (i * 7) % 40,
      deletions: (i * 3) % 12,
      isPage,
      url: isPage ? `/guides/synthetic/page-${i + 1}/` : undefined,
      diffUrl: gh + String(i).padStart(8, "0"),
      viewed: false,
      githubViewed: null,
      hunks: isPage
        ? Array.from({ length: perPage }, (_, k) => hunk(k, 8 + k * 22, 10 + k * 22, 5 + k * 20, `Section ${k + 1} of page ${i + 1}`))
        : [],
    };
  });
}

export function mockState(syntheticCount = 123, perPage = 2): ApiState {
  const upgrade: ApiFile = {
    path: `${DOCS}/upgrades/v7_4-to-v8_0.md`,
    status: "modified",
    additions: 14,
    deletions: 5,
    isPage: true,
    url: "/guides/upgrades/v7_4-to-v8_0/",
    diffUrl: gh + "aaaa0001",
    viewed: false,
    githubViewed: null,
    hunks: [
      hunk(0, 15, 16, 13, "Step 1: Update .NET Version"),
      hunk(1, 19, 20, 13, "Step 1: Update .NET Version"),
      hunk(2, 22, 21, 13, "Step 1: Update .NET Version", { removed: [{ afterNewLine: 22, oldStart: 22, count: 3 }] }),
      hunk(3, 280, 280, 276, "`ICache<T>` / `DefaultCache<T>` Replaced by `HybridCache`"),
      hunk(4, 286, 289, 276, "`ICache<T>` / `DefaultCache<T>` Replaced by `HybridCache`"),
    ],
  };
  const gettingStarted: ApiFile = {
    path: `${DOCS}/identity/user-management/getting-started.mdx`,
    status: "modified",
    additions: 9,
    deletions: 2,
    isPage: true,
    url: "/guides/identity/user-management/getting-started/",
    diffUrl: gh + "aaaa0002",
    viewed: false,
    githubViewed: null,
    hunks: [
      hunk(0, 27, 28, null, null),
      hunk(1, 155, 155, 146, "Configure Services"),
      hunk(2, 160, 160, 146, "Configure Services"),
      hunk(3, 363, 363, 360, "Add a Login Page"),
    ],
  };
  const renamed: ApiFile = {
    path: `${DOCS}/ui/logout/index.md`,
    previousPath: `${DOCS}/ui/logout.md`,
    status: "renamed",
    additions: 1,
    deletions: 1,
    isPage: true,
    url: "/guides/ui/logout/",
    previousUrl: "/guides/ui/logout-old/",
    diffUrl: gh + "aaaa0003",
    viewed: false,
    githubViewed: null,
    hunks: [hunk(0, 5, 5, 3, "Overview")],
  };
  const removed: ApiFile = {
    path: `${DOCS}/old/removed-page.md`,
    status: "removed",
    additions: 0,
    deletions: 40,
    isPage: true,
    url: "/guides/old/removed-page/",
    diffUrl: gh + "aaaa0004",
    viewed: false,
    githubViewed: null,
    hunks: [],
    disabled: "deleted",
  };
  const nonPage: ApiFile = { path: "package.json", status: "modified", additions: 2, deletions: 2, isPage: false, diffUrl: gh + "aaaa0005",
    viewed: false,
    githubViewed: null, hunks: [] };
  const files = [upgrade, gettingStarted, renamed, removed, nonPage, ...syntheticFiles(syntheticCount, perPage)];
  return {
    binding: "mock/mock#1",
    status: { enabled: true, dryRun: true },
    repo: "acme/docs",
    contentPrefix: PREFIX,
    pr: {
      number: 42,
      title: "Document the 8.0 upgrade (mock data)",
      author: "someone",
      headRefOid: "0123456789abcdef0123456789abcdef01234567",
      baseRefName: "main",
      headRefName: "feature/v8-docs",
      url: "https://github.com/acme/docs/pull/42",
      labels: [],
    },
    prAuthor: { login: "someone", avatarUrl: "" },
    viewer: { login: "reviewer", avatarUrl: "" },
    dryRun: true,
    drift: { ok: true, localHead: "0123456", prHead: "0123456", checkedAt: new Date().toISOString() },
    files,
    drafts: [],
    reviewId: null,
    rounds: [],
    progress: computeProgress(files),
  };
}

const actor = (login: string, type: "User" | "Bot" = "User") => ({ login, avatarUrl: `https://avatars.githubusercontent.com/${login}?s=64`, type });
let threadsMem: ThreadsResponse | undefined;
/** Fixture threads on real pages (also used when /threads is not available). */
export function mockThreads(): ThreadsResponse {
  if (threadsMem) return threadsMem;
  const P = `${DOCS}/upgrades/v7_4-to-v8_0.md`;
  const mkc = (id: string, a: ReturnType<typeof actor>, body: string, pending = false) => ({ id, author: a, body, createdAt: "2026-11-20T10:00:00Z", url: `https://github.com/o/r/pull/42#discussion_${id}`, pending });
  const thread = (id: string, line: number | null, over: Partial<ApiReviewThread>, comments: ApiReviewThread["comments"]): ApiReviewThread => ({
    id, path: P, line, startLine: null, originalLine: line, diffSide: "RIGHT", subjectType: "LINE", isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, comments, ...over,
  });
  threadsMem = {
    threads: [
      thread("T1", 16, {}, [mkc("c1", actor("octocat"), "Should this say **.NET 10** only?\n\nSee `net10.0` and https://learn.microsoft.com/dotnet."), mkc("c2", actor("hubot", "Bot"), "Link check passed.")]),
      thread("T2", 280, {}, [mkc("c3", actor("monalisa"), "```suggestion\nNo code changes are needed.\n```")]),
      thread("T3", null, { isOutdated: true, originalLine: 22 }, [mkc("c4", actor("octocat"), "Outdated after the last push.")]),
      thread("T4", 160, { isResolved: true, path: `${DOCS}/identity/user-management/getting-started.mdx` }, [mkc("c5", actor("monalisa"), "Resolved already.")]),
    ],
    reviews: [],
    comments: [],
    fetchedAt: new Date().toISOString(),
    cached: false,
  };
  return threadsMem;
}
