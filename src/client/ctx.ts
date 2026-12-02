import type { ApiState } from "../shared/api.js";
import type { DraftStore } from "./drafts.js";
import type { Target } from "./nav.js";

export type Gate = { ok: true } | { ok: false; reason: string; commands?: string };

/** What the drawer offers to gutter/composer/drafts/submit. */
export interface Ctx {
  shadow: ShadowRoot;
  layer: HTMLElement;
  draftsEl: HTMLElement;
  drafts: DraftStore;
  getState(): ApiState | undefined;
  reloadState(): Promise<void>;
  expand(): void;
  /** The composer opened (true) or closed (false): the drawer gives it the whole body area and restores the list afterwards. */
  composing?(on: boolean): void;
  /** Notified whenever the state or its write gates may have changed (cached→confirmed, stale index, head, drift). Returns an unsubscribe. */
  onStateChange?(fn: () => void): () => void;
  /** Where focus goes when the control that opened a closed composer is gone. */
  focusFallback?(): void;
  /** May the reviewer create drafts on this file right now? */
  gate(path: string): Gate;
  /** Right-most x of the page area the drawer leaves visible (its left edge minus a margin; the full width when collapsed). */
  visibleRight(): number;
  /** False while the drawer shows cached data that has not been revalidated yet, or the PR moved past the loaded diff. */
  writable(): boolean;
  /** Open the composer on an existing draft. */
  editDraft?(d: import("../shared/types.js").Draft): void;
  flash(msg: string, kind?: "info" | "err"): void;
  showTarget(t: Target | null): void;
  openSubmit(): void;
}

let contentPrefix = "";
/** Docs content prefix of the loaded state; `shortPath` strips it. */
export const setContentPrefix = (p: string | undefined) => void (contentPrefix = p ?? "");
export const shortPath = (p: string) => (contentPrefix && p.startsWith(contentPrefix) ? p.slice(contentPrefix.length) : p);
export const rangeLabel = (a: number, b: number) => (a < 1 ? "whole file" : a === b ? `${a}` : `${a}–${b}`);
/** `file.md:5–6`, or `file.md (whole file)` for a draft that is not anchored to lines. */
export const locLabel = (path: string, a: number, b: number) => (a < 1 ? `${shortPath(path)} (whole file)` : `${shortPath(path)}:${rangeLabel(a, b)}`);
