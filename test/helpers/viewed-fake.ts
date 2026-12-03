import { vi } from "vitest";

/** Gives a fake GitHub client the batched `setFilesViewed`, implemented over its per-file `setFileViewed` mock (one call per file, per-file failures reported). */
export function withBatch<T extends { setFileViewed: (path: string, viewed: boolean) => Promise<unknown> }>(c: T): T & { setFilesViewed: (items: { path: string; viewed: boolean }[]) => Promise<{ failed: Map<string, string> }> } {
  return Object.assign(c, {
    setFilesViewed: vi.fn(async (items: { path: string; viewed: boolean }[]) => {
      const failed = new Map<string, string>();
      for (const it of items) {
        try {
          await c.setFileViewed(it.path, it.viewed);
        } catch (e) {
          failed.set(it.path, (e as Error).message);
        }
      }
      return { failed };
    }),
  });
}
