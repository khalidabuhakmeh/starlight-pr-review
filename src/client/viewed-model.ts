/** Pure helpers for the per-change "viewed" buckets (T1.17). No DOM, no API. */
import type { ApiFile, ApiHunk, ApiState, ViewedFileResult, ViewedProgress } from "../shared/api.js";

type Files = ApiState["files"];

/** Changes (hunks) count; a file without hunks counts as one unit. Mirrors the server's ViewedProgress. */
export function computeProgress(files: Files): ViewedProgress {
  let viewed = 0;
  let total = 0;
  for (const f of files) {
    if (f.hunks.length) {
      total += f.hunks.length;
      for (const h of f.hunks) if (h.viewed) viewed++;
    } else {
      total++;
      if (f.viewed) viewed++;
    }
  }
  return { viewed, total };
}

/** The one progress label, with explicit units: a file without changes counts as one change (same as the server's progress). */
export function progressLabel(files: Files): string {
  const p = computeProgress(files);
  return `${p.viewed} of ${p.total} changes viewed`;
}

export interface ViewedSnapshot {
  files: Array<{ path: string; viewed: boolean; githubViewed: ApiFile["githubViewed"]; hunks: boolean[] }>;
  progress: ViewedProgress;
}

export function snapshot(state: Pick<ApiState, "files" | "progress">, paths: Iterable<string>): ViewedSnapshot {
  const want = new Set(paths);
  return {
    files: state.files.filter((f) => want.has(f.path)).map((f) => ({ path: f.path, viewed: f.viewed, githubViewed: f.githubViewed, hunks: f.hunks.map((h) => h.viewed) })),
    progress: { ...state.progress },
  };
}

export function restore(state: Pick<ApiState, "files" | "progress">, snap: ViewedSnapshot) {
  for (const s of snap.files) {
    const f = state.files.find((x) => x.path === s.path);
    if (!f) continue;
    f.viewed = s.viewed;
    f.githubViewed = s.githubViewed;
    f.hunks.forEach((h, i) => (h.viewed = s.hunks[i] ?? h.viewed));
  }
  state.progress = { ...snap.progress };
}

/** Optimistic update. Returns the paths of the files that changed. */
export function applyViewed(state: Pick<ApiState, "files" | "progress">, req: { fingerprints?: string[]; paths?: string[]; viewed: boolean }): string[] {
  const fps = new Set(req.fingerprints ?? []);
  const paths = new Set(req.paths ?? []);
  const touched: string[] = [];
  for (const f of state.files) {
    let hit = false;
    if (paths.has(f.path)) {
      for (const h of f.hunks) h.viewed = req.viewed;
      f.viewed = req.viewed;
      hit = true;
    } else {
      for (const h of f.hunks) if (fps.has(h.fingerprint)) {
        h.viewed = req.viewed;
        hit = true;
      }
      if (hit) f.viewed = f.hunks.every((h) => h.viewed);
    }
    if (hit) touched.push(f.path);
  }
  state.progress = computeProgress(state.files);
  return touched;
}

/** Merge the server's authoritative per-file results. */
export function mergeResults(state: Pick<ApiState, "files" | "progress">, files: ViewedFileResult[], progress: ViewedProgress) {
  for (const r of files) {
    const f = state.files.find((x) => x.path === r.path);
    if (!f) continue;
    f.viewed = r.viewed;
    f.githubViewed = r.githubViewed;
  }
  state.progress = progress;
}

export interface ChangeRef {
  fileIndex: number;
  hunkIndex: number;
}

/** Every change of a rendered page, GitHub file order (same as nav.changeList), with viewed flags. */
export function allChanges(files: Files): Array<ChangeRef & { viewed: boolean }> {
  const out: Array<ChangeRef & { viewed: boolean }> = [];
  files.forEach((f, fileIndex) => {
    if (!f.isPage || !f.url) return;
    for (const h of f.hunks) out.push({ fileIndex, hunkIndex: h.index, viewed: h.viewed });
  });
  return out;
}

/**
 * Next/previous change from `cursor` (wraps). Skips viewed changes unless `includeViewed`. `null` when there is no
 * candidate (e.g. everything is viewed). Works even when the cursor itself was just marked viewed.
 */
export function nextChange(
  files: Files,
  cursor: { path: string; hunkIndex: number } | null,
  dir: 1 | -1,
  includeViewed: boolean,
  pagePath?: string,
): ChangeRef | null {
  const list = allChanges(files);
  if (!list.length) return null;
  let at = cursor ? list.findIndex((c) => files[c.fileIndex].path === cursor.path && c.hunkIndex === cursor.hunkIndex) : -1;
  if (at < 0) {
    // no cursor: start from the first change of the current page, else from the edge
    const first = pagePath === undefined ? -1 : list.findIndex((c) => files[c.fileIndex].url && normalize(files[c.fileIndex].url!) === normalize(pagePath));
    if (first >= 0) at = dir === 1 ? first - 1 : first;
    else at = dir === 1 ? -1 : list.length;
  }
  for (let step = 1; step <= list.length; step++) {
    const i = (((at + dir * step) % list.length) + list.length) % list.length;
    const c = list[i]!;
    if (includeViewed || !c.viewed) return { fileIndex: c.fileIndex, hunkIndex: c.hunkIndex };
  }
  return null;
}

const normalize = (p: string) => (p.endsWith("/") ? p : p + "/");

export const hunkOf = (f: ApiFile, index: number): ApiHunk | undefined => f.hunks.find((h) => h.index === index);

/** Files with at least one unviewed unit (To review), and with at least one viewed unit (Viewed). */
export function bucketOf(f: ApiFile): { toReview: boolean; hasViewed: boolean } {
  if (!f.hunks.length) return { toReview: !f.viewed, hasViewed: f.viewed };
  const v = f.hunks.filter((h) => h.viewed).length;
  return { toReview: v < f.hunks.length, hasViewed: v > 0 };
}
