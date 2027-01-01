import { useEffect, useMemo, useRef, useState } from "react";
import { go, intentId } from "./client.ts";
import { accessLost, poll, roomRead, type Room } from "./roomTimeline.ts";
import {
  parseReportSwitch,
  reportSwitchPrompts,
  type ReportSwitchRequest,
} from "../../packages/domain/room-intent.ts";

// C04 (#162): 汇报面板。三视角（本人 / 参与者 / 旁观者）的数据源由服务端权威
// 决定：本人只看到自己 owner 的约定与本人投递状态，作者只看到受限 authored
// 视图，旁观者（含旁听）只看最近公开内容。自然语言输入、回车与四个快捷按钮
// 共用同一份解析与同一个 requestId 幂等域；「查看最近公开内容」只读展开，
// 不调用任何模型或 Agent。切换汇报只改本人约定，不影响私有待办。

const deadline = (ms: number) =>
  new Date(ms).toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

export const reportModeLabels: Record<string, string> = {
  off: "已停发",
  review: "先给我看",
  final: "只发结果",
  milestone: "同步进度",
  live: "实时进度",
};
export const reportAudienceLabels: Record<string, string> = {
  self: "仅本人",
  room: "房间",
  group: "飞书群",
};
export const reportTriggerLabels: Record<string, string> = {
  manual: "手动",
  on_result: "完成时",
  on_milestone: "阶段完成时",
  on_progress: "进度变化时",
};
export const reportStateLabels: Record<string, string> = {
  active: "进行中",
  frozen: "已冻结",
  expired: "已过期",
};
export const reportOutboundLabels: Record<string, string> = {
  allowed: "可自动外发",
  review: "先由本人审核",
  stopped: "已停止",
  frozen: "已冻结",
  expired: "已过期",
};
export const reportAuthorStateLabels: Record<string, string> = {
  active: "已同意",
  revoked: "已撤回",
};

export type DeliveryStatus =
  "review" | "submitted" | "uncertain" | "delivered" | "stopped" | "idle";

export const deliveryStatusLabels: Record<DeliveryStatus, string> = {
  review: "待审",
  submitted: "已提交",
  uncertain: "回执不明",
  delivered: "已送达",
  stopped: "停止",
  idle: "尚未投递",
};

export const reportDeliveryGuidance =
  "草稿只保存在绑定电脑，网页不显示草稿；请回到绑定电脑（本人待办）核对并发布。";
export const reportUncertainNote = "待人工核对，不会自动重发。";
export const reportSwitchHint =
  "未识别到汇报指令：可说「先给我看」「做完只发结果」「今天同步进度」「先别发了，继续做」。";
export const reportEmptyText =
  "暂无可汇报的工作：请先选择本人的工作（在本人待办或绑定电脑上处理）后再设置汇报。";
export const reportSwitchShortcuts = [
  "先给我看",
  "做完只发结果",
  "今天同步进度",
  "先别发了，继续做",
] as const;

export const reportResultNotices: Record<string, string> = {
  ok: "已按你的指令更新汇报设置。",
  stopped: "已停发：工作继续，原进度与已公开内容保留。",
  review_required: "已收紧为：自动外发前先由本人审核。",
  replace_review: "已收紧为：先由本人审核，且不自动发到群。",
  confirm_required:
    "这次调整会扩大可见范围或自动外发强度，需你本人核对确认后生效（确认前不生效）。",
  confirmed: "已确认，调整已生效。",
  withdrawn: "已撤回待确认方案，未做变更。",
  frozen: "约定已冻结，需要你核对后再决定。",
  stale_revision: "版本已变化，已刷新，请重试。",
  denied: "没有此操作权限，请核对当前角色。",
  conflict: "请求编号冲突，请刷新后重试。",
  expired: "约定或房间已过期，无法调整。",
  invalid: "请求内容有误，请刷新后重试。",
  no_pending: "没有待确认的方案。",
  unauthorized: "来源不可信，未做变更。",
  group_changed: "群成员已变化，需重新核对。",
  author_denied: "作者授权已变化，未生效。",
  task_denied: "任务已变化，无法扩大。",
  policy_denied: "房间策略不允许发到群。",
};

