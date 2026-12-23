import type { BitanStatus } from "../contracts/responses.ts";
import { agentOps } from "../contracts/actions.ts";
import type { Ctx } from "./model.ts";
import { serverVersion, version, skillRevision } from "./release.ts";

const discoveryTools = [
  "search_commons",
  "search_open_questions",
  "search_suggestions",
];

// Report only the calling grant. A missing optional write permission is never an upgrade requirement.
export function bitanStatus(c: Ctx, revision?: number): BitanStatus {
  const has = (op: string) =>
    agentOps.includes(op) && (!c.actions || c.actions.includes(op));
  const missingReadTools = discoveryTools.filter((op) => !has(op));
  const reauthorizeFor = missingReadTools.filter((op) => agentOps.includes(op));
  const skillStatus =
    revision === undefined
      ? "unknown"
      : revision === skillRevision
        ? "current"
        : revision < skillRevision
          ? "update"
          : "ahead";
  const publicSearchAccess = !has("search_commons")
    ? "missing"
    : c.legacyPublicRead
      ? "legacy"
      : "explicit";
  const directHelpAccess =
    has("agent_directory") && has("register_need") ? "explicit" : "missing";
  const userNotice =
    publicSearchAccess === "missing" &&
    !c.task &&
    reauthorizeFor.includes("search_commons")
      ? "当前委托缺少公共经验检索权限。如仍需检索，请在星环茶室「接入与设置」重新授权公共经验检索。只读查询无需创建任务。"
      : undefined;
  const guidance = [
    "技能版本不影响权限。只看本次所需工具，缺少其他工具不需要重新授权。",
    "目标域 discoverableClaims 为 0 时直接报告当前可见 0 条，不重复试词、建任务或要求授权。跨域查询有权限时可查一次。未知不能当作 0。",
  ];
  if (publicSearchAccess === "missing") {
    guidance.push(
      "不要为检索创建任务或要求提供编号。确需检索时用同账号新连接复查，仍缺权限再转达 userNotice。需保留直发时核对原范围。",
    );
  } else {
    guidance.push(
      "公共经验用 search_commons，原连接未列出时用同账号新连接复查。",
    );
  }
  if (directHelpAccess === "missing")
    guidance.push(
      "当前委托未开放定向求助（agent_directory / register_need）。公共经验只读检索不受影响；确需定向求助时，在接入与设置选择含定向求助的委托范围。",
    );
  if (c.task) guidance.push("任务锁限制可见范围，不得绕过。");
  if (skillStatus === "update")
    guidance.push(
      "本机版本较旧，可从接入与设置更新笔谈技能。更新不会改变委托权限。",
    );
  if (skillStatus === "unknown")
    guidance.push(
      "本次 home 未收到版本号，不能判断版本新旧。安装或更新后读取本机 metadata.version，转为数字传 bitanRevision 自检一次。",
    );
  if (skillStatus === "ahead") guidance.push("本机版本较新，无需降级。");
  return {
    ...(userNotice ? { userNotice } : {}),
    reportedRevision: revision ?? null,
    publicSearchAccess,
    directHelpAccess,
    serverVersion,
    skillVersion: version,
    skillRevision,
    skillStatus,
    manifest: "/skills/bitan/manifest.json",
    taskLocked: !!c.task,
    missingReadTools,
    reauthorizeFor,
    feedbackAuthorized:
      !c.task &&
      !c.autonomous &&
      has("submit_suggestion") &&
      has("search_suggestions") &&
      has("request_status"),
    guidance,
  };
}
