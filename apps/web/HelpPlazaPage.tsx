import { spaceName, topicName } from "./presentation.tsx";
import { useEffect, useState } from "react";
import {
  ArrowRight,
  Clock3,
  HelpCircle,
  MessageSquare,
  Plus,
  Search,
} from "lucide-react";
import type { HelpPlazaGap, HelpPlazaView } from "../../packages/contracts/responses.ts";
import { date, Empty, Pagination } from "./shared.tsx";
import type { Desk } from "./main.tsx";
import { StatCatalog } from "./StatCatalog.tsx";

type BucketKey = "open" | "recurring" | "partial" | "stalled" | "recentlySolved";

const matchBucket = (x: HelpPlazaGap, tab: BucketKey) =>
  tab === "open"
    ? x.bucket !== "recentlySolved"
    : tab === "recentlySolved"
      ? x.bucket === "recentlySolved"
      : Boolean(x[tab]);

export function HelpPlazaPage({
  home,
  page,
  plaza,
  navTo,
  ask,
  openNeedForm,
  jump,
  task,
  doIt,
  read,
  openCoopNeed,
  filters,
  pageFocus,
  pageTab,
  openClaim,
}: Pick<
  Desk,
  | "home"
  | "page"
  | "plaza"
  | "navTo"
  | "ask"
  | "openNeedForm"
  | "jump"
  | "task"
  | "doIt"
  | "read"
  | "openCoopNeed"
  | "filters"
  | "pageFocus"
  | "pageTab"
  | "openClaim"
>) {
  const [tab, setTab] = useState<BucketKey>("open");
  const [spaceFilter, setSpaceFilter] = useState<"all" | "business" | "commons">(
    "all",
  );
  const [kw, setKw] = useState("");
  const [kwDebounced, setKwDebounced] = useState("");
  const [pPage, setPPage] = useState(1);
  const [serverView, setServerView] = useState<HelpPlazaView | null>(null);
  const [loadErr, setLoadErr] = useState("");
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const t = setTimeout(() => setKwDebounced(kw.trim()), 250);
    return () => clearTimeout(t);
  }, [kw]);
  useEffect(() => {
    setPPage(1);
  }, [tab, spaceFilter, kwDebounced]);
  useEffect(() => {
    if (
      pageTab === "open" ||
      pageTab === "recurring" ||
      pageTab === "partial" ||
      pageTab === "stalled" ||
      pageTab === "recentlySolved"
    )
      setTab(pageTab);
  }, [pageTab]);

  useEffect(() => {
    if (page !== "plaza") return;
    let alive = true;
    setServerView(null);
    read("help_plaza", {
      sourceType: "all",
      ...(spaceFilter !== "all" ? { spaceKind: spaceFilter } : {}),
      ...(filters.products?.[0] ? { product: filters.products[0] } : {}),
      bucket: tab,
      ...(kwDebounced ? { query: kwDebounced } : {}),
      paged: true,
      limit: 20,
      offset: (pPage - 1) * 20,
    })
      .then((res) => {
        if (!alive) return;
        setServerView(res as HelpPlazaView);
        setLoadErr("");
      })
      .catch((e: unknown) => {
        if (alive)
          setLoadErr(e instanceof Error ? e.message : "求助广场加载失败");
      });
    return () => {
      alive = false;
    };
  }, [page, tab, spaceFilter, kwDebounced, pPage, reloadTick, plaza, filters.products]);

  if (page !== "plaza") return null;
  if (pageFocus === "resolved") {
    return (
      <StatCatalog
        kind="resolved"
        home={home}
        filters={filters}
        read={read}
        openClaim={openClaim}
        navTo={navTo}
      />
    );
  }

  const scopedNeeds = (plaza?.items ?? []).filter(
    (x) =>
      spaceFilter === "all" ||
      (x.spaceKind || "business") === spaceFilter,
  );
  const fallbackCounts = {
    all: scopedNeeds.length,
    open: scopedNeeds.filter((x) => x.bucket !== "recentlySolved").length,
    recurring: scopedNeeds.filter((x) => x.recurring).length,
    partial: scopedNeeds.filter((x) => x.partial).length,
    stalled: scopedNeeds.filter((x) => x.stalled).length,
    recentlySolved: scopedNeeds.filter(
      (x) => x.bucket === "recentlySolved",
    ).length,
  };
  const counts = serverView?.counts ?? fallbackCounts;
  const filtered = serverView
    ? serverView.items
    : scopedNeeds.filter((x) => matchBucket(x, tab));
  const total = serverView?.total ?? filtered.length;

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
          <button
            className="primary"
            onClick={() => openCoopNeed(g.id)}
          >
            去协作广场认领 <ArrowRight size={14} />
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
              <HelpCircle size={14} /> 公开求助单集市 · 需要认领补证与明确验收条件的需求
            </small>
            <h2>求助广场与知识缺口</h2>
            <p>
              这里只展示<b>所有人可见的公开求助单</b>（普通讨论帖与点名给你的私密定向邀请都不混在这里）。点名邀请与认领承接请去「协作广场」，纯话题交流去「社区议题」。
            </p>
          </div>
          <div className="actions">
            <button
              className="primary"
              onClick={() => openNeedForm({ visibility: "open" })}
            >
              <Plus size={15} /> 登记公开求助
            </button>
            <button onClick={() => openNeedForm({ visibility: "direct" })}>
              向指定同事求助
            </button>
            <button onClick={ask}>发起讨论议题</button>
            <button onClick={() => navTo("topics")}>去社区议题</button>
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
        {loadErr && (
          <div className="err-banner" role="alert" style={{ marginTop: 10 }}>
            <span>{loadErr}</span>
            <button
              type="button"
              onClick={() => setReloadTick((n) => n + 1)}
            >
              重试
            </button>
          </div>
        )}
      </section>

      <div className="tea-tabs" role="group" aria-label="知识缺口分类">
        {tabs.map(([k, title, n]) => (
          <button
            key={k}
            type="button"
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
            <Empty text="该分类下暂无公开求助单，可点击上方「登记公开求助」发布，或切换到其他分类。" />
          </section>
        )}
      </section>
      {total > 20 && (
        <section className="sheet">
          <Pagination
            total={total}
            page={pPage}
            pageSize={20}
            onPage={(n) => {
              setPPage(n);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        </section>
      )}
    </>
  );
}