// 与服务端 room-report-outbox.ts 的 reportPhaseLabel 保持同一文案（测试断言一致）。
export function publicPhaseLabel(
  phase: string,
  terminalBasis?: string | null,
): string {
  if (phase === "terminal") {
    if (terminalBasis === "not_reproduced") return "未复现";
    if (terminalBasis === "failed") return "失败";
    return "结果";
  }
  if (phase === "blocked") return "阶段变化：已阻塞";
  if (phase === "started") return "进度：已开始";
  return "进度";
}

export type DeliveryRow = {
  audience: "room" | "group";
  kind: "progress" | "terminal";
  phase: string;
  terminalBasis?: string;
  state: string;
  attempts: number;
  needsCheck: boolean;
  deliveredAtMs?: number;
  updatedAtMs: number;
};

export type DeliveryView = {
  reportId: string;
  publication: { effectiveAudience: string; outbound: string };
  deliveries: DeliveryRow[];
  snapshot?: {
    audience: "room" | "group";
    phase: string;
    terminalBasis?: string;
    round: number;
    occurredAtMs: number;
    artifactVersion: number;
    policyVersion: number;
  };
};

export type OwnerReport = {
  reportId: string;
  topicId: string;
  agentId?: string;
  taskId?: string;
  workRef?: string;
  audience: string;
  mode: string;
  trigger: string;
  expiresAtMs: number;
  effectiveExpiresAtMs: number;
  policyVersion: number;
  state: string;
  consent: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  publication: { effectiveAudience: string; outbound: string };
  authors: {
    uid: string;
    maxAudience: string;
    state: string;
    consent: boolean;
    self: boolean;
  }[];
  pending?: PendingView;
};

export type PendingView = {
  planId: string;
  kind: "widen_auto" | "ambiguous_text";
  expiresAtMs: number;
  plan?: {
    target: {
      mode: string;
      audience: string;
      trigger: string;
      expiresAtMs: number;
      taskDeadlineAtMs: number | null;
    };
    author: { uid: string; maxAudience: string } | null;
    checklist: {
      task: boolean;
      group: boolean;
      trigger: boolean;
      expiry: boolean;
      authors: boolean;
      policy: boolean;
    };
  };
  originalText?: string;
};

export type AuthoredReport = {
  reportId: string;
  topicId: string;
  ownerUid: string;
  audience: string;
  mode: string;
  trigger: string;
  state: string;
  policyVersion: number;
  publication: { effectiveAudience: string; outbound: string };
  author: { maxAudience: string; state: string; consent: boolean };
};

export type PublicSnapshot = {
  reportId: string;
  topicId: string;
  audience: "room" | "group";
  phase: string;
  terminalBasis?: string;
  round: number;
  artifactVersion: number;
  policyVersion: number;
  occurredAtMs: number;
  deliveredAtMs?: number;
  text?: string;
};

// 投递状态纯函数（按 report + delivery 路由结果映射，五态 + 未投递）。
export function deliveryStatusOf(input: {
  mode: string;
  publication: { effectiveAudience: string; outbound: string };
  deliveries: { state: string; needsCheck: boolean }[];
}): DeliveryStatus {
  const rows = input.deliveries;
  if (rows.some((row) => row.state === "uncertain" || row.needsCheck))
    return "uncertain";
  if (rows.some((row) => row.state === "pending")) return "submitted";
  const delivered = rows.some((row) => row.state === "delivered");
  const outbound = input.publication.outbound;
  if (
    delivered &&
    outbound !== "stopped" &&
    outbound !== "review" &&
    input.mode !== "off" &&
    input.mode !== "review"
  )
    return "delivered";
  if (outbound === "review" || input.mode === "review") return "review";
  if (
    outbound === "stopped" ||
    outbound === "frozen" ||
    outbound === "expired" ||
    input.mode === "off"
  )
    return "stopped";
  if (delivered) return "delivered";
  return "idle";
}

