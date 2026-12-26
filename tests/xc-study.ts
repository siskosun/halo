import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { independentUse } from "../packages/domain/reuse.ts";
import { coverage } from "../packages/domain/coverage.ts";
import { measure } from "../ops/metrics.ts";
import { study, labor } from "../ops/xc-study.ts";
import { shadow, repeatedWork } from "../ops/xc-evidence.ts";
const input = {
  required: ["version", "denominator"],
  verified: ["version"],
  intent: "explain",
  root: "r1",
  path: "log",
  source: "incomplete",
  candidates: ["a", "b", "c", "hidden"].map((id, i) => ({
    id,
    visible: true,
    eligible: i < 3,
    facts: [
      {
        visibility: "public",
        authorized: true,
        root: i < 2 ? "r1" : "r2",
        sourceOwner: i === 1,
        path: i < 2 ? "log" : "device",
      },
    ],
  })),
};
assert.deepEqual(shadow(input).missing, ["denominator"]);
assert.equal(shadow(input).suggestions[0].id, "b");
assert.equal(shadow({ ...input, intent: "retest" }).suggestions[0].id, "c");
assert.deepEqual(
  shadow({ ...input, intent: "retest", named: ["a"] }).suggestions.map(
    (c) => c.id,
  ),
  ["a"],
);
assert.equal(shadow({ ...input, intent: "locate" }).next, "lookup_tool");
assert.equal(shadow({ ...input, intent: "decide" }).next, "responsible_owner");
assert.equal(
  shadow({ ...input, source: "verified", verified: input.required }).suggestions
    .length,
  0,
);
assert.equal(shadow({ ...input, source: "unauthorized" }).missing.length, 2);
const masked = structuredClone(input);
masked.candidates[0].facts.push(
  { ...masked.candidates[2].facts[0], visibility: "direct" },
  { ...masked.candidates[2].facts[0], authorized: false },
);
assert.deepEqual(
  shadow({ ...masked, intent: "retest" }),
  shadow({ ...input, intent: "retest" }),
);
assert.deepEqual(
  shadow({ ...input, candidates: input.candidates.slice(0, 3) }),
  shadow(input),
);

assert.deepEqual(
  coverage([{ task: "a", minutes: 7 }, { task: "a" }], "minutes"),
  {
    measured: 1,
    denominator: 2,
    subtotal: 7,
    total: null,
    missingTasks: 1,
    reason: "incomplete",
  },
);
assert.equal(coverage([{ task: "a", minutes: 0 }], "minutes").total, 0);
const people = ["a", "b", "c", "d"].map((employee, i) => ({
  employee,
  role: i ? ("helper" as const) : ("owner" as const),
  intervals: [
    [0, 600000],
    [60000, 120000],
  ] as [number, number][],
}));
const cost = labor({
  people,
  interruptions: [
    { id: "e", confirmed: true },
    { id: "e", confirmed: true },
    { id: "n", confirmed: false },
  ],
});
assert.equal(cost.minutes, 40);
assert.equal(
  labor({
    people: [
      people[0],
      { employee: "a", role: "reviewer", intervals: [[120000, 360000]] },
    ],
  }).minutes,
  10,
);
assert.equal(cost.ownerMinutes, 10);
assert.equal(cost.interruptions, 1);
assert.equal(labor({ minutes: 3, people }).minutes, null);
assert.equal(
  measure([
    { mature: true, minutes: 10, qualified: true },
    { mature: true, minutes: 5, qualified: false },
    { mature: false, minutes: 90, qualified: true },
  ]).perUnit,
  15,
);
assert.equal(
  measure([{ mature: true, minutes: 5, qualified: false }]).perUnit,
  null,
);
const row = {
  studyId: "handoff",
  studyVersion: "1",
  case: "same",
  snapshot: "frozen",
  authorized: true,
  status: "completed",
  mature: true,
  blind: true,
  judge: "outside",
  calls: 1,
  delay: 0,
  misuse: false,
  overblock: false,
  initialPassed: false,
  initialRoots: ["original"],
  adoptedRoots: ["original"],
};
const triplet = ["A", "B", "C"].map((arm, i) => ({
  ...row,
  task: "task" + arm,
  participant: "p" + arm,
  arm,
  passed: i !== 0,
  evidence: i < 2 ? ["original"] : ["original", "new", "new"],
  minutes: [18, 8, 15][i],
}));
const run = (allocations: unknown[]) =>
  study({ source: "synthetic", cutoff: 1000000, allocations });
const report = (rows: unknown[]): any => run(rows).reports[0];
const abc = report(triplet);
assert.equal(abc.pairs.valid, 1);
const pair = abc.pairs.results[0];
assert.equal(pair.BA.minutes, -10);
assert.equal(pair.BA.changed, 1);
assert.equal(pair.CB.minutes, 7);
assert.deepEqual(pair.CB.newRoots, ["new"]);
assert.equal(pair.CB.changed, 0);
assert.deepEqual(abc.arms[2].judgments[0].adoptedNew, []);
assert.equal(abc.arms[1].judgments[0].corrected, 1);
assert.deepEqual(abc.arms[1].judgments[0].added, []);
assert.equal(
  report(triplet.map((r, i) => (i ? r : { ...r, initialPassed: true }))).arms[0]
    .worsened,
  1,
);
for (const bad of [
  { snapshot: "other" },
  { participant: "pA" },
  { judge: "pA" },
  { blind: false },
  { studyVersion: "v2" },
  { arm: "D" },
])
  assert.equal(
    report([...triplet.slice(0, 2), { ...triplet[2], ...bad }]).pairs.valid,
    0,
  );
