#!/usr/bin/env node
// Renders the same content with stock Satteri (examples/starlight) and unified() (fixtures/unified) in dev and asserts
// every tagged block has identical data-pr-* attributes, page by page, in order.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { docRoutes, extractTags, fail, root, startSite } from "./lib/dev-site.mjs";

spawnSync(process.execPath, [path.join(root, "scripts", "sync-unified-fixture.mjs")], { stdio: "inherit" });
const A = "examples/starlight", B = "fixtures/unified";
// data-pr-src is repo-relative, so strip each site's own prefix before comparing.
// A source path under the wrong site's prefix is an error, never normalized.
const fmt = (t, site) => {
  const prefix = `${site}/`;
  const src = t.attrs["data-pr-src"];
  if (!src.startsWith(prefix)) fail(`data-pr-src ${src} does not start with the expected ${prefix}`);
  return `<${t.tag} ${Object.entries(t.attrs).map(([k, v]) => `${k}=${k === "data-pr-src" ? v.slice(prefix.length) : v}`).join(" ")}>`;
};

let code = 0;
const sites = [];
try {
  const a = await startSite(A, { verbose: true }); sites.push(a);
  const b = await startSite(B, { verbose: true }); sites.push(b);
  const routes = docRoutes(A);
  let blocks = 0, diffs = 0, branchChecked = false;
  for (const r of routes) {
    const [pa, pb] = [await a.get(r), await b.get(r)];
    if (pa.status !== 200 || pb.status !== 200) fail(`${r}: status satteri=${pa.status} unified=${pb.status}`);
    const ta = extractTags(pa.text), tb = extractTags(pb.text);
    if (!ta.length || !tb.length) fail(`${r}: no tagged blocks (satteri=${ta.length} unified=${tb.length})`);
    if (!branchChecked) {
      // Prove each site really ran its own processor branch, via the plugin's debug line (shown with --verbose).
      if (!/pr-review (satteri) plugin order:/.test(a.state.log)) fail(`stock example did not report the satteri branch\n${a.state.log.slice(-1500)}`);
      if (!/pr-review (unified) plugin order:/.test(b.state.log)) fail(`fixture did not report the unified branch\n${b.state.log.slice(-1500)}`);
      console.log("ok: example ran the satteri branch, fixture ran the unified branch");
      branchChecked = true;
    }
    const n = Math.max(ta.length, tb.length);
    let pageDiffs = 0;
    for (let i = 0; i < n; i++) {
      const x = ta[i] && fmt(ta[i], A), y = tb[i] && fmt(tb[i], B);
      if (x !== y) { pageDiffs++; console.error(`DIFF ${r} #${i}\n  satteri: ${x}\n  unified: ${y}`); }
    }
    blocks += ta.length; diffs += pageDiffs;
    console.log(`${pageDiffs ? "FAIL" : "ok  "} ${r}: ${ta.length} satteri / ${tb.length} unified tagged blocks`);
    if (ta.length) console.log(`       e.g. ${fmt(ta[0], A)}`);
  }
  if (!blocks) fail("no tagged blocks found; parity check is vacuous");
  if (diffs) fail(`${diffs} differing blocks`);
  console.log(`parity ok: ${blocks} blocks across ${routes.length} pages identical`);
} catch (e) {
  console.error(`parity FAILED: ${e?.message ?? e}`);
  code = 1;
} finally {
  sites.forEach((s) => s.stop());
}
process.exit(code);
