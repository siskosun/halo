import { literalEligibility } from "../packages/domain/knowledge.ts";
import { compileQuery } from "../packages/domain/chinese.ts";
import { check, type Obj } from "../packages/domain/model.ts";
import type { Pool } from "pg";
export async function evaluate(
  pool: Pool,
  docs: Obj[],
  questions: Obj[],
  product: string,
) {
  const ids = new Set(docs.map((x) => x.id));
  check(
    ids.size === docs.length && questions.length > 0,
    "文档编号重复或缺少题目",
  );
  const methods = ["simple", "literal", "scoped", "previous", "business"];
  const summary: Record<string, Obj> = Object.fromEntries(
    methods.map((k) => [
      k,
      {
        known: 0,
        hits: 0,
        top1: 0,
        top3: 0,
        reciprocalSum: 0,
        extras: 0,
        unanswerable: 0,
        falsePositives: 0,
      },
    ]),
  );
  const rows = [];
  for (const { query, expected, kind } of questions) {
    check(expected === null || ids.has(expected), "目标编号无效");
    const results: Obj = {};
    for (const method of methods) {
      const start = performance.now();
      let candidates: number[];
      let reasons: Obj[] | undefined;
      if (method === "simple") {
        const result = await pool.query(
          "select id from jsonb_to_recordset($1::jsonb) as d(id int,title text,body text) where (setweight(to_tsvector('simple',title),'A') || setweight(to_tsvector('simple',body),'B')) @@ websearch_to_tsquery('simple',$2) order by id",
          [JSON.stringify(docs), query],
        );
        candidates = result.rows.map((row) => row.id);
      } else {
        const match = method === "business" ? compileQuery(query) : undefined;
        const scored = docs
          .filter((d) => method === "literal" || d.product === product)
          .map((d) => {
            const fields = [d.title, d.body, ...d.aliases];
            const hit = match
              ? match(fields)
              : {
                  score:
                    method === "previous"
                      ? literalEligibility(query, fields)
                      : Number((d.title + " " + d.body).includes(query)),
                };
            return { id: d.id, ...hit };
          })
          .filter((d) => d.score > 0)
          .sort((a, b) => b.score - a.score || a.id - b.id);
        candidates = scored.map((d) => d.id);
        if (match) reasons = scored;
      }
      const durationMs = performance.now() - start;
      const r = summary[method],
        hit = expected !== null && candidates.includes(expected);
      if (expected === null) {
        r.unanswerable++;
        r.falsePositives += Number(candidates.length > 0);
      } else {
        r.known++;
        r.hits += Number(hit);
        if (hit) {
          const position = candidates.indexOf(expected) + 1;
          r.top1 += Number(position === 1);
          r.top3 += Number(position <= 3);
          r.reciprocalSum += 1 / position;
        }
        r.extras += candidates.length - Number(hit);
      }
      results[method] = {
        candidates,
        reasons,
        durationMs,
        hit: expected === null ? null : hit,
        falsePositive: expected === null && candidates.length > 0,
      };
    }
    rows.push({ query, expected, kind, results });
  }
  for (const method of methods) {
    const s = summary[method];
    s.mrr = s.known ? s.reciprocalSum / s.known : null;
    delete s.reciprocalSum;
    const timings = rows
      .map((r) => r.results[method].durationMs)
      .sort((a, b) => a - b);
    s.medianMs = timings[Math.ceil(timings.length * 0.5) - 1];
    s.p95Ms = timings[Math.ceil(timings.length * 0.95) - 1];
  }
  return { summary, rows };
}
