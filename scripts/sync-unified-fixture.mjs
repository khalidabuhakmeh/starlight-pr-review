#!/usr/bin/env node
// Copies the example site's src/ and public/ into fixtures/unified so both sites render identical content.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const d of ["src", "public"]) {
  const to = path.join(root, "fixtures", "unified", d);
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(path.join(root, "examples", "starlight", d), to, { recursive: true });
}
