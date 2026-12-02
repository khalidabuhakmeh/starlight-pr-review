import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { bodyLineOffset } from "../src/markdown/rehype-source-tags.js";

describe("bodyLineOffset with CRLF checkouts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prr-crlf-"));
  const body = "# Title\n\nText\n";
  const front = "---\ntitle: x\n---\n";
  const write = (t: string) => {
    const f = path.join(dir, `${Math.random().toString(36).slice(2)}.md`);
    fs.writeFileSync(f, t);
    return f;
  };
  it("whole file: CRLF on disk, LF in memory", () => {
    expect(bodyLineOffset(write((front + body).replace(/\n/g, "\r\n")), front + body)).toBe(0);
  });
  it("frontmatter stripped: CRLF on disk, LF body", () => {
    expect(bodyLineOffset(write((front + body).replace(/\n/g, "\r\n")), body)).toBe(3);
  });
  it("frontmatter stripped: CRLF on disk, CRLF body", () => {
    expect(bodyLineOffset(write((front + body).replace(/\n/g, "\r\n")), body.replace(/\n/g, "\r\n"))).toBe(3);
  });
  it("LF on disk still works", () => {
    expect(bodyLineOffset(write(front + body), body)).toBe(3);
  });
});
