/**
 * Untrusted comment bodies → DOM, built node by node (textContent only, never innerHTML). Light formatting only:
 * fenced code blocks, `code spans`, line breaks, and links whose scheme is checked (http/https).
 */
import { h } from "./dom.js";

const LINK = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,2000})\)|(https?:\/\/[^\s<>()]{1,2000})/g;

export function safeHref(u: string): string | null {
  try {
    const url = new URL(u);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function anchor(text: string, href: string): HTMLAnchorElement {
  const a = h("a", "rt-link", text);
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer nofollow";
  return a;
}

/** Text with links; no other markup. */
function inlineLinks(parent: Node, text: string) {
  let last = 0;
  for (const m of text.matchAll(LINK)) {
    const i = m.index ?? 0;
    // a bare URL at the end of a sentence does not own the sentence's punctuation
    const bare = m[3] ? m[3].replace(/[.,;:!?]+$/, "") : undefined;
    const href = safeHref(m[2] ?? bare ?? "");
    if (!href) continue;
    if (i > last) parent.appendChild(document.createTextNode(text.slice(last, i)));
    parent.appendChild(anchor(m[1] ?? bare!, href));
    last = i + (bare !== undefined ? bare.length : m[0].length);
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function inline(parent: Node, line: string) {
  const parts = line.split(/(`[^`\n]+`)/g);
  for (const p of parts) {
    if (p.length > 2 && p.startsWith("`") && p.endsWith("`")) parent.appendChild(h("code", "rt-code", p.slice(1, -1)));
    else if (p) inlineLinks(parent, p);
  }
}

export function renderBody(body: string, max = 4000): HTMLElement {
  const root = h("div", "rt");
  const text = body.length > max ? body.slice(0, max) + "…" : body;
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let para: HTMLElement | null = null;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = /^(`{3,}|~{3,})\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const end = lines.findIndex((l, k) => k > i && l.trim().startsWith(fence[1]!));
      const stop = end === -1 ? lines.length : end;
      const pre = h("pre", "rt-pre");
      if (fence[2] === "suggestion") pre.dataset.lang = "suggestion";
      pre.textContent = lines.slice(i + 1, stop).join("\n");
      if (fence[2] === "suggestion") root.append(h("div", "rt-label", "Suggested change"));
      root.append(pre);
      i = stop + 1;
      para = null;
      continue;
    }
    if (!line.trim()) {
      para = null;
      i++;
      continue;
    }
    if (!para) {
      para = h("p", "rt-p");
      root.append(para);
    } else para.append(document.createElement("br"));
    inline(para, line);
    i++;
  }
  return root;
}
