// Real-browser check of the composer takeover: the Save/Cancel row must stay fully in the viewport, never overlap the
// fields, and the last field must be reachable above it. Run against your own dev instance (never the user's):
//   npm run test:composer-layout -- --base http://localhost:4402 --page /guides/getting-started/ [--file <path suffix>] [--out dir]
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base", "http://localhost:4402");
const PAGE = arg("page", "");
if (!PAGE) { console.error("usage: test:composer-layout -- --base http://localhost:<port> --page /<route>/ [--out dir]  (a page that has changes in the PR under review)"); process.exit(2); }
const FILE = arg("file", ""); // optional: end of the changed file path to open (default: the first file)
const OUT = arg("out", process.env.TMPDIR ?? ".");
const port = new URL(BASE).port;
if (port === "4400" || port === "4321") throw new Error(`refusing to touch port ${port}`);

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  chromium = createRequire(import.meta.url)(found).chromium;
}

const browser = await chromium.launch({ channel: "chrome" });
const failures = [];
for (const [w, h] of [[1024, 700], [1440, 900]]) for (const theme of ["light", "dark"]) {
  const tag = `${w}x${h}-${theme}`;
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await page.addInitScript((t) => { localStorage.setItem("starlight-theme", t); localStorage.setItem("pr-review:collapsed", "0"); }, theme);
  await page.goto(BASE + PAGE, { waitUntil: "load" });
  await page.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
  const sh = (s) => page.locator(`pr-review-host >> ${s}`);
  await sh(".file").first().waitFor({ timeout: 90000 });
  await page.waitForTimeout(800);
  // a real change: open the diff of the first body change and comment on a line of it
  const toggle = (FILE ? sh(`li.file[data-path$='${FILE}'] .twisty`) : sh("li.file .twisty")).first();
  if ((await toggle.textContent()).includes("▸")) await toggle.click();
  await sh("li.change .change-diff-btn").nth(1).click();
  const plus = sh(".pdv button.pdv-plus[data-side=RIGHT]").first();
  await plus.waitFor({ timeout: 30000 });
  await plus.click({ force: true });
  await sh(".composer .composer-foot").waitFor();
  await page.waitForTimeout(600);
  // expand every disclosure, then grow the textarea
  await page.evaluate(() => {
    const c = document.querySelector("pr-review-host").shadowRoot.querySelector(".composer");
    c.querySelectorAll("details").forEach((d) => { if (!d.hidden) d.open = true; });
  });
  await sh(".composer textarea:not(.mono)").fill(Array.from({ length: 40 }, (_, i) => `Line ${i + 1} of a long review comment that wraps around when the drawer is narrow.`).join("\n"));
  // a suggestion adds the exact source lines as one more (tall) field
  const sug = sh(".composer .suggest-btn");
  if (await sug.isVisible()) { await sug.click(); await page.waitForTimeout(1500); }
  const m = await page.evaluate(() => {
    const root = document.querySelector("pr-review-host").shadowRoot;
    const c = root.querySelector(".composer");
    const foot = c.querySelector(".composer-foot");
    const scroll = c.querySelector(".composer-scroll");
    const r = (e) => { const b = e.getBoundingClientRect(); return { top: b.top, bottom: b.bottom, left: b.left, right: b.right }; };
    const fields = [...scroll.querySelectorAll("textarea, input, summary, pre, .classify")].filter((e) => e.getClientRects().length && !e.closest("details:not([open]):not(summary)") || e.tagName === "SUMMARY");
    const visibleKids = [...scroll.children].filter((e) => e.getClientRects().length);
    const out = { vh: innerHeight, foot: r(foot), scrollable: scroll.scrollHeight > scroll.clientHeight + 1, ta: r(c.querySelector("textarea:not(.mono)")) };
    scroll.scrollTop = 0;
    out.taOverlapsFoot = out.ta.bottom > out.foot.top + 0.5 && out.ta.top < out.foot.bottom;
    scroll.scrollTop = scroll.scrollHeight;
    const last = visibleKids[visibleKids.length - 1];
    out.lastBottom = last.getBoundingClientRect().bottom;
    out.footTopAfter = foot.getBoundingClientRect().top;
    return out;
  });
  await page.screenshot({ path: `${OUT}/composer-${tag}.png` });
  const bad = [];
  if (m.foot.top < 0 || m.foot.bottom > m.vh + 0.5) bad.push(`Save/Cancel row outside the viewport (${m.foot.top}..${m.foot.bottom} of ${m.vh})`);
  if (m.taOverlapsFoot) bad.push("the textarea overlaps the Save/Cancel row");
  if (m.lastBottom > m.footTopAfter + 0.5) bad.push(`the last field ends at ${m.lastBottom}, under the Save/Cancel row (${m.footTopAfter})`);
  console.log(`${bad.length ? "FAIL" : "ok  "} ${tag}: foot ${Math.round(m.foot.top)}-${Math.round(m.foot.bottom)} of ${m.vh}, last field bottom ${Math.round(m.lastBottom)}, scrollable=${m.scrollable}${bad.length ? " :: " + bad.join("; ") : ""}`);
  failures.push(...bad.map((b) => `${tag}: ${b}`));
  await ctx.close();
}
await browser.close();
if (failures.length) { console.error(failures.join("\n")); process.exit(1); }
console.log("composer layout: OK");
