/** ApiState cache in sessionStorage so the drawer can render instantly on a new page, then revalidate. No secrets in ApiState. */
import type { ApiState } from "../shared/api.js";
import { session } from "./storage.js";

export const CACHE_KEY = "pr-review:state-cache";
export const SCROLL_KEY = "pr-review:drawer-scroll";

/** Identity of the displayed data: everything except volatile timestamps. */
export function stateKey(s: ApiState): string {
  return JSON.stringify({ ...s, drift: { ...s.drift, checkedAt: null } });
}

/** What a cached state belongs to. sessionStorage is per origin, so a reused dev-server port can serve another PR. */
export interface CacheIdentity {
  repo: string;
  pr: number;
  head: string;
}
export const identityOf = (s: ApiState): CacheIdentity => ({ repo: s.repo, pr: s.pr.number, head: s.pr.headRefOid });

export function saveCache(s: ApiState, store: Pick<Storage, "setItem"> = session()) {
  try {
    store.setItem(CACHE_KEY, JSON.stringify({ v: 2, identity: identityOf(s), state: s }));
  } catch {
    /* quota / private mode: the cache is only an optimisation */
  }
}

export function loadCacheEntry(store: Pick<Storage, "getItem"> = session()): { state: ApiState; identity: CacheIdentity } | null {
  try {
    const j = JSON.parse(store.getItem(CACHE_KEY) ?? "null");
    const s = j?.v === 2 ? (j.state as ApiState) : null;
    const id = j?.identity as CacheIdentity | undefined;
    if (!s || !id || !Array.isArray(s.files) || !Array.isArray(s.drafts) || typeof s.pr?.number !== "number") return null;
    if (typeof id.repo !== "string" || id.pr !== s.pr.number) return null;
    return { state: s, identity: id };
  } catch {
    return null;
  }
}
export function loadCache(store: Pick<Storage, "getItem"> = session()): ApiState | null {
  return loadCacheEntry(store)?.state ?? null;
}

const PER_PR_KEYS = ["pr-review:source-only", "pr-review:cursor", "pr-review:goto", "pr-review:panel", SCROLL_KEY, "pr-review:drawer-html", "pr-review:dir"];
/** A different PR is being served: forget everything that referred to the old one. */
export function clearPerPrState(store: Pick<Storage, "removeItem" | "key" | "length"> = session()) {
  try {
    const drop: string[] = [...PER_PR_KEYS];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k?.startsWith("pr-review:headings:")) drop.push(k);
    }
    drop.forEach((k) => store.removeItem(k));
    store.removeItem(CACHE_KEY);
  } catch {
    /* ignore */
  }
}
/** Same PR, new head: line anchors and per-change cursors may no longer exist. */
export function clearStaleChangeState(store: Pick<Storage, "removeItem"> = session()) {
  try {
    ["pr-review:source-only", "pr-review:cursor", "pr-review:goto", "pr-review:dir"].forEach((k) => store.removeItem(k));
  } catch {
    /* ignore */
  }
}

export function clearCache(store: Pick<Storage, "removeItem"> = session()) {
  try {
    store.removeItem(CACHE_KEY);
  } catch {
    /* ignore */
  }
}

/** Compare the cached/displayed state with a fresh one: re-render only when something visible changed. */
export function reconcile(current: ApiState | undefined, fresh: ApiState): { state: ApiState; changed: boolean } {
  if (!current) return { state: fresh, changed: true };
  if (stateKey(current) === stateKey(fresh)) {
    current.drift = fresh.drift; // timestamp-only differences: keep the displayed objects
    return { state: current, changed: false };
  }
  return { state: fresh, changed: true };
}
