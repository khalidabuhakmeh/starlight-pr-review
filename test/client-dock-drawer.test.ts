// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = { status: vi.fn(), state: vi.fn(), threads: vi.fn() };
vi.mock("../src/client/api.js", () => ({
  api: new Proxy({}, { get: (_t, k: string) => (api as any)[k] }),
  isMock: () => true,
  bootstrap: async () => ({ secret: "s", prefix: "/__pr-review" }),
}));
const { Drawer } = await import("../src/client/drawer.js");
const { BAR_ATTR } = await import("../src/client/dock.js");

const rect = () => ({ top: 0, left: 0, width: innerWidth, height: 56, right: innerWidth, bottom: 56, x: 0, y: 0, toJSON() {} }) as DOMRect;
const addBar = (id: string) => {
  const h = document.createElement("header");
  h.id = id;
  h.className = "renamed-bar";
  h.style.position = "fixed";
  h.style.top = "0";
  h.getBoundingClientRect = rect;
  const wrap = document.createElement("div");
  wrap.append(h);
  document.body.append(wrap);
  return h;
};
let drawer: InstanceType<typeof Drawer> | undefined;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  document.body.innerHTML = "";
  api.threads.mockResolvedValue({ threads: [], reviews: [], comments: [], fetchedAt: "", cached: false });
});
afterEach(() => {
  drawer?.destroy();
  drawer = undefined;
});
const marked = () => [...document.querySelectorAll(`[${BAR_ATTR}]`)].map((e) => e.id);

describe("dock page bars", () => {
  it("rescans after a navigation swap, and undock and destroy remove every marker", () => {
    addBar("a");
    drawer = new Drawer();
    document.body.append(drawer.host);
    drawer.setDocked(true, false);
    expect(marked()).toEqual(["a"]);
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(true);
    document.getElementById("a")!.parentElement!.remove(); // a view-transition swap replaces the site's bar
    addBar("b");
    drawer.refresh();
    expect(marked()).toEqual(["b"]);
    drawer.setDocked(false, false);
    expect(marked()).toEqual([]);
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(false);
    drawer.setDocked(true, false);
    expect(marked()).toEqual(["b"]);
    drawer.destroy();
    expect(marked()).toEqual([]);
    expect(document.documentElement.hasAttribute("data-pr-review-dock")).toBe(false);
    expect(document.documentElement.style.getPropertyValue("--prr-dock-w")).toBe("");
  });
});
