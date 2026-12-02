/** Defaults for every adapter hook, plus the pure resolvers that merge a site's adapter over them. Browser-safe: no Node imports. */
import { prettifyFolder } from "../shared/url-map.js";
import type {
  ClientAdapter,
  PreviewUrlContext,
  PrReviewAdapter,
  PrReviewTheme,
  ResolvedClientAdapter,
  SectionLabelContext,
  SidebarEntry,
} from "./types.js";

// ---------------------------------------------------------------- theme

/**
 * Starlight's font stacks, resolved the way Starlight resolves them for the page: `--sl-font` / `--sl-font-mono`
 * are optional site overrides (unset on a stock site) layered over its system stacks. Never reference `--sl-font`
 * without a fallback: the drawer host uses `all: initial`, so an unresolved font falls back to the browser's serif.
 */
export const SYSTEM_FONT = "var(--sl-font-system, ui-sans-serif, system-ui, sans-serif)";
export const SYSTEM_MONO = "var(--sl-font-system-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace)";
export const STARLIGHT_FONT = `var(--sl-font, ${SYSTEM_FONT}), ${SYSTEM_FONT}`;
export const STARLIGHT_MONO = `var(--sl-font-mono, ${SYSTEM_MONO}), ${SYSTEM_MONO}`;

/** Default theme: Starlight's accent colour and font. These are the drawer stylesheet's own defaults. */
export const defaultTheme: Required<PrReviewTheme> = {
  accent: "var(--sl-color-accent)",
  font: STARLIGHT_FONT,
};

/**
 * Site theme overrides as CSS custom properties of the drawer host: only explicit values, as `--prr-site-*`.
 * The drawer stylesheet reads them through `var(--prr-site-*, <Starlight default>)` and always ends the font list
 * with the system stack, so an invalid value (e.g. an unset variable) or a missing font falls back to Starlight's
 * font and accent instead of the browser defaults.
 */
export function themeVars(theme: PrReviewTheme | undefined): Partial<Record<"--prr-site-accent" | "--prr-site-font", string>> {
  const vars: Partial<Record<"--prr-site-accent" | "--prr-site-font", string>> = {};
  if (theme?.accent?.trim()) vars["--prr-site-accent"] = theme.accent.trim();
  if (theme?.font?.trim()) vars["--prr-site-font"] = theme.font.trim();
  return vars;
}

// ---------------------------------------------------------------- section labels

const norm = (dir: string): string => dir.replace(/^\/+|\/+$/g, "");

/**
 * Label of the Starlight sidebar group that autogenerates `folder`: a group with `autogenerate.directory === folder`
 * itself, or a group whose direct items contain such an entry. The first match in sidebar order wins.
 */
export function sidebarLabelForFolder(sidebar: readonly unknown[] | undefined, folder: string): string | undefined {
  const want = norm(folder);
  const dirOf = (e: SidebarEntry): string | undefined => (typeof e.autogenerate?.directory === "string" ? norm(e.autogenerate.directory) : undefined);
  const labelOf = (e: SidebarEntry): string | undefined => (typeof e.label === "string" && e.label.trim() ? e.label.trim() : undefined);
  const walk = (entries: readonly unknown[]): string | undefined => {
    for (const raw of entries) {
      if (!raw || typeof raw !== "object") continue;
      const e = raw as SidebarEntry;
      if (dirOf(e) === want && labelOf(e)) return labelOf(e);
      if (Array.isArray(e.items)) {
        const own = labelOf(e);
        if (own && e.items.some((c) => c && typeof c === "object" && dirOf(c as SidebarEntry) === want)) return own;
        const deep = walk(e.items);
        if (deep) return deep;
      }
    }
    return undefined;
  };
  return sidebar ? walk(sidebar) : undefined;
}

/**
 * Position of `folder` in the Starlight sidebar: the index of the top-level entry that autogenerates it (itself or anywhere beneath it).
 * Undefined when the sidebar is absent or does not mention the folder. The first match in sidebar order wins.
 */
export function sidebarOrderForFolder(sidebar: readonly unknown[] | undefined, folder: string): number | undefined {
  if (!sidebar) return undefined;
  const want = norm(folder);
  const has = (e: unknown): boolean => {
    if (!e || typeof e !== "object") return false;
    const x = e as SidebarEntry;
    if (typeof x.autogenerate?.directory === "string" && norm(x.autogenerate.directory) === want) return true;
    return Array.isArray(x.items) && x.items.some(has);
  };
  const i = sidebar.findIndex(has);
  return i < 0 ? undefined : i;
}

// ---------------------------------------------------------------- preview URL

/** Fill a `previewUrl` pattern (`{pr}`, `{path}`), or call the function. */
export function previewUrlFor(spec: PrReviewAdapter["previewUrl"], ctx: PreviewUrlContext): string | undefined {
  if (!spec) return undefined;
  if (typeof spec === "function") return spec(ctx);
  return spec.replace(/\{pr\}/g, String(ctx.pr)).replace(/\{path\}/g, ctx.path);
}

// ---------------------------------------------------------------- server resolver

