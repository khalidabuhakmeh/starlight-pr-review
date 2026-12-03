import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Process spawns are slow on Windows (roughly 100-300 ms per `git` call), so fixture repositories are built with
 * two spawns in total (`git init` and one `git fast-import`) instead of an init/add/commit/checkout/rev-parse chain.
 */
export interface FxCommit {
  /** Name used to refer to this commit's id in `repo.sha()`. */
  id: string;
  /** Branch this commit is added to (created on first use). */
  branch: string;
  /** Parent commit `id`; omit for the first commit of a branch, or to continue the branch tip. */
  from?: string;
  message?: string;
  /** Path -> content. */
  files?: Record<string, string | Buffer>;
  deletes?: string[];
}

export interface FxRepo {
  dir: string;
  sha(id: string): string;
}

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

export function buildRepo(prefix: string, commits: FxCommit[], opts: { mkdirs?: string[] } = {}): FxRepo {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  execFileSync("git", ["init", "-q", "-b", commits[0]?.branch ?? "main"], { cwd: dir, env: GIT_ENV });
  for (const d of opts.mkdirs ?? []) mkdirSync(join(dir, d), { recursive: true });
  const marks = new Map<string, number>();
  const tips = new Map<string, string>();
  const out: Buffer[] = [];
  const data = (b: Buffer | string) => {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b);
    out.push(Buffer.from(`data ${buf.length}\n`), buf, Buffer.from("\n"));
  };
  commits.forEach((c, i) => {
    marks.set(c.id, i + 1);
    out.push(Buffer.from(`commit refs/heads/${c.branch}\nmark :${i + 1}\ncommitter t <t@t> ${1_700_000_000 + i} +0000\n`));
    data(c.message ?? c.id);
    const from = c.from ?? tips.get(c.branch);
    if (from) out.push(Buffer.from(`from :${marks.get(from)}\n`));
    for (const p of c.deletes ?? []) out.push(Buffer.from(`D ${p}\n`));
    for (const [p, content] of Object.entries(c.files ?? {})) {
      out.push(Buffer.from(`M 100644 inline ${p}\n`));
      data(content);
    }
    tips.set(c.branch, c.id);
  });
  const marksFile = join(dir, ".git", "fx-marks");
  execFileSync("git", ["fast-import", "--quiet", `--export-marks=${marksFile}`], { cwd: dir, env: GIT_ENV, input: Buffer.concat(out) });
  const byMark = new Map(readFileSync(marksFile, "utf8").trim().split(/\r?\n/).map((l) => { const [m, s] = l.split(" "); return [Number(m!.slice(1)), s!] as const; }));
  return {
    dir,
    sha: (id) => {
      const m = marks.get(id);
      const s = m === undefined ? undefined : byMark.get(m);
      if (!s) throw new Error(`unknown fixture commit ${id}`);
      return s;
    },
  };
}
