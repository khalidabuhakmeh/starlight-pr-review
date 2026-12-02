// Filesystem helpers for writing into an untrusted checkout. A PR can commit any path as a symlink, so every
// write or delete lstat()s each component inside the clone first and refuses links instead of following them.
import fs from "node:fs";
import path from "node:path";

const lstat = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null; throw e; } };

/** Throws if `rel` (inside `clone`) or any parent between them is a symlink (or a Windows junction). */
export function assertNoSymlink(clone, rel) {
  const parts = path.normalize(rel).split(path.sep).filter(Boolean);
  if (parts.includes("..") || path.isAbsolute(rel)) throw new Error(`refusing path outside the checkout: ${rel}`);
  let cur = clone;
  for (const part of parts) {
    cur = path.join(cur, part);
    const st = lstat(cur);
    if (!st) return;
    if (st.isSymbolicLink()) throw new Error(`refusing to write: ${path.relative(clone, cur)} in the checkout is a symlink (a PR can plant links to files outside it)`);
  }
}

/** Create `rel` as a fresh regular file: replaces an existing regular file, never follows a link. */
export function writeFresh(clone, rel, data) {
  assertNoSymlink(clone, rel);
  const abs = path.join(clone, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  assertNoSymlink(clone, rel);
  const st = lstat(abs);
  if (st) {
    if (!st.isFile()) throw new Error(`refusing to replace ${rel}: not a regular file`);
    fs.unlinkSync(abs);
  }
  const fd = fs.openSync(abs, "wx", 0o644);
  try { fs.writeSync(fd, data); } finally { fs.closeSync(fd); }
}

/** Append a line to a file unless present, refusing links. */
export function appendLineOnce(clone, rel, line) {
  assertNoSymlink(clone, rel);
  const abs = path.join(clone, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  assertNoSymlink(clone, rel);
  const cur = lstat(abs) ? fs.readFileSync(abs, "utf8") : "";
  if (cur.split(/\r?\n/).includes(line)) return;
  writeFresh(clone, rel, `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}${line}\n`);
}

/** Remove `rel`: a symlink is removed itself (never followed); parents must not be links. */
export function removeSafe(clone, rel) {
  const parent = path.dirname(path.normalize(rel));
  if (parent !== ".") assertNoSymlink(clone, parent);
  const abs = path.join(clone, rel);
  const st = lstat(abs);
  if (!st) return;
  if (st.isSymbolicLink()) fs.unlinkSync(abs); // junctions also unlink as links
  else fs.rmSync(abs, { recursive: true, force: true }); // rmSync does not traverse links inside
}
