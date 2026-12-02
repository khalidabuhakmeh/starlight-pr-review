/** <link rel=prefetch> for the next/previous change's page (no speculation-rules prerender). */
const ATTR = "data-pr-review-prefetch";

export function prefetchPages(urls: string[], doc: Document = document, current = location.pathname) {
  const want = new Set(urls.filter((u) => u && u !== current));
  doc.querySelectorAll(`link[${ATTR}]`).forEach((l) => {
    if (!want.has(l.getAttribute("href") ?? "")) l.remove();
    else want.delete(l.getAttribute("href") ?? "");
  });
  for (const u of want) {
    const l = doc.createElement("link");
    l.rel = "prefetch";
    l.href = u;
    l.setAttribute(ATTR, "");
    doc.head.appendChild(l);
  }
}

export function clearPrefetch(doc: Document = document) {
  doc.querySelectorAll(`link[${ATTR}]`).forEach((l) => l.remove());
}
