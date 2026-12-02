// Layout-equivalence check: every element inside .sl-markdown-content must have an identical
// bounding rect with PR review tagging on and with PR_REVIEW=0.
// Run: npx -y -p playwright@1 node scripts/layout-equivalence.mjs   (uses system Chrome, no deps added)
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findNpxPlaywright } from "./lib/find-playwright.mjs";

const WIN = process.platform === "win32"; // npm/npx are .cmd shims there; arguments below are fixed

const PORT = process.env.PORT ?? "4399";
if (PORT === "4321" || PORT === "4400") throw new Error(`refusing to touch port ${PORT}`);
// Site to serve; defaults to the bundled example.
const ROOT = process.env.SITE_DIR ?? fileURLToPath(new URL("../examples/starlight", import.meta.url));
// Routes of examples/starlight; override with PAGES=/a/,/b/ to check another site.
const PAGES = (process.env.PAGES ? process.env.PAGES.split(",") : [
  "/guides/getting-started/", // .md
  "/guides/configuration/", // .mdx
  "/reference/api/", // reference tables + code
]).map((p) => p.trim()).filter(Boolean);

const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  const { createRequire: cr } = await import("node:module");
  const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8", shell: WIN }).stdout.trim();
  const found = findNpxPlaywright();
  chromium = cr(import.meta.url)(found || path.join(npmRoot, "playwright")).chromium;
}

async function startServer(env) {
  // `astro dev` daemonizes and prints the daemon pid; we kill that pid ourselves (never `astro dev stop`).
  const r = spawnSync("npx", ["astro", "dev", "--port", PORT], { cwd: ROOT, env: { ...process.env, ...env }, encoding: "utf8", timeout: 180000, shell: WIN });
  const m = /pid (\d+)/.exec((r.stdout ?? "") + (r.stderr ?? ""));
  if (!m) throw new Error("could not start dev server:\n" + r.stdout + r.stderr);
  return Number(m[1]);
}
const stopServer = async (pid) => {
  try { process.kill(pid); } catch {}
  await new Promise((r) => setTimeout(r, 3000));
};

async function capture(browser) {
  const out = {};
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  for (const p of PAGES) {
    const page = await ctx.newPage();
    await page.goto(`http://localhost:${PORT}${p}`, { waitUntil: "load", timeout: 180000 });
    await page.waitForLoadState("networkidle").catch(() => {});
    out[p] = await page.evaluate(() => {
      const r = (v) => Math.round(v * 2) / 2;
      const root = document.querySelector(".sl-markdown-content");
      return [...root.querySelectorAll("*")].map((el, i) => {
        const b = el.getBoundingClientRect();
        return `${i} ${el.tagName.toLowerCase()}${el.id ? "#" + el.id : ""}: ${r(b.x)},${r(b.y + scrollY)},${r(b.width)},${r(b.height)}`;
      });
    });
    await page.close();
  }
  await ctx.close();
  return out;
}

const browser = await chromium.launch({ channel: "chrome" });
let pid;
let a, b;
try {
  pid = await startServer({});
  a = await capture(browser);
  await stopServer(pid);
  pid = await startServer({ PR_REVIEW: "0" });
  b = await capture(browser);
} finally {
  if (pid) await stopServer(pid);
  await browser.close();
}

let diffs = 0, total = 0;
for (const p of PAGES) {
  total += a[p].length;
  const n = Math.max(a[p].length, b[p].length);
  if (a[p].length !== b[p].length) { diffs++; console.log(`${p}: element count ${a[p].length} vs ${b[p].length}`); }
  for (let i = 0; i < n; i++) if (a[p][i] !== b[p][i]) { diffs++; if (diffs < 50) console.log(`${p}\n  on : ${a[p][i]}\n  off: ${b[p][i]}`); }
  console.log(`${p}: ${a[p].length} elements`);
}
console.log(diffs ? `FAIL: ${diffs} differences` : `PASS: ${total} elements identical across ${PAGES.length} pages`);
process.exit(diffs ? 1 : 0);
