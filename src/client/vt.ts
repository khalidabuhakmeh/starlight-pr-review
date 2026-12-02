/**
 * Cross-document view transitions for review mode (T1.18). Everything here is dev-only and opt-in: the head script
 * does nothing unless sessionStorage["pr-review:on"] === "1". No DOM access at import time (index.ts imports this file
 * in Node to inject VT_HEAD_SCRIPT); no secrets anywhere in the injected text.
 */

import { clientAdapter } from "./adapter.js";
import { ANCHOR_FRACTION } from "./spy.js";
import { session } from "./storage.js";

export const DIR_KEY = "pr-review:dir";
export const ON_KEY = "pr-review:on";
/** An older version stored the drawer's HTML here and restored it as markup. It is never read any more; the head script only deletes it. */
export const LEGACY_DRAWER_HTML_KEY = "pr-review:drawer-html";
/** Where the real drawer keeps its own size and state (the placeholder reads the same keys, as validated numbers and booleans only). */
export const WIDTH_KEY = "pr-review:width";
export const COLLAPSED_KEY = "pr-review:collapsed";
export const DOCK_KEY = "pr-review:dock";
export const SKELETON_MIN_W = 280;
export const SKELETON_DEFAULT_W = 380;
export const SKELETON_RAIL_W = 34;

/** Constant CSS of the placeholder drawer: a frame, a header line and a few quiet rows. No text, nothing from storage. */
export const SKELETON_CSS = [
  ":host{all:initial}",
  "*{box-sizing:border-box}",
  ".sk{position:fixed;top:0;right:0;bottom:0;width:var(--sk-w,380px);max-width:95vw;overflow:hidden;background:var(--sl-color-bg-nav,var(--sl-color-bg,Canvas));border-radius:12px 0 0 12px;pointer-events:none}",
  ".sk-head{display:grid;gap:8px;padding:16px}",
  ".sk-bar{height:10px;border-radius:5px;background:var(--sl-color-gray-6,rgba(128,128,128,.2))}",
  ".sk-rows{display:grid;gap:12px;padding:8px 16px}",
  ".sk-row{height:16px;border-radius:6px;background:var(--sl-color-gray-6,rgba(128,128,128,.2))}",
  ".sk.col .sk-head,.sk.col .sk-rows{display:none}",
].join("");
/** The browser's previous history.scrollRestoration, saved while a change navigation sets it to "manual". */
export const SR_KEY = "pr-review:sr";
/** The page's code-line selector (a plain string, never code), kept for the head script of the next page (it runs before any module). The offset rule is NOT persisted: the head script positions approximately with the default rule and the loaded client adapter corrects it. */
export const CL_KEY = "pr-review:code-lines";
export type Direction = "forward" | "backward";

/** Elements that get a view-transition-name, only for the duration of a transition. */
export const VT_NAMES: Record<string, string> = {
  "pr-header": "header.header",
  "pr-sidebar-l": ".sidebar-pane",
  "pr-sidebar-r": ".right-sidebar-container",
  "pr-main": ".main-pane",
  "pr-drawer": "pr-review-host",
};

const STILL = ["pr-header", "pr-sidebar-l", "pr-sidebar-r", "pr-drawer"];

/** The stylesheet: opt-in rule, still chrome, sliding main content, reduced-motion off-switch. */
export const VT_CSS = [
  "@view-transition{navigation:auto}",
  "::view-transition-group(root){animation-duration:.08s}",
  ...STILL.map((n) => `::view-transition-old(${n}){display:none}::view-transition-new(${n}){animation:none}::view-transition-group(${n}){animation:none}`),
  "::view-transition-old(pr-main){animation:pr-vt-out .08s ease-in both}",
  "::view-transition-new(pr-main){animation:pr-vt-in .12s ease-out both}",
  "@keyframes pr-vt-out{to{opacity:0;transform:translateX(var(--pr-vt-out,0))}}",
  "@keyframes pr-vt-in{from{opacity:0;transform:translateX(var(--pr-vt-in,0))}}",
  "html:active-view-transition-type(forward){--pr-vt-out:-24px;--pr-vt-in:24px}",
  "html:active-view-transition-type(backward){--pr-vt-out:24px;--pr-vt-in:-24px}",
  "@media (prefers-reduced-motion:reduce){::view-transition-group(*),::view-transition-old(*),::view-transition-new(*){animation:none!important}}",
].join("\n");

