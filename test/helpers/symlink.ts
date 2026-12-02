import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Directory symlink; a junction on Windows (no privilege needed). Targets must be directories. */
export function symlinkDir(target: string, link: string): void {
  fs.symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
}

function probe(): boolean {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "prr-symprobe-"));
  try {
    fs.mkdirSync(path.join(d, "t"));
    symlinkDir(path.join(d, "t"), path.join(d, "l"));
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EPERM") return false;
    throw e;
  } finally {
    fs.rmSync(d, { recursive: true, force: true });
  }
}

/** False only when the OS refuses to create links (EPERM); tests using links are then skipped, visibly. */
export const CAN_SYMLINK = probe();
export const NO_SYMLINK_REASON = "cannot create directory links here (EPERM)";

import { it } from "vitest";
if (!CAN_SYMLINK) console.warn(`SKIPPING symlink tests: ${NO_SYMLINK_REASON}`);
/** `it` for tests that need links: skipped (never silently passed) when links cannot be created. */
export const itLink = CAN_SYMLINK ? it : it.skip;
