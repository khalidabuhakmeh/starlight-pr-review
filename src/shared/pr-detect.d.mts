import type { PrMeta, RepoRef } from "./types.js";

export const SHA_RE: RegExp;
export function parseRemoteUrl(url: string): RepoRef | null;
export function fromRest(j: any): PrMeta;
export interface RunResultLike { code: number; stdout: string; stderr: string }
export type RunLike = (cmd: "gh" | "git", args: string[], opts?: { cwd?: string }) => Promise<RunResultLike>;
export type RestLike = (method: string, path: string) => Promise<{ status: number; body: any }>;
export interface Checkout { branch: string | null; sha: string | null }
export class PrNotFoundError extends Error {
  code: "no-pr";
  branch: string | null;
  sha: string | null;
  tried: string[];
  slug: string;
  candidates: number[];
  candidateInfo: Array<{ number: number; title: string; base: string; headRepo: string | null }>;
  incomplete: boolean;
  constructor(message: string, info: { branch: string | null; sha: string | null; tried: string[]; slug: string; candidates?: number[]; candidateInfo?: Array<{ number: number; title: string; base: string; headRepo: string | null }>; incomplete?: boolean });
}
export function readCheckout(run: RunLike, cwd?: string): Promise<Checkout>;
export const MAX_PAGES: number;
export function listAll(rest: RestLike, path: string): Promise<{ status: number; items: any[]; complete: boolean }>;
export function pickForCommit(prs: unknown, sha: string, branch: string | null): { pr: any } | { ambiguous: number[]; infos: Array<{ number: number; title: string; base: string; headRepo: string | null }> } | null;
export interface FoundPr { meta: PrMeta; via: "env" | "branch-gh" | "branch-rest" | "commit"; reason: string; branch: string | null; sha: string | null }
export function findPr(repo: RepoRef, deps: { run: RunLike; rest: RestLike; cwd?: string; env?: NodeJS.ProcessEnv; checkout?: Checkout }): Promise<FoundPr>;
