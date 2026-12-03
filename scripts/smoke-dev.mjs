#!/usr/bin/env node
// Cross-platform dev smoke test: starts a site (default examples/starlight; `--site fixtures/unified` for the unified
// processor) in dev with the plugin wired in through a temporary config, then checks that prose blocks and Expressive
// Code roots carry data-pr-* tags, that the injected client module is served, and that the logs are clean. No GitHub needed.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { badLogLines, extractTags, fail, root, startSite } from "./lib/dev-site.mjs";

const argv = process.argv.slice(2);
const siteRel = argv.includes("--site") ? argv[argv.indexOf("--site") + 1] : "examples/starlight";
if (!siteRel) fail("--site needs a path");
if (siteRel.includes("unified")) spawnSync(process.execPath, [path.join(root, "scripts", "sync-unified-fixture.mjs")], { stdio: "inherit" });

let code = 0;
let site;
try {
  site = await startSite(siteRel);
  const { get, state } = site;

  // Prefer a page with a code block; both sites share the same content.
  const page = await get("/guides/configuration/");
  if (page.status !== 200) fail(`page returned ${page.status}`);
  const tags = extractTags(page.text);
  if (!tags.length) fail(`no data-pr-* tags in the page\n${state.log}`);
  const prose = tags.filter((t) => !/\bexpressive-code\b/.test(t.attrs["class"] ?? "") && t.tag !== "div");
  const ec = tags.filter((t) => t.attrs["data-pr-code-lines"] !== undefined);
  if (!prose.length) fail("no data-pr-* tags on prose blocks");
  if (!ec.length) fail("no data-pr-* tags on Expressive Code roots");
  console.log(`ok [${siteRel}]: ${tags.length} tagged elements (${prose.length} prose, ${ec.length} code roots)`);

  // Astro bundles injected page scripts into one module; it must import the plugin's client entrypoint.
  const pageJs = page.text.match(/src="([^"]*astro:scripts\/page\.js[^"]*)"/)?.[1];
  if (!pageJs) fail("page does not reference the injected page script");
  const inj = await get(pageJs);
  if (inj.status !== 200) fail(`injected page script returned ${inj.status}`);
  console.log(`ok: ${pageJs} -> 200`);
  const imp = [...inj.text.matchAll(/(?:from\s*|import\s*)["']([^"']*client\/main[^"']*)["']/g)].map((m) => m[1])[0];
  if (!imp) fail(`injected script does not import the client entrypoint\n${inj.text.slice(0, 1500)}`);
  const main = await get(imp);
  if (main.status !== 200) fail(`client module ${imp} returned ${main.status}`);
  console.log(`ok: ${imp} -> 200`);

  const bad = badLogLines(state.log);
  if (bad.length) fail(`dev log has warnings or errors:\n${bad.join("\n")}`);
  console.log("ok: logs clean");
} catch (e) {
  console.error(`smoke-dev FAILED: ${e?.message ?? e}`);
  code = 1;
} finally {
  site?.stop();
}
process.exit(code);
