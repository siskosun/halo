import {
  type Ctx,
  type Item,
  type State,
  Problem,
  allowedTask,
  need,
  reviewer,
  values,
} from "./model.ts";
import {
  decision,
  claimMetricGate,
  metricGate,
  isBlindIsolated,
  createBlindChecker,
  neutral,
  pathAccess,
  readable,
  sourceLive,
  unresolved,
} from "./knowledge.ts";
import { validUsage } from "./answer-scope.ts";
import { diffStructuredClaim, type ClaimComparable } from "./diff.ts";
import { isCommons, spaceKindOf } from "./commons.ts";
import { isLightShare, isVisibleShareClaim } from "./share-mode.ts";
import {
  type KnowledgeCheckAsset,
  type KnowledgePageView,
  type KnowledgePeerSignals,
  type KnowledgeRevisionLink,
  type KnowledgeSourceView,
  type KnowledgeVersionDiff,
  fmtKnowledgeTime,
  pageStateNames,
  renderKnowledgeHtml,
  renderKnowledgeMarkdown,
} from "../contracts/pages.ts";

export {
  type KnowledgePageView,
  type KnowledgeRevisionLink,
  type KnowledgeSourceView,
  renderKnowledgeHtml,
  renderKnowledgeMarkdown,
};

export type InspectKnowledgeInput = {
  series?: string;
  rev?: number;
  id?: string;
  task?: string;
  issue?: string;
  audit?: boolean;
};

const taskFitMessage = (status: string, t: Item) => {
  if (status === "ok") return "当前任务范围匹配，可显式核验取用该固化版本。";
  if (status === "outside")
    return `当前任务（${t.product} · ${t.release}）与本条经验适用范围不一致，不能直接迁移结论。`;
  if (status === "missing")
    return "当前任务缺少必要的版本、渠道、口径或人群维度，请补充任务范围后再核验。";
  if (status === "broken")
    return "本条经验依赖的上游结论当前不可用，暂不能取用。";
  return "本条经验当前处于不可取用状态，请查看状态说明或联系领域复核人。";
};

function parentsHealthy(
  s: State,
  c: Ctx,
  x: Item,
  seen = new Set<string>(),
): boolean {
  if (seen.has(x.id) || seen.size >= 128) return false;
  seen.add(x.id);
  for (const pid of x.parents ?? []) {
    const p = s.claims[pid];
    if (
      !p ||
      !pathAccess(s, c, p) ||
      claimMetricGate(s, c, p).blocked ||
      p.state !== "active" ||
      !p.reviewedBy ||
      (p.from ?? 0) > c.now ||
      (p.until ?? Infinity) <= c.now ||
      s.policies[p.product]?.frozen ||
      !p.refs.length ||
      p.refs.some(
        (r: string) =>
          !sourceLive(s, s.evidence[r]) ||
          s.evidence[r]?.voucherStatus === "mismatch",
      ) ||
      p.voucherStatus === "mismatch" ||
      values(s.disputes).some((d) => d.claim === p.id && d.state === "hold") ||
      !parentsHealthy(s, c, p, new Set(seen))
    )
      return false;
  }
  return true;
}

