import type { Field, Spec } from "./forms.tsx";

type Rule = {
  max: number;
  items?: { count: number; size: number; separator: RegExp; unique: boolean };
};
const list = (
  count: number,
  size: number,
  separator = /[，,\s]+/,
  unique = false,
): Rule => ({
  max: count * size + count - 1,
  items: { count, size, separator, unique },
});

// Keep Zod and server-side JSON budget calculation out of the web bundle.
// These are effective UTF-16 bounds after all chained .max() constraints.
const limits: Record<string, number> = {
  title: 120,
  brief: 120,
  purpose: 120,
  locator: 120,
  trigger: 120,
  note: 120,
  formula: 120,
  term: 120,
  release: 60,
  subtopic: 60,
  capsule_subtopic: 60,
  body: 2000,
  rawBody: 2000,
  attachmentText: 2000,
  limits: 2000,
  verify: 2000,
  counter: 2000,
  exceptions: 2000,
  details: 2000,
  capsule_details: 2000,
  context: 2000,
  stack: 80,
  capStack: 80,
  capsule_stack: 80,
  symptom: 400,
  capSymptom: 400,
  capsule_symptom: 400,
  guide: 120,
  deadEnds: 120,
  beforeAfter: 120,
  capBeforeAfter: 120,
  capsule_beforeAfter: 120,
  name: 40,
  description: 400,
  nickname: 24,
  bio: 160,
  neutralTitle: 40,
  scenario: 64,
  decision: 340,
  missing: 340,
  window: 100,
  denominator: 100,
  impact: 340,
  method: 340,
  scope: 340,
  unknown: 340,
  advice: 340,
  reason: 500,
  proof: 400,
  artifact: 400,
};
const overrides: Record<string, Record<string, number>> = {
  register_need: { brief: 100 },
  share_finding: {
    brief: 100,
    body: 340,
    limits: 340,
    verify: 340,
    trigger: 100,
    capBeforeAfter: 240,
  },
  submit_opinion: { counter: 340 },
  bind_limited: { artifact: 110 },
  close_limited: { proof: 110, reason: 340 },
  incident_review: { proof: 110, reason: 340 },
  withdraw_experience: { reason: 120 },
  acknowledge: { reason: 2000 },
};
const shortReasons = new Set([
  "manage_need",
  "take_part",
  "recommend",
  "assess_finding",
  "follow_up",
  "judge_check",
  "configure_review",
  "open_review",
  "take_review",
  "decide_review",
]);
const keyLists = new Set([
  "depts",
  "refs",
  "invite",
  "coauthors",
  "parents",
  "mentions",
  "rebuts",
  "aliases",
  "limitedInputs",
]);
export function textRule(
  spec: Pick<Spec, "op" | "fields">,
  field: Pick<Field, "key" | "type" | "choices" | "versions">,
): Rule | undefined {
  if (field.choices || field.versions || (field.type && field.type !== "memo"))
    return;
  const { op = "", fields } = spec,
    { key } = field;
  if (key === "conditions") {
    // Agent-card invitations and condition additions also accept semicolons.
    const linesOnly =
      op === "register_need" && fields.some((f) => f.key === "kind");
    return list(8, 100, linesOnly ? /\n/ : /[\n；;]/);
  }
  if (key === "targetNames") return list(3, 60, /[,，、\n]/, true);
  if (
    key === "capsule_deadEnds" ||
    (key === "checkGuide" && field.type === "memo")
  )
    return list(6, 120, /\n/);
  if (key === "checkGuide" || key === "capDeadEnds")
    return list(6, op === "share_finding" ? 160 : 120);
  if (
    op === "configure_space" &&
    ["aliases", "subtopics", "releases"].includes(key)
  )
    return list(30, 60, /[，,\n]+/);
  if (key === "functions") return list(30, 60);
  if (keyLists.has(key)) return list(30, 110);
  if (key === "roles") return list(16, 110);
  if (key === "tools" || key === "extra") return list(12, 110);
  if (key === "reason" && shortReasons.has(op)) return { max: 340 };
  return { max: overrides[op]?.[key] ?? limits[key] ?? 110 };
}

export function lengthError(rule: Rule, value: string, selected = 0) {
  if (value.length > rule.max)
    return "最多 " + rule.max + " 个字符，请缩短后再提交。";
  if (!rule.items) return "";
  const { count, size, separator, unique } = rule.items;
  const parts = value
    .split(separator)
    .map((x) => x.trim())
    .filter(Boolean);
  if ((unique ? new Set(parts).size : parts.length) + selected > count)
    return "最多 " + count + " 项" + (selected ? "（含已选项）" : "") + "。";
  if (parts.some((part) => part.length > size))
    return "每项最多 " + size + " 个字符。";
  return "";
}
