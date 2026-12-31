import { z } from "zod";

// W05 (#133): room sync policy, outbound categories, widen confirmations and
// private phase summaries. Pure functions and schemas only; no database, no
// network. Server, bridge and web UI share this module so the policy matrix,
// audience previews and request shapes never drift apart.

export const syncPolicies = ["full", "digest", "notice"] as const;
export type SyncPolicy = (typeof syncPolicies)[number];
export const syncPolicy = z.enum(syncPolicies);

export const syncCategories = ["status", "human", "answer", "summary"] as const;
export type SyncCategory = (typeof syncCategories)[number];
export const outboundCategory = z.enum(syncCategories);

export const outboundChannels = ["feishu", "web"] as const;
export type OutboundChannel = (typeof outboundChannels)[number];

// Room-level sync is part of the agentsV2 room web, independent of the frozen
// collabV1 switch. No new WB_* flag: the existing room switch and agents
// default keep一期 behavior unchanged ('full').
export function syncEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.WB_ROOM_ENABLED === "true" && env.WB_ROOM_AGENTS_V2 !== "false";
}

export function isSyncPolicy(value: unknown): value is SyncPolicy {
  return (
    typeof value === "string" &&
    (syncPolicies as readonly string[]).includes(value)
  );
}

export function isSyncCategory(value: unknown): value is SyncCategory {
  return (
    typeof value === "string" &&
    (syncCategories as readonly string[]).includes(value)
  );
}

// Audience ranking: full > digest > notice. Any move to a wider policy needs
// every active member's confirmation; narrowing or same-level applies at once.
export function policyRank(policy: SyncPolicy): number {
  return policy === "full" ? 3 : policy === "digest" ? 2 : 1;
}

export function widens(current: SyncPolicy, target: SyncPolicy): boolean {
  return policyRank(target) > policyRank(current);
}

const matrix: Record<SyncPolicy, Record<SyncCategory, boolean>> = {
  full: { status: true, human: true, answer: true, summary: true },
  digest: { status: true, human: true, answer: false, summary: true },
  notice: { status: true, human: false, answer: false, summary: false },
};

export function allows(policy: SyncPolicy, category: SyncCategory): boolean {
  return matrix[policy][category];
}

// Tolerant guard for stored/legacy values: an unrecognised policy is treated
// as the narrowest one so a corrupted value can never widen delivery.
export function outboundAllowed(policy: string, category: string): boolean {
  const p: SyncPolicy = isSyncPolicy(policy) ? policy : "notice";
  const c: SyncCategory = isSyncCategory(category) ? category : "status";
  return allows(p, c);
}

export function allowedCategories(policy: SyncPolicy): SyncCategory[] {
  return syncCategories.filter((category) => allows(policy, category));
}

export const policyText: Record<
  SyncPolicy,
  { label: string; summary: string }
> = {
  full: {
    label: "完整同步",
    summary: "状态通知、人类发言、Agent 答复与阶段总结都会发到飞书群。",
  },
  digest: {
    label: "摘要同步",
    summary: "人类发言与阶段总结发到飞书群，Agent 答复只在网页房间可见。",
  },
  notice: {
    label: "仅通知",
    summary: "飞书群只接收固定状态通知（无正文），正文仅在网页房间可见。",
  },
};

// Audience preview shown beside the composer before sending. It is a hint
// only: the server derives the category itself and never accepts one from the
// browser.
export function audiencePreview(
  policy: SyncPolicy,
  category: SyncCategory,
): string {
  if (category === "status")
    return policy === "notice"
      ? "飞书群仅收到固定状态通知（无正文）"
      : "飞书群（固定状态通知）";
  if (category === "answer")
    return policy === "full"
      ? "网页成员 + 飞书群（全群可见）"
      : "仅网页可见（Agent 答复不自动发群）";
  if (category === "summary")
    return policy === "notice"
      ? "仅网页房间成员可见"
      : "网页成员 + 飞书群（全群可见）";
  return policy === "notice"
    ? "仅网页房间成员可见"
    : "网页成员 + 飞书群（全群可见）";
}

const requestId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const expectedRevision = z.int().min(1);

export const syncSet = z.strictObject({
  action: z.literal("set"),
  requestId,
  expectedRevision,
  policy: syncPolicy,
});
export const syncPropose = z.strictObject({
  action: z.literal("propose"),
  requestId,
  expectedRevision,
  policy: syncPolicy,
});
export const syncConfirm = z.strictObject({
  action: z.literal("confirm"),
  requestId,
  expectedRevision,
});
export const syncWithdraw = z.strictObject({
  action: z.literal("withdraw"),
  requestId,
  expectedRevision,
});
export const syncAction = z.discriminatedUnion("action", [
  syncSet,
  syncPropose,
  syncConfirm,
  syncWithdraw,
]);
export type SyncAction = z.infer<typeof syncAction>;

// A pending widening proposal stored in room.sync_proposal.
export const syncProposal = z.strictObject({
  id: z.uuid(),
  policy: syncPolicy,
  baseRevision: z.int().min(1),
  createdBy: z.string().min(1),
  createdAtMs: z.int().min(0),
  required: z.array(z.string().min(1)),
  confirmed: z.array(z.string().min(1)),
});
export type SyncProposal = z.infer<typeof syncProposal>;

