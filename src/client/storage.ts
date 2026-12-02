/**
 * Web Storage that never throws. Reading `sessionStorage`/`localStorage` can itself throw (storage blocked, e.g.
 * cookies disabled, or a torn-down test environment), so both are looked up lazily on every call and failures behave
 * like empty storage. Every call reads the current global, so test stubs (`vi.stubGlobal`) keep working.
 */
type Kind = "sessionStorage" | "localStorage";

function resolve(kind: Kind): Storage | null {
  try {
    return ((globalThis as Record<string, unknown>)[kind] as Storage | undefined) ?? null;
  } catch {
    return null;
  }
}

function safe(kind: Kind): Storage {
  const s = resolve(kind);
  return {
    get length() {
      try {
        return s?.length ?? 0;
      } catch {
        return 0;
      }
    },
    clear() {
      try {
        s?.clear();
      } catch {
        /* blocked */
      }
    },
    getItem(k: string) {
      try {
        return s?.getItem(k) ?? null;
      } catch {
        return null;
      }
    },
    key(i: number) {
      try {
        return s?.key(i) ?? null;
      } catch {
        return null;
      }
    },
    removeItem(k: string) {
      try {
        s?.removeItem(k);
      } catch {
        /* blocked */
      }
    },
    setItem(k: string, v: string) {
      try {
        s?.setItem(k, v);
      } catch {
        /* blocked or over quota: storage is only an optimisation here */
      }
    },
  };
}

/** `sessionStorage`, or empty storage when it is unavailable. */
export const session = (): Storage => safe("sessionStorage");
/** `localStorage`, or empty storage when it is unavailable. */
export const local = (): Storage => safe("localStorage");
