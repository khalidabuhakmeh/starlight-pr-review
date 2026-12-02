import { describe, expect, it } from "vitest";
import * as entry from "../src/index.js";
import type { ClientAdapter, PrReviewAdapter, PrReviewOptions, PrReviewTheme } from "../src/index.js";

// Compile-level check: these types must stay importable from the package entry (`npm run typecheck`).
const theme: PrReviewTheme = { accent: "red" };
const client: ClientAdapter = {};
const adapter: PrReviewAdapter = { theme, labelCasing: { api: "API" } };
const options: PrReviewOptions = { adapter };

describe("public API", () => {
  it("exports exactly the supported runtime API", () => {
    expect(Object.keys(entry).sort()).toEqual(["default", "starlightPrReview"]);
  });
  it("type fixtures are well-formed", () => {
    expect([client, options].length).toBe(2);
  });
});
