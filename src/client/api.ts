/** Typed client for the review API (shared/api.ts). Falls back to in-memory mock data (see mock-state.ts). */
import {
  API,
  type ApiState,
  type CheckoutStatus,
  type ClassifyResponse,
  type CreateDraftRequest,
  type CreateDraftResponse,
  type EnclosingResponse,
  type RepairResponse,
  type SourceResponse,
  type SubmitRequest,
  type SubmitResponse,
  type UpdateDraftRequest,
  type UpdateDraftResponse,
  type ReplyResponse,
  type ResolveResponse,
  type ThreadsResponse,
  type ViewedRequest,
  type ViewedResponse,
} from "../shared/api.js";
import type { ChannelStatus } from "../shared/types.js";
import { mockState, mockThreads } from "./mock-state.js";
import { applyViewed } from "./viewed-model.js";

export interface ApiError {
  status: number;
  error: string;
  details?: unknown;
}

interface Boot {
  secret: string;
  prefix: string;
}
const prefixOf = (): string => (window as any).__PR_REVIEW__?.prefix ?? "/__pr-review";

let bootP: Promise<Boot> | undefined;
/**
 * The secret is not in the page source: it comes from GET <prefix>/bootstrap (same-origin only, loopback only) and is
 * kept in memory. A failure (403 under --host, 404 when the API is absent) is not cached, so a later call retries.
 */
export function bootstrap(): Promise<Boot> {
  bootP ??= (async (): Promise<Boot> => {
    const prefix = prefixOf();
    let res: Response;
    try {
      res = await fetch(prefix + "/bootstrap", { credentials: "same-origin", cache: "no-store" });
    } catch (e) {
      throw { status: 0, error: (e as Error).message } satisfies ApiError;
    }
    if (!res.ok) {
      let error = res.statusText;
      try {
        error = (await res.json()).error ?? error;
      } catch {
        /* keep statusText */
      }
      throw { status: res.status, error } satisfies ApiError;
    }
    const j = await res.json();
    return { secret: String(j.secret), prefix: String(j.prefix ?? prefix) };
  })().catch((e) => {
    bootP = undefined;
    throw e;
  });
  return bootP;
}

let mock = false;
export const isMock = () => mock || localStorage.getItem("pr-review:mock") === "1";
export const useMock = () => {
  mock = true;
};

async function call<T>(endpoint: string, query?: Record<string, string | number>, body?: unknown): Promise<T> {
  const [method, path] = endpoint.split(" ");
  const { secret, prefix } = await bootstrap();
  const qs = query ? "?" + new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])) : "";
  let res: Response;
  try {
    res = await fetch(prefix + path + qs, {
      method,
      headers: { "x-pr-review-secret": secret, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
      body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
    });
  } catch (e) {
    throw { status: 0, error: (e as Error).message } satisfies ApiError;
  }
  const text = await res.text();
  let json: any;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = { error: text.slice(0, 200) };
  }
  if (!res.ok) throw { status: res.status, error: json.error ?? res.statusText, details: json.details } satisfies ApiError;
  return json as T;
}

let mem: ApiState | undefined;
const m = () => (mem ??= mockState(Number(localStorage.getItem("pr-review:mock-files")) || 123, Number(localStorage.getItem("pr-review:mock-per")) || 2));
const unsupported = (what: string): never => {
  throw { status: 501, error: `${what} is not available in mock mode` } satisfies ApiError;
};

