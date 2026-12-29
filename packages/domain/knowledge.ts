import { sourceWithdrawn, sourceKey } from "./source-key.ts";
import { isOpenCommons } from "./commons.ts";
import {
  type State,
  type Obj,
  type Ctx,
  type Item,
  check,
  need,
  values,
  sees,
  dict,
  unique,
  put,
  canonical,
  hash,
  id,
  get,
  stamp,
  sensitive,
  reasonsOverlap,
  human,
} from "./model.ts";
import type {
  DeliveryCheck,
  DeliveryCheckItem,
} from "../contracts/responses.ts";
import { independentUse } from "./reuse.ts";
import {
  liveObservation,
  requiresCurrent,
  requireUsage,
  restrictedUse,
  usageProof,
  usageRequiredHint,
  USAGE_VERSION,
  validUsage,
} from "./answer-scope.ts";
import { assess } from "./fit.ts";
import { clean, compileQuery, queryFitsContext } from "./chinese.ts";
import {
  evaluateMetricContract,
  type ContractCheckResult,
  type MetricContractInput,
} from "./metrics.ts";
import {
  SAFE_COMMONS_KINDS,
  commonsReleaseFits,
  commonsSpaceIdsForMember,
  isCommons,
  memberCanReviewSpace,
  spaceKindOf,
} from "./commons.ts";
import { isLightShare } from "./share-mode.ts";
export { rank } from "./chinese.ts";
export const contains = (a: string[], b: string[]) =>
  !b?.length || b.some((x) => a?.includes(x));
export const matches = (r: Item, f: Obj) =>
  contains([r.product], f.products) &&
  contains([r.release], f.releases) &&
  contains(r.depts, f.depts) &&
  contains(r.functions, f.functions) &&
  (!f.kinds?.length || !r.kind || f.kinds.includes(r.kind)) &&
  (!f.subtopic ||
    r.subtopic === f.subtopic ||
    r.capsule?.subtopic === f.subtopic);

export type BlindChecker = (x: Item | undefined) => boolean;
export function blindExclusions(s: State, c: Ctx) {
  const ids = new Set<string>(),
    series = new Set<string>(),
    topics = new Set<string>();
  const baseTopics = new Set<string>();
  const excluded = { ids, series, topics, baseTopics };
  if (!c.uid) return excluded;
  const important = new Set<string>(),
    answered = new Set<string>();
  for (const inv of values(s.invites)) {
    if (inv.answered) answered.add(inv.topic);
    else if (inv.owner === c.uid && s.topics[inv.topic]?.important)
      important.add(inv.topic);
  }
  for (const topic of important) {
    if (answered.has(topic)) continue;
    topics.add(topic);
    baseTopics.add(topic);
  }
  const block = (claim: Item) => {
    ids.add(claim.id);
    if (claim.base) ids.add(claim.base);
    if (claim.series) series.add(claim.series);
    if (claim.topic) topics.add(claim.topic);
  };
  if (important.size)
    for (const cl of values(s.claims))
      if (cl.state === "pending" && important.has(cl.topic)) block(cl);
  for (const lease of values(s.leases)) {
    if (
      lease.owner !== c.uid ||
      lease.state !== "taken" ||
      lease.until <= c.now ||
      s.opinions[lease.id]
    )
      continue;
    const p = s.packets[lease.packet];
    if (
      !p ||
      ["replaced", "closed", "disputed"].includes(p.state) ||
      p.deadline <= c.now
    )
      continue;
    const pc = s.claims[p.claim];
    if (pc) block(pc);
  }
  return excluded;
}
export function createBlindChecker(s: State, c: Ctx): BlindChecker {
  const { ids, series, topics, baseTopics } = blindExclusions(s, c);
  if (!ids.size && !topics.size) return () => false;
  return (x) =>
    !!x &&
    (ids.has(x.id) ||
      series.has(x.series) ||
      topics.has(x.topic) ||
      (!!x.base && baseTopics.has(s.claims[x.base]?.topic)));
}
export function isBlindIsolated(
  s: State,
  c: Ctx,
  x: Item | undefined,
  checker?: BlindChecker,
): boolean {
  return (checker ?? createBlindChecker(s, c))(x);
}
// 保持旧版逐字匹配判据用于一键取用资格。召回扩展永远不能给一个原本不匹配的查询签发正文。
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
export function literalEligibility(query: string | undefined, texts: string[]) {
  if (!query) return 1;
  const q = clean(query);
  const t = texts.map(clean);
  if (t.includes(q)) return 100;
  if (t.some((x) => x.includes(q))) return 60;
  if (t.some((x) => x.length >= 3 && q.includes(x))) return 30;
  const parts = Array.from(segmenter.segment(q)).filter(
    (i) => i.isWordLike && i.segment.length > 1,
  );
  return parts.length &&
    parts.every((w) => t.some((x) => x.includes(w.segment)))
    ? 12
    : 0;
}
export function readable(c: Ctx, e: Item) {
  return (
    !!e &&
    sees(c, e) &&
    e.access !== false &&
    !e.unreachable &&
    (!c.external || (!e.restricted && !sensitive(e.body || "")))
  );
}
export function pathAccess(
  s: State,
  c: Ctx,
  x: Item,
  seen = new Set<string>(),
): boolean {
  if (!x || !sees(c, x) || (x.restricted && c.external)) return false;
  if (seen.has(x.id)) return true;
  if (seen.size > 300) return false;
  seen.add(x.id);
  if (!x.refs.every((r: string) => readable(c, s.evidence[r]))) return false;
  return [...x.parents, ...x.mentions, ...x.rebuts].every(
    (k: string) => !!s.claims[k] && pathAccess(s, c, s.claims[k], seen),
  );
}
export function sourceLive(s: State, e: Item | undefined) {
  const seen = new Set<string>();
  while (e) {
    if (
      seen.has(e.id) ||
      !e.live ||
      !e.root ||
      sourceWithdrawn(s.policies.system, e.source, e.revision)
    )
      return false;
    seen.add(e.id);
    if (!e.origin) return true;
    e = s.evidence[e.origin];
  }
  return false;
}
// 同一原件可以有多个定位。沿转载关系向下停止，不能反向误伤原件或兄弟转载。
function liveWithdrawalIds(s: State, source: string, revision: string) {
  const removed = new Set<string>();
  const children = new Map<string, string[]>();
  for (const e of values(s.evidence)) {
    if (e.source === source && e.revision === revision) removed.add(e.id);
    if (e.origin) {
      if (!children.has(e.origin)) children.set(e.origin, []);
      children.get(e.origin)!.push(e.id);
    }
  }
  // Set 迭代会访问新增的后代并自动去重。先走完所有路径，再排除已下线节点。
  for (const key of removed)
    for (const child of children.get(key) ?? []) removed.add(child);
  return Array.from(removed).filter((k) => s.evidence[k].live);
}
export function withdrawEvidence(
  s: State,
  now: number,
  source: string,
  revision: string,
  reason: string,
) {
  (s.policies.system.sourceTombstones ??= {})[sourceKey(source, revision)] =
    now;
  const live = liveWithdrawalIds(s, source, revision);
  for (const key of live) {
    const r = s.evidence[key];
    r.live = false;
    r.withdrawn = now;
  }
  if (live.length) invalidate(s, { now }, live[0], reason, live);
}
export function previewWithdraw(s: State, source: string, revision: string) {
  const live = liveWithdrawalIds(s, source, revision);
  const ids = walk(s, live);
  let affectedClaims = 0;
  for (const x of values(s.claims))
    if (ids.has(x.id) && x.state === "active") affectedClaims++;
  return { affectedEvidence: live.length, affectedClaims };
}
export const scopeFields = [
  "product",
  "release",
  "channel",
  "metric",
  "cohort",
] as const;
export function fit(x: Obj, t: Obj, s?: State) {
  const commonsItem = s ? isCommons(s, x.product) : x.spaceKind === "commons";
  for (const k of scopeFields) {
    if (!x[k] || x[k] === "*") continue;
    if (k === "release" && commonsItem) {
      if (commonsReleaseFits(x.release, t.release)) continue;
      if (!t.release || t.release === "未知") return "missing";
      return "outside";
    }
    if (!t[k] || t[k] === "未知") return "missing";
    if (x[k] !== t[k]) return "outside";
  }
  return "ok";
}
export function decision(
  s: State,
  c: Ctx,
  x: Item,
  t: Item,
  seen = new Set<string>(),
  opts: {
    allowCommons?: boolean;
    blind?: BlindChecker;
    holdDisputes?: Set<string>;
    rootChecked?: boolean;
    // Writers needing detailed diagnostics evaluate the root gate with the request contract.
    detailedMetricGate?: boolean;
  } = {},
): string {
  if (!x || seen.has(x.id) || seen.size >= 128) return "broken";
  const blind = opts.blind ?? createBlindChecker(s, c);
  const opts2 = opts.blind ? opts : { ...opts, blind };
  const clone = new Set(seen);
  clone.add(x.id);
  if (
    !(opts.rootChecked && seen.size === 0) &&
    (!pathAccess(s, c, x) || blind(x))
  )
    return "hidden";
  if (
    x.promote &&
    (!x.shareFrom?.length ||
      !x.shareFrom.every((u: string) => x.shareDecisions?.[u]?.approved))
  )
    return "stopped";
  if (
    x.limitedInputs?.length ||
    !x.reviewedBy ||
    x.state !== "active" ||
    (x.from ?? 0) > c.now ||
    (x.until ?? Infinity) <= c.now ||
    s.policies[x.product]?.frozen
  )
    return "stopped";
  const crossCommonsOk =
    opts.allowCommons === true &&
    isCommons(s, x.product) &&
    !isCommons(s, t.product) &&
    !x.restricted &&
    (SAFE_COMMONS_KINDS as readonly string[]).includes(x.kind);
  if (x.knowledgeUse === "rule") {
    if (x.scopeLevel === "personal" && t.owner !== x.owner) return "outside";
    if (x.scopeLevel === "task" && t.id !== x.task) return "outside";
    if (
      ["project", "company"].includes(x.scopeLevel) &&
      (!x.stage || !t.stage || t.stage === "未知")
    )
      return "missing";
    if (x.stage && x.stage !== t.stage) return "outside";
    if (x.scopeLevel !== "company" && x.product !== t.product) return "outside";
  }
  const match = crossCommonsOk ? "ok" : fit(x, t, s);
  if (match !== "ok") return match;
  if (
    !x.refs.length ||
    x.refs.some(
      (r: string) =>
        !sourceLive(s, s.evidence[r]) ||
        s.evidence[r]?.voucherStatus === "mismatch",
    ) ||
    x.voucherStatus === "mismatch"
  )
    return "stopped";
  if (
    opts2.holdDisputes
      ? opts2.holdDisputes.has(x.id)
      : values(s.disputes).some((d) => d.claim === x.id && d.state === "hold")
  )
    return "stopped";
  if (
    x.parents.some(
      (p: string) => decision(s, c, s.claims[p], t, clone, opts2) !== "ok",
    )
  )
    return "broken";
  if (
    (seen.size || !opts.detailedMetricGate) &&
    claimMetricGate(s, c, x).blocked
  )
    return "contract_conflict";
  return "ok";
}
export function entityMatch(s: State, query: string | undefined, x: Item) {
  if (!query) return false;
  const product = s.policies[x.product];
  return [
    x.id,
    x.series,
    x.topic,
    x.release,
    x.product,
    product?.name,
    ...(product?.aliases || []),
  ].some((key) => key && clean(key) === clean(query));
}
export const unresolved = (s: State, claim: string) =>
  values(s.disputes).some(
    (d) => d.claim === claim && !["dismiss", "uphold"].includes(d.state),
  );
