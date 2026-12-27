import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "csv-parse/sync";
import { createHash } from "node:crypto";
import { type Obj } from "../packages/domain/model.ts";
const read = (name: string) => readFileSync(".artifacts/" + name, "utf8");
const csv = (str: string): Obj[] => parse(str, { columns: true, bom: true });
const inputs = csv(readFileSync("docs/验收用例.csv", "utf8"));
const rows = csv(read("acceptance.csv"));
assert.deepEqual(rows, JSON.parse(read("acceptance.json")));
assert.equal(inputs.length, 64);
assert.equal(rows.length, 64);
const observe = [10, 19, 33, 47, 62, 64];
const pass = rows.filter((x) => x.执行状态 === "通过");
assert.equal(pass.length, 58);
const files = [
  "acceptance.csv",
  "acceptance.json",
  "guards.json",
  "home.png",
  "checkout.png",
  "mobile.png",
  "mobile-thread.png",
  "review.png",
  "neutral.png",
];
for (const [i, row] of rows.entries()) {
  const key = "WB-" + String(i + 1).padStart(3, "0"),
    observed = observe.includes(i + 1);
  assert.equal(row.编号, key);
  for (const column of Object.keys(inputs[i]).slice(0, 9))
    assert.equal(row[column], inputs[i][column]);
  assert.equal(row.要求, observed ? "观察" : "必过");
  assert.equal(row.执行状态, observed ? "观察未闭环" : "通过");
  const path = "evidence/" + key + ".json";
  files.push(path);
  const raw = read(path);
  assert.ok(
    !/wb_grant-|postgresql:\/\/|Bearer [a-zA-Z0-9._-]{16,}|[A-Z]:\\\\Users\\\\|密码=合成字段|模拟密钥:仅测试|保密金额：78131/i.test(
      raw,
    ),
    key + " 记录需脱敏",
  );
  const e = JSON.parse(raw);
  assert.ok(row.实际结果或证据位置.endsWith(path));
  assert.equal(e.id, key);
  assert.equal(e.scenario, row.场景);
  assert.equal(e.expected, row.预期结果);
  assert.equal(e.error, "");
  assert.equal(e.status, row.执行状态);
  assert.ok(e.trace.length > 0 && e.duration >= 0 && Date.parse(e.started) > 0);
}
const extra = JSON.parse(read("guards.json"));
assert.equal(new Set(extra.tests).size, 25);
const zh = JSON.parse(read("search-guards.json"));
const blind = JSON.parse(read("blind.json"));
assert.equal(new Set(zh.tests).size, 10);
assert.equal(blind.rows.length, 66);
assert.equal(blind.total.metrics.all.known, 44);
assert.equal(blind.total.metrics.all.unanswerable, 22);
assert.deepEqual(blind.total.checkout.incorrect, []);
const runs = [
  JSON.parse(read("replay-first.json")),
  JSON.parse(read("replay-second.json")),
  JSON.parse(read("replay-third.json")),
  JSON.parse(read("replay-fourth.json")),
  blind,
];
for (const [i, x] of runs.entries()) {
  assert.equal(x.rows.length, 66);
  assert.deepEqual(x.total.checkout.incorrect, []);
  assert.equal(x.scorerFreeze, blind.scorerFreeze);
  assert.equal(
    x.kind,
    i === 4 ? "blind-round-5" : "regression-round-" + (i + 1),
  );
}
assert.equal(new Set(runs.map((r) => r.seal.corpus)).size, 5);
assert.equal(
  new Set(runs.flatMap((x) => x.rows.map((r: Obj) => r.query))).size,
  330,
);
files.push(
  "search-guards.json",
  "blind.json",
  "replay-first.json",
  "replay-second.json",
  "replay-third.json",
  "replay-fourth.json",
  "governance.json",
  "scale.json",
  "selection-input.json",
);
for (const [file, prefix, count] of [
  ["assistance.json", "A", 54],
  ["governance-review.json", "GOV-", 36],
] as const) {
  const extraRows = JSON.parse(read(file));
  assert.equal(extraRows.length, count);
  for (const [i, r] of extraRows.entries()) {
    assert.equal(
      r.id,
      prefix + String(i + 1).padStart(prefix === "A" ? 2 : 3, "0"),
    );
    assert.equal(r.passed, true);
    assert.ok(r.name);
  }
  files.push(file);
}
const client = JSON.parse(read("clients.json"));
assert.ok(
  client.stdio &&
    client.web &&
    client.companion &&
    client.noText &&
    client.revoked &&
    client.verification.length === 3,
);
const audit = JSON.parse(read("audit-study.json"));
for (const arm of "ABCDEF") assert.equal(audit.groups[arm].formal.n, 500);
files.push(
  "clients.json",
  "audit-study.json",
  "gov-restore.json",
  "timeline.json",
  "cooperation.png",
  "cooperation-mobile.png",
  "review-mobile.png",
  "independent-review.png",
);
assert.equal(JSON.parse(read("scale.json")).passed, true);
assert.equal(JSON.parse(read("governance.json")).passed, true);
const hashes = Object.fromEntries(
  files.map((file) => {
    const data = readFileSync(".artifacts/" + file);
    assert.ok(data.length > 50);
    return [file, createHash("sha256").update(data).digest("hex")];
  }),
);
writeFileSync(
  ".artifacts/manifest.json",
  JSON.stringify(
    {
      count: rows.length,
      baseline: 118,
      collaboration: 54,
      separateGovernance: 36,
      syntheticAudit: 500,
      mandatoryPassed: pass.length,
      observationPending: observe,
      supplemental: extra.tests.length,
      searchGuards: zh.tests.length,
      blindQuestions: blind.rows.length,
      replayFirst: runs[0].rows.length,
      replaySecond: runs[1].rows.length,
      replayThird: runs[2].rows.length,
      replayFourth: runs[3].rows.length,
      blindCorpus: blind.seal.corpus,
      sha256: hashes,
    },
    null,
    2,
  ),
);
console.log(
  `64 项编号、原始要求、状态、日志、6 张截图、${extra.tests.length} 个附加检查、10 个检索检查、前四轮 264 题回放和第五轮 66 道盲测均已核对。`,
);
