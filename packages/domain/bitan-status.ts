import type { BitanStatus } from "../contracts/responses.ts";
import { agentOps } from "../contracts/actions.ts";
import type { Ctx } from "./model.ts";
import { serverVersion, version, skillRevision } from "./release.ts";

const discoveryTools = ["search_commons", "search_open_questions", "search_suggestions"];

// Report only the calling grant. A missing optional write permission is never an upgrade requirement.
export function bitanStatus(c: Ctx, revision?: number): BitanStatus {
  const has = (op: string) => agentOps.includes(op) && (!c.actions || c.actions.includes(op));
  const missingReadTools = discoveryTools.filter((op) => !has(op));
  const reauthorizeFor = missingReadTools.filter((op) => agentOps.includes(op));
  const skillStatus = revision === undefined ? "unknown"
    : revision === skillRevision ? "current" : revision < skillRevision ? "update" : "ahead";
  // An unversioned client cannot be assumed old. Recommend updating without claiming it is outdated.
  const userNotice = reauthorizeFor.includes("search_commons") &&
    (skillStatus === "unknown" || skillStatus === "update")
    ? (skillStatus === "unknown" ? "当前未收到笔谈版本号。" : "当前笔谈版本较旧。") +
      "当前委托缺少公共经验检索权限。请在星环茶室「接入与设置」更新笔谈技能，并重新授权公共经验检索。只读查询无需创建任务。"
    : undefined;
  const guidance: string[] = [];
  if (userNotice) guidance.push("公共检索受阻时，先用同账号新连接核对。若仍缺权限，在答复中完整转达 userNotice，包括更新技能和重新授权两项。");
  if (missingReadTools.includes("search_commons")) {
    guidance.push("当前委托缺少免任务公共检索。先用同账号新连接复查，确认缺项后请本人在接入与设置重新授权。仅查阅可选只读查询，如需保留直发请核对原有范围。不要为检索创建任务或要求提供编号。");
  } else {
    guidance.push("查公共经验用 search_commons，无需创建任务。客户端未列出已授权工具时先用同账号新连接复查。");
  }
  if (reauthorizeFor.length) guidance.push("仅在本次操作需要缺失的工具时提示重新授权，自动反馈为独立选项。");
  if (c.task) guidance.push("当前委托锁定任务，结果受任务范围限制。");
  if (!userNotice && skillStatus === "update") guidance.push("本机笔谈版本较旧，请从接入与设置更新技能包。更新技能不会改变委托权限。");
  if (!userNotice && skillStatus === "unknown") guidance.push("未收到技能版本，不能判定新旧。若本机笔谈没有 metadata.version，请从接入与设置更新。");
  if (skillStatus === "ahead") guidance.push("本机技能版本较新，按本连接实际提供的工具执行，无需降级。");
  return {
    ...(userNotice ? { userNotice } : {}),
    serverVersion, skillVersion: version, skillRevision, skillStatus,
    manifest: "/skills/bitan/manifest.json", taskLocked: !!c.task,
    missingReadTools, reauthorizeFor,
    feedbackAuthorized: !c.task && !c.autonomous && has("submit_suggestion")
      && has("search_suggestions") && has("request_status"),
    guidance,
  };
}
