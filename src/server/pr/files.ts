import type { PrFile, RepoRef } from "../../shared/types.js";
import { run as realRun } from "../exec.js";
import type { Transport } from "../github/transport.js";

export interface LoadFilesOptions {
  transport: Transport;
  repo: RepoRef;
  pr: number;
  headSha: string;
  baseRef: string;
  cwd?: string;
  run?: typeof realRun;
  perPage?: number;
}

/** Paginated GET /pulls/{n}/files in GitHub's order. Missing `patch` falls back to `git diff <merge-base>...<head>`. */
export async function loadFiles(o: LoadFilesOptions): Promise<PrFile[]> {
  const perPage = o.perPage ?? 100;
  const out: PrFile[] = [];
  for (let page = 1; page <= 30; page++) {
    const res = await o.transport.rest<any[]>("GET", `/repos/${o.repo.owner}/${o.repo.name}/pulls/${o.pr}/files?per_page=${perPage}&page=${page}`);
    if (res.status !== 200 || !Array.isArray(res.body)) throw new Error(`listing PR files failed (HTTP ${res.status})`);
    for (const f of res.body) {
      out.push({
        filename: f.filename,
        status: f.status,
        previous_filename: f.previous_filename ?? undefined,
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        patch: typeof f.patch === "string" && f.patch.length ? f.patch : undefined,
        patchSource: typeof f.patch === "string" && f.patch.length ? "api" : "none",
      });
    }
    if (res.body.length < perPage) break;
  }
  await fillMissingPatches(out, o);
  return out;
}

async function fillMissingPatches(files: PrFile[], o: LoadFilesOptions): Promise<void> {
  const missing = files.filter((f) => !f.patch && f.additions + f.deletions > 0);
  if (!missing.length) return;
  const run = o.run ?? realRun;
  let base: string | null = null;
  for (const ref of [`origin/${o.baseRef}`, o.baseRef]) {
    const r = await run("git", ["merge-base", ref, o.headSha], { cwd: o.cwd });
    if (r.code === 0 && r.stdout.trim()) {
      base = r.stdout.trim();
      break;
    }
  }
  if (!base) return; // stay patch-less: the server will downgrade these to FILE comments
  for (const f of missing) {
    const paths = f.previous_filename ? [f.previous_filename, f.filename] : [f.filename];
    const r = await run("git", ["diff", `${base}...${o.headSha}`, "--", ...paths], { cwd: o.cwd });
    if (r.code !== 0) continue;
    const at = r.stdout.indexOf("\n@@");
    const start = r.stdout.startsWith("@@") ? 0 : at >= 0 ? at + 1 : -1;
    if (start < 0) continue; // binary or empty
    f.patch = r.stdout.slice(start);
    f.patchSource = "git";
  }
}
