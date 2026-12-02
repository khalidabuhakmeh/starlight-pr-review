import { describe, expect, it } from "vitest";
import { IMAGE_MIME, imageMime, isImagePath } from "../src/shared/blob.js";

describe("image allowlist (shared/blob.ts)", () => {
  it("maps allowed image extensions, case-insensitively", () => {
    expect(imageMime("a/b/diagram.SVG")).toBe("image/svg+xml");
    expect(imageMime("x.png")).toBe("image/png");
    expect(imageMime("x.jpeg")).toBe("image/jpeg");
    expect(isImagePath("x.webp")).toBe(true);
  });

  it.each(["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString"])(
    "an Object.prototype member as extension (.%s) is not an image",
    (ext) => {
      expect(imageMime(`docs/payload.${ext}`)).toBeUndefined();
      expect(isImagePath(`docs/payload.${ext}`)).toBe(false);
    },
  );

  it("rejects files without an extension, dotfiles and other types", () => {
    for (const p of ["Makefile", ".png", "dir.png/file", "x.psd", "x.svgz", "x.png.exe"]) expect(imageMime(p), p).toBeUndefined();
  });

  it("the map is frozen and has no prototype", () => {
    expect(Object.isFrozen(IMAGE_MIME)).toBe(true);
    expect(Object.getPrototypeOf(IMAGE_MIME)).toBeNull();
  });
});
