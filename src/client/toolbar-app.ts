import { defineToolbarApp } from "astro/toolbar";

const KEY = "pr-review:on";

/** The toolbar app only flips review mode; the page script (client/main.ts) owns the drawer. */
export default defineToolbarApp({
  init(_canvas, app) {
    if (sessionStorage.getItem(KEY) === "1") app.toggleState({ state: true });
    app.onToggled(({ state }) => {
      if (state) sessionStorage.setItem(KEY, "1");
      else sessionStorage.removeItem(KEY);
      window.dispatchEvent(new CustomEvent("pr-review:toggle", { detail: { on: state } }));
    });
  },
});
