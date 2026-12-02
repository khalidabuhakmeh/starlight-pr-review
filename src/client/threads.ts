/** Teammates' review threads: lazy load after /state, reply (a draft in the pending review) and resolve (immediate). */
import type { ApiReviewThread, ApiState, ThreadsResponse } from "../shared/api.js";
import { api, type ApiError } from "./api.js";
import type { DraftStore } from "./drafts.js";

export type ThreadsStatus = "idle" | "loading" | "ready" | "error";

export class ThreadStore {
  status: ThreadsStatus = "idle";
  data?: ThreadsResponse;
  error?: string;
  private subs = new Set<() => void>();
  private disposed = false;
  private inflight?: Promise<void>;

  constructor(
    private drafts: DraftStore,
    private blocked: () => string | null,
  ) {}

  subscribe(fn: () => void) {
    if (this.disposed) return () => {};
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }
  dispose() {
    this.disposed = true;
    this.subs.clear();
  }
  private emit() {
    if (!this.disposed) this.subs.forEach((f) => f());
  }

  /** Load (or reload) in the background. Reading threads is always allowed, even while the drawer is read-only. */
  load(refresh = false): Promise<void> {
    if (this.inflight) return this.inflight;
    if (this.status === "idle" || refresh || this.status === "error") this.status = "loading";
    this.emit();
    this.inflight = Promise.resolve()
      .then(() => api.threads(refresh))
      .then((d) => {
        if (this.disposed) return;
        this.data = d;
        this.status = "ready";
        this.error = undefined;
      })
      .catch((e: ApiError) => {
        if (this.disposed) return;
        this.status = "error";
        this.error = e.error ?? String(e);
      })
      .finally(() => {
        this.inflight = undefined;
        this.emit();
      });
    return this.inflight;
  }

  threads(): ApiReviewThread[] {
    return this.data?.threads ?? [];
  }
  unresolved(): number {
    return this.threads().filter((t) => !t.isResolved).length;
  }

  /** The viewer's pending reply drafts for a thread. */
  repliesFor(threadId: string) {
    return this.drafts.list().filter((d) => d.kind === "reply" && d.threadId === threadId);
  }

  /** Add a reply to the pending review. Throws {status,error} (also while writes are blocked). */
  async reply(threadId: string, body: string): Promise<void> {
    const why = this.blocked();
    if (why) throw { status: 0, error: why } satisfies ApiError;
    const r = await api.threadReply(threadId, body);
    if (this.disposed) return;
    this.drafts.add(r.draft);
    this.emit();
  }

  /** Delete one of the viewer's pending replies (through the same write gate). */
  async removeReply(draftId: string): Promise<void> {
    const why = this.blocked();
    if (why) throw { status: 0, error: why } satisfies ApiError;
    await this.drafts.remove(draftId);
    this.emit();
  }

  // ---- resolve: optimistic, serialized per thread, latest intent wins ----
  private seq = 0;
  private latest = new Map<string, number>();
  private confirmed = new Map<string, boolean>();
  private pending = new Map<string, boolean>();
  private waiters = new Map<string, Array<{ ok(): void; fail(e: unknown): void }>>();
  private busy = new Set<string>();

  /**
   * Resolve / reopen. IMMEDIATE on GitHub, so the caller has confirmed with the reviewer. The new state shows at once;
   * a rejection restores the previous state (unless a newer intent has superseded this one) and rejects the returned
   * promise with GitHub's error. Requests for one thread never overlap, and a state the server already has is not re-sent.
   */
  resolve(threadId: string, resolved: boolean): Promise<void> {
    const why = this.blocked();
    if (why) return Promise.reject({ status: 0, error: why } satisfies ApiError);
    const t = this.data?.threads.find((x) => x.id === threadId);
    if (!t) return Promise.reject({ status: 404, error: "unknown thread" } satisfies ApiError);
    if (!this.confirmed.has(threadId)) this.confirmed.set(threadId, t.isResolved);
    t.isResolved = resolved;
    this.latest.set(threadId, ++this.seq);
    this.pending.set(threadId, resolved);
    this.emit();
    return new Promise<void>((ok, fail) => {
      (this.waiters.get(threadId) ?? this.waiters.set(threadId, []).get(threadId)!).push({ ok, fail });
      void this.pump(threadId);
    });
  }

  private async pump(id: string) {
    if (this.busy.has(id)) return;
    this.busy.add(id);
    try {
      while (this.pending.has(id) && !this.disposed) {
        const want = this.pending.get(id)!;
        this.pending.delete(id);
        const waiters = this.waiters.get(id) ?? [];
        this.waiters.set(id, []);
        if (this.confirmed.get(id) === want) {
          this.confirmed.delete(id);
          waiters.forEach((w) => w.ok()); // already what GitHub has: nothing to send
          continue;
        }
        // the gate is checked again right before every request: it may have closed since the intent was queued
        const why = this.blocked();
        if (why) {
          const t = this.data?.threads.find((x) => x.id === id);
          if (t) t.isResolved = this.confirmed.get(id) ?? !want;
          this.confirmed.delete(id);
          this.pending.delete(id);
          const rest = this.waiters.get(id) ?? [];
          this.waiters.set(id, []);
          this.emit();
          const err = { status: 0, error: why } satisfies ApiError;
          [...waiters, ...rest].forEach((w) => w.fail(err));
          continue;
        }
        const mySeq = this.latest.get(id);
        try {
          await api.threadResolve(id, want); // `changed: false` is fine: the requested state is what it already was
          this.confirmed.set(id, want);
          if (!this.pending.has(id)) this.confirmed.delete(id);
          waiters.forEach((w) => w.ok());
        } catch (e) {
          const t = this.data?.threads.find((x) => x.id === id);
          // roll back only if nothing newer was asked for in the meantime
          if (t && this.latest.get(id) === mySeq && !this.pending.has(id)) {
            t.isResolved = this.confirmed.get(id) ?? !want;
            this.confirmed.delete(id);
            this.emit();
          }
          waiters.forEach((w) => w.fail(e));
        }
      }
    } finally {
      this.busy.delete(id);
      if (this.pending.has(id) && !this.disposed) void this.pump(id);
    }
  }
}

export type { ApiState };
