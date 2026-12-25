import { spaceName, topicName, sourceName } from "./presentation.tsx";
import { useState } from "react";
import type { Responses } from "../../packages/contracts/responses.ts";
import { defaults } from "../../packages/contracts/governance.ts";
import {
  VERIFY_DOMAINS,
  GOVERNANCE_STATUS_LABELS,
} from "../../packages/contracts/status-labels.ts";
import { date, Empty, split, localDateTimeInputValue } from "./shared.tsx";
import { f, memo, pick, multi, yes, adv, type Field } from "./forms.tsx";
import type { Desk } from "./main.tsx";
export type ReviewData = {
  task: string;
  pref: Responses["review_preferences"];
  audit: Responses["review_audit"];
  metrics: Responses["review_metrics"];
  offers: Responses["review_offers"];
  limited: Responses["limited_search"];
};
const domains: [string, string][] = VERIFY_DOMAINS.map(([k, v]) => [k, v]);
const names: Record<string, string> = {
  ...Object.fromEntries(domains),
  ...GOVERNANCE_STATUS_LABELS,
};
const verdicts: [string, string][] = [
  "support",
  "partial",
  "refute",
  "unknown",
].map((x) => [x, names[x]]);
const num = (k: string, l: string, v: number): Field => ({
  ...f(k, l, v),
  type: "number",
});
const flag = (k: string, l: string, v: boolean): Field => ({
  ...yes(k, l),
  value: v,
});
const until: Field = { key: "until", type: "date", label: "截止日期" };
const why = memo("reason", "处理依据");
export function VerificationPage({
  home,
  task,
  t,
  reviewData,
  form,
  read,
  doIt,
  doWrite,
  refresh,
  personOptions,
  navTo,
  toast,
  newTask,
}: Pick<
  Desk,
  | "home"
  | "task"
  | "t"
  | "reviewData"
  | "form"
  | "read"
  | "doIt"
  | "doWrite"
  | "refresh"
  | "personOptions"
  | "navTo"
  | "toast"
  | "newTask"
>) {
  const [tab, show] = useState(0),
    [filter, choose] = useState("待核验");
  if (!t) return <button onClick={newTask}>新建工作任务</button>;
  if (!reviewData || reviewData.task !== task) return null;
  const { pref, offers, limited, audit, metrics } = reviewData;
  const setup = () => {
    let cached: Record<string, any> = {};
    try {
      cached = JSON.parse(
        localStorage.getItem("wb_pref_verify_" + home.user.id) || "{}",
      );
    } catch {}
    const hasServer = Boolean(pref.configured);
    const serverUntil = Number(pref.until);
    const defaultUntil = localDateTimeInputValue(
      Number.isFinite(serverUntil) && serverUntil > 0
        ? new Date(serverUntil)
        : new Date(Date.now() + 7 * 86400000),
    );
    form(
      "个人核验设置",
      "review_participation",
      [
        flag(
          "enabled",
          "由本人主动参加",
          hasServer ? pref.enabled : Boolean(cached.enabled ?? pref.enabled),
        ),
        multi(
          "domains",
          "参与范围",
          domains,
          true,
          hasServer ? pref.domains : cached.domains || ["general"],
        ),
        f("agent", "被委托的客户端", pref.agent ?? cached.agent, true),
        f("model", "模型或人工环境", pref.model || cached.model || "人工"),
        f(
          "tools",
          "可用工具，逗号分隔",
          pref.tools?.length ? pref.tools.join("，") : cached.tools?.join("，"),
          true,
        ),
        num("daily", "每日领单上限", pref.daily ?? cached.daily ?? 4),
        num(
          "concurrent",
          "同时领单上限",
          pref.concurrent ?? cached.concurrent ?? 1,
        ),
        { ...until, value: defaultUntil },
      ],
      { task },
      (d) => {
        const next = { ...d, tools: split(d.tools || "") };
        try {
          localStorage.setItem(
            "wb_pref_verify_" + home.user.id,
            JSON.stringify(next),
          );
        } catch {}
        return next;
      },
      undefined,
      "未配置的新任务默认沿用上次核验范围与额度。",
    );
  };
  const act = (op: string, body: Record<string, unknown>) =>
    doWrite(async (api) => {
      const r = await api(op, { task, ...body });
      toast(r.state === "queued" ? "作业等待配额" : "已登记核验操作");
      await refresh();
    });
  const decide = (id: string, action: string) =>
    form(
      "记录独立决定",
      "decide_review",
      [
        pick(
          "verdict",
          "决定",
          action === "initial"
            ? verdicts
            : [
                ...verdicts,
                ["both", "保留并行口径"],
                ["supplement", "重新取证"],
                ["defer", "暂时未决"],
                ["act", "记录业务行动"],
              ],
        ),
        ...(action === "escalate" ? [memo("impact", "实际待决事项")] : []),
        why,
      ],
      { task, id, action },
    );
  const submit = (id: string) =>
    doIt(async () => {
      const x = await read("review_packet", { task, id });
      form(
        "封存独立意见",
        "submit_opinion",
        [
          pick("verdict", "核验结果", verdicts),
          multi("checks", "已检查", [
            ["source", "来源存在"],
            ["scope", "适用范围"],
            ["support", "材料支持"],
            ["counter", "相反证据"],
          ]),
          multi(
            "refs",
            "共同原件",
            x.evidence.map((e) => [
              e.id,
              sourceName(e),
            ]),
          ),
          f("extra", "新增证据编号", undefined, true),
          memo("method", "复核方法"),
          memo("scope", "可确认范围"),
          memo("counter", "反例"),
          memo("unknown", "未知项"),
          memo("advice", "具体建议"),
        ],
        { task, id },
        (d) => {
          const { extra, refs, ...fields } = d;
          return {
            ...fields,
            refs: [...(refs as string[]), ...(split(extra || "") || [])],
          };
        },
        undefined,
        [
          x.statement,
          ...x.checks,
          ...x.evidence.map(
            (e) =>
              sourceName(e) +
              " " +
              (e.body || "请在获准原系统独立复算"),
          ),
        ]
          .filter(Boolean)
          .join("　"),
      );
    });
  const config = (domain: string) =>
    form(
      "审核策略",
      "configure_review",
      [
        pick("mode", "审核方式", [
          ["off", "关闭"],
          ["shadow", "影子审核"],
          ["assist", "辅助核实"],
        ]),
        num("ttl", "本轮有效分钟", defaults.ttl),
        num("lease", "单次领取分钟", defaults.lease),
        num("slots", "每项并发方向", 1),
        num("daily", "每日检查上限", 10),
        num("sample", "抽检百分比", 10),
        flag("accepting", "允许领单", true),
        flag("executing", "允许登记检查", true),
        flag("notify", "普通提醒", true),
        why,
        adv(pick("owner", "待决事项负责人", personOptions, undefined, true)),
        adv(pick("deputy", "限期代理", personOptions, undefined, true)),
        adv({ ...until, optional: true }),
      ],
      { ...defaults, domain, task },
      (d) => d,
      undefined,
      "只在当前产品、版本和分组生效。策略更新后需重开核验。",
      undefined,
      "负责人与限期代理",
    );
  return (
    <div className="tea">
      {t.workState && (
        <div
          className="warn"
          role="status"
          data-testid="verify-ended-task-notice"
          style={{ marginBottom: 10 }}
        >
          当前任务{t.workState === "cancelled" ? "已取消" : "已结束"}
          ：不再发放新的独立核验邀请，偏好与历史记录仍可查看。可在右上角「当前任务」切换为进行中的任务。
        </div>
      )}
      <section className="sheet tea-intro">
        <div className="teaIntroMain">
          <div className="teaTitleRow">
            <h2>复验任务</h2>
            <span className="chip teaScopeChip">
              {spaceName(home, t.product)} · {t.release}
            </span>
          </div>
          <p>
            先核对原件，再封存独立意见（对已有经验做交叉复验，新经验入库审核请去「经验审核」）。
          </p>
        </div>
        <button
          type="button"
          className="teaIntroBtn"
          onClick={setup}
        >
          {pref.enabled ? "管理参与范围" : "选择参与范围"}
        </button>
      </section>
      <div className="tea-tabs" role="group" aria-label="复验任务分类">
        {[
          "我的核验",
          "限定验证",
          ...(pref.canAudit ? ["审核与抽检"] : []),
          "策略",
        ].map((x, i) => (
          <button
            key={x}
            type="button"
            aria-pressed={tab === i}
            onClick={() => show(i)}
          >
            {x}
          </button>
        ))}
      </div>
      {tab === 0 && (
        <>
          {!pref.enabled && (
            <section className="sheet pad">
              <h3>尚未参与审核</h3>
              <p>
                可单独选择领域、截止时间和领单上限。关闭参与不会影响已提交的正式知识。
              </p>
            </section>
          )}
          {pref.assignments.map((x) => (
            <section className="sheet pad" key={x.id}>
              <h3>{x.impact}</h3>
              <p>
                {x.reason}　截止 {date(x.deadline)}
              </p>
              <button onClick={() => decide(x.id, "decision")}>
                记录业务决定
              </button>
            </section>
          ))}
          {offers.map((x) => (
            <section className="sheet pad" key={x.id}>
              <small>
                {x.reason} · 第 {x.round} 轮　截止 {date(x.until || x.deadline)}
              </small>
              <h3>{topicName(x.title)}</h3>
              <dl className="kv">
                {!!x.sources?.length && (
                  <>
                    <dt>核对来源</dt>
                    <dd>{x.sources.map((value: string) => {
                      const [source, ...parts] = value.split(" · ");
                      return sourceName({source, locator:parts.join(" · ")});
                    }).join(" / ")}</dd>
                  </>
                )}
                {x.scope && (
                  <>
                    <dt>适用范围</dt>
                    <dd>{x.scope}</dd>
                  </>
                )}
                <dt>检查要点</dt>
                <dd>
                  {x.checks.join(" · ")} · 占用 {x.estimated} 个名额
                </dd>
              </dl>
              <div className="actions">
                {!x.taken ? (
                  <button
                    onClick={() =>
                      form(
                        "认领核验方向",
                        "take_review",
                        [
                          pick("direction", "方向", [
                            "复现",
                            "寻找反例",
                            "核对来源",
                            "复算",
                          ]),
                          why,
                        ],
                        { task, id: x.id, action: "take" },
                      )
                    }
                  >
                    认领
                  </button>
                ) : (
                  <>
                    <button onClick={() => submit(x.id)} className="primary">
                      查看原件与填写意见
                    </button>
                    {x.domain !== "general" && (
                      <button
                        onClick={() =>
                          act("request_check", {
                            id: x.id,
                            resource:
                              x.domain === "repair"
                                ? "build-pair"
                                : "snapshot-pair",
                          })
                        }
                      >
                        登记固定检查
                      </button>
                    )}
                    <button
                      onClick={() =>
                        form(
                          "续期或弃权",
                          "take_review",
                          [
                            pick("action", "处理方式", [
                              ["abstain", "弃权"],
                              ["extend", "续期一次"],
                            ]),
                            why,
                          ],
                          { task, id: x.id, direction: "复现" },
                        )
                      }
                    >
                      退出或续期
                    </button>
                  </>
                )}
              </div>
            </section>
          ))}
          {pref.enabled && !offers.length && (
            <Empty text="当前没有可领取的核验单" />
          )}
        </>
      )}
      {tab === 1 && (
        <>
          <section className="sheet pad">
            <h3>仅限本任务验证，未经正式签认</h3>
            <p>限定记录只能关联草稿。发布前必须移除依赖或重新取用正式版本。</p>
          </section>
          {limited.map((x) => (
            <section className="sheet pad" key={x.id}>
              <p>{x.fact}</p>
              <small>有效至 {date(x.expires_at)}</small>
              <button
                onClick={() =>
                  act("limited_use", { id: x.id, purpose: "verify" })
                }
              >
                登记验证用途
              </button>
            </section>
          ))}
          {pref.uses.map((u) => (
            <section className="sheet pad" key={u.id}>
              <small>
                {u.valid ? "验证范围内可用" : "已暂停，需核对关联草稿"} ·{" "}
                {names[u.state]}
              </small>
              <p>
                {u.artifacts
                  .map((k) => k.artifact + " · " + k.version)
                  .join("、") || "尚未绑定草稿"}
              </p>
              {u.state === "used" && (
                <div className="actions">
                  {u.valid && (
                    <button
                      onClick={() =>
                        form(
                          "关联验证草稿",
                          "bind_limited",
                          [f("artifact", "草稿编号"), f("version", "草稿版本")],
                          { task, id: u.id, purpose: "verify" },
                        )
                      }
                    >
                      关联草稿
                    </button>
                  )}
                  <button
                    onClick={() =>
                      form(
                        "核对后续影响",
                        "close_limited",
                        [
                          pick("action", "处理方式", [
                            ["removed", "移除依赖"],
                            ["corrected", "完成修订"],
                            ["unused", "未采用"],
                          ]),
                          f("proof", "核对凭据"),
                          why,
                        ],
                        { task, id: u.id },
                      )
                    }
                  >
                    处理影响
                  </button>
                </div>
              )}
            </section>
          ))}
        </>
      )}
      {pref.canAudit && tab === 2 && (
        <>
          <section className="sheet pad">
            {metrics.map((m) => (
              <p key={m.domain}>
                {names[m.domain]}　待核 {m.pending}　未领 {m.unassigned}　分歧{" "}
                {m.disagreements} / {m.paired}　重开 {m.reopened}　作业 {m.jobs}
              </p>
            ))}
            <div className="actions">
              {["待核验", "待补证", "分歧", "抽检", "全部"].map((k) => (
                <button
                  key={k}
                  className={filter === k ? "primary" : ""}
                  onClick={() => choose(k)}
                >
                  {k}
                </button>
              ))}
              <button onClick={() => navTo("review")}>查看人工复核</button>
            </div>
          </section>
          {audit
            .filter(
              (x) =>
                filter === "全部" ||
                (filter === "待核验"
                  ? x.active
                  : filter === "分歧"
                    ? x.conflict
                    : filter === "抽检"
                      ? x.sample
                      : ["disputed", "unresolved"].includes(x.state)),
            )
            .map((x) => (
              <section className="sheet pad" key={x.id}>
                <small>
                  {topicName(x.title)} · 第 {x.round} 轮 · {names[x.state] || "待核对"}
                </small>
                <h3>{x.sentence}</h3>
                <p>
                  {x.refs
                    .map(
                      (k: { source: string; locator: string }) =>
                        sourceName(k),
                    )
                    .join("　")}
                </p>
                {x.opinions.map((y) => (
                  <p key={y.id}>
                    {names[y.verdict]} · {y.method}　{y.scope}　{y.unknown}　
                    {y.advice}
                  </p>
                ))}
                <div className="actions">
                  {!x.initial && (
                    <button onClick={() => decide(x.id, "initial")}>
                      封存人工初判
                    </button>
                  )}
                  {x.conflict && (
                    <button onClick={() => decide(x.id, "arbitrate")}>
                      仲裁
                    </button>
                  )}
                  <button onClick={() => decide(x.id, "escalate")}>
                    提请负责人
                  </button>
                  <button
                    onClick={() =>
                      form(
                        "补证并开启新一轮",
                        "open_review",
                        [
                          f("extra", "新增证据编号，逗号分隔", undefined, true),
                          why,
                        ],
                        { task, id: x.claim, domain: x.domain, restart: true },
                        (d) => ({
                          reason: d.reason,
                          refs: split(d.extra || ""),
                        }),
                      )
                    }
                  >
                    补证
                  </button>
                </div>
              </section>
            ))}
        </>
      )}
      {tab === (pref.canAudit ? 3 : 2) &&
        pref.policy.map((r) => (
          <section className="sheet pad" key={r.domain}>
            <div className="line">
              <b>{names[r.domain]}</b>
              <small>
                {r.state === "frozen" ? "暂停中" : names[r.mode]}　策略版本{" "}
                {r.epoch}
              </small>
            </div>
            {pref.canManage && (
              <div className="actions">
                <button onClick={() => config(r.domain)}>配置策略</button>
                {!!r.epoch && (
                  <button
                    onClick={() =>
                      form(
                        "处理异常",
                        "incident_review",
                        [
                          why,
                          ...(r.state === "frozen"
                            ? [f("proof", "复验证据编号")]
                            : []),
                        ],
                        {
                          task,
                          domain: r.domain,
                          action: r.state === "frozen" ? "replay" : "freeze",
                        },
                      )
                    }
                  >
                    {r.state === "frozen" ? "登记复验" : "紧急冻结"}
                  </button>
                )}
              </div>
            )}
          </section>
        ))}
    </div>
  );
}
