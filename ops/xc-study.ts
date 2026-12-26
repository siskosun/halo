import { z } from "zod";
import { check, unique, canonical } from "../packages/domain/model.ts";
import { reuseExclusion } from "../packages/domain/reuse.ts";
import { coverage } from "../packages/domain/coverage.ts";
import { compare, measure } from "./metrics.ts";

const text = z.string().trim().min(1).max(160);
const ids = z.array(text);
const number = z.number().finite().nonnegative();
const stamp = number.int().safe();
const flag = z.boolean();
const time = z
  .tuple([stamp, stamp])
  .refine(([a, b]) => a < b, "工作段的结束时间必须晚于开始时间");
const person = z.strictObject({
  employee: text,
  role: z.enum(["owner", "helper", "reviewer"]),
  intervals: z.array(time).min(1),
});
const controls = z.strictObject({
  tools: ids,
  budget: number,
  rule: text,
  model: text,
  materials: ids,
  contacts: ids,
  deadline: stamp,
});
const assignment = z.strictObject({
  studyId: text.optional(),
  studyVersion: text.optional(),
  arm: text.optional(),
  task: text,
  case: text.optional(),
  snapshot: text.optional(),
  authorized: flag,
  status: z.enum([
    "completed",
    "silent",
    "expired",
    "declined",
    "pending",
    "unobservable",
  ]),
  // All timestamps are integer Unix milliseconds. A scalar is an independently
  // measured task total, never added to work segments or review/rework subtotals.
  mature: flag.optional(),
  participant: text.optional(),
  judge: text.optional(),
  minutes: number.nullish(),
  people: z.array(person).optional(),
  interruptions: z
    .array(z.strictObject({ id: text, confirmed: flag }))
    .optional(),
  review: number.nullish(),
  rework: number.nullish(),
  delay: number.nullish(),
  fee: number.nullish(),
  bill: text.optional(),
  calls: number.int().optional(),
  passed: flag.optional(),
  initialPassed: flag.optional(),
  misuse: flag.optional(),
  overblock: flag.optional(),
  timeout: flag.optional(),
  evidence: ids.optional(),
  initialRoots: ids.optional(),
  adoptedRoots: ids.optional(),
  initialGaps: ids.optional(),
  verifiedGaps: ids.optional(),
  userInput: flag.optional(),
  controls: controls.optional(),
  extraMaterials: ids.optional(),
  blind: flag.optional(),
  // Signed source revision and issue/artifact export for the reuse study.
  originalTask: text.optional(),
  authors: ids.optional(),
  employee: text.optional(),
  revision: text.optional(),
  artifact: text.optional(),
  version: text.optional(),
  approved: flag.optional(),
  adopted: flag.optional(),
  validNow: flag.optional(),
});
type Row = z.infer<typeof assignment>;
const arms: Record<string, string[]> = {
  client: ["A", "B", "C", "D"],
  handoff: ["A", "B", "C"],
  fixed_evidence: ["independent", "discussion"],
  discovery: ["self", "once", "followup"],
  reuse: ["observed"],
};
const envelope = z.strictObject({
  source: z.enum(["field", "synthetic"]),
  cutoff: stamp,
  allocations: z.array(assignment),
});
const distinct = (xs: string[]) => unique(xs).length === xs.length;
const sorted = (items: string[]) => unique(items).sort();
const by = (rows: Row[], key: (r: Row) => string) => {
  const map = new Map<string, Row[]>();
  for (const r of rows) {
    const k = key(r);
    if (!map.has(k)) map.set(k, []);
    map.get(k)!.push(r);
  }
  return map;
};
function union(parts: [number, number][]) {
  let end = 0,
    ms = 0;
  for (const [a, b] of [...parts].sort(([a], [b]) => a - b)) {
    ms += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return ms / 60000;
}
export function labor(r: Pick<Row, "people" | "minutes" | "interruptions">) {
  const parts = new Map<
    string,
    { role: string; intervals: [number, number][] }
  >();
  for (const p of r.people ?? []) {
    const entry = parts.get(p.employee) ?? { role: p.role, intervals: [] };
    // Assign one primary role for the union. Review and rework are included.
    if (
      p.role === "owner" ||
      (p.role === "helper" && entry.role === "reviewer")
    )
      entry.role = p.role;
    entry.intervals.push(...p.intervals);
    parts.set(p.employee, entry);
  }
  const workers = [...parts.values()].map((v) => ({
    role: v.role,
    minutes: union(v.intervals),
  }));
  const sum = (xs: typeof workers) => xs.reduce((n, p) => n + p.minutes, 0);
  const owners = workers.filter((p) => p.role === "owner");
  return {
    minutes: workers.length
      ? r.minutes != null
        ? null
        : sum(workers)
      : (r.minutes ?? null),
    minuteSource: workers.length
      ? r.minutes != null
        ? "mixed_unknown"
        : "intervals"
      : r.minutes != null
        ? "task_total"
        : "unknown",
    ownerMinutes: owners.length ? sum(owners) : null,
    workers,
    interruptions: r.interruptions
      ? unique(r.interruptions.filter((x) => x.confirmed).map((x) => x.id))
          .length
      : null,
  };
}
function controlsKey(x: z.infer<typeof controls>) {
  return canonical({
    ...x,
    materials: sorted(x.materials),
    tools: sorted(x.tools),
    contacts: sorted(x.contacts),
  });
}
function feedback(r: Row) {
  const received = unique(r.evidence ?? []),
    known = new Set(r.initialRoots ?? []);
  const added =
    r.evidence && r.initialRoots ? received.filter((k) => !known.has(k)) : null;
  const adopted = r.adoptedRoots ? unique(r.adoptedRoots) : null;
  const corrected =
    r.initialPassed == null || r.passed == null
      ? null
      : Number(r.passed) - Number(r.initialPassed);
  return {
    added,
    adopted,
    adoptedNew:
      adopted && added ? adopted.filter((k) => added.includes(k)) : null,
    corrected,
  };
}
function pairReason(group: Row[], expected: string[]) {
  if (group.length !== expected.length || !distinct(group.map((x) => x.arm!)))
    return "incomplete_or_duplicate_arms";
  if (group.some((x) => !x.authorized || x.status !== "completed" || !x.mature))
    return "not_observed";
  const first = group[0];
  if (
    !first.case ||
    !first.snapshot ||
    group.some((x) => x.snapshot !== first.snapshot)
  )
    return "snapshot";
  const subjects = group.flatMap((x) =>
    unique([x.participant!, ...(x.people ?? []).map((p) => p.employee)]),
  );
  if (!subjects.every(Boolean) || !distinct(subjects))
    return "participant_overlap";
  if (group.some((x) => !x.blind || !x.judge || subjects.includes(x.judge)))
    return "judge_not_independent";
  if (group.some((x) => x.passed == null || !x.evidence))
    return "incomplete_judgment";
  if (
    first.studyId === "handoff" &&
    group.some(
      (x) =>
        x.calls == null ||
        x.delay == null ||
        labor(x).minutes == null ||
        x.misuse == null ||
        x.overblock == null,
    )
  )
    return "incomplete_measures";
  if (first.studyId !== "handoff") {
    const k = first.controls;
    if (
      !k ||
      !group.every(
        (x) => x.controls && controlsKey(x.controls) === controlsKey(k),
      )
    )
      return "different_controls";
    if (
      first.studyId === "fixed_evidence" &&
      (!k.materials.length ||
        group.some(
          (x) =>
            x.extraMaterials?.length ||
            x.evidence!.some((v) => !k.materials.includes(v)),
        ))
    )
      return "rematch_evidence";
    if (
      first.studyId === "discovery" &&
      (!first.initialGaps?.length ||
        group.some(
          (x) =>
            !x.initialGaps ||
            canonical(sorted(x.initialGaps)) !==
              canonical(sorted(first.initialGaps!)),
        ))
    )
      return "different_gaps";
  }
}
function pairs(rows: Row[], expected: string[]) {
  const results = [];
  for (const [id, g] of by(rows, (r) => r.case ?? r.task)) {
    const reason = pairReason(g, expected);
    if (reason) {
      results.push({ case: id, reason });
      continue;
    }
    const ordered = expected.map((k) => g.find((r) => r.arm === k)!);
    const diff = ordered.slice(1).map((r, i) => {
      const prior = ordered[i],
        a = labor(prior),
        b = labor(r);
      return {
        from: prior.arm,
        to: r.arm,
        changed: Number(r.passed) - Number(prior.passed),
        minutes:
          a.minutes == null || b.minutes == null ? null : b.minutes - a.minutes,
        newRoots: unique(r.evidence!).filter(
          (k) => !prior.evidence!.includes(k),
        ),
      };
    });
    results.push({
      case: id,
      diff,
      ...(g[0].studyId === "handoff"
        ? compare(g.map((r) => ({ ...r, minutes: labor(r).minutes })))[0]
        : {}),
    });
  }
  return { valid: results.filter((x) => !("reason" in x)).length, results };
}

function reuse(rows: Row[]) {
  const conflicts = new Set<string>();
  for (const [task, entries] of by(
    rows.filter((r) => r.authorized),
    (r) => r.task,
  )) {
    if (
      unique(entries.map((r) => canonical([r.employee, r.mature]))).length > 1
    )
      conflicts.add(task);
  }
  for (const entries of by(
    rows.filter((r) => r.authorized && !!r.revision),
    (r) => r.revision!,
  ).values()) {
    const origins = entries
      .filter((r) => r.originalTask && r.authors?.length)
      .map((r) => canonical([r.originalTask, sorted(r.authors!)]));
    if (unique(origins).length > 1)
      for (const r of entries) conflicts.add(r.task);
  }
  const tasks = new Set<string>(),
    historical = new Set<string>(),
    current = new Set<string>();
  const excluded: { task: string; reason: string }[] = [];
  for (const r of rows) {
    const reject = (reason: string) => excluded.push({ task: r.task, reason });
    if (!r.authorized || r.status !== "completed") {
      reject("unobserved");
      continue;
    }
    if (!r.mature) {
      reject("unmatured");
      continue;
    }
    if (conflicts.has(r.task)) {
      reject("identity_conflict");
      continue;
    }
    const reason = reuseExclusion(r);
    if (reason === "unknown_origin" || reason === "not_independent") {
      reject(reason);
      continue;
    }
    tasks.add(r.task);
    if (!r.adopted || !r.artifact || !r.version) {
      reject("unbound");
      continue;
    }
    if (!r.approved || reason === "unverified") {
      reject("unverified");
      continue;
    }
    historical.add(r.task);
    if (r.validNow) current.add(r.task);
    else reject(r.validNow === false ? "no_longer_valid" : "unknown_validity");
  }
  return {
    opportunities: tasks.size,
    historical: historical.size,
    current: current.size,
    currentTasks: [...current],
    excluded,
  };
}
function summary(rows: Row[]) {
  const matured = rows.filter((r) => r.authorized && r.mature);
  const costs = matured.map((x) => ({
    ...x,
    ...labor(x),
    qualified: x.passed === true && x.status === "completed",
    wait: x.delay,
    fee: x.bill ? x.fee : null,
  }));
  const unknownQuality = costs.filter((r) => r.passed == null).length;
  const totals = measure(costs);
  const complete =
    unknownQuality === 0 &&
    matured.length === rows.filter((x) => x.mature !== false).length;
  const fields = [
    "minutes",
    "fee",
    "ownerMinutes",
    "interruptions",
    "wait",
    "review",
    "rework",
  ];
  const allocated = rows.map((r) =>
    r.authorized && r.mature
      ? {
          ...r,
          ...labor(r),
          wait: r.delay,
          fee: r.bill ? r.fee : null,
          misuse: r.misuse == null ? null : Number(r.misuse),
          timeouts: r.timeout == null ? null : Number(r.timeout),
          supplements: r.userInput == null ? null : Number(r.userInput),
          improved:
            feedback(r).corrected == null
              ? null
              : Number(feedback(r).corrected === 1),
          worsened:
            feedback(r).corrected == null
              ? null
              : Number(feedback(r).corrected === -1),
        }
      : { task: r.task },
  );
  const quality = ["misuse", "timeouts", "supplements", "improved", "worsened"];
  const initial = rows.flatMap((r) =>
    r.initialGaps ? unique(r.initialGaps) : [],
  );
  const verified = rows.reduce(
    (n, r) =>
      n +
      unique(r.verifiedGaps ?? []).filter((v) => r.initialGaps?.includes(v))
        .length,
    0,
  );
  return {
    allocated: rows.length,
    measured: matured.length,
    unobservable: rows.filter((x) => !x.authorized).length,
    status: Object.fromEntries(
      unique(rows.map((x) => x.status)).map((k) => [
        k,
        rows.filter((x) => x.status === k).length,
      ]),
    ),
    pending: rows.filter((r) => r.mature === false).length,
    unknownQuality,
    measuredCost: {
      ...totals,
      perUnit: complete ? totals.perUnit : null,
      costPerUnit: complete ? totals.costPerUnit : null,
    },
    coverage: Object.fromEntries(
      [...fields, ...quality].map((k) => [k, coverage(allocated, k)]),
    ),
    matureCoverage: Object.fromEntries(
      fields.map((k) => [k, coverage(costs, k)]),
    ),
    ...Object.fromEntries(
      quality.map((k) => [k, coverage(allocated, k).total]),
    ),
    verifiedGaps: {
      verified,
      initial: initial.length,
      rate:
        initial.length && rows.every((r) => r.initialGaps && r.verifiedGaps)
          ? verified / initial.length
          : null,
    },
    judgments: matured.map((r) => ({
      task: r.task,
      ...feedback(r),
      ...labor(r),
    })),
  };
}
export function study(input: unknown) {
  const { allocations, source, cutoff } = envelope.parse(input);
  const unidentified: string[] = [],
    identified: Row[] = [];
  for (const r of allocations) {
    if (
      !r.studyId ||
      !r.studyVersion ||
      !r.arm ||
      !Object.hasOwn(arms, r.studyId) ||
      !arms[r.studyId].includes(r.arm)
    ) {
      unidentified.push(r.task);
      continue;
    }
    if (!r.authorized) {
      identified.push({
        task: r.task,
        case: r.case,
        studyId: r.studyId,
        studyVersion: r.studyVersion,
        arm: r.arm,
        authorized: false,
        status: "unobservable",
      });
      continue;
    }
    check(
      !r.people?.some((p) => p.intervals.some(([, end]) => end > cutoff)),
      "工作段超出观察截止日",
    );
    check(
      !r.adoptedRoots?.some((k) => !r.evidence?.includes(k)),
      "采用项不在冻结证据中",
    );
    check(
      !r.verifiedGaps?.some((k) => !r.initialGaps?.includes(k)),
      "核实项不在初始缺口中",
    );
    identified.push(r);
  }
  const reports = [];
  for (const rows of by(identified, (r) =>
    canonical([r.studyId, r.studyVersion]),
  ).values()) {
    const { studyId, studyVersion } = rows[0],
      expected = arms[studyId!];
    if (studyId === "reuse") {
      reports.push({
        studyId,
        studyVersion,
        allocated: unique(rows.map((r) => r.task)).length,
        reuse: reuse(rows),
      });
      continue;
    }
    check(distinct(rows.map((r) => r.task)), "同研究各分配须有独立任务号");
    const armsSummary = expected.map((arm) => ({
      arm,
      ...summary(rows.filter((r) => r.arm === arm)),
    }));
    reports.push({
      studyId,
      studyVersion,
      allocated: rows.length,
      arms: armsSummary,
      pairs: studyId === "client" ? null : pairs(rows, expected),
    });
  }
  return {
    source,
    cutoff,
    fieldStatus:
      source === "synthetic" ? "synthetic_only" : "requires_independent_review",
    denominator: allocations.length,
    unidentified,
    reports,
  };
}
