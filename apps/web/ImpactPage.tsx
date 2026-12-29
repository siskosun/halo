import { spaceName } from "./presentation.tsx";
import { useEffect, useState } from "react";
import {
  label,
  date,
  State,
  Empty,
  Pagination,
  SkeletonList,
} from "./shared.tsx";
import { parseClaimId } from "./client.ts";
import { pick, f } from "./forms.tsx";
import type { Desk } from "./main.tsx";
import { StatCatalog } from "./StatCatalog.tsx";
import { DeliveryCheckPanel } from "./DeliveryCheckPanel.tsx";
export function ImpactPage({
  home,
  page,
  personOptions,
  form,
  doIt,
  read,
  setView,
  openClaim,
  challenge,
  reason,
  impact: info,
  loading,
  pageFocus,
  filters,
  navTo,
  copyText,
}: Pick<
  Desk,
  | "home"
  | "page"
  | "personOptions"
  | "form"
  | "doIt"
  | "read"
  | "setView"
  | "openClaim"
  | "challenge"
  | "reason"
  | "impact"
  | "loading"
  | "pageFocus"
  | "filters"
  | "navTo"
  | "copyText"
>) {
  const [kw, setKw] = useState("");
  const [listPage, setListPage] = useState(1);
  const [located, setLocated] = useState("");
  const [pendingLocate, setPendingLocate] = useState("");
  useEffect(() => {
    setListPage(1);
  }, [kw, info?.rows.length]);
  // 进入已有纠错事项：当前已加载的纠错卡片优先，其次刷新后再定位。
  const locateCorrection = (effectId: string) => {
    if (info?.effects?.some((x) => x.id === effectId)) {
      setPendingLocate("");
      setLocated("");
      setLocated(effectId);
    } else {
      setPendingLocate(effectId);
      navTo("impact");
    }
  };
  useEffect(() => {
    if (!pendingLocate) return;
    if (info?.effects?.some((x) => x.id === pendingLocate)) {
      setLocated(pendingLocate);
      setPendingLocate("");
    }
  }, [pendingLocate, info]);
  useEffect(() => {
    if (!located) return;
    const cards = Array.from(
      document.querySelectorAll<HTMLElement>("[data-effect-id]"),
    );
    const target = cards.find((x) => x.dataset.effectId === located);
    if (target && typeof target.scrollIntoView === "function")
      target.scrollIntoView({ block: "center" });
    const timer = window.setTimeout(() => setLocated(""), 6000);
    return () => window.clearTimeout(timer);
  }, [located, info]);
  useEffect(() => {
    if (!pendingLocate) return;
    // 刷新后仍未找到可处理的纠错卡片时退回纠错列表位置。
    const timer = window.setTimeout(() => {
      const cards = Array.from(
        document.querySelectorAll<HTMLElement>("[data-effect-id]"),
      );
      if (!cards.some((x) => x.dataset.effectId === pendingLocate))
        cards[0]?.scrollIntoView({ block: "start" });
      setPendingLocate("");
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [pendingLocate, info]);
  if (page !== "impact") return null;
  if (!info)
    return (
      <>
        {pageFocus === "reuse" && (
          <StatCatalog
            kind="reuse"
            home={home}
            filters={filters}
            read={read}
            openClaim={openClaim}
            navTo={navTo}
          />
        )}
        {loading ? (
          <section className="sheet">
            <SkeletonList rows={4} />
          </section>
        ) : null}
      </>
    );
  const q = kw.trim().toLowerCase();
  const filteredRows = q
    ? info.rows.filter((x) =>
        [
          x.claim,
          x.product,
          x.release,
          x.status,
          label(x.status),
          x.outcome,
          label(x.outcome),
          ...x.artifacts.flatMap((a) => [
            a.artifact,
            a.version,
            `${a.artifact}@${a.version}`,
            `编号 ${a.artifact} · 版本 ${a.version}`,
          ]),
        ]
          .join(" ")
          .toLowerCase()
          .includes(q),
      )
    : info.rows;
  const pageSize = 20;
  const pageSlice = filteredRows.slice(
    (listPage - 1) * pageSize,
    listPage * pageSize,
  );
  if (page === "impact" && info)
    return (
      <>
        {pageFocus === "reuse" && (
          <StatCatalog
            kind="reuse"
            home={home}
            filters={filters}
            read={read}
            openClaim={openClaim}
            navTo={navTo}
          />
        )}
        <section className="sheet stats">
          {[
            ["issued", "已发放"],
            ["cited", "已引用"],
            ["bound", "已关联"],
            ["reused", "合格复用"],
          ].map(([k, title]) => (
            <div key={k}>
              <small>{title}</small>
              <h1>{info.current[k]}</h1>
            </div>
          ))}
        </section>
        {info.contested?.length > 0 && (
          <p className="warn">
            历史独立核验 {info.historicalVerified} 个任务，目前有{" "}
            {info.contested.length} 次取用涉及争议，已从合格复用中排除。
          </p>
        )}
        {info.effects.length > 0 && (
          <p>仅追踪已登记的任务和交付物。通知送达后，仍需核对更正结果。</p>
        )}
        {info.effects.map((x) => (
          <section
            key={x.id}
            className={"sheet pad" + (located === x.id ? " dcLocated" : "")}
            data-effect-id={x.id}
          >
            <State v={x.action} />
            <h3>
              {["fixed", "unneeded"].includes(x.action)
                ? "更正已处理"
                : "引用需要核对"}
            </h3>
            {x.delivery && (
              <small>
                {label(x.delivery)} · 期限 {date(x.due)}
              </small>
            )}
            {x.redacted ? (
              <p>请联系责任岗位复核。</p>
            ) : x.ambiguousTarget ? (
              <p className="warn">
                历史目标「{x.target}
                」对应多个对象，请核对原回执。各对象的更正进度单独记录。
              </p>
            ) : x.targetDetails?.kind === "artifact" ? (
              <p>
                交付物编号 <bdi>{x.targetDetails.artifact}</bdi>
                <br />
                版本 <bdi>{x.targetDetails.version}</bdi>
              </p>
            ) : x.targetDetails?.kind === "task" ? (
              <p>
                任务 <bdi>{x.targetDetails.task}</bdi>
              </p>
            ) : (
              <p>{x.target || "请联系责任岗位复核。"}</p>
            )}
            {!x.redacted && x.proof && (
              <p>
                修正依据 <bdi>{x.proof}</bdi>
              </p>
            )}
            {!x.redacted && !["fixed", "unneeded"].includes(x.action) && (
              <button
                onClick={() =>
                  form(
                    "处理更正",
                    "acknowledge",
                    [
                      pick("action", "处理结果", [
                        ["seen", "确认收到"],
                        ["fixed", "已修正"],
                        ["unneeded", "无需修改"],
                        ["reassign", "改派"],
                      ]),
                      reason,
                      f("proof", "修正依据", undefined, true),
                      pick(
                        "assignee",
                        "改派给",
                        personOptions,
                        undefined,
                        true,
                      ),
                    ],
                    { id: x.id },
                  )
                }
              >
                处理更正
              </button>
            )}
          </section>
        ))}
        <DeliveryCheckPanel
          home={home}
          read={read}
          openClaim={openClaim}
          copyText={copyText}
          onLocateCorrection={locateCorrection}
        />
        <section className="sheet">
          <header>
            <h2>
              发放记录 <em>{filteredRows.length}</em>
            </h2>
            <div className="line">
              <input
                type="search"
                className="inline-search"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
                aria-label="筛选发放记录"
                placeholder="搜编号、版本或交付物…"
              />
              <small>按任务去重统计</small>
            </div>
          </header>
          {pageSlice.map((x) => (
            <article key={x.id}>
              {info.contested?.includes(x.id) && <strong>争议待核实</strong>}
              <div className="line">
                <State v={x.status} />
                <b>
                  {spaceName(home, x.product)} · {x.release}
                </b>
                <small>{date(x.at)}</small>
              </div>
              <details>
                <summary>完整版本编号</summary>
                <code>{x.claim}</code>
              </details>
              <small>
                {x.cited ? "已引用" : "未登记引用"} · {label(x.outcome)}
                {x.outcome === "success" &&
                  (x.rejected
                    ? " · 验收未通过"
                    : x.verified
                      ? " · 验收通过"
                      : " · 待验收")}
                {x.artifacts.length > 0 &&
                  " · " +
                    x.artifacts
                      .map((o) => "编号 " + o.artifact + " · 版本 " + o.version)
                      .join(" / ")}
              </small>
              {!!x.reviewHistory?.length && (
                <details>
                  <summary>历次验收</summary>
                  {x.reviewHistory.map((record, index) => (
                    <p key={index}>
                      第 {record.revision} 版 ·{" "}
                      {record.verified ? "通过" : "未通过"} ·{" "}
                      {record.artifacts
                        .map(
                          (a) => "编号 " + a.artifact + " · 版本 " + a.version,
                        )
                        .join(" / ")}{" "}
                      · {record.resultReason}
                    </p>
                  ))}
                </details>
              )}
              <div className="actions">
                <button
                  onClick={() => {
                    const parsed = parseClaimId(x.claim);
                    openClaim(parsed.series, parsed.rev);
                  }}
                >
                  打开固化版
                </button>
                <button
                  onClick={() =>
                    doIt(async () =>
                      setView(
                        await read("impact_graph", {
                          id: x.claim,
                          direction: "both",
                        }),
                      ),
                    )
                  }
                >
                  查看影响图
                </button>
                <button
                  onClick={() =>
                    form(
                      "记录采用结果",
                      "report_outcome",
                      [
                        pick(
                          "outcome",
                          "结果",
                          [
                            "unused",
                            "pending",
                            ...(x.status === "contract_conflict"
                              ? []
                              : ["success"]),
                            "failed",
                            "na",
                            "counter",
                          ].map((k) => [k, label(k)] as [string, string]),
                        ),
                        reason,
                        f("proof", "验收依据", undefined, true),
                      ],
                      { id: x.id, task: x.task },
                    )
                  }
                >
                  记录结果
                </button>
                {x.status === "ok" && (
                  <button
                    onClick={() =>
                      form(
                        "关联交付物",
                        "bind_artifact",
                        [
                          f("artifact", "报告编号或 HTTPS 链接"),
                          f("version", "版本", "v1"),
                        ],
                        { id: x.id, task: x.task },
                      )
                    }
                  >
                    关联交付物
                  </button>
                )}
                <button onClick={() => challenge(x.claim)}>提出反例</button>
              </div>
            </article>
          ))}
          {!filteredRows.length && (
            <Empty text={kw ? "未找到匹配的发放记录" : "尚未取用经验"} />
          )}
          <Pagination
            total={filteredRows.length}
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
  return null;
}
