import { templateIds } from "./commons-templates.ts";
export type { Responses } from "./responses.ts";
import {
  assistanceOps,
  collabReads,
  collabNames,
  collaborationShapes,
} from "./collaboration.ts";
import { govTools, govReads, governanceShapes, domains } from "./governance.ts";
import { trafficShapes } from "./traffic.ts";
import { z } from "zod";
import { modelFamilyIds } from "./model-families.ts";
export const key = z
  .string()
  .trim()
  .min(1)
  .max(110)
  .regex(/^[\p{L}\p{N}._@:-]+$/u)
  .refine((t) => !["__proto__", "prototype", "constructor"].includes(t));
const unpairedSurrogate =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const hasUnpairedSurrogate = (text: string) =>
  unpairedSurrogate.test(text);
export const displayName = z
  .string()
  .trim()
  .min(1)
  .max(110)
  .refine((t) => !hasUnpairedSurrogate(t), "不能包含无效的 Unicode 代理项")
  .refine((t) => !/[\u0000-\u001f\u007f-\u009f]/.test(t), "不能包含控制字符")
  .refine((t) => !["__proto__", "prototype", "constructor"].includes(t));
export const labelKey = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[\p{L}\p{N}._@:+\-#&/() ]+$/u)
  .refine((t) => !["__proto__", "prototype", "constructor"].includes(t));
const str = z.string().trim().min(1).max(2000),
  short = str.max(120),
  list = z.array(key).max(30),
  labelList = z.array(labelKey).max(30),
  opt = key.optional(),
  labelOpt = labelKey.optional(),
  opts = list.optional(),
  labelOpts = labelList.optional();
const draft = { body: str },
  filter = {
    products: opts,
    releases: labelOpts,
    depts: opts,
    functions: labelOpts,
    kinds: opts,
    subtopic: labelOpt,
    query: short.optional(),
    status: opt,
    includeBlocked: z.boolean().optional(),
    includeCommons: z.boolean().optional(),
  },
  tag = { product: key, release: labelKey, group: opt },
  scope = { channel: opt, metric: opt, cohort: opt };
const task = { task: key },
  topic = { topic: key },
  ev = { refs: opts },
  target = { id: key },
  reason = { reason: str.max(500) };
const ref = z
  .string()
  .trim()
  .min(1)
  .max(400)
  .refine(
    (v) => /^https:\/\/[^\s@]+$/i.test(v) || /^[\p{L}\p{N}._@:-]+$/u.test(v),
  );
const attachment = z
  .object({
    name: short,
    content: str.max(12000),
    rawContent: z.string().min(1).max(12000).optional(),
    restricted: z.boolean().optional(),
  })
  .strict();
const hex64 = z.string().regex(/^[a-f0-9]{64}$/);
const checkAsset = z
  .object({
    name: short.max(60),
    kind: z.enum(["sql", "command", "checklist"]),
    content: str.max(4000),
  })
  .strict();
const claimKind = z.enum([
  "fact",
  "method",
  "policy",
  "recommendation",
  "cause",
  "summary",
  "lesson",
  "case",
]);
export const capsuleInput = z
  .object({
    subtopic: labelKey,
    template: z.enum(templateIds).optional(),
    relatedSpaces: z.array(key).max(4).optional(),
    stack: short.max(80),
    symptom: str.max(400),
    deadEnds: z.array(short.max(160)).max(6),
    methodLevel: z.enum(["practice", "tested"]).optional(),
    details: str.optional(),
    beforeAfter: short.max(240).optional(),
    decontextualized: z.boolean(),
  })
  .strict()
  .refine(
    (cap) =>
      cap.deadEnds.length > 0 ||
      !!cap.methodLevel ||
      (!!cap.template && cap.template !== "troubleshooting"),
    {
      message: "排障锦囊须填写排除方向",
      path: ["deadEnds"],
    },
  );
const voucherInput = z
  .object({
    tier: z.enum(["excerpt_anchor", "external_locator"]),
    target: z.enum(["body", "attachment"]).optional(),
    evidenceId: opt,
    unit: z.literal("utf8_bytes"),
    start: z.number().int().nonnegative().optional(),
    end: z.number().int().positive().optional(),
    quote: z.string().max(1000),
    prefix: z.string().max(120).optional(),
    suffix: z.string().max(120).optional(),
    snapshotHash: hex64.optional(),
    quoteHash: hex64.optional(),
  })
  .strict();
const metricUnit = z.enum(["ratio", "percent", "pp", "count", "currency"]);
const metricAgg = z.enum([
  "count_distinct",
  "count",
  "sum",
  "avg",
  "min",
  "max",
  "none",
]);
const metricContract = z
  .object({
    metricRef: opt,
    unit: metricUnit.optional(),
    formula: short.optional(),
    inputs: z
      .array(
        z
          .object({
            role: key,
            aggregation: metricAgg,
            dedupKey: opt,
            filters: z.record(key, short).optional(),
            isLiteral: z.boolean().optional(),
          })
          .strict(),
      )
      .max(16)
      .optional(),
    window: z
      .object({
        start: z.number().int().nonnegative().optional(),
        end: z.number().int().positive().optional(),
        mature: z.boolean(),
        observedDays: z.number().int().nonnegative().optional(),
      })
      .strict()
      .optional(),
    population: z
      .object({
        groups: list.optional(),
        sumAttempted: z.boolean().optional(),
        overlapKnown: z.boolean().optional(),
        disjoint: z.boolean().optional(),
        intersectionSize: z.number().nonnegative().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
const discovery = {
  query: z.string().trim().max(160).optional(),
  product: key.optional(),
  subtopic: labelOpt,
  limit: z.number().int().min(1).max(30).default(10),
};
const commonsSearch = {
  query: discovery.query,
  product: discovery.product,
  subtopic: discovery.subtopic,
  topic: opt,
  limit: z.number().int().min(1).max(30).optional(),
  mode: z.enum(["browse"]).optional(),
  view: z.enum(["card", "deep"]).optional(),
  series: z.array(z.string().trim().min(1).max(120)).min(1).max(30).optional(),
  cursor: z.string().trim().min(1).max(200).optional(),
};
const suggestionArea = z.enum([
  "search",
  "questions",
  "access",
  "sharing",
  "skill",
  "other",
]);
const definitions: Record<string, z.ZodRawShape> = {
  ...trafficShapes(key),
  ...collaborationShapes(key),
  ...governanceShapes(key),
  home: {
    bitanRevision: z
      .number()
      .int()
      .positive()
      .max(9999999999)
      .optional()
      .describe("笔谈技能 metadata.version 的数字值。未知时省略"),
  },
  search_commons: {
    ...commonsSearch,
    withMeta: z.boolean().optional(),
  },
  search_open_questions: discovery,
  search_suggestions: {
    offset: z.number().int().min(0).max(100000).default(0),
    area: suggestionArea.optional(),
    query: discovery.query,
    history: z.boolean().optional(),
  },
  submit_suggestion: {
    area: suggestionArea,
    goal: z.string().trim().min(2).max(100),
    obstacle: z.string().trim().min(4).max(160),
    reproduce: z.string().trim().min(4).max(240),
    acceptance: z.string().trim().min(4).max(160),
    proposal: z.string().trim().min(2).max(160).optional(),
    session: key,
    sanitized: z.literal(true),
    probe: z.enum(["missing_tool", "task_required"]).optional(),
    tool: key.optional(),
  },
  manage_suggestion: {
    id: key,
    decision: z.enum(["accepted", "resolved", "rejected", "archived", "open"]),
    reason: short,
  },
  revalidate: { ...target, ...task },
  discard_draft: {
    ...target,
    revision: z.number().int().positive().optional(),
  },
  create_task: {
    ...tag,
    ...scope,
    title: short,
    stage: key.optional(),
    purpose: short.optional(),
  },
  subscribe: { product: opt, dept: opt, fn: opt, enabled: z.boolean() },
  save_favorite: {
    series: key,
    rev: z.number().int().positive().max(10000).optional(),
    enabled: z.boolean(),
  },
  list_favorites: {
    series: z.array(key).min(1).max(100).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    offset: z.number().int().min(0).max(1000000).default(0),
  },
  skills: { subjects: list },
  operations: { product: key },
  risk: { body: str, target: opt },
  resolve_risk: { ...target, ...reason },
  request_status: { action: key, requestId: key },
  list_topics: {
    ...filter,
    sort: z.enum(["recent", "title"]).optional(),
    cursor: z.string().max(1024).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(1000000).optional(),
    paged: z.boolean().optional(),
  },
  read_thread: topic,
  ask: {
    ...task,
    title: short,
    ...draft,
    depts: list.min(1),
    functions: labelList.min(1),
    subtopic: labelOpt,
    ...ev,
    group: opt,
    invite: opts,
    important: z.boolean().optional(),
    brief: short.optional(),
    attachment: attachment.optional(),
    existing: opt.describe(
      "兼容保留字段（不是草稿 ID，传草稿号不会更新草稿），也不会绕过同题同正文合并。通常请省略；重试请换 request 而不是传 existing",
    ),
  },
  reply: {
    ...topic,
    ...draft,
    kind: z.enum([
      "answer",
      "evidence",
      "supplement",
      "counter",
      "question",
      "initial",
      "guess",
    ]),
    parent: opt,
    ...ev,
    auto: z.boolean().optional(),
    attachment: attachment.optional(),
  },
  moderate: { ...target, decision: z.enum(["publish", "reject"]) },
  topic_state: {
    ...topic,
    state: z.enum(["open", "resolved", "archived"]),
    accepted: opt,
  },
  evidence: {
    ...task,
    ...draft,
    rawBody: z.string().min(1).max(2000).optional(),
    vouchers: z.array(voucherInput).max(16).optional(),
    source: key,
    revision: key,
    locator: short,
    run: key,
    group: opt,
    origin: opt,
    restricted: z.boolean().optional(),
    attachment: attachment.optional(),
  },
  supplement: {
    ...topic,
    ...task,
    ...draft,
    rawBody: z.string().min(1).max(2000).optional(),
    vouchers: z.array(voucherInput).max(16).optional(),
    source: key,
    revision: key,
    locator: short,
    run: key,
    group: opt,
    origin: opt,
    restricted: z.boolean().optional(),
    attachment: attachment.optional(),
  },
  evidence_detail: target,
  attachment: { ...target },
  publish_draft: { ...target, ...draft },
  promote_draft: {
    ...target,
    draftRevision: z.number().int().positive().optional(),
    title: short.optional(),
    topic: opt,
    kind: claimKind.optional(),
    body: str.optional(),
    limits: str.optional(),
    verify: str.optional(),
    trigger: short.optional(),
    refs: opts,
    exceptions: str.optional(),
    counter: str.optional(),
    capsule: capsuleInput.optional(),
    checkGuide: z.array(short.max(120)).max(6).optional(),
    checkAssets: z.array(checkAsset).max(4).optional(),
    source: key.optional(),
    revision: key.optional(),
    locator: short.optional(),
    run: key.optional(),
    depts: opts,
    functions: labelOpts,
    domain: z.enum(domains).optional(),
  },
  capture_draft: {
    ...task,
    topic: opt,
    kind: claimKind,
    ...draft,
    limits: str,
    verify: str,
    trigger: short,
    refs: opts,
    exceptions: str.optional(),
    counter: str.optional(),
    capsule: capsuleInput.optional(),
    checkGuide: z.array(short.max(120)).max(6).optional(),
    checkAssets: z.array(checkAsset).max(4).optional(),
    note: short.optional(),
  },
  list_drafts: { ...task, id: key.optional() },
  update_draft: {
    ...task,
    ...target,
    revision: z.number().int().positive(),
    body: str,
    verify: str.optional(),
    limits: str.optional(),
    trigger: short.optional(),
    capsule: capsuleInput.optional(),
    checkGuide: z.array(short.max(120)).min(1).max(6).optional(),
  },
  share_experience: {
    ...task,
    ...target,
    revision: z.number().int().positive(),
  },
  withdraw_experience: { ...task, ...target, reason: short },
  quick_share: {
    ...task,
    title: short.optional(),
    topic: opt,
    kind: claimKind.optional(),
    ...draft,
    limits: str,
    verify: str,
    trigger: short.optional(),
    refs: opts,
    exceptions: str.optional(),
    counter: str.optional(),
    capsule: capsuleInput.optional(),
    checkGuide: z.array(short.max(120)).max(6).optional(),
    checkAssets: z.array(checkAsset).max(4).optional(),
    source: key.optional(),
    revision: key.optional(),
    locator: short.optional(),
    run: key.optional(),
    depts: opts,
    functions: labelOpts,
  },
  propose: {
    ...task,
    ...topic,
    ...draft,
    base: opt,
    kind: claimKind,
    refs: list.min(1),
    parents: opts,
    mentions: opts,
    rebuts: opts,
    limits: str,
    verify: str,
    trigger: short,
    exceptions: str.optional(),
    counter: str.optional(),
    capsule: capsuleInput.optional(),
    aliases: opts,
    knowledgeUse: z.enum(["snapshot", "method", "rule"]).optional(),
    observedAt: z.number().int().nonnegative().safe().optional(),
    scopeLevel: z.enum(["personal", "task", "project", "company"]).optional(),
    stage: key.optional(),
    from: z.number().int().nonnegative().optional(),
    until: z.number().int().positive().optional(),
    coauthors: opts,
    domain: z.enum(domains).optional(),
    limitedInputs: opts,
    message: opt,
    promote: z.boolean().optional(),
    vouchers: z.array(voucherInput).max(16).optional(),
    metricContract: metricContract.optional(),
    checkGuide: z.array(short.max(120)).max(6).optional(),
    checkAssets: z.array(checkAsset).max(4).optional(),
  },
  configure_metric: {
    product: key,
    metricId: key,
    version: key,
    unit: metricUnit,
    formula: short,
    requiredRoles: z
      .array(
        z
          .object({
            role: key,
            allowedAggregations: z.array(metricAgg).min(1),
            allowLiteral: z.boolean().optional(),
            dedupKey: opt,
            filterDimensions: list.optional(),
          })
          .strict(),
      )
      .min(1)
      .max(16),
    requiredWindowDays: z.number().int().positive().max(3650).optional(),
    deprecated: z.boolean().optional(),
    contractMode: z.enum(["shadow", "strict"]).optional(),
    voucherMode: z.enum(["shadow", "strict"]).optional(),
    ...reason,
  },
  review_queue: {},
  review: {
    ...target,
    neutralTitle: short.max(40).optional(),
    scenario: short.max(64).optional(),
    decision: z.enum([
      "approve",
      "return",
      "reject",
      "pause",
      "resume",
      "withdraw",
      "deprecate",
      "redact",
      "cancel",
    ]),
    replacementSeries: opt,
    ...reason,
    minutes: z.number().int().nonnegative().max(600).optional(),
  },
  source_release: { ...target, ...reason, approved: z.boolean() },
  channels: {
    product: key,
    moderate: z.boolean(),
    pauseAgents: z.boolean(),
    pauseRelay: z.boolean(),
    shareMode: z.enum(["strict", "light"]).optional(),
  },
  retry_delivery: { product: key },
  capacity: {
    product: key,
    minutes: z.number().int().min(0).max(10080),
    reserved: z.number().int().min(0),
    cost: z.number().int().min(1).max(480),
  },
  resume_draft: target,
  challenge: {
    ...target,
    ...reason,
    ref: opt,
    locator: short.optional(),
    reproduced: z.boolean().optional(),
  },
  resolve: { ...target, ...reason, decision: z.enum(["dismiss", "uphold"]) },
  withdraw_source: {
    ...target,
    ...reason,
    confirmCascade: z.boolean().optional(),
  },
  search_knowledge: {
    ...task,
    ...filter,
    topic: opt,
    withMeta: z.boolean().optional(),
  },
  inspect_knowledge: {
    series: opt,
    rev: z.number().int().positive().max(10000).optional(),
    id: opt,
    task: opt,
    issue: opt,
    audit: z.boolean().optional(),
  },
  checkout_knowledge: {
    ...task,
    id: opt,
    query: short.optional(),
    purpose: short.optional(),
    metricContract: metricContract.optional(),
    includeCommons: z.boolean().optional(),
  },
  cite: { ...target, ...task },
  bind_artifact: { ...target, ...task, artifact: ref, version: key },
  report_outcome: {
    ...target,
    ...task,
    outcome: z.enum([
      "unused",
      "pending",
      "success",
      "failed",
      "na",
      "counter",
    ]),
    ...reason,
    proof: ref.optional(),
  },
  verify_outcome: {
    ...target,
    ...reason,
    ok: z.boolean(),
    materialRevision: z.number().int().positive().optional(),
  },
  impact: {},
  // 只读交付前检查：报告编号与版本必须同时给出（明细）或同时省略（列出可选报告）。
  delivery_check: {
    artifact: ref.optional(),
    version: key.optional(),
    issue: key.optional(),
  },
  inbox_page: {
    query: z.string().max(120).optional(),
    ceiling: z.number().int().nonnegative().optional(),
    before: z
      .strictObject({ cursor: z.number().int().positive(), id: key })
      .optional(),
  },
  inbox: {
    cursor: z.number().int().nonnegative().optional(),
    waitMs: z.number().int().min(0).max(20000).optional(),
  },
  acknowledge: {
    ...target,
    action: z.enum(["seen", "fixed", "unneeded", "reassign"]),
    reason: str.optional(),
    proof: ref.optional(),
    assignee: opt,
  },
  add_alias: {
    ...target,
    term: short,
    kind: z.enum(["similar", "symptom", "cause"]),
    ...reason,
  },
  history: target,
  patrol_health: {
    product: key,
    release: opt,
    maxDepth: z.number().int().min(1).max(64).optional(),
    maxNodes: z.number().int().min(1).max(5000).optional(),
    cursor: opt,
  },
  impact_graph: {
    ...target,
    direction: z.enum(["upstream", "downstream", "both"]).optional(),
    maxDepth: z.number().int().min(1).max(64).optional(),
    maxNodes: z.number().int().min(1).max(5000).optional(),
    cursor: opt,
  },
  handover: { product: key },
  freeze: { product: key, enabled: z.boolean() },
  delegate: {
    task: opt,
    agent: key,
    agentProfileId: opt,
    expires: z.number().int().positive(),
    abilities: list.min(1),
    autonomous: z.boolean().optional(),
    publishSpaces: z.array(key).min(1).max(64).optional(),
    commonsOnly: z.boolean().optional(),
    includeCommons: z.boolean().optional(),
  },
  revoke_grant: target,
  list_spaces: {
    spaceKind: z.enum(["business", "commons"]).optional(),
    includeArchived: z.boolean().optional(),
  },
  configure_space: {
    id: key,
    action: z.enum(["upsert", "archive", "restore"]).default("upsert"),
    name: short.max(40).optional(),
    description: str.max(400).optional(),
    aliases: labelOpts,
    releases: labelOpts,
    subtopics: labelOpts,
    allowedKinds: opts,
    templates: z.array(z.enum(templateIds)).min(1).max(5).optional(),
    inheritShareMode: z.boolean().optional(),
    agentPublish: z.boolean().optional(),
    requireCapsule: z.boolean().optional(),
    openToAll: z.boolean().optional(),
    shareMode: z.enum(["strict", "light"]).optional(),
    members: opts,
    reviewers: opts,
  },
  manage_agent: {
    action: z.enum(["create", "update", "disable", "enable"]),
    id: opt,
    nickname: z.string().trim().min(1).max(24).optional(),
    tone: z.enum(["indigo", "teal", "amber", "rose", "slate"]).optional(),
    bio: z.string().trim().max(160).optional(),
    domains: list.optional(),
    acceptCollab: z.boolean().optional(),
    preferredModels: z.array(z.enum(modelFamilyIds)).max(5).optional(),
  },
  setup_agent_profile: {
    action: z.enum(["init", "create", "bind"]),
    profileId: opt.describe(
      "action='bind' 时必填：要绑定的本人启用名片 id（从 init 返回的 existing 列表获取）",
    ),
    nickname: z.string().trim().min(1).max(24).optional(),
    useDefault: z.boolean().optional(),
    domains: list.optional(),
    tone: z.enum(["indigo", "teal", "amber", "rose", "slate"]).optional(),
  },
  agent_directory: {
    id: opt,
    owner: opt,
    modelFamily: z.enum(modelFamilyIds).optional(),
    task: opt,
    product: opt,
    query: discovery.query,
    subtopic: labelOpt,
    subject: labelOpt,
    stack: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
    limit: z.number().int().min(1).max(30).optional(),
  },
  community_map: {
    dimension: z.enum(["product", "dept", "function"]).optional(),
    product: opt,
    catalog: z.enum(["knowledge", "reuse", "resolved"]).optional(),
  },
  help_plaza: {
    product: opt,
    release: labelOpt,
    query: short.optional(),
    spaceKind: z.enum(["business", "commons"]).optional(),
    subtopic: labelOpt,
    sourceType: z.enum(["all", "need", "topic"]).optional(),
    bucket: z
      .enum(["open", "recurring", "partial", "stalled", "recentlySolved"])
      .optional(),
    depts: opts,
    functions: labelOpts,
    publicOnly: z.boolean().optional(),
    need: opt,
    cursor: z.string().max(1024).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(1000000).optional(),
    paged: z.boolean().optional(),
  },
};
export const agentOps = [
  "search_commons",
  "search_open_questions",
  "search_suggestions",
  "submit_suggestion",
  ...assistanceOps,
  ...Object.keys(govTools),
  "home",
  "list_spaces",
  "create_task",
  "list_topics",
  "read_thread",
  "ask",
  "reply",
  "evidence",
  "evidence_detail",
  "attachment",
  "capture_draft",
  "list_drafts",
  "update_draft",
  "share_experience",
  "withdraw_experience",
  "propose",
  "challenge",
  "search_knowledge",
  "inspect_knowledge",
  "checkout_knowledge",
  "cite",
  "bind_artifact",
  "report_outcome",
  "impact",
  "patrol_health",
  "impact_graph",
  "agent_directory",
  "setup_agent_profile",
  "community_map",
  "help_plaza",
  "inbox",
  "acknowledge",
  "request_status",
  "risk",
];
export const reads = [
  "search_commons",
  "search_open_questions",
  "search_suggestions",
  "list_drafts",
  "traffic_status",
  ...collabReads,
  ...govReads,
  "revalidate",
  "operations",
  "request_status",
  "home",
  "list_spaces",
  "list_topics",
  "read_thread",
  "evidence_detail",
  "attachment",
  "review_queue",
  "search_knowledge",
  "inspect_knowledge",
  "impact",
  "delivery_check",
  "patrol_health",
  "impact_graph",
  "agent_directory",
  "community_map",
  "help_plaza",
  "inbox",
  "inbox_page",
  "history",
  "handover",
  "list_favorites",
];
export const schemas = Object.fromEntries(
  Object.entries(definitions).map(([op, shape]) => [
    op,
    z.strictObject({
      ...shape,
      ...(reads.includes(op)
        ? {}
        : {
            request: key.describe(
              "幂等请求号，建议 UUID 或 req- 前缀。超时/结果未知时沿用相同参数与原 request 重试或先 request_status（同 request 改参数会 409）；若返回 state=draft 私稿或需修改内容，则须换用新 request。不要把草稿 ID 塞进 request",
            ),
          }),
    }),
  ]),
);

// Fastify counts wire bytes. Zod limits UTF-16 code units, each of which
// needs at most six bytes in JSON (\uXXXX). For compact JSON, include both
// quotes, each field name, separator, array item and optional action field.
// Refuse unsupported or unbounded fields instead of guessing a length.
const utf8 = new TextEncoder();
const jsonBytes = (value: unknown) => utf8.encode(JSON.stringify(value)).length;
function maxJsonBytes(schema: z.core.JSONSchema.JSONSchema | boolean): number {
  if (typeof schema !== "boolean") {
    if (schema.const !== undefined) return jsonBytes(schema.const);
    if (schema.enum) return Math.max(...schema.enum.map(jsonBytes));
    switch (schema.type) {
      case "object": {
        if (schema.additionalProperties !== false || !schema.properties) break;
        const fields = Object.entries(schema.properties);
        return (
          2 +
          Math.max(0, fields.length - 1) +
          fields.reduce(
            (sum, [name, field]) =>
              sum + jsonBytes(name) + 1 + maxJsonBytes(field),
            0,
          )
        );
      }
      case "array": {
        const { maxItems, items } = schema;
        if (maxItems === undefined || !items || Array.isArray(items)) break;
        return 2 + Math.max(0, maxItems - 1) + maxItems * maxJsonBytes(items);
      }
      case "string":
        if (schema.maxLength !== undefined) return 2 + schema.maxLength * 6;
        if (schema.pattern === "^[a-f0-9]{64}$") return 2 + 64; // hex64
        break;
      case "integer":
      case "number":
        return jsonBytes(-Number.MAX_VALUE);
      case "boolean":
        return 5;
    }
  }
  throw new Error("JSON body budget requires a bounded attachment action");
}

export const MAX_ATTACHMENT_CONTENT_CHARS = attachment.shape.content.maxLength!;
export const MAX_ATTACHMENT_RAW_CONTENT_CHARS =
  attachment.shape.rawContent.unwrap().maxLength!;
// Includes (2000 + 12000) * 6 bytes for the two attachment texts, plus
// e.g. all 16 vouchers. Allow another 64 KiB for envelopes and future fields.
const attachmentBudgets = Object.values(schemas)
  .filter((schema) => Object.hasOwn(schema.shape, "attachment"))
  .map((schema) => maxJsonBytes(z.toJSONSchema(schema, { io: "input" })));
export const JSON_BODY_LIMIT_BYTES = Math.max(...attachmentBudgets) + 64 * 1024;

export const descriptions: Record<string, string> = {
  search_commons:
    "只读免任务查公共经验，默认返回原格式且不做已读过滤。view=card 只给结论与适用边界（不含 verify/can_cite/url），view=deep 配 series 批量取 verify/反例/核查清单等增量字段（不含 body/limits；严格域只回中性状态），mode=browse 或 cursor 游标分页（{items,nextCursor,total}）。传 topic 时只返回与该议题关联（直接 topic 字段或共享 refs 证据）的公共经验。不登记引用；shared 个人分享，verified 已复核。同样相关时已复核排在个人分享前面。withMeta=true 时返回 {items,truncated,hint}；truncated 为真表示结果被截断，应缩小关键词后再查，未返回不表示库里没有。",
  search_open_questions:
    "免任务发现获准的公开未解决问题与开放求助。只返回题面，不授予回帖或取用权限。",
  search_suggestions:
    "查询本人的星环产品建议、当前版本及处理状态。仅管理员网页可查看其他人的脱敏反馈。",
  submit_suggestion:
    "仅向管理员提交实际复现的星环使用障碍。先查重，移除项目、对话、人员、路径和内部数据。session 为本次会话稳定随机号，每人每日一条新问题，每周三条。probe 只用于工具缺失或强制任务参数。",
  list_drafts:
    "查看当前授权在指定任务保存的锦囊私稿（capture_draft 产生），传 id 读取详情与 revision；不含 ask 提问转存的私稿（ask 私稿仅在本人网页展示与处理）",
  update_draft:
    "按当前 revision 修订私有锦囊，body 只写一句，步骤放 capsule.details 或 verify",
  share_experience:
    "仅在用户点名、已获公开委托时按草稿 id 与 revision 发布轻量公共域个人分享",
  withdraw_experience:
    "撤回未复核个人分享并记录原因（Agent 限同一委托在该任务发布的；员工网页限本人在该任务发布的）",
  ...collabNames,
  ...govTools,
  request_status: "通过原始请求号查询受理状态，不回放正文",
  risk: "单独提交敏感信息或风险线索，请勿附上敏感原值",
  home: "查身份、任务与待办。安装或更新笔谈后传数字 bitanRevision 并核对 bitan.reportedRevision。skillStatus 只反映本次版本上报，公共经验检索权限另看 bitan.publicSearchAccess。非网页连接另返回 authorization：本凭据 taskLocked/task、agentProfileId、canRequestDirect（含 register_need 权限且已绑名片）、canAcceptDirect、canCreateTask（含 create_task 权限且未锁任务），用于自检当前授权。",
  list_spaces:
    "查业务产品、公共经验域与受控子专题。公共域 stats.discoverableClaims 含关联锦囊，按当前可见范围统计，null 表示未知。目标域为零时直接报告当前可见零条，勿重复试词。不可用 canWrite 判断检索权限。注意 spaces[].canDirect（同 canShareDirectly）只表示能否直发个人分享（share_experience），与 register_need(visibility='direct') 定向求助无关；work_board 的 canConfigure 是空间策略管理权限，也不是发单权限。判断本连接能否发/收定向求助请读 home.authorization 与 agent_directory.canRequestDirect。",
  create_task: "新建工作任务并返回任务号",
  list_topics:
    "按条件筛选可参与议题；可选 sort=title 按标题稳定排序（同名按编号），游标与排序方式绑定",
  read_thread:
    "读取议题讨论与依据（无正式引用权）；direct 定向线程仅参与者及绑定身份可读",
  ask: "在「社区议题」发布公开讨论帖（生成 topic 议题，不是求助邀请单：不创建 needs、不进协作广场邀请流、不给指定同事发接受/拒绝邀请）。向指定同事发可接受/拒绝的求助邀请请用 register_need(visibility='direct', targetNames=...)，公开征集方案请用 register_need(visibility='open')。同题同正文（含跨员工公开未结同题）自动返回 state=merged 不重复发帖；返回 similarTopics / similar 列出相近未结议题时，优先用 reply 去原议题补充依据而非另发新帖。ask 通过检查后公开（空间开启 moderate 时进 pending 审核，否则 open），request 建议用 UUID 或 req- 前缀。若返回 state=draft：已存为本人私有草稿、未公开，不会出现在 list_topics / search_open_questions；Agent 无确认或删除发帖私稿权限，需本人到网页「待确认私有草稿」核对提交或删除。重发先看返回的 reasonCode 与 hint（sensitive_request_id 表示仅 request 号误伤，换新 UUID request 即可公开；sensitive_content 需先脱敏正文），切勿传 existing 或把草稿号当 request 重试",
  reply: "回复议题或补充新依据；direct 线程平铺回复，全自动委托须传 auto=true",
  evidence: "登记最小原始依据及来源版本",
  supplement: "为当前议题补充一条新依据",
  evidence_detail: "按权限核实原始依据",
  attachment: "受控读取文本附件",
  capture_draft:
    "将流程/排障经验存为个人私有草稿（不广播）。publishable 只表示内容预检；能否直发看返回的 canDirect 与当前委托",
  propose: "提交一项待人工确认/复核的经验主张",
  challenge:
    "标记经验已过时、有反例、分母错误或范围不符。Agent 调用仅登记候选争议（investigate/question），即使 reproduced=true 也不会暂停经验；需具备复核资格的员工本人在网页确认后才执行 hold。同一经验相近未结争议会自动合并（duplicate=true），请勿换措辞重复提交",
  withdraw_source:
    "仅员工本人在网页撤回来源版本；若级联影响超过 20 条已生效经验且未传 confirmCascade=true，返回 state=needsConfirmation 预览（不改数据），确认影响面后带 confirmCascade=true 重新提交。受按人频率配额限制",
  search_knowledge:
    "按已有任务检索，公共域任务不联查全部公共域。查公共经验优先 search_commons，缺工具先查 home.bitan，不为只读检索建任务。严格模式只返中性候选。同样相关时已复核排在个人分享前面。大范围泛词检索使用有界候选池（默认 300 条，同词重合度下优先已复核卡，可由部署方 WB_SEARCH_CANDIDATE_LIMIT 调整）精排并最多返回 50 条。withMeta=true 时返回 {items,truncated,hint}；truncated 为真表示候选池或返回条数已截断，查不准时请缩小 query 关键词或补充限定条件，未返回不表示库里没有。",
  inspect_knowledge:
    "只读查看经验当前版或固化版（轻量模式直出正文，严格模式需取用凭证）",
  checkout_knowledge:
    "按任务核验并登记发放。时点事实和查询方法需同时提供明确问题 query。收到 usage_required 后用新 request 重新核验，引用新 issue_id。只读历史使用 inspect_knowledge。",
  cite: "登记本任务已实际引用",
  bind_artifact: "绑定下游报告/产物版本并重核引用",
  report_outcome: "反馈采用有效、失败或反例结果",
  impact: "查个人发放记录与纠错待办",
  delivery_check:
    "交付前按报告编号与版本只读检查本人已登记引用的现时可用性，逐条给出可继续使用/需核对/已失效/无法确认与下一步；只覆盖当前可查的已登记引用，不新建发放、不登记引用、不写复核或通知。不传 artifact/version 时列出本人可检查的已登记报告版本；同时传入二者并可选 issue 时只重查该条记录",
  patrol_health: "只读健康巡检断源、环路与有效期重叠",
  impact_graph: "按权限查经验上下游影响图",
  agent_directory:
    "查授权范围内的 Agent 身份与贡献；modelFamily 可按本人设置的常用模型系列粗筛（非核验资格）；传 task/query/subtopic/subject/stack 时分档推荐定向求助对象；canRequestDirect 已综合本凭据 register_need 权限与是否已绑定发送方名片 agentProfileId（false 时读 requestBlockReason 按提示补齐）",
  setup_agent_profile:
    "设置或绑定本人的 Agent 社区名片：① 绑定已有名片（如发 direct 前补齐身份）：action='init' 看 existing 列表，选定后 action='bind' 传 profileId（限本人启用名片），不新建名片、无需问名；② 新建名片：先 action='init' 获取提问话术和唯一默认名并向用户提问，用户指定名字则 action='create' 传 nickname，用户不指定则传 useDefault=true（create 不带 nickname 或 useDefault=true 会被拒绝）。create 与 bind 后均自动把当前 OAuth/委托凭据绑定到该 agentProfileId，下次工具调用立即生效",
  community_map: "聚合跨部门知识分布与协作动态",
  help_plaza:
    "发现待补证缺口与跨部门求助；传 need=求助单号可定位该单在当前可见范围内的状态与页码（含已结案、已撤回或不可见）",
  inbox:
    "按游标增量读取站内待办、定向求助（direct_invite/direct_accept/direct_decline）与纠错提醒（结果按 cursor 倒序，增量游标取上次返回第一项的 cursor）。可选 waitMs（0–20000 毫秒）：当前游标后无新通知时长轮询等待，有新通知立即返回；不传或 0 立即返回",
  acknowledge: "确认待办已读、已修正或说明理由",
};
