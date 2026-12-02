export interface Heading {
  line: number;
  level: number;
  title: string;
}

/** Number of lines occupied by YAML frontmatter at the top (including both `---`), else 0. */
export function frontmatterLines(lines: string[]): number {
  if (lines[0]?.trim() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) if (lines[i]!.trim() === "---" || lines[i]!.trim() === "...") return i + 1;
  return 0;
}

/** Plain text from heading source: badges, links, images, emphasis, code ticks, HTML and `{#id}` removed. */
export function cleanHeading(s: string): string {
  return s
    .replace(/:badge\[[^\]]*\](\{[^}]*\})?/g, "")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\{#[^}]*\}\s*$/, "")
    .replace(/(`+)(.*?)\1/g, "$2")
    .replace(/(\*\*|__|\*|~~)(.*?)\1/g, "$2")
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** ATX headings outside frontmatter and fenced code. Lines are 1-based source lines. */
export function findHeadings(source: string): Heading[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const out: Heading[] = [];
  let fence: { ch: string; len: number } | null = null;
  for (let i = frontmatterLines(lines); i < lines.length; i++) {
    const l = lines[i]!;
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    if (fence) {
      if (f && f[1]![0] === fence.ch && f[1]!.length >= fence.len && /^ {0,3}[`~]+\s*$/.test(l)) fence = null;
      continue;
    }
    if (f) {
      fence = { ch: f[1]![0]!, len: f[1]!.length };
      continue;
    }
    const m = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(l);
    if (m) out.push({ line: i + 1, level: m[1]!.length, title: cleanHeading(m[2]!) });
  }
  return out;
}

/** Nearest heading at or above `line`. */
export function sectionFor(headings: Heading[], line: number): Heading | null {
  let best: Heading | null = null;
  for (const h of headings) {
    if (h.line <= line) best = h;
    else break;
  }
  return best;
}
