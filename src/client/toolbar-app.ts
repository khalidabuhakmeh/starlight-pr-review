import { defineToolbarApp } from "astro/toolbar";
import { session } from "./storage.js";

const KEY = "pr-review:on";

/** The toolbar app only flips review mode; the page script (client/main.ts) owns the drawer. */
export default defineToolbarApp({
  init(_canvas, app) {
    if (session().getItem(KEY) === "1") app.toggleState({ state: true });
    app.onToggled(({ state }) => {
      if (state) session().setItem(KEY, "1");
      else session().removeItem(KEY);
      window.dispatchEvent(new CustomEvent("pr-review:toggle", { detail: { on: state } }));
    });
  },
});
