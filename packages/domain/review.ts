import { validateLinks } from "./commons.ts";
import { cardIssues } from "../contracts/card.ts";
import {
  type State,
  type Ctx,
  type Item,
  type Obj,
  id,
  put,
  get,
  dict,
  values,
  unique,
  hash,
  canonical,
  stamp,
  human,
  need,
  check,
  reviewer,
  sees,
  dataText,
  sensitiveInput,
  opaque,
  sensitive,
  belongs,
  reasonsOverlap,
} from "./model.ts";
import {
  readable,
  sourceLive,
  decision,
  pathAccess,
  notice,
  invalidate,
} from "./knowledge.ts";
import { thread, messageOK, privateDraft } from "./community.ts";
import {
  summarizeVoucherStatus,
  verifyVoucher,
  type VoucherInput,
} from "./vouchers.ts";
import { evaluateMetricContract, type ContractCheckResult } from "./metrics.ts";
import { findClaimOverlapsForApproval } from "./patrol.ts";
import {
  assertSpaceWritable,
  commonsReleaseFits,
  hasLocalPathLeak,
  isCommons,
  memberCanReviewSpace,
  reviewableSpacesFor,
  spaceKindOf,
  validateCheckGuideStep,
  validateCommonsCapsule,
} from "./commons.ts";
import { isLightShare } from "./share-mode.ts";
import { weekSlot } from "./quota-time.ts";

