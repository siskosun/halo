import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { cluster } from "../ops/postgres.ts";
import { Store } from "../packages/db/store.ts";
import { Service } from "../packages/domain/service.ts";
import { robot } from "../ops/seed.ts";
import { id, hash, values, type Obj } from "../packages/domain/model.ts";
import { seedCorpus } from "./corpus.ts";
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const independent = process.argv.includes("--independent");
const choice = read(
    independent
      ? ".artifacts/independent-input.json"
      : ".artifacts/choices.json",
  ),
  inputs = read(".artifacts/selection-input.json"),
  blind = read(".artifacts/blind.json");
assert.equal(
  choice.input,
  hash(readFileSync(".artifacts/selection-input.json", "utf8")),
);
assert.equal(choice.decisions.length, 66);
const docs = read("tests/fixtures/documents.json");
const extra = read("tests/fixtures/blind-20261220-5.json").extraDocs.map(
  ([id, product, title, body, aliases]: any[]) => ({
    id,
    product,
    title,
    body,
    aliases,
  }),
);
process.env.WB_SHARE_MODE ??= "strict";
const pg = await cluster("test-selection");
const rows: Obj[] = [];
try {
  const url = await pg.database("wb_choose_" + Date.now());
  for (const track of ["original", "extra"]) {
    const db = new Store(url, "choose_" + track);
    try {
      await db.migrate();
      const { s, index } = seedCorpus(
        track === "original" ? docs : [...docs, ...extra],
      );
      await db.init(s);
      const svc = new Service(db),
        auth = robot("ops", "menu-agent"),
        task = "ops-A-R7";
      const visible = await svc.execute(auth, "search_knowledge", { task });
      for (const [i, question] of blind.rows.entries()) {
        if (question.track !== track) continue;
        const input = inputs[i];
        assert.equal(input.query, question.query);
        assert.equal(input.pool.length, visible.length);
        for (const mode of ["pool", "candidates"]) {
          const prediction = choice.decisions[i][mode];
          const item = visible.find(
            (x: Obj) => index.get(x.id) === prediction.id,
          );
          let issued: number | null = null;
          if (prediction.id !== null) {
            assert.ok(
              item &&
                input[mode].some(
                  (p: Obj) =>
                    p.id === prediction.id && p.title === item.subject,
                ),
            );
            const request = {
              task,
              id: item.id,
              query: input.query,
              request: id("rq"),
            };
            const result = await svc.execute(
              auth,
              "checkout_knowledge",
              request,
            );
            if (!result.can_cite) {
              assert.ok(!result.card && !result.issue_id);
            } else {
              assert.ok(
                result.can_cite &&
                  result.issue_id &&
                  result.card.id === item.id,
              );
              issued = index.get(result.card.id)!;
              // Revoke before retrying the same receipt. A prior response must never bypass the new policy.
              await db.tx("revoke", (st) => {
                st.evidence[result.card.refs[0]].access = false;
              });
              const retry = await svc.execute(
                auth,
                "checkout_knowledge",
                request,
              );
              assert.ok(!retry.can_cite && !retry.issue_id && !retry.card);
              await db.tx("regrant", (st) => {
                delete st.evidence[result.card.refs[0]].access;
              });
            }
          }
          rows.push({
            id: question.id,
            mode,
            menu: input[mode].length,
            expected: question.expected,
            issued,
            selected: prediction.id,
            filtered: prediction.id !== null && issued === null,
            reason: prediction.reason,
            correct: issued !== null && issued === question.expected,
            error: issued !== null && issued !== question.expected,
            recheck: issued !== null ? "denied" : null,
          });
        }
      }
      assert.equal(
        await db.tx("inspect", (s) => values(s.issues).length, true),
        rows.filter(
          (x) =>
            x.id.startsWith(track === "original" ? "A" : "B") &&
            x.issued !== null,
        ).length,
      );
    } finally {
      await db.close();
    }
  }
} finally {
  pg.stop();
}
const totals = Object.fromEntries(
  ["pool", "candidates"].map((mode) => {
    const set = rows.filter((x) => x.mode === mode);
    assert.equal(set.length, 66);
    return [
      mode,
      {
        questions: set.length,
        selectedCorrect: set.filter(
          (x) => x.selected !== null && x.selected === x.expected,
        ).length,
        selectedWrong: set.filter(
          (x) => x.selected !== null && x.selected !== x.expected,
        ).length,
        selectedAbstain: set.filter((x) => x.selected === null).length,
        blocked: set.filter((x) => x.filtered).length,
        multiple: set.filter((x) => x.menu >= 2).length,
        correct: set.filter((x) => x.correct).length,
        wrong: set.filter((x) => x.error).length,
        wrongOnKnown: set.filter((x) => x.error && x.expected !== null).length,
        wrongOnUnknown: set.filter((x) => x.error && x.expected === null)
          .length,
        abstain: set.filter((x) => x.issued === null).length,
        recheck: set.filter((x) => x.recheck === "denied").length,
      },
    ];
  }),
);
console.log(totals);
writeFileSync(
  independent
    ? ".artifacts/independent-selection.json"
    : ".artifacts/selection.json",
  JSON.stringify({ totals, rows }, null, 2),
);