// 复用有效性：由原取用凭证的跨域标记判断公共经验能否在业务任务中按有效复用计入。
// 引用与纠错看板与协作指标共用同一判据，双方各自保留原有的用户、产品和时间范围过滤。
export function reuseDecision(s: State, c: Ctx, r: Item) {
  const x = s.claims[r.claim],
    t = s.tasks[r.task];
  if (!x || !t || !validUsage(x, t, r, c.now)) return "stopped";
  const status = decision(s, c, x, t, new Set(), {
    allowCommons: r.crossCommons === true,
  });
  return status === "ok" &&
    r.requestContract &&
    metricGate(s, c, x, {
      stage: "current",
      target: r.id,
      audit: false,
      request: r.requestContract,
    }).blocked
    ? "contract_conflict"
    : status;
}
export function effectiveReuse(s: State, c: Ctx, r: Item) {
  return (
    !!r.verified &&
    r.outcome === "success" &&
    !!r.independent &&
    independentUse(s.claims[r.claim], r) &&
    !unresolved(s, r.claim) &&
    reuseDecision(s, c, r) === "ok"
  );
}
export function disputeIndex(s: State) {
  const open = new Set<string>(),
    hold = new Set<string>();
  for (const d of values(s.disputes)) {
    if (!["dismiss", "uphold"].includes(d.state)) open.add(d.claim);
    if (d.state === "hold") hold.add(d.claim);
  }
  return { open, hold };
}
function blockedReasonFor(
  s: State,
  c: Ctx,
  x: Item,
  status: string,
  hasHoldDispute: boolean,
): string | undefined {
  if (status === "ok") return undefined;
  if (status === "contract_conflict") return contractConflictReason;
  if (x.state === "redacted")
    return "已按合规要求擦除正文（保留追溯编号，不可引用）";
  if (x.state === "deprecated")
    return "该系列已废弃（请手动查看替代系列，不可引用）";
  if (x.state === "withdrawn") return "已撤回（不可引用）";
  if (x.state === "superseded") return "已被新版替代（不可引用）";
  if (hasHoldDispute) return "存在可复现反例争议（已暂停发放）";
  if (
    !x.refs.length ||
    x.refs.some(
      (r: string) =>
        !sourceLive(s, s.evidence[r]) ||
        s.evidence[r]?.voucherStatus === "mismatch",
    ) ||
    x.voucherStatus === "mismatch"
  )
    return "原始依据已撤回或凭证不符（已暂停发放）";
  if (x.state === "paused") return "已暂停待重核（不可引用）";
  if (s.policies[x.product]?.frozen) return "产品交接冻结期（暂停发放）";
  if ((x.until ?? Infinity) <= c.now) return "已过有效时段（需复查）";
  if ((x.from ?? 0) > c.now) return "尚未到生效时间";
  if (status === "outside") return "适用版本或范围与当前任务不符";
  if (status === "missing") return "当前任务缺少适用维度";
  if (status === "broken") return "上游依赖结论已失效或暂停";
  return "当前不可取用，请查看状态说明";
}

