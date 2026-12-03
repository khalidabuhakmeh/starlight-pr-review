/** Typed client for the review API (shared/api.ts). Falls back to in-memory mock data (see mock-state.ts). */
import {
  API,
  BINDING_HEADER,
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
  type ViewedStatusRequest,
  type ViewedStatusResponse,
} from "../shared/api.js";
import type { ChannelStatus } from "../shared/types.js";
import { mockState, mockThreads } from "./mock-state.js";
import { applyViewed } from "./viewed-model.js";
import { local } from "./storage.js";

export interface ApiError {
  status: number;
  error: string;
  details?: unknown;
}

interface Boot {
  secret: string;
  prefix: string;
  /** The PR this page was loaded for (from its first GET /state). Sent with every request; never replaced during the page's life. */
  binding?: string;
  /** Call with every error response (status, details): a 409 reload-required (another PR is active now) reaches the drawer. */
  onReloadRequired?: (status: number, details: unknown) => void;
}

let binding: string | undefined;
let reloadHandler: ((pr: number | null) => void) | undefined;
/** The drawer shows "This review is now for PR #Y. Reload" from here. */
const setReloadHandler = (f: (pr: number | null) => void) => {
  reloadHandler = f;
};
/**
 * Resolves once this page knows its binding (first /state), or once that attempt failed or the API is mocked (then requests go out unbound
 * and the server decides). Every bound request waits for it, so a prefetch made from cached state before /state arrives is deferred, not sent bare.
 */
let settleBinding!: () => void;
const bindingReady: Promise<void> = new Promise((r) => (settleBinding = r));
const prNumberOf = (b: string): number => Number(b.slice(b.lastIndexOf("#") + 1));
/**
 * A 409 reload-required reaches the drawer only when this page HAS a binding and the server's PR differs from it (or there is none).
 * An unbound 409, or one that names the page's own PR, is not "another PR": no notice.
 */
const noteReload = (status: number, details: unknown) => {
  const d = details as { code?: string; pr?: number | null } | undefined;
  if (status !== 409 || d?.code !== "reload-required" || binding === undefined) return;
  const pr = typeof d.pr === "number" ? d.pr : null;
  if (pr !== null && pr === prNumberOf(binding)) return;
  reloadHandler?.(pr);
};
/** Test hook: forget the binding (a fresh page load starts unbound). */
export const resetBinding = () => {
  binding = undefined;
};
/** First state of this page binds it; later states (e.g. after a Retry) never rebind a bound page. */
const bind = (s: ApiState): ApiState => {
  if (binding === undefined && typeof s.binding === "string") binding = s.binding;
  settleBinding();
  return s;
};
const prefixOf = (): string => (window as any).__PR_REVIEW__?.prefix ?? "/__pr-review";

let bootP: Promise<Boot> | undefined;
/** The bootstrap result once known, readable synchronously (a page that is going away cannot await). */
let bootDone: Boot | undefined;
/**
 * The secret is not in the page source: it comes from GET <prefix>/bootstrap (same-origin only, loopback only) and is
 * kept in memory. A failure (403 under --host, 404 when the API is absent) is not cached, so a later call retries.
 */
export async function bootstrap(): Promise<Boot> {
  await bindingReady; // used by the diff and blob requests: they are bound, so they wait for the binding
  const b = await rawBootstrap();
  return { ...b, binding, onReloadRequired: noteReload };
}
function rawBootstrap(): Promise<Boot> {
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
    return (bootDone = { secret: String(j.secret), prefix: String(j.prefix ?? prefix) });
  })().catch((e) => {
    bootP = undefined;
    throw e;
  });
  return bootP;
}

let mock = false;
export const isMock = () => mock || local().getItem("pr-review:mock") === "1";
export const useMock = () => {
  mock = true;
};

/** Only the first state and a Retry may go out unbound; everything else waits for the binding. */
const mayBeUnbound = (endpoint: string) => endpoint === API.state || endpoint === API.redetect || endpoint === API.status;

