import { describe, expect, it } from "vitest";
import { fenceFor, formatFileBody, formatLineBody, inlineCode, permalink, quoteBlock, suggestionBlock } from "../src/shared/format-body.js";

describe("fenceFor", () => {
  it("is at least 3 and longer than any backtick run", () => {
    expect(fenceFor("plain")).toBe("```");
    expect(fenceFor("a ` b")).toBe("```");
    expect(fenceFor("```csharp\nx\n```")).toBe("````");
    expect(fenceFor("a ```` b ``` c")).toBe("`````");
  });
});

describe("LINE body", () => {
  it("comment only", () => expect(formatLineBody({ body: "nit  \n" })).toBe("nit"));
  it("comment + suggestion (multi-line, preserved exactly incl. trailing spaces)", () => {
    expect(formatLineBody({ body: "use this", suggestion: "a  \n\n  b" })).toBe("use this\n\n```suggestion\na  \n\n  b\n```");
  });
  it("empty suggestion deletes the lines", () => {
    expect(suggestionBlock("")).toBe("```suggestion\n```");
    expect(formatLineBody({ body: "remove", suggestion: "" })).toBe("remove\n\n```suggestion\n```");
  });
  it("nested fences get a longer outer fence", () => {
    const s = "```csharp\nvar x = 1;\n```";
    expect(suggestionBlock(s)).toBe("````suggestion\n" + s + "\n````");
  });
  it("suggestion without a comment", () => expect(formatLineBody({ body: "", suggestion: "x" })).toBe("```suggestion\nx\n```"));
});

describe("FILE body (D4)", () => {
  const base = { owner: "o", repo: "r", sha: "abc123", path: "src/content/docs/a b.md", startLine: 4, endLine: 9 };
  it("permalink", () => {
    expect(permalink(base)).toBe("https://github.com/o/r/blob/abc123/src/content/docs/a%20b.md#L4-L9");
    expect(permalink({ ...base, endLine: 4 })).toMatch(/#L4$/);
  });
  it("comment, quote, permalink", () => {
    const b = formatFileBody({ ...base, body: "Unclear.", quote: "line one\n\nline three" });
    expect(b).toBe("Unclear.\n\n**Quoted text**\n\n```text\nline one\n\nline three\n```\n\nSource: https://github.com/o/r/blob/abc123/src/content/docs/a%20b.md#L4-L9");
  });
  it("suggestion becomes a 'Proposed text' fenced block, with a safe fence", () => {
    const b = formatFileBody({ ...base, body: "Rewrite", suggestion: "use ``` carefully" });
    expect(b).toContain("**Proposed text**\n\n````text\nuse ``` carefully\n````");
    expect(b).not.toContain("```suggestion");
  });
  it("mentions, issue refs and Markdown in the quote end up inside the fence; the reviewer's own text is untouched", () => {
    const b = formatFileBody({ ...base, body: "cc @alice see #12", quote: "ping @someone about #123 and **bold** <b>x</b>" });
    const fence = b.indexOf("```text\n");
    const after = b.slice(fence);
    expect(b.slice(0, fence)).toContain("cc @alice see #12"); // intent preserved
    expect(b.slice(0, fence)).not.toMatch(/@someone|#123/); // nothing automatic outside the fence
    expect(after).toContain("ping @someone about #123");
    expect(after.split("\n")[0]).toBe("```text");
  });
  it("quote with backticks gets a longer fence", () => {
    expect(quoteBlock("a ``` b")).toBe("**Quoted text**\n\n````text\na ``` b\n````");
  });
  it("inlineCode handles backticks in the string", () => {
    expect(inlineCode("a/b.md")).toBe("`a/b.md`");
    expect(inlineCode("a`b.md")).toBe("``a`b.md``");
    expect(inlineCode("`lead.md")).toBe("`` `lead.md ``");
    expect(inlineCode("x``y")).toBe("```x``y```");
    expect(inlineCode("a\nb")).toBe("`a b`");
  });
});
