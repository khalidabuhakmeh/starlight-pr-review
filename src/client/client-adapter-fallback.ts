/** Stand-in for `virtual:starlight-pr-review/client-adapter` outside Vite (unit tests alias to it): no site module, default theme. */
import type { ClientAdapter, PrReviewTheme } from "../adapters/types.js";

const site: ClientAdapter = {};
export const theme: PrReviewTheme = {};
export default site;
