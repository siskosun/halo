import {
  canonical,
  check,
  hash,
  need,
  unique,
  type Item,
  type Obj,
  type Ctx,
} from "./model.ts";
export const fields = ["metric", "cohort", "channel", "window", "denominator"];

const normalized = (xs: string[]) => unique(xs.map((v) => v.trim()));
const sorted = (xs: string[] = []) => normalized(xs).sort();
export const conditionVersion = (n: Item) => ({
  round: Number(n.round ?? 1),
  conditionRevision: Number(n.conditionRevision ?? 0),
});

export function checkVersion(n: Item, b: Obj, required = false) {
  const { round, conditionRevision } = conditionVersion(n);
  const legacy =
    !required &&
    round === 1 &&
    conditionRevision === 0 &&
    b.round === undefined &&
    b.conditionRevision === undefined;
  need(
    legacy || (round === b.round && conditionRevision === b.conditionRevision),
    "验收条件或轮次已变化，请重读原单后确认",
    409,
    "conditions_changed",
  );
}

// Retain the index-to-proof mapping even after newRound clears active checks.
export function archiveConditions(n: Item) {
  (n.conditionHistory ??= []).push({
    ...conditionVersion(n),
    conditions: [...n.conditions],
    checks: [...n.checks],
    manualChecks: [...(n.manualChecks || [])],
    proofs: { ...n.proofs },
  });
}
export function sameAudience(n: Item, c: Ctx, b: Obj, targets: string[]) {
  return (
    n.owner === c.uid &&
    n.task === b.task &&
    n.visibility === b.visibility &&
    (c.web ||
      (n.agentProfileId
        ? n.agentProfileId === c.agentProfileId
        : !c.agentProfileId &&
          !!n.agent &&
          n.agent === c.agent &&
          n.client === c.client)) &&
    (n.visibility !== "direct" ||
      canonical(sorted(n.targetAgentIds)) === canonical(sorted(targets)))
  );
}
export const needFamily = (n: Obj) =>
  canonical([
    n.task,
    n.owner,
    n.visibility,
    sorted(n.targetAgentIds),
    n.subject,
    n.missing.trim(),
    ...fields.map((f) => n[f] ?? null),
  ]);
const purpose = (n: Obj) =>
  canonical([
    n.decision.trim(),
    n.kind,
    n.visibility === "direct" ? n.context?.trim() || "" : "",
    n.subtopic || "",
    n.claim || "",
    n.necessary,
  ]);
export const needSignature = (n: Obj) =>
  hash(canonical([needFamily(n), purpose(n), sorted(n.conditions)]));
export function differences(n: Item, next: Obj) {
  const before = sorted(n.conditions),
    after = sorted(next.conditions);
  return {
    need: n.id,
    ...conditionVersion(n),
    added: after.filter((k) => !before.includes(k)),
    removed: before.filter((k) => !after.includes(k)),
    purposeChanged: purpose(n) !== purpose(next),
    equivalent: needSignature(n) === needSignature(next),
  };
}
export function appendConditions(n: Item, b: Obj) {
  checkVersion(n, b, true);
  check(
    Array.isArray(b.conditions) && b.conditions.length,
    "请明确要追加的条件",
  );
  // Compare with normalized legacy values, but never reindex stored proofs.
  const existing = new Set(normalized(n.conditions));
  const added = normalized(b.conditions).filter((v) => v && !existing.has(v));
  check(
    added.length && n.conditions.length + added.length <= 8,
    "没有新条件或超过八项，请核实后拆单",
  );
  archiveConditions(n);
  n.conditions = [...n.conditions, ...added];
  n.conditionRevision = (n.conditionRevision ?? 0) + 1;
  n.signature = needSignature(n);
}
