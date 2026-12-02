import rehypePrSourceTags from "./rehype-source-tags.js";
import rehypePrSourceTagsPost from "./rehype-source-tags-post.js";
import { satteriPrSourceTags, satteriPrSourceTagsPost } from "./satteri-source-tags.js";

type Logger = { warn(m: string): void; debug(m: string): void };
export type ProcessorKind = "satteri" | "unified" | "unknown";

/** Duck-typed: never imports either processor package. */
export function detectProcessor(processor: any): ProcessorKind {
  if (Array.isArray(processor?.options?.hastPlugins)) return "satteri";
  if (Array.isArray(processor?.options?.rehypePlugins)) return "unified";
  return "unknown";
}

const nameOf = (p: any): string => (Array.isArray(p) ? p[0] : p)?.name ?? "";

/** Call at `astro:config:setup`: puts the pre-Expressive-Code plugin first. Returns whether tagging is available. */
export function registerSourceTagging(processor: any, logger: Logger): boolean {
  const kind = detectProcessor(processor);
  if (kind === "unknown") {
    logger.warn(
      `markdown processor "${processor?.name ?? "unknown"}" is not supported (no options.hastPlugins or options.rehypePlugins); block-level source tagging disabled`,
    );
    return false;
  }
  const warn = (m: string) => logger.warn(m);
  if (kind === "satteri") processor.options.hastPlugins.unshift(() => satteriPrSourceTags({ warn }));
  else processor.options.rehypePlugins.unshift([rehypePrSourceTags, { warn }]);
  return true;
}

/**
 * Call at `astro:config:done`: appends the post plugin after Expressive Code, whatever the
 * integration order was.
 */
export function registerSourceTaggingPost(processor: any, logger: Logger): boolean {
  const kind = detectProcessor(processor);
  if (kind === "unknown") return false;
  const warn = (m: string) => logger.warn(m);
  const list: any[] = kind === "satteri" ? processor.options.hastPlugins : processor.options.rehypePlugins;
  if (kind === "satteri") list.push(() => satteriPrSourceTagsPost({ warn }));
  else list.push([rehypePrSourceTagsPost, { warn }]);
  logger.debug(`${kind} plugin order: ${list.map(nameOf).join(" > ")}`);
  return true;
}
