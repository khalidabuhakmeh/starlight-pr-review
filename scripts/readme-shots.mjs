#!/usr/bin/env node
// Regenerates the README screenshots in docs/images/ from neutral fixture data. No GitHub, no real PR.
// Starts examples/starlight in dev with the plugin wired through a temporary config (as smoke-dev.mjs does), then
// answers the review API from the browser (Playwright routes) with the fixture below and captures 1440x900 @2x.
//   node scripts/readme-shots.mjs [--port 4420]      needs playwright (installed or in the npx cache) and sharp
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findNpxPlaywright } from "./lib/find-playwright.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = path.join(root, "examples", "starlight");
const OUT = path.join(root, "docs", "images");
const require = createRequire(import.meta.url);
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const PORT = Number(arg("port", "4420"));
if ([4321, 4400, 4401].includes(PORT)) throw new Error(`refusing port ${PORT}`);
let chromium;
try { ({ chromium } = require("playwright")); } catch { ({ chromium } = require(findNpxPlaywright())); }
const sharp = require("sharp");

// ---- neutral fixture ----------------------------------------------------------------------------------------------
// Paths are repo-relative, like the data-pr-src tags (this repo keeps the site in examples/starlight).
const PRE = "examples/starlight/src/content/docs/";
const D = (p) => PRE + p;
// spec: { at: first new line, before: [ctx], del: [], add: [], after: [ctx], sec: [headingLine, title] }
const SPECS = {
  [D("guides/getting-started.md")]: [
    { at: 15, before: ["You need a recent Node.js release and a package manager.", ""], del: ["- Install Node.js 20 or later."], add: ["- Install Node.js 22 or later."], after: ["- Clone the repository.", "- Run the install command."], sec: [11, "Before you begin"] },
    { at: 25, before: ["| Linux    | Supported | Any recent distribution.      |"], del: ["| Windows  | Unsupported | Not available.              |"], add: ["| Windows  | Partial   | Use WSL for the best results. |"], after: [""], sec: [19, "Supported platforms"] },
    { at: 28, before: [":::note"], del: ["Notes carry extra context."], add: ["Notes carry extra context that isn't required to finish the task."], after: [":::"], sec: [19, "Supported platforms"] },
    { at: 37, before: ["## Next steps", ""], del: ["Continue with [configuration][config]."], add: ["Continue with [configuration][config] or look up a function in the [API reference][api]."], after: ["has release notes."], sec: [35, "Next steps"] },
  ],
  [D("guides/configuration.mdx")]: [
    { at: 13, before: [""], del: ["You can configure the tool with a file."], add: ["You can configure the tool in two ways. Pick the one that fits your setup."], after: ["", "<Tabs>"], sec: [8, "Configuration"] },
    { at: 34, before: ["<Steps>", ""], del: [], add: ["1. Create the config file."], after: ["", "2. Start the tool:"], sec: [30, "Set it up"] },
  ],
  [D("reference/api.md")]: [
    { at: 17, before: ["const server = createServer({", "\tport: 4000,"], del: ["\tverbose: false,"], add: ["\tverbose: true,", "\tlogLevel: 'info',"], after: ["});"], sec: [8, "`createServer(options)`"] },
    { at: 30, before: ["| `verbose`  | `boolean` | `false`  | Print debug output.           |"], del: [], add: ["| `logLevel` | `string`  | `\"info\"` | One of `info`, `warn`, `error`. |"], after: [""], sec: [24, "Options"] },
  ],
  [D("reference/legacy-options.md")]: [
    { at: 8, before: [""], del: ["These options are deprecated."], add: ["These options still work but are deprecated."], after: [""], sec: [null, null] },
  ],
};
const viewedSet = new Set([`${D("guides/configuration.mdx")}#0`, `${D("guides/configuration.mdx")}#1`, `${D("reference/api.md")}#0`]);
let fp = 0;
const diffOf = (spec, index) => {
  let o = spec.at - spec.before.length, n = o;
  const lines = [];
  for (const t of spec.before) lines.push({ type: "ctx", oldNo: o++, newNo: n++, text: t });
  for (const t of spec.del) lines.push({ type: "del", oldNo: o++, text: t });
  for (const t of spec.add) lines.push({ type: "add", newNo: n++, text: t });
  for (const t of spec.after) lines.push({ type: "ctx", oldNo: o++, newNo: n++, text: t });
  const start = spec.at - spec.before.length;
  return { index, header: `@@ -${start},${o - start} +${start},${n - start} @@`, oldStart: start, oldLines: o - start, newStart: start, newLines: n - start, region: "body", lines };
};
const files = [];
for (const [p, specs] of Object.entries(SPECS)) {
  const renamed = p.endsWith("legacy-options.md");
  const route = "/" + p.slice(PRE.length).replace(/(\/index)?\.mdx?$/, "") + "/";
  const hunks = specs.map((s, i) => ({
    index: i, newStart: s.at, newEnd: s.at + s.add.length - 1, addedLines: s.add.map((_, k) => s.at + k), removed: s.del.length ? [{ afterNewLine: s.at - 1, oldStart: s.at, count: s.del.length }] : [],
    sectionHeadingLine: s.sec[0], sectionTitle: s.sec[1], fingerprint: (++fp).toString(16).padStart(20, "0"), viewed: viewedSet.has(`${p}#${i}`), region: "body",
  }));
  files.push({
    path: p, ...(renamed ? { previousPath: D("reference/old-options.md") } : {}), status: renamed ? "renamed" : "modified",
    additions: specs.reduce((a, s) => a + s.add.length, 0), deletions: specs.reduce((a, s) => a + s.del.length, 0),
    isPage: true, url: route, diffUrl: "https://github.com/example/docs/pull/7/files#diff-" + String(files.length).padStart(8, "0"),
    viewed: hunks.every((h) => h.viewed), githubViewed: null, hunks,
  });
}
files.push({ path: "package.json", status: "modified", additions: 1, deletions: 1, isPage: false, diffUrl: "https://github.com/example/docs/pull/7/files#diff-ffffffff", viewed: false, githubViewed: null, hunks: [] });
const total = files.reduce((a, f) => a + Math.max(f.hunks.length, 1), 0);
const state = {
  binding: "example/docs#7", status: { enabled: true, dryRun: true }, repo: "example/docs", contentPrefix: PRE,
  pr: { number: 7, title: "Refresh the setup and API docs", author: "docs-author", headRefOid: "0123456789abcdef0123456789abcdef01234567", baseRefName: "main", headRefName: "docs/refresh-setup", url: "https://github.com/example/docs/pull/7", labels: [] },
  prAuthor: { login: "docs-author", avatarUrl: "" }, viewer: { login: "reviewer", avatarUrl: "" }, dryRun: true,
  drift: { ok: true, localHead: "0123456", prHead: "0123456", checkedAt: new Date().toISOString() },
  files, drafts: [], reviewId: null, rounds: [], progress: { viewed: viewedSet.size, total },
};
const diffFor = (p) => ({ path: p, hunks: (SPECS[p] ?? []).map(diffOf) });

