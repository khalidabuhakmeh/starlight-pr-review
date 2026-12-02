/**
 * Content path -> site route. Mirrors Astro's glob loader (`getContentEntryIdAndSlug`):
 *   slug = relative path without extension, each segment passed through github-slugger, trailing "/index" removed;
 * a frontmatter `slug:` overrides it (generateIdDefault). Starlight serves slug `x/y` at `/x/y/`, slug `index` at `/`.
 * Files whose basename starts with `_` are not loaded by docsLoader().
 */
import { slug as githubSlug } from "github-slugger";

export interface UrlMapOptions {
  /** Repo-relative content dir with a trailing slash, e.g. "src/content/docs/". */
  prefix: string;
  /** Frontmatter `slug:` value, if the page sets one. */
  frontmatterSlug?: string;
}

export function isPagePath(path: string, prefix: string): boolean {
  if (!path.startsWith(prefix)) return false;
  const rel = path.slice(prefix.length);
  const base = rel.slice(rel.lastIndexOf("/") + 1);
  return /\.mdx?$/i.test(rel) && !base.startsWith("_");
}

export function slugForPath(path: string, o: UrlMapOptions): string | undefined {
  const prefix = o.prefix;
  if (!isPagePath(path, prefix)) return undefined;
  if (o.frontmatterSlug) return o.frontmatterSlug.replace(/^\/+|\/+$/g, "");
  const rel = path.slice(prefix.length).replace(/\.mdx?$/i, "");
  return rel.split("/").map((s) => githubSlug(s)).join("/").replace(/\/index$/, "");
}

/** Route such as "/guides/foo/" (or "/" for the docs index); undefined for non-page files. */
export function urlForPath(path: string, o: UrlMapOptions): string | undefined {
  const slug = slugForPath(path, o);
  if (slug === undefined) return undefined;
  return slug === "" || slug === "index" ? "/" : `/${slug}/`;
}

/** Extract `slug:` from YAML frontmatter at the top of a source file (simple scalar only). */
export function frontmatterSlug(source: string): string | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(source);
  if (!m) return undefined;
  const s = /^slug:[ \t]*(.+?)[ \t]*$/m.exec(m[1]!);
  return s ? s[1]!.replace(/^(["'])(.*)\1$/, "$2") : undefined;
}

/** "getting-started_guide" -> "Getting started guide". Display fallback only. */
export function prettifySegment(seg: string): string {
  const t = seg.replace(/\.mdx?$/i, "").replace(/[-_]+/g, " ").trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : seg;
}
/** Prettified folder name; `overrides` maps a folder segment to the exact label to use instead (casing the prettifier would lose). */
export const prettifyFolder = (seg: string, overrides: Readonly<Record<string, string>> = {}): string =>
  Object.hasOwn(overrides, seg) ? overrides[seg]! : prettifySegment(seg);

/** Fallback page title from the path: the file name, or the parent folder for an index page. */
export function titleFromPath(path: string, prefix: string): string {
  const segs = path.slice(path.startsWith(prefix) ? prefix.length : 0).split("/");
  const last = segs.pop() ?? "";
  const base = last.replace(/\.mdx?$/i, "");
  return prettifySegment(base === "index" && segs.length ? segs[segs.length - 1]! : base);
}

/** Section folders of a page path: [top folder] or [top folder, subfolder]; [] for pages in the docs root. */
export function sectionFolders(path: string, prefix: string): string[] {
  const dirs = path.slice(prefix.length).split("/").slice(0, -1);
  return dirs.slice(0, 2);
}
