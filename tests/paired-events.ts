import { writeFileSync } from "node:fs";
import assert from "node:assert/strict";
import { processEvent, fresh, type Event } from "../apps/companion/policy.ts";
import { hash, canonical } from "../packages/domain/model.ts";
const tape: Omit<Event, "task" | "milestone">[] = [
  { event: "start", routine: true },
  { event: "gap", dependency: true, checked: true },
  { event: "decision", dependency: true, alreadyWaiting: true },
  { event: "inbox", invited: true, newEvidence: false },
  { event: "experiment", newEvidence: true, mature: false },
  { event: "discovery", newEvidence: true, knownUseful: true },
  { event: "resume", unsettled: true },
  { event: "delivery", dependency: true, deadline: true },
  { event: "conflict", newEvidence: true },
  { event: "finish", routine: true },
];
const rows = [];
for (const group of ["A", "B", "C", "D"] as const) {
  const state = fresh(),
    task = "ops-A-R7",
    calls: string[] = [];
  for (const [i, e] of tape.entries()) {
    const start = calls.length,
      inputs = { ...e, task, milestone: "paired-" + i, group };
    // Only instrument event behavior. A and B do not simulate human or model decisions.
    const host =
      group === "D" ||
      (group === "C" &&
        ["start", "gap", "decision", "delivery", "finish"].includes(e.event));
    const output = host
      ? await processEvent(
          inputs,
          state,
          () => {},
          async (op) => {
            calls.push(op);
            if (op === "work_board")
              return {
                active: true,
                settings: { discover: true },
                needs: i >= 2 && i < 8 ? [{ blocked: true, id: "n1" }] : [],
                matches: i === 6 ? [{ id: "e1", notify: true }] : [],
                due: [],
              };
            if (op === "open_needs") return [];
            if (op === "inbox") return [];
            throw Error("no outbound writes");
          },
          ["work_board", "open_needs", "inbox"],
        )
      : undefined;
    if (e.routine) assert.equal(calls.length, start);
    if (group === "D" && i === 6) assert.deepEqual(output.alerts, ["e1"]);
    if (group === "D" && i === 3) assert.equal(output.choice, "silent");
    if (group === "D" && i === 4) assert.equal(output.choice, "defer");
    if (group === "D" && i === 7) assert.equal(output.choice, "wait");
    if (group === "D" && i === 8) assert.equal(output.choice, "contest");
    rows.push({
      group,
      event: e.event,
      index: i,
      host,
      checks: calls.length - start,
      configuredAction: output?.choice ?? null,
      observedQuality: null,
      actualCost: null,
    });
  }
}
writeFileSync(
  ".artifacts/paired-events.json",
  JSON.stringify(
    {
      fixture: hash(canonical(tape)),
      kind: "synthetic_trigger_replay_only",
      truth: null,
      rows,
    },
    null,
    2,
  ),
);
console.log("paired trigger checks", rows.length, "field outcomes unavailable");
