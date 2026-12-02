export function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
const ICONS: Record<string, string> = {
  check: "M3.5 8.5l3 3 6-7",
  close: "M4 4l8 8M12 4l-8 8",
  comment: "M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z",
  code: "M6 4.5L2.5 8 6 11.5M10 4.5L13.5 8 10 11.5",
  plus: "M8 3.5v9M3.5 8h9",
  up: "M8 13V3.5M4 7l4-4 4 4",
  down: "M8 3v9.5M4 9l4 4 4-4",
  "chevrons-right": "M3.5 4l4 4-4 4M8.5 4l4 4-4 4",
  "chevrons-left": "M12.5 4l-4 4 4 4M7.5 4l-4 4 4 4",
  chevron: "M6 3.5l4.5 4.5L6 12.5",
};
/** A small stroked SVG icon (24-viewBox-free, 16px, currentColor), in the style of the Astro dev toolbar's line icons. */
export function icon(name: keyof typeof ICONS, label?: string, size = 12): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.classList.add("icon");
  if (label) {
    svg.setAttribute("role", "img");
    svg.setAttribute("aria-label", label);
  } else svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", ICONS[name]!);
  svg.append(p);
  return svg;
}

export function button(label: string, onClick: () => void, cls = ""): HTMLButtonElement {
  const b = h("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

/** An icon-only button: the SVG is the only child (centred by CSS), the accessible name and tooltip are set here. */
export function iconButton(name: keyof typeof ICONS, label: string, onClick?: () => void, cls = "", size = 16): HTMLButtonElement {
  const b = h("button", `icon-btn ${cls}`.trim());
  b.type = "button";
  b.setAttribute("aria-label", label);
  b.title = label;
  b.append(icon(name, undefined, size));
  if (onClick) b.addEventListener("click", onClick);
  return b;
}
