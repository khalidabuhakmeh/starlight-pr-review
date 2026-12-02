// j/k vs scroll-spy: which row has aria-current 0.1 s, 0.5 s, 1 s and 2 s after each press, and how many flips happen after settling.
//   npx -y -p playwright@1 node scripts/spy-timeline.mjs --base http://127.0.0.1:<port> --page /reference/api/ [--presses 6]
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base"), PAGE = arg("page", "/"), N = Number(arg("presses", "6"));
if (!BASE || ["4321", "4400", "4401"].includes(new URL(BASE).port)) { console.error("usage: --base http://127.0.0.1:<port> --page /route/"); process.exit(2); }
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  chromium = createRequire(import.meta.url)(found).chromium;
}
const b = await chromium.launch({ channel: "chrome" });
const p = await b.newPage({ viewport: { width: 1440, height: 800 } });
await p.addInitScript(() => localStorage.setItem("pr-review:collapsed", "0"));
await p.goto(BASE + PAGE);
await p.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
await p.locator("pr-review-host >> li.change").first().waitFor({ timeout: 60000 });
await p.waitForTimeout(1200);
const cur = () => p.evaluate(() => { const r = document.querySelector("pr-review-host").shadowRoot; return [...r.querySelectorAll("li.change[aria-current=true]")].map((x) => x.dataset.path.split("/").pop().replace(/\.mdx?$/, "") + "#" + x.dataset.hunk).join("+") || "-"; });
const log = () => p.evaluate(() => window.__flips);
const install = () => p.evaluate(() => {
  window.__flips = [];
  const r = document.querySelector("pr-review-host").shadowRoot;
  new MutationObserver(() => { const c = [...r.querySelectorAll("li.change[aria-current=true]")].map((x) => x.dataset.path.split("/").pop() + "#" + x.dataset.hunk).join("+") || "-"; if (window.__flips.at(-1)?.c !== c) window.__flips.push({ t: Math.round(performance.now()), c }); }).observe(r, { attributes: true, subtree: true, attributeFilter: ["aria-current"] });
});
await install();
const settle = async () => { await p.waitForLoadState("domcontentloaded"); await p.locator("pr-review-host >> li.file").first().waitFor({ timeout: 30000 }); await p.waitForTimeout(500); };
console.log(`${PAGE}  (rows: ${await p.evaluate(() => document.querySelector("pr-review-host").shadowRoot.querySelectorAll("li.change").length)} changes)`);
console.log("press | 0.1s | 0.5s | 1s | 2s | flips after settling (>0.5s after the press)");
const presses = [...Array(N).fill("j"), ...Array(N).fill("k")];
let totalFlips = 0;
for (const [i, key] of presses.entries()) {
  const urlBefore = p.url();
  const t0 = await p.evaluate(() => Math.round(performance.now()));
  const before = (await log()).length;
  await p.keyboard.press(key);
  const at = [];
  let navigated = false;
  for (const ms of [100, 400, 500, 1000]) {
    await p.waitForTimeout(ms);
    if (p.url() !== urlBefore && !navigated) { navigated = true; await settle(); await install(); }
    at.push(await cur().catch(() => "?"));
  }
  const flips = navigated ? 0 : (await log()).slice(before).filter((f) => f.t - t0 > 500).length;
  totalFlips += flips;
  console.log(`${String(i + 1).padStart(2)} ${key} | ${at.join(" | ")} | ${flips}${navigated ? `   (went to ${new URL(p.url()).pathname})` : ""}`);
}
console.log(`total flips after settling: ${totalFlips}`);
await b.close();
