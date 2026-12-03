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
import { session } from "./storage.js";
import { computeProgress, mergeResults } from "./viewed-model.js";

const QUEUE_KEY = "pr-review:viewed-queue";
const ORD_KEY = "pr-review:viewed-ord";
/** Encoded bytes one keepalive body may take, and what all keepalive bodies of a page together may take (the browser shares 64 KiB). */
const KA_BODY = 16_000;
const KA_TOTAL = 60_000;

/** Ordering key for a new intent: grows with time and never goes backwards across page loads of this tab (kept in sessionStorage). */
function nextOrd(): number {
  let last = 0;
  try {
    last = Number(session().getItem(ORD_KEY)) || 0;
  } catch {
    /* none */
  }
  const o = Math.max(last + 1, Date.now());
  try {
    session().setItem(ORD_KEY, String(o));
  } catch {
    /* ordering then relies on the clock alone */
  }
  return o;
}

interface Queued {
  v: boolean;
  o: number;
}
interface QueueFile {
  v: 1;
  binding: string | null;
  head: string;
  items: Record<string, Queued>;
}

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
  private latest = new Map<Unit, { seq: number; viewed: boolean; ord: number }>();
  /** Units whose newest intent the server has confirmed (they stay in `confirmed` while a newer intent of another unit is still pending). */
  private acked = new Set<Unit>();
  /** Keepalive sends already made by this page (`unit:ord`), and their encoded bytes: the browser's budget is shared and not refilled. */
  private kaSent = new Set<string>();
  private kaBytes = 0;
  /** What the server is known to have per unit (captured before the first local flip). */
  private confirmed = new Map<Unit, boolean>();
  /** Intents not yet sent. */
  private pending = new Map<Unit, boolean>();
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
   * The page is going away (dispose, pagehide, navigation): TRY to send every intent the server has not confirmed, as keepalive requests.
   * This is best effort and never gives anything up: the durable queue (sessionStorage) keeps every intent until the server confirms it,
   * and the next page load (or a bfcache restore) replays what is left. Intents carry ordering keys, so a duplicate, or a request that
   * arrives out of order, is harmless on the server. Requests are limited by encoded size (KA_BODY each, KA_TOTAL together; the rest stays
   * queued) and are not sent when the write gate is closed or the page cannot send yet (bootstrap pending).
   */
  flush(): void {
    const s = this.getState();
    if (!s || this.blocked()) return;
    const todo: Array<[Unit, { viewed: boolean; ord: number }]> = [];
    for (const u of this.unconfirmed()) {
      const l = this.latest.get(u)!;
      if (!this.kaSent.has(`${u}:${l.ord}`)) todo.push([u, l]);
    }
    todo.sort((x, y) => x[1].ord - y[1].ord);
    for (const value of [true, false]) {
      const mine = todo.filter(([, l]) => l.viewed === value);
      let i = 0;
      while (i < mine.length) {
        // grow a body while the (generous) size estimate allows; at least one unit per body
        let n = 0;
        let est = 60;
        while (i + n < mine.length && (n === 0 || est + 2 * mine[i + n]![0].length + 40 < KA_BODY)) est += 2 * mine[i + n++]![0].length + 40;
        const slice = mine.slice(i, i + n);
        const body = this.build(s, slice.map(([u]) => u), value);
        const size = JSON.stringify(body).length;
        if (this.kaBytes + size > KA_TOTAL) return; // the rest stays queued for the next page
        if (!viewedKeepalive(body)) return; // cannot send now (e.g. bootstrap pending): everything stays queued
        this.kaBytes += size;
        for (const [u, l] of slice) this.kaSent.add(`${u}:${l.ord}`);
        i += n;
      }
    }
  }

  /**
   * The page came back from the back/forward cache: whatever was queued or in flight may or may not have been saved. Send every unconfirmed
   * intent again through the normal path (duplicates are harmless), so the outcome is observed: confirmed, or rolled back with the error.
   * Resolves when that is done; the caller then revalidates /state.
   */
  resync(): Promise<boolean> {
    this.kaSent.clear();
    this.kaBytes = 0;
    for (const u of this.unconfirmed()) {
      if (!this.pending.has(u)) this.pending.set(u, this.latest.get(u)!.viewed);
    }
    if (!this.pending.size) return Promise.resolve(true);
    return new Promise<boolean>((res) => {
      this.waiters.push(res);
      void this.pump();
    });
  }

  /**
   * Called with a freshly loaded state: replay the intents a previous page left in the durable queue. They are applied optimistically and
   * sent through the normal path with their ORIGINAL ordering keys. A queue made for another review or another head is dropped, never
   * re-targeted: for a moved head the existing "PR updated" notice is shown.
   */
  resume(s: ApiState): Promise<"none" | boolean> {
    const q = this.readQueue();
    if (!q) return Promise.resolve("none");
    this.clearQueue();
    if (q.binding !== (s.binding ?? null) || q.head !== s.pr.headRefOid) {
      if (q.binding === (s.binding ?? null)) this.onStale({ indexedHead: q.head, prHead: s.pr.headRefOid });
      else this.onError("Viewed changes from another review were not saved and were discarded.");
      return Promise.resolve(false);
    }
    let any = false;
    for (const [u, it] of Object.entries(q.items)) {
      const cur = this.value(s, u);
      if (cur === undefined || cur === it.v) continue; // gone from this PR, or the server already has it
      if (!this.confirmed.has(u)) this.confirmed.set(u, cur);
      this.setLocal(s, u, it.v);
      this.latest.set(u, { seq: ++this.seq, viewed: it.v, ord: it.o });
      this.acked.delete(u);
      this.pending.set(u, it.v);
      any = true;
    }
    if (!any) return Promise.resolve(true);
    this.refreshDerived(s);
    this.emit();
    return new Promise<boolean>((res) => {
      this.waiters.push(res);
      void this.pump();
    });
  }

  // ---- durable queue: the unconfirmed intents (latest per unit), until the server confirms them ----
  private readQueue(): QueueFile | null {
    try {
      const j = JSON.parse(session().getItem(QUEUE_KEY) ?? "null") as QueueFile | null;
      if (!j || j.v !== 1 || typeof j.head !== "string" || !j.items || typeof j.items !== "object") return null;
      const items: Record<string, Queued> = {};
      for (const [u, it] of Object.entries(j.items)) {
        if (/^[fp]:/.test(u) && typeof it?.v === "boolean" && Number.isSafeInteger(it.o) && it.o > 0) items[u] = { v: it.v, o: it.o };
      }
      return { v: 1, binding: typeof j.binding === "string" ? j.binding : null, head: j.head, items };
    } catch {
      return null;
    }
  }
  private clearQueue() {
    try {
      session().removeItem(QUEUE_KEY);
    } catch {
      /* ignore */
    }
  }
  private unconfirmed(): Unit[] {
    return [...this.confirmed.keys()].filter((u) => !this.acked.has(u) && this.latest.has(u));
  }
  private persist() {
    const s = this.getState();
    const items: Record<string, Queued> = {};
    for (const u of this.unconfirmed()) {
      const l = this.latest.get(u)!;
      items[u] = { v: l.viewed, o: l.ord };
    }
    if (!s || !Object.keys(items).length) return this.clearQueue();
    try {
      session().setItem(QUEUE_KEY, JSON.stringify({ v: 1, binding: s.binding ?? null, head: s.pr.headRefOid, items } satisfies QueueFile));
    } catch {
      /* quota: the in-memory queue still works */
    }
  }

  /**
   * A copy of `s` holding only what the server has confirmed: every unit with a flip that is queued or in flight is shown with the
   * value it had before. This is what may be cached for the next page; a toggle that is not saved yet must never look saved.
   */
  confirmedView(s: ApiState): ApiState {
    if (!this.confirmed.size) return s;
    const c = JSON.parse(JSON.stringify(s)) as ApiState;
    for (const [u, v] of this.confirmed) if (!this.acked.has(u)) this.setLocal(c, u, v);
    this.refreshDerived(c);
    return c;
  }

  private emit() {
    this.persist();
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
    const ord = nextOrd();
    for (const u of known) {
      if (!this.confirmed.has(u)) this.confirmed.set(u, this.value(s, u)!);
      this.setLocal(s, u, req.viewed);
      this.latest.set(u, { seq, viewed: req.viewed, ord });
      this.acked.delete(u);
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
    const ords: Record<string, number> = {};
    for (const f of s.files) {
      const mine = this.unitsOf(f).filter((u) => set.has(u));
      if (!mine.length) continue;
      const ordOf = (u: Unit) => this.latest.get(u)?.ord ?? 1;
      if (mine.length === this.unitsOf(f).length) {
        paths.push(f.path);
        ords[`p:${f.path}`] = Math.max(...mine.map(ordOf)); // the newest intent of the file's units
      } else {
        for (const u of mine) {
          fingerprints.push(u.slice(2));
          ords[u] = ordOf(u);
        }
      }
    }
    return { ...(paths.length ? { paths } : {}), ...(fingerprints.length ? { fingerprints } : {}), viewed, ords };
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
        this.persist();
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
    try {
      const r = await api.viewed(body);
      if (this.disposed) return true;
      for (const u of units) {
        this.confirmed.set(u, viewed);
        if ((this.latest.get(u)?.seq ?? 0) === seqs.get(u)) this.acked.add(u); // no newer intent: the server has this unit's newest word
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
