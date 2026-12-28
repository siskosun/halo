export function localDateTimeInputValue(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

import { displayLabel as label } from "../../packages/contracts/status-labels.ts";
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

export { label };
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