export const api = {
  async status(): Promise<ChannelStatus> {
    if (isMock()) return { enabled: true, dryRun: true };
    try {
      await bootstrap();
    } catch (e) {
      // Disabled (e.g. --host): /status is served without a secret and says why. Anything else is a real error.
      if ((e as ApiError).status === 403) {
        try {
          const r = await fetch(prefixOf() + "/status", { cache: "no-store" });
          const j = await r.json();
          if (r.ok && j && j.enabled === false) return j as ChannelStatus;
        } catch {
          /* fall through */
        }
      }
      throw e;
    }
    return call(API.status);
  },
  /** Loads state; a 404 (server API not landed yet) switches to mock data. */
  async state(): Promise<ApiState> {
    if (isMock()) return m();
    try {
      return await call<ApiState>(API.state);
    } catch (e) {
      if ((e as ApiError).status === 404) {
        useMock();
        return m();
      }
      throw e;
    }
  },
  checkout: (): Promise<CheckoutStatus | null> => (isMock() ? Promise.resolve(null) : call<CheckoutStatus>(API.checkout)),
  /** Re-runs PR detection on the server for the current checkout. Throws the 422 no-pr error when there is still no PR. */
  redetect: (): Promise<ApiState> => (isMock() ? Promise.resolve(m()) : call<ApiState>(API.redetect, undefined, {})),
  classify: (path: string, start: number, end: number, side?: "LEFT") => (isMock() ? unsupported("classify") : call<ClassifyResponse>(API.classify, { path, start, end, ...(side ? { side } : {}) })),
  source: (path: string, start: number, end: number) => (isMock() ? unsupported("source") : call<SourceResponse>(API.source, { path, start, end })),
  enclosing: (path: string, line: number) => (isMock() ? unsupported("enclosing") : call<EnclosingResponse>(API.enclosing, { path, line })),
  async createDraft(req: CreateDraftRequest): Promise<CreateDraftResponse> {
    if (!isMock()) return call(API.createDraft, undefined, req);
    const draft = {
      draftId: crypto.randomUUID(),
      path: req.path,
      startLine: req.startLine,
      endLine: req.endLine,
      kind: "line" as const,
      body: req.body,
      suggestion: req.suggestion,
      commitSha: m().pr.headRefOid,
      createdAt: new Date().toISOString(),
      status: "synced" as never,
    };
    m().drafts.push(draft as never);
    return { draft: draft as never, classification: { kind: "line" } };
  },
  async updateDraft(req: UpdateDraftRequest): Promise<UpdateDraftResponse> {
    if (!isMock()) return call(API.updateDraft, undefined, req);
    const d = m().drafts.find((x) => x.draftId === req.draftId) ?? unsupported("update");
    Object.assign(d, { body: req.body, suggestion: req.suggestion });
    return { draft: d };
  },
  async deleteDraft(draftId: string): Promise<{ ok: true }> {
    if (!isMock()) return call(API.deleteDraft, undefined, { draftId });
    m().drafts = m().drafts.filter((x) => x.draftId !== draftId);
    return { ok: true };
  },
  async threads(refresh = false): Promise<ThreadsResponse> {
    if (isMock()) return mockThreads();
    return call<ThreadsResponse>(API.threads, refresh ? { refresh: 1 } : undefined);
  },
  async threadReply(threadId: string, body: string): Promise<ReplyResponse> {
    if (!isMock()) return call<ReplyResponse>(API.threadReply, undefined, { threadId, body });
    const t = mockThreads().threads.find((x) => x.id === threadId) ?? unsupported("reply");
    const draft = { draftId: crypto.randomUUID(), path: t.path, startLine: t.startLine ?? t.line ?? 1, endLine: t.line ?? 1, kind: "reply" as const, body, threadId, commitSha: m().pr.headRefOid, createdAt: new Date().toISOString(), status: "synced" as const };
    m().drafts.push(draft as never);
    return { draft: draft as never, dryRun: true };
  },
  async threadResolve(threadId: string, resolved: boolean): Promise<ResolveResponse> {
    if (isMock()) {
      const t = mockThreads().threads.find((x) => x.id === threadId);
      if (t) t.isResolved = resolved;
      return { threadId, isResolved: resolved, changed: true, dryRun: true };
    }
    return call<ResolveResponse>(API.threadResolve, undefined, { threadId, resolved });
  },
  async viewed(req: ViewedRequest): Promise<ViewedResponse> {
    if (!isMock()) return call<ViewedResponse>(API.viewed, undefined, req);
    const touched = applyViewed(m(), req);
    return { files: touched.map((path) => { const f = m().files.find((x) => x.path === path)!; return { path, viewed: f.viewed, githubViewed: f.githubViewed }; }), progress: m().progress, dryRun: true };
  },
  repair: () => (isMock() ? unsupported("repair") : call<RepairResponse>(API.repair, undefined, {})),
  submit: (req: SubmitRequest) => (isMock() ? unsupported("submit") : call<SubmitResponse>(API.submit, undefined, req)),
};
