import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { StateFile } from "../shared/types.js";
import { confinePath } from "./exec.js";
import { createLogger, redactString, type Logger } from "./log.js";

export const STATE_VERSION = 1 as const;

export function emptyState(repo: string, pr: number): StateFile {
  return { version: STATE_VERSION, repo, pr, reviewId: null, drafts: [], viewed: {}, viewedChanges: {}, rounds: [], updatedAt: new Date().toISOString() };
}

function valid(s: any, repo: string, pr: number): s is StateFile {
  return (
    s && typeof s === "object" && s.version === STATE_VERSION && s.pr === pr && s.repo === repo &&
    Array.isArray(s.drafts) && Array.isArray(s.rounds) && s.viewed && typeof s.viewed === "object" &&
    s.drafts.every((d: any) => d && typeof d.draftId === "string" && typeof d.path === "string")
  );
}

/** `.astro/pr-review/<pr>/state.json`: atomic writes, in-process mutex, corrupt files backed up and reset. */
export class StateStore {
  private state: StateFile | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly file: string;
  private readonly log: Logger;

  constructor(private opts: { root?: string; repo: string; pr: number; logger?: Logger }) {
    this.file = confinePath(join(String(opts.pr), "state.json"), { root: opts.root });
    this.log = opts.logger ?? createLogger();
  }

  get path(): string {
    return this.file;
  }

  /** Load from disk (once). Corrupt/mismatched files are moved to state.json.corrupt-<ts> and reset. */
  load(): StateFile {
    if (this.state) return this.state;
    const { repo, pr } = this.opts;
    if (existsSync(this.file)) {
      try {
        const parsed = JSON.parse(readFileSync(this.file, "utf8"));
        if (!valid(parsed, repo, pr)) throw new Error("schema mismatch");
        // additive migration: state files written before T1.17 have no viewedChanges
        if (!parsed.viewedChanges || typeof parsed.viewedChanges !== "object" || Array.isArray(parsed.viewedChanges)) parsed.viewedChanges = {};
        this.state = parsed;
        return parsed;
      } catch (e) {
        const backup = `${this.file}.corrupt-${new Date().toISOString().replace(/[-:.]/g, "")}`;
        try {
          renameSync(this.file, backup);
        } catch {
          /* best effort */
        }
        this.log.warn(`state file unreadable (${redactString((e as Error).message)}); backed up to ${backup} and reset`);
      }
    }
    this.state = emptyState(repo, pr);
    return this.state;
  }

  /** Snapshot copy. */
  read(): StateFile {
    return structuredClone(this.load());
  }

  /** Serialised read-modify-write. The mutator may mutate the draft state in place or return a replacement. */
  update<T = void>(fn: (s: StateFile) => T | Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const s = this.load();
      const before = JSON.stringify(s);
      try {
        const out = await fn(s);
        s.updatedAt = new Date().toISOString();
        this.persist(s);
        return out;
      } catch (e) {
        this.state = JSON.parse(before); // roll back in-memory changes
        throw e;
      }
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private persist(s: StateFile): void {
    mkdirSync(dirname(this.file), { recursive: true });
    // The state must never contain the token: redact the serialised text as a last line of defence.
    const text = redactString(JSON.stringify(s, null, 2)) + "\n";
    const tmp = `${this.file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }
}
