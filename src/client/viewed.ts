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
  const now = Date.now();
  // Monotonic within the tab. Only when the clock has visibly gone BACK (the stored key is more than 5 s ahead) is the key taken from the clock
  // again, lower than the previous one: the server (same machine, same clock) recognises a stored key that far ahead as stale and discards it,
  // so this later intent is applied, not ignored. Smaller rollbacks keep growing from `last`, which the server accepts (limit: now + 60 s).
  const o = last > now + 5_000 ? now : Math.max(last + 1, now);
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
interface QueueGroup {
  binding: string | null;
  head: string;
  items: Record<string, Queued>;
}
/** One file per tab, shared by every page of it; one group per (binding, head). Pages merge into it, they never replace it. */
interface QueueFile {
  v: 2;
  groups: QueueGroup[];
}
const utf8 = new TextEncoder();
const bytesOf = (o: unknown) => utf8.encode(JSON.stringify(o)).length;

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
  /** Called when the server did NOT apply a toggle because a newer intent for the same change was already applied (the toggle did not stick). */
  onSuperseded: (paths: string[]) => void = () => {};

  private seq = 0;
  /** Newest local intent per unit. */
  private latest = new Map<Unit, { seq: number; viewed: boolean; ord: number }>();
  /** Units whose newest intent the server has confirmed (they stay in `confirmed` while a newer intent of another unit is still pending). */
  private acked = new Set<Unit>();
  /** Every ordering key this page has created: its own entries in the shared queue may be replaced by its newer intent even when that key is lower (clock rollback). */
  private myOrds = new Set<number>();
  /** Newest key per unit this page has settled with the server (confirmed, or rolled back): what it may remove from the shared queue. */
  private settled = new Map<Unit, number>();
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
        // The largest slice whose REAL encoded body (UTF-8 bytes) fits one keepalive body. An entry that cannot fit a body alone is never
        // sent by keepalive: it stays queued, unmarked, for the next page's normal replay.
        const fits = (n: number) => bytesOf(this.build(s, mine.slice(i, i + n).map(([u]) => u), value)) <= KA_BODY;
        let lo = 0;
        let hi = Math.min(mine.length - i, 500);
        while (lo < hi) {
          const mid = Math.ceil((lo + hi) / 2);
          if (fits(mid)) lo = mid;
          else hi = mid - 1;
        }
        const n = lo;
        if (n === 0) {
          i++;
          continue;
        }
        const slice = mine.slice(i, i + n);
        const body = this.build(s, slice.map(([u]) => u), value);
        const size = bytesOf(body);
        i += n;
        if (this.kaBytes + size > KA_TOTAL) return; // the page-wide budget is used up: the rest stays queued for the next page
        const marks = slice.map(([u, l]) => `${u}:${l.ord}`);
        let ok = false;
        try {
          // a rejected send (now or later) unmarks these intents again so a later flush or replay retries them
          ok = viewedKeepalive(body, () => {
            marks.forEach((m) => this.kaSent.delete(m));
            this.kaBytes = Math.max(0, this.kaBytes - size);
          });
        } catch {
          ok = false;
        }
        if (!ok) return; // cannot send now (e.g. bootstrap pending): everything stays queued
        this.kaBytes += size;
        marks.forEach((m) => this.kaSent.add(m));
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
    const file = this.readQueue();
    const binding = s.binding ?? null;
    // A group for the same review but another head can never be applied (the server answers 409): drop it, with the existing notice.
    // A group for another review stays as it is: the page that owns it handles it; nothing of it is sent from here.
    const stale = file.groups.filter((g) => g.binding === binding && g.head !== (s.pr?.headRefOid ?? ""));
    if (stale.length) {
      file.groups = file.groups.filter((g) => !stale.includes(g));
      this.writeQueue(file);
      this.onStale({ indexedHead: stale[0]!.head, prHead: (s.pr?.headRefOid ?? "") });
    }
    const q = file.groups.find((g) => g.binding === binding && g.head === (s.pr?.headRefOid ?? ""));
    if (!q || !Object.keys(q.items).length) return Promise.resolve(stale.length ? false : "none");
    let any = false;
    for (const [u, it] of Object.entries(q.items)) {
      const cur = this.value(s, u);
      if (cur === undefined || cur === it.v) {
        this.settled.set(u, Math.max(this.settled.get(u) ?? 0, it.o)); // gone from this PR, or the server already has it: nothing to replay
        continue;
      }
      if (!this.confirmed.has(u)) this.confirmed.set(u, cur);
      this.setLocal(s, u, it.v);
      this.latest.set(u, { seq: ++this.seq, viewed: it.v, ord: it.o });
      this.acked.delete(u);
      this.pending.set(u, it.v);
      any = true;
    }
    if (!any) {
      this.persist();
      return Promise.resolve(true);
    }
    this.refreshDerived(s);
    this.emit();
    return new Promise<boolean>((res) => {
      this.waiters.push(res);
      void this.pump();
    });
  }

  // ---- durable queue: the unconfirmed intents (latest per unit), until the server confirms them ----
  private readQueue(): QueueFile {
    const empty: QueueFile = { v: 2, groups: [] };
    try {
      const j = JSON.parse(session().getItem(QUEUE_KEY) ?? "null") as QueueFile | null;
      if (!j || j.v !== 2 || !Array.isArray(j.groups)) return empty;
      const groups: QueueGroup[] = [];
      for (const g of j.groups) {
        if (typeof g?.head !== "string" || !g.items || typeof g.items !== "object") continue;
        const items: Record<string, Queued> = {};
        for (const [u, it] of Object.entries(g.items)) {
          if (/^[fp]:/.test(u) && typeof it?.v === "boolean" && Number.isSafeInteger(it.o) && it.o > 0) items[u] = { v: it.v, o: it.o };
        }
        groups.push({ binding: typeof g.binding === "string" ? g.binding : null, head: g.head, items });
      }
      return { v: 2, groups };
    } catch {
      return empty;
    }
  }
  private writeQueue(f: QueueFile) {
    try {
      const groups = f.groups.filter((g) => Object.keys(g.items).length);
      if (groups.length) session().setItem(QUEUE_KEY, JSON.stringify({ v: 2, groups } satisfies QueueFile));
      else session().removeItem(QUEUE_KEY);
    } catch {
      /* quota: the in-memory queue still works */
    }
  }
  private unconfirmed(): Unit[] {
    return [...this.confirmed.keys()].filter((u) => !this.acked.has(u) && this.latest.has(u));
  }
  private settle(u: Unit, ord: number | undefined) {
    if (ord) this.settled.set(u, Math.max(this.settled.get(u) ?? 0, ord));
  }
  /**
   * Read-merge-write: other pages of this tab share the file (a bfcached page may persist after a later page queued something), so this page
   * only ever (a) raises an entry to its own newer key and (b) removes an entry it has itself settled with the server at a key >= the stored
   * one. Entries it did not create or settle, and groups of other reviews or heads, are left exactly as they are.
   */
  private persist() {
    const s = this.getState();
    if (!s) return;
    const file = this.readQueue();
    const binding = s.binding ?? null;
    let g = file.groups.find((x) => x.binding === binding && x.head === (s.pr?.headRefOid ?? ""));
    if (!g) file.groups.push((g = { binding, head: (s.pr?.headRefOid ?? ""), items: {} }));
    for (const [u, o] of this.settled) if (g.items[u] && (g.items[u]!.o <= o || this.myOrds.has(g.items[u]!.o))) delete g.items[u];
    for (const u of this.unconfirmed()) {
      const l = this.latest.get(u)!;
      const cur = g.items[u];
      if (!cur || cur.o < l.ord || this.myOrds.has(cur.o)) g.items[u] = { v: l.viewed, o: l.ord };
    }
    this.writeQueue(file);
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
  private pathOf(s: ApiState, u: Unit): string {
    if (u.startsWith("p:")) return u.slice(2);
    const fp = u.slice(2);
    return s.files.find((f) => f.hunks.some((h) => h.fingerprint === fp))?.path ?? "";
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
    this.myOrds.add(ord);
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
        this.settle(u, this.latest.get(u)?.ord);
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
    const sentOrd = new Map(units.map((u) => [u, this.latest.get(u)?.ord ?? 0] as const));
    try {
      const r = await api.viewed(body);
      if (this.disposed) return true;
      // `superseded` is NOT a confirmation: the server ignored the intent because a newer one was already applied. A unit with no newer
      // local intent is dropped from the queue (never re-sent) and the page is told to show the server's real state.
      const lostPaths = new Set(r.files.filter((f) => f.superseded).map((f) => f.path));
      const lost = units.filter((u) => lostPaths.has(this.pathOf(s, u)) && (this.latest.get(u)?.seq ?? 0) === seqs.get(u));
      for (const u of units) {
        this.settle(u, sentOrd.get(u));
        if (lost.includes(u)) {
          this.confirmed.delete(u);
          this.latest.delete(u);
          this.acked.delete(u);
          continue;
        }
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
      if (lost.length) {
        this.onSuperseded([...new Set(lost.map((u) => this.pathOf(s, u)))]);
        return false;
      }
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
