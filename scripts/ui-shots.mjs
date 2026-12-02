// Screenshot helper for the review UI (not a test). Drives your own dev instance in a real browser, light and dark, at two sizes.
//   npx -y -p playwright@1 node scripts/ui-shots.mjs --base http://127.0.0.1:<port> --page /<route>/ --out <dir> [--shots a,b,c]
// Shots: panel, docked, rail, empty, chips, longline, composer, variant, rows, modal (pass --tag to prefix file names, e.g. pr1)
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import fs from "node:fs";

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base"), PAGE = arg("page", "/"), OUT = arg("out");
const WANT = (arg("shots", "panel,docked,rail,empty,chips,longline,composer")).split(",");
if (!BASE || !OUT) { console.error("usage: --base http://127.0.0.1:<port> --page /route/ --out <dir>"); process.exit(2); }
const port = new URL(BASE).port;
if (["4321", "4400", "4401"].includes(port)) throw new Error(`refusing to touch port ${port}`);
fs.mkdirSync(OUT, { recursive: true });

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  chromium = createRequire(import.meta.url)(found).chromium;
}
const browser = await chromium.launch({ channel: "chrome" });
const log = [];

async function open(w, h, theme, { dock = "0", collapsed = "0" } = {}) {
  const ctx = await browser.newContext({ viewport: { width: w, height: h } });
  const page = await ctx.newPage();
  await page.addInitScript(([t, d, c]) => {
    localStorage.setItem("starlight-theme", t);
    localStorage.setItem("pr-review:collapsed", c);
    localStorage.setItem("pr-review:dock", d);
    localStorage.removeItem("pr-review:hint-seen");
  }, [theme, dock, collapsed]);
  await page.goto(BASE + PAGE, { waitUntil: "load" });
  await page.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
  const sh = (s) => page.locator(`pr-review-host >> ${s}`);
  await sh(".file").first().waitFor({ timeout: 90000 });
  await page.waitForTimeout(1000);
  return { ctx, page, sh };
}

