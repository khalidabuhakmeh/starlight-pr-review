/** Page entry (injected via injectScript('page')). Dev-only; mounts the drawer when review mode is on. */
import site, { theme } from "virtual:starlight-pr-review/client-adapter";
import { installClientAdapter } from "./adapter.js";
import { Drawer } from "./drawer.js";
import { ensureVtStyle, removeVtStyle, restoreScrollRestoration } from "./vt.js";
import { session } from "./storage.js";

installClientAdapter(site, theme);

export const ON_KEY = "pr-review:on";
let drawer: Drawer | undefined;

// The session secret is fetched lazily by api.ts (GET <prefix>/bootstrap) the first time the drawer talks to the API,
// i.e. only while review mode is on. With review mode off this module makes no requests at all.
function sync() {
  doSync();
}

function doSync() {
  const on = session().getItem(ON_KEY) === "1";
  if (on && !drawer) {
    ensureVtStyle();
    drawer = new Drawer();
    if (!drawer.host.isConnected) document.body.append(drawer.host);
    void drawer.load();
  } else if (!on && drawer) {
    drawer.destroy();
    drawer = undefined;
    removeVtStyle();
    restoreScrollRestoration();
  } else if (!on) {
    document.querySelectorAll("pr-review-host[data-placeholder]").forEach((h) => h.remove());
    removeVtStyle();
    restoreScrollRestoration(); // a page reached outside review mode never keeps "manual"
  } else if (on && drawer) {
    // view transitions can swap the body; re-attach and refresh
    if (!drawer.host.isConnected) document.body.append(drawer.host);
    drawer.refresh();
  }
}

if (!(window as any).__PR_REVIEW_MAIN__) {
  (window as any).__PR_REVIEW_MAIN__ = true;
  window.addEventListener("pr-review:toggle", sync);
  document.addEventListener("astro:page-load", sync);
  document.addEventListener("astro:after-swap", sync);
  window.addEventListener("popstate", () => setTimeout(sync, 0));
  window.addEventListener("pageshow", sync);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", sync);
  else sync();
}