// 交付前检查：把本人已登记到某报告版本的发放记录逐条按现时规则复核。
// 只读、无写入；资料不可见或信息不足时不报通过，结果模板不拼接正文或标题。
export type DeliveryCheckVerdict = {
  state: "usable" | "verify" | "invalid" | "unknown";
  reason: string;
  next: string;
};
export const DELIVERY_CHECK_ITEM_LIMIT = 200;
export const DELIVERY_CHECK_REPORT_LIMIT = 50;
const deliveryVerdict = (
  state: DeliveryCheckVerdict["state"],
  reason: string,
  next: string,
): DeliveryCheckVerdict => ({ state, reason, next });
const deliveryLink = (claim: string) => {
  const m = /^(.+)@v(\d+)$/.exec(claim);
  return m
    ? "#k/" + encodeURIComponent(m[1]) + "/revisions/" + m[2]
    : "#k/" + encodeURIComponent(claim);
};
// 与 impact/acknowledge 的 canHandle 同口径：本人可见、本人可处理的纠错事项。
function deliveryCanHandle(s: State, c: Ctx, e: Item | undefined) {
  if (!e || e.owner !== c.uid || !sees(c, e)) return false;
  const issue = s.issues[e.issue];
  return (
    !!issue &&
    (!c.task || issue.task === c.task) &&
    (c.web ||
      (issue.owner === c.uid &&
        issue.client === c.client &&
        issue.agent === (c.agent ?? null)))
  );
}
// 只按结构化的报告编号与版本匹配纠错事项，不解析历史拼接目标文本。
function deliveryEffects(s: State, r: Item, artifact: string, version: string) {
  return values(s.effects)
    .filter(
      (e) =>
        e.issue === r.id &&
        e.targetDetails?.kind === "artifact" &&
        e.targetDetails.artifact === artifact &&
        e.targetDetails.version === version,
    )
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || a.id.localeCompare(b.id));
}
function deliveryBase(
  s: State,
  c: Ctx,
  x: Item,
  t: Item,
  r: Item,
  blind: BlindChecker,
): DeliveryCheckVerdict | "hidden" {
  const d = decision(s, c, x, t, new Set(), {
    allowCommons: r.crossCommons === true,
    detailedMetricGate: true,
    blind,
  });
  if (d === "hidden") return "hidden";
  if (d === "ok") {
    if (!validUsage(x, t, r, c.now))
      return deliveryVerdict(
        "verify",
        "用途、时点或取用凭证已变化，需重新核验",
        "打开固化版重新核验后再引用",
      );
    // 严格模式冲突/废弃口径阻断；影子模式仅告警，但检查也不报通过。
    const gate = metricGate(s, c, x, {
      stage: "delivery_check",
      target: r.id,
      request: r.requestContract,
      audit: false,
    });
    if (
      gate.blocked ||
      (gate.contractCheck && gate.contractCheck.status !== "consistent")
    )
      return deliveryVerdict(
        "verify",
        contractConflictReason,
        "按当前口径重新核对后再取用",
      );
    if (unresolved(s, r.claim) || x.counter)
      return deliveryVerdict(
        "verify",
        "存在未解决争议或反例，需核对",
        "核对争议与反例后再引用",
      );
    return deliveryVerdict("usable", "当前依据有效", "可继续使用，无需处理");
  }
  if (d === "missing")
    return deliveryVerdict(
      "unknown",
      "当前任务缺少适用维度",
      "补充任务维度后重查",
    );
  if (d === "outside")
    return deliveryVerdict(
      "invalid",
      "适用版本或范围与当前任务不符",
      "停止在交付中引用，按当前任务范围重新取用",
    );
  if (d === "broken")
    return deliveryVerdict(
      "invalid",
      "上游依赖结论已失效或暂停",
      "停止在交付中引用，核对上游依赖或重新取用",
    );
  if (d === "contract_conflict")
    return deliveryVerdict(
      "verify",
      contractConflictReason,
      "按当前口径重新核对后再取用",
    );
  // d === "stopped"：按与 blockedReasonFor 一致的优先级归因，无法归因时不报通过。
  const hold = values(s.disputes).some(
    (p) => p.claim === x.id && p.state === "hold",
  );
  if (x.state === "redacted")
    return deliveryVerdict(
      "invalid",
      "已按合规要求擦除正文（保留追溯编号，不可引用）",
      "停止在交付中引用，核对合规处置记录",
    );
  if (x.state === "deprecated")
    return deliveryVerdict(
      "invalid",
      "该系列已废弃（请手动查看替代系列，不可引用）",
      "停止在交付中引用，改用替代系列或重新取用",
    );
  if (x.state === "withdrawn")
    return deliveryVerdict(
      "invalid",
      "已撤回（不可引用）",
      "停止在交付中引用，重新取用当前有效版本",
    );
  if (x.state === "superseded")
    return deliveryVerdict(
      "invalid",
      "已被新版替代（不可引用）",
      "停止在交付中引用，改用新版并重新取用",
    );
  if (hold)
    return deliveryVerdict(
      "verify",
      "存在可复现反例争议（已暂停发放）",
      "跟进反例争议处理，处理完成前不要作为交付依据",
    );
  if (
    !x.refs.length ||
    x.refs.some(
      (k: string) =>
        !sourceLive(s, s.evidence[k]) ||
        s.evidence[k]?.voucherStatus === "mismatch",
    ) ||
    x.voucherStatus === "mismatch"
  )
    return deliveryVerdict(
      "invalid",
      "原始依据已撤回或凭证不符（已暂停发放）",
      "停止在交付中引用，核对原始依据或重新取用",
    );
  if (x.state === "paused")
    return deliveryVerdict(
      "verify",
      "已暂停待重核（不可引用）",
      "等待重核通过后再引用",
    );
  if (s.policies[x.product]?.frozen)
    return deliveryVerdict(
      "verify",
      "产品交接冻结期（暂停发放）",
      "交接冻结解除并重核后再引用",
    );
  if ((x.until ?? Infinity) <= c.now)
    return deliveryVerdict(
      "invalid",
      "已过有效时段（需复查）",
      "停止在交付中引用，复查有效期后重新取用",
    );
  if ((x.from ?? 0) > c.now)
    return deliveryVerdict("verify", "尚未到生效时间", "生效后重查再引用");
  if (
    x.state !== "active" ||
    !x.reviewedBy ||
    x.limitedInputs?.length ||
    x.promote
  )
    return deliveryVerdict(
      "verify",
      "尚未完成复核签认（不可引用）",
      "等待复核签认完成后再引用",
    );
  return deliveryVerdict(
    "unknown",
    "当前不可取用，请查看状态说明",
    "打开固化版核对状态后重查",
  );
}
// 逐条判定；不可见返回 null（不计数、不披露）。任何异常都按无法确认处理。
function deliveryItem(
  s: State,
  c: Ctx,
  r: Item,
  artifact: string,
  version: string,
  blind: BlindChecker,
): DeliveryCheckItem | null {
  const x = s.claims[r.claim];
  const t = s.tasks[r.task];
  if (!x || !t || !sees(c, t) || !pathAccess(s, c, x)) return null;
  let base: DeliveryCheckVerdict | "hidden";
  try {
    base = deliveryBase(s, c, x, t, r, blind);
  } catch {
    base = deliveryVerdict(
      "unknown",
      "检查时资料不足或读取异常",
      "稍后重查或打开固化版核对",
    );
  }
  if (base === "hidden") return null;
  let { state, reason, next } = base;
  const matched = deliveryEffects(s, r, artifact, version);
  const pending = matched.filter(
    (e) => !["fixed", "unneeded"].includes(e.action),
  );
  const chosen = pending[0] ?? matched[0];
  if (pending.length && state === "usable") {
    state = "verify";
    reason = "已生成纠错事项，等待处理";
    next = "跟进纠错事项处理结果后再引用";
  }
  const handleable = deliveryCanHandle(s, c, chosen);
  const item: DeliveryCheckItem = {
    issue: r.id,
    claim: r.claim,
    product: r.product,
    release: r.release,
    state,
    reason,
    next,
    link: deliveryLink(r.claim),
    correctionPending: pending.length > 0,
  };
  if (chosen && handleable)
    item.correction = {
      id: chosen.id,
      action: chosen.action,
      ...(chosen.delivery ? { delivery: chosen.delivery } : {}),
      handled: ["fixed", "unneeded"].includes(chosen.action),
      ownerName: s.people[chosen.owner]?.name || c.user.name || "责任岗位",
    };
  else if (pending.length) {
    // 由他人处理的未结纠错只给责任岗位姓名，不返回编号、举证或原因。
    const name = s.people[pending[0].owner]?.name;
    if (name) item.correctionOwnerName = name;
  }
  return item;
}
export function deliveryCheck(s: State, c: Ctx, b: Obj): DeliveryCheck {
  human(c);
  const artifact = typeof b.artifact === "string" ? b.artifact : "";
  const version = typeof b.version === "string" ? b.version : "";
  const onlyIssue = typeof b.issue === "string" ? b.issue : "";
  need(
    Boolean(artifact) === Boolean(version),
    "报告编号与版本必须同时提供或同时省略",
    400,
    "schema",
  );
  need(
    !onlyIssue || (Boolean(artifact) && Boolean(version)),
    "单条重查必须同时提供报告编号与版本",
    400,
    "schema",
  );
  const blind = createBlindChecker(s, c);
  // 只覆盖本人当前可查看、且本人登记的发放记录；按结构化字段分组，不解析拼接文本。
  const records = values(s.issues).filter(
    (r) =>
      r.owner === c.uid &&
      (!c.task || r.task === c.task) &&
      sees(c, r) &&
      Array.isArray(r.artifacts),
  );
  const inspect = (a: string, v: string, only?: string) => {
    const matched = records
      .filter((r) =>
        r.artifacts.some((x: Obj) => x.artifact === a && x.version === v),
      )
      .sort(
        (x, y) =>
          String(x.claim).localeCompare(String(y.claim)) ||
          String(x.id).localeCompare(String(y.id)),
      );
    const items: DeliveryCheckItem[] = [];
    let registered = 0;
    let truncated = false;
    if (only) {
      const one = matched.find((r) => r.id === only);
      const item = one ? deliveryItem(s, c, one, a, v, blind) : null;
      if (item) {
        items.push(item);
        registered = 1;
      }
    } else {
      for (const r of matched) {
        const item = deliveryItem(s, c, r, a, v, blind);
        if (!item) continue;
        registered += 1;
        if (items.length < DELIVERY_CHECK_ITEM_LIMIT) items.push(item);
        else truncated = true;
      }
    }
    return {
      items,
      registered,
      needsAction: items.filter((i) => i.state !== "usable").length,
      truncated,
    };
  };
  if (artifact && version) {
    const res = inspect(artifact, version, onlyIssue || undefined);
    return {
      checkedAt: c.now,
      report: { artifact, version },
      reports: [],
      registered: res.registered,
      needsAction: res.needsAction,
      allUsable:
        !res.truncated &&
        res.items.length > 0 &&
        res.items.every((i) => i.state === "usable"),
      truncated: res.truncated,
      coverage: "visible_registered_only",
      items: res.items,
    };
  }
  const groups = new Map<
    string,
    { artifact: string; version: string; at: number }
  >();
  for (const r of records)
    for (const ref of r.artifacts as Obj[]) {
      const at = Number(ref.at ?? r.at ?? 0);
      const key = JSON.stringify([ref.artifact, ref.version]);
      const prev = groups.get(key);
      groups.set(key, {
        artifact: ref.artifact,
        version: ref.version,
        at: Math.max(prev?.at ?? 0, at),
      });
    }
  const sorted = [...groups.values()].sort(
    (x, y) =>
      y.at - x.at ||
      x.artifact.localeCompare(y.artifact) ||
      x.version.localeCompare(y.version),
  );
  // 逐条复核后只列出确有可见已登记引用的报告版本；全部不可见与未登记同样不出现。
  const visible = sorted
    .map((g) => ({ ...g, ...inspect(g.artifact, g.version) }))
    .filter((g) => g.registered > 0);
  return {
    checkedAt: c.now,
    report: null,
    reports: visible.slice(0, DELIVERY_CHECK_REPORT_LIMIT).map((g) => ({
      artifact: g.artifact,
      version: g.version,
      registered: g.registered,
      needsAction: g.needsAction,
    })),
    registered: 0,
    needsAction: 0,
    allUsable: false,
    truncated: visible.length > DELIVERY_CHECK_REPORT_LIMIT,
    coverage: "visible_registered_only",
    items: [],
  };
}

