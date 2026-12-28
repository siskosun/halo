export function localDateTimeInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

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
export const date = (v?: number | null) =>
  v
    ? new Date(v).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      })
    : "未设置";
export const split = (v?: unknown) =>
  typeof v !== "string" ? undefined : v.split(/[，,\s]+/).filter(Boolean);

export const label = (s: string) => labels[s] || s;
export const ident = (id: string) =>
  id?.length > 20 ? id.slice(0, 8) + "…" + id.slice(-6) : id;
export function avatarTone(roleOrDept?: string) {
  if (!roleOrDept) return "";
  if (/测试|质量|核验|qa/i.test(roleOrDept)) return "gold";
  if (/复核|治理|审核|管理/i.test(roleOrDept)) return "sage";
  if (/产品|运营|数据|分析|访客/i.test(roleOrDept)) return "mist";
  return "";
}
export function State({ v }: { v: string }) {
  return <span className={"chip " + v}>{label(v)}</span>;
}
export function Empty({ text = "暂无记录" }: { text?: string }) {
  return (
    <div className="empty">
      <span className="emptyGlyph" aria-hidden="true">
        <svg width="30" height="30" viewBox="0 0 32 32" fill="none">
          <ellipse
            cx="16"
            cy="17"
            rx="12.5"
            ry="5"
            transform="rotate(-18 16 17)"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            opacity="0.55"
          />
          <circle cx="25.5" cy="13.5" r="2.2" fill="#F6B742" />
          <path
            d="M11.5 16.5L14.5 19.5L20.5 13"
            stroke="#50C896"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M8.5 7.5L9.2 9.3L11 10L9.2 10.7L8.5 12.5L7.8 10.7L6 10L7.8 9.3Z"
            fill="#F6B742"
          />
        </svg>
      </span>
      <span>{text}</span>
    </div>
  );
}

export function SkeletonList({ rows = 4 }: { rows?: number }) {
  return (
    <div className="skeleton-list" role="status" aria-label="正在加载列表">
      {Array.from({ length: rows }).map((_, i) => (
        <div className="skeleton-row" key={i}>
          <span className="skeleton-avatar" />
          <div className="skeleton-body">
            <span className="skeleton-line wide" />
            <span className="skeleton-line short" />
          </div>
        </div>
      ))}
    </div>
  );
}

// 页码是展示位置。顺序翻页按各页起点续读，旧接口和深链可按页码定位。
export class PageStarts {
  private starts: (string | undefined)[] = [];
  request(page: number) {
    const cursor = this.starts[page - 1];
    return cursor ? { cursor } : { offset: (page - 1) * 20 };
  }
  remember(page: number, next?: string | null) {
    this.starts.length = page;
    if (next) this.starts.push(next);
  }
}

export function Pagination({
  total,
  page,
  pageSize = 20,
  nextCursor,
  loading,
  onPage,
}: {
  total: number;
  page: number;
  pageSize?: number;
  nextCursor?: string | null;
  loading?: boolean;
  onPage: (next: number) => void;
}) {
  const estimate = Math.max(1, Math.ceil(total / pageSize));
  const pages =
    nextCursor === undefined
      ? estimate
      : nextCursor
        ? Math.max(page + 1, estimate)
        : page;
  if (pages <= 1) return null;
  const cur = Math.min(Math.max(1, page), pages);
  return (
    <nav className="pagination" aria-label="分页导航">
      <small>
        共 {total} 条 · 第 {cur} / {pages} 页
      </small>
      <div className="line">
        <button
          type="button"
          disabled={loading || cur <= 1}
          onClick={() => onPage(cur - 1)}
        >
          上一页
        </button>
        <button
          type="button"
          disabled={loading || cur >= pages}
          onClick={() => onPage(cur + 1)}
        >
          下一页
        </button>
      </div>
    </nav>
  );
}
