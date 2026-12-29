import { Fragment } from "react";
import { capsuleRows } from "../../packages/contracts/commons-templates.ts";
import { spaceName, topicName, sourceName } from "./presentation.tsx";
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Bot,
  Copy,
  ExternalLink,
  FileCheck2,
  Flag,
  GitBranch,
  Plus,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import {
  fmtKnowledgeTime,
  peerFeedback,
  knowledgeScopeRows,
  pageStateNames,
  renderKnowledgeMarkdown,
  type KnowledgeVersionDiff,
} from "../../packages/contracts/pages.ts";
import type {
  CommonsDeepItem,
  FavoriteChange,
  FavoriteEntry,
  FavoritesListView,
} from "../../packages/contracts/responses.ts";
import { parseClaimId, type Filters } from "./client.ts";
import { label, date, Empty, Pagination, SkeletonList } from "./shared.tsx";
import type { Desk } from "./main.tsx";
import { StatCatalog } from "./StatCatalog.tsx";
import { KnowledgeGapHelp } from "./KnowledgeGapHelp.tsx";

export function KnowledgePage({
  home,
  webOnly,
  copyText,
  page,
  task,
  t,
  mainSearch,
  listFilters,
  doIt,
  navTo,
  challenge,
  quickShare,
  take,
  bind,
  checkoutArgs,
  read,
  setView,
  clearCheckout,
  claimRef,
  pageView,
  openClaim,
  openAuditArchive,
  knowledgeSource,
  switchKnowledgeSource,
  knowledgeTopic,
  clearKnowledgeTopic,
  knowledgeNotice,
  resetKnowledgeList,
  backToKnowledgeList,
  commonsNextCursor,
  loadMoreCommons,
  searchError,
  searchFailed,
  searchTruncated,
  committedQuery,
  retrySearch,
  openNeedForm,
  openGapItem,
  currentSearch,
  jump,
  q,
  filters,
  toast,
  doWrite,
  card,
  found,
  searchHint,
  who,
  loading,
  pageFocus,
}: Pick<
  Desk,
  | "home"
  | "webOnly"
  | "copyText"
  | "page"
  | "task"
  | "t"
  | "mainSearch"
  | "listFilters"
  | "doIt"
  | "navTo"
  | "challenge"
  | "quickShare"
  | "take"
  | "bind"
  | "checkoutArgs"
  | "read"
  | "setView"
  | "clearCheckout"
  | "claimRef"
  | "pageView"
  | "openClaim"
  | "openAuditArchive"
  | "knowledgeSource"
  | "switchKnowledgeSource"
  | "knowledgeTopic"
  | "clearKnowledgeTopic"
  | "knowledgeNotice"
  | "resetKnowledgeList"
  | "backToKnowledgeList"
  | "commonsNextCursor"
  | "loadMoreCommons"
  | "searchError"
  | "searchFailed"
  | "searchTruncated"
  | "committedQuery"
  | "retrySearch"
  | "openNeedForm"
  | "openGapItem"
  | "currentSearch"
  | "jump"
  | "q"
  | "filters"
  | "toast"
  | "doWrite"
  | "card"
  | "found"
  | "searchHint"
  | "who"
  | "loading"
  | "pageFocus"
>) {
  const [sortBy, setSortBy] = useState<"default" | "recent" | "title">(
    "default",
  );
  const [listPage, setListPage] = useState(1);
  const [deepMap, setDeepMap] = useState<Record<string, CommonsDeepItem>>({});
  const [deepBusy, setDeepBusy] = useState("");
  const commonsView = knowledgeSource === "commons";
  const favoritesView = knowledgeSource === "favorites";
  const currentUid = home.user.id;
  const favPageSize = 20;
  const [favPage, setFavPage] = useState(1);
  const [favList, setFavList] = useState<{
    uid: string;
    view: FavoritesListView;
  } | null>(null);
  const [favMapState, setFavMapState] = useState<{
    uid: string;
    map: Record<string, FavoriteEntry>;
  }>({ uid: "", map: {} });
  const [favTick, setFavTick] = useState(0);
  const [favPending, setFavPending] = useState<Record<string, boolean>>({});
  const [favError, setFavError] = useState<{
    uid: string;
    message: string;
  } | null>(null);
  useEffect(() => {
    setFavPage(1);
  }, [currentUid, favoritesView]);
  useEffect(() => {
    if (!favoritesView || claimRef) return;
    let cancelled = false;
    setFavError(null);
    read("list_favorites", {
      limit: favPageSize,
      offset: (favPage - 1) * favPageSize,
    })
      .then((view) => {
        if (cancelled) return;
        setFavList({ uid: currentUid, view });
        if (!view.items.length && favPage > 1)
          setFavPage((p) => Math.max(1, p - 1));
      })
      .catch((error) => {
        if (cancelled) return;
        setFavError({
          uid: currentUid,
          message: error instanceof Error ? error.message : "加载收藏失败",
        });
      });
    return () => {
      cancelled = true;
    };
  }, [currentUid, favoritesView, claimRef, favPage, favTick]);
  useEffect(() => {
    if (favoritesView && !claimRef) return;
    let cancelled = false;
    const keys = [
      ...new Set([
        ...(pageView?.series ? [pageView.series] : []),
        ...found.map((x) => x.series || parseClaimId(x.id).series),
      ]),
    ].slice(0, 100);
    if (!keys.length) {
      setFavMapState({ uid: currentUid, map: {} });
      return;
    }
    read("list_favorites", { series: keys, limit: 100 })
      .then((view) => {
        if (cancelled) return;
        const map: Record<string, FavoriteEntry> = {};
        for (const item of view.items) map[item.series] = item;
        setFavMapState({ uid: currentUid, map });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [currentUid, favoritesView, claimRef, favTick, found, pageView?.series]);
  const favMap = favMapState.uid === currentUid ? favMapState.map : {};
  const favListView =
    favList && favList.uid === currentUid ? favList.view : undefined;
  const favoriteBadgeLabels: Record<FavoriteChange, string> = {
    new_version: "有新版本",
    disputed: "存在争议",
    withdrawn: "已撤回",
    deprecated: "已废弃",
    redacted: "已合规擦除",
    paused: "已暂停待重核",
  };
  const refreshFavoritesData = async () => {
    if (favoritesView && !claimRef) {
      const view = await read("list_favorites", {
        limit: favPageSize,
        offset: (favPage - 1) * favPageSize,
      });
      setFavList({ uid: currentUid, view });
      if (!view.items.length && favPage > 1)
        setFavPage((p) => Math.max(1, p - 1));
    } else {
      const keys = [
        ...new Set([
          ...(pageView?.series ? [pageView.series] : []),
          ...found.map((x) => x.series || parseClaimId(x.id).series),
        ]),
      ].slice(0, 100);
      if (keys.length) {
        const view = await read("list_favorites", {
          series: keys,
          limit: 100,
        });
        const map: Record<string, FavoriteEntry> = {};
        for (const item of view.items) map[item.series] = item;
        setFavMapState({ uid: currentUid, map });
      } else {
        setFavMapState({ uid: currentUid, map: {} });
      }
    }
  };
  const toggleFavorite = (
    series: string,
    rev: number | undefined,
    enabled: boolean,
  ) => {
    if (favPending[series]) return;
    setFavPending((prev) => ({ ...prev, [series]: true }));
    doWrite(async (api, reserve) => {
      try {
        await api(
          "save_favorite",
          {
            series,
            ...(rev !== undefined && enabled ? { rev } : {}),
            enabled,
          },
          { request: reserve("save_favorite") },
        );
        await refreshFavoritesData();
        toast(enabled ? "已加入我的收藏" : "已取消收藏");
      } finally {
        setFavPending((prev) => ({ ...prev, [series]: false }));
      }
    });
  };
  const favoriteToggleButton = (
    seriesKey: string,
    rev: number | undefined,
    testId: string,
  ) => {
    const entry = favMap[seriesKey];
    const isFav = Boolean(entry);
    return (
      <button
        type="button"
        aria-pressed={isFav}
        data-testid={testId}
        disabled={!!favPending[seriesKey]}
        onClick={() => toggleFavorite(seriesKey, rev, !isFav)}
      >
        {isFav ? "取消收藏" : "收藏"}
      </button>
    );
  };
  const loadCardDeep = (x: { id: string; series?: string }) => {
    if (!currentSearch()) return;
    const key = x.series || parseClaimId(x.id).series;
    setDeepBusy(key);
    doIt(async () => {
      try {
        const res = await read("search_commons", {
          view: "deep",
          series: [key],
          limit: 5,
        });
        if (!currentSearch()) return;
        const rows = Array.isArray(res) ? res : res.items;
        const item = rows.find((r) => r.series === key) || rows[0];
        if (item)
          setDeepMap((prev) => ({ ...prev, [key]: item as CommonsDeepItem }));
        else toast("该经验当前不可见或已撤回", "warn");
      } catch (error) {
        if (currentSearch()) throw error;
      } finally {
        if (currentSearch()) setDeepBusy("");
      }
    });
  };
  useEffect(() => {
    if (!found.length) {
      setDeepMap({});
      setDeepBusy("");
    }
    setListPage(1);
  }, [found, sortBy]);
  const checkedTitle = useRef<HTMLHeadingElement>(null);
  const checkoutId = card?.can_cite ? card.issue_id : undefined;
  useEffect(() => {
    if (!checkoutId || page !== "knowledge") return;
    const heading = checkedTitle.current;
    heading?.focus({ preventScroll: true });
    heading?.scrollIntoView({ block: "start" });
  }, [checkoutId, page]);
  if (page !== "knowledge") return null;
  if (pageFocus === "valid" && !claimRef) {
    return (
      <>
        <StatCatalog
          kind="knowledge"
          home={home}
          filters={filters}
          read={read}
          openClaim={openClaim}
          navTo={navTo}
        />
        <section className="sheet pad">
          <button
            type="button"
            className="link"
            onClick={() => navTo("knowledge")}
          >
            回到当前任务经验库
          </button>
        </section>
      </>
    );
  }
  const topicMismatch =
    !commonsView &&
    knowledgeTopic &&
    (t?.product !== knowledgeTopic.product ||
      t?.release !== knowledgeTopic.release);
  const isLightMode =
    !knowledgeTopic &&
    ((t && home.config?.productShareModes?.[t.product]) ||
      home.config?.shareMode) === "light";

  const agentPromptFor = (claimId: string, urlPath: string) =>
    `请在任务 ${task || "<当前任务编号>"} 中通过星环茶室核验取用 ${location.origin + urlPath}（调用 checkout_knowledge，id="${claimId}"），核对适用范围、限制与反例后再决定是否引用。`;

  const renderVersionDiff = (vd?: KnowledgeVersionDiff) => {
    if (!vd) return null;
    return (
      <div className="diffbox" data-testid="knowledge-version-diff">
        <div className="line">
          <b>
            较第 {vd.baseVersion} 版变更（基线状态：
            {pageStateNames[vd.baseState] || vd.baseState}）
          </b>
          {vd.highlights.map((h) => (
            <span key={h} className="chip paused">
              {h}
            </span>
          ))}
          {!vd.hasAnyChange && <small>正文与结构化字段均无变化</small>}
        </div>
        {!vd.canShowTextDiff && vd.restrictedReason && (
          <div className="warn">{vd.restrictedReason}</div>
        )}
        {vd.canShowTextDiff &&
          vd.fieldChanges?.map((fc) => (
            <div
              key={fc.field}
              className={
                "diff-field" + (fc.severity === "warn" ? " diff-warn" : "")
              }
            >
              <b>{fc.label}</b>
              {fc.note && <small> · {fc.note}</small>}
              <div className="diff-kv">
                <del>{fc.before}</del>
                <ins>{fc.after}</ins>
              </div>
            </div>
          ))}
        {vd.canShowTextDiff && vd.bodyDiff?.hasChanges && (
          <details>
            <summary>查看正文行级差异</summary>
            {vd.bodyDiff.degraded ? (
              <div className="warn">
                {vd.bodyDiff.reason}
                <div className="diffpair">
                  <div>
                    <small>第 {vd.baseVersion} 版完整正文</small>
                    <pre>{vd.bodyDiff.before}</pre>
                  </div>
                  <div>
                    <small>当前版本完整正文</small>
                    <pre>{vd.bodyDiff.after}</pre>
                  </div>
                </div>
              </div>
            ) : (
              <div className="difflines">
                {vd.bodyDiff.rows.map((r, i) =>
                  r.kind === "equal" ? (
                    <div key={i} className="diff-eq">
                      {r.text}
                    </div>
                  ) : r.kind === "removed" ? (
                    <div key={i} className="diff-del">
                      − {r.text}
                    </div>
                  ) : r.kind === "added" ? (
                    <div key={i} className="diff-add">
                      ＋ {r.text}
                    </div>
                  ) : (
                    <div key={i} className="diff-rep">
                      {r.inline.map((sp, j) =>
                        sp.kind === "removed" ? (
                          <del key={j}>{sp.text}</del>
                        ) : sp.kind === "added" ? (
                          <ins key={j}>{sp.text}</ins>
                        ) : (
                          <span key={j}>{sp.text}</span>
                        ),
                      )}
                    </div>
                  ),
                )}
              </div>
            )}
          </details>
        )}
      </div>
    );
  };

  const renderCheckedOut = () => {
    if (!card) return null;
    if (!card.can_cite) {
      return (
        <section className="sheet pad focus" data-testid="checkout">
          <div className="warn" role="alert">
            {card.next}
          </div>
        </section>
      );
    }
    const pv = pageView;
    if (!pv) return null;
    const { currentUrl, revisionUrl } = pv;
    const authHtmlUrl = `${revisionUrl}?issue=${encodeURIComponent(card.issue_id)}`;
    const authMdUrl = `${revisionUrl}.md?issue=${encodeURIComponent(card.issue_id)}`;
    const sources = pv?.content?.sources;

    return (
      <section className="sheet pad focus kpage" data-testid="checkout">
        <header>
          <div className="line">
            <h2 ref={checkedTitle} tabIndex={-1}>
              <ShieldCheck />
              本次可引用
            </h2>
            <span className="chip ok">核验成功 · 已绑定当前任务</span>
          </div>
          <button
            onClick={() => {
              if (claimRef) openClaim(claimRef.series, claimRef.rev);
              else clearCheckout();
            }}
          >
            收起
          </button>
        </header>

        <div className="actions">
          <button className="primary" onClick={() => bind(card.issue_id)}>
            关联交付物
          </button>
          <button
            onClick={() =>
              doWrite(async (api) => {
                await api("cite", checkoutArgs(card.issue_id));
                toast("已登记引用");
              })
            }
          >
            登记引用
          </button>
        </div>
        <small>
          关联交付物时会自动登记引用。暂时没有交付物时，可单独登记引用。
        </small>
        <div className="ksec">
          <h3>1. 结论与适用条件</h3>
          <h2>{card.card.body}</h2>
          <dl className="kv">
            <dt>适用范围</dt>
            <dd>{card.card.limits}</dd>
            <dt>
              {card.card.spaceKind === "commons"
                ? "公共主题域与技术栈"
                : "产品与版本"}
            </dt>
            <dd>
              {spaceName(home, card.card.product)} · {card.card.release}
              {card.card.subtopic ? ` · 子专题 ${card.card.subtopic}` : ""}
              {pv?.scope.channel ? ` · 渠道 ${pv.scope.channel}` : ""}
              {pv?.scope.metric ? ` · 口径 ${pv.scope.metric}` : ""}
              {pv?.scope.cohort ? ` · 对象 ${pv.scope.cohort}` : ""}
            </dd>
            {card.card.counter && (
              <>
                <dt>已知反例</dt>
                <dd>{card.card.counter}</dd>
              </>
            )}
            {card.card.knowledgeUse && (
              <>
                <dt>使用范围</dt>
                <dd>
                  {
                    {
                      snapshot: "时点事实",
                      method: "查询方法",
                      rule: "判断规则",
                    }[card.card.knowledgeUse]
                  }
                  {card.card.scopeLevel &&
                    " · " +
                      {
                        personal: "个人",
                        task: "仅本任务",
                        project: "项目",
                        company: "公司制度",
                      }[card.card.scopeLevel]}
                  {card.card.stage && " · " + card.card.stage}
                  {card.card.observedAt != null &&
                    " · 观测于 " +
                      new Date(card.card.observedAt).toLocaleString()}
                </dd>
              </>
            )}
            {card.card.exceptions && (
              <>
                <dt>例外条件</dt>
                <dd>{card.card.exceptions}</dd>
              </>
            )}
          </dl>
          {card.card.capsule && capsuleRows(card.card.capsule).length > 0 && (
            <details open className="kdetails">
              <summary>环境、排障与实测细节</summary>
              <dl className="kv">
                {capsuleRows(card.card.capsule).map(([name, value]) => (
                  <Fragment key={name}>
                    <dt>{name}</dt>
                    <dd className="prewrap">{value}</dd>
                  </Fragment>
                ))}
              </dl>
            </details>
          )}
          {card.contractCheck && card.contractCheck.status !== "consistent" && (
            <div className="warn">
              指标契约提示（{card.contractCheck.status}）：
              {card.contractCheck.issues.map((i) => i.message).join("；")}
            </div>
          )}
        </div>

        <div className="ksec">
          <h3>2. 状态与核验日期</h3>
          <dl className="kv">
            <dt>当前状态</dt>
            <dd>
              {pv?.statusLabel || "现行已验证"}（已绑定任务{" "}
              {t?.title || "当前任务"}）
            </dd>
            <dt>最后核验</dt>
            <dd>
              {date(card.card.reviewedAt)} · 复核人{" "}
              {pv?.reviewedByName || who(card.card.reviewedBy)}
            </dd>
            {pv && (
              <>
                <dt>独立反馈</dt>
                <dd data-testid="peer-signals">
                  {peerFeedback(pv.peerSignals)}
                </dd>
              </>
            )}
            <dt>复查条件</dt>
            <dd>{card.card.trigger}</dd>
            <dt>维护部门</dt>
            <dd>{card.card.maintainer || "请联系签认人"}</dd>
            {(pv?.scope.from || pv?.scope.until) && (
              <>
                <dt>有效时段</dt>
                <dd>
                  {fmtKnowledgeTime(pv.scope.from)} ～{" "}
                  {fmtKnowledgeTime(pv.scope.until)}
                </dd>
              </>
            )}
          </dl>
          <details>
            <summary>技术详情 · 版本、取用凭证与校验值</summary>
            <code>
              {card.card.id} · {card.issue_id}
              {pv?.content?.integrityHash
                ? ` · sha256:${pv.content.integrityHash}`
                : ""}
            </code>
          </details>
        </div>

        <div className="ksec">
          <h3>3. 操作与验收</h3>
          <div className="kverify">
            <p>{card.card.verify}</p>
          </div>
          {pv?.content?.checkAssets && pv.content.checkAssets.length > 0 && (
            <div data-testid="check-assets">
              {pv.content.checkAssets.map((a, idx) => (
                <div className="ev" key={a.name + idx}>
                  <div className="between">
                    <strong>{a.name}</strong>
                    <span className="chip">{a.kind}</span>
                  </div>
                  <pre>{a.content}</pre>
                </div>
              ))}
            </div>
          )}
          <div className="actions">
            <button onClick={() => challenge(card.card.id)}>提出反例</button>
            <button
              onClick={() =>
                doIt(async () =>
                  setView(
                    await read("impact_graph", {
                      id: card.card.id,
                      direction: "both",
                    }),
                  ),
                )
              }
            >
              <GitBranch size={15} />
              影响链图谱
            </button>
            {pv && (
              <button
                onClick={() =>
                  void copyText(
                    renderKnowledgeMarkdown(pv, location.origin),
                    "已复制同源 Markdown（含本次获准正文）",
                  )
                }
              >
                <Copy size={15} />
                复制同源 Markdown
              </button>
            )}
            {!webOnly && (
              <button
                onClick={() =>
                  void copyText(
                    agentPromptFor(card.card.id, revisionUrl),
                    "已复制 Agent 核验取用指令（不含受控正文）",
                  )
                }
              >
                <Bot size={15} />
                交给我的 Agent
              </button>
            )}
            <a
              className="button"
              href={authHtmlUrl}
              target="_blank"
              rel="noreferrer"
            >
              直达 HTML <ExternalLink size={14} />
            </a>
            <a
              className="button"
              href={authMdUrl}
              target="_blank"
              rel="noreferrer"
            >
              同源 Markdown <ExternalLink size={14} />
            </a>
          </div>
        </div>

        <div className="ksec">
          <h3>4. 依据与变更</h3>
          {renderVersionDiff(pv?.content?.versionDiff)}
          {sources && sources.length > 0
            ? sources.map((r) => (
                <div className="ev" key={r.id}>
                  <div className="between">
                    <strong>{sourceName(r)}</strong>
                    <span className={"chip " + (r.live ? "ok" : "paused")}>
                      {r.live ? "来源有效" : "已撤回"}
                    </span>
                  </div>
                  <p>{r.excerpt}</p>
                  <button
                    className="link"
                    onClick={() =>
                      doIt(async () =>
                        setView(await read("evidence_detail", { id: r.id })),
                      )
                    }
                  >
                    查看完整证据记录 ↗
                  </button>
                </div>
              ))
            : card.sources.map((r) => (
                <button
                  className="source"
                  key={r.id}
                  onClick={() =>
                    doIt(async () =>
                      setView(await read("evidence_detail", { id: r.id })),
                    )
                  }
                >
                  {sourceName(r)} ↗
                </button>
              ))}
          <dl className="kv">
            <dt>分享当前版</dt>
            <dd>
              <a href={currentUrl} target="_blank" rel="noreferrer">
                打开当前版
              </a>{" "}
              <small>（接收方按自己的权限查看）</small>
            </dd>
            <dt>分享固化版</dt>
            <dd>
              <a href={revisionUrl} target="_blank" rel="noreferrer">
                打开此版本
              </a>
            </dd>
          </dl>
          {pv && pv.revisions.length > 1 && (
            <div className="krevs">
              <small>同系列版本（点击手动切换，不自动跳转）：</small>
              <div className="line">
                {pv.revisions.map((r) => (
                  <button
                    key={r.id}
                    aria-current={r.current ? "true" : undefined}
                    disabled={r.current}
                    onClick={() => openClaim(pv.series, r.version)}
                  >
                    第 {r.version} 版 · {pageStateNames[r.state] || r.state}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>
    );
  };

  // Dedicated single-experience route (#k/:series or #k/:series/revisions/:rev)
  if (claimRef) {
    return (
      <>
        <button className="link back" onClick={backToKnowledgeList}>
          <ArrowLeft size={16} />
          返回经验库
        </button>
        {pageView && (
          <div
            className="favActions favDetailBar"
            data-testid="favorite-detail-bar"
          >
            {favoriteToggleButton(
              pageView.series,
              claimRef.rev ?? pageView.version,
              "favorite-detail-toggle",
            )}
            {favMap[pageView.series] && (
              <small className="metaMuted">
                收藏的是第 {favMap[pageView.series].savedVersion} 版
              </small>
            )}
          </div>
        )}
        {card && renderCheckedOut()}
        {pageView && (!card || !card.can_cite) && (
          <section className="sheet pad kpage" data-testid="knowledge-landing">
            {!pageView.usable && (
              <div
                className="warn"
                role="alert"
                data-testid="history-top-warning"
              >
                <strong>不可取用 · {pageView.statusLabel}</strong>
                {pageView.stopNotice && <p>{pageView.stopNotice}</p>}
                {pageView.supersededBy && (
                  <div className="actions">
                    <button
                      className="primary"
                      onClick={() => openClaim(pageView.series)}
                    >
                      前往最新现行版（第 {pageView.supersededBy.version} 版）
                      <ArrowRight size={15} />
                    </button>
                    <button
                      onClick={() =>
                        openClaim(
                          pageView.series,
                          pageView.supersededBy!.version,
                        )
                      }
                    >
                      查看第 {pageView.supersededBy.version} 版固化地址
                    </button>
                  </div>
                )}
                {pageView.deprecatedTo && (
                  <div className="actions">
                    <button
                      className="primary"
                      onClick={() => openClaim(pageView.deprecatedTo!.series)}
                    >
                      前往替代系列（
                      {spaceName(home, pageView.deprecatedTo.product)} ·{" "}
                      {pageView.deprecatedTo.release}）
                      <ArrowRight size={15} />
                    </button>
                  </div>
                )}
              </div>
            )}
            <header className="khero">
              <div className="line">
                <span className={"chip " + (pageView.usable ? "ok" : "paused")}>
                  {pageView.statusLabel}
                </span>
                {pageView.shareTier === "shared" && (
                  <span className="chip paused">未经独立复核</span>
                )}
                <small>第 {pageView.version} 版</small>
                {pageView.subtopic && <small>{pageView.subtopic}</small>}
              </div>
              <h1>
                {pageView.directContent?.body || topicName(pageView.subject)}
              </h1>
              <details className="technicalDetails secondaryActions">
                <summary>更多操作</summary>
                <div className="line">
                  <button
                    onClick={() =>
                      doIt(async () =>
                        setView(
                          await read("impact_graph", {
                            id: pageView.id,
                            direction: "both",
                          }),
                        ),
                      )
                    }
                  >
                    <GitBranch size={14} />
                    影响链图谱
                  </button>
                  {!webOnly && (
                    <button
                      onClick={() =>
                        void copyText(
                          agentPromptFor(
                            pageView.id,
                            pageView.routeKind === "revision"
                              ? pageView.revisionUrl
                              : pageView.currentUrl,
                          ),
                          "已复制 Agent 核验取用指令（不含受控正文）",
                        )
                      }
                    >
                      <Bot size={14} />
                      交给我的 Agent
                    </button>
                  )}
                  <button
                    onClick={() =>
                      void copyText(
                        location.origin +
                          (pageView.routeKind === "revision"
                            ? pageView.revisionUrl
                            : pageView.currentUrl),
                        "已复制稳定直达地址",
                      )
                    }
                  >
                    <Copy size={14} />
                    复制地址
                  </button>
                  <a
                    className="button"
                    href={
                      pageView.routeKind === "revision"
                        ? pageView.revisionUrl
                        : pageView.currentUrl
                    }
                    target="_blank"
                    rel="noreferrer"
                  >
                    直达页 <ExternalLink size={14} />
                  </a>
                </div>
              </details>
            </header>

            {pageView.directContent ? (
              <div
                className={
                  "kbanner " +
                  (pageView.directContent.shareTier === "verified"
                    ? "ok"
                    : "info")
                }
                data-testid="light-direct-banner"
              >
                <strong>
                  {pageView.directContent.shareTier === "verified"
                    ? "团队已确认 · 跨部门直读："
                    : "跨部门个人流程分享 · 请在本地系统自验："}
                </strong>
                {pageView.directContent.notice}
              </div>
            ) : (
              <div className="kbanner info">
                <strong>未核验预览（不计入引用台账）：</strong>
                当前仅展示中性题面、结构化适用范围与状态，不含正文与依据摘录；正文须绑定具体任务并显式核验取用后发放。
              </div>
            )}

            {pageView.usable && pageView.stopNotice && (
              <div className="warn" role="status">
                {pageView.stopNotice}
              </div>
            )}

            <div className="ksec">
              <h3>
                {pageView.directContent
                  ? "1. 流程/口径经验与适用边界"
                  : "1. 适用条件（未核验）"}
              </h3>
              <dl className="kv">
                {pageView.directContent && (
                  <>
                    <dt>适用边界</dt>
                    <dd>{pageView.directContent.limits}</dd>
                    {pageView.directContent.exceptions && (
                      <>
                        <dt>例外条件</dt>
                        <dd>{pageView.directContent.exceptions}</dd>
                      </>
                    )}
                    {pageView.directContent.counter && (
                      <>
                        <dt>已知反例/坑点</dt>
                        <dd>{pageView.directContent.counter}</dd>
                      </>
                    )}
                  </>
                )}
                {!pageView.directContent && pageView.scenario && (
                  <>
                    <dt>适用场景</dt>
                    <dd>{pageView.scenario}</dd>
                  </>
                )}
                {knowledgeScopeRows(pageView).map(([k, v]) => (
                  <Fragment key={k}>
                    <dt>{k}</dt>
                    <dd>
                      {k === "公共主题域" || k === "产品"
                        ? spaceName(home, v)
                        : v}
                    </dd>
                  </Fragment>
                ))}
              </dl>
              {pageView.directContent && (
                <>
                  <details open className="kdetails">
                    <summary>本地核实 / 操作步骤</summary>
                    <div className="kverify">
                      <p>{pageView.directContent.verify}</p>
                    </div>
                  </details>
                  {pageView.directContent.capsule &&
                    capsuleRows(pageView.directContent.capsule).length > 0 && (
                      <details open className="kdetails">
                        <summary>环境、排障与实测细节</summary>
                        <dl className="kv">
                          {capsuleRows(pageView.directContent.capsule).map(
                            ([name, value]) => (
                              <Fragment key={name}>
                                <dt>{name}</dt>
                                <dd className="prewrap">{value}</dd>
                              </Fragment>
                            ),
                          )}
                        </dl>
                      </details>
                    )}
                  <div className="actions">
                    <button
                      type="button"
                      onClick={() =>
                        void copyText(
                          renderKnowledgeMarkdown(pageView, location.origin),
                          "已复制完整 Markdown 经验卡",
                        )
                      }
                    >
                      <Copy size={14} aria-hidden="true" /> 复制经验卡
                    </button>
                    <button
                      type="button"
                      onClick={() => challenge(pageView.id)}
                    >
                      <Flag size={14} aria-hidden="true" /> 标记过时 / 补充反例
                    </button>
                  </div>
                </>
              )}
            </div>

            <div className="ksec">
              <h3>2. 状态与核验日期</h3>
              <dl className="kv">
                <dt>当前状态</dt>
                <dd>
                  {pageView.shareTier === "shared" && pageView.directContent
                    ? "个人分享（未经交叉复核）"
                    : pageView.statusLabel}
                </dd>
                <dt>
                  {pageView.shareTier === "shared" ? "分享时间" : "最后核验"}
                </dt>
                <dd>{fmtKnowledgeTime(pageView.reviewedAt)}</dd>
                {pageView.shareTier === "shared" ? (
                  <>
                    <dt>分享人</dt>
                    <dd>
                      {pageView.directContent?.ownerName ||
                        pageView.ownerName ||
                        "团队成员"}
                    </dd>
                  </>
                ) : (
                  <>
                    <dt>复核人</dt>
                    <dd>{pageView.reviewedByName}</dd>
                  </>
                )}
                <dt>独立反馈</dt>
                <dd data-testid="peer-signals">
                  {peerFeedback(pageView.peerSignals)}
                </dd>
              </dl>
            </div>

            <div className="ksec">
              <h3>
                {pageView.directContent && pageView.shareTier === "shared"
                  ? "3. 参考与引用说明"
                  : "3. 核验取用"}
              </h3>
              <p className="scopeHint">
                {pageView.directContent
                  ? pageView.shareTier === "shared"
                    ? "这是一条未经交叉复核的个人分享：正文可直接参考，请先按上方步骤在本地复验。"
                    : "当前正文可直接参考，请先按上方步骤在本地复验；只有需要登记正式引用、关联交付物或纳入到期复查时，才需按任务核验取用。"
                  : "正式引用需绑定当前任务核验适用范围、限制与依据，核验通过后会生成取用凭证并纳入纠错追踪。"}
                {!task &&
                  !(
                    pageView.directContent && pageView.shareTier === "shared"
                  ) &&
                  " 在右上角选择任务后即可操作。"}
              </p>
              {pageView.directContent && pageView.shareTier === "shared" && (
                <div className="kbanner info">
                  个人分享不作为已复核凭证正式引用。若需正式引用或纳入交付物纠错追踪，请确认已有复核通过的现行版本，或点击「标记过时
                  / 补充反例」提醒同事复核。
                </div>
              )}
              {pageView.taskCheck &&
                !(
                  pageView.directContent && pageView.shareTier === "shared"
                ) && (
                  <div
                    className={
                      pageView.taskCheck.canCheckout ? "kbanner ok" : "warn"
                    }
                  >
                    <strong>
                      当前任务预检（
                      {spaceName(home, pageView.taskCheck.product)} ·{" "}
                      {pageView.taskCheck.release}）：
                    </strong>
                    {pageView.taskCheck.message}
                  </div>
                )}
              {pageView.crossScopeGuide &&
                pageView.crossScopeGuide.length > 0 && (
                  <div className="ev" data-testid="cross-scope-guide">
                    <strong>
                      跨版本通用核查路径（不含旧版结论，请在目标版本独立复验）
                    </strong>
                    <ul>
                      {pageView.crossScopeGuide.map((step, idx) => (
                        <li key={idx}>{step}</li>
                      ))}
                    </ul>
                  </div>
                )}
              <div className="actions">
                {(pageView.usable ||
                  pageView.taskCheck?.status === "contract_conflict") &&
                  !(
                    pageView.directContent && pageView.shareTier === "shared"
                  ) && (
                    <button
                      className="primary"
                      disabled={
                        !task ||
                        !pageView.usable ||
                        pageView.taskCheck?.canCheckout === false
                      }
                      onClick={() => take(pageView.id)}
                    >
                      按当前任务核验取用 <ArrowRight size={15} />
                    </button>
                  )}
                {pageView.canAuditArchive && !pageView.auditArchive && (
                  <button
                    onClick={() =>
                      openAuditArchive(pageView.series, pageView.version)
                    }
                  >
                    查看历史归档正文（仅供审计，不可引用）
                  </button>
                )}
              </div>
              {pageView.auditArchive && (
                <div className="ev">
                  <div className="warn">{pageView.auditArchive.notice}</div>
                  <dl className="kv">
                    <dt>历史结论</dt>
                    <dd>{pageView.auditArchive.body}</dd>
                    <dt>历史范围</dt>
                    <dd>{pageView.auditArchive.limits}</dd>
                    <dt>历史核实</dt>
                    <dd>{pageView.auditArchive.verify}</dd>
                    <dt>历史复查</dt>
                    <dd>{pageView.auditArchive.trigger}</dd>
                    {pageView.auditArchive.exceptions && (
                      <>
                        <dt>历史例外</dt>
                        <dd>{pageView.auditArchive.exceptions}</dd>
                      </>
                    )}
                    {pageView.auditArchive.counter && (
                      <>
                        <dt>历史反例</dt>
                        <dd>{pageView.auditArchive.counter}</dd>
                      </>
                    )}
                  </dl>
                </div>
              )}
            </div>

            <div className="ksec">
              <h3>4. 版本与链接</h3>
              <details className="technicalDetails">
                <summary>技术详情 · 编号与地址</summary>
                <code>{pageView.id}</code>
                <p>{pageView.currentUrl}</p>
                <p>{pageView.revisionUrl}</p>
              </details>
              <details className="kdetails">
                <summary>
                  同系列版本与直达地址（{pageView.revisions.length} 个版本）
                </summary>
                <dl className="kv">
                  <dt>当前版地址</dt>
                  <dd>
                    <a
                      href={pageView.currentUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      打开当前版
                    </a>
                  </dd>
                  <dt>固化版地址</dt>
                  <dd>
                    <a
                      href={pageView.revisionUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      打开此版本
                    </a>
                  </dd>
                </dl>
                <div className="krevs">
                  <small>同系列版本记录（点击手动查看，不自动跳转）：</small>
                  <div className="line">
                    {pageView.revisions.map((r) => (
                      <button
                        key={r.id}
                        type="button"
                        aria-current={r.current ? "true" : undefined}
                        disabled={r.current}
                        onClick={() => openClaim(pageView.series, r.version)}
                      >
                        第 {r.version} 版 · {pageStateNames[r.state] || r.state}{" "}
                        · {fmtKnowledgeTime(r.reviewedAt)}
                      </button>
                    ))}
                  </div>
                </div>
              </details>
            </div>
          </section>
        )}
      </>
    );
  }

  const sortedFound = commonsView
    ? found
    : sortBy === "recent"
      ? [...found].sort((a, b) => (b.reviewedAt || 0) - (a.reviewedAt || 0))
      : sortBy === "title"
        ? [...found].sort((a, b) => a.subject.localeCompare(b.subject, "zh-CN"))
        : found;
  const pageSize = 20;
  const pageSlice = commonsView
    ? sortedFound
    : sortedFound.slice((listPage - 1) * pageSize, listPage * pageSize);
  // 只有本人已提交的非空搜索、且确无当前可用结论时才提供下一步；
  // 未提交的输入、请求失败、结果截断与议题/路由提示都不算知识缺口。
  const committed = committedQuery.trim();
  const gapHelpVisible =
    !favoritesView &&
    !loading &&
    !searchFailed &&
    !searchError &&
    !searchTruncated &&
    !topicMismatch &&
    !knowledgeNotice &&
    (commonsView || !!t) &&
    !!committed &&
    q.trim() === committed &&
    (found.length === 0 || found.every((x) => x.usable === false));

  const commonsSpaces = (home.spaces || []).filter(
    (sp) =>
      sp.spaceKind === "commons" && sp.openToAll !== false && !sp.archived,
  );
  const selectedCommonsProduct =
    filters.products?.find((pid) =>
      commonsSpaces.some((sp) => sp.id === pid),
    ) || "";
  const subtopicOptions = Array.from(
    new Set(
      (selectedCommonsProduct
        ? commonsSpaces.filter((sp) => sp.id === selectedCommonsProduct)
        : commonsSpaces
      ).flatMap((sp) => sp.subtopics || []),
    ),
  );
  const commonsFilterBar = (
    <div className="filters commonsFilters" aria-label="公共经验筛选">
      <label htmlFor="commons-space-select">主题域</label>
      <select
        id="commons-space-select"
        aria-label="主题域"
        value={selectedCommonsProduct}
        onChange={(e) => {
          const product = e.target.value;
          const space = commonsSpaces.find((sp) => sp.id === product);
          const keepSubtopic =
            filters.subtopic?.[0] &&
            space?.subtopics?.includes(filters.subtopic[0]);
          const next: Filters = {
            ...filters,
            products: product ? [product] : [],
            subtopic: keepSubtopic ? filters.subtopic || [] : [],
          };
          doIt(() => jump("knowledge", undefined, q, task, next));
        }}
      >
        <option value="">全部公共主题域</option>
        {commonsSpaces.map((sp) => (
          <option key={sp.id} value={sp.id}>
            {sp.name || spaceName(home, sp.id)}
          </option>
        ))}
      </select>
      {subtopicOptions.length > 0 && (
        <>
          <label htmlFor="commons-subtopic-select">子专题</label>
          <select
            id="commons-subtopic-select"
            aria-label="子专题"
            value={filters.subtopic?.[0] || ""}
            onChange={(e) => {
              const next: Filters = {
                ...filters,
                subtopic: e.target.value ? [e.target.value] : [],
              };
              doIt(() => jump("knowledge", undefined, q, task, next));
            }}
          >
            <option value="">全部子专题</option>
            {subtopicOptions.map((sub) => (
              <option key={sub} value={sub}>
                {sub}
              </option>
            ))}
          </select>
        </>
      )}
      {(filters.products?.length || filters.subtopic?.length) && (
        <button
          type="button"
          className="link filter-clear"
          onClick={() => doIt(() => jump("knowledge", undefined, q, task, {}))}
        >
          清空筛选
        </button>
      )}
    </div>
  );

  return (
    <>
      <section className="sheet pad knowledgeControls">
        <div className="scopeSwitch" role="group" aria-label="经验来源">
          <button
            type="button"
            data-testid="knowledge-task-source"
            aria-pressed={knowledgeSource === "task"}
            onClick={() => switchKnowledgeSource("task")}
          >
            当前任务
          </button>
          <button
            type="button"
            data-testid="knowledge-commons-source"
            aria-pressed={commonsView}
            onClick={() => switchKnowledgeSource("commons")}
          >
            公共经验库
          </button>
          <button
            type="button"
            data-testid="knowledge-favorites-source"
            aria-pressed={favoritesView}
            onClick={() => switchKnowledgeSource("favorites")}
          >
            我的收藏
          </button>
        </div>
        <p className="scopeHint">
          {favoritesView
            ? "我的收藏：仅本人可见，每次打开按当前权限与最新版本重新核对。"
            : commonsView
              ? "免任务浏览全员开放的公共经验：先看结论与适用边界，按需展开核实步骤；正式引用仍需绑定任务核验。"
              : t
                ? `按当前任务范围筛选（${spaceName(home, t.product)} · ${t.release}），取用前自动核验。`
                : "当前未选择工作任务。可在右上角选择任务，或直接进入公共经验库免任务浏览。"}
        </p>
        {!favoritesView && mainSearch}
        {!favoritesView && (commonsView ? commonsFilterBar : listFilters)}
        {!favoritesView && searchHint ? (
          <p className="warn" role="status">
            {searchHint}
          </p>
        ) : null}
      </section>
      {favoritesView ? (
        <section
          className="sheet favPanel"
          aria-label="我的收藏"
          data-testid="favorites-panel"
        >
          <p className="scopeHint favPanelHint">
            收藏仅本人可见，不等于引用或采用；每次打开都会按当前权限与版本重新核对。
          </p>
          {favError && favError.uid === currentUid && (
            <div className="warn favPanelRow" role="alert">
              {favError.message}
            </div>
          )}
          {!favListView && (!favError || favError.uid !== currentUid) ? (
            <div className="favPanelRow" role="status">
              正在核对收藏权限与版本…
            </div>
          ) : favListView && favListView.items.length === 0 ? (
            <Empty text="还没有收藏经验。可在公共经验卡片或详情页点击「收藏」。" />
          ) : favListView ? (
            <ul className="favList" aria-label="收藏条目">
              {favListView.items.map((item) => (
                <li
                  className="favItem"
                  key={item.id}
                  data-testid="favorite-item"
                >
                  {item.accessible ? (
                    <>
                      <div className="favItemMain">
                        <strong>{item.subject}</strong>
                        <span className="chip">
                          收藏第 {item.savedVersion} 版
                        </span>
                        {item.changes.map((ch) => (
                          <span
                            key={ch}
                            className="chip favBadge"
                            data-testid={`favorite-badge-${ch}`}
                          >
                            {favoriteBadgeLabels[ch]}
                          </span>
                        ))}
                      </div>
                      <div className="favActions">
                        <button
                          type="button"
                          data-testid="favorite-open-saved"
                          onClick={() =>
                            openClaim(item.series, item.savedVersion)
                          }
                        >
                          查看收藏版（第 {item.savedVersion} 版）
                        </button>
                        <button
                          type="button"
                          data-testid="favorite-open-current"
                          onClick={() => openClaim(item.series)}
                        >
                          查看现行版（第 {item.currentVersion} 版）
                        </button>
                        <button
                          type="button"
                          data-testid="favorite-unsave"
                          disabled={!!favPending[item.series]}
                          onClick={() =>
                            toggleFavorite(item.series, undefined, false)
                          }
                        >
                          取消收藏
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="favItemMain">
                        <span className="favInaccessible">
                          收藏第 {item.savedVersion} 版 ·
                          原经验已不在当前可见范围，可移除收藏
                        </span>
                      </div>
                      <div className="favActions">
                        <button
                          type="button"
                          data-testid="favorite-remove-inaccessible"
                          disabled={!!favPending[item.series]}
                          onClick={() =>
                            toggleFavorite(item.series, undefined, false)
                          }
                        >
                          移除收藏
                        </button>
                      </div>
                    </>
                  )}
                </li>
              ))}
            </ul>
          ) : null}
          <Pagination
            total={favListView?.total ?? 0}
            page={favPage}
            pageSize={favPageSize}
            onPage={setFavPage}
          />
        </section>
      ) : (
        <>
          {renderCheckedOut()}
          <section
            className="sheet"
            aria-label={commonsView ? "公共经验列表" : "经验候选列表"}
          >
            <header>
              <div className="line">
                <h2>
                  {commonsView
                    ? "公共经验"
                    : isLightMode
                      ? "跨部门流程与口径经验"
                      : "经验候选"}{" "}
                  {!topicMismatch && <em>{found.length}</em>}
                </h2>
                {commonsView ? (
                  <span className="chip shared">免任务浏览 · 引用前需核验</span>
                ) : (
                  isLightMode &&
                  t && (
                    <span className="chip shared">
                      {spaceName(home, t.product)} · {t.release} · 直读正文
                    </span>
                  )
                )}
              </div>
              <div className="line">
                {!commonsView && task && (
                  <button
                    type="button"
                    className={isLightMode ? "primary" : ""}
                    onClick={quickShare}
                  >
                    <Plus size={15} />
                    {isLightMode ? "分享流程经验" : "快速提交经验"}
                  </button>
                )}
                {!commonsView && (
                  <select
                    className="sort-select"
                    aria-label="经验排序方式"
                    title="切换排序方式"
                    value={sortBy}
                    onChange={(e) =>
                      setSortBy(
                        e.target.value as "default" | "recent" | "title",
                      )
                    }
                  >
                    <option value="default">按相关度排序</option>
                    <option value="recent">最新更新优先</option>
                    <option value="title">按标题排序</option>
                  </select>
                )}
                {!commonsView && !isLightMode && <small>取用前自动核验</small>}
              </div>
            </header>
            {knowledgeTopic && (
              <div
                className="topicFilterNotice"
                data-testid="knowledge-topic-filter"
              >
                <span>
                  {topicMismatch
                    ? `请选择与议题匹配的任务（${spaceName(home, knowledgeTopic.product)} · ${knowledgeTopic.release}）。`
                    : `仅显示关联议题「${topicName(knowledgeTopic.title)}」的经验（${found.length} 条）`}
                </span>
                <button
                  type="button"
                  className="link"
                  onClick={clearKnowledgeTopic}
                >
                  清除议题筛选
                </button>
              </div>
            )}
            {knowledgeNotice && (
              <div
                className="topicFilterNotice"
                role="alert"
                data-testid="knowledge-route-notice"
              >
                <span>{knowledgeNotice}</span>
                <button
                  type="button"
                  className="link"
                  onClick={resetKnowledgeList}
                >
                  重置为默认经验库
                </button>
              </div>
            )}
            {searchError && (
              <div role="alert" className="warn">
                {commonsNextCursor ? "加载更多失败" : "经验查询失败"}：
                {searchError}{" "}
                <button type="button" onClick={retrySearch}>
                  重试
                </button>
              </div>
            )}
            {topicMismatch || knowledgeNotice ? null : !commonsView && !task ? (
              <div className="pad emptyGuide">
                <p>
                  公共经验无需任务即可浏览；只有正式引用业务经验时才需要绑定任务。
                </p>
                <div className="actions">
                  <button
                    type="button"
                    className="primary"
                    onClick={() => switchKnowledgeSource("commons")}
                  >
                    进入公共经验库浏览
                  </button>
                </div>
              </div>
            ) : loading && !found.length ? (
              <SkeletonList rows={4} />
            ) : (
              <ul
                className="knowledgeList"
                aria-label={commonsView ? "公共经验条目" : "经验候选条目"}
              >
                {pageSlice.map((x) => {
                  const parsed = parseClaimId(x.id);
                  const seriesKey = x.series || parsed.series;
                  const deepInfo = deepMap[seriesKey];
                  const blocked = x.usable === false;
                  const isSharedCard =
                    x.state === "shared" || x.shareTier === "shared";
                  const stateClass = blocked
                    ? x.state && x.state !== "active"
                      ? x.state
                      : "blocked"
                    : isSharedCard
                      ? "shared"
                      : "ok";
                  const scopeBits = [
                    spaceName(home, x.product),
                    x.stack || x.release,
                    x.channel && "渠道 " + x.channel,
                    x.metric && "口径 " + x.metric,
                    x.cohort && "对象 " + x.cohort,
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  if (x.directRead && x.body) {
                    return (
                      <li
                        className={
                          "row directCard" +
                          (commonsView ? " compactDirect" : "") +
                          (blocked ? " blockedRow" : "") +
                          (x.hasDispute ? " disputedCard" : "")
                        }
                        key={x.id}
                        data-testid={
                          blocked ? "candidate-blocked" : "candidate-direct"
                        }
                      >
                        <span
                          className={
                            "avatar " +
                            (blocked ? "gold" : isSharedCard ? "mist" : "sage")
                          }
                        >
                          {blocked ? (
                            <AlertTriangle size={20} />
                          ) : isSharedCard ? (
                            <Sparkles size={20} />
                          ) : (
                            <FileCheck2 size={20} />
                          )}
                        </span>
                        <div className="flex directBody">
                          <div className="line">
                            <span className={"chip " + stateClass}>
                              {blocked
                                ? pageStateNames[x.state || ""] || "暂不可用"
                                : isSharedCard
                                  ? "个人分享 · 请在本地自验"
                                  : "团队已确认"}
                            </span>
                            <span className={"chip " + x.kind}>
                              {label(x.kind)}
                            </span>
                            {x.hasDispute && (
                              <span className="chip disputed">
                                有同事标记过时/异议
                                {x.disputeCount && x.disputeCount > 1
                                  ? `（${x.disputeCount}）`
                                  : ""}
                              </span>
                            )}
                            {x.hasCounter && (
                              <span className="chip counter">含已知坑点</span>
                            )}
                          </div>
                          <h3 className="directTitle">{x.body}</h3>
                          <div
                            className={
                              commonsView ? "compactGridPlain" : "directGrid"
                            }
                          >
                            {x.limits &&
                              (commonsView ? (
                                <div className="compactKv">
                                  <small>适用边界</small>
                                  <span>{x.limits}</span>
                                </div>
                              ) : (
                                <div>
                                  <small>适用前提与边界</small>
                                  <p>{x.limits}</p>
                                </div>
                              ))}
                            {x.verify ? (
                              <details className="cardVerify">
                                <summary>查看本地核实 / 操作步骤</summary>
                                <p>{x.verify}</p>
                              </details>
                            ) : deepInfo?.directRead && deepInfo.verify ? (
                              commonsView ? (
                                <div className="compactKv">
                                  <small>核实步骤</small>
                                  <span>{deepInfo.verify}</span>
                                </div>
                              ) : (
                                <div className="cardVerifyLoaded">
                                  <small>本地核实 / 操作步骤</small>
                                  <p>{deepInfo.verify}</p>
                                </div>
                              )
                            ) : deepInfo && !deepInfo.directRead ? (
                              <div className="compactKv">
                                <small>中性预览</small>
                                <span>正文需绑定任务核验取用后查看</span>
                              </div>
                            ) : null}
                          </div>
                          {(x.counter || deepInfo?.counter) && (
                            <div className="directNote">
                              <b>已知反例 / 避坑：</b>
                              {x.counter || deepInfo?.counter}
                            </div>
                          )}
                          {x.latestDispute && (
                            <div className="warn compactWarn">
                              <strong>过时/异议提醒：</strong>
                              {x.latestDispute}
                            </div>
                          )}
                          {x.blockedReason && (
                            <div className="warn compactWarn">
                              {x.blockedReason}
                            </div>
                          )}
                          <div className="metaBar">
                            <span className="scopeTag">{scopeBits}</span>
                            {x.ownerName || x.owner ? (
                              <span>
                                分享人 {x.ownerName || who(x.owner || "")}
                                {x.depts.length > 0
                                  ? `（${x.depts.join(" / ")}）`
                                  : ""}
                              </span>
                            ) : x.version ? (
                              <span>第 {x.version} 版</span>
                            ) : null}
                            {x.sharedAt || x.reviewedAt ? (
                              <span>
                                {x.shareTier === "shared"
                                  ? "分享于 "
                                  : "更新于 "}
                                {fmtKnowledgeTime(x.sharedAt ?? x.reviewedAt)}
                              </span>
                            ) : null}
                            {!commonsView && x.reason && (
                              <span className="metaMuted">{x.reason}</span>
                            )}
                          </div>
                          <div className="actions directActions">
                            {!x.verify &&
                              !(deepInfo?.directRead && deepInfo.verify) && (
                                <button
                                  type="button"
                                  className="compactDeepBtn"
                                  title="按需读取核实步骤与核查项"
                                  disabled={deepBusy === seriesKey}
                                  onClick={() => loadCardDeep(x)}
                                >
                                  {deepBusy === seriesKey
                                    ? "加载中…"
                                    : deepInfo
                                      ? "重试核实步骤"
                                      : "核实步骤"}
                                </button>
                              )}
                            <button
                              type="button"
                              onClick={() => openClaim(seriesKey, parsed.rev)}
                            >
                              查看详情
                            </button>
                            {favoriteToggleButton(
                              seriesKey,
                              parsed.rev ?? x.version,
                              `favorite-toggle-${seriesKey}`,
                            )}
                            <button
                              type="button"
                              onClick={() =>
                                currentSearch() &&
                                void copyText(
                                  `【${scopeBits}】${x.body}\n适用边界：${x.limits || "—"}\n本地核实：${x.verify || deepInfo?.verify || "见详情页核实步骤"}${x.counter || deepInfo?.counter ? `\n已知避坑：${x.counter || deepInfo?.counter}` : ""}`,
                                  "已复制流程经验要点",
                                )
                              }
                            >
                              <Copy size={14} aria-hidden="true" /> 复制要点
                            </button>
                            <button
                              type="button"
                              onClick={() => challenge(x.id)}
                            >
                              <Flag size={14} aria-hidden="true" />{" "}
                              {commonsView ? "标记过时" : "标记过时 / 有反例"}
                            </button>
                            {!blocked && !isSharedCard && !x.linkedFrom && (
                              <button type="button" onClick={() => take(x.id)}>
                                核验取用{" "}
                                <ArrowRight size={14} aria-hidden="true" />
                              </button>
                            )}
                          </div>
                        </div>
                      </li>
                    );
                  }
                  return (
                    <li
                      className={"row" + (blocked ? " blockedRow" : "")}
                      key={x.id}
                      data-testid={
                        blocked
                          ? "candidate-blocked"
                          : isSharedCard
                            ? "candidate-shared"
                            : "candidate-usable"
                      }
                    >
                      <span
                        className={
                          "avatar " +
                          (blocked ? "gold" : isSharedCard ? "mist" : "sage")
                        }
                      >
                        {blocked ? (
                          <AlertTriangle size={20} />
                        ) : isSharedCard ? (
                          <Sparkles size={20} />
                        ) : (
                          <FileCheck2 size={20} />
                        )}
                      </span>
                      <div className="flex">
                        <div className="line">
                          <span className={"chip " + stateClass}>
                            {blocked
                              ? x.state === "active"
                                ? "暂不可用"
                                : pageStateNames[x.state || ""] ||
                                  label(x.state || "stopped")
                              : isSharedCard
                                ? "个人分享 · 请在本地自验"
                                : "现行可用"}
                          </span>
                          <span className={"chip " + x.kind}>
                            {label(x.kind)}
                          </span>
                          {x.hasDispute && (
                            <span className="chip disputed">
                              存在待处理异议
                            </span>
                          )}
                          {x.hasCounter && (
                            <span className="chip counter">含已知反例边界</span>
                          )}
                          <strong>{topicName(x.subject)}</strong>
                        </div>
                        {x.scenario && <p>{x.scenario}</p>}
                        <div className="metaBar">
                          <span className="scopeTag">{scopeBits}</span>
                          {x.depts.length > 0 && (
                            <span>部门 {x.depts.join(" / ")}</span>
                          )}
                          {x.reviewedAt ? (
                            <span>
                              {isSharedCard ? "分享时间" : "最后核验"}{" "}
                              {fmtKnowledgeTime(x.reviewedAt)}
                            </span>
                          ) : null}
                          <span className="metaMuted">
                            {x.reason}
                            {x.relation ? " · " + label(x.relation) : ""}
                          </span>
                        </div>
                        <div className="favActions">
                          {favoriteToggleButton(
                            seriesKey,
                            parsed.rev ?? x.version,
                            `favorite-toggle-${seriesKey}`,
                          )}
                        </div>
                        {x.blockedReason && (
                          <div className="warn compactWarn">
                            {x.blockedReason}
                          </div>
                        )}
                      </div>
                      <button onClick={() => openClaim(seriesKey, parsed.rev)}>
                        {blocked
                          ? "查看状态"
                          : commonsView || isSharedCard
                            ? "查看详情"
                            : "范围与状态"}
                      </button>
                      {!blocked && !isSharedCard && !x.linkedFrom && (
                        <button onClick={() => take(x.id)}>
                          核验取用 <ArrowRight aria-hidden="true" />
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
            {!topicMismatch &&
              !knowledgeNotice &&
              !searchError &&
              !loading &&
              found.length === 0 &&
              (commonsView || task) &&
              (searchTruncated ? (
                <div
                  className="pad"
                  role="status"
                  data-testid="knowledge-search-truncated"
                >
                  <p>
                    结果已截断，请先缩小关键词或减少筛选后再查；未返回不代表库里没有。
                  </p>
                </div>
              ) : (
                <Empty
                  text={
                    knowledgeTopic
                      ? "该议题暂未关联可见的经验卡，可点击上方「清除议题筛选」浏览当前范围的经验。"
                      : commonsView
                        ? "当前主题域或筛选条件下暂无可见公共经验，可清空筛选、留空搜索词浏览全部，或切换主题域。"
                        : `当前范围（${spaceName(home, t?.product)} · ${t?.release || ""}）暂无匹配记录，可切换右上角任务产品/版本或点击「分享流程经验」补充。`
                  }
                />
              ))}
            {searchTruncated && found.length > 0 && (
              <div
                className="pad"
                role="status"
                data-testid="knowledge-search-truncated"
              >
                <p>
                  结果已截断，请先缩小关键词或减少筛选后再查；未返回不代表库里没有。
                </p>
              </div>
            )}
            {gapHelpVisible && (
              <KnowledgeGapHelp
                knowledgeSource={knowledgeSource}
                t={t}
                filters={filters}
                committedQuery={committed}
                read={read}
                openGapItem={openGapItem}
                openNeedForm={openNeedForm}
              />
            )}
            {commonsView ? (
              found.length > 0 && (
                <div className="loadMoreBar">
                  <span className="mutedHint">已加载 {found.length} 条</span>
                  {commonsNextCursor ? (
                    <button
                      type="button"
                      className="primary"
                      data-testid="commons-load-more"
                      disabled={loading || !!searchError}
                      onClick={loadMoreCommons}
                    >
                      加载更多
                    </button>
                  ) : (
                    <span className="mutedHint">已到最后一页</span>
                  )}
                </div>
              )
            ) : (
              <Pagination
                total={sortedFound.length}
                page={listPage}
                pageSize={pageSize}
                onPage={(n) => {
                  setListPage(n);
                  window.scrollTo({ top: 0, behavior: "smooth" });
                }}
              />
            )}
          </section>
        </>
      )}
    </>
  );
}
