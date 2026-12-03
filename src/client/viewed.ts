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
/** Encoded bytes one keepalive body may take, and what all keepalive bodies of a page together may take (the browser shares 64 KiB). */
const KA_BODY = 16_000;
const KA_TOTAL = 60_000;

/** A unique token for one intent. The server remembers the ids it applied, so a replay of the same intent is recognised, not re-applied. */
function newId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join("");
}

/** One unconfirmed intent: the value, the version/epoch it is based on (the version the server must have when it applies), and its id. */
interface Queued {
  v: boolean;
  base: number;
  epoch: number;
  id: string;
  /** The id of the request that was in flight for this unit when this intent was queued behind it (see ViewedCas.supersedes). */
  supersedes?: string[];
}
type Entry = { base: number; epoch: number; id: string; supersedes?: string[] };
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
  /** Called when the server did NOT apply a toggle because the change had been written since the version this page based it on (the toggle did not stick). */
  onConflict: (paths: string[]) => void = () => {};
  /** Called when it could not be established whether a toggle was saved (the answers kept getting lost): the page shows the server's state. */
  onUnsure: (paths: string[]) => void = () => {};

  private seq = 0;
  /** Newest local intent per unit. */
  private latest = new Map<Unit, { seq: number; viewed: boolean; id: string; base?: number; epoch?: number; supersedes?: string[] }>();
  /**
   * The version (and epoch) each unit's intents are based on, PINNED when the user acts on a unit with nothing unconfirmed, i.e. the state they
   * saw, and afterwards moved only by a response that confirms THIS page's own write (the version right after it). A fresh /state, a conflict
   * answer or any newer version never changes it, so a queued intent can never be rebased onto someone else's write: it conflicts visibly.
   */
  private known = new Map<Unit, { v: number; epoch: number | undefined }>();
  /** The request in flight, per unit: which intent it carries and the version it was based on. Per unit there is never more than one. */
  private inflight = new Map<Unit, { seq: number; base: number; id: string; supersedes?: string[] }>();
  /** Units whose newest intent must be sent even if it equals the value the server was last known to have (a replayed intent may be what cancels an earlier one still in flight). */
  private unsure = new Set<Unit>();
  /** Units whose newest intent the server has confirmed (they stay in `confirmed` while a newer intent of another unit is still pending). */
  private acked = new Set<Unit>();
  /** Every intent id this page created or replays: its entries in the shared queue are the ones it may replace or remove. */
  private myIds = new Set<string>();
  /** Keepalive sends already made by this page (`unit:id`), and their encoded bytes: the browser's budget is shared and not refilled. */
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
   * and the next page load (or a bfcache restore) replays what is left. Every intent carries the version it is based on and a unique id: the server
   * applies it only if that version is still current, and recognises a replay by its id, so duplicates and late arrivals never overwrite newer data. Requests are limited by encoded size (KA_BODY each, KA_TOTAL together; the rest stays
   * queued) and are not sent when the write gate is closed or the page cannot send yet (bootstrap pending).
   */
  flush(): void {
    const s = this.getState();
    if (!s || this.blocked()) return;
    const todo: Array<[Unit, { seq: number; viewed: boolean; id: string }]> = [];
    for (const u of this.unconfirmed()) {
      const l = this.latest.get(u)!;
      if (!this.kaSent.has(`${u}:${l.id}`)) todo.push([u, l]);
    }
    todo.sort((x, y) => x[1].seq - y[1].seq);
    for (const value of [true, false]) {
      const mine = todo.filter(([, l]) => l.viewed === value);
      let i = 0;
      while (i < mine.length) {
        // The largest slice whose REAL encoded body (UTF-8 bytes) fits one keepalive body. An entry that cannot fit a body alone is never
        // sent by keepalive: it stays queued, unmarked, for the next page's normal replay.
        const fits = (n: number) => bytesOf(this.build(s, mine.slice(i, i + n).map(([u]) => u), value, true)) <= KA_BODY;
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
        const body = this.build(s, slice.map(([u]) => u), value, true);
        const size = bytesOf(body);
        i += n;
        if (this.kaBytes + size > KA_TOTAL) return; // the page-wide budget is used up: the rest stays queued for the next page
        const marks = slice.map(([u, l]) => `${u}:${l.id}`);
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
   * sent through the normal path with their ORIGINAL base version, epoch and id (a stale base is a visible conflict, never an overwrite). A queue made for another review or another head is dropped, never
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
      // An entry is never discarded because the value already matches: it may be the correction that cancels an earlier request still on its
      // way. Only a change that no longer exists in this PR has nothing to replay. Sending it is safe: the server decides by version and id.
      if (cur === undefined) {
        this.myIds.add(it.id);
        continue;
      }
      if (!this.confirmed.has(u)) this.confirmed.set(u, cur);
      this.setLocal(s, u, it.v);
      this.latest.set(u, { seq: ++this.seq, viewed: it.v, id: it.id, ...(it.epoch ? { base: it.base, epoch: it.epoch, ...(it.supersedes ? { supersedes: it.supersedes } : {}) } : {}) });
      this.unsure.add(u);
      this.myIds.add(it.id);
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
          if (/^[fp]:/.test(u) && typeof it?.v === "boolean" && Number.isSafeInteger(it.base) && it.base >= 0 && Number.isSafeInteger(it.epoch) && it.epoch >= 0 && typeof it.id === "string" && it.id.length >= 8) {
            items[u] = { v: it.v, base: it.base, epoch: it.epoch, id: it.id, ...(Array.isArray(it.supersedes) && it.supersedes.length && it.supersedes.length <= 8 && it.supersedes.every((x: unknown) => typeof x === "string" && x.length >= 8) ? { supersedes: it.supersedes } : {}) };
          }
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
  private ver(s: ApiState, u: Unit): number {
    return this.known.get(u)?.v ?? s.viewedVersions?.[u] ?? 0;
  }
  /**
   * The compare-and-set data of a unit's newest intent. `base` is the version the server must have when it applies it: the one this page
   * last saw (updated by every response, so intents sent one after the other never conflict with each other). `predicted` (flush, durable
   * queue) is for an intent that waits behind a request in flight for the same unit: that request, if applied, raises the version by one.
   * null = the state carries no versions (mock mode): the request is unconditional.
   */
  private entry(s: ApiState, u: Unit, predicted = false): Entry | null {
    const l = this.latest.get(u);
    if (!l) return null;
    const epoch = l.epoch ?? this.known.get(u)?.epoch ?? s.viewedEpoch;
    if (epoch === undefined) return null;
    let base = l.base ?? this.ver(s, u);
    let supersedes = l.supersedes;
    if (predicted && l.base === undefined) {
      const f = this.inflight.get(u);
      if (f && f.seq !== l.seq) {
        base = f.base + 1; // the version after the request in flight applies...
        supersedes = [f.id, ...(f.supersedes ?? [])].slice(0, 8); // ...and if it (or what it superseded) never does, the server cancels it and expects one version less for each
      }
    }
    return { base, epoch, id: l.id, ...(supersedes ? { supersedes } : {}) };
  }
  /**
   * Read-merge-write: other pages of this tab share the file (a bfcached page may persist after a later page queued something), so this page
   * only removes entries IT created (ids it knows) and only writes entries for ITS unconfirmed intents. Another page's entry for the same
   * unit is kept when it is based on a newer version. Groups of other reviews or heads, and entries of other pages, are left as they are.
   */
  private persist() {
    if (this.disposed) return; // a page that is gone never writes the shared queue again: what it left is replayed (and removed) by the next page
    const s = this.getState();
    if (!s) return;
    const file = this.readQueue();
    const binding = s.binding ?? null;
    let g = file.groups.find((x) => x.binding === binding && x.head === (s.pr?.headRefOid ?? ""));
    if (!g) file.groups.push((g = { binding, head: s.pr?.headRefOid ?? "", items: {} }));
    for (const [u, it] of Object.entries(g.items)) if (this.myIds.has(it.id)) delete g.items[u];
    for (const u of this.unconfirmed()) {
      const l = this.latest.get(u)!;
      const e: Entry = this.entry(s, u, true) ?? { base: 0, epoch: 0, id: l.id };
      const cur = g.items[u];
      if (cur && cur.base > e.base) continue; // another page's entry for this unit is based on a newer version: keep it
      g.items[u] = { v: l.viewed, ...e };
    }
    this.writeQueue(file);
  }

  /**
   * After a fresh /state replaced what the page shows: put this page's unconfirmed intents back on top, so the page keeps showing what the
   * user did until the server has answered it (and then shows the server's word).
   */
  overlay(s: ApiState) {
    for (const u of this.unconfirmed()) this.setLocal(s, u, this.latest.get(u)!.viewed);
    this.refreshDerived(s);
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
    const id = newId();
    this.myIds.add(id);
    for (const u of known) {
      if (!this.confirmed.has(u) || !this.known.has(u)) this.known.set(u, { v: s.viewedVersions?.[u] ?? 0, epoch: s.viewedEpoch }); // what the user sees now
      if (!this.confirmed.has(u)) this.confirmed.set(u, this.value(s, u)!);
      this.setLocal(s, u, req.viewed);
      this.latest.set(u, { seq, viewed: req.viewed, id });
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

  /**
   * Build the request for `units` (all with value `viewed`): whole files as `paths`, partial files as `fingerprints`, plus the
   * compare-and-set entry of every unit (see ViewedRequest.cas). `predicted`: for keepalive sends, see `entry`.
   */
  private build(s: ApiState, units: Unit[], viewed: boolean, predicted = false, override?: Map<Unit, Entry>) {
    const set = new Set(units);
    const paths: string[] = [];
    const fingerprints: string[] = [];
    const cas: Record<string, Entry> = {};
    let versioned = true;
    const note = (u: Unit) => {
      const e = override?.get(u) ?? this.entry(s, u, predicted);
      if (e) cas[u] = e;
      else versioned = false;
    };
    for (const f of s.files) {
      const mine = this.unitsOf(f).filter((u) => set.has(u));
      if (!mine.length) continue;
      if (mine.length === this.unitsOf(f).length) {
        paths.push(f.path);
        mine.forEach(note);
      } else {
        for (const u of mine) {
          fingerprints.push(u.slice(2));
          note(u);
        }
      }
    }
    return { ...(paths.length ? { paths } : {}), ...(fingerprints.length ? { fingerprints } : {}), viewed, ...(versioned ? { cas } : {}) };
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
        // With versions every intent is sent: the server decides by version, so an intent that merely returns a unit to the value this page
        // last saw is either a harmless no-op or, when someone wrote in between, a visible conflict. Without versions (mock mode) a value the
        // server is known to have is not sent again.
        const send = [...batch].filter(([u, v]) => this.entry(s, u) !== null || this.confirmed.get(u) !== v || this.unsure.has(u));
        for (const [u] of send) this.unsure.delete(u);
        const seqAt = new Map(send.map(([u]) => [u, this.latest.get(u)?.seq ?? 0] as const)); // the intents this batch is about
        for (const [u, v] of batch) if (this.confirmed.get(u) === v && !send.some(([x]) => x === u)) this.confirmed.delete(u);
        this.persist();
        let allOk = true;
        for (const value of [true, false]) {
          // a unit whose intent was replaced while an earlier group was in flight is left to the newer intent (it is in `pending` again): sending
          // the old value under the new intent's id and base would be a different write than the one the user made
          const units = send.filter(([u, v]) => v === value && this.latest.get(u)?.seq === seqAt.get(u)).map(([u]) => u);
          if (!units.length) continue;
          const mine = new Map(units.map((u) => [u, seqAt.get(u)!] as const));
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

  /**
   * A request failed without an answer (network error, 5xx): it may or may not have been applied. Ask the server by INTENT ID, never by
   * comparing version numbers (a version that moved by one may be someone else's write):
   *  - applied: the write is ours: continue from the version the server reports;
   *  - not applied and the version is still the base: send the SAME intent again (same id, same base; the server applies it once);
   *  - anything else (cancelled, another version, another epoch): a visible conflict, never a silent rebase.
   * Returns null when the server cannot be asked: the caller then reports the failure as before.
   */
  private async resolveUnknown(s: ApiState, units: Unit[], viewed: boolean, seqs: Map<Unit, number>, entries: Map<Unit, Entry | null>, attempt: number): Promise<boolean | null> {
    if (units.some((u) => !entries.get(u))) return null;
    let st;
    try {
      st = await api.viewedStatus({ queries: units.map((u) => ({ unit: u, id: entries.get(u)!.id })) });
    } catch {
      return null;
    }
    if (!st || typeof st !== "object" || !st.units || this.disposed) return null;
    const retry: Unit[] = [];
    const lost: Unit[] = [];
    for (const u of units) {
      const q = st.units[u];
      const e = entries.get(u)!;
      if (!q || st.epoch !== e.epoch) lost.push(u);
      else if (q.state === "applied" && (q.appliedAt ?? q.version) === q.version) {
        // our write, and nothing was written after it: continue from the version right after it
        this.known.set(u, { v: q.version, epoch: st.epoch });
        s.viewedVersions = { ...(s.viewedVersions ?? {}), [u]: q.version };
        this.confirmed.set(u, viewed);
        if ((this.latest.get(u)?.seq ?? 0) === seqs.get(u)) this.acked.add(u);
      } else if (q.state === "unapplied" && (q.version === e.base || (e.supersedes && q.version < e.base && q.version >= e.base - e.supersedes.length))) {
        // not applied, and the unit is exactly where the request expected it: for an intent that supersedes an earlier request, that is the
        // version WITHOUT the earlier requests (the server decides exactly: it applies on base minus the number of them it has not applied, or answers a visible conflict)
        retry.push(u);
      }
      else lost.push(u);
    }
    let ok = true;
    if (retry.length) {
      ok = await this.request(s, retry, viewed, new Map(retry.map((u) => [u, seqs.get(u)!] as const)), new Map(retry.map((u) => [u, entries.get(u)!] as const)), attempt + 1);
    }
    // a lost unit with no newer local intent is dropped (never re-sent) and shown as it is on the server; one with a newer intent goes on
    // with it (that intent keeps its stale base, so it conflicts visibly instead of overwriting)
    const dropped = lost.filter((u) => (this.latest.get(u)?.seq ?? 0) === seqs.get(u));
    for (const u of lost) if (!dropped.includes(u)) this.unsure.add(u); // the newer intent must still be sent, so that its conflict is shown
    for (const u of dropped) {
      this.confirmed.delete(u);
      this.latest.delete(u);
      this.acked.delete(u);
    }
    this.emit();
    if (dropped.length) {
      this.onConflict([...new Set(dropped.map((u) => this.pathOf(s, u)))]);
      return false;
    }
    return ok;
  }

  /** Could not establish whether these were saved: a unit with no newer intent is dropped and the page shows the server's state; a newer intent is still sent. */
  private giveUp(s: ApiState, units: Unit[], seqs: Map<Unit, number>): boolean {
    const dropped: Unit[] = [];
    for (const u of units) {
      if ((this.latest.get(u)?.seq ?? 0) === seqs.get(u)) {
        this.confirmed.delete(u);
        this.latest.delete(u);
        this.acked.delete(u);
        dropped.push(u);
      } else this.unsure.add(u);
    }
    this.emit();
    if (dropped.length) this.onUnsure([...new Set(dropped.map((u) => this.pathOf(s, u)))]);
    return dropped.length === 0;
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

  private async request(s: ApiState, units: Unit[], viewed: boolean, seqs: Map<Unit, number>, override?: Map<Unit, Entry>, attempt = 0): Promise<boolean> {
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
    const entries = new Map(units.map((u) => [u, override?.get(u) ?? this.entry(s, u)] as const));
    const body = this.build(s, units, viewed, false, override);
    this.inflight = new Map(units.map((u) => [u, { seq: seqs.get(u) ?? 0, base: entries.get(u)?.base ?? 0, id: entries.get(u)?.id ?? "", ...(entries.get(u)?.supersedes ? { supersedes: entries.get(u)!.supersedes } : {}) }] as const));
    try {
      let r;
      try {
        r = await api.viewed(body);
      } finally {
        this.inflight = new Map();
      }
      if (this.disposed) return true;
      // the server's epoch and the current version of every unit it touched (the conflicting ones too): the base of the next intents
      // The versions in a response are the outcome of THIS request's own writes (right after the write, or what a replayed id applied at);
      // conflicting and cancelled units get none. Only those move the pinned base: nothing newer is ever adopted.
      if (r.versions) {
        for (const [u, v] of Object.entries(r.versions)) this.known.set(u, { v, epoch: r.epoch ?? this.known.get(u)?.epoch });
        s.viewedVersions = { ...(s.viewedVersions ?? {}), ...r.versions };
        if (r.epoch !== undefined) s.viewedEpoch = r.epoch;
      }
      // A conflict is NOT a confirmation, of anything: not of the unit's value, not of its pin, not of "the server already has this". A unit
      // did not apply when its file is flagged and the server handed out no version for it (it only hands out the outcome of own writes).
      //  - no newer local intent: the unit is dropped from the queue (never re-sent) and the page shows the server's real state;
      //  - a newer intent behind it: it is sent whatever its value is, on its own pinned base, and conflicts visibly on it.
      const flagged = new Set(r.files.filter((f) => f.conflict || f.cancelled).map((f) => f.path));
      const bad = new Set(units.filter((u) => flagged.has(this.pathOf(s, u)) && (!r.versions || !(u in r.versions))));
      const lost: Unit[] = [];
      for (const u of units) {
        if (bad.has(u)) {
          if ((this.latest.get(u)?.seq ?? 0) === seqs.get(u)) {
            this.confirmed.delete(u);
            this.latest.delete(u);
            this.acked.delete(u);
            lost.push(u);
          } else this.unsure.add(u);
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
        this.onConflict([...new Set(lost.map((u) => this.pathOf(s, u)))]);
        return false;
      }
      return true;
    } catch (e) {
      if (this.disposed) return false;
      const er = e as ApiError;
      if ((er.status === 0 || er.status === undefined || er.status >= 500) && [...entries.values()].every(Boolean)) {
        if (attempt >= 3) return this.giveUp(s, units, seqs); // the answers keep getting lost: stop asking, show the server's state
        const settled = await this.resolveUnknown(s, units, viewed, seqs, entries, attempt);
        if (settled !== null) return settled;
      }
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
