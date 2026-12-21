import { useEffect, useState } from "react";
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
  knowledgeScopeRows,
  pageStateNames,
  renderKnowledgeMarkdown,
  type KnowledgeVersionDiff,
} from "../../packages/contracts/pages.ts";
import { parseClaimId } from "./client.ts";
import { label, date, ident, Empty, Pagination, SkeletonList } from "./shared.tsx";
import type { Desk } from "./main.tsx";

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
  read,
  api,
  setView,
  setCard,
  setPageView,
  claimRef,
  pageView,
  openClaim,
  openAuditArchive,
  toast,
  card,
  found,
  who,
  loading,
}: Desk) {
  const [sortBy, setSortBy] = useState<"default" | "recent" | "title">("default");
  const [listPage, setListPage] = useState(1);
  useEffect(() => {
    setListPage(1);
  }, [found, sortBy]);
  if (page !== "knowledge") return null;
  const isLightMode =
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
    const pv =
      pageView && pageView.authorized && pageView.id === card.card.id
        ? pageView
        : undefined;
    const parsed = parseClaimId(card.card.id);
    const currentUrl =
      pv?.currentUrl || "/k/" + encodeURIComponent(parsed.series);
    const revisionUrl =
      pv?.revisionUrl ||
      (parsed.rev
        ? `${currentUrl}/revisions/${parsed.rev}`
        : currentUrl);
    const authHtmlUrl = `${revisionUrl}?issue=${encodeURIComponent(card.issue_id)}`;
    const authMdUrl = `${revisionUrl}.md?issue=${encodeURIComponent(card.issue_id)}`;
    const sources = pv?.content?.sources;

    return (
      <section className="sheet pad focus kpage" data-testid="checkout">
        <header>
          <div className="line">
            <h2>
              <ShieldCheck />
              本次可引用
            </h2>
            <span className="chip ok">现行已验证 · 已按当前任务核验</span>
          </div>
          <button
            onClick={() => {
              if (claimRef) openClaim(claimRef.series, claimRef.rev);
              else {
                setCard(undefined);
                setPageView(undefined);
              }
            }}
          >
            收起
          </button>
        </header>

        <div className="ksec">
          <h3>1. 结论与适用条件</h3>
          <h2>{card.card.body}</h2>
          <dl className="kv">
            <dt>适用范围</dt>
            <dd>{card.card.limits}</dd>
            <dt>{card.card.spaceKind === "commons" ? "公共主题域与技术栈" : "产品与版本"}</dt>
            <dd>
              {card.card.product} · {card.card.release}
              {card.card.subtopic ? ` · 子专题 ${card.card.subtopic}` : ""}
              {pv?.scope.channel ? ` · 渠道 ${pv.scope.channel}` : ""}
              {pv?.scope.metric ? ` · 口径 ${pv.scope.metric}` : ""}
              {pv?.scope.cohort ? ` · 对象 ${pv.scope.cohort}` : ""}
            </dd>
            {card.card.capsule && (
              <>
                {card.card.capsule.methodLevel && <><dt>方法锦囊</dt><dd>{card.card.capsule.methodLevel==="tested"?"作者实测":"实践建议"}</dd></>}
                {card.card.capsule.details && <><dt>详细说明与步骤</dt><dd style={{whiteSpace:"pre-wrap"}}>{card.card.capsule.details}</dd></>}
                <dt>环境指纹</dt>
                <dd>{card.card.capsule.stack}</dd>
                <dt>{card.card.capsule.methodLevel?"适用场景":"复现症状"}</dt>
                <dd>{card.card.capsule.symptom}</dd>
                {card.card.capsule.deadEnds.length>0 && <><dt>已排除方向</dt>
                <dd>{card.card.capsule.deadEnds.join("；")}</dd></>}
                {card.card.capsule.beforeAfter && (
                  <>
                    <dt>前后对比</dt>
                    <dd>{card.card.capsule.beforeAfter}</dd>
                  </>
                )}
              </>
            )}
            {card.card.counter && (
              <>
                <dt>已知反例</dt>
                <dd>{card.card.counter}</dd>
              </>
            )}
            {card.card.exceptions && (
              <>
                <dt>例外条件</dt>
                <dd>{card.card.exceptions}</dd>
              </>
            )}
          </dl>
          {card.contractCheck &&
            card.contractCheck.status !== "consistent" && (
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
            <dd>{pv?.statusLabel || "现行已验证"}（已绑定任务 {t?.title || task}）</dd>
            <dt>最后核验</dt>
            <dd>
              {date(card.card.reviewedAt)} · 复核人{" "}
              {pv?.reviewedByName || who(card.card.reviewedBy)}
            </dd>
            {pv && (
              <>
                <dt>独立反馈</dt>
                <dd data-testid="peer-signals">
                  验证有效 <b>{pv.peerSignals.independentSuccess}</b> 次（人工复验确认{" "}
                  {pv.peerSignals.reviewerVerified} 次） · 失败/反例{" "}
                  <b>{pv.peerSignals.refuted}</b> 次 · 不适用{" "}
                  {pv.peerSignals.notApplicable} 次 · 未结异议{" "}
                  {pv.peerSignals.openDisputes} 条
                  <small>（按独立任务去重，不含作者自证）</small>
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
            <dt>版本与凭证</dt>
            <dd>
              <code>{ident(card.card.id)}</code> · 发放凭证{" "}
              <code>{ident(card.issue_id)}</code>
              {pv?.content?.integrityHash && (
                <>
                  {" "}
                  · 完整性{" "}
                  <code>sha256:{pv.content.integrityHash.slice(0, 12)}</code>
                </>
              )}
            </dd>
          </dl>
          <details>
            <summary>完整版本、凭证与完整性清单摘要</summary>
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
            <button className="primary" onClick={() => bind(card.issue_id)}>
              关联交付物
            </button>
            <button
              onClick={() =>
                doIt(async () => {
                  await api("cite", { id: card.issue_id, task });
                  toast("已登记引用");
                })
              }
            >
              登记引用
            </button>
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
                    <strong>
                      {r.source} · 版本 {r.revision} · {r.locator}
                    </strong>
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
                  {r.source} · {r.locator} ↗
                </button>
              ))}
          <dl className="kv">
            <dt>分享当前版</dt>
            <dd>
              <a href={currentUrl} target="_blank" rel="noreferrer">
                {currentUrl}
              </a>{" "}
              <small>（不含正文，接收方须按自身任务核验取用）</small>
            </dd>
            <dt>分享固化版</dt>
            <dd>
              <a href={revisionUrl} target="_blank" rel="noreferrer">
                {revisionUrl}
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
        <button className="link back" onClick={() => navTo("knowledge")}>
          <ArrowLeft size={16} />
          返回经验库
        </button>
        {card && renderCheckedOut()}
        {pageView && (!card || !card.can_cite) && (
          <section className="sheet pad kpage" data-testid="knowledge-landing">
            <header>
              <div className="line">
                <span className={"chip " + (pageView.usable ? "ok" : "paused")}>
                  {pageView.statusLabel}
                </span>
                <code>{pageView.id}</code>
                <small>第 {pageView.version} 版</small>
              </div>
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
            </header>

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
                      前往替代系列（{pageView.deprecatedTo.product} ·{" "}
                      {pageView.deprecatedTo.release}）
                      <ArrowRight size={15} />
                    </button>
                  </div>
                )}
              </div>
            )}

            <h1>{pageView.directContent ? pageView.directContent.body : pageView.subject}</h1>

            {pageView.directContent ? (
              <div
                className={
                  "kbanner " +
                  (pageView.directContent.shareTier === "verified" ? "ok" : "info")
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
                    <dt>适用范围与前提</dt>
                    <dd>{pageView.directContent.limits}</dd>
                    <dt>本地核实/操作步骤</dt>
                    <dd>{pageView.directContent.verify}</dd>
                    {pageView.directContent.capsule?.details && <>
                      <dt>锦囊步骤 · {pageView.directContent.capsule.methodLevel==="practice"?"实践建议":pageView.directContent.capsule.methodLevel==="tested"?"作者实测":"排障记录"}</dt>
                      <dd style={{whiteSpace:"pre-wrap"}}>{pageView.directContent.capsule.details}</dd>
                    </>}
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
                  <div className="kv-pair" key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              {pageView.directContent && (
                <div className="actions">
                  <button
                    onClick={() =>
                      void copyText(
                        renderKnowledgeMarkdown(pageView, location.origin),
                        "已复制完整 Markdown 经验卡",
                      )
                    }
                  >
                    <Copy size={14} /> 复制经验卡
                  </button>
                  <button onClick={() => challenge(pageView.id)}>
                    <Flag size={14} /> 标记过时 / 补充反例
                  </button>
                </div>
              )}
            </div>

            <div className="ksec">
              <h3>2. 状态与核验日期</h3>
              <dl className="kv">
                <dt>当前状态</dt>
                <dd>
                  {pageView.statusLabel}（{pageView.state}）
                </dd>
                <dt>最后核验</dt>
                <dd>{fmtKnowledgeTime(pageView.reviewedAt)}</dd>
                <dt>复核人</dt>
                <dd>{pageView.reviewedByName}</dd>
                <dt>独立反馈</dt>
                <dd data-testid="peer-signals">
                  验证有效 <b>{pageView.peerSignals.independentSuccess}</b>{" "}
                  次（人工复验确认 {pageView.peerSignals.reviewerVerified} 次） ·
                  失败/反例 <b>{pageView.peerSignals.refuted}</b> 次 · 不适用{" "}
                  {pageView.peerSignals.notApplicable} 次 · 未结异议{" "}
                  {pageView.peerSignals.openDisputes} 条
                  <small>（不含作者自证）</small>
                </dd>
              </dl>
            </div>

            <div className="ksec">
              <h3>3. 核验并获取正文</h3>
              {pageView.taskCheck && (
                <div
                  className={
                    pageView.taskCheck.canCheckout ? "kbanner ok" : "warn"
                  }
                >
                  <strong>
                    当前任务预检（{pageView.taskCheck.product} ·{" "}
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
                {pageView.usable && (
                  <button
                    className="primary"
                    disabled={
                      !task || pageView.taskCheck?.canCheckout === false
                    }
                    onClick={() => doIt(() => take(pageView.id))}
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
              <h3>4. 稳定地址与历史版本</h3>
              <dl className="kv">
                <dt>当前版地址</dt>
                <dd>
                  <a href={pageView.currentUrl} target="_blank" rel="noreferrer">
                    {pageView.currentUrl}
                  </a>
                </dd>
                <dt>固化版地址</dt>
                <dd>
                  <a
                    href={pageView.revisionUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {pageView.revisionUrl}
                  </a>
                </dd>
              </dl>
              <div className="krevs">
                <small>同系列版本记录（点击手动查看，不自动跳转）：</small>
                <div className="line">
                  {pageView.revisions.map((r) => (
                    <button
                      key={r.id}
                      aria-current={r.current ? "true" : undefined}
                      disabled={r.current}
                      onClick={() => openClaim(pageView.series, r.version)}
                    >
                      第 {r.version} 版 · {pageStateNames[r.state] || r.state} ·{" "}
                      {fmtKnowledgeTime(r.reviewedAt)}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          </section>
        )}
      </>
    );
  }

  const sortedFound =
    sortBy === "recent"
      ? [...found].sort((a, b) => (b.reviewedAt || 0) - (a.reviewedAt || 0))
      : sortBy === "title"
        ? [...found].sort((a, b) => a.subject.localeCompare(b.subject, "zh-CN"))
        : found;
  const pageSize = 20;
  const pageSlice = sortedFound.slice(
    (listPage - 1) * pageSize,
    listPage * pageSize,
  );

  return (
    <>
      <div className="pad sheet">
        {mainSearch}
        {listFilters}
      </div>
      {renderCheckedOut()}
      <section className="sheet">
        <header>
          <div className="line">
            <h2>
              {isLightMode ? "跨部门流程与口径经验" : "经验候选"}{" "}
              <em>{found.length}</em>
            </h2>
            {isLightMode && t && (
              <span className="chip shared">
                {t.product} · {t.release} · 直读正文
              </span>
            )}
          </div>
          <div className="line">
            {task && (
              <button
                type="button"
                className={isLightMode ? "primary" : ""}
                onClick={quickShare}
              >
                <Plus size={15} />
                {isLightMode ? "分享流程经验" : "快速提交经验"}
              </button>
            )}
            <select
              className="sort-select"
              aria-label="经验排序方式"
              title="切换排序方式"
              value={sortBy}
              onChange={(e) =>
                setSortBy(e.target.value as "default" | "recent" | "title")
              }
            >
              <option value="default">按相关度排序</option>
              <option value="recent">最新更新优先</option>
              <option value="title">按标题排序</option>
            </select>
            {!isLightMode && <small>取用前自动核验</small>}
          </div>
        </header>
        {loading && !found.length ? (
          <SkeletonList rows={4} />
        ) : (
          pageSlice.map((x) => {
            const parsed = parseClaimId(x.id);
            const blocked = x.usable === false;
            const isSharedCard = x.state === "shared" || x.shareTier === "shared";
            const stateClass = blocked
              ? x.state && x.state !== "active"
                ? x.state
                : "blocked"
              : isSharedCard
                ? "shared"
                : "ok";
            const scopeBits = [
              x.product,
              x.release,
              x.channel && "渠道 " + x.channel,
              x.metric && "口径 " + x.metric,
              x.cohort && "对象 " + x.cohort,
            ]
              .filter(Boolean)
              .join(" · ");
            if (x.directRead && x.body) {
              return (
                <article
                  className={
                    "row directCard" +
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
                      <span className={"chip " + x.kind}>{label(x.kind)}</span>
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
                    <div className="directGrid">
                      {x.limits && (
                        <div>
                          <small>适用前提与边界</small>
                          <p>{x.limits}</p>
                        </div>
                      )}
                      {x.verify && (
                        <div>
                          <small>本地核实 / 操作步骤</small>
                          <p>{x.verify}</p>
                        </div>
                      )}
                    </div>
                    {x.counter && (
                      <div className="directNote">
                        <b>已知反例 / 避坑：</b>
                        {x.counter}
                      </div>
                    )}
                    {x.latestDispute && (
                      <div className="warn compactWarn">
                        <strong>过时/异议提醒：</strong>
                        {x.latestDispute}
                      </div>
                    )}
                    {x.blockedReason && (
                      <div className="warn compactWarn">{x.blockedReason}</div>
                    )}
                    <div className="metaBar">
                      <span className="scopeTag">{scopeBits}</span>
                      <span>
                        分享人 {x.ownerName || who(x.owner || "")}（
                        {x.depts.join(" / ")}）
                      </span>
                      <span className="metaSep">·</span>
                      <span>
                        更新于 {fmtKnowledgeTime(x.sharedAt ?? x.reviewedAt)}
                      </span>
                      <span className="metaSep">·</span>
                      <span className="metaMuted">{x.reason}</span>
                    </div>
                    <div className="actions directActions">
                      <button
                        type="button"
                        onClick={() => openClaim(parsed.series, parsed.rev)}
                      >
                        详情与版本
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void copyText(
                            `【${scopeBits}】${x.body}\n适用边界：${x.limits || "—"}\n本地核实：${x.verify || "—"}${x.counter ? `\n已知避坑：${x.counter}` : ""}`,
                            "已复制流程经验要点",
                          )
                        }
                      >
                        <Copy size={14} /> 复制要点
                      </button>
                      <button
                        type="button"
                        onClick={() => challenge(x.id)}
                      >
                        <Flag size={14} /> 标记过时 / 有反例
                      </button>
                      {!blocked && !isSharedCard && (
                        <button
                          type="button"
                          onClick={() => doIt(() => take(x.id))}
                        >
                          登记正式引用 <ArrowRight size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                </article>
              );
            }
            return (
              <div
                className={"row" + (blocked ? " blockedRow" : "")}
                key={x.id}
                data-testid={blocked ? "candidate-blocked" : "candidate-usable"}
              >
                <span className={"avatar " + (blocked ? "gold" : "sage")}>
                  {blocked ? (
                    <AlertTriangle size={20} />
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
                        : "现行可用"}
                    </span>
                    <span className={"chip " + x.kind}>{label(x.kind)}</span>
                    {x.hasDispute && (
                      <span className="chip disputed">存在待处理异议</span>
                    )}
                    {x.hasCounter && (
                      <span className="chip counter">含已知反例边界</span>
                    )}
                    <strong>{x.subject}</strong>
                  </div>
                  {x.scenario && <p>{x.scenario}</p>}
                  <div className="metaBar">
                    <span className="scopeTag">{scopeBits}</span>
                    <span>部门 {x.depts.join(" / ")}</span>
                    <span className="metaSep">·</span>
                    <span>最后核验 {fmtKnowledgeTime(x.reviewedAt)}</span>
                    <span className="metaSep">·</span>
                    <span className="metaMuted">
                      {x.reason}
                      {x.relation ? " · " + label(x.relation) : ""}
                    </span>
                  </div>
                  {x.blockedReason && (
                    <div className="warn compactWarn">{x.blockedReason}</div>
                  )}
                </div>
                <button onClick={() => openClaim(parsed.series, parsed.rev)}>
                  {blocked ? "查看状态" : "范围与状态"}
                </button>
                {!blocked && (
                  <button onClick={() => doIt(() => take(x.id))}>
                    核验取用 <ArrowRight />
                  </button>
                )}
              </div>
            );
          })
        )}
        {!loading && !found.length && (
          <Empty
            text={
              task
                ? `当前范围（${t?.product || ""} · ${t?.release || ""}）暂无匹配记录，可切换右上角任务产品/版本或点击「分享流程经验」补充。`
                : "请先新建任务"
            }
          />
        )}
        <Pagination
          total={sortedFound.length}
          page={listPage}
          pageSize={pageSize}
          onPage={(n) => {
            setListPage(n);
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      </section>
    </>
  );
}
