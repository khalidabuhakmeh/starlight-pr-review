// Before/after screenshots of the review UI on a many-change PR (not a test).
//   npx -y -p playwright@1 node scripts/polish-shots.mjs --base http://127.0.0.1:<port> --page /guides/configuration/ --out <dir> --tag before-
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base"), PAGE = arg("page", "/"), OUT = arg("out"), TAG = arg("tag", "");
if (!BASE || !OUT) { console.error("usage: --base http://127.0.0.1:<port> --page /route/ --out <dir> [--tag before-]"); process.exit(2); }
if (["4321", "4400", "4401"].includes(new URL(BASE).port)) throw new Error("refusing that port");
fs.mkdirSync(OUT, { recursive: true });
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  chromium = createRequire(import.meta.url)(found).chromium;
}
const browser = await chromium.launch({ channel: "chrome" });
const log = [];
for (const [w, h] of [[1440, 900], [1024, 700]]) for (const theme of ["light", "dark"]) {
  const tag = `${w}x${h}-${theme}`;
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await page.addInitScript(([t]) => { localStorage.setItem("starlight-theme", t); localStorage.setItem("pr-review:collapsed", "0"); localStorage.removeItem("pr-review:hint-seen"); localStorage.removeItem("pr-review:hint-sessions"); }, [theme]);
  await page.goto(BASE + PAGE, { waitUntil: "load" });
  await page.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
  const sh = (s) => page.locator(`pr-review-host >> ${s}`);
  await sh(".file").first().waitFor({ timeout: 90000 });
  await page.waitForTimeout(1500);
  const drawer = { x: Math.max(0, w - 380), y: 0, width: Math.min(380, w), height: h };
  await page.screenshot({ path: `${OUT}/${TAG}panel-${tag}.png` });
  await page.screenshot({ path: `${OUT}/${TAG}header-${tag}.png`, clip: { ...drawer, height: 260 } });
  // scroll the list so the renamed and deleted rows are visible, and capture the drawer column
  const rows = await page.evaluate(() => [...document.querySelector("pr-review-host").shadowRoot.querySelectorAll("li.file")].map((li) => ({ p: li.dataset.path, h: Math.round(li.getBoundingClientRect().height) })));
  log.push(`${tag} rows: ${JSON.stringify(rows)}`);
  for (const [name, re] of [["renamed", /renam|moved/i], ["deleted", /delet|removed|old/i]]) {
    const li = sh(`li.file:has(.chip-${name === "renamed" ? "renamed" : "removed"}), li.file:has(.status-renamed), li.file:has(.status-removed)`).first();
    if (await li.count()) { await li.scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await page.screenshot({ path: `${OUT}/${TAG}${name}-row-${tag}.png`, clip: drawer }); }
  }
  // the image card
  const card = sh("li.file:has(.pbp)").first();
  if (await card.count()) { await card.scrollIntoViewIfNeeded(); await page.waitForTimeout(600); await page.screenshot({ path: `${OUT}/${TAG}image-card-${tag}.png`, clip: drawer }); }
  // the diff modal on the first change of the current page
  const tw = sh("li.file.current .twisty").first();
  if (await tw.count() && (await tw.textContent())?.includes("▸")) await tw.click();
  const diffBtn = sh("li.change .change-diff-btn").first();
  if (await diffBtn.count()) {
    await diffBtn.click();
    await sh(".dm .pdv-row").first().waitFor({ timeout: 20000 }).catch(() => {});
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${OUT}/${TAG}modal-${tag}.png` });
  }
  await ctx.close();
}
await browser.close();
console.log(log.join("\n"));
