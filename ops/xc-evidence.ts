import { z } from "zod";
import { check, unique } from "../packages/domain/model.ts";

const key = z.string().trim().min(1).max(110);
const ids = z.array(key);
const amount = z.number().nonnegative().finite();

// Shadow input is a caller-provided projection. No database connection, capability
// lookup or privileged record scan. Ineligible rows must not affect the output.
const request = z.strictObject({
  intent: z.enum(["locate", "explain", "retest", "decide"]),
  source: z.enum(["verified", "incomplete", "unavailable", "unauthorized"]),
  required: ids.min(1),
  verified: ids,
  root: key.optional(),
  named: ids.optional(),
  candidates: z.array(
    z.strictObject({
      id: key,
      eligible: z.boolean(),
      visible: z.boolean(),
      facts: z.array(
        z.strictObject({
          authorized: z.boolean(),
          visibility: z.enum(["public", "private", "direct"]),
          root: key.optional(),
          path: key.optional(),
          sourceOwner: z.boolean().optional(),
        }),
      ),
    }),
  ),
  path: key.optional(),
});
export function shadow(input: unknown) {
  const x = request.parse(input);
  const missing = unique(x.required).filter(
    (k) =>
      (x.source !== "verified" && x.source !== "incomplete") ||
      !x.verified.includes(k),
  );
  const choices = x.candidates.filter((c) => c.visible && c.eligible);
  check(
    unique(choices.map((c) => c.id)).length === choices.length,
    "候选编号重复",
  );
  const named = x.named?.length ? x.named : undefined;
  const next = !missing.length
    ? "use_source"
    : x.intent === "locate"
      ? "lookup_tool"
      : x.intent === "decide"
        ? "responsible_owner"
        : "ask_missing_only";
  const ranked = choices
    .filter((c) => !named || named.includes(c.id))
    .map((c) => {
      const facts = c.facts.filter(
        (f) => f.authorized && f.visibility === "public",
      );
      const original =
        x.root && facts.some((f) => f.sourceOwner && f.root === x.root);
      const separate =
        x.path &&
        x.root &&
        facts.some(
          (f) => f.root && f.path && f.root !== x.root && f.path !== x.path,
        );
      const reason =
        x.intent === "explain" && original
          ? "source_owner"
          : x.intent === "retest" && separate
            ? "different_path"
            : "unknown";
      return { id: c.id, reason };
    });
  if (!named)
    ranked.sort(
      (a, b) => Number(a.reason === "unknown") - Number(b.reason === "unknown"),
    );
  else ranked.sort((a, b) => named.indexOf(a.id) - named.indexOf(b.id));
  return {
    next,
    missing,
    source: x.source,
    send: false,
    baseline: choices.map((c) => c.id),
    suggestions: next === "ask_missing_only" ? ranked : [],
  };
}

function groupBy<T>(rows: T[], key: (x: T) => string) {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k)!.push(r);
  }
  return groups;
}
const trial = z.strictObject({
  task: key,
  method: key,
  metric: key,
  scope: key,
  date: key,
  authorized: z.boolean(),
  visibility: z.enum(["public", "direct", "private"]),
  state: z.enum(["solved", "pending"]),
  batch: z.enum(["initial", "holdout"]),
  route: z.enum(["guide", "method", "direct"]),
  passed: z.boolean(),
  misuse: z.boolean(),
  rework: z.boolean(),
  minutes: amount.nullable(),
  hasTool: z.boolean(),
  maintenance: amount.optional(),
});
export function repeatedWork(input: unknown) {
  const rows = z
    .array(trial)
    .parse(input)
    .filter((r) => r.authorized && r.visibility === "public");
  const groups = groupBy(rows, (r) =>
    JSON.stringify([r.method, r.metric, r.scope]),
  );
  return [...groups.values()].map((records) => {
    const { method, metric, scope } = records[0];
    const tasks = groupBy(records, (r) => r.task);
    const cases = [...tasks.values()].map((xs) => {
      check(
        xs.every((r) => JSON.stringify(r) === JSON.stringify(xs[0])),
        "同任务有冲突的条件、结果或跨批次复用",
      );
      return xs[0];
    });
    const stats = (batch: "initial" | "holdout") =>
      (["guide", "method", "direct"] as const).map((route) => {
        const group = cases.filter(
          (r) => r.batch === batch && r.route === route,
        );
        const n = group.length,
          minutes =
            n && group.every((r) => r.minutes !== null)
              ? group.reduce((a, x) => a + x.minutes!, 0)
              : null;
        return {
          route,
          n,
          minutes,
          mean: minutes === null ? null : minutes / n,
          rate: n
            ? group.filter((r) => r.passed && r.state === "solved").length / n
            : null,
          harm: n ? group.filter((r) => r.misuse || r.rework).length / n : null,
        };
      });
    const initial = stats("initial"),
      holdout = stats("holdout");
    const comparable = [initial, holdout].every((rows) =>
      rows.every((r) => r.n && r.mean !== null),
    );
    const worse = holdout.some((r, i) => r.harm! > initial[i].harm!);
    const guideWins = [initial, holdout].every(
      ([g, ...others]) =>
        g.rate! > 0 &&
        others.every(
          (r) => g.rate! >= r.rate! && g.mean! <= r.mean! && g.harm! <= r.harm!,
        ),
    );
    const costs = unique(
      cases.map((r) => r.maintenance).filter((v) => v !== undefined),
    );
    const decision = !comparable
      ? "insufficient"
      : worse
        ? "stop"
        : cases.every((r) => r.hasTool) && guideWins
          ? "guide_only"
          : cases.every((r) => !r.hasTool) && costs.length === 1
            ? "tool_candidate"
            : "keep_existing";
    return {
      method,
      metric,
      scope,
      tasks: cases.length,
      solved: cases.filter((r) => r.state === "solved").length,
      dates: cases.map((r) => r.date),
      initial,
      holdout,
      decision,
      maintenance: costs.length === 1 ? costs[0] : null,
      publish: false,
    };
  });
}