function computeStatus(
  s: State,
  c: Ctx,
  x: Item,
  latestActive?: Item,
): { statusLabel: string; usable: boolean; stopNotice?: string } {
  if (x.state === "redacted")
    return {
      statusLabel: "已合规擦除（不可取用）",
      usable: false,
      stopNotice:
        "该版本正文与字段已按合规要求不可逆擦除，仅保留编号与追溯链供受影响任务核查。",
    };
  if (x.state === "deprecated")
    return {
      statusLabel: "该系列已废弃（不可取用）",
      usable: false,
      stopNotice:
        "该系列已标记废弃，不能再作为可取用知识发放；如有替代系列，请手动前往并按目标任务重新核验。",
    };
  if (x.state === "withdrawn")
    return {
      statusLabel: "已撤回（不可取用）",
      usable: false,
      stopNotice:
        "该版本已撤回，不能再作为可取用知识发放；已登记的相关任务请在「引用与纠错」核查影响。",
    };
  if (x.state === "superseded")
    return {
      statusLabel: latestActive
        ? `已被第 ${latestActive.version} 版替代（当前旧版不可取用）`
        : "已被替代（不可取用）",
      usable: false,
      stopNotice: latestActive
        ? `当前查看的是第 ${x.version} 版历史记录；如需最新现行版，请手动前往第 ${latestActive.version} 版并重新核验。`
        : "该历史版本已被替代，不再作为可取用知识发放。",
    };
  if (x.state === "paused")
    return {
      statusLabel: "已暂停待重核（不可取用）",
      usable: false,
      stopNotice: "该版本已暂停发放，正在等待重新复核。",
    };
  if (x.state === "shared") {
    if (!isLightShare(s, x.product))
      return { statusLabel: "待复核", usable: false };
    if ((x.until ?? Infinity) <= c.now)
      return {
        statusLabel: "已过时（超出有效时段）",
        usable: false,
        stopNotice: `有效截止时间为 ${fmtKnowledgeTime(x.until)}，请先复查更新。`,
      };
    if (s.policies[x.product]?.frozen)
      return {
        statusLabel: "产品处于交接冻结期（暂停）",
        usable: false,
        stopNotice: "所属产品当前处于交接冻结期。",
      };
    if (values(s.disputes).some((d) => d.claim === x.id && d.state === "hold"))
      return {
        statusLabel: "已暂停（存在可复现反例）",
        usable: false,
        stopNotice: "该流程分享存在可复现反例争议，请先核实后再参考。",
      };
    if (
      !x.refs.length ||
      x.refs.some(
        (r: string) =>
          !sourceLive(s, s.evidence[r]) ||
          s.evidence[r]?.voucherStatus === "mismatch",
      ) ||
      x.voucherStatus === "mismatch"
    )
      return {
        statusLabel: "已暂停（原始依据失效）",
        usable: false,
        stopNotice: "关联依据已撤回或失效，请先核实更新。",
      };
    if (unresolved(s, x.id))
      return {
        statusLabel: "个人分享（有人标记过时/异议）",
        usable: true,
        stopNotice:
          "有同事标记了流程变化或异议，请在本地系统重点复验后再参考。",
      };
    return {
      statusLabel: "个人分享（跨部门直读）",
      usable: true,
    };
  }
  if (x.state !== "active")
    return {
      statusLabel: pageStateNames[x.state] || x.state,
      usable: false,
    };
  if ((x.until ?? Infinity) <= c.now)
    return {
      statusLabel: "已过时（超出有效时段）",
      usable: false,
      stopNotice: `有效截止时间为 ${fmtKnowledgeTime(x.until)}，当前已过时，请先复查更新。`,
    };
  if ((x.from ?? 0) > c.now)
    return {
      statusLabel: "尚未生效",
      usable: false,
      stopNotice: `生效时间为 ${fmtKnowledgeTime(x.from)}，当前尚未生效。`,
    };
  if (s.policies[x.product]?.frozen)
    return {
      statusLabel: "产品处于交接冻结期（暂停发放）",
      usable: false,
      stopNotice: "所属产品当前处于交接冻结期，暂不发放正式正文。",
    };
  if (
    x.promote &&
    (!x.shareFrom?.length ||
      !x.shareFrom.every((u: string) => x.shareDecisions?.[u]?.approved))
  )
    return {
      statusLabel: "等待来源责任人确认分享范围",
      usable: false,
      stopNotice: "推广申请尚未全部确认，暂不可取用。",
    };
  if (
    x.limitedInputs?.length ||
    !x.refs.length ||
    x.refs.some(
      (r: string) =>
        !sourceLive(s, s.evidence[r]) ||
        s.evidence[r]?.voucherStatus === "mismatch",
    ) ||
    x.voucherStatus === "mismatch"
  )
    return {
      statusLabel: "暂不可用（原始依据失效或凭证不符）",
      usable: false,
      stopNotice: "关联原始依据已撤回或凭证核验不符，暂停发放正文。",
    };
  if (values(s.disputes).some((d) => d.claim === x.id && d.state === "hold"))
    return {
      statusLabel: "存在未决争议（暂停发放）",
      usable: false,
      stopNotice: "该版本存在暂停中的反例争议，复核裁决前不发放正文。",
    };
  if (claimMetricGate(s, c, x).blocked)
    return {
      statusLabel: "指标契约已失效",
      usable: false,
      stopNotice: "指标契约已失效，暂不可取用。",
    };
  if (!parentsHealthy(s, c, x))
    return {
      statusLabel: "暂不可用（依赖的上游结论失效）",
      usable: false,
      stopNotice: "本条经验明确依赖的上游结论已失效或暂停，暂不能发放正文。",
    };
  if (unresolved(s, x.id))
    return {
      statusLabel: "现行已验证（存在待处理异议）",
      usable: true,
      stopNotice:
        "该版本当前有效，但存在尚未结案的异议，使用前请留意适用范围。",
    };
  return { statusLabel: "现行已验证", usable: true };
}

