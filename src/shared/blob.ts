/** Image allowlist for GET /blob (shared by server and client). No runtime imports. */
// Null-prototype and frozen, and only ever read through `imageMime` (own keys only): a PR file whose "extension" is an
// Object.prototype member (payload.constructor, x.toString, x.__proto__) must never resolve to an allowed image type.
export const IMAGE_MIME: Readonly<Record<string, string>> = Object.freeze(
  Object.assign(Object.create(null) as Record<string, string>, {
    svg: "image/svg+xml",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    avif: "image/avif",
  }),
);
/** Binary types that are not previewable as images (metadata only). */
export const OTHER_BINARY_EXTS: ReadonlySet<string> = new Set([
  "ico", "bmp", "tif", "tiff", "pdf", "zip", "gz", "tgz", "tar", "7z", "woff", "woff2", "ttf", "otf", "eot", "mp4", "webm", "mov", "mp3", "wav", "ogg", "wasm", "dll", "exe", "pfx", "snk", "nupkg", "jar", "bin", "psd", "ai", "sketch", "fig",
]);
export const MAX_BLOB_BYTES = 10 * 1024 * 1024;
/** Cap for ApiFile.patch. */
export const MAX_PATCH_CHARS = 200 * 1024;

export const extOf = (path: string): string => {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i + 1).toLowerCase();
};
export const imageMime = (path: string): string | undefined => {
  const ext = extOf(path);
  return Object.hasOwn(IMAGE_MIME, ext) ? IMAGE_MIME[ext] : undefined;
};
export const isImagePath = (path: string): boolean => imageMime(path) !== undefined;
