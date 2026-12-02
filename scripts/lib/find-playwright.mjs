// Locates a playwright package installed by `npx` (the npx cache), without a shell. Returns a path or "".
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export function findNpxPlaywright(home = homedir()) {
  const dirs = [path.join(home, ".npm", "_npx")];
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, "npm-cache", "_npx"));
  for (const dir of dirs) {
    let entries;
    try { entries = readdirSync(dir).sort(); } catch { continue; }
    for (const e of entries) {
      const p = path.join(dir, e, "node_modules", "playwright");
      if (existsSync(p)) return p;
    }
  }
  return "";
}
