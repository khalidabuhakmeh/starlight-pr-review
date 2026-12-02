// Site-neutrality matcher. Terms are stored only as salted SHA-256 digests plus lengths,
// so the list itself can live in the repository. Add terms with:
//   node scripts/check-neutral.mjs --hash <term>
import { createHash } from "node:crypto";

export const SALT = "starlight-pr-review/neutral/v1:";

// Entries: { len, hash } where hash = sha256(SALT + term), term lowercased with joiners removed.
export const TERMS = [
  { len: 6, hash: "70ae18dffa133be6a838975873d0edf71e733b2a5afde630ed5be67230de0a4e" },
  { len: 14, hash: "4abff8ec34b0439101fe76aae50ed0d6ebd6b90df6a60aa641eff4ef3510a3d4" },
  { len: 14, hash: "bf365c2903432d8d341f86ba5d1e213b2b40925c14aef19cbd393fe98a7936cb" },
  { len: 9, hash: "1d75624297c6e9fb0d616334bc6cf2fbe31791a6ffebbd6330fabcf722d6439f" },
  { len: 24, hash: "8a58ba034bc99da0bc820a4ac1eb345fc9a792166a0257ce24358a34b2ab33f6" },
];

const TOKEN = /[a-z0-9]+(?:[-_.][a-z0-9]+)*/g;
const JOINERS = /[-_.]/g;

export function digest(text, salt = SALT) {
  return createHash("sha256").update(salt + text).digest("hex");
}

/** Normalise a term the same way the matcher normalises tokens. */
export function normalizeTerm(term) {
  return term.toLowerCase().replace(JOINERS, "");
}

export function hashEntry(term, salt = SALT) {
  const n = normalizeTerm(term);
  return { len: n.length, hash: digest(n, salt) };
}

/** Build a matcher over a list of { len, hash } entries. */
export function createMatcher(terms = TERMS, salt = SALT) {
  const byLen = new Map();
  for (const { len, hash } of terms) {
    if (!byLen.has(len)) byLen.set(len, new Set());
    byLen.get(len).add(hash);
  }
  const lengths = [...byLen.keys()];
  const cache = new Map();

  function windowsHit(s) {
    for (const len of lengths) {
      if (s.length < len) continue;
      const set = byLen.get(len);
      for (let i = 0; i + len <= s.length; i++) {
        if (set.has(digest(s.slice(i, i + len), salt))) return true;
      }
    }
    return false;
  }

  function tokenHit(token) {
    let r = cache.get(token);
    if (r === undefined) {
      const stripped = token.replace(JOINERS, "");
      r = windowsHit(token) || (stripped !== token && windowsHit(stripped));
      cache.set(token, r);
    }
    return r;
  }

  /** Returns the offending tokens found in one string. */
  function matchTokens(text) {
    const out = [];
    for (const t of new Set(text.toLowerCase().match(TOKEN) ?? [])) if (tokenHit(t)) out.push(t);
    return out;
  }

  /** Returns [{ line, tokens }] (1-based lines) for multi-line text. */
  function scanText(text) {
    const hits = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.length < 6) continue;
      const tokens = matchTokens(l);
      if (tokens.length) hits.push({ line: i + 1, tokens });
    }
    return hits;
  }

  return { matchTokens, scanText, test: (text) => matchTokens(text).length > 0 };
}