export function parseProposal(value: unknown): SyncProposal | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = syncProposal.safeParse(value);
  if (!parsed.success) return undefined;
  const required = [...new Set(parsed.data.required)];
  const confirmed = [...new Set(parsed.data.confirmed)].filter((uid) =>
    required.includes(uid),
  );
  return { ...parsed.data, required, confirmed };
}

export const summaryRequestAction = z.strictObject({
  action: z.literal("request"),
  requestId,
  expectedRevision,
  agentId: z.uuid(),
  fromSeq: z.int().min(1).optional(),
  toSeq: z.int().min(1).optional(),
});
export const summaryConfirmAction = z.strictObject({
  action: z.literal("confirm"),
  requestId,
  expectedRevision,
  draftId: z.uuid(),
});
export const summaryDiscardAction = z.strictObject({
  action: z.literal("discard"),
  requestId,
  draftId: z.uuid(),
});
export const summaryAction = z.discriminatedUnion("action", [
  summaryRequestAction,
  summaryConfirmAction,
  summaryDiscardAction,
]);
export type SummaryAction = z.infer<typeof summaryAction>;

export const summaryJobMeta = z.strictObject({
  ownerUid: z.string().min(1),
  floorSeq: z.int().min(1),
  fromSeq: z.int().min(1),
  toSeq: z.int().min(1),
});
export type SummaryJobMeta = z.infer<typeof summaryJobMeta>;

export function parseSummaryJob(value: unknown): SummaryJobMeta | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = summaryJobMeta.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function codePointCount(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return -1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return -1;
    }
    count++;
  }
  return count;
}

// Fixed marker of a human-confirmed phase summary on the public timeline. It
// is kept inside the 4096 code point public event limit of A00's
// collabPublicEvent, so the body itself is capped at 4089 code points.
export const SUMMARY_MARK = "【阶段总结】";
export const SUMMARY_PREFIX = SUMMARY_MARK + "\n";
export const SUMMARY_BODY_MAX = 4096 - [...SUMMARY_PREFIX].length;

export const summaryDraftText = z.string().refine(
  (value) => {
    if (value.includes("\0")) return false;
    const length = codePointCount(value);
    if (length < 1 || length > SUMMARY_BODY_MAX) return false;
    return codePointCount(value.trim()) >= 1;
  },
  {
    message:
      "总结正文须为 1–" +
      SUMMARY_BODY_MAX +
      " 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码",
  },
);

export function summaryPublishText(body: string): string {
  return SUMMARY_PREFIX + body;
}

// Public references are written as #seq. Returns unique ascending numbers.
export function summaryCitations(text: string): number[] {
  const found = new Set<number>();
  for (const match of text.matchAll(/#(\d+)/g)) {
    const seq = Number(match[1]);
    if (Number.isSafeInteger(seq) && seq >= 1) found.add(seq);
  }
  return [...found].sort((a, b) => a - b);
}

export const SUMMARY_INSTRUCTION =
  "请基于以下公开讨论整理阶段总结草稿，分“共识 / 分歧 / 下一步”三部分；引用公开内容必须写成 #seq（如 #12）；只能使用给出的公开材料，不要推测未公开内容。";

export const SUMMARY_MATERIAL_EVENTS = 40;
export const SUMMARY_MATERIAL_CHARS = 3000;

export type SummarySourceEvent = {
  seq: number;
  actor: string;
  text: string;
  kind: string;
};

// Build the device-facing job material: a fixed instruction followed by the
// public events of [fromSeq, toSeq] that are not below floorSeq, each labelled
// with its public seq. Only question/answer/material public text qualifies;
// drafts, unconfirmed outbox bodies, tool logs and profile data never enter.
export function summaryMaterial(
  events: SummarySourceEvent[],
  scope: { floorSeq: number; fromSeq: number; toSeq: number },
): { seq: number; actor: string; text: string }[] {
  const material = [{ seq: 0, actor: "system", text: SUMMARY_INSTRUCTION }];
  let used = 0;
  const rows = events
    .filter(
      (e) =>
        (e.kind === "question" ||
          e.kind === "answer" ||
          e.kind === "material") &&
        e.seq >= scope.fromSeq &&
        e.seq <= scope.toSeq &&
        e.seq >= scope.floorSeq,
    )
    .sort((a, b) => a.seq - b.seq);
  for (const row of rows) {
    if (material.length > SUMMARY_MATERIAL_EVENTS) break;
    const label = "#" + row.seq + " " + row.actor + "：";
    const room = SUMMARY_MATERIAL_CHARS - used - codePointCount(label);
    if (room <= 0) break;
    const body = Array.from(row.text).slice(0, room).join("");
    if (!body.trim()) continue;
    material.push({ seq: row.seq, actor: row.actor, text: label + body });
    used += codePointCount(label) + codePointCount(body);
  }
  return material;
}

// True when every cited #seq is a public event of the room inside [floor,to].
// The database service supplies the set of existing public seqs.
export function citationsAllowed(
  citations: number[],
  floorSeq: number,
  toSeq: number,
  publicSeqs: ReadonlySet<number>,
): boolean {
  return citations.every(
    (seq) =>
      Number.isInteger(seq) &&
      seq >= floorSeq &&
      seq <= toSeq &&
      publicSeqs.has(seq),
  );
}
