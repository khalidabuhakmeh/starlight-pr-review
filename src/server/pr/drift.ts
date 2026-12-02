import type { DriftStatus, RepoRef } from "../../shared/types.js";
import { HttpError } from "../errors.js";
import { run as realRun } from "../exec.js";
import type { Transport } from "../github/transport.js";

export interface DriftOptions {
  getLocalHead: () => Promise<string | null>;
  getPrHead: () => Promise<string | null>;
  intervalMs?: number;
  /** How old a status may be before a read path (GET /state) starts a background re-check. Default 30 000 ms. Writes never use this: they re-check synchronously. */
  maxAgeMs?: number;
  now?: () => Date;
}

/** Default age up to which the last drift status is good enough for reads. */
export const DEFAULT_STATUS_MAX_AGE_MS = 30_000;

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Minimal drift guard (D22/P1): local `git rev-parse HEAD` in the dev server's project root must equal the PR's
 * `headRefOid`. GitHub itself accepts any commit of the PR as commitOID (S-3), so we enforce it here.
 */
export class DriftGuard {
  private last: DriftStatus = { ok: false, localHead: null, prHead: null, checkedAt: null, error: "not checked yet" };
  private timer?: ReturnType<typeof setInterval>;
  private inflight?: Promise<DriftStatus>;
  constructor(private o: DriftOptions) {}

  status(): DriftStatus {
    return { ...this.last };
  }

  /** Re-read both heads. Any failure to determine either head means not ok (fail closed). */
  async check(): Promise<DriftStatus> {
    let localHead: string | null = null;
    let prHead: string | null = null;
    let error: string | undefined;
    try {
      [localHead, prHead] = await Promise.all([this.o.getLocalHead(), this.o.getPrHead()]);
    } catch (e) {
      error = (e as Error).message;
    }
    if (!error && (!localHead || !prHead)) error = !localHead ? "could not read local HEAD" : "could not read the PR head";
    this.last = {
      ok: !error && !!localHead && !!prHead && same(localHead, prHead),
      localHead,
      prHead,
      checkedAt: (this.o.now?.() ?? new Date()).toISOString(),
      ...(error ? { error } : {}),
    };
    return this.status();
  }

  /** One shared background check: concurrent callers wait for the same GitHub call. Only read paths and the poller use it; writes call check() themselves. */
  refresh(): Promise<DriftStatus> {
    return (this.inflight ??= this.check().finally(() => (this.inflight = undefined)));
  }

  /** Milliseconds since the last completed check, or Infinity before the first one. */
  ageMs(): number {
    const at = this.last.checkedAt ? Date.parse(this.last.checkedAt) : NaN;
    return Number.isNaN(at) ? Infinity : Math.max(0, (this.o.now?.() ?? new Date()).getTime() - at);
  }

  /**
   * For reads (GET /state): the last status when it is younger than `maxAgeMs`; a stale one is returned as it is while ONE background check
   * (shared by concurrent callers) refreshes it; only the very first call, with no status yet, waits for a check. Writes must not use this:
   * they re-check the heads themselves, synchronously, at write time.
   */
  async cached(maxAgeMs: number = this.o.maxAgeMs ?? DEFAULT_STATUS_MAX_AGE_MS): Promise<DriftStatus> {
    if (this.ageMs() <= maxAgeMs) return this.status();
    const p = this.refresh();
    if (this.last.checkedAt === null) return p; // nothing to show yet: wait for the first answer (the startup check is shared)
    void p.catch(() => {});
    return this.status();
  }

  /** Call on every new-draft request. Refreshes, then throws 409 on mismatch or when the draft targets another commit. */
  async assertCanCreate(draftCommitSha?: string): Promise<DriftStatus> {
    const s = await this.check();
    if (!s.ok) {
      throw new HttpError(409, s.error ? `Cannot verify the PR head: ${s.error}` : "Local checkout differs from the PR head. Run `gh pr checkout <n>` or `git pull --ff-only`, then reload.", s);
    }
    if (draftCommitSha !== undefined && !same(draftCommitSha, s.prHead!)) {
      throw new HttpError(409, "Draft commit is not the current PR head (stale draft)", { ...s, draftCommitSha });
    }
    return s;
  }

  /** Check now and every `intervalMs` (default 60 s). The timer never keeps the process alive. */
  start(): void {
    void this.refresh();
    this.stop();
    this.timer = setInterval(() => void this.refresh(), this.o.intervalMs ?? 60_000);
    this.timer.unref?.();
  }
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}

export function createDriftGuard(o: { root: string; repo: RepoRef; pr: number; transport: Transport; run?: typeof realRun; intervalMs?: number; maxAgeMs?: number }): DriftGuard {
  const run = o.run ?? realRun;
  return new DriftGuard({
    intervalMs: o.intervalMs,
    maxAgeMs: o.maxAgeMs,
    getLocalHead: async () => {
      const r = await run("git", ["rev-parse", "HEAD"], { cwd: o.root });
      return r.code === 0 ? r.stdout.trim() || null : null;
    },
    getPrHead: async () => {
      const r = await o.transport.rest<any>("GET", `/repos/${o.repo.owner}/${o.repo.name}/pulls/${o.pr}`);
      if (r.status !== 200) throw new Error(`HTTP ${r.status} reading the PR`);
      return r.body?.head?.sha ?? null;
    },
  });
}
