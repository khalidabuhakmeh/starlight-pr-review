// Measures that every SVG icon sits at the centre of its button (±0.5px), both themes, deviceScaleFactor 1 and 2. Not a unit test.
//   npx -y -p playwright@1 node scripts/icon-centering.mjs --base http://127.0.0.1:<port> [--page /guides/configuration/]
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i > 0 ? process.argv[i + 1] : d; };
const BASE = arg("base"), PAGE = arg("page", "/");
if (!BASE) { console.error("usage: --base http://127.0.0.1:<port> [--page /route/]"); process.exit(2); }
if (["4321", "4400", "4401"].includes(new URL(BASE).port)) throw new Error("refusing that port");
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require("playwright")); } catch {
  const found = spawnSync("bash", ["-c", "ls -d ~/.npm/_npx/*/node_modules/playwright 2>/dev/null | head -1"], { encoding: "utf8" }).stdout.trim();
  chromium = createRequire(import.meta.url)(found).chromium;
}
const browser = await chromium.launch({ channel: "chrome" });
let worst = 0;
const rows = [];
for (const theme of ["light", "dark"]) for (const dsf of [1, 2]) for (const collapsed of ["0", "1"]) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: dsf });
  const page = await ctx.newPage();
  await page.addInitScript(([t, c]) => { localStorage.setItem("starlight-theme", t); localStorage.setItem("pr-review:collapsed", c); localStorage.removeItem("pr-review:hint-seen"); localStorage.removeItem("pr-review:hint-sessions"); }, [theme, collapsed]);
  await page.goto(BASE + PAGE, { waitUntil: "load" });
  await page.evaluate(() => { sessionStorage.setItem("pr-review:on", "1"); window.dispatchEvent(new CustomEvent("pr-review:toggle")); });
  const sh = (s) => page.locator(`pr-review-host >> ${s}`);
  await sh("li.file:visible, .rail button:visible").first().waitFor({ timeout: 90000 });
  await page.waitForTimeout(1200);
  if (collapsed === "0") {
    const btn = sh("li.change .change-diff-btn");
    if (!(await btn.count())) await sh("li.file.current .twisty").first().click().catch(() => {});
    await btn.first().click();
    await sh(".dm .pdv-row").first().waitFor({ timeout: 20000 });
    await sh(".dm .pdv-row").nth(3).hover();
    await page.waitForTimeout(300);
  }
  const res = await page.evaluate(() => {
    const r = document.querySelector("pr-review-host").shadowRoot;
    const gb = r.querySelector(".gutter-btn");
    if (gb) { gb.hidden = false; gb.style.left = "100px"; gb.style.top = "100px"; }
    const all = [...r.querySelectorAll("button, .gutter-btn")].filter((b) => b.querySelector(":scope > svg") && b.getBoundingClientRect().width > 0);
    return all.map((b) => {
      const a = b.getBoundingClientRect(), s = b.querySelector(":scope > svg").getBoundingClientRect();
      const name = b.getAttribute("aria-label") || b.className || b.textContent.trim();
      return { name, box: `${a.width}x${a.height}`, dx: s.x + s.width / 2 - (a.x + a.width / 2), dy: s.y + s.height / 2 - (a.y + a.height / 2), iconOnly: b.textContent.trim() === "" };
    }).filter((x) => x.iconOnly);
  });
  // diff-gutter "+" buttons are many per modal: report them as one row with the worst offset
  const groups = new Map();
  for (const x of res) {
    const key = /^Comment on (removed )?line \d+$/.test(x.name) ? "diff gutter + (all lines)" : x.name.slice(0, 40);
    const g = groups.get(key) ?? { box: x.box, n: 0, dx: 0, dy: 0 };
    g.n++; g.dx = Math.max(g.dx, Math.abs(x.dx)); g.dy = Math.max(g.dy, Math.abs(x.dy));
    groups.set(key, g);
  }
  for (const [name, g] of groups) { worst = Math.max(worst, g.dx, g.dy); rows.push(`${theme} dsf${dsf} ${collapsed === "1" ? "rail" : "open"} ${name.padEnd(40)} n=${String(g.n).padEnd(3)} ${g.box.padEnd(9)} max|dx|=${g.dx.toFixed(3)} max|dy|=${g.dy.toFixed(3)}`); }
  await ctx.close();
}
await browser.close();
console.log(rows.join("\n"));
console.log(`worst offset: ${worst.toFixed(3)}px (limit 0.5)`);
process.exit(worst <= 0.5 ? 0 : 1);
