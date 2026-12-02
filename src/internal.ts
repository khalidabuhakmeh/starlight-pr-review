/** Internal helpers shared by the entry and tests. Not part of the public API. */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";

/** Client sources ship as .ts under src/client; when running from dist/ they sit in ../src/client. */
export function clientEntry(name: string): string {
  const here = fileURLToPath(new URL(`./client/${name}`, import.meta.url));
  return existsSync(here) ? here : fileURLToPath(new URL(`../src/client/${name}`, import.meta.url));
}

/**
 * Nearest ancestor of `start` (inclusive) that marks a workspace root: a package.json with `workspaces`,
 * `pnpm-workspace.yaml` or `lerna.json`. Falls back to `start`. (Replaces vite's searchForWorkspaceRoot, which is not a declared dependency.)
 */
export function findWorkspaceRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, "pnpm-workspace.yaml")) || existsSync(join(dir, "lerna.json"))) return dir;
    try {
      if (JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))?.workspaces) return dir;
    } catch {
      /* no or unreadable package.json */
    }
    const up = dirname(dir);
    if (up === dir) return resolve(start);
    dir = up;
  }
}

export const TOOLBAR_APP_ID = "pr-review";

/**
 * Toolbar icon: a thumbs-up outline in the dev toolbar's own style (rendered 20×20, white via currentColor).
 * Path data from Lucide's "thumbs-up" icon (ISC License, https://lucide.dev).
 */
export const THUMBS_UP_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
  '<path d="M7 10v12"/>' +
  '<path d="M15 5.88 14 10h5.83a2 2 0 0 1 1.92 2.56l-2.33 8A2 2 0 0 1 17.5 22H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2.76a2 2 0 0 0 1.79-1.11L12 2a3.13 3.13 0 0 1 3 3.88Z"/>' +
  "</svg>";

/**
 * Per-process record of which instance owns the review UI for a project root. Cleared when the dev server closes
 * (and on restart), so config reloads start fresh.
 */
export interface Registration {
  yielding: boolean;
  /** Turns the registered instance off (used when a site registration arrives after a yielding one). */
  deactivate: () => void;
  moduleSource: () => string;
  /** The owning integration object; the entry is stale unless it is still in the config's integration list. */
  ref: AstroIntegration;
  toolbarAdded: boolean;
}
export const registrations = new Map<string, Registration>();
/** Test hook: forget all registrations. */
export function resetRegistrations(): void {
  registrations.clear();
}

export const CLIENT_ADAPTER_ID = "virtual:starlight-pr-review/client-adapter";

/**
 * Docs content directory relative to the git root, with a trailing slash. Starlight loads docs from `<srcDir>/content/docs`.
 * `gitRoot` defaults to `git rev-parse --show-toplevel` run in `root`; without a repository the directory is relative to `root`.
 */
export function computeContentPrefix(srcDir: string, root: string, gitRoot?: string): string {
  const real = (p: string) => {
    try {
      return realpathSync.native(p); // expands Windows 8.3 short names (RUNNER~1) so both sides compare equal
    } catch {
      return resolve(p);
    }
  };
  let top = gitRoot;
  if (top === undefined) {
    try {
      top = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      top = root;
    }
  }
  const rel = relative(real(top), real(resolve(srcDir, "content/docs"))).split("\\").join("/");
  return rel ? `${rel}/` : "";
}

/**
 * On Windows, a project reached through an 8.3 short path (`C:\\Users\\RUNNER~1\\...`) differs from the long path Astro
 * resolves for Starlight's page route, so Astro does not recognise the route and skips injected page scripts (no review UI).
 * Returns a warning when `root` is such a path, else undefined. `native` is injectable for tests.
 */
export function shortPathWarning(root: string, platform: string = process.platform, native: (p: string) => string = realpathSync.native): string | undefined {
  if (platform !== "win32") return undefined;
  let long: string;
  try {
    long = native(root);
  } catch {
    return undefined;
  }
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (norm(long) === norm(root)) return undefined;
  return `the project path ${root} is a Windows 8.3 short path; Astro will not inject the review UI. Run from the long path: ${long}`;
}

/** Vite wants forward slashes in absolute import specifiers (`C:/x/y.ts`); a no-op on POSIX. */
export function viteFsPath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** Source of the virtual module that hands the site's client adapter and theme to the page. */
export function clientAdapterModuleSource(clientPath: string | undefined, theme: unknown): string {
  return (
    (clientPath ? `import site from ${JSON.stringify(clientPath)};\n` : "const site = {};\n") +
    `export const theme = ${JSON.stringify(theme)};\nexport default site;\n`
  );
}

