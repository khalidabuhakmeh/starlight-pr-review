/** Small dependency-free line diff (LCS). Used by the suggestion editor to show what a suggestion changes. */
export type DiffOp = { op: "eq" | "add" | "del"; text: string };

/** Above this many table cells (a.length * b.length after trimming) fall back to delete-all/add-all. */
const MAX_CELLS = 4_000_000;

export function lineDiff(a: string[], b: string[]): DiffOp[] {
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let ea = a.length;
  let eb = b.length;
  while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) {
    ea--;
    eb--;
  }
  const out: DiffOp[] = a.slice(0, s).map((text) => ({ op: "eq", text }));
  const am = a.slice(s, ea);
  const bm = b.slice(s, eb);
  out.push(...middle(am, bm));
  out.push(...a.slice(ea).map((text): DiffOp => ({ op: "eq", text })));
  return out;
}

function middle(a: string[], b: string[]): DiffOp[] {
  if (!a.length) return b.map((text) => ({ op: "add", text }));
  if (!b.length) return a.map((text) => ({ op: "del", text }));
  if (a.length * b.length > MAX_CELLS) return [...a.map((text): DiffOp => ({ op: "del", text })), ...b.map((text): DiffOp => ({ op: "add", text }))];
  const n = a.length;
  const m = b.length;
  // lcs[i][j] = LCS length of a[i..], b[j..]
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i * w + j] = a[i] === b[j] ? t[(i + 1) * w + j + 1]! + 1 : Math.max(t[(i + 1) * w + j]!, t[i * w + j + 1]!);
    }
  }
  const out: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ op: "eq", text: a[i]! });
      i++;
      j++;
    } else if (t[(i + 1) * w + j]! >= t[i * w + j + 1]!) out.push({ op: "del", text: a[i++]! });
    else out.push({ op: "add", text: b[j++]! });
  }
  while (i < n) out.push({ op: "del", text: a[i++]! });
  while (j < m) out.push({ op: "add", text: b[j++]! });
  return out;
}

export function diffStats(d: DiffOp[]): { added: number; removed: number } {
  return { added: d.filter((x) => x.op === "add").length, removed: d.filter((x) => x.op === "del").length };
}
