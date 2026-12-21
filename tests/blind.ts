import {gunzipSync} from "node:zlib";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { seedCorpus } from "./corpus.ts";
import { bm25 } from "../ops/bm25.ts";
import { person } from "../ops/seed.ts";
import { cluster } from "../ops/postgres.ts";
import { evaluate } from "../ops/retrieval.ts";
import { Store } from "../packages/db/store.ts";
import { Service } from "../packages/domain/service.ts";
import { hash, id, type Obj } from "../packages/domain/model.ts";
import { compileQuery, type Ablation } from "../packages/domain/chinese.ts";

// 只读冻结文件。脚本没有更新快照、学习题目或把正确答案传入匹配器的入口。
const read = (file: string) =>
  readFileSync(file, "utf8").replaceAll("\r\n", "\n");
function fixture(name: string) {
  return JSON.parse(read("tests/fixtures/" + name + ".json"));
}
const round = process.argv.includes("--replay-first")
  ? 1
  : process.argv.includes("--replay-second")
    ? 2
    : process.argv.includes("--replay-third")
      ? 3
      : process.argv.includes("--replay-fourth")
        ? 4
        : 5;
const suffix = round === 1 ? "" : "-" + round;
const freeze = fixture("search-freeze-5");
const seal = fixture("blind-seal" + suffix);
// Preserve the first freeze and the previous exact-ID replay. Verify both snapshots
// independently. All live queries below use the current service, never the archive.
const traffic=fixture("traffic-replay");
const archive=JSON.parse(gunzipSync(readFileSync("tests/fixtures/traffic-previous.json.gz")).toString("utf8"));
for(const [file,expected] of Object.entries(traffic.files))assert.equal(hash(read(file)),expected,"防滥用回放文件变化 "+file);
for(const file of Object.keys(archive))assert.ok(Object.hasOwn(traffic.files,file)&&Object.hasOwn(freeze.files,file));
const prior=(file:string):string=>Object.hasOwn(archive,file)?archive[file]:read(file);
const replay = fixture("search-replay-5");
assert.equal(replay.freeze,hash(read("tests/fixtures/search-freeze-5.json")));
for (const [file, expected] of Object.entries(freeze.files)) {
  const snapshot=file==="tests/blind.ts"?"blind.ts.txt":file==="packages/domain/knowledge.ts"?"knowledge.ts.txt":null;
  if(snapshot){
    const old=read("tests/fixtures/round5-first/"+snapshot);
    assert.equal(hash(old),expected,"初测原件已变更 "+file);
    assert.equal(hash(prior(file)),replay.files[file],"回放文件发生变化 "+file);
    if(file.endsWith("/knowledge.ts")){
      assert.equal(prior(file),old.replace("b.query && assess(b.query, chosen, s)", "b.query && b.query !== chosen.id && b.query !== chosen.series && assess(b.query, chosen, s)"));
    }else{
      assert.equal(prior(file).slice(prior(file).indexOf("\nconst blind = fixture(")),old.slice(old.indexOf("\nconst blind = fixture(")));
    }
  }else assert.equal(hash(prior(file)),expected,"冻结文件发生变化 "+file)
}
assert.equal(
  hash(read("tests/fixtures/search-freeze" + suffix + ".json")),
  seal.freeze,
);
assert.equal(
  hash(read("tests/fixtures/blind-20261220" + suffix + ".json")),
  seal.corpus,
);
const blind = fixture("blind-20261220" + suffix);
const original: Obj[] = fixture("documents");
const extraDocs: Obj[] = blind.extraDocs.map(
  ([id, product, title, body, aliases]: any[]) => ({
    id,
    product,
    title,
    body,
    aliases,
  }),
);
assert.equal(extraDocs.length, 10);
assert.equal(extraDocs.filter((x) => x.product === "A").length, 8);
assert.equal(extraDocs.filter((x) => x.product === "B").length, 2);
assert.ok(
  extraDocs.every(
    (d) =>
      Number.isInteger(d.id) && d.title && d.body && Array.isArray(d.aliases),
  ),
);
const key = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\s]/gu, "");
const previous = new Set(
  [...fixture("fixed"), ...fixture("holdout")].map((x) => key(x.query)),
);
for (let earlier = 1; earlier < round; earlier++) {
  const old = fixture("blind-20261220" + (earlier === 1 ? "" : "-" + earlier));
  for (const [q] of [...old.original, ...old.extra]) previous.add(key(q));
}
const allKeys = new Set<string>();
const modes: Ablation[] = [
  "all",
  "no-terms",
  "no-coverage",
  "no-fragments",
  "no-typo",
  "no-conditions",
];
function questions(
  rows: any[][],
  docs: Obj[],
  positive: number,
  negative: number,
) {
  const result = rows.map(([query, expected, kind]) => ({
    query,
    expected,
    kind,
  }));
  assert.equal(result.filter((x) => x.expected === null).length, negative);
  assert.equal(result.length, positive + negative);
  for (const q of result) {
    const normalized = key(q.query);
    assert.ok(normalized && q.kind && q.query.length <= 120);
    assert.ok(
      !previous.has(normalized) && !allKeys.has(normalized),
      "出现重复题 " + q.query,
    );
    allKeys.add(normalized);
    assert.ok(
      q.expected === null ||
        docs.some((d) => d.id === q.expected && d.product === "A"),
      "目标不可见",
    );
  }
  return result;
}
const tracks = [
  {
    name: "original",
    docs: original,
    qs: questions(blind.original, original, 20, 10),
  },
  {
    name: "extra",
    docs: [...original, ...extraDocs],
    qs: questions(blind.extra, extraDocs, 24, 12),
  },
];
function summary(rows: Obj[], method: string) {
  const vals = rows.map((r) => ({
    expected: r.expected,
    candidates: r.predictions[method] as number[],
  }));
  const known = vals.filter((r) => r.expected !== null),
    unknown = vals.filter((r) => r.expected === null);
  const positions = known.map((r) => r.candidates.indexOf(r.expected) + 1);
  const hits = positions.filter((n) => n > 0).length;
  return {
    known: known.length,
    top1: positions.filter((n) => n === 1).length,
    top3: positions.filter((n) => n > 0 && n <= 3).length,
    hits,
    mrr: positions.reduce((sum, n) => sum + (n ? 1 / n : 0), 0) / known.length,
    extras: known.reduce((sum, r) => sum + r.candidates.length, 0) - hits,
    unanswerable: unknown.length,
    falsePositives: unknown.filter((r) => r.candidates.length).length,
  };
}
function report(rows: Obj[]) {
  const metrics = Object.fromEntries(
    ["previous", "bm25", ...modes, "service"].map((k) => [k, summary(rows, k)]),
  );
  const first = (r: Obj, k: string) => r.predictions[k][0] === r.expected;
  const known = rows.filter((x) => x.expected !== null);
  const issued = rows.filter((x) => x.checkout.can_cite);
  const wrong = issued.filter(
    (x) => x.checkout.issued !== x.expected || x.expected === null,
  );
  return {
    metrics,
    gains: known
      .filter((x) => !first(x, "previous") && first(x, "all"))
      .map((x) => x.id),
    losses: known
      .filter((x) => first(x, "previous") && !first(x, "all"))
      .map((x) => x.id),
    checkout: {
      issued: issued.length,
      incorrect: wrong.map((r) => r.id),
      unanswerableIssued: issued.filter((x) => x.expected === null).length,
      decisions: Object.fromEntries(
        [...new Set(rows.map((x) => x.checkout.decision))].map((d) => [
          d,
          rows.filter((x) => x.checkout.decision === d).length,
        ]),
      ),
    },
  };
}
// 每条题都经 PostgreSQL 和实际 Service 再走一次。标题仅在这个隔离夹具内作为已核别名，线上搜索不接触未审议题正文。
const selection: Obj[] = [];
const pg = await cluster("test-blind");
const output: Obj = {
  started: new Date().toISOString(),
  execution:"traffic-regression",
  trafficSnapshot:hash(read("tests/fixtures/traffic-replay.json")),
  seal,
  kind: round < 5 ? "regression-round-" + round : "blind-round-5",
  scorerFreeze: hash(read("tests/fixtures/search-freeze-5.json")),
  tracks: {},
  rows: [],
};
try {
  const url = await pg.database("wb_blind_" + Date.now());
  for (const { name, docs, qs } of tracks) {
    const db = new Store(url, "blind_" + name);
    try {
      await db.migrate();
      const { s, index } = seedCorpus(docs);
      await db.init(s);
      const svc = new Service(db),
        auth = person("ops");
      const baseline = await evaluate(db.pool, docs, qs, "A");
      const scoped = docs.filter((d) => d.product === "A");
      const rows: Obj[] = [];
      for (const [i, q] of qs.entries()) {
        const args = { task: "ops-A-R7", query: q.query };
        const begin = performance.now();
        const candidates = await svc.execute(auth, "search_knowledge", args);
        const searchMs = performance.now() - begin;
        const issuedAt = performance.now();
        const checkout = await svc.execute(auth, "checkout_knowledge", {
          ...args,
          request: id("req"),
        });
        const checkoutMs = performance.now() - issuedAt;
        const predictions: Obj = {
          bm25: bm25(q.query, scoped),
          previous: baseline.rows[i].results.previous.candidates,
        };
        for (const mode of modes) {
          const score = compileQuery(q.query, mode);
          predictions[mode] = scoped
            .map((d) => ({
              id: d.id,
              ...score([d.title, d.body, ...d.aliases]),
            }))
            .filter((d) => d.score > 0)
            .sort((a, b) => b.score - a.score || a.id - b.id)
            .map((d) => d.id);
        }
        assert.deepEqual(
          predictions.all,
          baseline.rows[i].results.business.candidates,
        );
        predictions.service = candidates.map((x: Obj) => {
          assert.equal(x.product, "A");
          assert.ok(index.has(x.id) && !x.body && !x.sources);
          return index.get(x.id);
        });
        if (round === 5) {
          const pool = await svc.execute(auth, "search_knowledge", {
            task: args.task,
          });
          const topics = pool
            .map((x: Obj) => ({ id: index.get(x.id), title: x.subject }))
            .sort((a: Obj, b: Obj) =>
              hash(q.query + "|" + a.id).localeCompare(
                hash(q.query + "|" + b.id),
              ),
            );
          assert.equal(topics.length, scoped.length);
          selection.push({
            query: q.query,
            pool: topics,
            candidates: topics.filter((x: Obj) =>
              predictions.service.includes(x.id),
            ),
          });
        }
        if (checkout.can_cite)
          assert.ok(
            index.has(checkout.card.id) &&
              checkout.card.product === "A" &&
              checkout.issue_id,
          );
        else
          assert.ok(!checkout.card && !checkout.issue_id && !checkout.sources);
        rows.push({
          id:
            (name === "original" ? "A" : "B") + String(i + 1).padStart(2, "0"),
          track: name,
          ...q,
          predictions,
          searchMs,
          checkoutMs,
          comparators: baseline.rows[i].results,
          reasons: baseline.rows[i].results.business.reasons,
          checkout: {
            decision: checkout.decision,
            can_cite: checkout.can_cite,
            issued: checkout.can_cite ? index.get(checkout.card.id) : null,
          },
        });
      }
      output.tracks[name] = {
        ...report(rows),
        reference: baseline.summary,
        docCount: docs.length,
        visible: scoped.length,
      };
      output.rows.push(...rows);
    } finally {
      await db.close();
    }
  }
} finally {
  pg.stop();
}
output.total = report(output.rows);
output.finished = new Date().toISOString();
mkdirSync(".artifacts", { recursive: true });
writeFileSync(
  ".artifacts/" +
    [
      "",
      "replay-first",
      "replay-second",
      "replay-third",
      "replay-fourth",
      "blind",
    ][round] +
    ".json",
  JSON.stringify(output, null, 2),
);
if (round === 5)
  writeFileSync(".artifacts/selection-input.json", JSON.stringify(selection));
console.log(JSON.stringify(output.total, null, 2));
assert.equal(output.rows.length, 66);
assert.equal(
  output.total.checkout.incorrect.length,
  0,
  "取用发放与盲测标注冲突，请核查这组固定结果",
);