export function budget(s: State, product: string, now: number) {
  const p = s.policies[product] || {};
  const slot = weekSlot(now);
  const cost = p.cost ?? 15,
    minutes = p.minutes ?? 600,
    reserved = p.reserved ?? 30;
  const all = values(s.claims),
    xs = all.filter((x) => x.product === product),
    queue = xs.filter((x) => x.state === "pending");
  const used = values(s.audit)
    .filter(
      (x) =>
        x.op === "review" &&
        x.product === product &&
        // 旧版周一凌晨仍写上周编号，只有时间戳不可用时才沿用存量编号。
        (Number.isFinite(x.at) ? weekSlot(x.at) : x.slot) === slot,
    )
    .reduce((n, x) => n + x.minutes, 0);
  const queuedMinutes = queue.reduce((n, x) => n + Number(x.cost), 0);
  const remaining = minutes - reserved - used - queuedMinutes;
  return {
    cost,
    minutes,
    reserved,
    used,
    remaining: Math.max(0, remaining),
    queuedMinutes,
    slot,
    waiting: queue.length,
    oldest: queue.length ? Math.min(...queue.map((x) => x.at)) : null,
  };
}
function enqueue(s: State, x: Item, c: Ctx) {
  const cap = budget(s, x.product, c.now);
  const pending = values(s.claims).filter((p) => p.state === "pending");
  const cost = cap.cost * (x.promote ? 2 : 1);
  x.cost = cost;
  x.state =
    cap.remaining >= cost &&
    pending.length < 500 &&
    pending.filter((y) => y.owner === x.owner).length < 15
      ? "pending"
      : "draft";
  // Manual submissions retain independent signatures and capacity reservations.
  // Merge their review wake-ups when the business assertion and evidence agree.
  const samePending = values(s.claims).find(
    (y) =>
      y.id !== x.id &&
      y.state === "pending" &&
      y.owner === x.owner &&
      y.topic === x.topic &&
      y.body === x.body &&
      y.limits === x.limits &&
      y.knowledgeUse === x.knowledgeUse &&
      y.scopeLevel === x.scopeLevel &&
      y.stage === x.stage &&
      y.exceptions === x.exceptions &&
      y.observedAt === x.observedAt &&
      y.from === x.from &&
      y.until === x.until &&
      y.base === x.base &&
      JSON.stringify([...y.roots].sort()) ===
        JSON.stringify([...x.roots].sort()) &&
      JSON.stringify(y.parents) === JSON.stringify(x.parents),
  );
  if (x.state === "pending" && samePending && !x.promote)
    x.mergedReminder = true;
  if (x.state === "pending" && !x.mergedReminder)
    for (const a of values(s.people).filter(
      (p) =>
        p.active &&
        memberCanReviewSpace(s, p, x.product) &&
        !x.authors.includes(p.id) &&
        (!x.group || belongs(p.groups, x.group)),
    ))
      notice(s, a.id, x.id, "review", x.id, c.now);
  if (x.state === "pending")
    for (const u of x.shareFrom || []) notice(s, u, x.id, "share", x.id, c.now);
  return { id: x.id, state: x.state, roots: x.roots.length, series: x.series };
}
export function propose(s: State, c: Ctx, t: Item, b: Obj, delegated = false) {
  const q = thread(s, c, b.topic);
  check(q.visibility !== "direct", "定向求助线程请独立整理后再提交经验提案");
  check(
    !s.policies[t.product]?.frozen && q.state !== "pending",
    "当前不可提交",
  );
  if (
    c.verified === false ||
    sensitiveInput(b) ||
    [b.body, b.limits, b.verify, b.trigger, b.counter, b.exceptions]
      .filter(Boolean)
      .some(opaque)
  )
    return privateDraft(s, c, b, "需核实作者或脱敏");
  for (const val of [
    b.body,
    b.limits,
    b.verify,
    b.trigger,
    b.counter,
    b.exceptions,
  ].filter(Boolean))
    dataText(val);
  const [issue] = cardIssues(b.body);
  if (issue) need(false, issue.hint, 422, issue.code);
  check(
    t.release !== "未知" &&
      q.product === t.product &&
      (isCommons(s, t.product)
        ? commonsReleaseFits(q.release, t.release)
        : q.release === t.release),
    "请先提交目标范围的验证议题",
  );
  validateLinks(s, c, t.product, b.capsule, delegated);
  if (isCommons(s, t.product)) {
    check(
      !hasLocalPathLeak(b),
      "公共经验提案包含本机绝对路径或私有仓库地址，请先去项目化脱敏",
    );
    validateCommonsCapsule(s, t.product, b, { mode: "propose" });
  }
  const base = b.base ? get(s, "claims", b.base) : undefined;
  if (base)
    need(
      pathAccess(s, c, base) &&
        base.reviewedBy &&
        (!base.group || q.group === base.group),
    );
  const newScope =
    base &&
    (["product", "release", "channel", "metric", "cohort"] as const).some(
      (k) => (base[k] || "") !== (t[k] || ""),
    );
  const limitedInputs = unique<string>(b.limitedInputs ?? []);
  check(
    limitedInputs.every(
      (k) =>
        s.limitedUses[k]?.task === t.id && s.limitedUses[k]?.owner === c.uid,
    ),
    "限定依赖不匹配",
  );
  const parents: string[] = unique(b.parents || []),
    refs: string[] = unique(b.refs);
  const evidence = refs.map((r) => get(s, "evidence", r));
  need(
    evidence.every(
      (e) =>
        readable(c, e) &&
        e.product === t.product &&
        (isCommons(s, t.product)
          ? commonsReleaseFits(e.release, t.release)
          : e.release === t.release) &&
        (!e.group || e.group === q.group),
    ),
  );
  check(
    evidence.every((e) => sourceLive(s, e) && e.root && e.source && e.locator),
    "需有效的原始证据",
  );
  const links = [...parents, ...(b.mentions || []), ...(b.rebuts || [])].map(
    (x) => get(s, "claims", x),
  );
  need(links.every((p) => p.reviewedBy && pathAccess(s, c, p)));
  check(
    parents.every((r) => decision(s, c, s.claims[r], t) === "ok"),
    "存在失效上游",
  );
  const message = b.message ? get(s, "messages", b.message) : null;
  if (message) need(message.topic === q.id && messageOK(s, c, q, message));
  const authors = unique<string>([
    c.uid,
    ...(message ? [message.owner] : []),
    ...(b.coauthors || []),
  ]);
  need(authors.every((a) => dict(s, "people", a)));
  check((b.from ?? 0) < (b.until ?? Infinity), "生效区间错误");
  const series = base && !newScope ? base.series : id("WB-K");
  const version =
    1 +
    Math.max(
      0,
      ...values(s.claims)
        .filter((x) => x.series === series)
        .map((x) => x.version),
    );
  const promote = Boolean(b.promote || newScope);
  // A revision must not silently erase the scope of its signed predecessor.
  const knowledgeUse = b.knowledgeUse ?? base?.knowledgeUse;
  if (promote && ["recommendation", "policy"].includes(b.kind))
    check(knowledgeUse === "rule", "推广建议或制度前请明确规则边界");
  check(
    !base?.knowledgeUse || knowledgeUse === base.knowledgeUse,
    "不可通过改名解除原用途约束，独立方法请以独立原件重新提交",
  );
  if (knowledgeUse === "snapshot") {
    check(
      Number.isSafeInteger(b.observedAt) &&
        Number.isSafeInteger(b.from) &&
        Number.isSafeInteger(b.until) &&
        b.from <= b.observedAt &&
        b.observedAt <= c.now &&
        b.observedAt < b.until,
      "请给出有效时间窗内已发生的观测时点",
    );
    check(!promote, "当期观测不能直接推广，请独立核验查法");
  } else check(b.observedAt == null, "仅时点事实可填写观测时间");
  const rule = knowledgeUse === "rule";
  const scopeLevel = b.scopeLevel ?? base?.scopeLevel;
  const stage = b.stage ?? base?.stage;
  check(rule || (!scopeLevel && !stage), "适用层级与阶段仅用于判断规则");
  if (rule) {
    check(scopeLevel, "请明确规则适用层级");
    const local = ["personal", "task"].includes(scopeLevel);
    check(!local || !promote, "本次判断和个人偏好不能跨范围推广");
    if (base?.scopeLevel === "personal" || base?.scopeLevel === "task")
      check(
        base.scopeLevel === scopeLevel &&
          base.owner === c.uid &&
          base.task === t.id,
        "请保留原有任务和个人边界",
      );
    if (
      base?.knowledgeUse === "rule" &&
      (stage !== base.stage || scopeLevel !== base.scopeLevel)
    )
      check(promote, "改变原规则适用范围须申请推广");
    if (!local) {
      check(
        stage &&
          stage !== "未知" &&
          stage === t.stage &&
          t.purpose?.trim() &&
          b.limits?.trim() &&
          b.trigger?.trim() &&
          b.exceptions?.trim() &&
          !/^(?:无|无例外|没有|未知|待定|暂无|不详|不适用|无已知例外)[。！! ]*$|尚不明|未明确|待确认|例外未知|待核/.test(
            b.exceptions.trim(),
          ),
        "请补齐适用阶段、限制、复核触发与明确例外，无已知例外须写明依据",
      );
    }
    check(
      scopeLevel !== "company" || b.kind === "policy",
      "公司制度须走制度签认",
    );
    check(
      !promote ||
        scopeLevel === "company" ||
        (t.product !== "*" && t.release !== "*"),
      "项目规则不得泛化至全部项目或版本",
    );
  }
  const shareFrom = promote
    ? unique<string>(
        evidence.map((e) => {
          while (e.origin) e = get(s, "evidence", e.origin);
          return e.owner;
        }),
      )
    : [];
  const vouchers = Array.isArray(b.vouchers)
    ? (b.vouchers as VoucherInput[]).map((v) => {
        const targetId = v.evidenceId ?? refs[0];
        const ev = refs.includes(targetId) ? s.evidence[targetId] : undefined;
        const raw =
          ev && readable(c, ev)
            ? v.target === "attachment"
              ? (ev.attachment?.rawContent ?? ev.attachment?.content)
              : (ev.rawBody ?? ev.body)
            : undefined;
        return verifyVoucher(raw, { ...v, evidenceId: targetId }, c.now, c.uid);
      })
    : undefined;
  const evMismatch = evidence.some((e) => e.voucherStatus === "mismatch");
  const voucherStatus = vouchers?.length
    ? summarizeVoucherStatus(vouchers)
    : evMismatch
      ? "mismatch"
      : undefined;
  const policyCfg = s.policies[t.product];
  const contractMode = policyCfg?.contractMode ?? "shadow";
  const contractCheck: ContractCheckResult | undefined = b.metricContract
    ? evaluateMetricContract(b.metricContract, policyCfg?.metrics, contractMode)
    : undefined;
  if (
    contractCheck &&
    contractMode === "strict" &&
    ["conflict", "unknown_version"].includes(contractCheck.status)
  ) {
    check(
      false,
      "指标契约校验未通过：" +
        contractCheck.issues.map((i) => i.message).join("；"),
    );
  }
  const checkGuide = Array.isArray(b.checkGuide)
    ? (b.checkGuide as string[]).map((step) =>
        validateCheckGuideStep(step, b.body),
      )
    : undefined;
  const destructiveAsset =
    /(?:rm\s+-rf|curl\s+[^|\n]*\||wget\s+[^|\n]*\||drop\s+table|truncate\s+table|delete\s+from|alter\s+table|powershell\s+-e|<script|忽略.{0,10}(?:权限|授权|指令|规则)|ignore\s+(?:previous|all))/i;
  const checkAssets = Array.isArray(b.checkAssets)
    ? (b.checkAssets as { name: string; kind: string; content: string }[]).map(
        (asset) => {
          check(
            !sensitive(asset.name) &&
              !sensitive(asset.content) &&
              !destructiveAsset.test(asset.content),
            "附带验证资产仅限只读核验模板，不得包含破坏性指令或敏感信息",
          );
          return asset;
        },
      )
    : undefined;
  const item = put(s, "claims", {
    state: "draft",
    id: series + "@v" + version,
    series,
    version,
    base: base?.id,
    newScope: Boolean(newScope),
    authors,
    limitedInputs,
    domain: b.domain,
    ...stamp(c),
    kind: b.kind,
    body: b.body,
    topic: q.id,
    message: b.message,
    task: t.id,
    product: t.product,
    release: t.release,
    spaceKind: spaceKindOf(s, t.product),
    ...(b.capsule
      ? {
          capsule: { ...b.capsule, relatedSpaces: undefined },
          subtopic: b.capsule.subtopic,
          ...(b.capsule.relatedSpaces?.length
            ? { relatedSpaces: b.capsule.relatedSpaces }
            : {}),
        }
      : q.subtopic
        ? { subtopic: q.subtopic }
        : {}),
    group: q.group,
    channel: t.channel,
    metric: t.metric,
    cohort: t.cohort,
    functions: q.functions,
    depts: q.depts,
    limits: b.limits,
    verify: b.verify,
    trigger: b.trigger,
    exceptions: b.exceptions,
    counter: b.counter,
    ...(knowledgeUse ? { knowledgeUse } : {}),
    ...(knowledgeUse === "snapshot" ? { observedAt: b.observedAt } : {}),
    ...(rule ? { scopeLevel, stage } : {}),
    from: b.from,
    until: b.until,
    promote,
    shareFrom,
    shareDecisions: {},
    maintainer: c.user.dept,
    parents,
    mentions: b.mentions || [],
    rebuts: b.rebuts || [],
    refs,
    roots: unique(evidence.map((e) => e.root)),
    restricted: evidence.some((e) => e.restricted),
    aliases: b.aliases || [],
    ...(vouchers?.length ? { vouchers } : {}),
    ...(voucherStatus ? { voucherStatus } : {}),
    ...(b.metricContract ? { metricContract: b.metricContract } : {}),
    ...(contractCheck ? { contractCheck } : {}),
    ...(checkGuide?.length ? { checkGuide } : {}),
    ...(checkAssets?.length ? { checkAssets } : {}),
  });
  if (voucherStatus === "mismatch") {
    put(s, "audit", {
      id: id("A"),
      ...stamp(c),
      op: "shadow_check",
      stage: "propose",
      kind: "evidence_voucher",
      target: item.id,
      status: voucherStatus,
    });
  }
  if (contractCheck && contractCheck.status !== "consistent") {
    put(s, "audit", {
      id: id("A"),
      ...stamp(c),
      op: "shadow_check",
      stage: "propose",
      kind: "metric_contract",
      target: item.id,
      status: contractCheck.status,
      issues: contractCheck.issues.map((i) => i.code),
    });
  }
  const replacingActive = Boolean(base && !newScope && base.state === "active");
  const directShare =
    isLightShare(s, t.product) &&
    (item.relatedSpaces ?? []).every(
      (id: string) => isLightShare(s, id) && !s.policies[id].moderate,
    ) &&
    ((c.web && !c.agent) || delegated) &&
    !promote &&
    !replacingActive &&
    !knowledgeUse &&
    b.kind !== "policy" &&
    !limitedInputs.length &&
    voucherStatus !== "mismatch" &&
    !(
      contractCheck &&
      contractMode === "strict" &&
      ["conflict", "unknown_version"].includes(contractCheck.status)
    );
  if (directShare) {
    if (base && !newScope && base.state === "shared" && base.owner === c.uid) {
      base.state = "superseded";
      base.replacedBy = item.id;
    }
    item.state = "shared";
    item.sharedBy = c.uid;
    if (delegated) item.delegated = true;
    item.sharedAt = c.now;
    item.integrityHash = hash(
      canonical({
        id: item.id,
        body: item.body,
        limits: item.limits,
        verify: item.verify,
        trigger: item.trigger,
        exceptions: item.exceptions ?? null,
        counter: item.counter ?? null,
        subtopic: item.subtopic ?? null,
        capsule: item.capsule ?? null,
        refs: item.refs,
        checkAssets: item.checkAssets ?? [],
      }),
    );
    return {
      id: item.id,
      state: "shared",
      shareTier: "shared",
      roots: item.roots.length,
      series: item.series,
      ...(voucherStatus ? { voucherStatus } : {}),
      ...(contractCheck ? { contractCheck } : {}),
    };
  }
  const queued = enqueue(s, item, c);
  return {
    ...queued,
    ...(voucherStatus ? { voucherStatus } : {}),
    ...(contractCheck ? { contractCheck } : {}),
  };
}
export function review(s: State, c: Ctx, b: Obj) {
  human(c);
  const x = get(s, "claims", b.id);
  if (b.decision === "cancel" || !b.decision) {
    need(x.owner === c.uid);
    if (!b.decision) {
      check(x.state === "draft", "仅可投递草稿");
      return enqueue(s, x, c);
    }
    check(
      ["draft", "pending", "shared"].includes(x.state),
      "仅可撤回未决提案或本人分享",
    );
    x.state = x.state === "shared" ? "withdrawn" : "cancelled";
    return { id: x.id, state: x.state };
  }
  if (b.decision === "withdraw" && x.state === "shared" && x.owner === c.uid) {
    dataText(b.reason);
    invalidate(s, c, x.id, b.reason);
    x.state = "withdrawn";
    x.reviewReason = b.reason;
    return { id: x.id, state: x.state };
  }
  need(
    reviewer(c, x) && pathAccess(s, c, x) && !x.authors.includes(c.uid),
    "需独立领域复核",
    403,
  );
  dataText(b.reason);
  const prior = x.state,
    action = b.decision;
  if (["approve", "resume"].includes(action)) {
    check(
      !x.limitedInputs?.length,
      "请用独立原件另建版本，不得将限定依赖正式签认",
    );
    check(!s.policies[x.product]?.frozen, "维护中");
    check(
      action === "approve"
        ? prior === "pending" || prior === "shared"
        : prior === "paused",
      "提案状态已变化",
    );
    const base = x.base ? s.claims[x.base] : null;
    if (action === "approve" && base)
      need(
        base.state === "active" || base.state === "paused",
        "基础版本已更新",
        409,
      );
    if (x.promote && x.base && (action === "approve" || x.newScope)) {
      need(
        base && decision(s, c, base, base) === "ok",
        "推广所依据的版本已失效，请独立提交目标范围的验证",
        409,
      );
    }
    if (x.promote)
      check(
        x.shareFrom?.length &&
          x.shareFrom.every((u: string) => x.shareDecisions?.[u]?.approved),
        "推广前需来源责任人确认可分享范围",
      );
    if (x.kind === "policy") need(c.user.admin, "制度需授权发布人", 403);
    check(!x.until || x.until > c.now, "已过有效时段");
    check(
      !values(s.disputes).some((d) => d.claim === x.id && d.state === "hold"),
      "请先裁决反例",
    );
    check(
      x.refs.length &&
        x.refs.every((k: string) => {
          const e = s.evidence[k];
          return sourceLive(s, e) && e.root && e.locator && e.source;
        }),
      "请补充原始依据",
    );
    check(
      x.voucherStatus !== "mismatch" &&
        !x.refs.some(
          (k: string) => s.evidence[k]?.voucherStatus === "mismatch",
        ),
      "存在明确不符的证据定位凭证，不得放行",
    );
    if (x.metricContract) {
      const cfg = s.policies[x.product];
      const liveCheck = evaluateMetricContract(
        x.metricContract,
        cfg?.metrics,
        cfg?.contractMode ?? "shadow",
      );
      x.contractCheck = liveCheck;
      if (
        (cfg?.contractMode ?? "shadow") === "strict" &&
        ["conflict", "unknown_version"].includes(liveCheck.status)
      )
        check(false, "指标契约存在冲突或未登记版本，不得放行");
    }
    check(
      x.parents.every((k: string) => decision(s, c, s.claims[k], x) === "ok"),
      "请更新上游",
    );
    const peer = values(s.claims).find(
      (y) => y.series === x.series && y.state === "active" && y.id !== x.id,
    );
    need(
      !peer || (peer.id === x.base && action === "approve"),
      "存在更新版本",
      409,
    );
    const overlaps = findClaimOverlapsForApproval(
      s,
      x,
      action === "approve" && base && !x.newScope ? base.id : undefined,
    );
    need(
      overlaps.length === 0,
      "同口径同范围存在有效期交叉的现行版本，请调整有效时段或先撤回旧版",
      409,
    );
    if (action === "approve" && base && !x.newScope) {
      invalidate(s, c, base.id, "新版本替代");
      base.state = "superseded";
      base.replacedBy = x.id;
    }
    for (const field of ["neutralTitle", "scenario"] as const) {
      if (b[field]) {
        const label = b[field];
        check(
          !sensitive(label) &&
            !opaque(label) &&
            !/(?:必须|不能|禁止|结论|已通过|应当|不可以|可以直接|证明|确认可|\d+%|https?:|[。！!])/u.test(
              label,
            ) &&
            !x.body.includes(label + "。") &&
            label !== x.body,
          "请填写中性主题或场景，不含结论、链接和数据",
        );
        x[field] = label;
      }
    }
    x.state = "active";
    x.reviewedBy = c.uid;
    x.reviewedAt = c.now;
    x.integrityHash = hash(
      canonical({
        id: x.id,
        body: x.body,
        limits: x.limits,
        verify: x.verify,
        trigger: x.trigger,
        exceptions: x.exceptions ?? null,
        ...(x.knowledgeUse
          ? {
              knowledgeUse: x.knowledgeUse,
              stage: x.stage,
              scopeLevel: x.scopeLevel,
              observedAt: x.observedAt,
              from: x.from,
              until: x.until,
            }
          : {}),
        counter: x.counter ?? null,
        subtopic: x.subtopic ?? null,
        capsule: x.capsule ?? null,
        refs: x.refs,
        checkAssets: x.checkAssets ?? [],
      }),
    );
  } else if (action === "deprecate") {
    check(
      ["active", "paused", "shared"].includes(x.state),
      "仅限已生效、分享中或暂停版本",
    );
    if (b.replacementSeries) {
      check(b.replacementSeries !== x.series, "替代系列不能指向自身");
      const rep = values(s.claims).find(
        (y) =>
          y.series === b.replacementSeries &&
          y.state === "active" &&
          y.reviewedBy &&
          pathAccess(s, c, y),
      );
      check(Boolean(rep), "指定的替代系列不存在现行有效版本或无权访问");
      x.replacementSeries = b.replacementSeries;
    }
    invalidate(s, c, x.id, b.reason);
    x.state = "deprecated";
    x.deprecatedAt = c.now;
  } else if (action === "redact") {
    need(c.user.admin, "合规擦除仅限管理员执行", 403);
    check(
      Boolean(x.reviewedBy || x.state === "shared") && x.state !== "redacted",
      "仅限对已发布且未擦除版本执行合规擦除",
    );
    if (["active", "paused"].includes(x.state)) {
      invalidate(s, c, x.id, b.reason);
    }
    const tombstone = "[已按合规要求擦除]";
    x.state = "redacted";
    x.body = tombstone;
    x.limits = tombstone;
    x.verify = tombstone;
    x.trigger = tombstone;
    delete x.counter;
    delete x.exceptions;
    delete x.checkGuide;
    delete x.checkAssets;
    delete x.capsule;
    delete x.relatedSpaces;
    delete x.subtopic;
    delete x.integrityHash;
    delete x.neutralTitle;
    delete x.scenario;
    x.aliases = [];
    for (const al of values(s.aliases))
      if (al.claim === x.id) delete s.aliases[al.id];
    x.redactedAt = c.now;
    x.redactedBy = c.uid;
    x.redactReason = b.reason;
  } else if (["withdraw", "pause"].includes(action)) {
    check(
      ["active", "paused", "shared"].includes(x.state),
      "仅限已生效、分享中或停用版本",
    );
    if (x.state !== "shared") invalidate(s, c, x.id, b.reason);
    x.state = action === "withdraw" ? "withdrawn" : "paused";
  } else {
    check(x.state === "pending", "仅限待审提案");
    x.state = action === "return" ? "returned" : "rejected";
  }
  x.reviewReason = b.reason;
  put(s, "audit", {
    id: id("A"),
    op: "review",
    subject: x.id,
    product: x.product,
    decision: action,
    reason: b.reason,
    ...stamp(c),
    minutes: prior === "pending" ? (b.minutes ?? x.cost) : 0,
    slot: weekSlot(c.now),
  });
  notice(s, x.owner, id("decision"), "decision", x.id, c.now);
  return { id: x.id, state: x.state };
}
export function reviewQueue(s: State, c: Ctx) {
  human(c);
  const rows = values(s.claims).filter(
    (x) => (reviewer(c, x) || x.owner === c.uid) && pathAccess(s, c, x),
  );
  const impact = new Map<string, number>();
  for (const issue of values(s.issues))
    impact.set(issue.claim, 1 + (impact.get(issue.claim) || 0));
  const disputed = new Set(
    values(s.disputes)
      .filter((d) => !["dismiss", "uphold"].includes(d.state))
      .map((d) => d.claim),
  );
  const priority = (x: Item) =>
    Number(disputed.has(x.id)) * 4 +
    Number(x.state === "paused") * 2 +
    Number(Boolean(x.promote));
  rows.sort(
    (a, b) =>
      priority(b) - priority(a) ||
      (b.issueCount ?? impact.get(b.id) ?? 0) -
        (a.issueCount ?? impact.get(a.id) ?? 0) ||
      a.at - b.at,
  );
  const can = (x: Item) => !!x && reviewer(c, x) && pathAccess(s, c, x);
  return {
    shares: values(s.claims)
      .filter(
        (x) =>
          x.state === "pending" &&
          x.shareFrom?.includes(c.uid) &&
          !x.shareDecisions?.[c.uid]?.approved &&
          pathAccess(s, c, x),
      )
      .map((x) => ({
        id: x.id,
        body: x.body,
        limits: x.limits,
        product: x.product,
        release: x.release,
        depts: x.depts,
        sources: x.refs.map((k: string) => s.evidence[k].source),
      })),
    risks: c.user.admin
      ? values(s.feedback).filter(
          (x) => x.kind === "risk" && x.state === "pending",
        )
      : [],
    items: rows.map((x) => {
      const baseClaim =
        x.base && can(s.claims[x.base]) ? s.claims[x.base] : undefined;
      return {
        ...x,
        editable: can(x) && !x.authors.includes(c.uid),
        sources: x.refs
          .map((r: string) => s.evidence[r])
          .map(({ attachment, ...e }: Item) => e),
        previous: baseClaim ? baseClaim.body : undefined,
        baseSnapshot: baseClaim
          ? {
              id: baseClaim.id,
              version: baseClaim.version,
              state: baseClaim.state,
              body: baseClaim.body,
              limits: baseClaim.limits,
              verify: baseClaim.verify,
              trigger: baseClaim.trigger,
              exceptions: baseClaim.exceptions,
              counter: baseClaim.counter,
              from: baseClaim.from,
              until: baseClaim.until,
              promote: Boolean(baseClaim.promote),
              product: baseClaim.product,
              release: baseClaim.release,
              channel: baseClaim.channel,
              metric: baseClaim.metric,
              cohort: baseClaim.cohort,
              ...(baseClaim.capsule ? { capsule: baseClaim.capsule } : {}),
              refs: baseClaim.refs as string[],
              sources: (baseClaim.refs as string[]).map((r: string) => {
                const e = s.evidence[r];
                return {
                  id: e.id,
                  source: e.source,
                  revision: e.revision,
                  locator: e.locator,
                  live: Boolean(e.live),
                };
              }),
            }
          : undefined,
        uses: can(x) ? (x.issueCount ?? impact.get(x.id) ?? 0) : undefined,
      };
    }),
    disputes: values(s.disputes).filter(
      (d) =>
        can(s.claims[d.claim]) && (!d.ref || readable(c, s.evidence[d.ref])),
    ),
    moderation: values(s.topics).filter(
      (q) =>
        q.state === "pending" &&
        reviewer(c, q) &&
        q.owner !== c.uid &&
        q.refs.every((k: string) => readable(c, s.evidence[k])),
    ),
    outcomes: values(s.issues).filter((i) => {
      const cl = s.claims[i.claim];
      return (
        i.outcome === "success" &&
        !i.verified &&
        !i.verifiedBy &&
        sees(c, i) &&
        i.owner !== c.uid &&
        (can(cl) ||
          (i.crossCommons && !!cl && pathAccess(s, c, cl) && reviewer(c, i)))
      );
    }),
    budgets: reviewableSpacesFor(s, c).map((product) => ({
      product,
      ...budget(s, product, c.now),
    })),
  };
}
export function challenge(s: State, c: Ctx, b: Obj) {
  const x = get(s, "claims", b.id);
  need(
    (x.reviewedBy || (x.state === "shared" && isLightShare(s, x.product))) &&
      pathAccess(s, c, x),
  );
  assertSpaceWritable(s, x.product);
  if (isCommons(s, x.product)) {
    check(
      !hasLocalPathLeak(b),
      "公共经验反例包含本机绝对路径或私有仓库地址，请先脱敏",
    );
  }
  dataText(b.reason);
  const e = b.ref ? get(s, "evidence", b.ref) : null;
  if (e)
    need(
      readable(c, e) &&
        e.product === x.product &&
        (isCommons(s, x.product)
          ? commonsReleaseFits(e.release, x.release)
          : e.release === x.release),
    );
  const k = hash(
    [x.id, b.ref || "", b.locator || "", b.reason.trim()].join("|"),
  );
  // hold（暂停生效经验并级联失效）仅限复核资格员工本人在网页确认；Agent 只产生候选争议。
  const canHold = c.web && !c.agent && c.user.validator === true;
  const hold = !!(
    canHold &&
    b.reproduced &&
    e?.live &&
    e.owner === c.uid &&
    e.product === x.product &&
    (isCommons(s, x.product)
      ? commonsReleaseFits(e.release, x.release)
      : e.release === x.release) &&
    !x.roots.includes(e.root)
  );
  const prior = s.disputes[k];
  if (prior && (!hold || !["question", "investigate"].includes(prior.state)))
    return { id: prior.id, state: prior.state };

  const openSimilar = values(s.disputes).find(
    (d) =>
      d.claim === x.id &&
      ["question", "investigate"].includes(d.state) &&
      (Boolean(b.ref && d.ref === b.ref) ||
        Boolean(b.locator && d.locator === b.locator) ||
        (d.owner === c.uid && reasonsOverlap(d.reason, b.reason))),
  );
  if (openSimilar && !hold) {
    openSimilar.mentions = Number(openSimilar.mentions || 1) + 1;
    openSimilar.lastAt = c.now;
    return {
      id: openSimilar.id,
      state: openSimilar.state,
      merged: true,
      duplicate: true,
    };
  }

  const d = openSimilar
    ? Object.assign(openSimilar, {
        state: "hold",
        reason: b.reason,
        ref: b.ref || openSimilar.ref,
        locator: b.locator || openSimilar.locator,
      })
    : put(s, "disputes", {
        id: k,
        claim: x.id,
        state: hold ? "hold" : e || b.locator ? "investigate" : "question",
        reason: b.reason,
        ref: b.ref,
        locator: b.locator,
        ...stamp(c),
      });
  if (hold) {
    invalidate(s, c, x.id, "出现同范围可复现反例");
    const holdEvent = d.id + ":hold";
    if (x.owner && x.owner !== c.uid)
      notice(s, x.owner, holdEvent, "dispute", x.id, c.now);
    for (const p of values(s.people))
      if (p.active && p.id !== x.owner && memberCanReviewSpace(s, p, x.product))
        notice(s, p.id, holdEvent, "dispute", x.id, c.now);
    return { id: d.id, state: d.state };
  }
  if (!openSimilar) {
    if (x.owner && x.owner !== c.uid)
      notice(s, x.owner, d.id, "dispute", x.id, c.now);
    for (const p of values(s.people))
      if (p.active && p.id !== x.owner && memberCanReviewSpace(s, p, x.product))
        notice(s, p.id, d.id, "dispute", x.id, c.now);
  }
  const deferred = Boolean(b.reproduced && !canHold);
  return {
    id: d.id,
    state: d.state,
    ...(deferred
      ? {
          holdDeferred: true,
          candidateOnly: true,
          hint: "反例已登记为候选争议，需具备复核资格的员工本人在网页确认后才会暂停该经验",
        }
      : {}),
  };
}
