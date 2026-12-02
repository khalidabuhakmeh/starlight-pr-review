#!/usr/bin/env node
// Build guard (T1.13): the dev-only pr-review plugin must leave no trace in a production build.
// Usage: node scripts/check-no-pr-review.mjs <build-output-dir>
// Scans HTML *markup* (attribute names, attribute values, inline <script> bodies; never text content, so docs prose that
// mentions these words is fine) and every .js/.mjs/.cjs/.css/.json/.map file (sourcemaps and manifests carry module paths). Exits 1 and prints file + match on any hit.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ATTR_NAME = /^data-pr-(src|lines|heading-line|code-lines|first)$/i;
const TOKEN = /data-pr-(?:src|lines|heading-line|code-lines|first)|__PR_REVIEW__|\/__pr-review|plugins\/pr-review/g;
const VALUE_TOKEN = /__PR_REVIEW__|\/__pr-review|plugins\/pr-review/g;
const CODE_EXT = new Set([".js", ".mjs", ".cjs", ".css", ".json", ".map"]);

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) yield* walk(p);
    else if (e.isFile()) yield p;
  }
}

const uniq = (a) => [...new Set(a)];
const hits = (re, s) => uniq(s.match(re) ?? []);

/** Matches found in HTML markup only. */
export function scanHtml(html) {
  const found = [];
  const tagRe = /<([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/g;
  const attrRe = /([^\s"'<>\/=]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+))?/g;
  for (const t of html.matchAll(tagRe)) {
    for (const a of t[2].matchAll(attrRe)) {
      if (ATTR_NAME.test(a[1])) found.push(`attribute ${a[1]}`);
      if (a[2]) for (const h of hits(VALUE_TOKEN, a[2])) found.push(`${a[1]}=…${h}…`);
    }
  }
  for (const s of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) for (const h of hits(TOKEN, s[1])) found.push(`inline script: ${h}`);
  for (const s of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) for (const h of hits(TOKEN, s[1])) found.push(`inline style: ${h}`);
  return uniq(found);
}

/** @returns {{file: string, matches: string[]}[]} */
export function scanDir(dir) {
  const out = [];
  for (const file of walk(dir)) {
    const ext = path.extname(file).toLowerCase();
    let matches;
    if (ext === ".html" || ext === ".htm") matches = scanHtml(fs.readFileSync(file, "utf8"));
    else if (CODE_EXT.has(ext)) matches = hits(TOKEN, fs.readFileSync(file, "utf8"));
    else continue;
    if (matches.length) out.push({ file: path.relative(dir, file).split(path.sep).join("/"), matches });
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const dir = process.argv[2];
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    console.error("usage: check-no-pr-review.mjs <build-output-dir>");
    process.exit(2);
  }
  const found = scanDir(dir);
  if (found.length) {
    console.error(`FAIL: dev-only pr-review plugin traces found in ${dir}:`);
    for (const f of found) console.error(`  ${f.file}: ${f.matches.join(", ")}`);
    process.exit(1);
  }
  console.log(`OK: no pr-review traces in ${dir}`);
}
