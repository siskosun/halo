import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import type { Obj } from "../packages/domain/model.ts";

const readJson = (name: string): Obj[] =>
  JSON.parse(readFileSync(".artifacts/" + name, "utf8"));

const unit = readJson("p0-unit.json");
const batch1 = readJson("p0-batch1.json");
const batch2 = readJson("p0-batch2.json");

const all = [...unit, ...batch1, ...batch2];
for (const r of all) {
  assert.equal(r.passed, true, "P0 case failed: " + r.id);
}

const covered = new Set(all.map((r) => r.id));
const expected = Array.from(
  { length: 25 },
  (_, i) => "OPT-" + String(i + 1).padStart(3, "0"),
);
const missing = expected.filter((id) => !covered.has(id));
assert.deepEqual(missing, [], "Missing P0 OPT cases: " + missing.join(", "));

const artifacts = [
  "p0-unit.json",
  "p0-batch1.json",
  "p0-batch2.json",
  "review-diff.png",
];
const sha256 = Object.fromEntries(
  artifacts.map((file) => {
    const buf = readFileSync(".artifacts/" + file);
    assert.ok(buf.length > 50, "Empty P0 artifact: " + file);
    return [file, createHash("sha256").update(buf).digest("hex")];
  }),
);

writeFileSync(
  ".artifacts/p0-manifest.json",
  JSON.stringify(
    {
      scope: "P0 (X01-X05)",
      expectedCases: expected.length,
      coveredCases: covered.size,
      unitCount: unit.length,
      batch1Count: batch1.length,
      batch2Count: batch2.length,
      totalExecutions: all.length,
      sha256,
    },
    null,
    2,
  ),
);
console.log(
  `P0 全量 25 项（OPT-001～025，共 ${all.length} 次单元/集成执行）及差异截图证据已核对通过。`,
);
