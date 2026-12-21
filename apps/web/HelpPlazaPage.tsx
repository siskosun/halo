import { spaceName, topicName } from "./presentation.tsx";
import { useState } from "react";
import {
  ArrowRight,
  Clock3,
  HelpCircle,
  MessageSquare,
  Plus,
  Search,
} from "lucide-react";
import type { HelpPlazaGap } from "../../packages/contracts/responses.ts";
import { date, Empty, label } from "./shared.tsx";
import type { Desk } from "./main.tsx";

type BucketKey = "open" | "recurring" | "partial" | "stalled" | "recentlySolved";

export function HelpPlazaPage({
  home,
  page,
  plaza,
  navTo,
  ask,
  jump,
  task,
  doIt,
}: Desk) {
  const [tab, setTab] = useState<BucketKey>("open");
  const [spaceFilter, setSpaceFilter] = useState<"all" | "business" | "commons">(
    "all",
  );
  const [kw, setKw] = useState("");
  if (page !== "plaza") return null;

  const all = plaza?.items ?? [];
  const counts = plaza?.counts ?? {
    all: 0,
    open: 0,
    recurring: 0,
    partial: 0,
    stalled: 0,
    recentlySolved: 0,
  };

  const filtered = all.filter((x) => {
    if (spaceFilter !== "all" && (x.spaceKind || "business") !== spaceFilter)
      return false;
    const matchTab =
      tab === "open"
        ? x.bucket !== "recentlySolved"
        : tab === "recurring"
          ? x.recurring
          : tab === "partial"
            ? x.partial
            : tab === "stalled"
              ? x.stalled
              : x.bucket === "recentlySolved";
    if (!matchTab) return false;
    if (!kw.trim()) return true;
    const s = kw.trim().toLowerCase();
    return [
      x.brief,
      x.decision,
      x.missingSummary,
      x.subject,
      x.subtopic || "",
      x.product,
      x.release,
    ]
      .join(" ")
      .toLowerCase()
      .includes(s);
  });

  const tabs: [BucketKey, string, number][] = [
    ["open", "待解决", counts.open],
    ["recurring", "跨部门反复遇到", counts.recurring],
    ["partial", "已有部分依据", counts.partial],
    ["stalled", "长期未决", counts.stalled],
    ["recentlySolved", "最近解决待沉淀", counts.recentlySolved],
  ];

  const renderGap = (g: HelpPlazaGap) => (
    <article key={g.sourceType + "-" + g.id} className="gapCard" data-testid="plaza-gap-card">
      <div className="between">
        <div className="line">
          <span
            className={
              "chip " +
              (g.bucket === "recentlySolved"
                ? "ok"
                : g.stalled
                  ? "paused"
                  : "open")
            }
          >
            {g.bucket === "recentlySolved"
              ? "已解决 · 待沉淀经验"
              : g.stalled
                ? "长期未决"
                : "待解决"}
          </span>
          <span className="chip">{topicName(g.subject)}</span>
          {g.spaceKind === "commons" && <span className="chip ok">公共工坊</span>}
          {g.subtopic && <span className="chip">{g.subtopic}</span>}
          {g.recurring && <span className="chip paused">反复出现</span>}
          {g.partial && <span className="chip ok">已有部分依据</span>}
          <span className="scopeTag">
            {spaceName(home, g.product)} · {g.release}
          </span>
          <small>
            {g.ownerName} · {date(g.at)}
          </small>
        </div>
        {g.due && (
          <small className="line">
            <Clock3 size={13} /> 截止 {date(g.due)}
          </small>
        )}
      </div>

      <h3>{topicName(g.brief)}</h3>
      {g.decision && (
        <p className="gapMetaLine">
          <b>待定决策：</b>
          {g.decision}
        </p>
      )}
      <div className="gapCols">
        <div className="gapCol confirmed">
          <span className="gapColTitle">
            已确认 / 已有依据（{g.evidenceCount}）
          </span>
          <ul>
            {g.confirmedConditions.length > 0 ? (
              g.confirmedConditions.map((c, i) => <li key={i}>{c}</li>)
            ) : (
              <li className="muted">尚无已确认条件</li>
            )}
          </ul>
        </div>
        <div className="gapCol missing">
          <span className="gapColTitle">尚缺失 / 验收条件</span>
          <ul>
            {g.missingConditions.length > 0 ? (
              g.missingConditions.map((c, i) => <li key={i}>{c}</li>)
            ) : g.missingSummary ? (
              <li>{g.missingSummary}</li>
            ) : (
              <li className="muted">已完成条件核对，可整理为正式经验</li>
            )}
          </ul>
        </div>
      </div>

      <div className="actions">
        {g.sourceType === "need" && g.bucket !== "recentlySolved" && (
          <button className="primary" onClick={() => navTo("coop")}>
            参与解决 / 认领 <ArrowRight size={14} />
          </button>
        )}
        {g.topicId && (
          <button onClick={() => navTo("topics", g.topicId)}>
            <MessageSquare size={14} /> 查看议题与补证
          </button>
        )}
        <button
          onClick={() =>
            doIt(() =>
              jump("knowledge", undefined, g.brief.slice(0, 24), task, {
                products: [g.product],
                ...(g.subtopic ? { subtopic: [g.subtopic] } : {}),
                ...(g.spaceKind === "commons" ? { includeCommons: ["1"] } : {}),
              }),
            )
          }
        >
          <Search size={14} /> 查关联经验
        </button>
      </div>
    </article>
  );

  return (
    <>
      <section className="sheet pad">
        <div className="between">
          <div>
            <small className="eyebrow">
              <HelpCircle size={14} /> 发现真实业务缺口 · 取消货币悬赏，以事实补证驱动
            </small>
            <h2>求助广场与知识缺口</h2>
            <p>
              聚合当前权限范围内待解决的协作需求与开放议题，系统化暴露反复踩坑点与长期未决项。
            </p>
          </div>
          <div className="actions">
            <button className="primary" onClick={ask}>
              <Plus size={15} /> 发起议题
            </button>
            <button onClick={() => navTo("coop")}>登记结构化缺口</button>
            <button onClick={() => navTo("topics")}>查看全部社区议题</button>
          </div>
        </div>

        <div className="search" style={{ marginTop: 14 }}>
          <Search size={18} />
          <input
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            aria-label="筛选求助缺口"
            placeholder="按关键词、产品/主题域、受控子专题、技术栈或所需职能筛选缺口…"
          />
        </div>
        <div className="actions" style={{ marginTop: 10 }} role="group" aria-label="空间范围筛选">
          {(
            [
              ["all", "全部空间"],
              ["business", "公司业务缺口"],
              ["commons", "公共主题悬赏"],
            ] as const
          ).map(([k, text]) => (
            <button
              key={k}
              type="button"
              className={spaceFilter === k ? "primary" : ""}
              onClick={() => setSpaceFilter(k)}
            >
              {text}
            </button>
          ))}
        </div>
      </section>

      <div className="tea-tabs" aria-label="知识缺口分类">
        {tabs.map(([k, title, n]) => (
          <button
            key={k}
            aria-pressed={tab === k}
            onClick={() => setTab(k)}
          >
            {title}
            {n > 0 && <em>{n}</em>}
          </button>
        ))}
      </div>

      <section className="gapList">
        {filtered.map(renderGap)}
        {!filtered.length && (
          <section className="sheet pad">
            <Empty text="该分类下暂无可见知识缺口，可切换到「查看全部社区议题」或发起新问题。" />
          </section>
        )}
      </section>
    </>
  );
}
