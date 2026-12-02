import { run as realRun, type RunResult } from "../exec.js";
import { runBuffer as realRunBuffer } from "../exec.js";
import { createGhApi, type GhRunner, type RestOptions } from "./gh-api.js";
import { DEFAULT_HOST } from "./host.js";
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
  /** `opts.binary` returns the body as a Buffer; `opts.accept` sets the Accept header (e.g. raw file content). */
  rest<T = any>(method: string, path: string, body?: unknown, opts?: RestOptions): Promise<HttpResult<T>>;
  /** `bodyFile` is a path created by writeBodyFile(); in dry-run its content is recorded. */
  gh(args: string[], bodyFile?: string): Promise<RunResult>;
}

export interface TransportOptions {
  root?: string;
  /** PR number (or other key) used for the dry-run directory */
  pr: string | number;
  dryRun?: boolean;
  /** Runs `gh api`. Tests replace it; the default spawns the real `gh` without a shell. */
  ghRun?: GhRunner;
  /** Process runner for the `gh()` method. */
  run?: typeof realRun;
  now?: () => Date;
  /** GitHub host passed to every `gh api` call (see resolveHost). Default: GH_HOST or github.com. */
  host?: string;
  timeoutMs?: number;
  maxConcurrency?: number;
}

export function dryRunFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = env.PR_REVIEW_DRY_RUN;
  return v === "1" || v === "true";
}

export function createTransport(opts: TransportOptions): Transport {
  const dryRun = opts.dryRun ?? dryRunFromEnv();
  const runCmd = opts.run ?? realRun;
  const recorder = new DryRunRecorder({ root: opts.root, pr: opts.pr, now: opts.now });
  const api = createGhApi({
    host: opts.host ?? (process.env.GH_HOST?.trim() || DEFAULT_HOST),
    run: opts.ghRun ?? realRunBuffer,
    cwd: opts.root,
    timeoutMs: opts.timeoutMs,
    maxConcurrency: opts.maxConcurrency,
  });

  return {
    dryRun,

    async graphql(query, variables = {}) {
      if (dryRun && isGraphqlMutation(query)) {
        const synthetic = syntheticGraphql(query, variables as any, opts.pr);
        recorder.record(mutationName(query), { kind: "graphql", query, variables, response: synthetic });
        return { status: 200, headers: {}, body: synthetic };
      }
      return api.graphql(query, variables);
    },

    async rest(method, path, body, ropts) {
      if (!path.startsWith("/")) throw new Error("REST path must start with /");
      if (dryRun && !isReadOnlyRest(method, path, body)) {
        const synthetic = syntheticRest(method, path, body);
        recorder.record(`rest-${method.toLowerCase()}`, { kind: "rest", method, path, body, response: synthetic });
        return { status: 200, headers: {}, body: synthetic as any };
      }
      return api.rest(method, path, body, ropts);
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