/**
 * Single authoritative server-side projection for /k/:series, /k/:series/revisions/:rev,
 * Markdown views, and inspect_knowledge API.
 * Strictly read-only (never creates issues or writes state).
 * Never exposes claim body, free-text limits, verify steps, or evidence excerpts
 * unless caller supplies a live-valid checkout issue_id bound to this user/client/task/version.
 */
function toComparable(s: State, x: Item): ClaimComparable {
  const refs = (x.refs ?? []) as string[];
  return {
    body: x.body || "",
    limits: x.limits,
    verify: x.verify,
    trigger: x.trigger,
    exceptions: x.exceptions,
    counter: x.counter,
    from: x.from,
    until: x.until,
    promote: Boolean(x.promote),
    channel: x.channel,
    metric: x.metric,
    cohort: x.cohort,
    refs,
    sources: refs
      .map((r) => s.evidence[r])
      .filter((e): e is Item => !!e)
      .map((e) => ({
        id: e.id,
        source: e.source,
        revision: e.revision,
        locator: e.locator,
        live: Boolean(e.live),
      })),
  };
}

function buildVersionDiff(
  s: State,
  c: Ctx,
  target: Item,
  visibleSeries: Item[],
): KnowledgeVersionDiff | undefined {
  const base =
    (target.base ? s.claims[target.base] : undefined) ??
    visibleSeries.find((y) => y.version < target.version);
  if (!base || base.id === target.id || !base.reviewedBy) return undefined;

  const baseSafeForText =
    !["withdrawn", "paused", "redacted"].includes(base.state) &&
    pathAccess(s, c, base) &&
    !isBlindIsolated(s, c, base);

  const diff = diffStructuredClaim(
    toComparable(s, base),
    toComparable(s, target),
  );
  const highlights: string[] = [];
  if (base.release !== target.release)
    highlights.push(`适用版本由 ${base.release} 变更为 ${target.release}`);
  if (diff.flags.scopeWidened)
    highlights.push("适用范围或维度较上一版发生变化，请核对是否放宽");
  if (diff.flags.exceptionsReduced)
    highlights.push("例外条件较上一版发生变更或删减");
  if (diff.flags.validityExtended) highlights.push("有效时段较上一版延长");
  if (diff.flags.evidenceWithdrawn)
    highlights.push("原版本关联的原始依据中存在已撤回来源");
  else if (diff.flags.evidenceChanged)
    highlights.push("原始依据集合较上一版发生变更");

  if (!baseSafeForText) {
    return {
      baseId: base.id,
      baseVersion: base.version,
      baseState: base.state,
      canShowTextDiff: false,
      restrictedReason:
        base.state === "redacted"
          ? "上一版已按合规要求擦除，仅展示结构化变更提示，不展示旧版正文差异。"
          : base.state === "withdrawn"
            ? "上一版已撤回，仅展示结构化变更提示，不展示旧版正文差异。"
            : "上一版包含当前无权访问的来源或处于盲审隔离，仅展示结构化变更提示，不展示旧版正文差异。",
      flags: diff.flags,
      highlights,
      hasAnyChange: diff.hasAnyChange,
    };
  }

  return {
    baseId: base.id,
    baseVersion: base.version,
    baseState: base.state,
    canShowTextDiff: true,
    flags: diff.flags,
    highlights,
    hasAnyChange: diff.hasAnyChange,
    fieldChanges: diff.fieldChanges,
    bodyDiff: diff.body,
  };
}

