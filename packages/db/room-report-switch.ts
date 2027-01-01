import type { PoolClient } from "pg";
import { hash } from "../domain/model.ts";
import {
  parseReportSwitch,
  reportSwitchPrompts,
} from "../domain/room-intent.ts";
import { entryReply } from "./room-entry.ts";
import { controlReportActTx } from "./room-report.ts";

// C04 (#162): 飞书群内自然语言切换汇报的接线层。
// 只在群成员已核验并明确 @机器人 时由 BridgeQueue.consume 在既有事务内调用一次：
// 解析命中后对本人唯一有效约定走同一 decideReport，再入一条固定模板群回执；
// 未命中（普通发言、旧命令、材料/引用、机器人回声）返回 handled:false 零副作用。
// 群内文本永不确认扩大：这里从不构造 confirm，回执也不回显输入原文或私有细节。

export const reportSwitchNotices = {
  stopped:
    "【星环】已按你的指令暂停自动汇报；工作继续，原进度与已公开内容保留。",
  review_required: "【星环】已按你的指令收紧为：自动外发前先由本人审核。",
  replace_review: "【星环】已按你的指令收紧为：先由本人审核，且不自动发到群。",
  confirm_required:
    "【星环】这次调整会扩大可见范围或自动外发强度，需要你本人核对确认；请在星环网页房间的「汇报」面板或本人绑定设备上确认，确认前不生效。",
  no_report: "【星环】本群没有你本人的汇报约定；创建约定后才能在这里切换。",
  ambiguous_report:
    "【星环】你本人在本群有多条汇报约定，请到星环网页房间的「汇报」面板选择具体工作后切换。",
  denied:
    "【星环】当前房间或汇报状态不允许这次切换；未做任何变更，请到星环网页房间查看。",
  ok: "【星环】已是该设置，未做任何变更。",
} as const;

// 结果码 → 固定群回执文案（任何未明确接受的结果都按「未做任何变更」提示）。
export function reportSwitchNoticeFor(code: string): string {
  switch (code) {
    case "stopped":
      return reportSwitchNotices.stopped;
    case "review_required":
      return reportSwitchNotices.review_required;
    case "replace_review":
      return reportSwitchNotices.replace_review;
    case "confirm_required":
      return reportSwitchNotices.confirm_required;
    case "no_report":
      return reportSwitchNotices.no_report;
    case "ambiguous_report":
      return reportSwitchNotices.ambiguous_report;
    case "ok":
      return reportSwitchNotices.ok;
    default:
      return reportSwitchNotices.denied;
  }
}

export type ReportSwitchOutcome =
  { handled: false } | { handled: true; code: string };

// 同一入站消息（messageId）固定派生同一 requestId，满足 C01 幂等域
// ^[A-Za-z0-9_-]{1,128}$：重放返回原结果，不会重复生效。
export function reportSwitchRequestId(messageId: string): string {
  return "fs_" + hash(messageId);
}

export async function applyReportSwitchTx(
  tx: PoolClient,
  tenant: string,
  input: {
    roomId: string;
    actorUid: string;
    text: string;
    messageId: string;
    verified: boolean;
  },
): Promise<ReportSwitchOutcome> {
  if (!input.verified) return { handled: false };
  const text = typeof input.text === "string" ? input.text : "";
  const parsed = parseReportSwitch({ text, source: "member_mention" });
  if (parsed.kind === "none") return { handled: false };
  const {
    rows: [room],
  } = await tx.query<{ chat_id: string | null }>(
    "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
    [tenant, input.roomId],
  );
  const chat = room?.chat_id;
  if (!chat) return { handled: false };
  if (parsed.kind === "missing") {
    await entryReply(
      tx,
      tenant,
      chat,
      input.messageId,
      "notice",
      "【星环】" + reportSwitchPrompts[parsed.items[0]],
    );
    return { handled: true, code: "missing" };
  }
  const requestId = reportSwitchRequestId(input.messageId);
  const request = parsed.request;
  const command =
    request.action === "stop"
      ? ({ action: "stop" } as const)
      : request.action === "update"
        ? ({
            action: "update",
            mode: request.mode,
            trigger: request.trigger,
          } as const)
        : ({
            action: "instruction",
            text: request.text,
          } as const);
  const result = await controlReportActTx(
    tx,
    tenant,
    input.roomId,
    input.actorUid,
    requestId,
    command,
  );
  const notice = reportSwitchNoticeFor(result.code);
  await entryReply(tx, tenant, chat, input.messageId, "notice", notice);
  return { handled: true, code: result.code };
}
