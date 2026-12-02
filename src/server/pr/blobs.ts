/**
 * Binary-safe access to the two sides of a PR file (T1.20): `head` = the PR head commit, `base` = the merge-base of the
 * PR base and head (what GitHub diffs against). Revisions are never taken from the request.
 */
import { posix } from "node:path";
import { MAX_BLOB_BYTES } from "../../shared/blob.js";
import { run as realRun, runBuffer as realRunBuffer } from "../exec.js";

export type BlobSide = "head" | "base";
export interface BlobReference {
  /** PR-head Markdown file that mentions the image. */
  path: string;
  line: number;
}
export interface BlobAccess {
  /** Size in bytes of `path` on that side; null when it does not exist there. */
  size(side: BlobSide, path: string): Promise<number | null>;
  /** Bytes of `path` on that side; null when missing. Callers check size() first. */
  read(side: BlobSide, path: string): Promise<Buffer | null>;
  /** PR-head .md/.mdx files that reference `path` (by relative path or basename). Bounded and cached by the caller. */
  references(path: string): Promise<BlobReference[]>;
}

const SHA = /^[0-9a-f]{40,64}$/i;
export const MAX_REFERENCES = 40;

export interface BlobAccessOptions {
  cwd?: string;
  headSha: string;
  /** Resolves the merge-base of PR base and head (cached by the factory). */
  mergeBase: () => Promise<string | null>;
  run?: typeof realRun;
  runBuffer?: typeof realRunBuffer;
}

export function createBlobAccess(o: BlobAccessOptions): BlobAccess {
  const run = o.run ?? realRun;
  const runBuffer = o.runBuffer ?? realRunBuffer;
  let baseP: Promise<string | null> | undefined;
  const sha = async (side: BlobSide): Promise<string | null> => {
    const s = side === "head" ? o.headSha : await (baseP ??= o.mergeBase().catch(() => null));
    return s && SHA.test(s) ? s : null; // only ever a full object id, never a name
  };
  const rev = async (side: BlobSide, path: string) => {
    const s = await sha(side);
    return s ? `${s}:${path}` : null;
  };
  return {
    async size(side, path) {
      const r = await rev(side, path);
      if (!r) return null;
      const out = await run("git", ["cat-file", "-s", r], { cwd: o.cwd });
      const n = out.code === 0 ? Number(out.stdout.trim()) : NaN;
      return Number.isFinite(n) ? n : null;
    },
    async read(side, path) {
      const r = await rev(side, path);
      if (!r) return null;
      const out = await runBuffer("git", ["show", r], { cwd: o.cwd, maxBytes: MAX_BLOB_BYTES + 1024 });
      return out.code === 0 ? out.stdout : null;
    },
    async references(path) {
      const name = posix.basename(path);
      const out = await run("git", ["grep", "-n", "-I", "-F", "--full-name", "--null", "-e", name, o.headSha, "--", "*.md", "*.mdx"], { cwd: o.cwd });
      if (out.code !== 0) return [];
      const hits: BlobReference[] = [];
      const prefix = `${o.headSha}:`;
      for (const raw of out.stdout.split("\n")) {
        if (!raw.startsWith(prefix)) continue;
        const nul = raw.indexOf("\0");
        if (nul < 0) continue;
        const file = raw.slice(prefix.length, nul);
        const m = /^(\d+)[:\0](.*)$/s.exec(raw.slice(nul + 1));
        if (!m) continue;
        if (!lineReferences(file, m[2]!, path)) continue;
        hits.push({ path: file, line: Number(m[1]) });
        if (hits.length >= MAX_REFERENCES) break;
      }
      return hits;
    },
  };
}

/**
 * Does `text` (a line of `mdFile`) point at the repo file `target`? A reference counts when its last segments equal the
 * target's, or when it resolves (relative to the Markdown file) to exactly the target.
 */
export function lineReferences(mdFile: string, text: string, target: string): boolean {
  const name = posix.basename(target);
  const re = /[^\s()"'`<>[\]{}=,;]*[^\s()"'`<>[\]{}=,;/]/g;
  for (const m of text.matchAll(re)) {
    let ref = m[0].split(/[?#]/)[0]!;
    if (!ref.endsWith(name)) continue;
    const before = ref.slice(0, ref.length - name.length);
    if (before && !before.endsWith("/")) continue; // `other-name.svg` is not `name.svg`
    ref = ref.replace(/^(https?:)?\/\/[^/]+/, "").replace(/^[~@]\//, "/");
    if (!before) return true; // bare basename (e.g. an `import … from "./x.svg"` stripped, or prose)
    const resolved = ref.startsWith("/") ? ref.slice(1) : posix.normalize(posix.join(posix.dirname(mdFile), ref));
    if (resolved === target || target.endsWith("/" + resolved.replace(/^\/+/, "")) || target === resolved) return true;
  }
  return false;
}