const labels = run([
  { task: "old", arm: "D", authorized: true, status: "silent" },
  { ...triplet[0], studyId: "client", arm: "D" },
  { ...triplet[1], studyId: "fixed_evidence", arm: "D" },
  ...triplet,
]);
assert.deepEqual(labels.unidentified, ["old", "taskB"]);
assert.equal(labels.fieldStatus, "synthetic_only");
assert.equal(labels.reports.length, 2);
const controls = {
  model: "test",
  tools: ["read"],
  budget: 10,
  rule: "same",
  materials: ["original", "conflict", "open"],
  contacts: ["group"],
  deadline: 900000,
};
const fixed = ["independent", "discussion"].map((arm, i) => ({
  ...triplet[i],
  controls,
  studyId: "fixed_evidence",
  arm,
}));
assert.equal(report(fixed).pairs.valid, 1);
assert.equal(
  report([fixed[0], { ...fixed[1], extraMaterials: ["new"] }]).pairs.results[0]
    .reason,
  "rematch_evidence",
);
assert.equal(
  report([fixed[0], { ...fixed[1], controls: { ...controls, budget: 11 } }])
    .pairs.valid,
  0,
);
const discovery = triplet.map((x, i) => ({
  ...x,
  studyId: "discovery",
  arm: ["self", "once", "followup"][i],
  controls,
  initialGaps: ["one", "two"],
  verifiedGaps: ["one"],
}));
assert.equal(report(discovery).pairs.valid, 1);
assert.equal(report(discovery).arms[0].verifiedGaps.rate, 0.5);
const all = report(
  ["silent", "completed", "expired", "declined"].map((status, i) => ({
    ...triplet[0],
    authorized: i !== 3,
    task: String(i),
    case: String(i),
    status,
  })),
);
assert.equal(all.allocated, 4);
assert.equal(all.arms[0].unobservable, 1);
assert.equal(all.arms[0].coverage.minutes.denominator, 4);
assert.equal(all.arms[0].coverage.minutes.measured, 3);
assert.equal(all.arms[0].coverage.minutes.total, null);
assert.equal(all.arms[0].timeouts, null);
assert.equal(all.arms[0].measuredCost.perUnit, null);
const reuse = {
  studyId: "reuse",
  studyVersion: "v2",
  task: "next",
  arm: "observed",
  employee: "other",
  judge: "reviewer",
  authors: ["writer", "coauthor"],
  originalTask: "source",
  artifact: "report",
  version: "1",
  revision: "r1",
  authorized: true,
  mature: true,
  adopted: true,
  approved: true,
  validNow: true,
  status: "completed",
};
const issue = {
  id: "i",
  task: "next",
  claim: "r1",
  owner: "other",
  verifiedBy: "reviewer",
  artifacts: [{ artifact: "report", version: "1" }],
};
const claim = { id: "r1", task: "source", authors: ["writer", "coauthor"] };
assert.equal(independentUse(claim, issue), true);
for (const invalid of [
  { owner: "coauthor" },
  { verifiedBy: "writer" },
  { task: "source" },
  { artifacts: [{ artifact: "report" }] },
])
  assert.equal(independentUse(claim, { ...issue, ...invalid }), false);
assert.equal(independentUse({ ...claim, task: undefined }, issue), false);
const summary = report([
  reuse,
  { ...reuse, version: "2" },
  { ...reuse, task: "old", validNow: false },
  { ...reuse, task: "source" },
  { ...reuse, task: "self", employee: "coauthor" },
  { ...reuse, task: "no", artifact: undefined },
  { ...reuse, task: "unknown", authors: undefined },
  { ...reuse, task: "rejected", approved: false },
]).reuse;
assert.equal(summary.historical, 2);
assert.equal(summary.current, 1);
assert.equal(
  report([reuse, { ...reuse, employee: "another" }]).reuse.current,
  0,
);
assert.equal(summary.excluded.length, 6);
const examples = ["initial", "holdout"].flatMap((batch) =>
  ["guide", "method", "direct"].map((route, i) => ({
    batch,
    route,
    task: batch + route,
    method: "retrieve",
    metric: "ratio-v1",
    scope: "A",
    date: String(i),
    authorized: true,
    state: "solved",
    visibility: "public",
    passed: true,
    misuse: false,
    rework: false,
    minutes: 2 + i,
    hasTool: true,
  })),
);
const result = repeatedWork([
  ...examples,
  ...Array(10).fill(examples[0]),
  { ...examples[0], task: "x", visibility: "direct" },
  { ...examples[0], task: "secret", visibility: "private" },
  { ...examples[0], task: "z", metric: "ratio-v2" },
]);
assert.equal(result[0].tasks, 6);
assert.equal(result[0].decision, "guide_only");
assert.equal(result[1].decision, "insufficient");
assert.equal(
  repeatedWork(
    examples.map((r) => ({ ...r, hasTool: false, maintenance: 12 })),
  )[0].decision,
  "tool_candidate",
);
assert.equal(
  repeatedWork(
    examples.map((r) => ({ ...r, misuse: r.batch === "holdout" })),
  )[0].decision,
  "stop",
);
const fixture = (name: string) =>
  JSON.parse(
    readFileSync(
      new URL("../docs/xc-" + name + ".synthetic.json", import.meta.url),
      "utf8",
    ),
  );
assert.equal(
  study(fixture("study")).reports.filter((x) => x.pairs?.valid === 1).length,
  3,
);
assert.equal(shadow(fixture("shadow")).suggestions[0].id, "b");
assert.equal(repeatedWork(fixture("repeat"))[0].decision, "guide_only");
console.log(
  "XC-022–040: shadow privacy, coverage, reuse, costs, trials and independent judgments OK (synthetic only)",
);
