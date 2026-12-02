import { run as realRun, type RunResult } from "../exec.js";
import { authHeader } from "../token.js";
import { DryRunRecorder, isGraphqlMutation, isReadOnlyGh, isReadOnlyRest, mutationName, stableKey, syntheticGraphql, syntheticRest } from "./dry-run.js";

export interface HttpResult<T = unknown> {
  status: number;
  headers: Record<string, string>;
  body: T;
}
export interface GraphqlError {
  message: string;
  type?: string;
  path?: (string | number)[];
}
export interface GraphqlBody<D = any> {
  data?: D | null;
  errors?: GraphqlError[];
}

export interface Transport {
  readonly dryRun: boolean;
  graphql<D = any>(query: string, variables?: Record<string, unknown>): Promise<HttpResult<GraphqlBody<D>>>;
  rest<T = any>(method: string, path: string, body?: unknown): Promise<HttpResult<T>>;
  /** `bodyFile` is a path created by writeBodyFile(); in dry-run its content is recorded. */
  gh(args: string[], bodyFile?: string): Promise<RunResult>;
}

export interface TransportOptions {
  root?: string;
  /** PR number (or other key) used for the dry-run directory */
  pr: string | number;
  dryRun?: boolean;
  fetch?: typeof fetch;
  auth?: () => Promise<string>;
  run?: typeof realRun;
  now?: () => Date;
  apiBase?: string;
  timeoutMs?: number;
}

export function dryRunFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.PR_REVIEW_DRY_RUN;
  return v === "1" || v === "true";
}

export function createTransport(opts: TransportOptions): Transport {
  const dryRun = opts.dryRun ?? dryRunFromEnv();
  const doFetch = opts.fetch ?? fetch;
  const auth = opts.auth ?? authHeader;
  const runCmd = opts.run ?? realRun;
  const base = opts.apiBase ?? "https://api.github.com";
  const recorder = new DryRunRecorder({ root: opts.root, pr: opts.pr, now: opts.now });

  async function http(method: string, url: string, body?: unknown): Promise<HttpResult<any>> {
    const res = await doFetch(url, {
      method,
      headers: {
        authorization: await auth(),
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "pr-review-dev-plugin",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* keep text (e.g. /markdown returns HTML) */
    }
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
    return { status: res.status, headers, body: parsed };
  }

  return {
    dryRun,

    async graphql(query, variables = {}) {
      if (dryRun && isGraphqlMutation(query)) {
        const synthetic = syntheticGraphql(query, variables as any, opts.pr);
        recorder.record(mutationName(query), { kind: "graphql", query, variables, response: synthetic });
        return { status: 200, headers: {}, body: synthetic };
      }
      return http("POST", `${base}/graphql`, { query, variables });
    },

    async rest(method, path, body) {
      if (!path.startsWith("/")) throw new Error("REST path must start with /");
      if (dryRun && !isReadOnlyRest(method, path, body)) {
        const synthetic = syntheticRest(method, path, body);
        recorder.record(`rest-${method.toLowerCase()}`, { kind: "rest", method, path, body, response: synthetic });
        return { status: 200, headers: {}, body: synthetic as any };
      }
      return http(method.toUpperCase(), `${base}${path}`, body);
    },

    async gh(args, bodyFile) {
      const finalArgs = bodyFile ? [...args, "--body-file", bodyFile] : args;
      if (dryRun && !isReadOnlyGh(args)) {
        recorder.record(`gh-${args.slice(0, 2).join("-")}`, {
          kind: "gh",
          args: finalArgs,
          body: bodyFile ? recorder.readBodyFile(bodyFile) : undefined,
          response: { dryRun: true, id: `DRY_GH_${stableKey("gh", args)}` },
        });
        return { code: 0, stdout: JSON.stringify({ dryRun: true }), stderr: "" };
      }
      return runCmd("gh", finalArgs, { cwd: opts.root });
    },
  };
}
