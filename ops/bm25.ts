import type { Obj } from "../packages/domain/model.ts";
import { clean } from "../packages/domain/chinese.ts";
// Character bigrams, no domain expansion. Positive score returns a candidate, no gating or issuance.
function units(x: string) {
  const s = clean(x);
  return s.length <= 1
    ? [s]
    : Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2));
}
export function bm25(query: string, docs: Obj[]) {
  const corpus = docs.map((d) => ({
    id: d.id,
    tokens: [d.title, d.body, ...d.aliases].flatMap(units),
  }));
  const avg = corpus.reduce((n, r) => n + r.tokens.length, 0) / corpus.length;
  const grams = [...new Set(units(query))];
  const weights = grams.map((k) => {
    const n = corpus.filter((r) => r.tokens.includes(k)).length;
    return Math.log(1 + (corpus.length - n + 0.5) / (n + 0.5));
  });
  return corpus
    .map((row) => {
      const den = 1.2 * (0.25 + (0.75 * row.tokens.length) / avg);
      const score = grams.reduce((sum, k, i) => {
        const f = row.tokens.filter((t) => t === k).length;
        return sum + (weights[i] * 2.2 * f) / (f + den);
      }, 0);
      return { id: row.id, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.id - b.id)
    .map((x) => x.id);
}