// A linked domain is a discovery route only. It never authorizes checkout.
function linkedCard(s: State, c: Ctx, t: Item, x: Item) {
  return (
    !c.task &&
    t.product !== x.product &&
    x.relatedSpaces?.includes(t.product) &&
    !x.restricted &&
    !x.group &&
    !x.privateTo &&
    !x.limitedInputs?.length &&
    (SAFE_COMMONS_KINDS as readonly string[]).includes(x.kind) &&
    (x.state === "active" ||
      (x.state === "shared" &&
        isLightShare(s, t.product) &&
        isLightShare(s, x.product) &&
        !s.policies[t.product]?.moderate)) &&
    [x.product, t.product].every(
      (id) =>
        isOpenCommons(s, id) &&
        !s.policies[id].archived &&
        !s.policies[id].frozen &&
        sees(c, { product: id }),
    )
  );
}
export type SearchShared = {
  blind: BlindChecker;
  reviewedTerms: Map<string, Item[]>;
  openDisputeClaims: Set<string>;
  holdDisputeClaims: Set<string>;
  uses: Map<string, Set<string>>;
  claimsByProduct: Map<string, Item[]>;
};
export function createSearchShared(s: State, c: Ctx): SearchShared {
  const reviewedTerms = new Map<string, Item[]>();
  for (const alias of values(s.aliases)) {
    if (!reviewedTerms.has(alias.claim)) reviewedTerms.set(alias.claim, []);
    reviewedTerms.get(alias.claim)!.push(alias);
  }
  const { open: openDisputeClaims, hold: holdDisputeClaims } = disputeIndex(s);
  const uses = new Map<string, Set<string>>();
  for (const issue of values(s.issues))
    if (
      issue.verified &&
      issue.independent &&
      issue.outcome === "success" &&
      !openDisputeClaims.has(issue.claim)
    ) {
      if (!uses.has(issue.claim)) uses.set(issue.claim, new Set());
      uses.get(issue.claim)!.add(issue.task);
    }
  const claimsByProduct = new Map<string, Item[]>();
  for (const x of values(s.claims)) {
    if (!claimsByProduct.has(x.product)) claimsByProduct.set(x.product, []);
    claimsByProduct.get(x.product)!.push(x);
  }
  return {
    blind: createBlindChecker(s, c),
    reviewedTerms,
    openDisputeClaims,
    holdDisputeClaims,
    uses,
    claimsByProduct,
  };
}
export function search(
  s: State,
  c: Ctx,
  t: Item,
  input: Obj,
  onlyOk = true,
  discovery = false,
  shared?: SearchShared,
) {
  const match = compileQuery(input.query);
  const hasReleaseFilter = Boolean(input.releases?.length);
  const allowCrossCommons =
    Boolean(input.includeCommons) &&
    !isCommons(s, t.product) &&
    (!c.task || c.includeCommons === true);
  const extended =
    onlyOk &&
    (input.includeBlocked === true ||
      Boolean(input.status) ||
      hasReleaseFilter);
  const contextMemo = new Map<string, boolean>();
  const contextOk = (product: string, release?: string) => {
    const k = product + "\n" + (release ?? "");
    let v = contextMemo.get(k);
    if (v === undefined) {
      v = queryFitsContext(input.query, product, release, s.policies);
      contextMemo.set(k, v);
    }
    return v;
  };
  const contextFits = hasReleaseFilter
    ? (input.releases as string[]).some((rel) => contextOk(t.product, rel))
    : contextOk(t.product, t.release);
  if (
    !contextFits &&
    !allowCrossCommons &&
    !(onlyOk && isOpenCommons(s, t.product))
  )
    return [];
  const sh = shared ?? createSearchShared(s, c);
  const { reviewedTerms, openDisputeClaims, holdDisputeClaims, uses, blind } =
    sh;
  const sourceClaims = discovery
    ? (sh.claimsByProduct.get(t.product) ?? [])
    : values(s.claims);
  return sourceClaims
    .filter((x) => {
      const sameProduct = x.product === t.product;
      if (
        input.topic &&
        (x.topic !== input.topic || !sameProduct || fit(x, t, s) !== "ok")
      )
        return false;
      if (discovery && !sameProduct) return false;
      const light = onlyOk && isLightShare(s, x.product);
      const isSharedLive = light && x.state === "shared";
      const associated = !discovery && onlyOk && linkedCard(s, c, t, x);
      const crossCommons =
        associated ||
        (!sameProduct &&
          allowCrossCommons &&
          isCommons(s, x.product) &&
          !x.restricted &&
          (SAFE_COMMONS_KINDS as readonly string[]).includes(x.kind) &&
          contextOk(x.product, "通用"));
      if (
        (!sameProduct && !crossCommons) ||
        (sameProduct &&
          !(discovery ? contextOk(x.product, x.release) : contextFits)) ||
        !sees(c, x) ||
        !matches(associated ? { ...x, product: t.product } : x, input) ||
        !pathAccess(s, c, x) ||
        blind(x)
      )
        return false;
      if (!extended) return x.state === "active" || isSharedLive;
      if (
        (!x.reviewedBy && !isSharedLive) ||
        ["pending", "draft", "rejected"].includes(x.state)
      )
        return false;
      if (!crossCommons && !hasReleaseFilter && fit(x, t, s) !== "ok")
        return false;
      if (
        hasReleaseFilter &&
        !input.includeBlocked &&
        !input.status &&
        x.state !== "active" &&
        !isSharedLive
      )
        return false;
      return true;
    })
    .map((x) => {
      const associated = !discovery && onlyOk && linkedCard(s, c, t, x);
      const isCrossCommons =
        associated ||
        (allowCrossCommons &&
          x.product !== t.product &&
          isCommons(s, x.product));
      const lightShared =
        onlyOk && x.state === "shared" && isLightShare(s, x.product);
      const hasDispute = openDisputeClaims.has(x.id);
      const hasHoldDispute = holdDisputeClaims.has(x.id);
      let status: string;
      if (lightShared) {
        if (
          hasHoldDispute ||
          (x.from ?? 0) > c.now ||
          (x.until ?? Infinity) <= c.now ||
          s.policies[x.product]?.frozen ||
          !x.refs.length ||
          x.refs.some(
            (r: string) =>
              !sourceLive(s, s.evidence[r]) ||
              s.evidence[r]?.voucherStatus === "mismatch",
          ) ||
          x.voucherStatus === "mismatch"
        ) {
          status = "stopped";
        } else {
          status = isCrossCommons
            ? "ok"
            : fit(x, discovery ? { ...t, release: x.release } : t, s);
        }
      } else {
        status = decision(
          s,
          c,
          x,
          associated || discovery
            ? { ...t, product: x.product, release: x.release }
            : t,
          new Set(),
          {
            allowCommons: isCrossCommons,
            blind,
            holdDisputes: holdDisputeClaims,
            rootChecked: true,
          },
        );
      }
      if (lightShared && status === "ok" && claimMetricGate(s, c, x).blocked)
        status = "contract_conflict";
      const usable = status === "ok";
      const blockedReason = blockedReasonFor(s, c, x, status, hasHoldDispute);
      return {
        x,
        status,
        usable,
        hasDispute,
        hasHoldDispute,
        blockedReason,
        isCrossCommons,
      };
    })
    .filter((i) => {
      if (i.x.product !== t.product && isCommons(s, t.product) && !i.usable)
        return false;
      if (!extended) return !onlyOk || i.usable;
      if (!input.status) return true;
      if (input.status === "active" || input.status === "usable")
        return i.usable;
      if (input.status === "blocked") return !i.usable;
      if (input.status === "disputed") return i.hasDispute || i.hasHoldDispute;
      return i.x.state === input.status;
    })
    .map(({ x, status, usable, hasDispute, blockedReason, isCrossCommons }) => {
      const quality =
        Math.min(3, x.roots.length) + Math.min(3, uses.get(x.id)?.size || 0);
      if (!input.query) {
        return {
          x,
          status,
          usable,
          hasDispute,
          blockedReason,
          score: 1,
          eligible: !onlyOk,
          quality,
          reason:
            x.product !== t.product && isCommons(s, t.product)
              ? "关联锦囊，正式引用请切换至主域任务"
              : isCrossCommons
                ? "公共经验主题域通用参考"
                : "主题与任务范围匹配",
          relation: null,
        };
      }
      const terms = reviewedTerms.get(x.id) || [];
      const exact = entityMatch(s, input.query, x);
      const capsuleTerms = x.capsule
        ? [
            x.capsule.subtopic,
            x.capsule.stack,
            x.capsule.symptom,
            x.capsule.details || "",
            ...(x.capsule.deadEnds || []),
          ]
        : [];
      const fields = [
        x.body,
        x.verify,
        x.limits,
        ...x.aliases,
        ...x.functions,
        ...capsuleTerms,
      ];
      const primary = match(
        [...fields, x.release, x.neutralTitle, x.scenario, x.subtopic].filter(
          (v): v is string => !!v,
        ),
      );
      // 症状或已核别名只作为已批准版本的定位线索。搜索列表不回传命中词或原文片段。
      const linked = terms
        .map((term) => ({ term, score: match([term.term]).score }))
        .filter((a) => a.score > 0)
        .sort(
          (a, b) => b.score - a.score || a.term.id.localeCompare(b.term.id),
        )[0];
      const bestAlias = linked && input.query && linked.score >= primary.score;
      const score = exact ? 110 : Math.max(primary.score, linked?.score || 0);
      // 保留所有旧的直接匹配项，避免召回规则变化使原本歧义的问题被自动发放。
      const eligible =
        !onlyOk &&
        (exact ||
          literalEligibility(input.query, [x.id, x.series, ...fields]) > 0 ||
          terms.some((a) => literalEligibility(input.query, [a.term]) > 0));
      return {
        x,
        status,
        usable,
        hasDispute,
        blockedReason,
        score,
        eligible,
        quality,
        reason:
          x.product !== t.product && isCommons(s, t.product)
            ? "关联锦囊，正式引用请切换至主域任务"
            : exact
              ? "编号或范围匹配"
              : isCrossCommons
                ? "公共经验主题域通用参考"
                : bestAlias
                  ? "已核别名相关"
                  : primary.kind === "typo"
                    ? "疑似错字，请核对"
                    : "主题与任务范围匹配",
        relation: !exact && bestAlias ? linked.term.kind : null,
      };
    })
    .filter((row) => row.score || row.eligible)
    .sort((a, b) => {
      if (extended && !input.query) {
        const uDiff = Number(b.usable) - Number(a.usable);
        if (uDiff !== 0) return uDiff;
      }
      const verified = (x: Item) =>
        Number(x.state === "active" && !!x.reviewedBy);
      return (
        b.score - a.score ||
        verified(b.x) - verified(a.x) ||
        b.quality - a.quality ||
        b.x.at - a.x.at ||
        a.x.id.localeCompare(b.x.id)
      );
    });
}
export function neutral(x: Item) {
  if (x.state === "redacted") {
    return {
      id: x.id,
      product: x.product,
      release: x.release,
      kind: x.kind,
      ...(x.spaceKind ? { spaceKind: x.spaceKind } : {}),
      functions: x.functions,
      depts: x.depts,
      neutralTitle: undefined,
      scenario: undefined,
      subject: [x.product, x.release, "合规擦除记录 · " + x.id.slice(-6)].join(
        " · ",
      ),
    };
  }
  const subtopic = x.subtopic || x.capsule?.subtopic;
  return {
    id: x.id,
    product: x.product,
    release: x.release,
    kind: x.kind,
    ...(x.spaceKind ? { spaceKind: x.spaceKind } : {}),
    ...(subtopic ? { subtopic } : {}),
    ...(x.capsule?.stack ? { stack: x.capsule.stack } : {}),
    functions: x.functions,
    depts: x.depts,
    neutralTitle: x.neutralTitle,
    scenario: x.scenario,
    subject:
      x.neutralTitle ||
      [
        x.product,
        x.release,
        ...(subtopic ? [subtopic] : x.functions),
        "历史版本 · " + x.id.slice(-6),
      ].join(" · "),
  };
}
export const detail = (x: Item) => ({
  ...neutral(x),
  body: x.body,
  limits: x.limits,
  verify: x.verify,
  exceptions: x.exceptions,
  trigger: x.trigger,
  maintainer: x.maintainer,
  counter: x.counter,
  refs: x.refs,
  reviewedAt: x.reviewedAt,
  reviewedBy: x.reviewedBy,
  from: x.from,
  until: x.until,
  knowledgeUse: x.knowledgeUse,
  scopeLevel: x.scopeLevel,
  stage: x.stage,
  observedAt: x.observedAt,
  ...(x.capsule ? { capsule: x.capsule } : {}),
  ...(x.voucherStatus ? { voucherStatus: x.voucherStatus } : {}),
  ...(x.contractCheck ? { contractCheck: x.contractCheck } : {}),
});
// 业务别名可以找近似候选。一键取用遇到新限定条件或多个答案时先要求选定。
export function supportsQuestion(query: string, terms: string[]) {
  const q = clean(query),
    texts = terms.map(clean);
  if (!/[\p{L}\p{N}]/u.test(q)) return false;
  if (texts.some((t) => t.includes(q))) return true;
  const filler = new Set([
    "能否",
    "是否",
    "怎么",
    "怎样",
    "如何",
    "可以",
    "请问",
    "为什么",
    "需要",
    "哪个",
    "什么",
    "判断",
    "应该",
    "可以吗",
    "的",
    "吗",
    "么",
    "呢",
    "了",
    "呀",
    "啊",
    "和",
    "与",
    "在",
    "对",
    "要",
    "是",
    "能",
    "查",
    "请",
  ]);
  // 分词会将单字否定和数字条件抛掉。没有原文直接支持时要求补充说明。
  if (/[不未非无没别]|[0-9%]/u.test(q)) return false;
  const tokens = Array.from(segmenter.segment(q)).filter(
    (x) => x.isWordLike && !filler.has(x.segment),
  );
  return (
    // 至少有一个旧判据认可的实词。单字可以否决发放，不能单独为它增加授权。
    tokens.some((x) => x.segment.length >= 2) &&
    tokens.every((x) => texts.some((t) => t.includes(x.segment)))
  );
}
/**
 * 指标契约闸门：正式取用、旧凭证重验与登记引用共用同一判定，避免同一凭证在不同入口
 * 得到相反结论。影子模式只告警、不阻断；严格模式下冲突或未登记版本不可发放。
 * 只读事务（如 revalidate）不落库审计，用 audit:false 显式跳过。
 */
