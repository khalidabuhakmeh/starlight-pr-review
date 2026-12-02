#!/usr/bin/env node
// Pack-and-install smoke test. Packs this package, copies examples/starlight to a temp dir OUTSIDE the repo, installs the
// tarball plus the site's own astro/starlight (npm, then pnpm), wires the plugin in, runs `astro dev` and checks the result.
// Needs no GitHub access. Env: PACK_SMOKE_ASTRO / PACK_SMOKE_STARLIGHT pin versions; PACK_SMOKE_MANAGERS=npm,pnpm selects managers.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const win = process.platform === "win32";
const fail = (m) => { throw new Error(m); };
const managers = (process.env.PACK_SMOKE_MANAGERS ?? "npm,pnpm").split(",").map((s) => s.trim()).filter(Boolean);
const rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const sitePkg = JSON.parse(fs.readFileSync(path.join(root, "examples", "starlight", "package.json"), "utf8"));
const astroVersion = process.env.PACK_SMOKE_ASTRO || sitePkg.dependencies.astro;
const starlightVersion = process.env.PACK_SMOKE_STARLIGHT || sitePkg.dependencies["@astrojs/starlight"];

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", shell: win, ...opts });
  if (r.status !== 0) fail(`${cmd} ${args.join(" ")} failed (${r.status})\n${r.stdout ?? ""}\n${r.stderr ?? ""}`);
  return (r.stdout ?? "") + (r.stderr ?? "");
}

const PORTS = [4410, 4411, 4412];
const portFree = (port) => new Promise((res) => {
  const s = net.createServer();
  s.once("error", () => res(false));
  s.listen({ port, host: "127.0.0.1" }, () => s.close(() => res(true)));
});
const pickPort = async () => { for (const p of PORTS) if (await portFree(p)) return p; return fail(`none of ports ${PORTS.join(",")} is free`); };

// Long-form path: os.tmpdir() can be an 8.3 short path on Windows (RUNNER~1), which makes Astro skip injected page scripts.
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pack-smoke-")));
const cleanups = [];
let child;
const posix = !win;
const stopChild = async () => {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise((r) => child.once("exit", r));
  try {
    if (posix) process.kill(-child.pid, "SIGINT"); // the server is its own process group (detached)
    else spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } catch { try { child.kill(); } catch { /* gone */ } }
  const t = setTimeout(() => { try { posix ? process.kill(-child.pid, "SIGKILL") : child.kill(); } catch { /* gone */ } }, 10_000);
  await gone;
  clearTimeout(t);
};

function copySite(dest) {
  fs.cpSync(path.join(root, "examples", "starlight"), dest, {
    recursive: true,
    filter: (src) => !["node_modules", "dist", ".astro"].includes(path.basename(src)),
  });
}

