export const VERIFY_DOMAINS = [
  ["general", "来源核实"],
  ["repair", "技术修复"],
  ["metric", "固定指标"],
] as const;
export type VerifyDomainKey = (typeof VERIFY_DOMAINS)[number][0];

export const GOVERNANCE_STATUS_LABELS = {
  general: "来源核实",
  repair: "技术修复",
  metric: "固定指标",
  shadow: "影子审核",
  off: "关闭",
  assist: "辅助核实",
  limited: "限定验证",
  support: "支持",
  refute: "反驳",
  partial: "部分支持",
  unknown: "无法判断",
  queued: "排队中",
  disputed: "待补证",
  frozen: "暂停中",
  unresolved: "未决",
  replaced: "旧轮次",
  used: "已使用",
  corrected: "已修订",
  removed: "已移除",
  unused: "未使用",
  closed: "已关闭",
} as const satisfies Record<string, string>;
export type GovernanceStatusKey = keyof typeof GOVERNANCE_STATUS_LABELS;

export const COLLAB_PHASE_LABELS = {
  open: "等待认领",
  offered: "待回应",
  working: "核实中",
  expired: "已到期",
  decline: "已婉拒",
  withdraw: "已退出",
  checking: "等待验收",
  solved: "已解决",
  cancelled: "已取消",
  unverified: "暂不可验证",
  unresolved: "暂无解决能力",
  waiting: "等待证据",
  disputed: "存在争议",
  handover: "待移交",
  helpful: "有帮助",
  verified: "已核实",
  reject: "不适用",
  reverse: "已纠正",
  pending: "待核实",
  submitted: "已提交",
  candidate: "待本人确认",
  draft: "个人草稿",
  done: "已完成",
  later: "等待观察",
  due: "到期复查",
  adopt: "已采纳",
  duplicate: "重复",
  seen: "已读",
  irrelevant: "不适用",
  dismiss: "已忽略",
  ended: "已结束",
  private: "个人",
  match: "可匹配",
  answer: "定向答复",
  seek: "查找",
  ask: "求助",
  tell: "告知",
  defer: "稍后",
  verify: "复核",
  contest: "纠错",
  wait: "等待",
  silent: "静默",
  skip: "跳过",
  share: "分享",
  gap: "出现缺口",
  start: "开始",
  decision: "决策前",
  finish: "结束",
  resume: "恢复",
  experiment: "实验",
  repair: "修复",
  discovery: "新发现",
  conflict: "矛盾",
  failure: "失败",
  delivery: "交付",
  inbox: "收件",
  interrupt: "中断",
} as const satisfies Record<string, string>;
export type CollabPhaseKey = keyof typeof COLLAB_PHASE_LABELS;

const labels: Record<string, string> = {
  share: "核实分享范围",
  followup: "邀请超时",
  updated: "已更新",
  reassign: "已改派",
  delivered: "已送达",
  queued: "待送达",
  outside: "范围不符",
  missing: "需补信息",
  open: "讨论中",
  resolved: "已解决",
  archived: "已归档",
  pending: "待处理",
  approved: "已批准",
  rejected: "已拒绝",
  active: "已签认",
  shared: "个人分享",
  stopped: "已停用",
  contract_conflict: "指标契约冲突或已废弃",
  ok: "可引用",
  broken: "待重验",
  paused: "已暂停",
  withdrawn: "已撤回",
  deprecated: "已废弃",
  redacted: "已合规擦除",
  superseded: "已替代",
  returned: "待补证",
  draft: "草稿",
  unknown: "结果未知",
  answer: "回答",
  evidence: "补证",
  initial: "独立初判",
  guess: "假设",
  counter: "反例",
  correction: "引用更正",
  invitation: "定向求助",
  following: "关注动态",
  decision: "提案结果",
  review: "待复核",
  reply: "收到回复",
  question: "提问",
  dispute: "争议",
  risk: "风险报告",
  backlog_alert: "积压预警",
  repair: "依赖修复",
  recheck: "重新核验",
  fact: "事实",
  method: "方法",
  recommendation: "建议",
  policy: "制度",
  cause: "因果",
  summary: "摘要",
  lesson: "教训",
  case: "案例",
  usable: "现行可用",
  blocked: "已阻断/暂停",
  disputed: "存在异议",
  success: "已采用",
  failed: "未奏效",
  unused: "未采用",
  na: "不适用",
  investigate: "调查中",
  hold: "暂停复核",
  uphold: "反例成立",
  dismiss: "异议已解除",
  fixed: "已修正",
  unneeded: "无需修改",
  seen: "已确认",
  symptom: "相关症状",
  similar: "别名",
  merged: "同源已归并",
  cancelled: "已取消",
  direct_invite: "定向求助邀请",
  direct_accept: "对方接受求助",
  direct_decline: "对方婉拒求助",
};
export const displayLabel = (s: string) => labels[s] || s;
type CoreCollabPhase =
  | "open"
  | "offered"
  | "working"
  | "checking"
  | "solved"
  | "cancelled"
  | "expired";
type CoreGovStatus =
  | "shadow"
  | "off"
  | "assist"
  | "limited"
  | "support"
  | "refute"
  | "partial"
  | "unknown";

export const COLLAB_PHASE_CONTRACT = COLLAB_PHASE_LABELS satisfies Record<
  CoreCollabPhase,
  string
>;
export const GOVERNANCE_STATUS_CONTRACT =
  GOVERNANCE_STATUS_LABELS satisfies Record<
    CoreGovStatus | VerifyDomainKey,
    string
  >;
