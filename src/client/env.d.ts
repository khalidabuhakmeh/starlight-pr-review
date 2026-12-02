declare module "*.css?inline" {
  const css: string;
  export default css;
}

declare module "virtual:starlight-pr-review/client-adapter" {
  import type { ClientAdapter, PrReviewTheme } from "../adapters/types.js";
  /** The site's client module (default export), or `{}` when the adapter names none. */
  const site: ClientAdapter;
  export const theme: PrReviewTheme;
  export default site;
}