export function metricGate(
  s: State,
  c: Ctx,
  x: Item,
  opts: {
    stage: string;
    target: string;
    request?: MetricContractInput;
    audit?: boolean;
  },
): { contractCheck?: ContractCheckResult; blocked: boolean } {
  if (!opts.request && !x.metricContract) return { blocked: false };
  const policy = s.policies[x.product];
  const mode = policy?.contractMode ?? "shadow";
  const claimCheck = x.metricContract
    ? evaluateMetricContract(x.metricContract, policy?.metrics, mode)
    : undefined;
  const reqCheck = opts.request
    ? evaluateMetricContract(opts.request, policy?.metrics, mode)
    : undefined;
  const contractCheck =
    reqCheck &&
    (["conflict", "unknown_version"].includes(reqCheck.status) ||
      claimCheck?.status === "consistent")
      ? reqCheck
      : (claimCheck ?? reqCheck);
  if (
    opts.audit !== false &&
    contractCheck &&
    contractCheck.status !== "consistent"
  )
    put(s, "audit", {
      id: id("A"),
      ...stamp(c),
      op: "shadow_check",
      stage: opts.stage,
      kind: "metric_contract",
      target: opts.target,
      claim: x.id,
      status: contractCheck.status,
      issues: contractCheck.issues.map((i) => i.code),
    });
  return {
    ...(contractCheck ? { contractCheck } : {}),
    blocked: Boolean(
      contractCheck &&
      mode === "strict" &&
      ["conflict", "unknown_version"].includes(contractCheck.status),
    ),
  };
}
export const contractConflictReason =
  "指标契约存在冲突或已废弃，请重新核对口径";