async function check(manager, tarball) {
  console.log(`\n== ${manager} ==`);
  const dir = path.join(tmp, `site-${manager}`);
  copySite(dir);
  const pkg = {
    name: `pack-smoke-site-${manager}`, private: true, type: "module", version: "0.0.0",
    dependencies: { astro: astroVersion, "@astrojs/starlight": starlightVersion, "starlight-pr-review": `file:${tarball.split(path.sep).join("/")}` },
  };
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify(pkg, null, 2));
  // Install the tarball on its own so a transitive/undeclared dependency shows up as a failure, not a hoisting accident.
  if (manager === "npm") run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts=false"], { cwd: dir });
  else run("pnpm", ["install", "--ignore-workspace", "--config.confirmModulesPurge=false"], { cwd: dir });

  const cfgPath = path.join(dir, "astro.config.mjs");
  let cfg = fs.readFileSync(cfgPath, "utf8");
  if (!cfg.includes("starlight({")) fail("example config has no starlight({ call to wire");
  cfg = `import { starlightPrReview } from 'starlight-pr-review';\n` + cfg.replace("starlight({", "starlight({\n\t\t\tplugins: [starlightPrReview()],");
  fs.writeFileSync(cfgPath, cfg);

  // Runtime exports as a consumer sees them: resolved from the site through the package's exports map (no shell, no quoting).
  const exportsOut = run(process.execPath, ["--input-type=module", "-e", "import('starlight-pr-review').then((m) => console.log(JSON.stringify(Object.keys(m).sort())))"], { cwd: dir, shell: false }).trim();
  const wantExports = JSON.stringify(["default", "starlightPrReview"]);
  if (exportsOut.split(/\r?\n/).pop() !== wantExports) fail(`${manager}: runtime exports of starlight-pr-review are ${exportsOut}, expected ${wantExports}`);
  console.log(`ok: runtime exports ${wantExports}`);

  // The CLI must start from the installed package.
  const help = manager === "npm" ? run("npx", ["--no-install", "starlight-pr-review", "--help"], { cwd: dir }) : run("pnpm", ["exec", "starlight-pr-review", "--help"], { cwd: dir });
  if (!/Usage: starlight-pr-review/.test(help)) fail(`--help output unexpected:\n${help}`);
  console.log("ok: starlight-pr-review --help");

  const port = await pickPort();
  let log = "";
  let exited = false;
  child = spawn(process.execPath, [path.join(dir, "node_modules", "astro", "bin", "astro.mjs"), "dev", "--port", String(port), "--host", "127.0.0.1", "--ignore-lock"], {
    cwd: dir, shell: false, detached: posix, stdio: ["ignore", "pipe", "pipe"],
    // ASTRO_DEV_BACKGROUND stops Astro from auto-daemonizing when it detects an AI agent (older Astro has no --ignore-lock).
    env: { ...process.env, PR_REVIEW_DRY_RUN: "1", NO_COLOR: "1", ASTRO_TELEMETRY_DISABLED: "1", ASTRO_DEV_BACKGROUND: "1" },
  });
  child.stdout.on("data", (d) => { log += d; });
  child.stderr.on("data", (d) => { log += d; });
  child.on("exit", () => { exited = true; });
  const base = `http://127.0.0.1:${port}`;
  const get = async (p) => {
    const deadline = Date.now() + 180_000;
    for (;;) {
      if (exited) fail(`dev server exited early\n${log}`);
      try {
        const r = await fetch(new URL(p, base), { signal: AbortSignal.timeout(60_000) });
        return { status: r.status, text: await r.text() };
      } catch (e) {
        if (Date.now() > deadline) fail(`timed out fetching ${p}: ${e}\n${log}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  };
  try {
    const page = await get("/guides/getting-started/");
    if (page.status !== 200) fail(`page returned ${page.status}\n${log}`);
    const tags = page.text.match(/data-pr-[a-z-]+=/g) ?? [];
    if (!tags.length) fail(`no data-pr-* tags in the page\n${log}`);
    console.log(`ok: page has ${tags.length} data-pr-* attributes`);

    // The injected page script is either a separate module (page.js) or inlined into the page, depending on platform/version.
    let injText = page.text;
    const pageJs = page.text.match(/src="([^"]*astro:scripts\/page\.js[^"]*)"/)?.[1];
    if (pageJs) {
      const inj = await get(pageJs);
      if (inj.status !== 200) fail(`injected page script returned ${inj.status}`);
      injText = inj.text;
    }
    const imp = [...injText.matchAll(/(?:from\s*|import\s*)["']([^"']*client\/main[^"']*)["']/g)].map((m) => m[1])[0];
    if (!imp) fail(`page does not import the client entrypoint\nOTHER SCRIPTS: ${[...page.text.matchAll(/<script[^>]*src="([^"]*)"/g)].map((m) => m[1]).filter((u) => !/starlight\/dist/.test(u)).join("\n")}\nSERVER LOG: ${log.slice(0, 3000)}\nASTRO-SCRIPTS MENTIONS: ${(page.text.match(/.{80}astro:scripts.{80}/g) ?? []).join("\n")}\n${[...page.text.matchAll(/<script[^>]*>/g)].map((m) => m[0]).join("\n")}\n${[...page.text.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1].slice(0, 300)).join("\n---\n")}`);
    const main = await get(imp);
    if (main.status !== 200) fail(`client module ${imp} returned ${main.status}\n${log}`);
    console.log(`ok: ${imp} -> 200`);
    // Follow the client's own imports one level: a file missing from the package, or outside Vite's fs allow list, shows up here.
    const seen = new Set([new URL(imp, base).pathname + new URL(imp, base).search]);
    const queue = [[imp, main.text]];
    while (queue.length) {
      const [from, text] = queue.shift();
      for (const m of text.matchAll(/(?:from\s*|import\s*\(?\s*)["'](\.{0,2}\/[^"']+|\/[^"']+)["']/g)) {
        const u = new URL(m[1], new URL(from, base));
        const key = u.pathname + u.search;
        if (seen.has(key)) continue;
        seen.add(key);
        const r = await get(key);
        if (r.status !== 200) fail(`client dependency ${m[1]} (from ${from}) returned ${r.status}\n${log}`);
        if (/\.(?:[mc]?[jt]sx?)(\?|$)/.test(u.pathname)) queue.push([key, r.text]);
      }
    }
    console.log(`ok: ${seen.size} client modules -> 200`);
    await get("/"); // let Vite finish any lazy work
    if (/\/@fs[^\n]*403|403[^\n]*\/@fs|outside of Vite serving allow list/i.test(log)) fail(`/@fs 403 in server log\n${log}`);
    // Without a PR or GitHub login the plugin's own gh preflight reports that gh is missing or logged out; that is expected here.
    const expected = /\[pr-review\].*GitHub CLI/i;
    const errors = log.split("\n").filter((l) => !expected.test(l) && /\berror\b|\[ERROR\]|Cannot find|ERR_MODULE_NOT_FOUND/i.test(l));
    if (errors.length) fail(`server log has errors:\n${errors.join("\n")}`);
    console.log("ok: server log clean");
  } finally {
    await stopChild();
  }
}

let code = 0;
try {
  const packDir = path.join(tmp, "pack");
  fs.mkdirSync(packDir);
  run("npm", ["run", "build"], { cwd: root });
  const out = run("npm", ["pack", "--pack-destination", packDir, "--json", "--ignore-scripts"], { cwd: root });
  const info = JSON.parse(out.slice(out.indexOf("[")))[0];
  const tarball = path.join(packDir, info.filename);
  console.log(`packed ${info.filename} (${info.files.length} files); astro ${astroVersion}, starlight ${starlightVersion}`);
  const names = info.files.map((f) => f.path);
  for (const must of ["bin/starlight-pr-review.mjs", "src/cli/main.mjs", "src/cli/lib.mjs", "dist/index.js", "dist/index.d.ts", "src/client/main.ts", "src/client/toolbar-app.ts"]) {
    if (!names.includes(must)) fail(`tarball is missing ${must}`);
  }
  const bad = names.filter((n) => /^(test|examples|sandbox|screenshots)\//.test(n) || /\.test\./.test(n));
  if (bad.length) fail(`tarball contains files that must not ship: ${bad.join(", ")}`);
  for (const m of managers) await check(m, tarball);
  console.log("\npack-smoke OK");
} catch (e) {
  console.error(`pack-smoke FAILED: ${e?.message ?? e}`);
  code = 1;
} finally {
  await stopChild();
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
}
process.exit(code);
