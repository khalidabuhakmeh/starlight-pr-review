import { describe, expect, it } from "vitest";
import { badLogLines } from "../scripts/lib/dev-site.mjs";

const I18N = `{"message":"The collection \\"i18n\\" does not exist or is empty. Please check your content config file for errors.","label":"content","level":"warn"}`;
const I18N_TEXT = `23:51:57 [WARN] [content] The collection "i18n" does not exist or is empty. Please check your content config file for errors.`;
const GH = "23:39:24 [ERROR] [pr-review] GitHub CLI is not logged in to github.com. Install the GitHub CLI (https://cli.github.com) and run `gh auth login`";

describe("smoke log filter", () => {
  it("allows exactly the two known notices", () => {
    expect(badLogLines(`${I18N}\n${I18N_TEXT}\n${GH}\nready in 10ms`)).toEqual([]);
  });
  it("still fails unrelated lines that merely contain an allowed phrase", () => {
    const a = `23:39:24 [ERROR] [pr-review] boom: GitHub CLI is not logged in to github.com`;
    const b = `{"message":"Other failure. The collection \\"i18n\\" does not exist or is empty.","label":"x","level":"error"}`;
    const d = `${I18N_TEXT} Extra.`;
    const c = `${GH} and then something broke`;
    expect(badLogLines([a, b, c, d].join("\n"))).toEqual([a, b, c, d]);
  });
  it("flags ordinary warnings and errors", () => {
    expect(badLogLines("[WARN] x\nfine\nfoo error bar")).toEqual(["[WARN] x", "foo error bar"]);
  });
});
