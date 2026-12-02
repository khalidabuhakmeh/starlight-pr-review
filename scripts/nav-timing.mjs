// Navigation timing for the review UI (not a test). Times page switches and the time to the highlight and to an open diff modal.
//   npx -y -p playwright@1 node scripts/nav-timing.mjs --base http://127.0.0.1:<port> [--slow-diff <ms>]
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base"); const SLOW = Number(arg("slow-diff", "0"));
if (!BASE || ["4321", "4400", "4401"].includes(new URL(BASE).port)) { console.error("usage: --base http://127.0.0.1:<port> (never 4321/4400/4401)"); process.exit(2); }
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  chromium = createRequire(import.meta.url)(found).chromium;
}
const b = await chromium.launch({ channel: "chrome" });
const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
const reqs = []; let t0 = 0;
p.on("request", (r) => { if (r.url().includes("/__pr-review/")) r._t = Date.now(); });
p.on("requestfinished", (r) => { if (r._t) reqs.push({ path: new URL(r.url()).pathname.replace("/__pr-review", ""), start: r._t - t0, ms: Date.now() - r._t }); });
if (SLOW) await p.route("**/__pr-review/diff*", async (r) => { await new Promise((x) => setTimeout(x, SLOW)); await r.continue(); });
await p.goto(BASE + "/guides/configuration/", { waitUntil: "networkidle" });
await p.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
const root = () => p.evaluate(() => document.querySelector("pr-review-host")?.shadowRoot ? 1 : 0);
await p.waitForFunction(() => document.querySelector("pr-review-host")?.shadowRoot?.querySelector("li.file"), null, { timeout: 60000 });
await p.waitForTimeout(1500);
const since = () => Date.now() - t0;
const waitFor = async (fn, label) => { try { await p.waitForFunction(fn, null, { timeout: 15000, polling: 16 }); return since(); } catch { return `timeout(${label})`; } };
const out = [];
// A. switch pages through the drawer's change rows (cross-page goto): every page file's first change, in turn
const files = await p.evaluate(() => [...document.querySelector("pr-review-host").shadowRoot.querySelectorAll("li.file[data-path]")].filter((li) => li.querySelector(".twisty:not([disabled])")).map((li) => li.dataset.path));
const hrefOf = async (f) => p.evaluate((f) => document.querySelector("pr-review-host").shadowRoot.querySelector(`li.file[data-path="${f}"] a.link`).getAttribute("href"), f);
for (const file of files.slice(0, 6)) {
  await p.evaluate(() => { const r = document.querySelector("pr-review-host").shadowRoot; r.querySelector(".hl")?.remove(); });
  await p.evaluate((f) => { const r = document.querySelector("pr-review-host").shadowRoot; const li = r.querySelector(`li.file[data-path="${f}"]`); const tw = li?.querySelector(".twisty"); if (tw && tw.getAttribute("aria-expanded") === "false") tw.click(); }, file);
  await p.waitForTimeout(200);
  reqs.length = 0; t0 = Date.now();
  const nav = p.waitForURL((u) => true, { timeout: 15000 }).catch(() => {});
  await p.evaluate((f) => { const r = document.querySelector("pr-review-host").shadowRoot; r.querySelector(`li.file[data-path="${f}"] button.change-link`).click(); }, file);
  const tPre = since();
  await p.waitForLoadState("domcontentloaded");
  const tList = await waitFor(() => document.querySelector("pr-review-host")?.shadowRoot?.querySelector("li.file"), "list");
  const got = await p.evaluate(() => new Promise((res) => { const t = performance.now(); const r = () => document.querySelector("pr-review-host")?.shadowRoot; const iv = setInterval(() => { const x = r(); if (x?.querySelector(".hl")) { clearInterval(iv); res({ kind: "highlight", at: Math.round(performance.now()) }); } else if (x?.querySelector(".dm .pdv-row")) { clearInterval(iv); res({ kind: "modal+diff", at: Math.round(performance.now()) }); } else if (performance.now() - t > 8000) { clearInterval(iv); res({ kind: "none" }); } }, 8); }));
  const tDone = since();
  out.push(`-> ${file.split("/").slice(-2).join("/")}: drawer list ${tList}ms · ${got.kind} at ${tDone}ms (page time ${got.at}ms since load)`);
  for (const r of reqs.sort((a, c) => a.start - c.start)) out.push(`     ${r.path.padEnd(14)} +${r.start}ms took ${r.ms}ms`);
  await p.evaluate(() => { const r = document.querySelector("pr-review-host")?.shadowRoot; r?.querySelector(".dm-close")?.click(); });
  await p.waitForTimeout(600);
}
// B. Diff button on a change row (same page): time to the modal frame and to the diff
await p.evaluate(() => { const r = document.querySelector("pr-review-host").shadowRoot; r.querySelector("li.change .change-diff-btn").click(); t = performance.now(); window.__t = performance.now(); });
t0 = Date.now();
const tFrame = await waitFor(() => document.querySelector("pr-review-host")?.shadowRoot?.querySelector(".dm"), "frame");
const tRows = await waitFor(() => document.querySelector("pr-review-host")?.shadowRoot?.querySelector(".dm .pdv-row"), "diff rows");
out.push(`Diff button (first open): modal frame ${tFrame}ms · diff rows ${tRows}`);
await b.close();
console.log(out.join("\n"));
