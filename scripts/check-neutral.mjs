#!/usr/bin/env node
// Keeps the package site-agnostic. Scans tracked files, history, identities and refs.
// Dev tooling only: not part of the published package.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createMatcher, hashEntry } from "./lib/neutral.mjs";

const git = (args, opts = {}) =>
  execFileSync("git", args, { encoding: "latin1", maxBuffer: 1 << 30, ...opts });

/** Scan tracked paths and contents. Returns [{ kind, path, line?, tokens }]. */
export function scanTree(matcher = createMatcher(), cwd = process.cwd()) {
  const hits = [];
  const paths = git(["ls-files", "-z"], { cwd }).split("\0").filter(Boolean);
  for (const p of paths) {
    const pt = matcher.matchTokens(p);
    if (pt.length) hits.push({ kind: "path", path: p, tokens: pt });
    let buf;
    try { buf = readFileSync(`${cwd}/${p}`); } catch { continue; }
    for (const h of matcher.scanText(buf.toString("latin1"))) hits.push({ kind: "content", path: p, ...h });
  }
  return hits;
}

function scanHistory(matcher, cwd) {
  const hits = [];
  for (const h of matcher.scanText(git(["log", "--all", "--format=%B"], { cwd })))
    hits.push({ kind: "history-message", path: "(commit messages)", ...h });
  // Full patches, tracking the current commit and file.
  let sha = "?", file = "(header)";
  const seen = new Set();
  for (const [i, line] of git(["log", "--all", "-p"], { cwd }).split("\n").entries()) {
    const m = /^commit ([0-9a-f]{40})/.exec(line);
    if (m) { sha = m[1]; file = "(header)"; continue; }
    const d = /^diff --git a\/(.*) b\/(.*)$/.exec(line);
    if (d) file = d[2];
    const tokens = matcher.matchTokens(line);
    for (const t of tokens) {
      const key = `${sha}\0${file}\0${t}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ kind: "history", path: `${sha.slice(0, 12)} ${file}`, tokens: [t] });
    }
  }
  for (const l of git(["log", "--all", "--format=%an %ae %cn %ce"], { cwd }).split("\n")) {
    const t = matcher.matchTokens(l);
    if (t.length) hits.push({ kind: "identity", path: "(author/committer)", tokens: t });
  }
  for (const l of git(["for-each-ref", "--format=%(refname)"], { cwd }).split("\n")) {
    const t = matcher.matchTokens(l);
    if (t.length) hits.push({ kind: "ref", path: l, tokens: t });
  }
  return hits;
}

function main() {
  const args = process.argv.slice(2);
  if (args[0] === "--hash") {
    if (!args[1]) { console.error("usage: check-neutral.mjs --hash <term>"); process.exit(2); }
    const { len, hash } = hashEntry(args[1]);
    console.log(`  { len: ${len}, hash: "${hash}" },`);
    return;
  }
  const t0 = Date.now();
  const matcher = createMatcher();
  const hits = [...scanTree(matcher), ...scanHistory(matcher, process.cwd())];
  const counts = {};
  for (const h of hits) {
    counts[h.kind] = (counts[h.kind] ?? 0) + 1;
    const where = h.line ? `${h.path}:${h.line}` : h.path;
    console.log(`${h.kind}: ${where}  [${h.tokens.join(", ")}]`);
  }
  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(`\ncheck:neutral: ${hits.length} hit(s) ${JSON.stringify(counts)} in ${secs}s`);
  process.exit(hits.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