function computePeerSignals(s: State, target: Item): KnowledgePeerSignals {
  const refutedTasks = new Set<string>();
  for (const fb of values(s.feedback)) {
    if (fb.claim !== target.id || !["counter", "failed"].includes(fb.kind))
      continue;
    const linked = fb.issue ? s.issues[fb.issue] : undefined;
    if (
      target.authors?.includes(fb.owner) ||
      (linked && linked.task === target.task)
    )
      continue;
    refutedTasks.add(linked?.task || "u:" + fb.owner);
  }
  const byTask = new Map<string, Item>();
  for (const r of values(s.issues)) {
    if (r.claim !== target.id) continue;
    // Strictly exclude author self-vouching and same-task self-use
    if (target.authors?.includes(r.owner) || r.task === target.task) continue;
    if (
      !r.outcome ||
      r.outcome === "unknown" ||
      r.outcome === "unused" ||
      r.outcome === "pending"
    )
      continue;
    const prev = byTask.get(r.task);
    if (!prev || (r.at ?? 0) >= (prev.at ?? 0)) byTask.set(r.task, r);
  }
  let independentSuccess = 0;
  let reviewerVerified = 0;
  let notApplicable = 0;
  for (const [taskKey, r] of byTask.entries()) {
    if (r.outcome === "failed" || r.outcome === "counter") {
      refutedTasks.add(taskKey);
    } else if (refutedTasks.has(taskKey)) {
      continue;
    } else if (r.outcome === "success") {
      independentSuccess += 1;
      if (r.verified) reviewerVerified += 1;
    } else if (r.outcome === "na") {
      notApplicable += 1;
    }
  }
  const openDisputes = values(s.disputes).filter(
    (d) => d.claim === target.id && !["dismiss", "uphold"].includes(d.state),
  ).length;
  return {
    independentSuccess,
    reviewerVerified,
    refuted: refutedTasks.size,
    notApplicable,
    openDisputes,
  };
}

