import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../src/client/styles.css", import.meta.url), "utf8");

describe("drawer stylesheet", () => {
  it("every control inherits the drawer font (no UA 'Times'/'Arial' fallbacks)", () => {
    expect(css).toMatch(/button,\s*input,\s*select,\s*textarea\s*\{[^}]*font:\s*inherit;[^}]*letter-spacing:\s*inherit;/);
  });
  it("the host sets the font from the Starlight font token, so the overlay layer (outside the aside) inherits it too", () => {
    const host = /:host\s*\{[^}]*\}/.exec(css)![0];
    expect(host).toMatch(/font:\s*13px\/1\.4\s*var\(--prr-font\)/);
    // Starlight leaves --sl-font unset on a stock site; the chain must still resolve (else all: initial leaves the browser serif).
    expect(host).toContain("--prr-font: var(--prr-site-font, var(--sl-font, var(--sl-font-system,");
  });
  it("the host follows the page's color scheme, so native controls match light and dark", () => {
    const host = /:host\s*\{[^}]*\}/.exec(css)![0];
    expect(host).toMatch(/color-scheme:\s*inherit/);
    expect(host).toMatch(/accent-color:\s*var\(--prr-accent\)/);
  });
  it("uses no one-sided accent borders", () => {
    expect(css).not.toMatch(/border-(left|right|top|bottom):\s*[2-9]px/);
  });

  it("z-order: page overlay layer < drawer < modals and the image viewer", () => {
    const z = (sel: string) => Number(new RegExp(`${sel.replace(/[.]/g, "\\.")}\\s*\\{[^}]*z-index:\\s*(\\d+)`).exec(css)![1]);
    const layer = z(".layer");
    const drawer = z("aside.drawer");
    expect(layer).toBeLessThan(drawer);
    expect(z(".modal-wrap")).toBeGreaterThan(drawer);
    expect(z(".viewer-wrap")).toBeGreaterThan(drawer);
  });
});
