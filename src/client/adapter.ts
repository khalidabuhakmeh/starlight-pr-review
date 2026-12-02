/**
 * The page's active client adapter. main.ts installs the site's module (via the virtual module) before the drawer starts;
 * everything else reads it at call time. Without an install the defaults apply.
 */
import { defaultTheme, resolveClientAdapter, themeVars } from "../adapters/defaults.js";
import type { ClientAdapter, PrReviewTheme, ResolvedClientAdapter } from "../adapters/types.js";

let active: ResolvedClientAdapter = resolveClientAdapter();
/** The site's explicit theme overrides only; the drawer stylesheet supplies the defaults. */
let overrides: PrReviewTheme = {};

export const clientAdapter = (): ResolvedClientAdapter => active;
/** The effective theme (defaults plus site overrides), for display and tests. */
export const clientTheme = (): PrReviewTheme => ({ ...defaultTheme, ...overrides });
/** Inline custom properties for the drawer host: site overrides only. */
export const clientThemeVars = () => themeVars(overrides);

export function installClientAdapter(site?: ClientAdapter | null, siteTheme?: PrReviewTheme | null): void {
  active = resolveClientAdapter(site);
  overrides = { ...(siteTheme ?? {}) };
}
