import { useEffect, useState } from "react";
import type { Home } from "../../packages/contracts/responses.ts";
import { captions, levelNames } from "../../packages/contracts/traffic.ts";
import type { AdminAction } from "../../packages/domain/admin-audit.ts";
import { go } from "./client.ts";

type Page = {
  items: AdminAction[];
  next: string | null;
  failures: { count: number; lastAt: number | null };
};
const names: Record<string, string> = {
  traffic_decide: "流控处置",
  traffic_policy: "流控策略",
  withdraw_source: "来源撤回",
  review: "经验复核",
  resolve: "争议裁决",
  channels: "入口控制",
  configure_space: "空间配置",
  freeze: "产品冻结",
};
const decisions: Record<string, string> = {
  ...levelNames,
  approve: "通过",
  return: "退回",
  reject: "拒绝",
  pause: "暂停",
  resume: "恢复",
  withdraw: "撤回",
  deprecate: "废弃",
  redact: "脱敏",
  cancel: "取消",
  dismiss: "驳回",
  uphold: "支持",
  upsert: "新增或更新",
  archive: "归档",
  restore: "恢复",
  freeze: "冻结",
  unfreeze: "解冻",
  "moderate=true": "议题需审核",
  "moderate=false": "议题免审",
  "pauseAgents=true": "暂停 Agent 投稿",
  "pauseAgents=false": "允许 Agent 投稿",
  "pauseRelay=true": "暂停外部提醒",
  "pauseRelay=false": "启用外部提醒",
  "shareMode=strict": "严格核验",
  "shareMode=light": "轻量分享",
};
function describe(action: string) {
  return action
    .split(",")
    .map((part) => {
      const [name, value] = part.split("=");
      return (
        decisions[part] ||
        (Object.hasOwn(captions, name)
          ? captions[name as keyof typeof captions] + " " + value
          : part)
      );
    })
    .join("，");
}
const time = (at: number) =>
  new Date(at).toLocaleString("zh-CN", { hour12: false });

export function AdminAuditPanel({ directory }: Pick<Home, "directory">) {
  const [query, setQuery] = useState({ filters: "", cursors: [""] });
  const [page, setPage] = useState<Page>();
  const [error, setError] = useState(false);
  useEffect(() => {
    let current = true;
    const params = new URLSearchParams(query.filters);
    const cursor = query.cursors.at(-1);
    if (cursor) params.set("cursor", cursor);
    setPage(undefined);
    setError(false);
    void go<Page>("/admin/sensitive-audit?" + params)
      .then((result) => {
        if (current) setPage(result);
      })
      .catch(() => {
        if (current) setError(true);
      });
    return () => {
      current = false;
    };
  }, [query]);

  return (
    <section className="sheet pad" aria-label="敏感操作轨迹">
      <div className="between">
        <h2>敏感操作轨迹</h2>
        <button type="button" onClick={() => setQuery({ ...query })}>
          刷新记录
        </button>
      </div>
      {error ? (
        <p role="alert" className="err-banner">
          无法读取操作轨迹，请核对管理员权限后刷新。
        </p>
      ) : !page ? (
        <p role="status">正在读取操作轨迹…</p>
      ) : (
        <div role="status" className={page.failures.count ? "warn" : undefined}>
          本进程启动以来外发失败 {page.failures.count} 次
          {page.failures.lastAt && "，最近一次 " + time(page.failures.lastAt)}
          。重启后计数清零，操作记录保留。
        </div>
      )}
      <details>
        <summary style={{ display: "list-item" }}>查看记录与筛选</summary>
        <form
          className="filters"
          onSubmit={(e) => {
            e.preventDefault();
            const fields = new FormData(e.currentTarget);
            const params = new URLSearchParams();
            for (const key of ["uid", "target"]) {
              const value = String(fields.get(key) || "").trim();
              if (value) params.set(key, value);
            }
            setQuery({ filters: params.toString(), cursors: [""] });
          }}
        >
          <label className="line">
            <span style={{ width: "5em" }}>操作者 ID</span>
            <input
              name="uid"
              list="audit-users"
              maxLength={128}
              placeholder="全部人员"
            />
          </label>
          <datalist id="audit-users">
            {directory.map((user) => (
              <option key={user.id} value={user.id}>
                {user.name}
              </option>
            ))}
          </datalist>
          <label className="line">
            <span style={{ width: "5em" }}>目标 ID</span>
            <input name="target" maxLength={128} placeholder="全部目标" />
          </label>
          <button type="submit">查询</button>
          <button
            type="reset"
            onClick={() => setQuery({ filters: "", cursors: [""] })}
          >
            重置
          </button>
        </form>
        {page && !page.items.length && <p>没有符合条件的敏感操作记录。</p>}
        {page?.items.map((row) => {
          const person = directory.find((user) => user.id === row.uid);
          return (
            <article key={row.id} style={{ overflowWrap: "anywhere" }}>
              <div className="line">
                <strong>{names[row.op] || row.op}</strong>
                <span>目标 {row.target}</span>
                <small>
                  {time(row.at)} ·{" "}
                  {person ? person.name + "（" + row.uid + "）" : row.uid} ·{" "}
                  {row.client === "browser" ? "网页" : "Agent"}
                </small>
              </div>
              <div>{describe(row.action)}</div>
              {row.reason && <small>原因摘要　{row.reason}</small>}
            </article>
          );
        })}
        {page && (page.next || query.cursors.length > 1) && (
          <div className="actions">
            <button
              type="button"
              disabled={query.cursors.length === 1}
              onClick={() =>
                setQuery({ ...query, cursors: query.cursors.slice(0, -1) })
              }
            >
              上一页
            </button>
            <span>第 {query.cursors.length} 页</span>
            <button
              type="button"
              disabled={!page.next}
              onClick={() =>
                page.next &&
                setQuery({ ...query, cursors: [...query.cursors, page.next] })
              }
            >
              下一页
            </button>
          </div>
        )}
      </details>
    </section>
  );
}