/**
 * Tiny synchronous head script (classic, ES5). It runs before first render and:
 *  - appends <style data-pr-review-vt> (the opt-in) only when review mode is on;
 *  - in pageswap/pagereveal sets view-transition-name inline on the page chrome and removes it when the transition is
 *    finished (no permanent names: they would create stacking contexts);
 *  - adds the forward/backward direction as a transition type;
 *  - reads the pending change request once at the top (the drawer module may consume it before pagereveal fires);
 *  - on a pending change navigation: drops any #fragment and sets scrollRestoration=manual (nothing but us may scroll;
 *    the previous value is kept in sessionStorage and restored as soon as the navigation has settled, and on any page
 *    reached with review mode off),
 *    holds the first render until the document is fully parsed (link rel=expect to an id that never exists: Chrome lifts
 *    the block when parsing ends) so the target is in the DOM at pagereveal, and exposes window.__PR_VT__, a promise that
 *    settles when the transition finished (or immediately without one; capped at 3 s);
 *  - on the new page, builds a static placeholder drawer (DOM APIs only; width, collapsed and dock state read as validated numbers and booleans, no stored text or markup) so the transition has something to morph to, and scrolls the
 *    target change to the centre before the first frame. That scroll is the one authoritative positioning step;
 *    the drawer only makes a bounded fine adjustment afterwards (or does the single scroll itself when this one did not
 *    happen, e.g. no view-transition support).
 */