async function call<T>(endpoint: string, query?: Record<string, string | number>, body?: unknown, retried = false): Promise<T> {
  const [method, path] = endpoint.split(" ");
  if (!mayBeUnbound(endpoint)) await bindingReady;
  const { secret, prefix } = await rawBootstrap();
  const sent = binding;
  const qs = query ? "?" + new URLSearchParams(Object.entries(query).map(([k, v]) => [k, String(v)])) : "";
  let res: Response;
  try {
    res = await fetch(prefix + path + qs, {
      method,
      headers: { "x-pr-review-secret": secret, ...(binding ? { [BINDING_HEADER]: binding } : {}), ...(method === "POST" ? { "content-type": "application/json" } : {}) },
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
  if (!res.ok) {
    // sent without a binding but the page has one by now: wait-and-retry once instead of reporting anything
    if (res.status === 409 && json.details?.code === "reload-required" && sent === undefined && binding !== undefined && !retried) return call<T>(endpoint, query, body, true);
    noteReload(res.status, json.details);
    throw { status: res.status, error: json.error ?? res.statusText, details: json.details } satisfies ApiError;
  }
  return json as T;
}

/**
 * Fire-and-forget POST /viewed for a page that is going away (`keepalive` lets it outlive the page). Same secret and same page
 * binding as every other write, so the server's gate, binding check and per-PR mutex apply unchanged. Returns false when it could not
 * be sent (no bootstrap yet / no binding / mock mode).
 */
export function viewedKeepalive(req: ViewedRequest, onFail?: () => void): boolean {
  if (isMock() || !bootDone || binding === undefined) return false;
  const { secret, prefix } = bootDone;
  try {
    void fetch(prefix + "/viewed", {
      method: "POST",
      keepalive: true,
      headers: { "x-pr-review-secret": secret, [BINDING_HEADER]: binding, "content-type": "application/json" },
      body: JSON.stringify(req),
    }).then(
      (r) => {
        if (r.status >= 500) onFail?.(); // 4xx (incl. 409 stale page) cannot be fixed by retrying
      },
      () => onFail?.(),
    );
  } catch {
    return false; // synchronous rejection (TypeError): nothing was sent
  }
  return true;
}

let mem: ApiState | undefined;
const m = () => (mem ??= mockState(Number(local().getItem("pr-review:mock-files")) || 123, Number(local().getItem("pr-review:mock-per")) || 2));
const unsupported = (what: string): never => {
  throw { status: 501, error: `${what} is not available in mock mode` } satisfies ApiError;
};

export const api = {
  /** The drawer registers here to hear about a 409 reload-required. */
  onReloadRequired: setReloadHandler,
  async status(): Promise<ChannelStatus> {
    if (isMock()) return { enabled: true, dryRun: true };
    try {
      await rawBootstrap();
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
    if (isMock()) {
      settleBinding();
      return m();
    }
    try {
      return bind(await call<ApiState>(API.state));
    } catch (e) {
      settleBinding(); // no binding to wait for: later requests go out unbound and the server decides
      if ((e as ApiError).status === 404) {
        useMock();
        return m();
      }
      throw e;
    }
  },
  checkout: (): Promise<CheckoutStatus | null> => (isMock() ? Promise.resolve(null) : call<CheckoutStatus>(API.checkout)),
  /** Re-runs PR detection on the server for the current checkout. Throws the 422 no-pr error when there is still no PR. */
  redetect: (): Promise<ApiState> => (isMock() ? Promise.resolve(m()) : call<ApiState>(API.redetect, undefined, {}).then(bind)),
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
  async viewedStatus(req: ViewedStatusRequest): Promise<ViewedStatusResponse> {
    if (isMock()) return unsupported("viewed status");
    return call<ViewedStatusResponse>(API.viewedStatus, undefined, req);
  },
  async viewed(req: ViewedRequest): Promise<ViewedResponse> {
    if (!isMock()) return call<ViewedResponse>(API.viewed, undefined, req);
    const touched = applyViewed(m(), req);
    return { files: touched.map((path) => { const f = m().files.find((x) => x.path === path)!; return { path, viewed: f.viewed, githubViewed: f.githubViewed }; }), progress: m().progress, dryRun: true };
  },
  repair: () => (isMock() ? unsupported("repair") : call<RepairResponse>(API.repair, undefined, {})),
  submit: (req: SubmitRequest) => (isMock() ? unsupported("submit") : call<SubmitResponse>(API.submit, undefined, req)),
};
