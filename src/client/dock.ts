/** Page-side layout for the docked panel. Everything here is best effort: the page's own width always shrinks (plain padding on <html>); fixed top bars stop short of the panel only when one can be found. A site we cannot read still docks, just with its bar running under the panel. */

export const DOCK_ATTR = "data-pr-review-dock";
/** Marker put on a fixed top bar found by {@link markDockBars} (works for any markup). */
export const BAR_ATTR = "data-pr-review-dock-bar";
/** Known Starlight top bars, newest markup first: `.page > header` (0.2x onwards), `header.header` (older), and a header straight under <body>. */
export const BAR_SELECTORS = [".page > header", "header.header", "body > header"];

const bars = BAR_SELECTORS.map((s) => `html[${DOCK_ATTR}] ${s}`).concat(`html[${DOCK_ATTR}] [${BAR_ATTR}]`).join(", ");
export const DOCK_CSS = `html[${DOCK_ATTR}] { padding-inline-end: var(--prr-dock-w, 0px); }
${bars} { inset-inline-end: var(--prr-dock-w, 0px) !important; width: auto !important; }`;

/** True when the page declares Starlight's layout variable (`--sl-nav-height`); then a fixed bar about that tall at the top is the nav. */
function navHeight(doc: Document): number {
  const raw = doc.defaultView?.getComputedStyle(doc.documentElement).getPropertyValue("--sl-nav-height").trim() ?? "";
  const px = /^([\d.]+)px$/.exec(raw);
  if (px) return Number(px[1]);
  const rem = /^([\d.]+)rem$/.exec(raw);
  return rem ? Number(rem[1]) * 16 : 0;
}

/** Never touched by the fallback: the Astro dev toolbar and everything of ours. */
const OFF_LIMITS = "astro-dev-toolbar, pr-review-host";
/** Only real navigation landmarks qualify; an arbitrary <div> banner (announcement, cookie bar, toolbar) never does, however it is positioned. */
const SEMANTIC_BARS = 'header, nav, [role="banner"]';

/**
 * Mark a fixed or sticky, (nearly) full-width landmark (`header`, `nav`, `[role=banner]`) at the top of the page that no known selector covers.
 * Returns how many bars the CSS will move (marked or matched by a known selector). Never throws; with no layout engine or nothing found it returns the selector matches only.
 */
export function markDockBars(doc: Document): number {
  const win = doc.defaultView;
  doc.querySelectorAll(`[${BAR_ATTR}]`).forEach((e) => e.removeAttribute(BAR_ATTR));
  let known = 0;
  try {
    known = doc.querySelectorAll(BAR_SELECTORS.join(", ")).length;
    if (!win || known > 0) return known;
    const nav = navHeight(doc);
    let found = 0;
    for (const e of doc.querySelectorAll(SEMANTIC_BARS)) {
      if (e.closest(OFF_LIMITS)) continue;
      const pos = win.getComputedStyle(e).position;
      if (pos !== "fixed" && pos !== "sticky") continue;
      const r = e.getBoundingClientRect();
      const wide = r.width >= win.innerWidth * 0.9;
      const top = r.top <= 1;
      const tall = nav ? Math.abs(r.height - nav) <= 8 : r.height <= 160;
      if (wide && top && tall) {
        e.setAttribute(BAR_ATTR, "");
        found++;
      }
    }
    return found;
  } catch {
    return known;
  }
}