export function claimMetricGate(s: State, c: Ctx, x: Item) {
  return metricGate(s, c, x, { stage: "current", target: x.id, audit: false });
}
export function issue(s: State, c: Ctx, t: Item, b: Obj, key: string) {
  // A key identifies one request. Never attach a new assessment to the
  // artifacts and outcomes of a historical issuance.
  // Keep the historical four-field digest when no request contract was supplied.
  // The action schema has already validated the nested fields.
  const requestContract: MetricContractInput | undefined = b.metricContract
    ? JSON.parse(JSON.stringify(b.metricContract))
    : undefined;
  const input = hash(
    JSON.stringify([
      b.id,
      b.query,
      b.task,
      b.purpose,
      ...(requestContract ? [canonical(requestContract)] : []),
    ]),
  );
  const old = values(s.issues).find((r) => r.key === key);
  if (old)
    need(
      old.input === input,
      "请求号已使用，修改问题后请用新请求号（request）重新取用",
      409,
    );
  const allowCrossCommons =
    Boolean(b.includeCommons) &&
    !isCommons(s, t.product) &&
    (!c.task || c.includeCommons === true);
  if (
    b.query &&
    !allowCrossCommons &&
    !queryFitsContext(b.query, t.product, t.release, s.policies)
  )
    return {
      decision: "unavailable",
      can_cite: false,
      issue_id: null,
      next: "问题中的产品或版本与当前任务不一致。",
    };
  const target = old?.claim || b.id;
  const items = target ? [] : search(s, c, t, b, false);
  const chosen = target
    ? dict(s, "claims", target)
    : (items.find(
        (i) => i.status === "ok" && i.x.state === "active" && i.x.reviewedBy,
      )?.x ??
      items.find((i) => i.status === "ok")?.x ??
      items[0]?.x);
  if (
    !chosen ||
    !pathAccess(s, c, chosen) ||
    !chosen.reviewedBy ||
    chosen.state === "rejected"
  )
    return {
      decision: "unavailable",
      can_cite: false,
      issue_id: null,
      next: "没有可取用的资料，可发起求助",
    };
  const isCrossCommons =
    allowCrossCommons &&
    chosen.product !== t.product &&
    isCommons(s, chosen.product);
  const d = decision(s, c, chosen, t, new Set(), {
    allowCommons: isCrossCommons,
    detailedMetricGate: true,
  });

  const question = b.query?.trim();
  const review =
    d === "ok" &&
    question &&
    question !== chosen.id &&
    question !== chosen.series
      ? assess(question, chosen, s, c.now)
      : undefined;
  const restricted =
    restrictedUse(chosen) ||
    requiresCurrent(t, b.purpose) ||
    requiresCurrent(t, question);
  const invalidReplay = old && !validUsage(chosen, t, old, c.now);
  if (
    d === "ok" &&
    (invalidReplay ||
      review?.fit === "gap" ||
      (restricted &&
        (!review ||
          review.usageKind === "stable" ||
          (review.usageKind === "current" && !liveObservation(chosen, c.now)) ||
          (requiresCurrent(t, b.purpose) && review.usageKind !== "current"))))
  )
    return {
      decision: "needs_evidence",
      can_cite: false,
      issue_id: null,
      next: invalidReplay
        ? usageRequiredHint
        : review?.fit === "gap"
          ? review.reason
          : "请带完整问题核对用途和时点。只查历史请使用 inspect_knowledge。",
      ...(review
        ? {
            answerability: review.answerability,
            covered: review.covered,
            missing: review.missing,
          }
        : {}),
    };
  if (!target && d === "ok") {
    const fields = [
      chosen.id,
      chosen.series,
      chosen.topic,
      chosen.body,
      chosen.limits,
      chosen.verify,
      chosen.exceptions || "",
      chosen.subtopic || "",
      ...(chosen.capsule
        ? [
            chosen.capsule.subtopic,
            chosen.capsule.stack,
            chosen.capsule.symptom,
            ...(chosen.capsule.deadEnds || []),
          ]
        : []),
      ...chosen.aliases,
      ...values(s.aliases)
        .filter((a) => a.claim === chosen.id && a.kind === "similar")
        .map((a) => a.term),
    ];
    if (
      [
        t.product,
        t.release,
        s.policies[t.product]?.name,
        ...(s.policies[t.product]?.aliases || []),
      ].some((v) => v && clean(v) === clean(b.query)) ||
      items.filter((x) => x.status === "ok").length > 1 ||
      !items.some(
        (i) => i.x.id === chosen.id && i.score > 0 && i.eligible && !i.relation,
      ) ||
      !supportsQuestion(b.query, fields)
    )
      return {
        decision: "needs_context",
        can_cite: false,
        issue_id: null,
        next: "请核对问题中的条件，选择确切版本，或发起补证。",
      };
  }
  if (d !== "ok")
    return {
      decision:
        d === "missing"
          ? "needs_context"
          : d === "outside"
            ? "reference_only"
            : "needs_evidence",
      can_cite: false,
      issue_id: null,
      next:
        d === "missing"
          ? "请补充版本、统计口径和渠道"
          : d === "outside"
            ? "请在目标产品和版本重新验证指标定义、渠道、样本范围及端到端验收记录，不能直接迁移结论。" +
              (t.metric ? "目标口径为 " + t.metric + "。" : "")
            : "请核对原始记录或联系领域复核人。其他独立指标可以继续处理。",
    };
  const gate = metricGate(s, c, chosen, {
    stage: "checkout_knowledge",
    target: chosen.id,
    request: requestContract,
  });
  const contractCheck = gate.contractCheck;
  if (gate.blocked)
    return {
      decision: "needs_evidence",
      can_cite: false,
      issue_id: null,
      ...(contractCheck ? { contractCheck } : {}),
      next: "指标契约存在冲突或未登记版本，请核对指标口径后再取用。",
    };
  const row =
    old ||
    put(s, "issues", {
      id: id("I"),
      ...stamp(c),
      key,
      claim: chosen.id,
      usageVersion: USAGE_VERSION,
      task: t.id,
      product: t.product,
      release: t.release,
      ...(isCrossCommons ? { crossCommons: true } : {}),
      scope: { channel: t.channel, metric: t.metric, cohort: t.cohort },
      purpose: b.purpose ?? t.purpose,
      ...(restricted && review
        ? { usage: usageProof(chosen, t, review.usageKind) }
        : {}),
      input,
      ...(requestContract ? { requestContract } : {}),
      receipt: "unknown",
      outcome: "unknown",
      artifacts: [],
      cited: false,
    });
  return {
    decision: "usable",
    can_cite: true,
    issue_id: row.id,
    card: detail(chosen),
    ...(contractCheck ? { contractCheck } : {}),
    ...(chosen.voucherStatus ? { voucherStatus: chosen.voucherStatus } : {}),
    sources: chosen.refs.map((r: string) => {
      const e = s.evidence[r];
      return {
        id: r,
        source: e.source,
        revision: e.revision,
        locator: e.locator,
        root: e.root,
        ...(e.voucherStatus ? { voucherStatus: e.voucherStatus } : {}),
      };
    }),
  };
}
import { backlogged, reserve, vital } from "./traffic.ts";
const noticeId = (owner: string, event: string, kind: string, object: string) =>
  hash([owner, event, kind, object].join("/"));

