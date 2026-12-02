/**
 * Viewed-state store: optimistic local flip, then POST /viewed.
 *
 * Requests are SERIALIZED and COALESCED so overlapping toggles can never overwrite each other:
 *  - every toggle is applied locally at once and recorded as the latest *intent* of each unit (a change, or a file
 *    that has no changes) with a sequence number; the newest intent always wins;
 *  - one request is in flight at a time; intents made meanwhile wait in `pending` (re-toggling a unit simply overwrites
 *    its pending value, and values equal to what the server already has are never sent);
 *  - a failed request rolls back only its own units, and only those no newer intent has touched since;
 *  - the server's `files`/`progress` are applied only when nothing newer is pending, i.e. when they are the newest word.
 */
import type { ApiFile, ApiState } from "../shared/api.js";
import { api, viewedKeepalive, type ApiError } from "./api.js";
import { registerViewedFlush } from "./viewed-flush.js";
import { computeProgress, mergeResults } from "./viewed-model.js";

type Unit = string; // "f:<fingerprint>" for a change, "p:<path>" for a file without changes
const unitOf = (fp: string): Unit => `f:${fp}`;
const pathUnit = (p: string): Unit => `p:${p}`;

export class ViewedStore {
  private subs = new Set<() => void>();
  /** Last GitHub sync error per file (local state is kept). */
  readonly syncErrors = new Map<string, string>();
  private disposed = false;
  /** Called with a message when a request failed and its local flips were rolled back. */
  onError: (msg: string) => void = () => {};
  /** Called when the server says the PR moved on (409 reason "pr-updated"). */
  onStale: (d: { indexedHead?: string; prHead?: string }) => void = () => {};

  private seq = 0;
  /** Newest local intent per unit. */
  private latest = new Map<Unit, { seq: number; viewed: boolean }>();
  /** What the server is known to have per unit (captured before the first local flip). */
  private confirmed = new Map<Unit, boolean>();
  /** Intents not yet sent. */
  private pending = new Map<Unit, boolean>();
  /** What the request now in flight carries, per unit: the server will have this value by the time a flushed request arrives. */
  private inflight = new Map<Unit, boolean>();
  private waiters: Array<(ok: boolean) => void> = [];
  private pumping = false;
  /** Requests sent so far (observability for tests/diagnostics). */
  requests = 0;

  private unregister: () => void;

  constructor(
    private getState: () => ApiState | undefined,
    private blocked: () => string | null = () => null,
  ) {
    this.unregister = registerViewedFlush(() => this.flush());
  }

  subscribe(fn: () => void) {
    if (this.disposed) return () => {};
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }
  dispose() {
    this.flush();
    this.unregister();
    this.disposed = true;
    this.subs.clear();
    this.waiters.splice(0).forEach((r) => r(false));
  }
  /**
   * The page is going away (dispose, pagehide, navigation): send every queued-but-unsent toggle NOW as keepalive requests (marks, then
   * unmarks; a unit has one pending value, so they never conflict). They carry the page's binding; the server's mutex orders them after
   * the request already in flight, so the newest intent still wins. The request in flight is not touched. Nothing is sent when the
   * write gate is closed.
   */
  flush(): void {
    const s = this.getState();
    if (!s || !this.pending.size || this.blocked()) return;
    const batch = [...this.pending].filter(([u, v]) => (this.inflight.get(u) ?? this.confirmed.get(u)) !== v);
    this.pending.clear();
    for (const value of [true, false]) {
      const units = batch.filter(([, v]) => v === value).map(([u]) => u);
      if (!units.length) continue;
      const body = this.build(s, units, value);
      const CHUNK = 200; // keepalive bodies are limited to 64 KiB
      const paths = body.paths ?? [];
      const fps = body.fingerprints ?? [];
      for (let i = 0; i < paths.length; i += CHUNK) viewedKeepalive({ paths: paths.slice(i, i + CHUNK), viewed: value });
      for (let i = 0; i < fps.length; i += CHUNK) viewedKeepalive({ fingerprints: fps.slice(i, i + CHUNK), viewed: value });
      this.requests++;
    }
    this.waiters.splice(0).forEach((r) => r(false));
  }

