// Real-browser check that the diff modal fits its content (not a test the suite runs).
//   npx -y -p playwright@1 node scripts/modal-height.mjs --base http://127.0.0.1:<port> --page /reference/api/ --out <dir>
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base"), PAGE = arg("page", "/"), OUT = arg("out");
if (!BASE || !OUT || ["4321", "4400", "4401"].includes(new URL(BASE).port)) { console.error("usage: --base http://127.0.0.1:<port> --page /route/ --out <dir>"); process.exit(2); }
fs.mkdirSync(OUT, { recursive: true });
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  chromium = createRequire(import.meta.url)(found).chromium;
}
const b = await chromium.launch({ channel: "chrome" });
let bad = 0;
for (const [w, h] of [[1440, 900], [1024, 700]]) for (const theme of ["light", "dark"]) {
  const ctx = await b.newContext({ viewport: { width: w, height: h } });
  const p = await ctx.newPage();
  await p.addInitScript((t) => { localStorage.setItem("starlight-theme", t); localStorage.setItem("pr-review:collapsed", "0"); }, theme);
  await p.goto(BASE + PAGE);
  await p.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
  const sh = (s) => p.locator(`pr-review-host >> ${s}`);
  await sh("li.change").first().waitFor({ timeout: 60000 });
  const n = await sh("li.change").count();
  const rows = [];
  await sh("li.change .change-diff-btn").first().click();
  for (let i = 0; i < n; i++) {
    await sh(".dm .pdv-row").first().waitFor({ timeout: 20000 });
    await p.waitForTimeout(250);
    const m = await p.evaluate(() => { const r = document.querySelector("pr-review-host").shadowRoot; const dm = r.querySelector(".dm").getBoundingClientRect(); const head = r.querySelector(".dm-head").getBoundingClientRect(); const tools = r.querySelector(".dm-tools").getBoundingClientRect(); const body = r.querySelector(".dm-body"); return { pos: r.querySelector(".dm-pos").textContent, h: Math.round(dm.height), top: Math.round(dm.top), headTop: Math.round(head.top), toolsTop: Math.round(tools.top), scrolls: body.scrollHeight > body.clientHeight + 1, rows: r.querySelectorAll(".dm .pdv-row").length }; });
    rows.push(m);
    if (i === 0 || m.h === Math.min(...rows.map((x) => x.h)) || m.scrolls) await p.screenshot({ path: `${OUT}/modal-${m.scrolls ? "long" : "short"}-${w}x${h}-${theme}.png` });
    if (i < n - 1) await p.keyboard.press("j");
  }
  const min = Math.round(Math.min(Math.max(h * 0.4, 320), h * 0.86)), max = Math.round(h * 0.86);
  const stable = rows.every((r) => r.headTop === rows[0].headTop && r.toolsTop === rows[0].toolsTop);
  const inRange = rows.every((r) => r.h >= min - 1 && r.h <= max + 1);
  if (!stable || !inRange) bad++;
  console.log(`${w}x${h} ${theme}: allowed ${min}-${max}px | ${rows.map((r) => `${r.pos.split("·")[0].trim()} ${r.h}px${r.scrolls ? " (scrolls)" : ""}`).join(" | ")} | header/toolbar stable: ${stable} | in range: ${inRange}`);
  await ctx.close();
}
await b.close();
process.exit(bad ? 1 : 0);
