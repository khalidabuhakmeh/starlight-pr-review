#!/usr/bin/env node
// Renders the same content with stock Satteri (examples/starlight) and unified() (fixtures/unified) in dev and asserts
// every tagged block has identical data-pr-* attributes, page by page, in order.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { docRoutes, extractTags, fail, root, startSite } from "./lib/dev-site.mjs";

spawnSync(process.execPath, [path.join(root, "scripts", "sync-unified-fixture.mjs")], { stdio: "inherit" });
const A = "examples/starlight", B = "fixtures/unified";
// data-pr-src is repo-relative, so strip each site's own prefix before comparing.
const fmt = (t) => `<${t.tag} ${Object.entries(t.attrs).map(([k, v]) => `${k}=${k === "data-pr-src" ? v.replace(/^(examples\/starlight|fixtures\/unified)\//, "") : v}`).join(" ")}>`;

let code = 0;
const sites = [];
try {
  const a = await startSite(A); sites.push(a);
  const b = await startSite(B); sites.push(b);
  const routes = docRoutes(A);
  let blocks = 0, diffs = 0;
  for (const r of routes) {
    const [pa, pb] = [await a.get(r), await b.get(r)];
    if (pa.status !== 200 || pb.status !== 200) fail(`${r}: status satteri=${pa.status} unified=${pb.status}`);
    const ta = extractTags(pa.text), tb = extractTags(pb.text);
    const n = Math.max(ta.length, tb.length);
    let pageDiffs = 0;
    for (let i = 0; i < n; i++) {
      const x = ta[i] && fmt(ta[i]), y = tb[i] && fmt(tb[i]);
      if (x !== y) { pageDiffs++; console.error(`DIFF ${r} #${i}\n  satteri: ${x}\n  unified: ${y}`); }
    }
    blocks += ta.length; diffs += pageDiffs;
    console.log(`${pageDiffs ? "FAIL" : "ok  "} ${r}: ${ta.length} satteri / ${tb.length} unified tagged blocks`);
    if (ta.length) console.log(`       e.g. ${fmt(ta[0])}`);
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
