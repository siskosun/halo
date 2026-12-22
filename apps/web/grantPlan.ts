import {legacyPublishSpaces} from "../../packages/contracts/commons-templates.ts";
import {
  abilities,
  commonsOnlyPreset,
  delegatePresets,
  shareLeanPreset,
} from "./abilities.ts";
import type { Home, Task } from "../../packages/contracts/responses.ts";

export const purposes = {
  read: ["仅查阅", "搜索经验、查看详情和待办，不写入内容"],
  daily: ["日常协作", "查经验、提问、回复、报反例和整理私稿"],
  public: ["公共经验分享", "可免任务查公共经验与求助，可另行允许直发"],
  custom: ["自定义权限", "按具体工作选择操作，适合复核或补证"],
} as const;
export type Purpose = keyof typeof purposes;
export const readPreset = delegatePresets.find((p) => p.label === "只读查询")!;
export const publishKeys = ["share_experience", "withdraw_experience"];
const dependencies = [
  "capture_draft",
  "list_drafts",
  "update_draft",
  "request_status",
];
export type Choice = {
  purpose: Purpose;
  scope: "all" | "task" | "commons";
  task: string;
  hours: number;
  profile: string;
  publish: boolean;
  suggestions?:boolean;
  publishSpaces?:string[];
  autonomous: boolean;
  includeCommons: boolean;
  custom: string[];
};
export function canSuggest(v: Pick<Choice, "scope" | "purpose">) {
  return v.scope !== "task" && v.purpose !== "read";
}

export function initialChoice(manual: boolean, task: string): Choice {
  return {
    purpose: "read",
    scope: manual ? "task" : "all",
    task: manual ? task : "",
    hours: manual ? 24 : 168,
    profile: "",
    publish: false,
    autonomous: false,
    includeCommons: false,
    custom: [...readPreset.values],
  };
}
export function publicTask(home: Home, t: Task) {
  return (
    (t.spaceKind ??
      home.catalog.find((x) => x.product === t.product)?.spaceKind) ===
    "commons"
  );
}
export function publicScope(
  home: Home,
  v: Choice,
): Pick<Choice, "scope" | "task"> {
  if (v.scope !== "task") return { scope: "commons", task: "" };
  return {
    scope: "task",
    task: home.tasks.some((t) => t.id === v.task && publicTask(home, t))
      ? v.task
      : "",
  };
}
function publishable(home: Home, product: string) {
  const item = home.catalog.find((x) => x.product === product);
  const space = home.spaces?.find((x) => x.id === product);
  return (
    !!item && space?.canDirect===true &&
    !item.archived &&
    !space?.archived &&
    space?.canWrite !== false &&
    !item.channels?.pauseAgents &&
    !item.channels?.moderate &&
    (home.config?.productShareModes?.[product] ??
      item.shareMode ??
      home.config?.shareMode) === "light"
  );
}
export function grantPlan(home: Home, v: Choice, manual: boolean) {
  const locked = v.scope === "task";
  const task = locked ? home.tasks.find((t) => t.id === v.task) : undefined;
  const commonsOnly =
    v.scope === "commons" || (!!task && publicTask(home, task));
  const canAuto = !!task && v.purpose === "custom";
  const autonomous = canAuto && v.autonomous;
  const includeCommons = !!task && !commonsOnly && v.includeCommons;
  const available=home.catalog.map(x=>x.product).filter(p=>(!task||p===task.product)&&publishable(home,p));
  const selected=available.filter(id=>v.publishSpaces===undefined?legacyPublishSpaces.some(x=>x===id):v.publishSpaces.includes(id));
  const canPublish =
    commonsOnly &&
    !autonomous &&
    ["public", "custom"].includes(v.purpose) &&
    (!task || (!task.group && !task.workState && task.release !== "未知")) &&
    available.length>0;
  const direct = canPublish && v.publish;
  const base =
    v.purpose === "custom"
      ? v.custom
      : v.purpose === "read"
        ? readPreset.values
        : v.purpose === "daily"
          ? shareLeanPreset.values
          : commonsOnlyPreset.values;
  const actions = new Set(
    base.filter((k) => Object.hasOwn(abilities, k) && k!=="submit_suggestion" && !publishKeys.includes(k)),
  );
  if (direct) for (const k of [...dependencies, ...publishKeys]) actions.add(k);
  if (canSuggest(v) && v.suggestions) {
    actions.add("submit_suggestion");
    actions.add("search_suggestions");
    actions.add("request_status");
  }
  if (locked) actions.delete("create_task");
  const profile = home.myAgents?.find((x) => x.active && x.id === v.profile);
  const error =
    direct&&!selected.length?"请至少选择一个允许直发的主题域。":
    locked && !task
      ? "请选择一个可用任务。"
      : manual && !locked && !commonsOnly
        ? "手动令牌需绑定任务或仅访问公共工坊。"
        : v.purpose === "public" && !commonsOnly
          ? "请选择公共工坊或公共任务。"
          : v.profile && !profile
            ? "请选择有效的 Agent 身份。"
            : v.publish && !canPublish
              ? "请重新确认发布范围。"
              : !actions.size
                ? "请至少选择一项操作。"
                : "";
  return {
    task,
    canAuto,
    canPublish,available,selected,
    direct,
    error,
    profile,
    dependencies: [
      ...(direct ? dependencies : []),
      ...(actions.has("submit_suggestion") ? ["search_suggestions", "request_status"] : []),
    ],
    payload: {
      ...(direct?{publishSpaces:selected}:{}),
      task: task?.id,
      agentProfileId: profile?.id,
      autonomous,
      commonsOnly,
      includeCommons,
      durationHours: v.hours,
      abilities: [...actions],
    },
  };
}
