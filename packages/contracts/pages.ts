import {capsuleRows} from "./commons-templates.ts";
function renderCapsuleHtml(c:import("../domain/commons.ts").CapsuleData){
 return '<dl class="kv">'+capsuleRows(c).map(([k,v])=>`<dt>${escHtml(k)}</dt><dd class="prose">${escHtml(v)}</dd>`).join("")+'</dl>';
}
import { defaultSpaceName, sourceName, topicName } from "./display.ts";
import type { ContractCheckResult } from "../domain/metrics.ts";
import type { VoucherStatus } from "../domain/vouchers.ts";
import type { TextDiffResult } from "../domain/diff.ts";

export type KnowledgeVersionDiff = {
  baseId: string;
  baseVersion: number;
  baseState: string;
  canShowTextDiff: boolean;
  restrictedReason?: string;
  flags: {
    scopeWidened: boolean;
    exceptionsReduced: boolean;
    validityExtended: boolean;
    evidenceChanged: boolean;
    evidenceWithdrawn: boolean;
  };
  highlights: string[];
  hasAnyChange: boolean;
  fieldChanges?: {
    field: string;
    label: string;
    before: string;
    after: string;
    severity: "warn" | "info";
    note?: string;
  }[];
  bodyDiff?: TextDiffResult;
};

export type KnowledgeCheckAsset = {
  name: string;
  kind: "sql" | "command" | "checklist";
  content: string;
};

export type KnowledgePeerSignals = {
  independentSuccess: number;
  reviewerVerified: number;
  refuted: number;
  notApplicable: number;
  openDisputes: number;
};

export function peerFeedback(signals: KnowledgePeerSignals): string {
  if (!Object.values(signals).some(Boolean)) return "暂无独立复验反馈";
  return `验证有效 ${signals.independentSuccess} 次（人工复验确认 ${signals.reviewerVerified} 次） · 失败/反例 ${signals.refuted} 次 · 不适用 ${signals.notApplicable} 次 · 未结异议 ${signals.openDisputes} 条（按独立任务去重，不含作者自证）`;
}

export type KnowledgeRevisionLink = {
  id: string;
  version: number;
  state: string;
  reviewedAt: number;
  url: string;
  current: boolean;
};

export type KnowledgeSourceView = {
  id: string;
  source: string;
  revision: string;
  locator: string;
  live: boolean;
  voucherStatus?: VoucherStatus;
  excerpt: string;
};

export type KnowledgePageView = {
  series: string;
  version: number;
  id: string;
  routeKind: "current" | "revision";
  currentUrl: string;
  revisionUrl: string;
  state: string;
  statusLabel: string;
  usable: boolean;
  neutralTitle?: string;
  scenario?: string;
  spaceKind?: "business" | "commons";
  subtopic?: string;
  subject: string;
  kind: string;
  depts: string[];
  functions: string[];
  scope: {
    product: string;
    release: string;
    channel?: string;
    metric?: string;
    cohort?: string;
    from?: number;
    until?: number;
  };
  reviewedAt: number;
  reviewedBy: string;
  reviewedByName: string;
  shareTier?: "verified" | "shared";
  owner?: string;
  ownerName?: string;
  sharedAt?: number;
  supersededBy?: {
    version: number;
    id: string;
    currentUrl: string;
    revisionUrl: string;
  };
  deprecatedTo?: {
    series: string;
    version: number;
    id: string;
    product: string;
    release: string;
    subject: string;
    currentUrl: string;
    revisionUrl: string;
  };
  peerSignals: KnowledgePeerSignals;
  crossScopeGuide?: string[];
  stopNotice?: string;
  revisions: KnowledgeRevisionLink[];
  taskCheck?: {
    task: string;
    title: string;
    product: string;
    release: string;
    status: string;
    canCheckout: boolean;
    message: string;
  };
  authorized: boolean;
  can_cite: boolean;
  issueError?: string;
  content?: {
    issueId: string;
    task: string;
    taskTitle: string;
    issuedAt: number;
    cited: boolean;
    body: string;
    limits: string;
    verify: string;
    trigger: string;
    counter?: string;
    exceptions?: string;
    maintainer?: string;
    voucherStatus?: VoucherStatus;
    contractCheck?: ContractCheckResult;
    sources: KnowledgeSourceView[];
    integrityHash?: string;
    capsule?: import("../domain/commons.ts").CapsuleData;
    checkAssets?: KnowledgeCheckAsset[];
    versionDiff?: KnowledgeVersionDiff;
  };
  canAuditArchive: boolean;
  directContent?: {
    notice: string;
    shareTier: "verified" | "shared";
    body: string;
    limits: string;
    verify: string;
    trigger: string;
    counter?: string;
    exceptions?: string;
    maintainer?: string;
    ownerName?: string;
    sources: KnowledgeSourceView[];
    capsule?: import("../domain/commons.ts").CapsuleData;
    checkAssets?: KnowledgeCheckAsset[];
  };
  auditArchive?: {
    notice: string;
    body: string;
    limits: string;
    verify: string;
    trigger: string;
    counter?: string;
    exceptions?: string;
  };
};

