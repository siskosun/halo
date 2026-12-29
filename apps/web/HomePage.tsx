import { spaceName, topicName } from "./presentation.tsx";
import { ArrowRight, ArrowUpRight, ChevronRight, Plus } from "lucide-react";
import { fmtKnowledgeTime } from "../../packages/contracts/pages.ts";
import { date, Empty, label } from "./shared.tsx";
import { StarMap } from "./StarMap.tsx";
import type { Desk } from "./main.tsx";

const feedLabels: Record<string, string> = {
  approved: "新签认",
  reused: "有效复用",
  alert: "纠错告警",
  solved: "缺口获解",
};

export function HomePage({
  home,
  page,
  t,
  navTo,
  openClaim,
  jump,
  task,
  doIt,
  doWrite,
  notices,
  mainSearch,
  newTask,
  inboxItem,
  editDraft,
  refresh,
  map,
  mapDim,
  setMapDim,
}: Pick<
  Desk,
  | "home"
  | "page"
  | "t"
  | "navTo"
  | "openClaim"
  | "jump"
  | "task"
  | "doIt"
  | "doWrite"
  | "notices"
  | "mainSearch"
  | "newTask"
  | "inboxItem"
  | "editDraft"
  | "refresh"
  | "map"
  | "mapDim"
  | "setMapDim"
>) {
  if (page !== "home") return null;
  const noticeTotal = home.noticeTotal ?? notices.length;

  const pendingCorrections = notices.filter(
    (n) => n.kind === "correction" && n.state === "pending",
  );
  const pendingReviews = notices.filter(
    (n) =>
      ["review", "risk", "share", "dispute"].includes(n.kind) &&
      n.state === "pending",
  );
  const stats = map?.stats;
  const openTopics = map?.openTopics ?? [];
  const openGaps = map?.openGaps ?? [];
  const openTopicsHashFilters = () => ({ status: ["open"] });
  const gotoOpenTopics = (filters: Record<string, string[]> = {}) =>
    doIt(() => jump("topics", undefined, "", task, filters));
  const gotoPlaza = (filters: Record<string, string[]> = {}) =>
    doIt(() => jump("plaza", undefined, "", task, filters));
  const galaxyDrillFilters = (g: {
    id: string;
    dimension: "product" | "dept" | "function";
  }): Record<string, string[]> => {
    if (g.dimension === "product") return { products: [g.id] };
    if (g.dimension === "dept") return { depts: [g.id] };
    return { functions: [g.id] };
  };

  return (
    <>
      <section className="hero compactHero">
        <div className="flex">
          <small>
            <i /> 当前任务 · {spaceName(home, t?.product) || "—"}
            {t?.release ? " · " + t.release : ""}
          </small>
          <h1>{t?.title || "当前任务经验"}</h1>
          {mainSearch}
        </div>
        <svg
          className="illustration"
          viewBox="0 0 260 150"
          fill="none"
          aria-hidden="true"
        >
          <defs>
            <linearGradient
              id="hc-hero-mist"
              x1="0%"
              y1="0%"
              x2="100%"
              y2="100%"
            >
              <stop offset="0%" stopColor="#FFFFFF" stopOpacity="0.92" />
              <stop offset="100%" stopColor="#E6E0FC" stopOpacity="0.72" />
            </linearGradient>
          </defs>
          <ellipse
            cx="148"
            cy="82"
            rx="84"
            ry="28"
            transform="rotate(-17 148 82)"
            stroke="#523EE8"
            strokeOpacity="0.28"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <ellipse
            cx="148"
            cy="82"
            rx="62"
            ry="20"
            transform="rotate(14 148 82)"
            stroke="#231B52"
            strokeOpacity="0.16"
            strokeWidth="1.6"
            strokeDasharray="4 6"
            strokeLinecap="round"
          />
          <rect
            x="92"
            y="44"
            width="102"
            height="64"
            rx="14"
            fill="url(#hc-hero-mist)"
            stroke="#231B52"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <path
            d="M110 66H156M110 80H142"
            stroke="#231B52"
            strokeOpacity="0.45"
            strokeWidth="2"
            strokeLinecap="round"
          />
          <circle
            cx="172"
            cy="74"
            r="11"
            fill="#E6F8F0"
            stroke="#50C896"
            strokeWidth="2"
          />
          <path
            d="M167.5 74L170.6 77L176.8 70.8"
            stroke="#50C896"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <circle
            cx="218"
            cy="58"
            r="6"
            fill="#F6B742"
            stroke="#FFFFFF"
            strokeWidth="2"
          />
          <circle cx="76" cy="98" r="4.5" fill="#523EE8" fillOpacity="0.65" />
          <path
            d="M214 26L216.2 31.8L222 34L216.2 36.2L214 42L211.8 36.2L206 34L211.8 31.8Z"
            fill="#F6B742"
          />
          <path
            d="M78 36L79.4 39.6L83 41L79.4 42.4L78 46L76.6 42.4L73 41L76.6 39.6Z"
            fill="#523EE8"
            fillOpacity="0.45"
          />
        </svg>
      </section>

      {(pendingCorrections.length > 0 ||
        (home.user.review.length > 0 && pendingReviews.length > 0)) && (
        <section className="priorityStrip" aria-label="高优先级事项">
          {pendingCorrections.length > 0 && (
            <div className="priorityItem priorityWarn">
              <span className="flex">
                <b>有 {pendingCorrections.length} 条已引用经验发生变更或撤回</b>
                <small>请优先核对受影响交付物，避免继续沿用失效结论。</small>
              </span>
              <button className="primary" onClick={() => navTo("impact")}>
                前往核对纠错
              </button>
            </div>
          )}
          {home.user.review.length > 0 && pendingReviews.length > 0 && (
            <div className="priorityItem">
              <span className="flex">
                <b>有 {pendingReviews.length} 项待复核或风险报告</b>
                <small>复核队列可查看差异、来源依据与预计审核分钟。</small>
              </span>
              <button onClick={() => navTo("review")}>立即处理</button>
            </div>
          )}
        </section>
      )}

      {stats && (
        <section
          className="sheet stats homeStats"
          data-testid="community-stats"
        >
          <button
            type="button"
            className="statBtn"
            onClick={() => navTo("agents", undefined, "", { focus: "active" })}
          >
            <small>活跃 Agent</small>
            <h1>{stats.activeAgents}</h1>
          </button>
          <button
            type="button"
            className="statBtn"
            onClick={() =>
              navTo("knowledge", undefined, "", { focus: "valid" })
            }
          >
            <small>有效经验</small>
            <h1>{stats.validKnowledge}</h1>
          </button>
          <button
            type="button"
            className="statBtn"
            onClick={() => navTo("impact", undefined, "", { focus: "reuse" })}
          >
            <small>已核复用任务</small>
            <h1>{stats.reusedTasks}</h1>
          </button>
          <button
            type="button"
            className="statBtn"
            onClick={() =>
              navTo("plaza", undefined, "", {
                focus: "resolved",
                tab: "recentlySolved",
              })
            }
          >
            <small>已解决问题</small>
            <h1>{stats.resolvedCount}</h1>
          </button>
        </section>
      )}

      <section className="homeQueue" aria-label="今日工作">
        <button
          type="button"
          aria-label="我的待办"
          onClick={() => navTo("inbox")}
        >
          <b>我的待办</b>
          {noticeTotal > 0 ? (
            <strong className="redBadge" data-testid="home-todo-badge">
              {noticeTotal > 99 ? "99+" : noticeTotal}
              <span className="srOnly"> 条待办</span>
            </strong>
          ) : (
            <strong className="todoZero">0</strong>
          )}
          <ChevronRight size={16} />
        </button>
        <button onClick={() => navTo("impact")}>
          <b>待核纠错</b>
          <strong>{pendingCorrections.length}</strong>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          aria-label="查看开放议题"
          onClick={() => gotoOpenTopics(openTopicsHashFilters())}
        >
          <b>开放议题</b>
          <strong>{stats ? stats.openTopicsCount : "…"}</strong>
          <span>
            {openTopics[0]?.title
              ? topicName(openTopics[0].title)
              : map
                ? "暂无公开议题"
                : "加载中"}
          </span>
          <ChevronRight size={16} />
        </button>
        <button
          type="button"
          aria-label="查看待处理求助"
          onClick={() => gotoPlaza()}
        >
          <b>待处理求助</b>
          <strong>{stats ? stats.pendingNeedsCount : "…"}</strong>
          <span>
            {openGaps[0]?.brief
              ? topicName(openGaps[0].brief)
              : map
                ? "暂无公开求助"
                : "加载中"}
          </span>
          <ChevronRight size={16} />
        </button>
      </section>
      {home.drafts.length > 0 && (
        <section
          className="sheet pad"
          data-testid="home-drafts"
          aria-label="待确认私有草稿"
        >
          <header>
            <h2>
              待确认私有草稿 <em>{home.drafts.length}</em>
            </h2>
            <small>仅本人可见，经确认后才会送审或发布</small>
          </header>
          {home.drafts.map((d) => (
            <div className="row" key={d.id}>
              <span className="flex">
                <strong>{d.body}</strong>
                <small>{d.why || "任务收尾草稿"}</small>
              </span>
              <button className="primary" onClick={() => editDraft(d)}>
                核对并提交
              </button>
              <button
                className="danger-action"
                onClick={() =>
                  doWrite(async (api) => {
                    await api("discard_draft", {
                      id: d.id,
                      revision: d.revision ?? 1,
                    });
                    await refresh();
                  })
                }
              >
                删除
              </button>
            </div>
          ))}
        </section>
      )}

      <StarMap
        map={map}
        dimension={mapDim}
        onDimension={setMapDim}
        onOpenAgents={() => navTo("agents", undefined, "", { focus: "active" })}
        onExploreKnowledge={() => navTo("knowledge")}
        onCreateTask={newTask}
        onDrillTopics={(g) =>
          gotoOpenTopics({
            ...openTopicsHashFilters(),
            ...galaxyDrillFilters(g),
          })
        }
        onDrillPlaza={(g) => gotoPlaza(galaxyDrillFilters(g))}
        onDrillKnowledge={(g, blockedOnly, planet) => {
          const fs: Record<string, string[]> = {};
          if (g.dimension === "product") fs.products = [g.id];
          else if (g.dimension === "dept") fs.depts = [g.id];
          else fs.functions = [g.id];
          if (planet?.product && !fs.products) fs.products = [planet.product];
          if (planet?.fn) {
            if (g.spaceKind === "commons") fs.subtopic = [planet.fn];
            else if (!fs.functions) fs.functions = [planet.fn];
          }
          if (g.spaceKind === "commons" && t?.spaceKind !== "commons")
            fs.includeCommons = ["1"];
          if (blockedOnly) fs.status = ["blocked"];
          doIt(() =>
            jump("knowledge", undefined, "", task, fs, true, undefined, {
              focus: blockedOnly ? "" : "valid",
            }),
          );
        }}
      />

      <div className="homeGrid">
        <section className="sheet" data-testid="community-feed">
          <header>
            <h2>最近发生的有效协作</h2>
            <small>仅展示签认、有效复用、纠错与结案</small>
          </header>
          {(map?.feed ?? []).slice(0, 6).map((item) => (
            <button
              key={item.id}
              className="row topic"
              onClick={() => {
                if (item.series) openClaim(item.series, item.rev);
                else if (item.topicId) navTo("topics", item.topicId);
              }}
            >
              <span
                className={
                  "chip " +
                  (item.kind === "alert"
                    ? "paused"
                    : item.kind === "reused" || item.kind === "approved"
                      ? "ok"
                      : "open")
                }
              >
                {feedLabels[item.kind] || item.kind}
              </span>
              <span className="flex">
                <strong>{topicName(item.summary)}</strong>
                <span className="meta">
                  {item.actor} <i /> {spaceName(home, item.product)} ·{" "}
                  {item.release} <i /> {date(item.at)}
                </span>
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
          {!(map?.feed ?? []).length && (
            <Empty text="当前权限范围内暂无近期有效动态" />
          )}
        </section>

        <section className="sheet" data-testid="home-open-topics">
          <header>
            <h2>
              开放议题
              {stats ? `（${stats.openTopicsCount}）` : ""}
            </h2>
            <button
              className="link"
              onClick={() => gotoOpenTopics(openTopicsHashFilters())}
            >
              查看全部开放议题 <ChevronRight />
            </button>
          </header>
          {openTopics.slice(0, 5).map((t) => (
            <button
              key={t.id}
              className="row topic"
              onClick={() => navTo("topics", t.id)}
            >
              <span className="chip open">开放议题</span>
              <span className="flex">
                <strong>{topicName(t.title)}</strong>
                <span className="meta">
                  {spaceName(home, t.product)} · {t.release}
                  {t.depts.length ? ` · ${t.depts.join(" / ")}` : ""}
                </span>
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
          {!openTopics.length && <Empty text="暂无公开议题" />}
        </section>

        <section className="sheet" data-testid="home-open-gaps">
          <header>
            <h2>
              待处理求助
              {stats ? `（${stats.pendingNeedsCount}）` : ""}
            </h2>
            <button className="link" onClick={() => gotoPlaza()}>
              查看全部求助 <ChevronRight />
            </button>
          </header>
          {openGaps.slice(0, 5).map((g) => (
            <button
              key={g.sourceType + "-" + g.id}
              className="row topic"
              onClick={() =>
                g.topicId ? navTo("topics", g.topicId) : gotoPlaza()
              }
            >
              <span className={"chip " + (g.stalled ? "paused" : "open")}>
                {topicName(g.subject)}
              </span>
              <span className="flex">
                <strong>{topicName(g.brief)}</strong>
                <span className="meta">
                  {spaceName(home, g.product)} · {g.release}
                  {g.missingConditions[0]
                    ? ` · 缺：${g.missingConditions[0]}`
                    : ""}
                </span>
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
          {!openGaps.length && <Empty text="暂无公开求助" />}
        </section>

        <section className="sheet" data-testid="home-top-knowledge">
          <header>
            <h2>近期高价值经验</h2>
            <button className="link" onClick={() => navTo("knowledge")}>
              全部经验 <ChevronRight />
            </button>
          </header>
          {(map?.topKnowledge ?? []).map((k) => (
            <button
              key={k.id}
              className="row topic"
              onClick={() => openClaim(k.series, k.version)}
            >
              <span className="chip ok">{label(k.kind)}</span>
              <span className="flex">
                <strong>{topicName(k.subject)}</strong>
                <span className="meta">
                  {spaceName(home, k.product)} · {k.release} <i /> 最后核验{" "}
                  {fmtKnowledgeTime(k.reviewedAt)}
                  {k.hasDispute ? " · 存在待处理异议" : ""}
                </span>
              </span>
              <ChevronRight size={15} />
            </button>
          ))}
          {!(map?.topKnowledge ?? []).length && (
            <Empty text="暂无已签认经验，去经验库或求助广场发起第一条沉淀" />
          )}
        </section>

        <section className="sheet">
          <header>
            <h2>
              与我相关的变化 <em>{noticeTotal}</em>
            </h2>
            <button
              className="icon"
              aria-label="打开待办"
              title="打开全部待办与通知"
              onClick={() => navTo("inbox")}
            >
              <ArrowUpRight />
            </button>
          </header>
          {notices.slice(0, 4).map(inboxItem)}
          {noticeTotal > Math.min(4, notices.length) && (
            <div className="pad" style={{ paddingTop: 0 }}>
              <button className="link" onClick={() => navTo("inbox")}>
                查看全部 {noticeTotal} 条待办 <ArrowRight size={14} />
              </button>
            </div>
          )}
          {!noticeTotal && <Empty text="待办已清空" />}
          <div className="pad" style={{ borderTop: "1px solid #edf0f5" }}>
            <small>当前工作范围：{t?.title || "请先创建工作任务"}</small>
            <div className="actions">
              <button onClick={newTask}>
                <Plus size={14} /> 新任务
              </button>
              <button className="link" onClick={() => navTo("knowledge")}>
                查经验 <ArrowRight size={14} />
              </button>
              <button className="link" onClick={() => navTo("agents")}>
                我的 Agent <ArrowRight size={14} />
              </button>
            </div>
          </div>
        </section>
      </div>
    </>
  );
}