// 增量投影和通知创建必须使用同一批候选及同一小时的事件编号。
export function backlogAlerts(s: State, now: number) {
  const admins = values(s.people).filter((p) => p.active && p.admin);
  return Object.keys((s as Obj).backlog ?? {})
    .filter((product) => backlogged(s, product))
    .flatMap((product) => {
      const event =
        "backlog-alert:" + product + ":" + Math.floor(now / 3600000);
      return admins.map(({ id: owner }) => ({
        id: noticeId(owner, event, "backlog_alert", product),
        owner,
        event,
        product,
      }));
    });
}

export function notice(
  s: State,
  owner: string,
  event: string,
  kind: string,
  object: string,
  now: number,
  topic?: string,
  extra?: {
    recipientAgentProfileId?: string;
    need?: string;
    localOnly?: boolean;
  },
) {
  const k = noticeId(owner, event, kind, object);
  if (s.notices[k]) {
    if (!extra?.localOnly && !s.outbox[k] && s.notices[k].state !== "seen")
      put(s, "outbox", { ...s.notices[k], tries: 0, next: now });
    return;
  }
  const sender =
    s.messages[event]?.owner ||
    (topic ? s.topics[topic]?.owner : s.claims[object]?.owner);
  const root = topic || s.claims[object]?.topic || object;
  if (!vital(kind) && !reserve(s, owner, root, sender, k, now)) return;
  const alloc = (
    s as unknown as { __allocNoticeCursor?: (id: string) => number }
  ).__allocNoticeCursor;
  const cursor = alloc ? alloc(k) : (s.policies.system.cursor += 1);
  const n = put(s, "notices", {
    chain: root,
    sender,
    reservedAt: now,
    id: k,
    owner,
    event,
    kind,
    object,
    at: now,
    cursor,
    topic,
    state: "pending",
    ...(extra?.recipientAgentProfileId
      ? { recipientAgentProfileId: extra.recipientAgentProfileId }
      : {}),
    ...(extra?.need ? { need: extra.need } : {}),
  });
  if (!extra?.localOnly) put(s, "outbox", { ...n, tries: 0, next: now });
}
function walk(s: State, roots: string[]) {
  const children = new Map<string, string[]>();
  for (const x of values(s.claims))
    for (const p of [...x.parents, ...x.refs]) {
      const edges = children.get(p) ?? [];
      edges.push(x.id);
      children.set(p, edges);
    }
  const visited = new Set(roots);
  for (const key of visited)
    for (const child of children.get(key) ?? []) visited.add(child);
  return visited;
}
export function affected(s: State, root: string) {
  return walk(s, [root]);
}
export function invalidate(
  s: State,
  c: Pick<Ctx, "now">,
  root: string,
  why: string,
  roots: string[] = [root],
) {
  const incident = id("INC");
  const ids = walk(s, roots);
  for (const x of values(s.claims))
    if (ids.has(x.id) && x.state === "active") {
      x.state = "paused";
      x.stopReason = why;
      x.stoppedAt = c.now;
      x.reviewKind = x.refs.some(
        (r: string) => s.evidence[r]?.live && !ids.has(r),
      )
        ? "independent"
        : "required";
      notice(s, x.owner, incident, "recheck", x.id, c.now);
    }
  put(s, "events", {
    id: incident,
    root,
    roots,
    at: c.now,
    kind: "invalidation",
    state: "pending",
    affected: [...ids],
  });
  return incident;
}
export function reconcile(s: State, now: number, full = true) {
  let count = 0;
  const byClaim = new Map<string, Item[]>(),
    closed = new Set<string>();
  const group = (u: Item) => JSON.stringify([u.claim, u.owner, u.task]);
  for (const u of values(s.issues)) {
    const rows = byClaim.get(u.claim) ?? [];
    rows.push(u);
    byClaim.set(u.claim, rows);
    if (u.artifacts.length || u.outcome === "unused") closed.add(group(u));
  }
  for (const e of values(s.events).filter(
    (x) => x.kind === "invalidation" && (full || x.state !== "done"),
  )) {
    // Collect all candidates before assigning a legacy receipt. Different
    // field pairs (or a task) can have exactly the same old display text.
    const candidates = new Map<
      string,
      {
        u: Item;
        target: string;
        details:
          | { kind: "task"; task: string }
          | { kind: "artifact"; artifact: string; version: string };
        legacy: string;
      }
    >();
    const identities = new Map<string, Set<string>>();
    for (const key of e.affected)
      for (const u of byClaim.get(key) ?? []) {
        if (u.at > e.at) continue;
        for (const ref of u.artifacts.length ? u.artifacts : [null]) {
          const target = ref ? ref.artifact + "@" + ref.version : u.task;
          const legacy = hash([e.id, u.owner, target].join("|"));
          const details = ref
            ? {
                kind: "artifact" as const,
                artifact: ref.artifact,
                version: ref.version,
              }
            : { kind: "task" as const, task: u.task };
          const id = hash(
            JSON.stringify([
              "effect-v2",
              e.id,
              u.owner,
              details.kind,
              ...(ref ? [ref.artifact, ref.version] : [u.task]),
            ]),
          );
          // Even if a later report made a receipt ineligible, it may have
          // contributed to an earlier ambiguous correction.
          if (s.effects[legacy]) {
            const keys = identities.get(legacy) ?? new Set<string>();
            keys.add(id);
            identities.set(legacy, keys);
          }
          if (
            u.outcome === "unused" ||
            (!ref && !u.cited && closed.has(group(u)))
          )
            continue;
          if (!candidates.has(id))
            candidates.set(id, { u, target, details, legacy });
        }
      }
    for (const [id, { u, target, details, legacy }] of candidates) {
      const previous = s.effects[legacy];
      let k = id;
      if (previous && previous.incident === e.id) {
        if (identities.get(legacy)?.size !== 1) previous.ambiguousTarget = true;
        if (
          !previous.ambiguousTarget &&
          previous.target === target &&
          s.issues[previous.issue]?.owner === u.owner &&
          !s.effects[id]
        ) {
          previous.targetDetails = details;
          k = legacy;
        }
      }
      if (s.effects[k]) {
        const effect = s.effects[k];
        if (effect.delivery === "queued" && effect.action === "pending")
          notice(
            s,
            effect.owner,
            effect.notificationEvent || e.id,
            "correction",
            k,
            now,
          );
        continue;
      }
      let responsible = u.owner;
      const qualifies = (p: Item) =>
        p?.active &&
        pathAccess(
          s,
          {
            user: p,
            commonsSpaces: new Set(
              commonsSpaceIdsForMember(s, p, { includeArchived: true }),
            ),
          } as Ctx,
          s.claims[u.claim],
        );
      if (!qualifies(s.people[responsible])) {
        responsible =
          values(s.people).find(
            (x) => qualifies(x) && memberCanReviewSpace(s, x, u.product),
          )?.id || "unassigned";
      }
      put(s, "effects", {
        id: k,
        incident: e.id,
        owner: responsible,
        issue: u.id,
        product: u.product,
        target,
        targetDetails: details,
        at: now,
        delivery: "queued",
        action: "pending",
        due: now + 86400000,
      });
      notice(s, responsible, e.id, "correction", k, now);
      count++;
    }
    e.state = "done";
  }
  return count;
}
// Archive a decision with the material it covered before opening another review.
function reviseMaterial(r: Item) {
  if (r.verifiedBy) {
    (r.reviewHistory ??= []).push({
      revision: r.materialRevision ?? 1,
      artifacts: structuredClone(r.artifacts),
      proof: r.proof,
      reason: r.reason,
      verified: r.verified,
      independent: r.independent,
      verifiedBy: r.verifiedBy,
      resultReason: r.resultReason,
      verifiedAt: r.verifiedAt,
    });
  }
  r.materialRevision = (r.materialRevision ?? 1) + 1;
  r.verified = false;
  for (const key of [
    "verifiedAt",
    "verifiedBy",
    "resultReason",
    "independent",
    "proof",
    "reason",
  ])
    delete r[key];
}
export function recordUse(s: State, c: Ctx, t: Item, b: Obj, op: string) {
  let r = get(s, "issues", b.id);
  need(r.task === t.id && r.owner === c.uid);
  const x = s.claims[r.claim];
  need(
    pathAccess(s, c, x) &&
      (c.web || (r.client === c.client && r.agent === (c.agent ?? null))),
  );
  // Success, pending and na still need a valid issuance. Only non-use and
  // corrective reports can be recorded after that issuance stops being valid.
  const correctiveReport =
    op === "report_outcome" &&
    ["unused", "counter", "failed"].includes(b.outcome);
  if (!correctiveReport) {
    need(
      decision(s, c, x, t, new Set(), {
        allowCommons: r.crossCommons === true,
        detailedMetricGate: true,
      }) === "ok",
      "版本或依据已变化，请重新取用",
      409,
      "stale",
    );
    requireUsage(x, t, r, c.now);
  }
  const gate: { contractCheck?: ContractCheckResult; blocked: boolean } =
    op === "cite" ||
    op === "bind_artifact" ||
    (op === "report_outcome" && !correctiveReport)
      ? metricGate(s, c, x, {
          stage: op,
          target: r.id,
          request: r.requestContract,
        })
      : { blocked: false };
  const contractCheck = gate.contractCheck;
  if (gate.blocked)
    need(false, contractConflictReason, 409, "contract_conflict");
  if (op === "report_outcome") {
    if (b.outcome === "counter" || b.outcome === "failed") {
      const k = hash(r.id + "|" + b.reason);
      put(s, "feedback", {
        id: k,
        issue: r.id,
        claim: r.claim,
        reason: b.reason,
        kind: b.outcome,
        ...stamp(c),
      });
      const openSame = values(s.disputes).find(
        (d) =>
          d.claim === r.claim &&
          ["question", "investigate"].includes(d.state) &&
          (d.owner === c.uid || reasonsOverlap(d.reason, b.reason)),
      );
      if (openSame) {
        openSame.mentions = Number(openSame.mentions || 1) + 1;
        openSame.lastAt = c.now;
      } else if (!s.disputes[k])
        put(s, "disputes", {
          id: k,
          claim: r.claim,
          reason: b.reason,
          state: "question",
          ...stamp(c),
        });
    } else {
      if (b.outcome === "unused") check(!r.cited, "已引用的任务不能标为未采用");
      if (b.outcome === "success")
        check(r.artifacts.length > 0 && b.proof, "请关联实际产物与验收依据");
      if (
        r.outcome === "success" &&
        (r.verifiedBy ||
          r.proof !== b.proof ||
          r.reason !== b.reason ||
          b.outcome !== "success")
      )
        reviseMaterial(r);
      r.materialRevision ??= 1;
      r.outcome = b.outcome;
      r.proof = b.proof;
      r.verified = false;
      r.reason = b.reason;
    }
  } else {
    r.cited = true;
    r.citedAt = c.now;
    if (r.outcome === "unused") r.outcome = "pending";
    if (
      op === "bind_artifact" &&
      !r.artifacts.some(
        (y: Obj) => y.artifact === b.artifact && y.version === b.version,
      )
    ) {
      if (r.outcome === "success") {
        reviseMaterial(r);
        r.outcome = "pending";
      }
      r.artifacts.push({ artifact: b.artifact, version: b.version, at: c.now });
      r.verified = false;
    }
  }
  return {
    id: r.id,
    cited: r.cited,
    artifacts: c.web ? r.artifacts : undefined,
    outcome: r.outcome,
    disputed: unresolved(s, r.claim),
    feedback: op === "report_outcome" ? b.outcome : undefined,
    ...(contractCheck ? { contractCheck } : {}),
  };
}
export function totals(rows: Item[]) {
  const n = (test: (r: Item) => boolean) =>
    unique(rows.filter(test).map((x) => x.task)).length;
  const groups = new Map<string, Item[]>();
  for (const x of rows) {
    const items = groups.get(x.task) ?? [];
    items.push(x);
    groups.set(x.task, items);
  }
  const grouped = [...groups.values()];
  return {
    issued: n(() => true),
    cited: n((r) => r.cited),
    bound: n((r) => r.artifacts.length),
    reused: n(
      (r) =>
        r.verified &&
        r.outcome === "success" &&
        r.independent &&
        !r.disputed &&
        (!r.status || r.status === "ok"),
    ),
    unused: grouped.filter(
      (g) => g.some((x) => x.outcome === "unused") && !g.some((x) => x.cited),
    ).length,
    unknown: grouped.filter((g) =>
      g.every((r) => !r.cited && r.outcome === "unknown"),
    ).length,
  };
}