for (const [w, h] of [[1024, 700], [1440, 900]]) for (const theme of ["light", "dark"]) {
  const tag = `${w}x${h}-${theme}`;
  const shot = (page, name, opts = {}) => page.screenshot({ path: `${OUT}/${name}-${tag}.png`, ...opts });
  if (WANT.includes("panel")) {
    const { ctx, page } = await open(w, h, theme);
    await shot(page, "panel-overlay");
    await ctx.close();
  }
  if (WANT.includes("docked")) {
    const { ctx, page, sh } = await open(w, h, theme, { dock: "1" });
    const m = await page.evaluate(() => ({ pad: getComputedStyle(document.documentElement).paddingRight, docked: document.documentElement.hasAttribute("data-pr-review-dock"), scrollW: document.documentElement.scrollWidth, innerW: innerWidth }));
    log.push(`${tag} docked: ${JSON.stringify(m)}`);
    await shot(page, "panel-docked");
    await sh("button.dock-btn").click();
    await page.waitForTimeout(300);
    await shot(page, "panel-undocked-after-toggle");
    await ctx.close();
  }
  if (WANT.includes("rail")) {
    const { ctx, page, sh } = await open(w, h, theme);
    await sh("button[aria-label='Collapse PR review (Esc)']").click();
    await page.waitForTimeout(300);
    await shot(page, "rail-no-drafts", { clip: { x: w - 120, y: 0, width: 120, height: Math.min(h, 400) } });
    // one saved draft: the rail shows its count next to the progress
    await sh("button[aria-label='Expand PR review']").click();
    const tw = sh("li.file.current .twisty").first();
    if ((await tw.textContent())?.includes("▸")) await tw.click();
    await sh("li.change .change-diff-btn").first().click();
    const plus = sh(".pdv button.pdv-plus[data-side=RIGHT]").first();
    await plus.waitFor({ timeout: 30000 });
    await plus.click({ force: true });
    await sh(".composer textarea:not(.mono)").fill("A note for the rail.");
    await page.waitForTimeout(800);
    await sh(".composer-actions button.primary").click();
    await page.waitForTimeout(1000);
    await sh(".dm .dm-close").click().catch(() => {});
    await sh("button[aria-label='Collapse PR review (Esc)']").click();
    await page.waitForTimeout(300);
    await shot(page, "rail", { clip: { x: w - 120, y: 0, width: 120, height: Math.min(h, 400) } });
    await ctx.close();
  }
  if (WANT.includes("empty") || WANT.includes("chips")) {
    const { ctx, page, sh } = await open(w, h, theme);
    if (WANT.includes("chips")) await sh(".panel").first().screenshot({ path: `${OUT}/chips-${tag}.png` });
    if (WANT.includes("empty")) {
      // mark the first file viewed, then filter to it: the only match is in the collapsed Viewed bucket
      const first = sh("li.file").first();
      const name = (await first.locator(".fname a.link").textContent())?.trim() ?? "";
      await first.locator("input.file-check").click();
      await page.waitForTimeout(600);
      await sh("input.filter").fill(name.split(/\s+/)[0] ?? name);
      await page.waitForTimeout(400);
      log.push(`${tag} empty: ${await sh(".empty-viewed").first().textContent().catch(() => "(none)")}`);
      await shot(page, "filter-empty");
      await sh(".expand-viewed").first().click().catch(() => {});
      await page.waitForTimeout(300);
      await shot(page, "filter-expanded");
      // undo the viewed mark so later runs start clean
      await sh("input.filter").fill("");
      await sh("input.file-check:checked").first().click().catch(() => {});
    }
    await ctx.close();
  }
  if (WANT.includes("longline")) {
    const { ctx, page, sh } = await open(w, h, theme);
    // every "Show diff" of a non-page text file, then the first one whose lines overflow sideways
    const btns = sh("button.diff-toggle");
    for (let i = 0; i < await btns.count(); i++) await btns.nth(i).click();
    await page.waitForTimeout(300);
    const info = await page.evaluate(() => [...document.querySelector("pr-review-host").shadowRoot.querySelectorAll(".pbd-scroll")].map((e) => ({ sw: e.scrollWidth, cw: e.clientWidth, more: e.parentElement.dataset.moreRight })));
    log.push(`${tag} text diffs: ${JSON.stringify(info)}`);
    const over = sh(".pbd-frame[data-more-right='true']").first();
    if (await over.count()) { await over.scrollIntoViewIfNeeded(); await page.waitForTimeout(200); await over.screenshot({ path: `${OUT}/longline-text-diff-${tag}.png` }); }
    // a page change's source diff (the pdv widget)
    await sh("li.change .change-diff-btn").first().click().catch(() => {});
    await page.waitForTimeout(1200);
    const pdv = sh(".pdv-frame").first();
    if (await pdv.count()) {
      await pdv.scrollIntoViewIfNeeded();
      const m = await pdv.evaluate((f) => { const sc = f.querySelector(".pdv-scroll"); return { sw: sc.scrollWidth, cw: sc.clientWidth, more: f.dataset.moreRight }; });
      log.push(`${tag} page diff scroll: ${JSON.stringify(m)}`);
      await shot(page, "longline-page-diff");
    }
    await ctx.close();
  }
  if (WANT.includes("rows") || WANT.includes("modal")) {
    const { ctx, page, sh } = await open(w, h, theme);
    const tw = sh("li.file.current .twisty").first();
    if ((await tw.textContent())?.includes("▸")) await tw.click();
    await page.waitForTimeout(300);
    const PFX = arg("tag", "");
    if (WANT.includes("rows")) {
      await sh("li.file.current").first().scrollIntoViewIfNeeded();
      const m = await page.evaluate(() => [...document.querySelector("pr-review-host").shadowRoot.querySelectorAll("li.change")].map((r) => ({ h: Math.round(r.getBoundingClientRect().height), label: r.querySelector(".change-link").scrollWidth > r.querySelector(".change-link").clientWidth ? "truncated" : "fits" })));
      log.push(`${PFX}${tag} change rows: ${JSON.stringify(m)}`);
      await shot(page, `${PFX}rows`, { clip: { x: w - (w > 1200 ? 380 : 380), y: 0, width: 380, height: h } });
    }
    if (WANT.includes("modal")) {
      await sh("li.change .change-diff-btn").first().click();
      await sh(".dm .pdv-row").first().waitFor({ timeout: 20000 });
      await page.waitForTimeout(500);
      const m = await page.evaluate(() => { const r = document.querySelector("pr-review-host").shadowRoot; const b = r.querySelector(".dm").getBoundingClientRect(); const sc = r.querySelector(".pdv-scroll"); return { w: Math.round(b.width), h: Math.round(b.height), font: getComputedStyle(r.querySelector(".dm-title")).fontFamily.slice(0, 40), scrollW: sc.scrollWidth, clientW: sc.clientWidth }; });
      log.push(`${PFX}${tag} modal: ${JSON.stringify(m)}`);
      await shot(page, `${PFX}modal-wrap-on`);
      await sh("label.dm-toggle:has-text('Wrap lines') input").uncheck();
      await page.waitForTimeout(300);
      const m2 = await page.evaluate(() => { const sc = document.querySelector("pr-review-host").shadowRoot.querySelector(".pdv-scroll"); return { scrollW: sc.scrollWidth, clientW: sc.clientWidth, more: sc.parentElement.dataset.moreRight }; });
      log.push(`${PFX}${tag} modal wrap off: ${JSON.stringify(m2)}`);
      await shot(page, `${PFX}modal-wrap-off`);
      await sh("label.dm-toggle:has-text('Side-by-side') input").check();
      await page.waitForTimeout(300);
      await shot(page, `${PFX}modal-split`);
      await sh("label.dm-toggle:has-text('Side-by-side') input").uncheck();
      await sh("label.dm-toggle:has-text('Wrap lines') input").check();
      // a comment from a line: the drawer stays visible beside the modal
      await sh(".dm .pdv-add").first().hover();
      await sh(".dm .pdv-add button.pdv-plus").first().click({ force: true });
      await sh(".composer .composer-foot").waitFor({ timeout: 10000 }).catch(() => {});
      await page.waitForTimeout(500);
      await shot(page, `${PFX}modal-comment`);
    }
    await ctx.close();
  }
  if (WANT.includes("variant")) {
    // "Show on page" for a change that sits in a tab that is not selected
    const { ctx, page, sh } = await open(w, h, theme);
    const tw = sh("li.file.current .twisty").first();
    if ((await tw.textContent())?.includes("▸")) await tw.click();
    const other = sh("li.change:has(.tag-src:has-text('Other version')) .change-diff-btn").first();
    if (!(await other.count())) { log.push(`${tag} variant: no Other-version change on this page`); await ctx.close(); continue; }
    const sel = () => page.evaluate(() => [...document.querySelectorAll("starlight-tabs [role=tab]")].map((t) => `${t.textContent.trim()}:${t.getAttribute("aria-selected")}`).join(" "));
    log.push(`${tag} tabs before: ${await sel()}`);
    await other.click();
    await shot(page, "variant-before");
    await sh(".show-on-page").first().click();
    await page.waitForTimeout(800);
    log.push(`${tag} tabs after: ${await sel()}; highlight: ${await sh(".hl").count()}`);
    await shot(page, "variant-after");
    await ctx.close();
  }
  if (WANT.includes("composer")) {
    const { ctx, page, sh } = await open(w, h, theme);
    const reply = (url, body, status = 200) => page.route(url, (r) => r.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) }));
    const tw = sh("li.file.current .twisty").first();
    if ((await tw.textContent())?.includes("▸")) await tw.click();
    await sh("li.change .change-diff-btn").first().click();
    const plus = sh(".pdv button.pdv-plus[data-side=RIGHT]").first();
    await plus.waitFor({ timeout: 30000 });
    await plus.click({ force: true });
    await sh(".composer .composer-foot").waitFor();
    await sh(".composer textarea:not(.mono)").fill("Please check this line.");
    await sh(".dm .dm-close").click().catch(() => {}); // the composer lives in the drawer; the states below are shown without the modal
    await page.waitForTimeout(500);
    // 1. discard prompt: Cancel with unsaved text asks first, inline
    await sh(".composer-actions button:has-text('Cancel')").click();
    await sh(".discard-confirm").waitFor({ state: "visible" });
    await shot(page, "composer-discard-prompt");
    await sh(".discard-confirm button:has-text('Keep editing')").click();
    // 2. head-change notice: the PR head moves under an open composer (a 409 on submit makes the drawer re-read /state)
    const real = await (await page.request.get(`${BASE}/__pr-review/status`).catch(() => null))?.text().catch(() => "");
    let head = 0;
    await page.route("**/__pr-review/state*", async (r) => {
      const resp = await r.fetch();
      const j = await resp.json();
      if (head) { j.pr.headRefOid = `${head}`.repeat(40).slice(0, 40); j.drift = { ...j.drift, ok: true, localHead: j.pr.headRefOid, prHead: j.pr.headRefOid }; }
      await r.fulfill({ response: resp, json: j });
    });
    let kind = "line";
    await page.route("**/__pr-review/classify*", (r) => r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ kind }) }));
    await page.route("**/__pr-review/submit", (r) => r.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "the PR head moved" }) }));
    head = 1;
    await sh("footer.foot button.primary").click();
    await sh(".modal button.primary").click();
    await page.waitForTimeout(1500);
    await sh(".modal button:has-text('Cancel')").first().click().catch(() => {});
    await page.waitForTimeout(500);
    const note = await sh(".composer .save-hint").first().textContent().catch(() => "");
    log.push(`${tag} head-change note: ${note}`);
    await shot(page, "composer-head-change-notice");
    // 3. the new commit no longer has these lines: Copy text appears
    kind = "file"; head = 2;
    await sh("footer.foot button.primary").click();
    await sh(".modal button.primary").click();
    await page.waitForTimeout(1500);
    await sh(".modal button:has-text('Cancel')").first().click().catch(() => {});
    await page.waitForTimeout(500);
    log.push(`${tag} copy-text visible: ${await sh(".composer .copy-text").first().isVisible().catch(() => false)}`);
    await shot(page, "composer-copy-text");
    await ctx.close();
  }
}
await browser.close();
console.log(log.join("\n"));