export const VT_HEAD_SCRIPT = `(function(){try{
var S=sessionStorage;try{S.removeItem(${JSON.stringify(LEGACY_DRAWER_HTML_KEY)})}catch(x){}var SR=S.getItem(${JSON.stringify(SR_KEY)});if(SR){try{history.scrollRestoration=SR}catch(x){}S.removeItem(${JSON.stringify(SR_KEY)})}
if(S.getItem(${JSON.stringify(ON_KEY)})!=="1")return;
var G=S.getItem("pr-review:goto");
var st=document.createElement("style");st.setAttribute("data-pr-review-vt","");st.textContent=${JSON.stringify(VT_CSS)};(document.head||document.documentElement).appendChild(st);
if(G){try{S.setItem(${JSON.stringify(SR_KEY)},history.scrollRestoration);history.scrollRestoration="manual"}catch(x){}if(location.hash)try{history.replaceState(history.state,"",location.pathname+location.search)}catch(x){}var ex=document.createElement("link");ex.rel="expect";ex.href="#pr-review-none";ex.setAttribute("blocking","render");(document.head||document.documentElement).appendChild(ex);window.__PR_VT__=new Promise(function(r){window.__PR_VT_DONE__=r;setTimeout(r,3000)});window.__PR_VT__.then(function(){var p=S.getItem(${JSON.stringify(SR_KEY)});if(p){try{history.scrollRestoration=p}catch(x){}S.removeItem(${JSON.stringify(SR_KEY)})}})}
var CS=".ec-line";try{var CC=JSON.parse(S.getItem(${JSON.stringify(CL_KEY)})||"null");if(CC&&typeof CC.sel==="string"&&CC.sel.length<200)CS=CC.sel}catch(x){}
var SEL=${JSON.stringify(VT_NAMES)};
function nameAll(){var a=[],k,e;for(k in SEL){e=document.querySelector(SEL[k]);if(e){e.style.setProperty("view-transition-name",k);a.push(e)}}return a}
function clearAll(a){for(var i=0;i<a.length;i++){a[i].style.removeProperty("view-transition-name");if(a[i].getAttribute("style")==="")a[i].removeAttribute("style")}}
function dir(){try{var d=JSON.parse(S.getItem(${JSON.stringify(DIR_KEY)})||"null");return d&&Date.now()-d.t<15000?d.dir:null}catch(x){return null}}
function prep(vt){var d=dir();if(d)try{vt.types.add(d)}catch(x){}var a=nameAll(),f=function(){clearAll(a)};vt.finished.then(f,f);var dn=window.__PR_VT_DONE__;if(dn)vt.finished.then(dn,dn)}
function align(t){var hb=document.querySelector("header.header"),hh=hb?Math.min(200,Math.max(0,hb.getBoundingClientRect().bottom)):0,ay=Math.round(hh+${ANCHOR_FRACTION}*(innerHeight-hh)),r=t.getBoundingClientRect(),off=Math.min(24,Math.max(4,r.height/2)),sp=parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop)||0;t.style.setProperty("scroll-margin-top",Math.max(0,ay-off-sp)+"px");t.scrollIntoView({block:"start",behavior:"instant"});t.style.removeProperty("scroll-margin-top");if(t.getAttribute("style")==="")t.removeAttribute("style")}
function qsa(n,sel){try{return n.querySelectorAll(sel)}catch(x){return n.querySelectorAll(".ec-line")}}
function early(){try{var g=G&&JSON.parse(G);if(!g||!g.lo)return;var els=document.querySelectorAll("[data-pr-src]"),hit=null,i,e,r,a,b;
if(g.kind==="image"){var im=document.querySelectorAll("img[data-pr-src]");for(i=0;i<im.length&&!hit;i++){e=im[i];if(e.getAttribute("data-pr-src")!==g.path)continue;r=/^(\\d+)(?:-(\\d+))?$/.exec(e.getAttribute("data-pr-lines")||"");if(!r)continue;a=+r[1];b=r[2]?+r[2]:a;if(a<=g.lo&&g.lo<=b)hit=e}}
for(i=0;i<els.length&&!hit;i++){e=els[i];if(e.getAttribute("data-pr-src")!==g.path)continue;r=/^(\\d+)(?:-(\\d+))?$/.exec(e.getAttribute("data-pr-lines")||"");if(!r)continue;a=+r[1];b=r[2]?+r[2]:a;
if(g.del?((a<=g.lo&&g.lo<=b&&g.lo>0)||a>=g.lo):(a<=g.hi&&g.lo<=b))hit=e}
if(!hit)return;var t=hit,cl=hit.getAttribute("data-pr-code-lines");
if(cl){var m=/^(\\d+)/.exec(hit.getAttribute("data-pr-lines")||""),ls=qsa(hit,CS),off=+cl-ls.length,k,ln;if(m)for(k=0;k<ls.length;k++){ln=+m[1]+1+k+off;if(g.del?ln>=g.lo:(ln>=g.lo&&ln<=g.hi)){t=ls[k];break}}}
align(t);window.__PR_EARLY__=true}catch(x){}}
function skeleton(){try{if(document.querySelector("pr-review-host")||!document.body)return;
var L=localStorage,w=parseInt(L.getItem(${JSON.stringify(WIDTH_KEY)}),10);if(!(w>0))w=${SKELETON_DEFAULT_W};w=Math.max(${SKELETON_MIN_W},Math.min(w,Math.round(innerWidth*0.9)));
var c=L.getItem(${JSON.stringify(COLLAPSED_KEY)}),col=c==="1"||(c===null&&innerWidth<1200),dock=L.getItem(${JSON.stringify(DOCK_KEY)})==="1",px=(col?${SKELETON_RAIL_W}:w)+"px";
var h=document.createElement("pr-review-host");h.setAttribute("data-placeholder","");h.setAttribute("inert","");h.style.cssText="all: initial;";
var r=h.attachShadow({mode:"open"}),st=document.createElement("style");st.textContent=${JSON.stringify(SKELETON_CSS)};r.appendChild(st);
var a=document.createElement("aside");a.className=col?"sk col":"sk";a.style.setProperty("--sk-w",px);
var hd=document.createElement("div");hd.className="sk-head";var i,e;for(i=0;i<3;i++){e=document.createElement("div");e.className="sk-bar";e.style.width=[70,45,60][i]+"%";hd.appendChild(e)}
var rows=document.createElement("div");rows.className="sk-rows";for(i=0;i<8;i++){e=document.createElement("div");e.className="sk-row";rows.appendChild(e)}
a.appendChild(hd);a.appendChild(rows);r.appendChild(a);document.body.appendChild(h);
if(dock)document.documentElement.style.paddingInlineEnd=px}catch(x){}}
addEventListener("pageswap",function(e){if(e.viewTransition)prep(e.viewTransition)});
addEventListener("pagereveal",function(e){var vt=e.viewTransition;if(!vt){if(window.__PR_VT_DONE__)window.__PR_VT_DONE__();return}skeleton();early();prep(vt);S.removeItem(${JSON.stringify(DIR_KEY)})});
}catch(x){}})();`;

