// Regression check for deep cross-page change navigation in review mode (T1.18).
//
//   1. Start the review server for sandbox PR #1 (DRY_RUN):
//        starlight-pr-review --repo owner/name <pr> [--site <dir>]
//      for a PR that changes two pages, and read the port from Astro's `Local http://localhost:<port>/` line.
//   2. npm run test:vt-scroll -- --base http://localhost:<port> --file-a <path suffix> --url-a <route> --file-b <path suffix> --url-b <route> [--runs 40]
//      (file-* is the end of a changed file's repo path as listed in the drawer; url-* is the route it renders at, e.g. /guides/a/)
//      (uses system Chrome through Playwright; if `playwright` is not installed locally, run it with
//       `npx -y -p playwright@1 node scripts/vt-scroll.mjs --base ...`).
//
// What it does: alternates between the first change of file A and the LAST change of file B (ideally a long page, so the target is deep
// several thousand px down) by clicking the drawer's change links, `--runs` times each. On every new document it samples
// scrollY and the target block's rect every animation frame from navigation start until 1.5 s after the view transition
// finished (or 3 s). A run passes when:
//   - there is at most ONE large move (> 50 px between frames): the initial positioning;
//   - there is NO move > 50 px after the transition finished;
//   - the target ends inside the centre band (|centre - viewport middle| <= 25% of the viewport height).
// Exit code 1 and a per-run dump of the failing samples otherwise. Refuses to run against ports 4321 and 4400.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base", process.env.VT_BASE ?? "");
const RUNS = Number(arg("runs", "40"));
const FILE_A = arg("file-a", ""), URL_A = arg("url-a", ""), FILE_B = arg("file-b", ""), URL_B = arg("url-b", "");
if (!BASE || !FILE_A || !URL_A || !FILE_B || !URL_B) { console.error("usage: test:vt-scroll -- --base http://localhost:<port> --file-a <suffix> --url-a </route/> --file-b <suffix> --url-b </route/> [--runs 40]"); process.exit(2); }
{ const port = new URL(BASE).port; if (port === "4400" || port === "4321") { console.error(`refusing to run against port ${port}`); process.exit(2); } }

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  if (!found) { console.error("playwright not found: run via `npx -y -p playwright@1 node scripts/vt-scroll.mjs --base ...`"); process.exit(2); }
  chromium = require(found).chromium;
}

const BIG = 50;

const browser = await chromium.launch({ channel: "chrome" });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 950 } });
const page = await ctx.newPage();
await page.addInitScript(() => {
  // per-document sampler: from navigation start until 1.5 s after the transition finished
  const goto = (() => { try { return JSON.parse(sessionStorage.getItem("pr-review:goto") || "null"); } catch { return null; } })();
  if (!goto || !goto.lo) return;
  const run = { url: location.pathname, goto, samples: [], finishedAt: null, revealAt: null, vt: null };
  const t0 = performance.now();
  const find = () => {
    for (const e of document.querySelectorAll("[data-pr-src]")) {
      if (e.getAttribute("data-pr-src") !== goto.path) continue;
      const m = /^(\d+)(?:-(\d+))?$/.exec(e.getAttribute("data-pr-lines") || ""); if (!m) continue;
      const a = +m[1], b = m[2] ? +m[2] : a;
      if (goto.del ? (a <= goto.lo && goto.lo <= b && goto.lo > 0) || a >= goto.lo : a <= goto.hi && goto.lo <= b) return e;
    }
    return null;
  };
  addEventListener("pagereveal", (e) => { run.revealAt = performance.now() - t0; run.vt = !!e.viewTransition; e.viewTransition?.finished.then(() => (run.finishedAt = performance.now() - t0), () => (run.finishedAt = performance.now() - t0)); });
  const save = () => { const all = JSON.parse(sessionStorage.getItem("vt-runs") || "[]"); all.push(run); sessionStorage.setItem("vt-runs", JSON.stringify(all)); };
  let el = null;
  const tick = () => {
    const now = performance.now() - t0;
    el = el && el.isConnected ? el : find();
    const r = el?.getBoundingClientRect();
    run.samples.push([Math.round(now), Math.round(scrollY), r ? Math.round(r.top + r.height / 2) : null]);
    const end = run.finishedAt != null ? run.finishedAt + 1500 : 3500;
    if (now < end && now < 6000) requestAnimationFrame(tick); else { run.vh = innerHeight; save(); }
  };
  requestAnimationFrame(tick);
});
const sh = (s) => page.locator(`pr-review-host >> ${s}`);
await page.goto(BASE + URL_B, { waitUntil: "load" });
await page.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); sessionStorage.removeItem("vt-runs"); });
await page.reload({ waitUntil: "load" });
await sh(".file").first().waitFor({ timeout: 90000 });

async function clickChange(file, nth) {
  const row = sh(`li.file[data-path$='${file}']`);
  if (!(await row.locator("button.change-link").count())) await row.locator("button.twisty").click();
  const link = row.locator("button.change-link");
  await link[nth === "last" ? "last" : "first"]().click();
}
for (let i = 0; i < RUNS; i++) {
  await clickChange(FILE_A, "first");
  await page.waitForURL(`**${URL_A}**`); await sh(".hl").waitFor({ timeout: 60000 }); await page.waitForTimeout(1800);
  await clickChange(FILE_B, "last");
  await page.waitForURL(`**${URL_B}**`); await sh(".hl").waitFor({ timeout: 60000 }); await page.waitForTimeout(1800);
}
const runs = JSON.parse(await page.evaluate(() => sessionStorage.getItem("vt-runs") || "[]"));
await browser.close();

let failed = 0, deep = 0, worstAfter = 0, bigMoves = 0;
for (const [n, r] of runs.entries()) {
  const big = []; let after = 0;
  for (let k = 1; k < r.samples.length; k++) {
    const d = Math.abs(r.samples[k][1] - r.samples[k - 1][1]);
    if (d > BIG) { big.push([r.samples[k][0], d]); if (r.finishedAt != null && r.samples[k][0] > r.finishedAt) after = Math.max(after, d); }
  }
  const last = r.samples[r.samples.length - 1];
  const centreOff = last[2] == null ? Infinity : Math.abs(last[2] - r.vh / 2);
  const reasons = [];
  if (big.length > 1) reasons.push(`${big.length} large moves ${JSON.stringify(big)}`);
  if (after > BIG) reasons.push(`move of ${after}px after the transition finished`);
  if (centreOff > r.vh * 0.25) reasons.push(`target ${Math.round(centreOff)}px from the centre`);
  if (r.url.endsWith(URL_B)) deep++;
  worstAfter = Math.max(worstAfter, after); bigMoves += big.length;
  if (reasons.length) { failed++; console.log(`FAIL run ${n} (${r.url}, vt=${r.vt}): ${reasons.join("; ")}`); console.log("  first samples [t, scrollY, targetCentre]:", JSON.stringify(r.samples.slice(0, 16))); }
}
console.log(JSON.stringify({ navigations: runs.length, deep, failed, largeMovesTotal: bigMoves, worstMoveAfterFinishPx: worstAfter }));
process.exit(failed || runs.length < RUNS * 2 ? 1 : 0);