// ---- dev server ---------------------------------------------------------------------------------------------------
const CFG = "astro.shots.config.mjs";
const cfgPath = path.join(site, CFG);
fs.writeFileSync(cfgPath, `// Generated by scripts/readme-shots.mjs. Temporary.
import base from ${JSON.stringify(pathToFileURL(path.join(site, "astro.config.mjs")).href)};
import prReview from ${JSON.stringify(pathToFileURL(path.join(root, "src", "index.ts")).href)};
export default { ...base, integrations: [prReview(), ...(base.integrations ?? [])] };
`);
const posix = process.platform !== "win32";
const child = spawn(process.execPath, [path.join(root, "node_modules", "astro", "bin", "astro.mjs"), "dev", "--config", CFG, "--port", String(PORT), "--host", "127.0.0.1", "--ignore-lock"], {
  cwd: site, detached: posix, stdio: "ignore", env: { ...process.env, PR_REVIEW_DRY_RUN: "1", NO_COLOR: "1" },
});
const stop = () => { try { posix ? process.kill(-child.pid, "SIGTERM") : spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" }); } catch { /* gone */ } fs.rmSync(cfgPath, { force: true }); };
process.on("exit", stop);
const BASE = `http://127.0.0.1:${PORT}`;
const PAGE = "/guides/getting-started/";
const json = (route, body, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

fs.mkdirSync(OUT, { recursive: true });
let browser;
try {
  for (let i = 0; ; i++) {
    try { if ((await fetch(BASE + PAGE, { signal: AbortSignal.timeout(30000) })).ok) break; } catch { /* starting */ }
    if (i > 240) throw new Error("dev server did not start");
    await new Promise((r) => setTimeout(r, 500));
  }
  browser = await chromium.launch({ channel: "chrome" }).catch(() => chromium.launch());
  const save = async (buf, name) => {
    const out = path.join(OUT, name);
    await sharp(buf).webp({ quality: 84, effort: 6 }).toFile(out);
    const m = await sharp(out).metadata();
    console.log(`${name}: ${m.width}x${m.height}, ${(fs.statSync(out).size / 1024).toFixed(0)} KB`);
  };
  async function open(theme) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: theme });
    const page = await ctx.newPage();
    await page.addInitScript((t) => { localStorage.setItem("starlight-theme", t); localStorage.setItem("pr-review:width", "400"); }, theme);
    await page.route("**/__pr-review/**", (route) => {
      const u = new URL(route.request().url());
      const ep = u.pathname.replace(/^.*\/__pr-review/, "");
      if (ep === "/bootstrap") return json(route, { secret: "x", prefix: "/__pr-review" });
      if (ep === "/state" || ep === "/redetect") return json(route, state);
      if (ep === "/status") return json(route, state.status);
      if (ep === "/diff") return json(route, diffFor(u.searchParams.get("path")));
      if (ep === "/threads") return json(route, { threads: [], reviews: [], comments: [], fetchedAt: new Date().toISOString(), cached: false });
      if (ep === "/checkout") return json(route, null);
      if (ep === "/viewed") return json(route, { ok: true });
      return json(route, { error: "not in fixture" }, 404);
    });
    await page.goto(BASE + PAGE, { waitUntil: "load" });
    await page.addStyleTag({ content: "astro-dev-toolbar{display:none!important}" });
    await page.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
    await page.locator("pr-review-host >> .file").first().waitFor({ timeout: 90000 });
    await page.waitForTimeout(1200);
    return { ctx, page, sh: (s) => page.locator(`pr-review-host >> ${s}`) };
  }
  async function hero(theme, name) {
    const { ctx, page, sh } = await open(theme);
    await page.mouse.click(700, 500);
    await page.keyboard.press("j"); // j: next change, it scrolls to and highlights it on the page
    await page.keyboard.press("j");
    await page.mouse.move(200, 800); // park the pointer on empty space
    await page.waitForTimeout(700); // the highlight fades after ~4.5 s
    await save(await page.screenshot(), name);
    await ctx.close();
  }
  await hero("light", "review-drawer-light.webp");
  await hero("dark", "review-drawer-dark.webp");
  {
    const { ctx, page, sh } = await open("light");
    await sh("li.change .change-diff-btn").first().click();
    await sh(".pdv").first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(1000);
    await save(await page.screenshot({ clip: { x: 0, y: 0, width: 1440, height: 520 } }), "diff-modal.webp"); // the modal sits in the top part
    await ctx.close();
  }
} finally {
  await browser?.close();
  stop();
}
