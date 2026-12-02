import { lstatSync } from "node:fs";
import { join } from "node:path";

/**
 * A PR can plant `.astro` or `.astro/pr-review` as a symlink (tracked files, gitignore does not stop `git add -f`).
 * Returns a problem description, or null if both are absent or real directories. The plugin stays inert on a problem.
 */
export function unsafeRuntimeDir(root: string): string | null {
  for (const rel of [".astro", join(".astro", "pr-review")]) {
    try {
      if (lstatSync(join(root, rel)).isSymbolicLink()) return `${rel} is a symlink`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return `${rel} cannot be inspected (${(e as Error).message})`;
    }
  }
  return null;
}