/** Record which way the next cross-page change navigation goes (read by the head script on both pages). */
export function setDirection(dir: Direction | null, store: Pick<Storage, "setItem" | "removeItem"> = session(), now = Date.now()) {
  if (!dir) store.removeItem(DIR_KEY);
  else {
    store.setItem(DIR_KEY, JSON.stringify({ dir, t: now }));
    persistCodeLines(store);
  }
}
/** Hand the adapter's code-line selector (data only) to the next page's head script. Never an executable offset function. */
export function persistCodeLines(store: Pick<Storage, "setItem">): void {
  try {
    const sel = clientAdapter().codeLineSelector;
    if (typeof sel === "string") store.setItem(CL_KEY, JSON.stringify({ sel }));
  } catch {
    /* ignore */
  }
}
export function readDirection(store: Pick<Storage, "getItem"> = session(), now = Date.now()): Direction | null {
  try {
    const d = JSON.parse(store.getItem(DIR_KEY) ?? "null");
    return d && now - d.t < 15000 && (d.dir === "forward" || d.dir === "backward") ? d.dir : null;
  } catch {
    return null;
  }
}

/** forward when the target change comes later in GitHub order than where the reviewer is now. */
export function directionBetween(
  files: Array<{ path: string; url?: string; hunks: Array<{ index: number }> }>,
  from: { path: string; hunkIndex: number } | null,
  pagePath: string,
  to: { path: string; hunkIndex: number },
): Direction {
  const pos = (path: string, hunk: number) => {
    const fi = files.findIndex((f) => f.path === path);
    const hi = files[fi]?.hunks.findIndex((h) => h.index === hunk) ?? 0;
    return fi * 100000 + Math.max(0, hi);
  };
  let a: number;
  if (from) a = pos(from.path, from.hunkIndex);
  else {
    const norm = (p: string) => (p.endsWith("/") ? p : p + "/");
    const fi = files.findIndex((f) => f.url && norm(f.url) === norm(pagePath));
    a = fi < 0 ? -1 : fi * 100000;
  }
  return pos(to.path, to.hunkIndex) >= a ? "forward" : "backward";
}

const STYLE_ATTR = "data-pr-review-vt";
/** Add the opt-in style after review mode is switched on without a reload. Idempotent. */
export function ensureVtStyle(doc: Document = document) {
  if (doc.querySelector(`style[${STYLE_ATTR}]`)) return;
  const st = doc.createElement("style");
  st.setAttribute(STYLE_ATTR, "");
  st.textContent = VT_CSS;
  (doc.head ?? doc.documentElement).appendChild(st);
}
export function removeVtStyle(doc: Document = document) {
  doc.querySelectorAll(`style[${STYLE_ATTR}]`).forEach((s) => s.remove());
}

/** Put history.scrollRestoration back to what it was before a review-mode change navigation (idempotent). */
export function restoreScrollRestoration(store: Pick<Storage, "getItem" | "removeItem"> = session(), h: Pick<History, "scrollRestoration"> = history) {
  try {
    const prev = store.getItem(SR_KEY);
    if (prev === "auto" || prev === "manual") h.scrollRestoration = prev;
    store.removeItem(SR_KEY);
  } catch {
    /* ignore */
  }
}
