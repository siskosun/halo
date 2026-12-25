import {
  redactSensitiveText,
  values,
  type Item,
  type State,
} from "./model.ts";

// 人员来源模式：JIT 按登录建档（本地心跳）、飞书通讯录、外部目录接口，或未配置外部目录。
export type DirectoryMode = "jit" | "feishu" | "external" | "none";

export type DirectorySyncResult = {
  state: "ok" | "failed";
  at: number;
  seq?: number;
  added?: number;
  departed?: number;
  updated?: number;
  lastError?: string;
};

export type DirectoryStatus = {
  source: DirectoryMode;
  sourceLabel: string;
  sourceDetail: string;
  /** 是否启用外部目录读取；JIT 与未配置模式为 false，页面显示“未配置”。 */
  externalSync: boolean;
  /** 本地心跳时间（JIT 登录建档或目录心跳），其他模式为 null。 */
  heartbeatAt: number | null;
  /** 最近一次成功核对时间，用于说明目录同步是否已推进。 */
  lastSyncAt: number | null;
  /** 最近一次成功读取外部目录的时间，未启用外部同步时为 null。 */
  externalSyncAt: number | null;
  lastResult: DirectorySyncResult | null;
  people: { active: number; inactive: number };
  /** 最近一次成功核对是否在 60 秒核对窗口内。 */
  fresh: boolean;
  guidance: string;
  manual: string;
};

export const DIRECTORY_MANUAL = "docs/部署与恢复.md「各模式人员变更与核对」";
export const DIRECTORY_REFRESH_MS = 15_000;

const sources: Record<
  DirectoryMode,
  { label: string; detail: string; guidance: string }
> = {
  jit: {
    label: "JIT 本地目录（按登录建档）",
    detail:
      "新同事首次飞书登录时按登录建档，日常由本地心跳更新本地成员快照；不读取企业通讯录，本地心跳不推进外部同步时间。",
    guidance:
      "按登录建档的成员不会随企业通讯录自动停用或调岗；人员离开或角色变化时，请停用该成员或调整其产品与复核范围，并核对委托与远程连接已失效。",
  },
  feishu: {
    label: "飞书通讯录",
    detail:
      "由飞书自建应用定时拉取全量通讯录快照，按策略文件映射产品与复核范围。",
    guidance:
      "在飞书后台停用、冻结或调整员工后等待下一轮通讯录拉取；核对最近一次同步结果中的离职停用与变更人数，以及在职与已停用人数。",
  },
  external: {
    label: "外部目录接口",
    detail:
      "由 WB_DIRECTORY_URL 定时读取全量人员快照；缺失成员按离职处理，权限变化须递增 seq。",
    guidance:
      "在源目录停用或调整员工并递增 seq 后等待下一轮拉取；超过 60 秒未成功读取会阻断相关入口，恢复后自动解除。核对最近一次同步结果与最近一次成功读取时间。",
  },
  none: {
    label: "本地演示数据",
    detail: "未配置外部目录或飞书通讯录，人员来自本地示例数据，不读取外部目录。",
    guidance:
      "演示数据不连接外部目录；需要核对企业人员时，请按运行手册配置飞书通讯录、JIT 或外部目录接口后再核对。",
  },
};

// 与 sourceConnector 的判定保持一致，便于管理端只读展示当前模式。
export function directoryMode(
  env: NodeJS.ProcessEnv = process.env,
): DirectoryMode {
  const raw = (env.WB_DIRECTORY_MODE || "").trim().toLowerCase();
  const url = Boolean((env.WB_DIRECTORY_URL || "").trim());
  const policy = Boolean(
    (env.FEISHU_DIRECTORY_POLICY || "").trim() ||
      (env.FEISHU_DIRECTORY_POLICY_JSON || "").trim(),
  );
  if (raw === "jit") return "jit";
  if (raw === "feishu") return "feishu";
  if (!raw) {
    if (!url && !policy && (env.FEISHU_APP_ID || "").trim()) return "jit";
    if (!url && policy) return "feishu";
  }
  if (url || raw) return "external";
  return "none";
}

const positive = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
const count = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0;

function syncResult(raw: unknown): DirectorySyncResult | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Item;
  const at = positive(row.at);
  if (!at || (row.state !== "ok" && row.state !== "failed")) return null;
  const result: DirectorySyncResult = { state: row.state, at };
  const seq = positive(row.seq);
  if (seq) result.seq = seq;
  if (row.state === "ok") {
    result.added = count(row.added);
    result.departed = count(row.departed);
    result.updated = count(row.updated);
  } else if (typeof row.lastError === "string" && row.lastError.trim()) {
    result.lastError = redactSensitiveText(row.lastError).trim().slice(0, 200);
  }
  return result;
}

// 仅返回运行核对所需的模式、时间、结果与人数，不暴露上游地址、凭据或错误原文。
export function directoryStatus(
  s: State,
  now: number,
  env: NodeJS.ProcessEnv = process.env,
): DirectoryStatus {
  const source = directoryMode(env);
  const info = sources[source];
  const meta: Item = (s.policies as Record<string, Item>)?.system || {};
  const externalSync = source === "feishu" || source === "external";
  const lastSync = positive(meta.lastSync);
  const people = values(s.people);
  const active = people.filter((p) => p.active).length;
  return {
    source,
    sourceLabel: info.label,
    sourceDetail: info.detail,
    externalSync,
    heartbeatAt:
      source === "jit" ? (positive(meta.heartbeatAt) ?? lastSync) : null,
    lastSyncAt: lastSync,
    externalSyncAt: externalSync ? positive(meta.externalSyncAt) : null,
    lastResult: syncResult(meta.directorySync),
    people: { active, inactive: people.length - active },
    fresh: (lastSync ?? 0) > now - 60000,
    guidance: info.guidance,
    manual: DIRECTORY_MANUAL,
  };
}
