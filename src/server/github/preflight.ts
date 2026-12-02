import { run as realRun } from "../exec.js";

export const GH_SETUP_MESSAGE = "Install the GitHub CLI (https://cli.github.com) and run `gh auth login`";

export interface GhCheck {
  ok: boolean;
  /** One clear sentence for the log and the UI; present when !ok. */
  message?: string;
}

/** `gh --version`, then `gh auth status --hostname <host>`. Never throws. */
export async function checkGh(host: string, run: typeof realRun = realRun, cwd?: string): Promise<GhCheck> {
  try {
    const v = await run("gh", ["--version"], { cwd, timeoutMs: 15_000 });
    if (v.code !== 0) return { ok: false, message: `GitHub CLI not found. ${GH_SETUP_MESSAGE}` };
    const a = await run("gh", ["auth", "status", "--hostname", host], { cwd, timeoutMs: 20_000 });
    if (a.code !== 0) return { ok: false, message: `GitHub CLI is not logged in to ${host}. ${GH_SETUP_MESSAGE}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, message: `GitHub CLI check failed (${(e as Error).message}). ${GH_SETUP_MESSAGE}` };
  }
}