export function projectKnowledgePage(
  s: State,
  c: Ctx,
  input: InspectKnowledgeInput,
): KnowledgePageView {
  const blindCheck = createBlindChecker(s, c);
  let target: Item | undefined;
  let routeKind: "current" | "revision" = "current";
  if (input.id) {
    target = s.claims[input.id];
    routeKind = "revision";
  } else if (input.series && input.rev !== undefined) {
    target = s.claims[input.series + "@v" + input.rev];
    routeKind = "revision";
  } else if (input.series) {
    const candidates = values(s.claims)
      .filter(
        (x) =>
          x.series === input.series &&
          isVisibleShareClaim(s, x) &&
          pathAccess(s, c, x) &&
          !blindCheck(x),
      )
      .sort((a, b) => b.version - a.version);
    target =
      candidates.find((x) => x.state === "active") ??
      candidates.find((x) => x.state === "shared") ??
      candidates[0];
    routeKind = "current";
  }
  if (
    !target ||
    !isVisibleShareClaim(s, target) ||
    !pathAccess(s, c, target) ||
    blindCheck(target)
  ) {
    throw new Problem(404, "没有可查看的记录", "not_found");
  }

  const series = target.series;
  const currentUrl = "/k/" + encodeURIComponent(series);
  const revisionUrl = `${currentUrl}/revisions/${target.version}`;

  const visibleSeries = values(s.claims)
    .filter(
      (y) =>
        y.series === series &&
        isVisibleShareClaim(s, y) &&
        pathAccess(s, c, y) &&
        !blindCheck(y),
    )
    .sort((a, b) => b.version - a.version);
  const latestActive = visibleSeries.find((y) => y.state === "active");
  const revisions: KnowledgeRevisionLink[] = visibleSeries.map((y) => ({
    id: y.id,
    version: y.version,
    state: y.state,
    reviewedAt: y.reviewedAt ?? y.sharedAt ?? y.at,
    url: `${currentUrl}/revisions/${y.version}`,
    current: y.id === target!.id,
  }));

  const statusInfo = computeStatus(s, c, target, latestActive);
  const meta = neutral(target);
  const reviewerPerson = target.reviewedBy
    ? s.people[target.reviewedBy]
    : undefined;
  const ownerPerson = target.owner ? s.people[target.owner] : undefined;
  const ownerName = ownerPerson?.name || target.owner;
  const reviewedByName = target.reviewedBy
    ? reviewerPerson?.name || target.reviewedBy
    : "未交叉复核（个人分享）";
  const shareTier: "verified" | "shared" =
    target.state === "active" && target.reviewedBy ? "verified" : "shared";
  const peerSignals = computePeerSignals(s, target);

  let deprecatedTo: KnowledgePageView["deprecatedTo"];
  if (target.state === "deprecated" && target.replacementSeries) {
    const rep = values(s.claims)
      .filter(
        (y) =>
          y.series === target!.replacementSeries &&
          y.state === "active" &&
          y.reviewedBy &&
          pathAccess(s, c, y) &&
          !blindCheck(y),
      )
      .sort((a, b) => b.version - a.version)[0];
    if (rep) {
      const repMeta = neutral(rep);
      const repCur = "/k/" + encodeURIComponent(rep.series);
      deprecatedTo = {
        series: rep.series,
        version: rep.version,
        id: rep.id,
        product: rep.product,
        release: rep.release,
        subject: repMeta.subject,
        currentUrl: repCur,
        revisionUrl: `${repCur}/revisions/${rep.version}`,
      };
    }
  }

  let taskCheck: KnowledgePageView["taskCheck"];
  const effectiveTask = input.task ?? c.task;
  if (effectiveTask) {
    const t = s.tasks[effectiveTask];
    need(!!t && allowedTask(c, t), "无权访问该任务", 403);
    const crossCommons =
      isCommons(s, target.product) && !isCommons(s, t.product);
    const d = decision(s, c, target, t, new Set(), {
      allowCommons: crossCommons,
      blind: blindCheck,
      detailedMetricGate: true,
    });
    const cc = metricGate(s, c, target, {
      stage: "inspect_knowledge",
      target: target.id,
      audit: false,
    });
    const canCheckout = d === "ok" && !cc.blocked;
    taskCheck = {
      task: t.id,
      title: t.title,
      product: t.product,
      release: t.release,
      status: cc.blocked && d === "ok" ? "contract_conflict" : d,
      canCheckout,
      message:
        cc.blocked && d === "ok"
          ? "指标契约在严格模式下存在冲突或未登记版本，暂不可取用。"
          : crossCommons && d === "ok"
            ? "该条为公共经验主题域的跨业务通用经验，可在当前任务显式核验参考（独立于公司业务指标口径）。"
            : taskFitMessage(d, t),
    };
  }

  let authorized = false;
  let issueError: string | undefined;
  let content: KnowledgePageView["content"];
  if (input.issue) {
    const r = s.issues[input.issue];
    const t = r ? s.tasks[r.task] : undefined;
    const ownerMatch =
      !!r &&
      r.owner === c.uid &&
      (!effectiveTask || effectiveTask === r.task) &&
      r.client === c.client &&
      (c.web ? !r.agent : r.agent === (c.agent ?? null)) &&
      !!t &&
      allowedTask(c, t);
    if (!ownerMatch) {
      issueError =
        "取用凭证无效或不匹配当前身份，不能发放正文；请按当前任务重新核验取用。";
    } else if (r.claim !== target.id) {
      issueError =
        "取用凭证绑定的是其他固化版本，不能跨版本解锁当前页面；请对当前版本重新核验取用。";
    } else {
      const d = decision(s, c, target, t, new Set(), {
        allowCommons: r.crossCommons === true,
        blind: blindCheck,
        detailedMetricGate: true,
      });
      const cc = metricGate(s, c, target, {
        stage: "inspect_knowledge",
        target: r.id,
        audit: false,
        request: r.requestContract,
      });
      if (d !== "ok" || cc.blocked || !validUsage(target, t, r, c.now)) {
        issueError =
          cc.blocked && d === "ok"
            ? `指标契约未通过严格校验，已停止发放正文。${cc.contractCheck?.issues.map((i) => i.message).join("；")}`
            : `原取用记录已失效（${statusInfo.statusLabel}），不能再次发放正文。`;
      } else {
        authorized = true;
        const sources: KnowledgeSourceView[] = target.refs
          .map((refId: string) => s.evidence[refId])
          .filter((e: Item | undefined): e is Item => !!e && readable(c, e))
          .map((e: Item) => ({
            id: e.id,
            source: e.source,
            revision: e.revision,
            locator: e.locator,
            live: Boolean(e.live),
            ...(e.voucherStatus ? { voucherStatus: e.voucherStatus } : {}),
            excerpt: e.body,
          }));
        const versionDiff = buildVersionDiff(s, c, target, visibleSeries);
        content = {
          issueId: r.id,
          task: t.id,
          taskTitle: t.title,
          issuedAt: r.at,
          cited: Boolean(r.cited),
          body: target.body,
          limits: target.limits,
          verify: target.verify,
          trigger: target.trigger,
          ...(target.counter ? { counter: target.counter } : {}),
          ...(target.exceptions ? { exceptions: target.exceptions } : {}),
          ...(target.maintainer ? { maintainer: target.maintainer } : {}),
          ...(target.voucherStatus
            ? { voucherStatus: target.voucherStatus }
            : {}),
          ...(cc.contractCheck ? { contractCheck: cc.contractCheck } : {}),
          sources,
          ...(target.integrityHash
            ? { integrityHash: target.integrityHash }
            : {}),
          ...(target.capsule ? { capsule: target.capsule } : {}),
          ...(Array.isArray(target.checkAssets) && target.checkAssets.length
            ? { checkAssets: target.checkAssets as KnowledgeCheckAsset[] }
            : {}),
          ...(versionDiff ? { versionDiff } : {}),
        };
      }
    }
  }

  // Superseded body may be viewed ONLY for explicit human audit on web by authorized
  // reviewer or author — never by automated agents, never as usable/citable knowledge,
  // and never for withdrawn claims.
  const canAuditArchive =
    c.web &&
    target.state === "superseded" &&
    (reviewer(c, target) || target.owner === c.uid) &&
    pathAccess(s, c, target);
  let auditArchive: KnowledgePageView["auditArchive"];
  if (!authorized && input.audit === true && canAuditArchive) {
    auditArchive = {
      notice: "仅供审计参考：该历史版本已被替代，不得作为可取用知识直接引用。",
      body: target.body,
      limits: target.limits,
      verify: target.verify,
      trigger: target.trigger,
      ...(target.counter ? { counter: target.counter } : {}),
      ...(target.exceptions ? { exceptions: target.exceptions } : {}),
    };
  }

  const lightDirectOk =
    !authorized &&
    isLightShare(s, target.product) &&
    ["active", "shared"].includes(target.state) &&
    (!c.external || !target.restricted);
  let directContent: KnowledgePageView["directContent"];
  if (lightDirectOk) {
    const sources: KnowledgeSourceView[] = target.refs
      .map((refId: string) => s.evidence[refId])
      .filter((e: Item | undefined): e is Item => !!e && readable(c, e))
      .map((e: Item) => ({
        id: e.id,
        source: e.source,
        revision: e.revision,
        locator: e.locator,
        live: Boolean(e.live),
        ...(e.voucherStatus ? { voucherStatus: e.voucherStatus } : {}),
        excerpt: e.body,
      }));
    directContent = {
      notice:
        shareTier === "verified"
          ? "团队已复核的阅读材料。请先核对当前任务和适用时点，正式引用须另行取用。"
          : target.delegated
            ? "经委托由 Agent 发布的个人锦囊，未经独立复核，请先复验。"
            : "跨部门个人流程分享（未经交叉复核），请在本地系统自验后参考；如流程变化请点「标记过时/有反例」。",
      shareTier,
      body: target.body,
      limits: target.limits,
      verify: target.verify,
      trigger: target.trigger,
      ...(target.counter ? { counter: target.counter } : {}),
      ...(target.exceptions ? { exceptions: target.exceptions } : {}),
      ...(target.maintainer ? { maintainer: target.maintainer } : {}),
      ownerName,
      sources,
      ...(target.capsule ? { capsule: target.capsule } : {}),
      ...(Array.isArray(target.checkAssets) && target.checkAssets.length
        ? { checkAssets: target.checkAssets as KnowledgeCheckAsset[] }
        : {}),
    };
  }

  return {
    series,
    version: target.version,
    id: target.id,
    routeKind,
    currentUrl,
    revisionUrl,
    state: target.state,
    statusLabel: statusInfo.statusLabel,
    usable: statusInfo.usable,
    ...(meta.neutralTitle ? { neutralTitle: meta.neutralTitle } : {}),
    ...(meta.scenario ? { scenario: meta.scenario } : {}),
    spaceKind: spaceKindOf(s, target.product),
    ...(meta.subtopic ? { subtopic: meta.subtopic } : {}),
    subject:
      lightDirectOk && target.state === "shared" && !meta.neutralTitle
        ? target.body.slice(0, 60)
        : meta.subject,
    kind: target.kind,
    depts: target.depts,
    functions: target.functions,
    scope: {
      product: target.product,
      release: target.release,
      ...(target.channel ? { channel: target.channel } : {}),
      ...(target.metric ? { metric: target.metric } : {}),
      ...(target.cohort ? { cohort: target.cohort } : {}),
      ...(target.from ? { from: target.from } : {}),
      ...(target.until ? { until: target.until } : {}),
    },
    reviewedAt: target.reviewedAt ?? target.sharedAt ?? target.at,
    reviewedBy: target.reviewedBy ?? "",
    reviewedByName,
    shareTier,
    ...(target.owner ? { owner: target.owner } : {}),
    ...(ownerName ? { ownerName } : {}),
    ...(target.sharedAt ? { sharedAt: target.sharedAt } : {}),
    ...(target.state === "superseded" && latestActive
      ? {
          supersededBy: {
            version: latestActive.version,
            id: latestActive.id,
            currentUrl,
            revisionUrl: `${currentUrl}/revisions/${latestActive.version}`,
          },
        }
      : {}),
    ...(deprecatedTo ? { deprecatedTo } : {}),
    peerSignals,
    ...(!authorized &&
    taskCheck?.status === "outside" &&
    statusInfo.usable &&
    Array.isArray(target.checkGuide) &&
    target.checkGuide.length
      ? { crossScopeGuide: target.checkGuide as string[] }
      : {}),
    ...(statusInfo.stopNotice ? { stopNotice: statusInfo.stopNotice } : {}),
    revisions,
    ...(taskCheck ? { taskCheck } : {}),
    authorized,
    can_cite: authorized,
    ...(issueError ? { issueError } : {}),
    ...(content ? { content } : {}),
    canAuditArchive,
    ...(directContent ? { directContent } : {}),
    ...(auditArchive ? { auditArchive } : {}),
  };
}