export interface ResolvedServerAdapter {
  /** Label of one folder (see {@link PrReviewAdapter.sectionLabel}); never throws, never empty. */
  labelFor(ctx: Omit<SectionLabelContext, "fallback" | "sidebarLabel">): Promise<string>;
  /** Sidebar position of one folder (see {@link sidebarOrderForFolder}); undefined without a sidebar. */
  orderFor(folder: string): number | undefined;
  casing: Readonly<Record<string, string>>;
  /** Preview URL of a page route, when the adapter defines one. */
  previewUrl(pr: number, route: string): string | undefined;
  theme: Required<PrReviewTheme>;
  client: string | undefined;
}

/** Merge a site's adapter over the defaults. `sidebar` is the Starlight sidebar config (used by the default section labels). */
export function resolveServerAdapter(adapter: PrReviewAdapter = {}, sidebar?: readonly unknown[]): ResolvedServerAdapter {
  const casing = adapter.labelCasing ?? {};
  return {
    casing,
    theme: { ...defaultTheme, ...stripUndefined(adapter.theme ?? {}) },
    client: adapter.client,
    orderFor: (folder) => sidebarOrderForFolder(sidebar, folder),
    async labelFor(base) {
      const fallback = prettifyFolder(base.name, casing);
      const sidebarLabel = sidebarLabelForFolder(sidebar, base.folder);
      const ctx: SectionLabelContext = { ...base, fallback, sidebarLabel };
      let out: string | undefined;
      try {
        out = adapter.sectionLabel ? await adapter.sectionLabel(ctx) : sidebarLabel;
      } catch {
        out = undefined; // a failing hook never breaks /state
      }
      return typeof out === "string" && out.trim() ? out.trim() : fallback;
    },
    previewUrl(pr, route) {
      const path = route.replace(/^\/+/, "");
      try {
        return previewUrlFor(adapter.previewUrl, { pr, route, path });
      } catch {
        return undefined;
      }
    },
  };
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

// ---------------------------------------------------------------- browser defaults

const TABPANEL = '[role="tabpanel"]';

/** Default variant detection: a hidden Starlight tab panel, labelled with its tab. */
export function tabPanelVariantLabel(el: Element): string | undefined {
  if (!el.matches(TABPANEL) || !el.hasAttribute("hidden") || !el.parentElement?.closest("starlight-tabs")) return undefined;
  const tabId = el.getAttribute("aria-labelledby");
  const tab = tabId ? el.ownerDocument.getElementById(tabId) : null;
  const name = tab?.textContent?.replace(/\s+/g, " ").trim();
  return name ? `In tab ${name}` : "In another tab";
}

/** Default variant reveal: click the tab of the hidden Starlight tab panel that contains `el` (its own handler swaps the panels, synced tabs included). */
export function revealTabPanel(el: Element): void {
  for (let p: Element | null = el; p; p = p.parentElement) {
    if (!p.matches(TABPANEL) || !p.hasAttribute("hidden") || !p.parentElement?.closest("starlight-tabs")) continue;
    const id = p.getAttribute("aria-labelledby");
    const tab = id ? p.ownerDocument.getElementById(id) : null;
    if (tab instanceof HTMLElement) tab.click();
    return;
  }
}

/** Default variant re-check: any change of a tab panel's `hidden` attribute (tab clicks and synced tabs alike). */
export function observeTabPanelChanges(onChange: () => void): () => void {
  const root = document.documentElement;
  const mo = new MutationObserver((records) => {
    if (records.some((r) => r.target instanceof Element && r.target.matches(TABPANEL) && r.target.closest("starlight-tabs"))) onChange();
  });
  mo.observe(root, { attributes: true, attributeFilter: ["hidden"], subtree: true });
  return () => mo.disconnect();
}

/** Default code-line mapping: Expressive Code lines; the frames plugin removes a file-name comment from the top, so offset = lines not rendered. */
export const defaultCodeLines = {
  codeLineSelector: ".ec-line",
  codeLineOffset: (totalSourceLines: number, renderedLineCount: number): number => totalSourceLines - renderedLineCount,
} as const;

export const defaultClientAdapter: ResolvedClientAdapter = {
  hiddenVariantLabel: tabPanelVariantLabel,
  observeVariantChanges: observeTabPanelChanges,
  revealHiddenVariant: revealTabPanel,
  codeLineSelector: defaultCodeLines.codeLineSelector,
  codeLineOffset: defaultCodeLines.codeLineOffset,
};

/** Merge a site's client adapter over the defaults; absent or `undefined` members keep the default. */
export function resolveClientAdapter(site?: ClientAdapter | null): ResolvedClientAdapter {
  return { ...defaultClientAdapter, ...stripUndefined(site ?? {}) };
}

/** Source line of rendered code line `i` (0-based) of a block whose fence starts at `fenceStart`. */
export function codeSourceLine(a: Pick<ResolvedClientAdapter, "codeLineOffset">, fenceStart: number, totalSourceLines: number, renderedLines: number, i: number): number {
  return fenceStart + 1 + i + a.codeLineOffset(totalSourceLines, renderedLines);
}