  /**
   * A copy of `s` holding only what the server has confirmed: every unit with a flip that is queued or in flight is shown with the
   * value it had before. This is what may be cached for the next page; a toggle that is not saved yet must never look saved.
   */
  confirmedView(s: ApiState): ApiState {
    if (!this.confirmed.size) return s;
    const c = JSON.parse(JSON.stringify(s)) as ApiState;
    for (const [u, v] of this.confirmed) this.setLocal(c, u, v);
    this.refreshDerived(c);
    return c;
  }

  private emit() {
    this.subs.forEach((f) => f());
  }

  // ---- units ----
  private unitsOf(f: ApiFile): Unit[] {
    return f.hunks.length ? f.hunks.filter((h) => h.fingerprint).map((h) => unitOf(h.fingerprint)) : [pathUnit(f.path)];
  }
  private value(s: ApiState, u: Unit): boolean | undefined {
    if (u.startsWith("p:")) return s.files.find((f) => f.path === u.slice(2))?.viewed;
    const fp = u.slice(2);
    for (const f of s.files) for (const h of f.hunks) if (h.fingerprint === fp) return h.viewed;
    return undefined;
  }
  private setLocal(s: ApiState, u: Unit, v: boolean) {
    if (u.startsWith("p:")) {
      const f = s.files.find((x) => x.path === u.slice(2));
      if (f) f.viewed = v;
      return;
    }
    const fp = u.slice(2);
    for (const f of s.files) {
      for (const h of f.hunks) if (h.fingerprint === fp) h.viewed = v;
    }
  }
  private refreshDerived(s: ApiState) {
    for (const f of s.files) if (f.hunks.length) f.viewed = f.hunks.every((h) => h.viewed);
    s.progress = computeProgress(s.files);
  }

  /** Set the given changes (by fingerprint) and/or whole files (by path) to `viewed`. Resolves true when the server has it. */
  set(req: { fingerprints?: string[]; paths?: string[]; viewed: boolean }): Promise<boolean> {
    const s = this.getState();
    if (!s) return Promise.resolve(false);
    const why = this.blocked();
    if (why) {
      this.onError(why);
      return Promise.resolve(false);
    }
    const units = new Set<Unit>((req.fingerprints ?? []).map(unitOf));
    for (const p of req.paths ?? []) {
      const f = s.files.find((x) => x.path === p);
      if (f) this.unitsOf(f).forEach((u) => units.add(u));
    }
    const known = [...units].filter((u) => this.value(s, u) !== undefined);
    if (!known.length) return Promise.resolve(true);
    const seq = ++this.seq;
    for (const u of known) {
      if (!this.confirmed.has(u)) this.confirmed.set(u, this.value(s, u)!);
      this.setLocal(s, u, req.viewed);
      this.latest.set(u, { seq, viewed: req.viewed });
      this.pending.set(u, req.viewed);
    }
    this.refreshDerived(s);
    this.emit();
    return new Promise<boolean>((res) => {
      this.waiters.push(res);
      void this.pump();
    });
  }