export const fmtKnowledgeTime = (n?: number) =>
  n
    ? new Date(n)
        .toLocaleString("zh-CN", {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        })
        .replaceAll("/", "-")
    : "—";

const kindNames: Record<string, string> = {
  fact: "事实",
  method: "方法",
  policy: "规则",
  cause: "归因",
  recommendation: "建议",
  summary: "摘要",
  lesson: "教训",
  case: "案例",
};

export const pageStateNames: Record<string, string> = {
  active: "现行已验证",
  shared: "个人分享（跨部门直读）",
  superseded: "已被替代",
  deprecated: "已废弃",
  withdrawn: "已撤回",
  redacted: "已合规擦除",
  paused: "已暂停待重核",
  pending: "待复核",
  rejected: "已拒绝",
};

function escHtml(v: unknown): string {
  return String(v ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function fullUrl(origin: string, path: string): string {
  return origin ? origin.replace(/\/$/, "") + path : path;
}

export function knowledgeScopeRows(view: KnowledgePageView): [string, string][] {
  const rows: [string, string][] = [
    [view.spaceKind === "commons" ? "公共主题域" : "产品", view.scope.product],
    [view.spaceKind === "commons" ? "技术栈/环境" : "版本", view.scope.release],
    ...(view.subtopic ? [["受控子专题", view.subtopic] as [string, string]] : []),
    ["类型", kindNames[view.kind] || view.kind],
    ["部门 / 职能", `${view.depts.join("、")} / ${view.functions.join("、")}`],
  ];
  if (view.scope.channel) rows.push(["渠道", view.scope.channel]);
  if (view.scope.metric) rows.push(["指标口径", view.scope.metric]);
  if (view.scope.cohort) rows.push(["对象群体", view.scope.cohort]);
  if (view.scope.from || view.scope.until)
    rows.push([
      "有效时段",
      `${fmtKnowledgeTime(view.scope.from)} ～ ${fmtKnowledgeTime(view.scope.until)}`,
    ]);
  return rows;
}

/**
 * Single-source Markdown renderer derived exclusively from KnowledgePageView.
 * Guaranteed identical authorization boundary to HTML and JSON API.
 */
export function renderKnowledgeMarkdown(
  view: KnowledgePageView,
  origin = "",
): string {
  const lines: string[] = [];
  const c = view.content;
  const dc = !view.authorized ? view.directContent : undefined;
  const heading = view.authorized && c ? c.body : dc ? dc.body : view.subject;

  // Historical / non-usable warnings MUST appear BEFORE the title or any content.
  if (!view.usable) {
    lines.push(`> **⚠ 不可取用 · ${view.statusLabel}**`);
    if (view.supersededBy) {
      lines.push(
        `> **已被新版替代**：最新现行版为第 ${view.supersededBy.version} 版（[\`${view.supersededBy.currentUrl}\`](${fullUrl(origin, view.supersededBy.currentUrl)}) / [固化地址](${fullUrl(origin, view.supersededBy.revisionUrl)})），本页不自动跳转。`,
      );
    }
    if (view.deprecatedTo) {
      lines.push(
        `> **已废弃并指向替代系列**：替代系列为 ${view.deprecatedTo.product} · ${view.deprecatedTo.release}「${view.deprecatedTo.subject}」（[\`${view.deprecatedTo.currentUrl}\`](${fullUrl(origin, view.deprecatedTo.currentUrl)})），本页不自动跳转，请按目标任务范围重新核验。`,
      );
    }
    if (view.stopNotice) {
      lines.push(`> **状态说明**：${view.stopNotice}`);
    }
    if (view.issueError) {
      lines.push(`> **凭证提示**：${view.issueError}`);
    }
    lines.push("");
  }

  lines.push(`# ${heading}`);
  lines.push("");
  lines.push(
    `> 经验版本：\`${view.id}\`（第 ${view.version} 版） · 状态：**${view.statusLabel}** · 最后核验：${fmtKnowledgeTime(view.reviewedAt)}（${view.reviewedByName}）`,
  );
  if (view.authorized && c) {
    lines.push(
      `> 本次已核验取用：任务 \`${c.task}\`（${c.taskTitle}） · 发放凭证 \`${c.issueId}\` · 可正式引用`,
    );
  } else if (dc) {
    lines.push(`> **轻量分享直读**：${dc.notice}`);
  } else {
    lines.push(
      "> **未核验预览（不计入引用台账）**：仅展示中性题面、结构化范围与状态；正式正文需绑定任务并显式调用 `checkout_knowledge` 通过核验后发放。",
    );
  }
  if (view.usable && view.issueError) {
    lines.push(`> **凭证提示**：${view.issueError}`);
  }
  if (view.usable && view.stopNotice) {
    lines.push(`> **状态说明**：${view.stopNotice}`);
  }
  lines.push("");

  // Section 1: 结论与适用条件
  lines.push(
    view.authorized && c
      ? "## 1. 结论与适用条件"
      : dc
        ? "## 1. 流程/口径经验与适用边界"
        : "## 1. 适用条件（未核验）",
  );
  lines.push("");
  if (view.authorized && c) {
    lines.push(`- **一句话结论**：${c.body}`);
    lines.push(`- **适用范围与限制**：${c.limits}`);
    if (c.exceptions) lines.push(`- **例外条件**：${c.exceptions}`);
    if (c.counter) lines.push(`- **已知反例**：${c.counter}`);
    if (c.contractCheck && c.contractCheck.status !== "consistent") {
      lines.push(
        `- **指标契约提示（${c.contractCheck.status}）**：${c.contractCheck.issues.map((i) => i.message).join("；")}`,
      );
    }
  } else if (dc) {
    lines.push(`- **经验要点**：${dc.body}`);
    lines.push(`- **适用范围与前提**：${dc.limits}`);
    lines.push(`- **本地核实/操作步骤**：${dc.verify}`);
    if(dc.capsule) for(const [k,v] of capsuleRows(dc.capsule))lines.push(`- **${k}**：${v}`);
    if (dc.exceptions) lines.push(`- **例外条件**：${dc.exceptions}`);
    if (dc.counter) lines.push(`- **已知反例/坑点**：${dc.counter}`);
  } else {
    lines.push(`- **中性题面**：${view.subject}`);
    if (view.scenario) lines.push(`- **适用场景**：${view.scenario}`);
  }
  for (const [k, v] of knowledgeScopeRows(view)) {
    lines.push(`- **${k}**：${v}`);
  }
  lines.push("");

  // Section 2: 状态与核验日期
  lines.push("## 2. 状态与核验日期");
  lines.push("");
  lines.push(`- **当前状态**：${view.statusLabel}（\`${view.state}\`）`);
  lines.push(`- **最后核验日期**：${fmtKnowledgeTime(view.reviewedAt)}`);
  lines.push(`- **复核人**：${view.reviewedByName}`);
  lines.push(
    `- **独立任务反馈（不含作者自证）**：验证有效 ${view.peerSignals.independentSuccess} 次（人工复验确认 ${view.peerSignals.reviewerVerified} 次） · 失败/反例 ${view.peerSignals.refuted} 次 · 不适用 ${view.peerSignals.notApplicable} 次 · 未结异议 ${view.peerSignals.openDisputes} 条`,
  );
  if (view.authorized && c) {
    lines.push(`- **复查条件**：${c.trigger}`);
    if (c.maintainer) lines.push(`- **维护部门**：${c.maintainer}`);
    if (c.voucherStatus) lines.push(`- **凭证校验状态**：${c.voucherStatus}`);
    if (c.integrityHash)
      lines.push(`- **完整性清单摘要**：\`sha256:${c.integrityHash}\``);
  }
  lines.push("");

  // Section 3: 操作与验收 / 如何核验取用
  if (view.authorized && c) {
    lines.push("## 3. 操作与验收");
    lines.push("");
    lines.push(c.verify);
    lines.push("");
    if (c.checkAssets?.length) {
      lines.push("### 附带只读验证资产（已纳入完整性摘要）");
      lines.push("");
      for (const a of c.checkAssets) {
        lines.push(`- **${a.name}**（\`${a.kind}\`）`);
        lines.push("```");
        lines.push(a.content);
        lines.push("```");
      }
      lines.push("");
    }
    if (c.capsule) {
      for(const [k,v] of capsuleRows(c.capsule))lines.push(`- **${k}**：${v}`);
      lines.push("");
    }
    lines.push(
      `- 登记引用：\`POST /api/cite\`（\`id=${c.issueId}\`, \`task=${c.task}\`）`,
    );
    lines.push(
      `- 关联交付物：\`POST /api/bind_artifact\`（\`id=${c.issueId}\`, \`task=${c.task}\`）`,
    );
    lines.push(`- 发现反例：\`POST /api/challenge\`（\`id=${view.id}\`）`);
  } else {
    lines.push("## 3. 如何核验并获取正文");
    lines.push("");
    if (view.taskCheck) {
      lines.push(
        `- **当前任务预检（\`${view.taskCheck.task}\` · ${view.taskCheck.product} · ${view.taskCheck.release}）**：${view.taskCheck.message}`,
      );
    }
    if (view.crossScopeGuide?.length) {
      lines.push("");
      lines.push("### 跨版本通用核查路径（不含旧版结论，请在目标版本独立复验）");
      for (const step of view.crossScopeGuide) lines.push(`- ${step}`);
      lines.push("");
    }
    if (view.usable) {
      lines.push(
        `- 显式核验取用：\`POST /api/checkout_knowledge\`，参数 \`{"task":"<任务编号>","id":"${view.id}","request":"<唯一请求号>"}\``,
      );
      lines.push(
        `- 取得 \`issue_id\` 后访问 \`${fullUrl(origin, `${view.revisionUrl}.md?issue=<issue_id>`)}\` 或页面 \`${fullUrl(origin, `${view.revisionUrl}?issue=<issue_id>`)}\` 读取同源获准正文。`,
      );
    } else {
      lines.push(
        "- 该固化版本当前不可取用，无法通过 `checkout_knowledge` 签发正文。",
      );
    }
  }
  lines.push("");

  // Section 4: 依据与变更
  lines.push("## 4. 依据与变更");
  lines.push("");
  if (view.authorized && c) {
    if (c.sources.length) {
      for (const src of c.sources) {
        const liveTag = src.live ? "来源有效" : "已撤回";
        lines.push(
          `- **${src.source} · 版本 ${src.revision} · ${src.locator}**（${liveTag}，编号 \`${src.id}\`）`,
        );
        lines.push(`  > ${src.excerpt.replaceAll(/\r?\n/g, "\n  > ")}`);
      }
      lines.push("");
    }
  } else {
    lines.push("- 原始依据摘录仅在任务核验取用后展示。");
    lines.push("");
  }
  if (view.authorized && c?.versionDiff) {
    const vd = c.versionDiff;
    lines.push(
      `### 较第 ${vd.baseVersion} 版变更（基线状态：${pageStateNames[vd.baseState] || vd.baseState}）`,
    );
    lines.push("");
    if (vd.highlights.length) {
      for (const h of vd.highlights) lines.push(`- **风险提示**：${h}`);
    } else if (!vd.hasAnyChange) {
      lines.push("- 正文与结构化字段较上一版无变化。");
    }
    if (!vd.canShowTextDiff && vd.restrictedReason) {
      lines.push(`- ${vd.restrictedReason}`);
    }
    if (vd.canShowTextDiff && vd.fieldChanges?.length) {
      for (const fc of vd.fieldChanges) {
        lines.push(
          `- **${fc.label}**${fc.note ? `（${fc.note}）` : ""}：\`${fc.before}\` → \`${fc.after}\``,
        );
      }
    }
    lines.push("");
  }
  lines.push(`- 当前版稳定地址：${fullUrl(origin, view.currentUrl)}`);
  lines.push(`- 本固化版地址：${fullUrl(origin, view.revisionUrl)}`);
  if (view.revisions.length) {
    lines.push("- 同系列版本记录：");
    for (const r of view.revisions) {
      lines.push(
        `  - 第 ${r.version} 版（${pageStateNames[r.state] || r.state}，核验于 ${fmtKnowledgeTime(r.reviewedAt)}）：${fullUrl(origin, r.url)}${r.current ? " ← 当前查看" : ""}`,
      );
    }
  }

  if (view.auditArchive) {
    lines.push("");
    lines.push("## 审计归档（仅供审计，不可引用）");
    lines.push("");
    lines.push(`> ${view.auditArchive.notice}`);
    lines.push("");
    lines.push(`- 历史结论：${view.auditArchive.body}`);
    lines.push(`- 历史适用范围：${view.auditArchive.limits}`);
    lines.push(`- 历史核实方法：${view.auditArchive.verify}`);
    lines.push(`- 历史复查条件：${view.auditArchive.trigger}`);
    if (view.auditArchive.exceptions)
      lines.push(`- 历史例外：${view.auditArchive.exceptions}`);
    if (view.auditArchive.counter)
      lines.push(`- 历史反例：${view.auditArchive.counter}`);
  }

  return lines.join("\n") + "\n";
}

/**
 * Single-source semantic HTML renderer derived exclusively from KnowledgePageView.
 * Readable without executing JavaScript; contains zero <script> tags.
 */
export function renderKnowledgeHtml(
  view: KnowledgePageView,
  origin = "",
): string {
  const c = view.content;
  const dc = !view.authorized ? view.directContent : undefined;
  const heading = view.authorized && c ? c.body : dc ? dc.body : topicName(view.subject);
  const spaHash =
    view.routeKind === "revision"
      ? `/#k/${encodeURIComponent(view.series)}/revisions/${view.version}`
      : `/#k/${encodeURIComponent(view.series)}`;
  const mdLink =
    view.authorized && c
      ? `${view.revisionUrl}.md?issue=${encodeURIComponent(c.issueId)}`
      : `${view.routeKind === "revision" ? view.revisionUrl : view.currentUrl}.md`;

  const topBanners: string[] = [];
  const bannerParts: string[] = [];
  if (!view.usable) {
    topBanners.push(
      `<div class="banner warn" role="alert"><strong>不可取用 · ${escHtml(view.statusLabel)}</strong></div>`,
    );
  }
  if (view.supersededBy) {
    const html = `<div class="banner warn"><strong>该版本已被第 ${view.supersededBy.version} 版替代</strong>（本页不自动跳转）：<a href="${escHtml(view.supersededBy.currentUrl)}">前往最新现行版</a> · <a href="${escHtml(view.supersededBy.revisionUrl)}">第 ${view.supersededBy.version} 版固化地址</a></div>`;
    if (!view.usable) topBanners.push(html);
    else bannerParts.push(html);
  }
  if (view.deprecatedTo) {
    const html = `<div class="banner warn"><strong>该系列已废弃</strong>（本页不自动跳转）：替代系列为 ${escHtml(defaultSpaceName(view.deprecatedTo.product))} · ${escHtml(view.deprecatedTo.release)}「${escHtml(topicName(view.deprecatedTo.subject))}」——<a href="${escHtml(view.deprecatedTo.currentUrl)}">手动前往替代系列</a></div>`;
    if (!view.usable) topBanners.push(html);
    else bannerParts.push(html);
  }
  if (view.stopNotice) {
    const html = `<div class="banner ${view.usable ? "info" : "warn"}"><strong>状态提示：</strong>${escHtml(view.stopNotice)}</div>`;
    if (!view.usable) topBanners.push(html);
    else bannerParts.push(html);
  }
  if (view.issueError) {
    const html = `<div class="banner warn" role="alert"><strong>取用凭证未通过：</strong>${escHtml(view.issueError)}</div>`;
    if (!view.usable) topBanners.push(html);
    else bannerParts.push(html);
  }
  if (!view.authorized && dc) {
    bannerParts.push(
      `<div class="banner ${dc.shareTier === "verified" ? "ok" : "info"}"><strong>${dc.shareTier === "verified" ? "团队已确认 · 直读" : "跨部门流程分享 · 直读"}：</strong>${escHtml(dc.notice)}</div>`,
    );
  } else if (!view.authorized) {
    bannerParts.push(
      `<div class="banner info"><strong>未核验预览（不计入引用台账）：</strong>当前仅展示中性题面、结构化适用范围与状态，不含正文与依据摘录。<a href="${escHtml(spaHash)}">打开工作台选择任务并核验取用 →</a></div>`,
    );
  } else if (c) {
    bannerParts.push(
      `<div class="banner ok"><strong>已按任务核验通过：</strong>${escHtml(c.taskTitle)} · 本固化版可正式引用。</div>`,
    );
  }

  const kvHtml = (rows: [string, string][]) =>
    `<dl class="kv">${rows
      .map(([k, v]) => `<dt>${escHtml(k)}</dt><dd>${escHtml(v)}</dd>`)
      .join("")}</dl>`;

  const sec1Rows: [string, string][] =
    view.authorized && c
      ? [
          ["适用范围与限制", c.limits],
          ...knowledgeScopeRows(view),
          ...(c.exceptions
            ? ([["例外条件", c.exceptions]] as [string, string][])
            : []),
          ...(c.counter
            ? ([["已知反例", c.counter]] as [string, string][])
            : []),
        ]
      : dc
        ? [
            ["适用范围与前提", dc.limits],
            ...knowledgeScopeRows(view),
            ...(dc.exceptions
              ? ([["例外条件", dc.exceptions]] as [string, string][])
              : []),
            ...(dc.counter
              ? ([["已知反例/坑点", dc.counter]] as [string, string][])
              : []),
          ]
        : [
            ...(view.scenario
              ? ([["适用场景", view.scenario]] as [string, string][])
              : []),
            ...knowledgeScopeRows(view),
          ];

  const sec2Rows: [string, string][] = [
    ["当前状态", view.statusLabel],
    [view.shareTier === "shared" ? "分享日期" : "最后核验日期", fmtKnowledgeTime(view.reviewedAt)],
    view.shareTier === "shared"
      ? (["分享人", view.ownerName || view.owner || "团队成员"] as [string, string])
      : (["复核人", view.reviewedByName] as [string, string]),
    ["独立任务反馈", peerFeedback(view.peerSignals)],
    ...(view.authorized && c
      ? ([
          ["复查条件", c.trigger],
          ...(c.maintainer ? [["维护部门", c.maintainer]] : []),
          ...(c.voucherStatus ? [["凭证状态", c.voucherStatus]] : []),

        ] as [string, string][])
      : []),
  ];

  const capsuleHtml =
    view.authorized && c?.capsule
      ? renderCapsuleHtml(c.capsule)
      : "";

  const assetsHtml =
    view.authorized && c?.checkAssets?.length
      ? c.checkAssets
          .map(
            (a) =>
              `<div class="ev"><div class="ev-head"><strong>${escHtml(a.name)}</strong><span>${escHtml(a.kind)}</span></div><pre>${escHtml(a.content)}</pre></div>`,
          )
          .join("")
      : "";

  const guideHtml =
    !view.authorized && view.crossScopeGuide?.length
      ? `<div class="ev"><strong>跨版本通用核查路径（不含旧版结论，请在目标版本独立复验）</strong><ul>${view.crossScopeGuide.map((s) => `<li>${escHtml(s)}</li>`).join("")}</ul></div>`
      : "";

  const foldCapsule = (html: string) =>
    html ? `<details open class="fold"><summary>环境、排障与实测细节</summary>${html}</details>` : "";
  const sec3Html =
    view.authorized && c
      ? `<p class="prose">${escHtml(c.verify)}</p>
${foldCapsule(capsuleHtml)}
${assetsHtml}
<p class="muted">可在工作台登记引用、关联交付物或报告反例。</p>`
      : dc
        ? `<p class="prose">${escHtml(dc.verify)}</p>
${foldCapsule(dc.capsule ? renderCapsuleHtml(dc.capsule) : "")}
<p class="muted">本经验为轻量跨部门流程分享，正文可直接参考，请在本地系统复验；只有需要登记正式引用或关联交付物时才需绑定任务核验。如流程已变更或有反例，可在 <a href="${escHtml(spaHash)}">星环茶室工作台</a> 标记过时/反例。</p>`
        : `${
            view.taskCheck
              ? `<div class="banner ${view.taskCheck.canCheckout ? "ok" : "warn"}"><strong>当前任务预检（${escHtml(defaultSpaceName(view.taskCheck.product))} · ${escHtml(view.taskCheck.release)}）：</strong>${escHtml(view.taskCheck.message)}</div>`
              : ""
          }${guideHtml}${
            view.usable
              ? `<p>请先选择工作任务，在 <a href="${escHtml(spaHash)}">星环茶室工作台</a> 中点击「按当前任务核验取用」。</p>`
              : `<p>当前固化版本不可取用。</p>`
          }`;

  const sourcesHtml =
    view.authorized && c
      ? c.sources.length
        ? c.sources
            .map(
              (src) =>
                `<div class="ev"><div class="ev-head"><strong>${escHtml(sourceName(src))}</strong><span>${src.live ? "来源有效" : "已撤回"}</span></div><p>${escHtml(src.excerpt)}</p><details><summary>来源详情</summary><p>${escHtml(src.source)} · ${escHtml(src.revision)} · ${escHtml(src.locator)}</p><code>${escHtml(src.id)}</code></details></div>`,
            )
            .join("")
        : `<p class="muted">暂无可展示的原始依据。</p>`
      : dc && dc.sources.length
        ? dc.sources
            .map(
              (src) =>
                `<div class="ev"><div class="ev-head"><strong>${escHtml(sourceName(src))}</strong><span>${src.live ? "来源有效" : "已撤回"}</span></div><p>${escHtml(src.excerpt)}</p><details><summary>来源详情</summary><p>${escHtml(src.source)} · ${escHtml(src.revision)} · ${escHtml(src.locator)}</p><code>${escHtml(src.id)}</code></details></div>`,
            )
            .join("")
        : `<p class="muted">原始依据摘录仅在任务核验取用后展示。</p>`;

  const revisionsHtml = view.revisions
    .map(
      (r) =>
        `<li><a href="${escHtml(r.url)}">第 ${r.version} 版</a> · ${escHtml(pageStateNames[r.state] || r.state)} · 核验于 ${escHtml(fmtKnowledgeTime(r.reviewedAt))}${r.current ? " <strong>（当前查看）</strong>" : ""}</li>`,
    )
    .join("");

  const versionDiffHtml =
    view.authorized && c?.versionDiff
      ? `<div class="ev">
<div class="ev-head"><strong>较第 ${c.versionDiff.baseVersion} 版变更</strong><span>基线状态：${escHtml(pageStateNames[c.versionDiff.baseState] || c.versionDiff.baseState)}</span></div>
${c.versionDiff.highlights.length ? `<ul>${c.versionDiff.highlights.map((h) => `<li><strong>${escHtml(h)}</strong></li>`).join("")}</ul>` : !c.versionDiff.hasAnyChange ? `<p class="muted">正文与结构化字段均无变化。</p>` : ""}
${!c.versionDiff.canShowTextDiff && c.versionDiff.restrictedReason ? `<p class="muted">${escHtml(c.versionDiff.restrictedReason)}</p>` : ""}
${c.versionDiff.canShowTextDiff && c.versionDiff.fieldChanges?.length ? `<ul>${c.versionDiff.fieldChanges.map((fc) => `<li><strong>${escHtml(fc.label)}</strong>${fc.note ? `（${escHtml(fc.note)}）` : ""}：<code>${escHtml(fc.before)}</code> → <code>${escHtml(fc.after)}</code></li>`).join("")}</ul>` : ""}
</div>`
      : "";

  const auditHtml = view.auditArchive
    ? `<section class="card audit">
<h2>审计归档（仅供审计，不可引用）</h2>
<div class="banner warn">${escHtml(view.auditArchive.notice)}</div>
${kvHtml([
  ["历史结论", view.auditArchive.body],
  ["历史适用范围", view.auditArchive.limits],
  ["历史核实方法", view.auditArchive.verify],
  ["历史复查条件", view.auditArchive.trigger],
  ...(view.auditArchive.exceptions
    ? ([["历史例外", view.auditArchive.exceptions]] as [string, string][])
    : []),
  ...(view.auditArchive.counter
    ? ([["历史反例", view.auditArchive.counter]] as [string, string][])
    : []),
])}
</section>`
    : "";

  const contractWarn =
    view.authorized &&
    c?.contractCheck &&
    c.contractCheck.status !== "consistent"
      ? `<div class="banner warn"><strong>指标契约提示（${escHtml(c.contractCheck.status)}）：</strong>${escHtml(c.contractCheck.issues.map((i) => i.message).join("；"))}</div>`
      : "";

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/png" href="/brand/favicon-64.png">
<title>${escHtml(heading)} · 星环茶室</title>
<style>
:root{color:#231B52;background:#F7F8FC;font-family:"Inter","Plus Jakarta Sans","PingFang SC","HarmonyOS Sans SC","Microsoft YaHei UI",sans-serif;font-size:15px}
*{box-sizing:border-box}
body{margin:0;line-height:1.7;background:#F7F8FC;color:#231B52}
.wrap{max-width:860px;margin:0 auto;padding:28px 20px 64px}
.bar{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;margin-bottom:18px;font-size:13px;color:#6E728A}
.barBrand{display:inline-flex;align-items:center;gap:8px}
.barBrand img{width:28px;height:28px;object-fit:contain;border-radius:8px;background:#F3F1FE;padding:2px;border:1px solid #E5E0FA}
.bar a{color:#523EE8;text-decoration:none;font-weight:600}
.bar a:hover{text-decoration:underline;color:#422FCD}
.card{background:#FFFFFF;border:1px solid #ECEEF6;border-radius:16px;padding:24px 26px;margin-bottom:18px;box-shadow:0 2px 10px rgba(35,27,82,0.03)}
h1{margin:0 0 10px;font-size:23px;line-height:1.45;color:#231B52}
h2{margin:0 0 12px;font-size:17px;color:#231B52}
p{margin:8px 0;color:#3A3D52;max-width:72ch;white-space:pre-wrap}
.muted{color:#6E728A;font-size:13px}
.meta{font-size:13px;color:#6E728A;margin-bottom:14px}
.badge{display:inline-block;padding:3px 9px;border-radius:7px;font-size:12px;font-weight:600;background:#EEF0FA;color:#5A638A;margin-right:8px}
.badge.ok{background:#E6F8F0;color:#176B4C}
.badge.warn{background:#FDF1DB;color:#8C5B0C}
.banner{padding:11px 14px;border-radius:12px;margin:10px 0;font-size:14px}
.banner.ok{background:#E6F8F0;color:#176B4C}
.banner.warn{background:#FDF1DB;color:#8C5B0C}
.banner.info{background:#F3F1FE;color:#3D2EB8}
.banner a{color:inherit;font-weight:650}
.kv{display:grid;grid-template-columns:118px minmax(0,1fr);gap:7px 14px;margin:10px 0}
.kv dt{color:#6E728A;font-size:13px;font-weight:600}
.kv dd{margin:0;color:#3A3D52;font-size:14px;overflow-wrap:anywhere}
.ev{background:#F7F8FC;border-left:3px solid #C9C2F5;border-radius:0 10px 10px 0;padding:11px 14px;margin:10px 0}
.ev-head{display:flex;flex-wrap:wrap;justify-content:space-between;gap:8px;font-size:14px;color:#231B52}
code{font:13px/1.6 Consolas,monospace;background:#F3F1FE;color:#3D2EB8;padding:1px 5px;border-radius:6px}
pre{font:13px/1.6 Consolas,monospace;background:#FFFFFF;border:1px solid #ECEEF6;border-radius:10px;padding:10px 12px;white-space:pre-wrap;overflow:auto;margin:8px 0 0}
ul{margin:8px 0;padding-left:20px}
li{margin:5px 0;color:#3A3D52}
a{color:#523EE8}
.audit{border-color:#F6D28B;background:#FFFDF8}
.skip{position:fixed;top:-60px;left:16px;background:#3D2EB8;color:#FFFFFF;padding:8px 14px;border-radius:8px;z-index:20;text-decoration:none}
.skip:focus{top:12px}
.ctaRow{display:flex;flex-wrap:wrap;gap:10px;margin-top:14px}
.btnPrimary{display:inline-block;background:#3D2EB8;color:#FFFFFF;padding:9px 16px;border-radius:10px;font-weight:600;text-decoration:none}
.btnLink{display:inline-block;border:1px solid #D8DCF0;background:#F7F8FC;color:#3D2EB8;padding:9px 14px;border-radius:10px;font-weight:600;text-decoration:none}
.fold{border:1px solid #E5E8F3;border-radius:10px;padding:0 14px;margin:10px 0;background:#FBFBFE}
.fold>summary{padding:11px 0;font-weight:600;color:#231B52}
.fold .kv{margin-bottom:14px}
summary:focus-visible,.skip:focus-visible,a:focus-visible{outline:3px solid #5B4CE6;outline-offset:3px}
@media(max-width:640px){.kv{grid-template-columns:1fr;gap:2px}.kv dd{margin-bottom:8px}.card{padding:18px}}
</style>
</head>
<body>
<a class="skip" href="#content">跳到正文内容</a>
<main id="content" class="wrap" tabindex="-1">
<nav class="bar" aria-label="导航">
  <div class="barBrand"><img src="/brand/logo-mark.png" alt="星环茶室"><a href="${escHtml(spaHash)}">← 在星环茶室工作台打开</a></div>
  <div>
    <a href="${escHtml(view.currentUrl)}">当前版地址</a> ·
    <a href="${escHtml(view.revisionUrl)}">本固化版地址</a> ·
    <a href="${escHtml(mdLink)}">同源 Markdown</a>
  </div>
</nav>
<section class="card">
  ${topBanners.join("")}
  <div class="meta">
    <span class="badge ${view.usable ? "ok" : "warn"}">${escHtml(view.statusLabel)}</span>
    ${view.shareTier === "shared" ? `第 ${view.version} 版 · 分享于 ${escHtml(fmtKnowledgeTime(view.reviewedAt))}` : `第 ${view.version} 版 · 最后核验 ${escHtml(fmtKnowledgeTime(view.reviewedAt))}`}
  </div>
  <h1>${escHtml(heading)}</h1>
  ${bannerParts.join("")}
  <div class="ctaRow">
    <a class="btnPrimary" href="${escHtml(spaHash)}">${view.authorized ? "打开工作台登记引用 / 反馈" : "在星环茶室工作台打开"}</a>
    <a class="btnLink" href="${escHtml(mdLink)}">同源 Markdown</a>
  </div>
</section>
<section class="card">
  <h2>${view.authorized && c ? "1. 结论与适用条件" : dc ? "1. 适用范围与边界" : "1. 适用条件（未核验）"}</h2>
  ${contractWarn}
  ${kvHtml(sec1Rows.map(([key, value]) => [key, key === "产品" || key === "公共主题域" ? defaultSpaceName(value) : value]))}
</section>
<section class="card">
  <h2>2. 状态与核验日期</h2>
  ${kvHtml(sec2Rows)}
</section>
<section class="card">
  <h2>${view.authorized && c ? "3. 操作与验收" : dc ? "3. 核实步骤" : "3. 核验取用"}</h2>
  ${sec3Html}
</section>
<section class="card">
  <h2>4. 依据与变更</h2>
  ${versionDiffHtml}
  ${sourcesHtml}
  <details><summary>技术详情 · 版本与地址</summary>
  <code>${escHtml(view.id)}</code>
  ${view.authorized && c ? `<p>任务 ${escHtml(c.task)} · 发放凭证 ${escHtml(c.issueId)}</p>${c.integrityHash ? `<p>sha256:${escHtml(c.integrityHash)}</p>` : ""}` : ""}
  <dl class="kv">
    <dt>当前版地址</dt><dd><a href="${escHtml(view.currentUrl)}">${escHtml(fullUrl(origin, view.currentUrl))}</a></dd>
    <dt>固化版地址</dt><dd><a href="${escHtml(view.revisionUrl)}">${escHtml(fullUrl(origin, view.revisionUrl))}</a></dd>
  </dl>
  </details>
  ${view.revisions.length > 1 ? `<details class="fold"><summary>同系列版本记录（${view.revisions.length} 个版本）</summary><ul>${revisionsHtml}</ul></details>` : ""}
</section>
${auditHtml}
</main>
</body>
</html>
`;
}