// 解析结果 → 服务端动作载荷；按钮与回车、多标签重放共用同一载荷与 requestId。
export function reportSwitchAct(
  request: ReportSwitchRequest,
  policyVersion: number,
): Record<string, unknown> {
  if (request.action === "stop") return { action: "stop" };
  if (request.action === "update")
    return {
      action: "update",
      expectedVersion: policyVersion,
      mode: request.mode,
      trigger: request.trigger,
    };
  return {
    action: "instruction",
    expectedVersion: policyVersion,
    text: request.text,
  };
}

function asOwner(value: unknown): OwnerReport | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.reportId !== "string" ||
    typeof raw.mode !== "string" ||
    typeof raw.audience !== "string" ||
    typeof raw.policyVersion !== "number" ||
    typeof raw.expiresAtMs !== "number" ||
    !raw.publication ||
    typeof raw.publication !== "object"
  )
    return undefined;
  return raw as unknown as OwnerReport;
}

function asAuthored(value: unknown): AuthoredReport | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.reportId !== "string" ||
    typeof raw.mode !== "string" ||
    typeof raw.policyVersion !== "number" ||
    !raw.publication ||
    typeof raw.publication !== "object" ||
    !raw.author ||
    typeof raw.author !== "object"
  )
    return undefined;
  return raw as unknown as AuthoredReport;
}

function asSnapshot(value: unknown): PublicSnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Record<string, unknown>;
  if (
    typeof raw.reportId !== "string" ||
    typeof raw.phase !== "string" ||
    typeof raw.round !== "number" ||
    typeof raw.occurredAtMs !== "number"
  )
    return undefined;
  return raw as unknown as PublicSnapshot;
}

type Props = {
  uid: string;
  room: Room;
  path: string;
  topicId?: string;
  readOnly: boolean;
  onRevoke: () => void;
};

type PanelData = {
  reports: OwnerReport[];
  authored: AuthoredReport[];
  snapshots: PublicSnapshot[];
  deliveries: Record<string, DeliveryView>;
};

