// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { local, session } from "../src/client/storage.js";
import { loadCache, saveCache } from "../src/client/state-cache.js";
import type { ApiState } from "../src/shared/api.js";

const state = { repo: "o/r", pr: { number: 1, headRefOid: "abc" } } as unknown as ApiState;

afterEach(() => vi.unstubAllGlobals());

describe("storage never throws", () => {
  it("behaves like empty storage when the global is missing (e.g. a torn-down environment)", () => {
    vi.stubGlobal("sessionStorage", undefined);
    vi.stubGlobal("localStorage", undefined);
    expect(() => saveCache(state)).not.toThrow();
    expect(loadCache()).toBeNull();
    expect(session().getItem("x")).toBeNull();
    expect(() => local().setItem("x", "1")).not.toThrow();
    expect(session().length).toBe(0);
  });

  it("behaves like empty storage when reading the global throws (storage blocked by the browser)", () => {
    const blocked = () => {
      throw new DOMException("The operation is insecure.", "SecurityError");
    };
    Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get: blocked });
    try {
      expect(() => saveCache(state)).not.toThrow();
      expect(loadCache()).toBeNull();
      expect(() => session().removeItem("x")).not.toThrow();
    } finally {
      delete (globalThis as Record<string, unknown>).sessionStorage;
    }
  });

  it("swallows quota errors from setItem", () => {
    vi.stubGlobal("sessionStorage", {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
      removeItem: () => {},
      key: () => null,
      clear: () => {},
      length: 0,
    });
    expect(() => session().setItem("k", "v")).not.toThrow();
  });

  it("reads the current global on every call, so stubs keep working", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      key: () => null,
      clear: () => store.clear(),
      get length() {
        return store.size;
      },
    });
    local().setItem("a", "1");
    expect(local().getItem("a")).toBe("1");
    expect(local().length).toBe(1);
  });
});
