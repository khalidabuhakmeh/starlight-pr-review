/**
 * The page's active client adapter. main.ts installs the site's module (via the virtual module) before the drawer starts;
 * everything else reads it at call time. Without an install the defaults apply.
 */
import { defaultTheme, resolveClientAdapter, themeVars } from "../adapters/defaults.js";
import type { ClientAdapter, PrReviewTheme, ResolvedClientAdapter } from "../adapters/types.js";

let active: ResolvedClientAdapter = resolveClientAdapter();
let theme: PrReviewTheme = defaultTheme;

export const clientAdapter = (): ResolvedClientAdapter => active;
export const clientTheme = (): PrReviewTheme => theme;
export const clientThemeVars = () => themeVars(theme);

export function installClientAdapter(site?: ClientAdapter | null, siteTheme?: PrReviewTheme | null): void {
  active = resolveClientAdapter(site);
  theme = { ...defaultTheme, ...(siteTheme ?? {}) };
}