export function RoomReportPanel({
  uid,
  room,
  path,
  topicId,
  readOnly,
  onRevoke,
}: Props) {
  const [data, setData] = useState<PanelData>();
  const [available, setAvailable] = useState(false);
  const [input, setInput] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState<string>();
  const [checked, setChecked] = useState(false);
  const [dismissed, setDismissed] = useState<string>();
  const [showPublic, setShowPublic] = useState(false);
  const [activeId, setActiveId] = useState<string>();
  const refresh = useRef(() => {});

  useEffect(() => {
    const query = topicId ? "?topicId=" + encodeURIComponent(topicId) : "";
    const read = poll(
      async (signal) => {
        const [list, pub] = await Promise.all([
          roomRead<{ reports?: unknown; authored?: unknown }>(
            path + "/reports" + query,
            signal,
          ),
          roomRead<{ snapshots?: unknown }>(
            path + "/reports/public" + query,
            signal,
          ),
        ]);
        if (signal.aborted) return;
        if (!Array.isArray(list?.reports) || !Array.isArray(pub?.snapshots)) {
          setAvailable(false);
          return;
        }
        const reports = list.reports
          .map(asOwner)
          .filter((item): item is OwnerReport => !!item);
        const authored = (Array.isArray(list.authored) ? list.authored : [])
          .map(asAuthored)
          .filter((item): item is AuthoredReport => !!item);
        const snapshots = pub.snapshots
          .map(asSnapshot)
          .filter((item): item is PublicSnapshot => !!item);
        const deliveries: Record<string, DeliveryView> = {};
        for (const id of [
          ...reports.map((item) => item.reportId),
          ...authored.map((item) => item.reportId),
        ]) {
          try {
            const view = await roomRead<DeliveryView>(
              path + "/reports/" + encodeURIComponent(id) + "/delivery",
              signal,
            );
            if (signal.aborted) return;
            if (view && view.reportId === id && Array.isArray(view.deliveries))
              deliveries[id] = view;
          } catch (caught) {
            if (signal.aborted) return;
            const status = (caught as { status?: number })?.status;
            if (status === 401 || status === 403 || status === 410) {
              onRevoke();
              return;
            }
            // 404 或瞬时错误：不显示状态行，不影响面板其余内容。
          }
        }
        setData({ reports, authored, snapshots, deliveries });
        setAvailable(true);
      },
      (caught) => {
        const status = (caught as { status?: number })?.status;
        if (status === 404) {
          setAvailable(false);
          return;
        }
        if (status === 401 || status === 403 || status === 410) onRevoke();
        // 其它错误保留最近一次成功结果。
      },
    );
    refresh.current = read.refresh;
    return () => read.dispose();
  }, [path, topicId, onRevoke]);

  const reports = data?.reports ?? [];
  const authored = data?.authored ?? [];
  const snapshots = data?.snapshots ?? [];
  const deliveries = data?.deliveries ?? {};
  const active = useMemo(
    () => reports.find((item) => item.reportId === activeId) ?? reports[0],
    [reports, activeId],
  );
  const pendingId = active?.pending?.planId ?? "";
  useEffect(() => {
    setChecked(false);
  }, [pendingId]);

  if (!available || !data) return null;

  async function sendAct(report: OwnerReport, act: Record<string, unknown>) {
    if (busy) return;
    setBusy(report.reportId);
    setNote("");
    setError("");
    try {
      const requestId = await intentId(
        uid,
        room.roomId,
        "report:" + report.reportId,
        String(act.action ?? ""),
        JSON.stringify(act),
      );
      const result = await go<{ code?: string; pending?: PendingView }>(
        path + "/reports/" + encodeURIComponent(report.reportId),
        { requestId, ...act },
        "",
      );
      const code = result.code ?? "";
      setNote(reportResultNotices[code] ?? "已处理。");
      if (code === "confirm_required") setDismissed(undefined);
      if (
        [
          "ok",
          "stopped",
          "review_required",
          "replace_review",
          "confirmed",
          "withdrawn",
        ].includes(code)
      )
        setInput("");
      refresh.current();
    } catch (caught) {
      if (accessLost(caught)) {
        onRevoke();
        return;
      }
      const { status, code, body } = caught as {
        status?: number;
        code?: string;
        body?: { code?: string };
      };
      if (status === 400) {
        setError("指令格式不符合要求，请刷新后重试。");
        return;
      }
      const why = body?.code ?? code ?? "";
      if (why === "stale_revision") {
        setNote(reportResultNotices.stale_revision);
        refresh.current();
      } else setError(reportResultNotices[why] ?? "调整未完成，请稍后重试。");
    } finally {
      setBusy(undefined);
    }
  }

  async function submitReportSwitch(raw: string) {
    if (readOnly || busy) return;
    setNote("");
    setError("");
    const parsed = parseReportSwitch({ text: raw, source: "web_member" });
    if (parsed.kind === "none") {
      setNote(reportSwitchHint);
      return;
    }
    if (parsed.kind === "missing") {
      setNote(reportSwitchPrompts[parsed.items[0]]);
      return;
    }
    if (!active) return;
    await sendAct(
      active,
      reportSwitchAct(parsed.request, active.policyVersion),
    );
  }

  async function confirmPending(report: OwnerReport, planId: string) {
    if (readOnly || busy) return;
    await sendAct(report, {
      action: "confirm",
      expectedVersion: report.policyVersion,
      planId,
      consent: true,
    });
  }

  async function withdrawPending(report: OwnerReport, planId: string) {
    if (readOnly || busy) return;
    await sendAct(report, {
      action: "withdraw",
      expectedVersion: report.policyVersion,
      planId,
    });
  }

  const pendingCard = (report: OwnerReport) => {
    const pending = report.pending;
    if (!pending || dismissed === pending.planId) return null;
    if (pending.kind === "ambiguous_text")
      return (
        <p role="status" className="rooms-report-pending">
          请先明确说法：{reportSwitchPrompts.ambiguous_switch}
        </p>
      );
    const plan = pending.plan;
    if (!plan) return null;
    const items: [string, boolean][] = [
      ["任务", plan.checklist.task],
      ["群", plan.checklist.group],
      ["触发", plan.checklist.trigger],
      ["到期", plan.checklist.expiry],
      ["作者", plan.checklist.authors],
      ["策略", plan.checklist.policy],
    ];
    const allOk = items.every(([, ok]) => ok);
    return (
      <div
        className="rooms-report-confirm"
        role="group"
        aria-label="待确认变化"
      >
        <p>
          这次调整会扩大可见范围或自动外发强度，请逐项核对后再由你本人确认：
        </p>
        <ul className="rooms-report-target">
          <li>
            模式：{reportModeLabels[plan.target.mode] ?? plan.target.mode}
          </li>
          <li>
            受众：
            {reportAudienceLabels[plan.target.audience] ?? plan.target.audience}
          </li>
          <li>
            触发：
            {reportTriggerLabels[plan.target.trigger] ?? plan.target.trigger}
          </li>
          <li>到期：{deadline(plan.target.expiresAtMs)}</li>
        </ul>
        <ul className="rooms-report-checklist">
          {items.map(([name, ok]) => (
            <li key={name} data-ok={ok ? "true" : "false"}>
              {ok ? "✓" : "✗"} {name}
              {ok ? " 已核对通过" : " 不可确认"}
            </li>
          ))}
        </ul>
        <label className="rooms-row">
          <input
            type="checkbox"
            aria-label="我已核对以上变化"
            checked={checked}
            disabled={readOnly || busy !== undefined}
            onChange={(event) => setChecked(event.target.checked)}
          />
          我已核对以上变化
        </label>
        <div className="rooms-tools">
          <button
            type="button"
            className="primary"
            disabled={readOnly || busy !== undefined || !checked || !allOk}
            aria-busy={busy === report.reportId}
            onClick={() => void confirmPending(report, pending.planId)}
          >
            确认
          </button>
          <button
            type="button"
            disabled={busy !== undefined}
            onClick={() => {
              setChecked(false);
              setDismissed(pending.planId);
              setInput("");
            }}
          >
            取消
          </button>
          <button
            type="button"
            disabled={readOnly || busy !== undefined}
            onClick={() => void withdrawPending(report, pending.planId)}
          >
            撤回方案
          </button>
        </div>
      </div>
    );
  };

  const statusRow = (report: {
    reportId: string;
    mode: string;
    publication: { effectiveAudience: string; outbound: string };
  }) => {
    const delivery = deliveries[report.reportId];
    if (!delivery) return null;
    const status = deliveryStatusOf({
      mode: report.mode,
      publication: report.publication,
      deliveries: delivery.deliveries,
    });
    return (
      <>
        <div className="rooms-row">
          <small>
            当前生效：受众{" "}
            {reportAudienceLabels[delivery.publication.effectiveAudience] ??
              delivery.publication.effectiveAudience}{" "}
            · 外发{" "}
            {reportOutboundLabels[delivery.publication.outbound] ??
              delivery.publication.outbound}
          </small>
          <small
            className="rooms-report-status"
            data-state={status}
            aria-label="投递状态"
          >
            {deliveryStatusLabels[status]}
          </small>
        </div>
        {(status === "review" || status === "submitted") && (
          <p>
            <small>{reportDeliveryGuidance}</small>
          </p>
        )}
        {status === "uncertain" && (
          <p role="status">
            <small>{reportUncertainNote}</small>
          </p>
        )}
      </>
    );
  };

  return (
    <section className="rooms-panel rooms-report" aria-label="汇报">
      <h2>汇报</h2>
      {note && <p role="status">{note}</p>}
      {error && <p role="alert">{error}</p>}
      {!reports.length && !authored.length && (
        <p className="rooms-report-empty">{reportEmptyText}</p>
      )}
      {reports.map((report) => (
        <article
          className="rooms-report-item"
          key={report.reportId}
          aria-label={"本人汇报 " + report.reportId.slice(0, 8)}
        >
          <div className="rooms-row">
            <b>本人约定</b>
            <small>模式：{reportModeLabels[report.mode] ?? report.mode}</small>
            <small>
              受众：{reportAudienceLabels[report.audience] ?? report.audience}
            </small>
            <small>
              触发：{reportTriggerLabels[report.trigger] ?? report.trigger}
            </small>
            <small>版本 v{report.policyVersion}</small>
            <small>
              状态：{reportStateLabels[report.state] ?? report.state}
            </small>
            <small>到期 {deadline(report.expiresAtMs)}</small>
          </div>
          {statusRow(report)}
          {pendingCard(report)}
        </article>
      ))}
      {authored.map((report) => (
        <article
          className="rooms-report-item"
          key={"authored-" + report.reportId}
          aria-label={"参与汇报 " + report.reportId.slice(0, 8)}
        >
          <div className="rooms-row">
            <b>我参与的约定</b>
            <small>模式：{reportModeLabels[report.mode] ?? report.mode}</small>
            <small>
              受众：{reportAudienceLabels[report.audience] ?? report.audience}
            </small>
            <small>
              触发：{reportTriggerLabels[report.trigger] ?? report.trigger}
            </small>
            <small>
              状态：{reportStateLabels[report.state] ?? report.state}
            </small>
            <small>版本 v{report.policyVersion}</small>
            <small>
              我的作者上限：
              {reportAudienceLabels[report.author.maxAudience] ??
                report.author.maxAudience}
            </small>
            <small>
              我的同意：
              {reportAuthorStateLabels[report.author.state] ??
                report.author.state}
            </small>
          </div>
          {statusRow(report)}
        </article>
      ))}
      {reports.length > 0 && (
        <div className="rooms-report-switch">
          {reports.length > 1 && (
            <div className="rooms-row">
              <select
                aria-label="选择汇报约定"
                value={active?.reportId ?? ""}
                onChange={(event) => setActiveId(event.target.value)}
              >
                {reports.map((report) => (
                  <option key={report.reportId} value={report.reportId}>
                    {reportModeLabels[report.mode] ?? report.mode} · v
                    {report.policyVersion} · {report.reportId.slice(0, 8)}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="rooms-row">
            <input
              type="text"
              aria-label="汇报指令"
              value={input}
              disabled={readOnly || busy !== undefined}
              placeholder="例如：先给我看 / 做完只发结果 / 今天同步进度 / 先别发了，继续做"
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setInput("");
                  setChecked(false);
                  setDismissed(active?.pending?.planId);
                  setNote("");
                  setError("");
                  return;
                }
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void submitReportSwitch(input);
                }
              }}
            />
            <button
              type="button"
              className="primary"
              disabled={readOnly || busy !== undefined || !input.trim()}
              aria-busy={busy !== undefined}
              onClick={() => void submitReportSwitch(input)}
            >
              提交
            </button>
          </div>
          <div className="rooms-tools">
            {reportSwitchShortcuts.map((text) => (
              <button
                key={text}
                type="button"
                disabled={readOnly || busy !== undefined}
                onClick={() => void submitReportSwitch(text)}
              >
                {text}
              </button>
            ))}
          </div>
          <p>
            <small>
              切换汇报只改本人的汇报约定，不影响本人待办，也不读取私稿。
            </small>
          </p>
        </div>
      )}
      <div className="rooms-report-public" aria-label="最近公开内容">
        <h3>最近公开内容</h3>
        {!snapshots.length && (
          <p>
            <small>暂无已公开内容</small>
          </p>
        )}
        {snapshots.length > 0 && (
          <div className="rooms-row">
            <button
              type="button"
              aria-expanded={showPublic}
              onClick={() => setShowPublic((value) => !value)}
            >
              查看最近公开内容
            </button>
            <small>只读查看，不调用模型</small>
          </div>
        )}
        {snapshots.map((snapshot) => (
          <article
            className="rooms-report-snapshot"
            key={snapshot.reportId}
            aria-label={"公开快照 " + snapshot.reportId.slice(0, 8)}
          >
            <div className="rooms-row">
              <small>
                阶段：
                {publicPhaseLabel(snapshot.phase, snapshot.terminalBasis)}
              </small>
              <small>第 {snapshot.round} 轮</small>
              <small>
                版本 v{snapshot.artifactVersion} / 策略 v
                {snapshot.policyVersion}
              </small>
              <small>更新 {deadline(snapshot.occurredAtMs)}</small>
            </div>
            {showPublic && snapshot.text && (
              <pre className="rooms-report-text">{snapshot.text}</pre>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}
