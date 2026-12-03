// @ts-check
// Neutral fixture for scripts/readme-shots.mjs. Typed against src/shared/api.ts and covered by `npm run typecheck`,
// so it cannot drift from the real ApiState / DiffResponse. No real PR, repo or person.
// Paths are repo-relative, like the data-pr-src tags (this repo keeps the site in examples/starlight).
const PRE = "examples/starlight/src/content/docs/";
/** @param {string} p */
const D = (p) => PRE + p;
// spec: { at: first new line, before: [ctx], del: [], add: [], after: [ctx], sec: [headingLine, title] }
/** @typedef {{at:number,before:string[],del:string[],add:string[],after:string[],sec:[number|null,string|null]}} Spec */
/** @type {Record<string, Spec[]>} */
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
/** @param {Spec} spec @param {number} index @returns {import("../../src/shared/api.js").ApiDiffHunk} */
const diffOf = (spec, index) => {
  let o = spec.at - spec.before.length, n = o;
  /** @type {import("../../src/shared/api.js").ApiDiffLine[]} */
  const lines = [];
  for (const t of spec.before) lines.push({ type: "ctx", oldNo: o++, newNo: n++, text: t });
  for (const t of spec.del) lines.push({ type: "del", oldNo: o++, text: t });
  for (const t of spec.add) lines.push({ type: "add", newNo: n++, text: t });
  for (const t of spec.after) lines.push({ type: "ctx", oldNo: o++, newNo: n++, text: t });
  const start = spec.at - spec.before.length;
  return { index, header: `@@ -${start},${o - start} +${start},${n - start} @@`, oldStart: start, oldLines: o - start, newStart: start, newLines: n - start, region: "body", lines };
};
/** @type {import("../../src/shared/api.js").ApiFile[]} */
const files = [];
for (const [p, specs] of Object.entries(SPECS)) {
  const renamed = p.endsWith("legacy-options.md");
  const route = "/" + p.slice(PRE.length).replace(/(\/index)?\.mdx?$/, "") + "/";
  const hunks = specs.map((s, i) => ({
    index: i, newStart: s.at, newEnd: s.at + s.add.length - 1, addedLines: s.add.map((_, k) => s.at + k), removed: s.del.length ? [{ afterNewLine: s.at - 1, oldStart: s.at, count: s.del.length }] : [],
    sectionHeadingLine: s.sec[0], sectionTitle: s.sec[1], fingerprint: (++fp).toString(16).padStart(20, "0"), viewed: viewedSet.has(`${p}#${i}`), region: /** @type {const} */ ("body"),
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
/** @type {import("../../src/shared/api.js").ApiState} */
export const state = {
  binding: "example/docs#7", status: { enabled: true, dryRun: false }, repo: "example/docs", contentPrefix: PRE,
  pr: { number: 7, title: "Refresh the setup and API docs", author: "docs-author", headRefOid: "0123456789abcdef0123456789abcdef01234567", baseRefName: "main", headRefName: "docs/refresh-setup", url: "https://github.com/example/docs/pull/7", labels: [] },
  prAuthor: { login: "docs-author", avatarUrl: "" }, viewer: { login: "reviewer", avatarUrl: "" }, dryRun: false,
  drift: { ok: true, localHead: "0123456", prHead: "0123456", checkedAt: new Date().toISOString() },
  files, drafts: [], reviewId: null, rounds: [], progress: { viewed: viewedSet.size, total },
};
/** @param {string} p @returns {import("../../src/shared/api.js").DiffResponse} */
export const diffFor = (p) => ({ path: p, hunks: (SPECS[p] ?? []).map(diffOf) });
