#!/usr/bin/env node
// tsc does not emit plain .mjs files. The CLI and the plugin share src/shared/pr-detect.mjs, so copy it (and its types) into dist.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist", "shared");
fs.mkdirSync(out, { recursive: true });
for (const f of ["pr-detect.mjs", "pr-detect.d.mts"]) fs.copyFileSync(path.join(root, "src", "shared", f), path.join(out, f));
