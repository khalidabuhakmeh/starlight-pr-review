/** Draft list state. The server is the source of truth; this mirrors it into ApiState.drafts and notifies the UI. */
import type { ApiState, CreateDraftRequest, CreateDraftResponse } from "../shared/api.js";
import type { Draft } from "../shared/types.js";
import { api, type ApiError } from "./api.js";

export class DraftStore {
  private subs = new Set<() => void>();
  private disposed = false;
  /** `blocked()` returns a reason while writes must not be sent (cached/not yet revalidated, or the index is stale). */
  constructor(
    private getState: () => ApiState | undefined,
    private blocked: (path?: string) => string | null = () => null,
  ) {}
  private guard(path?: string) {
    const why = this.blocked(path);
    if (why) throw { status: 0, error: why } satisfies ApiError;
  }

  /** Drops all subscribers; later mutations no longer notify anyone. */
  dispose() {
    this.disposed = true;
    this.subs.clear();
  }
  subscribe(fn: () => void) {
    if (this.disposed) return () => {};
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }
  private emit() {
    this.subs.forEach((f) => f());
  }
  list(): Draft[] {
    return this.getState()?.drafts ?? [];
  }
  counts(): Map<string, number> {
    const m = new Map<string, number>();
    for (const d of this.list()) m.set(d.path, (m.get(d.path) ?? 0) + 1);
    return m;
  }
  unsynced(): Draft[] {
    return this.list().filter((d) => d.status !== "synced");
  }
  replaceAll(drafts: Draft[]) {
    const s = this.getState();
    if (s) s.drafts = drafts;
    this.emit();
  }
  private upsert(d: Draft) {
    const s = this.getState();
    if (!s) return;
    const i = s.drafts.findIndex((x) => x.draftId === d.draftId);
    if (i >= 0) s.drafts[i] = d;
    else s.drafts.push(d);
    this.emit();
  }
  /** The server persists a draft even when GitHub rejects it (status "error"); mirror that. */
  private adopt(e: unknown) {
    const d = (e as ApiError | undefined)?.details as { draft?: Draft } | undefined;
    if (d?.draft) this.upsert(d.draft);
  }

  /** A draft the server created elsewhere (a thread reply): mirror it into the list. */
  add(d: Draft) {
    this.upsert(d);
  }

  async create(req: CreateDraftRequest): Promise<CreateDraftResponse> {
    this.guard(req.path);
    try {
      const r = await api.createDraft(req);
      this.upsert(r.draft);
      return r;
    } catch (e) {
      this.adopt(e);
      throw e;
    }
  }
  async update(draftId: string, body: string, suggestion?: string): Promise<Draft> {
    const cur = this.list().find((d) => d.draftId === draftId);
    this.guard(cur && cur.kind !== "reply" ? cur.path : undefined); // a reply is not anchored to a file of the diff
    try {
      const r = await api.updateDraft({ draftId, body, ...(suggestion !== undefined ? { suggestion } : {}) });
      this.upsert(r.draft);
      return r.draft;
    } catch (e) {
      this.adopt(e);
      throw e;
    }
  }
  async remove(draftId: string) {
    this.guard();
    await api.deleteDraft(draftId);
    const s = this.getState();
    if (s) s.drafts = s.drafts.filter((d) => d.draftId !== draftId);
    this.emit();
  }
}
