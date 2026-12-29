import {
  SourceDetails,
  spaceName,
  topicName,
  sourceName,
} from "./presentation.tsx";
import { useEffect, useState } from "react";
import { History } from "lucide-react";
import {
  label,
  date,
  State,
  Empty,
  Pagination,
  SkeletonList,
} from "./shared.tsx";
import { pick, yes, f } from "./forms.tsx";
import type { Desk } from "./main.tsx";
import type {
  BaseSnapshot,
  ReviewItem,
} from "../../packages/contracts/responses.ts";
import { diffStructuredClaim } from "../../packages/domain/diff.ts";
function VersionDiff({ base, next }: { base: BaseSnapshot; next: ReviewItem }) {
  const diff = diffStructuredClaim(base, next);
  const warnings = [
    diff.flags.scopeWidened && "适用范围/维度变化",
    diff.flags.exceptionsReduced && "例外条件变更或删减",
    diff.flags.validityExtended && "有效时段延长",
    diff.flags.evidenceWithdrawn && "关联依据存在已撤回来源",
    diff.flags.evidenceChanged &&
      !diff.flags.evidenceWithdrawn &&
      "原始依据变更",
  ].filter(Boolean) as string[];
  return (
    <div className="diffbox" data-testid="version-diff">
      <div className="line">
        <b>较第 {base.version} 版变更（只读对比）</b>
        {warnings.map((w) => (
          <span key={w} className="chip paused">
            {w}
          </span>
        ))}
        {!diff.hasAnyChange && <small>正文与结构化字段均无变化</small>}
      </div>
      {diff.body.hasChanges &&
        (diff.body.degraded ? (
          <div className="warn">
            {diff.body.reason}
            <div className="diffpair">
              <div>
                <small>第 {base.version} 版完整正文</small>
                <pre>{diff.body.before}</pre>
              </div>
              <div>
                <small>当前提案完整正文</small>
                <pre>{diff.body.after}</pre>
              </div>
            </div>
          </div>
        ) : (
          <div className="difflines">
            {diff.body.rows.map((r, i) =>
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
        ))}
      {diff.fieldChanges.map((fc) => (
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
    </div>
  );
}
const voucherLabels: Record<string, string> = {
  legacy: "旧记录",
  missing_source: "缺原件",
  self_reported: "员工自报定位",
  verified: "摘录字节已核",
  mismatch: "定位明确不符",
};
const contractLabels: Record<string, string> = {
  undeclared: "未声明指标",
  unknown_version: "未知指标版本",
  catalog_default_unconfirmed: "目录约束待作者确认",
  consistent: "指标契约一致",
  conflict: "指标契约冲突",
};
export function ReviewPage({
  home,
  page,
  navTo,
  form,
  doIt,
  doWrite,
  refresh,
  propose,
  decide,
  read,
  setView,
  panel,
  setPanel,
  who,
  reason,
  review: info,
  loading,
}: Pick<
  Desk,
  | "home"
  | "page"
  | "navTo"
  | "form"
  | "doIt"
  | "doWrite"
  | "refresh"
  | "propose"
  | "decide"
  | "read"
  | "setView"
  | "panel"
  | "setPanel"
  | "who"
  | "reason"
  | "review"
  | "loading"
>) {
  const [kw, setKw] = useState("");
  const [listPage, setListPage] = useState(1);
  useEffect(() => {
    setListPage(1);
  }, [kw, panel, info?.items.length]);
  if (page !== "review") return null;
  if (!info)
    return loading ? (
      <section className="sheet">
        <SkeletonList rows={4} />
      </section>
    ) : null;
  if (page === "review" && info) {
    const q = kw.trim().toLowerCase();
    const queue = info.items.filter(
      (x) =>
        (panel === "all" ||
          (panel === "mine" && x.owner === home.user.id) ||
          panel === x.state) &&
        (!q ||
          [
            x.id,
            x.body,
            x.limits,
            x.product,
            x.release,
            who(x.owner),
            label(x.kind),
          ]
            .join(" ")
            .toLowerCase()
            .includes(q)),
    );
    const pageSize = 20;
    const pageSlice = queue.slice(
      (listPage - 1) * pageSize,
      listPage * pageSize,
    );
    return (
      <>
        <section className="sheet pad">
          <h2>经验审核</h2>
          <p>
            审核同事提交的待入库经验提案：核对来源与适用范围后决定是否签认通过。已有经验的交叉复验任务请去「复验任务」，引用后的纠错请去「引用与纠错」。
          </p>
        </section>
        {info.budgets.map((v) => (
          <section className="sheet pad" key={spaceName(home, v.product)}>
            <div className="between">
              <h3>{spaceName(home, v.product)} · 审核容量</h3>
              <small>
                剩余 {v.remaining} 分钟　预留纠错 {v.reserved} 分钟
              </small>
            </div>
            <progress
              aria-label="实际已用审核时间"
              max={v.minutes || 1}
              value={v.used}
            />
            <small>
              待审 {v.waiting} 件，预计占用 {v.queuedMinutes} 分钟　实际已用{" "}
              {v.used} 分钟　最早待审 {v.oldest ? date(v.oldest) : "暂无"}
            </small>
          </section>
        ))}
        {info.shares.map((x) => (
          <section key={x.id} className="sheet pad">
            <h3>
              核实分享范围 · {spaceName(home, x.product)} {x.release}
            </h3>
            <p>{x.body}</p>
            <p>{x.limits}</p>
            <small>
              {x.sources.join(" / ")}　{x.depts.join(" / ")}
            </small>
            <div className="actions">
              <button
                onClick={() =>
                  form(
                    "来源责任人确认",
                    "source_release",
                    [yes("approved", "确认允许按上述范围分享"), reason],
                    { id: x.id },
                    (d) => d,
                    undefined,
                    "如不同意请保持未勾选，提交后将退回提案。",
                  )
                }
              >
                确认或退回
              </button>
            </div>
          </section>
        ))}
        {info.risks.map((r) => (
          <section key={r.id} className="sheet pad">
            <h3>风险报告 · {date(r.at)}</h3>
            <p>{r.body}</p>
            <button
              onClick={() =>
                form("处理风险报告", "resolve_risk", [reason], { id: r.id })
              }
            >
              处理并留痕
            </button>
          </section>
        ))}
        {info.moderation.map((x) => (
          <section key={x.id} className="sheet pad">
            <h3>发帖审核 · {topicName(x.title)}</h3>
            <div className="actions">
              <button onClick={() => navTo("topics", x.id)}>阅读原帖</button>
              {["publish", "reject"].map((d) => (
                <button
                  key={d}
                  className={d === "reject" ? "danger-action" : ""}
                  onClick={() =>
                    doWrite(async (api) => {
                      await api("moderate", { id: x.id, decision: d });
                      await refresh();
                    })
                  }
                >
                  {d === "publish" ? "允许发布" : "拒绝"}
                </button>
              ))}
            </div>
          </section>
        ))}
        {info.disputes
          .filter((x) => !["uphold", "dismiss"].includes(x.state))
          .map((x) => (
            <section className="sheet pad" key={x.id}>
              <State v={x.state} />
              <h3>待处理争议</h3>
              <details className="technicalDetails">
                <summary>关联经验编号</summary>
                {x.claim}
              </details>
              <p>{x.reason}</p>
              <details className="technicalDetails">
                <summary>争议来源</summary>
                {x.locator}
              </details>
              <div className="actions">
                <button
                  onClick={() =>
                    form(
                      "裁决反例",
                      "resolve",
                      [
                        pick("decision", "处理决定", [
                          ["uphold", "反例成立"],
                          ["dismiss", "解除异议"],
                        ]),
                        reason,
                      ],
                      { id: x.id },
                    )
                  }
                >
                  裁决
                </button>
                {x.ref && (
                  <button
                    onClick={() =>
                      doIt(async () =>
                        setView(await read("evidence_detail", { id: x.ref })),
                      )
                    }
                  >
                    核对反证
                  </button>
                )}
              </div>
            </section>
          ))}
        {info.outcomes.map((x) => (
          <section className="sheet pad" key={x.id}>
            <h3>产物验收</h3>
            <p>
              {x.proof} · {x.reason}
            </p>
            <ul>
              {x.artifacts.map((a) => (
                <li key={JSON.stringify([a.artifact, a.version])}>
                  {a.artifact} · {a.version}
                </li>
              ))}
            </ul>
            {x.blockedReason && <p className="warn">{x.blockedReason}</p>}
            <button
              onClick={() =>
                form(
                  x.blockedReason ? "登记不合格" : "验收产物",
                  "verify_outcome",
                  x.blockedReason ? [reason] : [yes("ok", "确认合格"), reason],
                  {
                    id: x.id,
                    materialRevision: x.materialRevision,
                    ...(x.blockedReason ? { ok: false } : {}),
                  },
                )
              }
            >
              {x.blockedReason ? "登记不合格" : "登记验收"}
            </button>
          </section>
        ))}
        <div className="between review-bar">
          <div className="tabs">
            {[
              ["pending", "待复核"],
              ["shared", "个人分享 · 待加V"],
              ["paused", "暂停中"],
              ["mine", "我的提案"],
              ["all", "全部版本"],
            ].map(([id, title]) => (
              <button
                key={id}
                aria-pressed={panel === id}
                onClick={() => setPanel(id)}
              >
                {title}
              </button>
            ))}
          </div>
          <input
            type="search"
            className="inline-search"
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            aria-label="筛选复核队列"
            placeholder="搜编号、结论或提交人…"
          />
        </div>
        {pageSlice.map((x) => (
          <section className="sheet pad" key={x.id}>
            <div className="line">
              <State v={x.state} />
              <small>
                {spaceName(home, x.product)} · {x.release} · {label(x.kind)} ·{" "}
                {who(x.owner)} 提交
              </small>
            </div>
            <h2>{x.body}</h2>
            {x.baseSnapshot ? (
              <VersionDiff base={x.baseSnapshot} next={x} />
            ) : (
              x.previous && (
                <p>
                  <b>上一版</b>　{x.previous}
                </p>
              )
            )}
            <dl className="kv">
              <dt>适用范围</dt>
              <dd>{x.limits}</dd>
              <dt>核实方法</dt>
              <dd>{x.verify}</dd>
              <dt>复查条件</dt>
              <dd>{x.trigger}</dd>
              {x.counter && (
                <>
                  <dt>已知反例</dt>
                  <dd>{x.counter}</dd>
                </>
              )}
              {x.knowledgeUse && (
                <>
                  <dt>使用范围</dt>
                  <dd>
                    {
                      {
                        snapshot: "时点事实",
                        method: "查询方法",
                        rule: "判断规则",
                      }[x.knowledgeUse]
                    }
                    {x.scopeLevel &&
                      " · " +
                        {
                          personal: "个人",
                          task: "仅本任务",
                          project: "项目",
                          company: "公司制度",
                        }[x.scopeLevel]}
                    {x.stage && " · " + x.stage}
                    {x.observedAt != null &&
                      " · 观测于 " + new Date(x.observedAt).toLocaleString()}
                  </dd>
                </>
              )}
              {x.exceptions && (
                <>
                  <dt>例外条件</dt>
                  <dd>{x.exceptions}</dd>
                </>
              )}
              {x.capsule && (
                <>
                  <dt>受控子专题</dt>
                  <dd>{x.capsule.subtopic}</dd>
                  <dt>环境指纹</dt>
                  <dd>{x.capsule.stack}</dd>
                  <dt>复现症状</dt>
                  <dd>{x.capsule.symptom}</dd>
                  <dt>已排除方向</dt>
                  <dd>{(x.capsule.deadEnds || []).join("；")}</dd>
                  {x.capsule.beforeAfter && (
                    <>
                      <dt>前后对比</dt>
                      <dd>{x.capsule.beforeAfter}</dd>
                    </>
                  )}
                  <dt>去项目化脱敏</dt>
                  <dd>
                    {x.capsule.decontextualized ? "已确认脱敏" : "未确认"}
                  </dd>
                </>
              )}
              {Array.isArray(x.checkGuide) && x.checkGuide.length > 0 && (
                <>
                  <dt>中性验证指引</dt>
                  <dd>{x.checkGuide.join("；")}</dd>
                </>
              )}
            </dl>
            {x.voucherStatus && (
              <p className={x.voucherStatus === "mismatch" ? "warn" : ""}>
                <b>证据凭证</b>　
                {voucherLabels[x.voucherStatus] || x.voucherStatus}
                {x.voucherStatus === "verified" &&
                  "（仅表示原文定位匹配，不代表推论成立）"}
              </p>
            )}
            {x.contractCheck && (
              <div
                className={
                  [
                    "conflict",
                    "unknown_version",
                    "catalog_default_unconfirmed",
                  ].includes(x.contractCheck.status)
                    ? "warn"
                    : ""
                }
              >
                <b>指标契约</b>　
                {contractLabels[x.contractCheck.status] ||
                  x.contractCheck.status}
                {x.contractCheck.metricRef && ` · ${x.contractCheck.metricRef}`}
                {x.contractCheck.issues.length > 0 && (
                  <small>
                    {" "}
                    — {x.contractCheck.issues.map((i) => i.message).join("；")}
                  </small>
                )}
              </div>
            )}
            <details>
              <summary>完整版本编号</summary>
              <code>{x.id}</code>
            </details>
            <small>
              {x.roots.length} 项独立来源 · {x.uses ?? "—"} 次发放
            </small>
            {x.promote && (
              <p>
                推广所需来源确认　
                {x.shareFrom
                  .map(
                    (u: string) =>
                      who(u) +
                      (x.shareDecisions[u]?.approved ? " 已确认" : " 待核实"),
                  )
                  .join(" · ")}
              </p>
            )}
            {x.sources.map((e) => (
              <div className="ev" key={e.id}>
                <b>{sourceName(e)}</b>
                <p>{e.body}</p>
                <SourceDetails item={e} />
              </div>
            ))}
            {x.reviewReason && <div className="warn">{x.reviewReason}</div>}
            <div className="actions">
              {x.editable &&
                [
                  ...(x.state === "pending"
                    ? [
                        ["approve", "批准"],
                        ["return", "退回补证"],
                        ["reject", "拒绝"],
                      ]
                    : []),
                  ...(x.state === "shared"
                    ? [
                        ["approve", "复核加V（团队确认）"],
                        ["withdraw", "撤回分享"],
                      ]
                    : []),
                  ...(x.state === "active" ? [["pause", "暂停"]] : []),
                  ...(x.state === "paused" ? [["resume", "重新签认"]] : []),
                  ...(["active", "paused"].includes(x.state)
                    ? [
                        ["withdraw", "撤回"],
                        ["deprecate", "废弃系列"],
                      ]
                    : []),
                  ...(home.user.admin &&
                  (x.reviewedBy || x.state === "shared") &&
                  x.state !== "redacted"
                    ? [["redact", "合规擦除"]]
                    : []),
                ].map(([k, title]) => (
                  <button
                    key={k}
                    className={
                      k === "approve"
                        ? "primary"
                        : [
                              "reject",
                              "withdraw",
                              "deprecate",
                              "redact",
                            ].includes(k)
                          ? "danger-action"
                          : ""
                    }
                    onClick={() => decide(x, k, title)}
                  >
                    {title}
                  </button>
                ))}
              {x.owner === home.user.id &&
                ["pending", "draft"].includes(x.state) && (
                  <button
                    className="danger-action"
                    onClick={() => decide(x, "cancel", "取消提案")}
                  >
                    取消提案
                  </button>
                )}
              {x.owner === home.user.id && x.state === "shared" && (
                <button
                  className="danger-action"
                  onClick={() => decide(x, "withdraw", "撤回我的分享")}
                >
                  撤回我的分享
                </button>
              )}
              {x.state === "draft" && x.owner === home.user.id && (
                <button
                  onClick={() =>
                    doWrite(async (api) => {
                      await api("resume_draft", { id: x.id });
                      await refresh();
                    })
                  }
                >
                  重新送审
                </button>
              )}
              {["active", "returned", "paused"].includes(x.state) && (
                <button onClick={() => propose(x)}>修订</button>
              )}
              {x.editable && x.state === "active" && (
                <button
                  onClick={() =>
                    form(
                      "维护词表",
                      "add_alias",
                      [
                        f("term", "业务用词"),
                        pick("kind", "关联类型", [
                          ["similar", "同义"],
                          ["symptom", "相关症状"],
                          ["cause", "已验证原因"],
                        ]),
                        reason,
                      ],
                      { id: x.id },
                    )
                  }
                >
                  添加别名
                </button>
              )}
              <button
                onClick={() =>
                  doIt(async () => setView(await read("history", { id: x.id })))
                }
              >
                <History />
                版本记录
              </button>
            </div>
          </section>
        ))}
        {!queue.length && (
          <section className="sheet">
            <Empty text="此筛选条件下暂无提案" />
          </section>
        )}
        <Pagination
          total={queue.length}
          page={listPage}
          pageSize={pageSize}
          onPage={(n) => {
            setListPage(n);
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      </>
    );
  }

  return null;
}
