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
import type {
  HelpPlazaFocus,
  HelpPlazaGap,
  HelpPlazaView,
} from "../../packages/contracts/responses.ts";
import { date, Empty, PageStarts, Pagination } from "./shared.tsx";
import { knowledgeReturn, returnToKnowledge } from "./client.ts";
import type { Desk } from "./main.tsx";
import { StatCatalog } from "./StatCatalog.tsx";

type BucketKey =
  "open" | "recurring" | "partial" | "stalled" | "recentlySolved";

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
  const [spaceFilter, setSpaceFilter] = useState<
    "all" | "business" | "commons"
  >("all");
  const [kw, setKw] = useState("");
  const [kwDebounced, setKwDebounced] = useState("");
  const product = filters.products?.[0];
  const depts = filters.depts || [];
  const functions = filters.functions || [];
  const scopeKey = JSON.stringify([product || "", depts, functions]);
  const hasScopeFilter = Boolean(product || depts.length || functions.length);
  const [paging, setPaging] = useState(() => ({
    scopeKey,
    page: 1,
    starts: new PageStarts(),
  }));
  const { page: pPage, starts: pageStarts } = paging;
  const resetPage = (page = 1) => {
    setPaging({ scopeKey, page, starts: new PageStarts() });
  };
  const [serverView, setServerView] = useState<HelpPlazaView | null>(null);
  const [listLoading, setListLoading] = useState(false);
  const [loadErr, setLoadErr] = useState("");
  const [reloadTick, setReloadTick] = useState(0);
  // 深链定位：相似求助单号来自 #plaza?need=<id>，由服务端回答它当前可见状态与所在页码。
  const [focusNeed, setFocusNeed] = useState("");
  const [focusStatus, setFocusStatus] = useState<"" | HelpPlazaFocus["status"]>(
    "",
  );
  const [focusBrief, setFocusBrief] = useState("");

  useEffect(() => {
    const t = setTimeout(() => {
      if (kw.trim() === kwDebounced) return;
      resetPage();
      setKwDebounced(kw.trim());
    }, 250);
    return () => clearTimeout(t);
  }, [kw, kwDebounced]);
  useEffect(() => {
    if (
      pageTab === "open" ||
      pageTab === "recurring" ||
      pageTab === "partial" ||
      pageTab === "stalled" ||
      pageTab === "recentlySolved"
    ) {
      setTab(pageTab);
      resetPage();
    }
  }, [pageTab]);

  // 深链目标单号只在进入求助广场时从地址片段读取，避免跟随本地筛选/分页丢失。
  useEffect(() => {
    if (page !== "plaza") return;
    let target = "";
    try {
      target = (
        new URLSearchParams(location.hash.split("?")[1] || "").get("need") || ""
      ).trim();
    } catch {
      target = "";
    }
    setFocusNeed(target);
    if (!target) {
      setFocusStatus("");
      setFocusBrief("");
    }
  }, [page, reloadTick]);

  // 定位目标求助单：清空本地关键词/空间筛选，并跳到该单所在分类与页码。
  useEffect(() => {
    if (page !== "plaza" || !focusNeed) return;
    let alive = true;
    setKw("");
    setKwDebounced("");
    setSpaceFilter("all");
    read("help_plaza", {
      sourceType: "need",
      publicOnly: true,
      ...(product ? { product } : {}),
      ...(depts.length ? { depts } : {}),
      ...(functions.length ? { functions } : {}),
      need: focusNeed,
      paged: true,
      limit: 20,
      offset: 0,
    })
      .then((res) => {
        if (!alive) return;
        const focus = (res as HelpPlazaView).focus;
        const status = focus?.status ?? "missing";
        setFocusStatus(status);
        setFocusBrief(focus?.brief || "");
        if (hasScopeFilter && status === "filtered") {
          // 目标在当前范围筛选之外，清掉范围筛选后重新定位。
          doIt(() => jump("plaza", undefined, "", task, {}));
          return;
        }
        if (!focus || (status !== "open" && status !== "solved")) return;
        // 定位目标前先进入列表加载态，避免旧列表/空列表让提示闪成「未能定位」或丢掉题面。
        setServerView(null);
        setListLoading(true);
        setTab(focus.tab === "recentlySolved" ? "recentlySolved" : "open");
        resetPage(Math.max(1, focus.page || 1));
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setFocusStatus("missing");
        setFocusBrief("");
        setLoadErr(e instanceof Error ? e.message : "求助广场加载失败");
      });
    return () => {
      alive = false;
    };
  }, [page, focusNeed, scopeKey]);

  useEffect(() => {
    if (page !== "plaza") return;
    if (paging.scopeKey !== scopeKey) {
      resetPage();
      return;
    }
    let alive = true;
    setServerView(null);
    setListLoading(true);
    read("help_plaza", {
      sourceType: "need",
      publicOnly: true,
      ...(spaceFilter !== "all" ? { spaceKind: spaceFilter } : {}),
      ...(product ? { product } : {}),
      ...(depts.length ? { depts } : {}),
      ...(functions.length ? { functions } : {}),
      bucket: tab,
      ...(kwDebounced ? { query: kwDebounced } : {}),
      paged: true,
      limit: 20,
      ...pageStarts.request(pPage),
    })
      .then((res) => {
        if (!alive) return;
        pageStarts.remember(pPage, res.nextCursor);
        setServerView(res);
        setListLoading(false);
        setLoadErr("");
      })
      .catch((e: unknown) => {
        if (!alive) return;
        setListLoading(false);
        setLoadErr(e instanceof Error ? e.message : "求助广场加载失败");
      });
    return () => {
      alive = false;
    };
  }, [
    page,
    tab,
    spaceFilter,
    kwDebounced,
    paging,
    reloadTick,
    plaza,
    scopeKey,
  ]);

  const focusLocating = focusStatus === "open" || focusStatus === "solved";
  const focusFound = !!(
    focusLocating &&
    focusNeed &&
    serverView?.items.some((g) => g.sourceType === "need" && g.id === focusNeed)
  );
  useEffect(() => {
    if (!focusNeed || !focusFound) return;
    const tmr = setTimeout(() => {
      document
        .getElementById("plaza-need-" + focusNeed)
        ?.scrollIntoView({ block: "center", behavior: "smooth" });
    }, 80);
    return () => clearTimeout(tmr);
  }, [focusNeed, focusFound]);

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
    (x) => spaceFilter === "all" || (x.spaceKind || "business") === spaceFilter,
  );
  const fallbackCounts = {
    all: scopedNeeds.length,
    open: scopedNeeds.filter((x) => x.bucket !== "recentlySolved").length,
    recurring: scopedNeeds.filter((x) => x.recurring).length,
    partial: scopedNeeds.filter((x) => x.partial).length,
    stalled: scopedNeeds.filter((x) => x.stalled).length,
    recentlySolved: scopedNeeds.filter((x) => x.bucket === "recentlySolved")
      .length,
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

  const focusNote = (() => {
    if (!focusNeed || !focusStatus) return "";
    const label = focusBrief ? "「" + topicName(focusBrief) + "」" : "";
    // 定位/列表请求仍在途时只提示正在定位并保留目标题面，不提前宣告定位失败。
    const locating = listLoading || !serverView;
    if (focusStatus === "open")
      return focusFound
        ? `已定位到相似求助${label}，已高亮该条；原表单草稿仍保留在打开它的标签页。`
        : locating
          ? `正在定位相似求助${label}…`
          : "未能在当前列表定位到这条相似求助，可能被筛选条件挡住；可清空关键词与空间筛选后重试。";
    if (focusStatus === "solved")
      return focusFound
        ? `相似求助${label}已结案，已切到「最近解决待沉淀」并高亮该条，可在核对后沉淀经验。`
        : locating
          ? `正在定位已结案的相似求助${label}…`
          : "这条相似求助已结案，但当前列表未能定位到它；可在「最近解决待沉淀」中查找。";
    if (focusStatus === "cancelled")
      return "这条相似求助已撤回或取消，不再在求助广场公开展示；未定位到条目，下方仍是当前可见的求助单。";
    if (focusStatus === "hidden")
      return "这条相似求助不在当前账号的可见范围内（可能是指定求助、其他空间或权限受限）；未定位到条目，下方仍是当前可见的求助单。";
    if (focusStatus === "filtered")
      return "这条相似求助被当前筛选条件挡住，未在列表中定位到；清空关键词与空间筛选后可重新查找。";
    return "未找到这条相似求助，它可能已被移除或当前不可见；未定位到条目，下方仍是当前可见的求助单。";
  })();
  const focusIsTarget = (g: HelpPlazaGap) =>
    focusFound && g.sourceType === "need" && g.id === focusNeed;

  const renderGap = (g: HelpPlazaGap) => (
    <article
      key={g.sourceType + "-" + g.id}
      id={g.sourceType === "need" ? "plaza-need-" + g.id : undefined}
      className={"gapCard" + (focusIsTarget(g) ? " focusNeedCard" : "")}
      data-testid="plaza-gap-card"
      data-need-id={g.sourceType === "need" ? g.id : undefined}
      data-highlighted={focusIsTarget(g) ? "true" : undefined}
    >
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
          {g.spaceKind === "commons" && (
            <span className="chip ok">公共工坊</span>
          )}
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
          <button className="primary" onClick={() => openCoopNeed(g.id)}>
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
              <HelpCircle size={14} /> 公开求助单集市 ·
              需要认领补证与明确验收条件的需求
            </small>
            <h2>求助广场与知识缺口</h2>
            <p>
              这里只展示<b>所有人可见的公开求助单</b>
              （普通讨论帖与点名给你的私密定向邀请都不混在这里）。点名邀请与认领承接请去「协作广场」，纯话题交流去「社区议题」。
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
            placeholder="按关键词或职能筛选求助…"
          />
        </div>
        <div
          className="actions"
          style={{ marginTop: 10 }}
          role="group"
          aria-label="空间范围筛选"
        >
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
              onClick={() => {
                setSpaceFilter(k);
                resetPage();
              }}
            >
              {text}
            </button>
          ))}
        </div>
        {hasScopeFilter && (
          <div
            className="plazaScope"
            data-testid="plaza-scope-bar"
            role="group"
            aria-label="当前范围筛选"
          >
            <span className="plazaScopeLabel">当前范围：</span>
            {product && (
              <span className="chip">产品 · {spaceName(home, product)}</span>
            )}
            {depts.map((d) => (
              <span key={"dept-" + d} className="chip">
                部门 · {d}
              </span>
            ))}
            {functions.map((f) => (
              <span key={"fn-" + f} className="chip">
                职能 · {f}
              </span>
            ))}
            <button
              type="button"
              className="link"
              onClick={() => doIt(() => jump("plaza", undefined, "", task, {}))}
            >
              清除范围筛选
            </button>
          </div>
        )}
        {loadErr && (
          <div className="err-banner" role="alert" style={{ marginTop: 10 }}>
            <span>{loadErr}</span>
            <button type="button" onClick={() => setReloadTick((n) => n + 1)}>
              重试
            </button>
          </div>
        )}
      </section>

      {focusNote && (
        <section
          className="sheet pad"
          role="status"
          data-testid="plaza-focus-note"
          data-focus-status={focusStatus}
          data-focus-need={focusNeed}
        >
          <div className="between">
            <span>{focusNote}</span>
            <div className="actions" style={{ marginTop: 0 }}>
              {knowledgeReturn() && (
                <button
                  type="button"
                  className="primary"
                  data-testid="return-to-knowledge"
                  onClick={() => returnToKnowledge()}
                >
                  返回原查询
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setFocusNeed("");
                  setFocusStatus("");
                  setFocusBrief("");
                }}
              >
                关闭提示
              </button>
            </div>
          </div>
        </section>
      )}

      <div className="tea-tabs" role="group" aria-label="知识缺口分类">
        {tabs.map(([k, title, n]) => (
          <button
            key={k}
            type="button"
            aria-pressed={tab === k}
            onClick={() => {
              setTab(k);
              resetPage();
            }}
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
      {serverView && (total > 20 || pPage > 1 || serverView.nextCursor) && (
        <section className="sheet">
          <Pagination
            total={total}
            page={pPage}
            nextCursor={serverView.nextCursor}
            pageSize={20}
            onPage={(n) => {
              setPaging({ ...paging, page: n });
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        </section>
      )}
    </>
  );
}