  /** Build the requests for `units` (all with value `viewed`): whole files as `paths`, partial files as `fingerprints`. */
  private build(s: ApiState, units: Unit[], viewed: boolean) {
    const set = new Set(units);
    const paths: string[] = [];
    const fingerprints: string[] = [];
    for (const f of s.files) {
      const mine = this.unitsOf(f).filter((u) => set.has(u));
      if (!mine.length) continue;
      if (mine.length === this.unitsOf(f).length) paths.push(f.path);
      else fingerprints.push(...mine.map((u) => u.slice(2)));
    }
    return { ...(paths.length ? { paths } : {}), ...(fingerprints.length ? { fingerprints } : {}), viewed };
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.pending.size && !this.disposed) {
        const s = this.getState();
        if (!s) break;
        // take everything pending now; units whose value the server already has are not sent
        const batch = new Map(this.pending);
        this.pending.clear();
        const waiters = this.waiters.splice(0);
        const send = [...batch].filter(([u, v]) => this.confirmed.get(u) !== v);
        for (const [u, v] of batch) if (this.confirmed.get(u) === v && !send.some(([x]) => x === u)) this.confirmed.delete(u);
        let allOk = true;
        for (const value of [true, false]) {
          const units = send.filter(([, v]) => v === value).map(([u]) => u);
          if (!units.length) continue;
          const mine = new Map(units.map((u) => [u, this.latest.get(u)!.seq]));
          const ok = await this.request(s, units, value, mine);
          allOk &&= ok;
          if (this.disposed) break;
        }
        waiters.forEach((r) => r(allOk));
      }
    } finally {
      this.pumping = false;
      if (!this.disposed && this.pending.size) void this.pump();
      else this.waiters.splice(0).forEach((r) => r(true));
    }
  }

  /** Restore the server's value for units no newer intent has touched since the request was built (`force`: whatever is pending is being discarded). */
  private rollback(s: ApiState, units: Unit[], seqs: Map<Unit, number>, force = false) {
    let rolled = false;
    for (const u of units) {
      if (!force && ((this.latest.get(u)?.seq ?? 0) !== seqs.get(u) || this.pending.has(u))) continue;
      const was = this.confirmed.get(u);
      if (was !== undefined) {
        this.setLocal(s, u, was);
        this.confirmed.delete(u);
        this.latest.delete(u);
        rolled = true;
      }
    }
    if (rolled) {
      this.refreshDerived(s);
      this.emit();
    }
  }

  private async request(s: ApiState, units: Unit[], viewed: boolean, seqs: Map<Unit, number>): Promise<boolean> {
    // the gate is checked again right before every request: it may have closed since the intent was queued
    const why = this.blocked();
    if (why) {
      const all = new Map(seqs);
      for (const u of this.pending.keys()) all.set(u, this.latest.get(u)?.seq ?? 0);
      this.pending.clear();
      this.rollback(s, [...all.keys()], all, true);
      this.onError("Viewed changes weren't saved; the drawer is refreshing. " + why);
      return false;
    }
    this.requests++;
    const body = this.build(s, units, viewed);
    this.inflight = new Map(units.map((u) => [u, viewed]));
    try {
      const r = await api.viewed(body).finally(() => (this.inflight = new Map()));
      if (this.disposed) return true;
      for (const u of units) {
        this.confirmed.set(u, viewed);
      }
      for (const f of r.files) {
        if (f.syncError) this.syncErrors.set(f.path, f.syncError);
        else this.syncErrors.delete(f.path);
      }
      // newest word only: while newer intents are pending or in flight, local state is ahead of this response
      const newer = this.pending.size > 0 || [...seqs].some(([u, q]) => (this.latest.get(u)?.seq ?? q) > q);
      if (!newer) {
        mergeResults(s, r.files, r.progress);
        for (const u of units) this.confirmed.delete(u);
      }
      this.emit();
      return true;
    } catch (e) {
      if (this.disposed) return false;
      const er = e as ApiError;
      // roll back only the units no newer intent has touched since this request was built
      this.rollback(s, units, seqs);
      const d = er.details as { reason?: string; indexedHead?: string; prHead?: string } | undefined;
      if (er.status === 409 && d?.reason === "pr-updated") {
        this.pending.clear(); // writes are off now; nothing else is sent
        this.onStale({ indexedHead: d.indexedHead, prHead: d.prHead });
        return false;
      }
      this.onError(`Could not save viewed state: ${er.error ?? e}`);
      return false;
    }
  }
}
