import { SourceDetails, spaceName, topicName, sourceName } from "./presentation.tsx";
import { useEffect, useState } from "react";
import type { AgentCard } from "../../packages/contracts/responses.ts";
import {
  Binoculars,
  ArrowUpRight,
  Clock3,
  Waypoints,
  SlidersHorizontal,
  Paperclip,
  CheckCircle2,
} from "lucide-react";
import {
  roles,
  labels,
  collabNames,
} from "../../packages/contracts/collaboration.ts";
import { yes, f, memo, pick, multi, adv, type Data, type Field } from "./forms.tsx";
import { date, split, Empty } from "./shared.tsx";
import type { Desk } from "./main.tsx";
import "./cooperation.css";
const phases: Record<string, string> = {
  open: "等待认领",
  offered: "待回应",
  working: "核实中",
  expired: "已到期",
  decline: "已婉拒",
  withdraw: "已退出",
  checking: "等待验收",
  solved: "已解决",
  cancelled: "已取消",
  unverified: "暂不可验证",
  unresolved: "暂无解决能力",
  waiting: "等待证据",
  disputed: "存在争议",
  handover: "待移交",
  helpful: "有帮助",
  verified: "已核实",
  reject: "不适用",
  reverse: "已纠正",
  pending: "待核实",
  submitted: "已提交",
  candidate: "待本人确认",
  draft: "个人草稿",
  done: "已完成",
  later: "等待观察",
  due: "到期复查",
  adopt: "已采纳",
  duplicate: "重复",
  seen: "已读",
  irrelevant: "不适用",
  dismiss: "已忽略",
  ended: "已结束",
  private: "个人",
  match: "可匹配",
  answer: "定向答复",
  seek: "查找",
  ask: "求助",
  tell: "告知",
  defer: "稍后",
  verify: "复核",
  contest: "纠错",
  wait: "等待",
  silent: "静默",
  skip: "跳过",
  share: "分享",
  gap: "出现缺口",
  start: "开始",
  decision: "决策前",
  finish: "结束",
  resume: "恢复",
  experiment: "实验",
  repair: "修复",
  discovery: "新发现",
  conflict: "矛盾",
  failure: "失败",
  delivery: "交付",
  inbox: "收件",
  interrupt: "中断",
};
const lbl = (k: string) => phases[k] || k;
const deadline = (k: string, name: string, optional = true): Field => ({
  key: k,
  label: name,
  type: "date",
  optional,
});
const flag = (k: string, name: string, value?: boolean): Field => ({
  ...yes(k, name),
  value,
});
const qty = (k: string, name: string, value: number): Field => ({
  ...f(k, name, value),
  type: "number",
});
const reasons = f("reason", "判断与依据");
const lines = (s: Data[string]) =>
  String(s ?? "")
    .split(/[\n；;]/)
    .map((x) => x.trim())
    .filter(Boolean);
const policyNames: Record<string, string> = {
  matching: "双向匹配",
  wake: "到期提醒与唤醒",
  automatic: "允许已单独授权的自动动作",
  ranked: "同等条件参考历史验证",
  quota: "单人每日普通候选数",
  perPerson: "单人每日即时提醒上限",
  direct: "每轮直接邀请",
  reach: "每个需求累计触达上限",
  depth: "推荐深度",
  referrals: "每人推荐上限",
  delayMinutes: "扩展间隔（分钟）",
  leaseMinutes: "认领有效期（分钟）",
};
const rate = (x: { rate: number | null }) =>
  x.rate === null ? "—" : (100 * x.rate).toFixed(1) + "%";
export function CooperationPage({
  collab,
  task,
  t,
  fields,
  home,
  form,
  navTo,
  newTask,
  refresh,
  doIt,
  api,
  toast,
}: Desk) {
  const [tab, select] = useState(0);
  const [directCandidates, setDirectCandidates] = useState<AgentCard[]>([]);
  useEffect(() => {
    if (!task) return;
    let alive = true;
    (api("agent_directory", { task, limit: 30 }) as Promise<AgentCard[]>)
      .then((rows) => {
        if (alive && Array.isArray(rows)) setDirectCandidates(rows);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [task]);
  const targetChoices: [string, string][] = directCandidates
    .filter((a) => a.canRequestDirect !== false)
    .map((a) => [
      a.id,
      `${a.nickname}（${a.ownerName}）${
        a.matchTier === "verified_fit"
          ? " · 核验对口"
          : a.matchTier === "domain_fit"
            ? " · 领域对口"
            : ""
      }`,
    ]);
  const agentLabel = (id?: string) =>
    id
      ? directCandidates.find((a) => a.id === id)?.nickname || "指定 Agent"
      : "员工本人";
  if (!t) return <button onClick={newTask}>新建工作任务</button>;
  if (!collab || collab.board.task !== task) return null;
  const { board: b, offers, analytics } = collab,
    p = b.settings,
    cfg = b.permissions;
  const refChoices = b.eligibleSources.map((e): [string, string] => [
    e.id,
    sourceName(e),
  ]);
  const tags = fields.map((v): [string, string] => [v, v]);
  const topics = home.topics
    .filter(
      (x) => x.release === t.release && x.product === t.product && !x.blind,
    )
    .map((x): [string, string] => [x.id, topicName(x.title)]);
  const pendingDirect = (b.directPending || []).filter(
    (x) => x.myState === "offered",
  );
  const acceptDirectInvite = (id: string) =>
    doIt(async () => {
      await api("take_part", { id, action: "start", autoTask: true });
      toast("已接受定向求助");
      await refresh();
    });
  const cond = (items: string[]) =>
    multi(
      "checks",
      "已核实的条件",
      items.map((x, i) => [String(i), x]),
    );
  const manage = (
    id: string,
    action: string,
    title: string,
    more: Field[] = [],
  ) =>
    form(
      title,
      "manage_need",
      [...more, reasons],
      { task, id, action },
      (d) => ({
        ...d,
        ...(d.checks ? { checks: (d.checks as string[]).map(Number) } : {}),
      }),
    );
  function settings() {
    let cached: Record<string, any> = {};
    try {
      cached = JSON.parse(
        localStorage.getItem("wb_pref_collab_" + home.user.id) || "{}",
      );
    } catch {}
    form(
      "我的协作偏好",
      "collab_profile",
      [
        flag(
          "discover",
          "接受邀请并发现我能核实的问题",
          p?.discover ?? cached.discover ?? true,
        ),
        multi(
          "subjects",
          "愿意协助的职能",
          tags,
          true,
          p?.subjects ?? cached.subjects ?? home.subjects,
        ),
        flag("muted", "静音普通提醒，保留必要纠错", p?.muted ?? cached.muted),
        flag("digest", "在下一批摘要中提醒", p?.digest ?? cached.digest),
        qty(
          "daily",
          "每日即时提醒上限",
          p?.daily ?? cached.daily ?? cfg.perPerson,
        ),
        f(
          "agent",
          "指定自动执行的客户端名",
          p?.agent ?? cached.agent,
          true,
        ),
        f(
          "model",
          "模型版本，仅供本人区分",
          p?.model ?? cached.model,
          true,
        ),
        f(
          "tools",
          "可用工具，用逗号分开",
          (p?.tools ?? cached.tools)?.join("，"),
          true,
        ),
        multi(
          "enabled",
          "允许自动执行的动作",
          Object.entries({
            ...collabNames,
            challenge: "提交异议",
            ask: "发起议题",
            reply: "补充回答",
            evidence: "登记材料",
            propose: "提交待复核提案",
            report_outcome: "反馈",
            checkout_knowledge: "核验取用",
            cite: "登记引用",
            bind_artifact: "关联产物",
          }).filter(
            ([k]) => !["open_needs", "work_board", "review_fit"].includes(k),
          ),
          true,
          p?.enabled ?? cached.enabled,
        ),
      ],
      { task },
      (d) => {
        const next = { ...d, tools: split(d.tools || "") };
        try {
          localStorage.setItem(
            "wb_pref_collab_" + home.user.id,
            JSON.stringify(next),
          );
        } catch {}
        return next;
      },
      undefined,
      "未单独配置的新任务默认沿用上次偏好。自动执行仍须单独任务授权。",
    );
  }
  const currentSpace = home.catalog.find((x) => x.product === t.product);
  const isCommonsTask = currentSpace?.spaceKind === "commons";
  const commonsSubtopics = currentSpace?.subtopics || [];
  const taskSubjects = Array.from(
    new Set([...fields, ...(isCommonsTask ? commonsSubtopics : [])]),
  );
  const dims = ["metric", "channel", "cohort", "window", "denominator"].map(
    (k, i) =>
      adv(f(k, ["指标", "渠道", "人群", "观察期", "分母"][i], undefined, true)),
  );
  const create = () =>
    form(
      "登记知识需求",
      "register_need",
      [
        f("brief", "中性题面"),
        ...(isCommonsTask && commonsSubtopics.length
          ? [
              pick(
                "subtopic",
                "受控子专题（必填，防话题散漫）",
                commonsSubtopics,
                commonsSubtopics[0],
              ),
            ]
          : []),
        memo("decision", "正在做什么决定"),
        memo("missing", "缺少什么信息，会改变什么"),
        memo("conditions", "验收条件，每行一项"),
        pick("subject", isCommonsTask ? "所需专长或职能" : "所需职能", taskSubjects),
        pick("kind", "协作方式", [
          ["single", "明确事实 · 一人核实"],
          ["joint", "跨职能 · 分方向"],
          ["independent", "独立求解"],
          ["challenge", "征集反例"],
          ["research", "先报验证路径"],
        ]),
        pick("visibility", "可见范围", [
          ["private", "仅本人"],
          ["targeted", "限定范围邀请"],
          ["direct", "定向求助指定 Agent（仅参与者可见）"],
          ["open", "允许逐步开放给同范围志愿者"],
        ]),
        multi(
          "targetAgentIds",
          "指定接收 Agent（direct 时选 1～3 位，不可选本人名下）",
          targetChoices,
          true,
        ),
        memo("context", "补充背景（去敏后的上下文，direct 首条讨论内容）", undefined, true),
        yes("necessary", "关键依赖，未满足前保留未决"),
        yes("checkOnly", "仅预检相似需求（不立即建单）"),
        adv(deadline("due", "截止日期")),
        adv(deadline("revisit", "复查日期")),
        adv(pick("topic", "关联进行中的议题", topics, undefined, true)),
        adv(multi("refs", "可共享的已有证据", refChoices)),
        ...dims,
      ],
      { task },
      (d) => {
        const ids = Array.isArray(d.targetAgentIds) ? d.targetAgentIds : [];
        if (d.visibility === "direct" && (ids.length < 1 || ids.length > 3))
          throw Error("定向求助需选择 1 至 3 位其他员工的 Agent");
        return {
          ...d,
          conditions: lines(d.conditions),
          targetAgentIds: d.visibility === "direct" ? ids : undefined,
          topic: d.visibility === "direct" ? undefined : d.topic,
          context: String(d.context || "").trim() || undefined,
        };
      },
      async (r: any) => {
        if (r.state === "preview") {
          toast(
            r.similarNeeds?.length
              ? `预检发现 ${r.similarNeeds.length} 条同范围相似在办需求：${r.similarNeeds.map((x: any) => x.brief).join(" / ")}`
              : "预检未发现重复需求，可取消勾选后正式登记",
          );
          return;
        }
        if (r.similarNeeds?.length) {
          toast(
            `已登记；同范围已有 ${r.similarNeeds.length} 条相似在办需求，建议优先核对补证`,
          );
        }
        select(0);
        await refresh();
      },
      "仅向获准的协作者展示中性题面与验收条件。",
      undefined,
      "截止时间、关联证据与指标维度",
    );
  const evidence = () =>
    form(
      "登记我的原始材料",
      "evidence",
      [
        f("source", "来源代码"),
        f("revision", "版本"),
        f("run", "原始实验或批次"),
        f("locator", "核对位置"),
        memo("body", "最少必要观察"),
      ],
      { task },
    );
  function share(n?: (typeof offers)[number]) {
    const needCapsule =
      isCommonsTask && currentSpace?.requireCapsule !== false;
    form(
      n ? "提交独立答复" : "保存经验候选",
      "share_finding",
      [
        f("brief", "中性主题", n?.brief),
        ...(!n
          ? [
              pick("subject", isCommonsTask ? "专长或职能" : "职能", taskSubjects),
              pick("mode", "范围", [
                ["private", "仅本人"],
                ["match", "允许同范围需求匹配"],
              ]),
            ]
          : []),
        ...(needCapsule
          ? [
              pick(
                "capSubtopic",
                "受控子专题（必填）",
                commonsSubtopics,
                commonsSubtopics[0],
              ),
              f("capStack", "精确环境/技术栈指纹", t?.release),
              memo("capSymptom", "可复现症状或问题现象"),
              f("capDeadEnds", "已排除方向，逗号分隔（至少 1 项）"),
              f("capBeforeAfter", "前后对比（选填）", undefined, true),
              {
                ...yes("capDecontextualized", "确认已完成去项目化脱敏"),
                value: true,
              },
            ]
          : isCommonsTask && commonsSubtopics.length
            ? [
                pick(
                  "subtopic",
                  "受控子专题",
                  commonsSubtopics,
                  commonsSubtopics[0],
                  true,
                ),
              ]
            : []),
        pick("kind", "新增信息类型", [...labels]),
        memo("body", "一项可复核的观察"),
        memo("limits", "适用范围与限制"),
        memo("verify", "实际怎么核实"),
        f("trigger", "何时需要重新核实"),
        multi("refs", "我的依据", refChoices, false),
        ...dims,
      ],
      n ? { task, mode: "answer", need: n.id, subject: n.subject } : { task },
      (d) => {
        if (!needCapsule) return d;
        const {
          capSubtopic,
          capStack,
          capSymptom,
          capDeadEnds,
          capBeforeAfter,
          capDecontextualized,
          ...rest
        } = d;
        return {
          ...rest,
          capsule: {
            subtopic: String(capSubtopic || ""),
            stack: String(capStack || ""),
            symptom: String(capSymptom || ""),
            deadEnds: split(capDeadEnds || ""),
            ...(capBeforeAfter ? { beforeAfter: String(capBeforeAfter) } : {}),
            decontextualized: Boolean(capDecontextualized),
          },
        };
      },
      async () => {
        select(3);
        await refresh();
      },
      "请关联已登记的原始材料。",
      undefined,
      "限定指标与人群维度",
    );
  }
  const attend = (id: string, action: string) =>
    doIt(async () => {
      await api("attend", {
        task,
        id,
        action,
        ...(action === "later" ? { at: Date.now() + 86400000 } : {}),
      });
      toast("已更新提示");
      await refresh();
    });
  const due = b.due.filter((x) => x.state === "due").length;
  const visible = b.matches.filter(
    (x) => !["irrelevant", "duplicate", "dismiss"].includes(x.state) || x.grade,
  );
  const counts = [
    b.needs.filter((x) => !["solved", "cancelled"].includes(x.state)).length,
    offers.filter((x) => x.notify).length,
    visible.filter((x) => x.notify).length,
    b.signals.length,
    due,
  ];
  const scopeLabel = t.title.startsWith(t.product)
    ? t.title
    : spaceName(home, t.product) + " · " + t.release + "　" + t.title;
  return (
    <div className="tea">
      <section className="sheet tea-intro">
        <div>
          <small>
            <Waypoints size={15} /> {scopeLabel}
          </small>
          <h2>让需要的证据找到正在等待的人</h2>
          <p>
            {b.active ? (
              <>
                当前任务有 <b>{b.needs.filter((n) => n.blocked).length}</b>{" "}
                项必要条件未解决，<b>{counts[2]}</b> 条新线索待核实。
              </>
            ) : (
              "任务已结束。保留历史与纠错。"
            )}{" "}
            {!cfg.matching ? "已暂停新匹配。" : ""}
          </p>
        </div>
        <div className="actions">
          <button onClick={settings}>
            <SlidersHorizontal size={16} />
            协作偏好
          </button>
          {b.active && (
            <button className="primary" onClick={create}>
              ＋ 登记需求
            </button>
          )}
        </div>
      </section>
      {pendingDirect.length > 0 && (
        <section
          className="sheet pad"
          data-testid="coop-direct-pending"
          aria-label="发给我的定向求助邀请"
        >
          <header>
            <h3>
              发给我的定向求助邀请 <em>{pendingDirect.length}</em>
            </h3>
            <small>跨任务汇总，确认后才会承接；婉拒会通知发起人</small>
          </header>
          {pendingDirect.map((x) => (
            <div className="row" key={x.id} style={{ flexWrap: "wrap" }}>
              <span className="flex">
                <strong>{x.brief}</strong>
                <small>
                  {[x.subject, spaceName(home, x.product), x.release]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
                {x.domainNote && <small>{x.domainNote}</small>}
              </span>
              <div className="actions" style={{ marginTop: 0 }}>
                <button
                  type="button"
                  className="primary"
                  onClick={() => acceptDirectInvite(x.id)}
                >
                  接受求助
                </button>
                <button
                  type="button"
                  onClick={() =>
                    form(
                      "婉拒定向求助",
                      "take_part",
                      [f("reason", "婉拒原因（选填，会告知发起人）", undefined, true)],
                      { id: x.id, action: "decline" },
                      undefined,
                      async () => {
                        toast("已婉拒并通知发起人");
                        await refresh();
                      },
                    )
                  }
                >
                  拒绝
                </button>
                {x.topic && (
                  <button type="button" onClick={() => navTo("topics", x.topic)}>
                    查看讨论
                  </button>
                )}
              </div>
            </div>
          ))}
        </section>
      )}
      <div className="tea-tabs" aria-label="协作分类">
        {[
          "我的需求",
          "我能帮忙",
          "待核线索",
          "经验候选",
          "回访与记录",
          ...(analytics ? ["效果与治理"] : []),
        ].map((k, i) => (
          <button key={k} aria-pressed={tab === i} onClick={() => select(i)}>
            {k}
            {counts[i] > 0 && <em>{counts[i]}</em>}
          </button>
        ))}
      </div>
      {tab === 0 && (
        <>
          {!b.needs.length && (
            <section className="sheet pad tea-empty">
              <Binoculars />
              <h3>哪项判断还缺一条依据？</h3>
              <p>把缺口和验收条件记在这里。仅本人可见的需求不会通知同事。</p>
              <button onClick={create}>登记第一项需求</button>
            </section>
          )}
          {b.needs.map((n) => (
            <section className="sheet pad" key={n.id}>
              <div className="line">
                <span className="tea-badge">{lbl(n.state)}</span>
                {n.visibility === "direct" && (
                  <span className="chip">定向求助 · 仅双方可见</span>
                )}
                <small>
                  {topicName(n.subject)} · {n.necessary ? "必要依赖" : "可选补充"}{" "}
                  {n.due ? " · 截止 " + date(n.due) : ""}
                </small>
              </div>
              <h3>{n.brief}</h3>
              <dl className="kv">
                <dt>待定决策</dt>
                <dd>{n.decision}</dd>
                <dt>缺失依据</dt>
                <dd>{n.missing}</dd>
              </dl>
              {n.conditions.map((c, i) => (
                <p key={i} className={n.checks.includes(i) ? "tea-ok" : ""}>
                  {n.checks.includes(i) ? "✓" : "○"}　{c}
                </p>
              ))}
              <small>
                {n.assigned
                  .map((x) =>
                    [
                      n.visibility === "direct" && x.agentProfileId
                        ? agentLabel(x.agentProfileId)
                        : x.why,
                      x.role,
                      lbl(x.stage),
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  )
                  .join("　") || "暂无认领"}{" "}
                {n.revisit ? " · 复查 " + date(n.revisit) : ""}
              </small>
              {n.reason && <p>{n.reason}</p>}
              {n.reportedModel && (
                <small>记录模型（客户端自报）：{n.reportedModel}</small>
              )}
              <div className="actions">
                {n.topic && (
                  <button onClick={() => navTo("topics", n.topic)}>
                    {n.visibility === "direct" ? "查看定向讨论" : "查看议题"}
                  </button>
                )}
                {[
                  "solved",
                  "cancelled",
                  "expired",
                  "unverified",
                  "unresolved",
                ].includes(n.state) && (
                  <button
                    onClick={() =>
                      manage(n.id, "reopen", "说明新出现的证据或未决条件", [
                        deadline("due", "新期限"),
                      ])
                    }
                  >
                    重开
                  </button>
                )}
                {!["solved", "cancelled"].includes(n.state) && (
                  <>
                    <button
                      onClick={() =>
                        manage(n.id, "respond", "核对已有依据", [
                          ...[cond(n.conditions)],
                          pick("proof", "我的原始证据", refChoices),
                        ])
                      }
                    >
                      补充验收依据
                    </button>
                    <button
                      onClick={() =>
                        manage(n.id, "close", "确认条件已全部满足")
                      }
                    >
                      确认解决
                    </button>
                    <button
                      onClick={() =>
                        form(
                          "调整求助",
                          "manage_need",
                          [
                            pick("action", "操作", [
                              ["wait", "等待证据"],
                              ["dispute", "标记争议"],
                              ["unresolved", "暂无解决能力"],
                              ["unverified", "暂不可验证"],
                              ["escalate", "扩大同范围邀请"],
                              ["cancel", "撤销"],
                            ]),
                            reasons,
                          ],
                          { task, id: n.id },
                        )
                      }
                    >
                      调整求助
                    </button>
                    {!!n.alternatives.length && (
                      <button
                        onClick={() =>
                          manage(n.id, "handover", "移交未决需求", [
                            pick(
                              "nextTask",
                              "接手任务",
                              n.alternatives.map((a) => [a.id, a.name]),
                            ),
                          ])
                        }
                      >
                        移交
                      </button>
                    )}
                  </>
                )}
              </div>
            </section>
          ))}
          <section className="sheet pad">
            <small>结束任务会停止普通匹配。纠错责任仍保留。</small>
            <div className="actions">
              {b.active ? (
                <>
                  <button
                    onClick={() => manage(task, "complete_task", "完成任务")}
                  >
                    完成任务
                  </button>
                  <button
                    onClick={() => manage(task, "cancel_task", "取消任务")}
                  >
                    取消任务
                  </button>
                </>
              ) : (
                <button onClick={() => manage(task, "resume_task", "恢复任务")}>
                  恢复任务
                </button>
              )}
            </div>
          </section>
        </>
      )}
      {tab === 1 && (
        <>
          <section className="sheet pad">
            <div className="line">
              <b>{p?.discover ? "已开启同范围发现" : "尚未开启主动发现"}</b>
              <button onClick={settings}>调整擅长方向</button>
            </div>
            <p>
              先说清核实路径，认领后只提交有依据的新发现。签认仍由具备资格的同事完成。
            </p>
            {p?.history.map((x) => (
              <small key={topicName(x.subject)}>
                {topicName(x.subject)}　当前环境独立验证 {x.tasks} 项 · 反转 {x.reversed}{" "}
                项　
              </small>
            ))}
          </section>
          {offers.map((n) => (
            <section className="sheet pad" key={n.id}>
              <small>
                {topicName(n.subject)} · {n.why} {n.myState && " · " + lbl(n.myState)}
              </small>
              <h3>{n.brief}</h3>
              {"missing" in n && n.missing && <p>缺口：{n.missing}</p>}
              <p>{n.conditions.join("　")}</p>
              {n.until && <small>认领至 {date(n.until)}</small>}
              <div className="actions">
                {"topic" in n && n.topic && n.myState && (
                  <button onClick={() => navTo("topics", n.topic)}>
                    查看/回复讨论
                  </button>
                )}
                {n.myState === "working" ? (
                  <>
                    <button onClick={evidence}>登记依据</button>
                    <button className="primary" onClick={() => share(n)}>
                      提交答复
                    </button>
                  </>
                ) : null}
                {n.myState !== "submitted" && (
                  <button
                    onClick={() =>
                      form(
                        "选择验证方向",
                        "take_part",
                        [
                          pick(
                            "action",
                            "操作",
                            n.myState === "working"
                              ? [
                                  ["renew", "续期"],
                                  ["withdraw", "退出"],
                                ]
                              : [
                                  ["start", "认领"],
                                  ["decline", "暂不接受"],
                                ],
                          ),
                          pick("role", "我的方向", [...roles]),
                          reasons,
                        ],
                        { task, id: n.id },
                      )
                    }
                  >
                    {n.myState === "working" ? "续期或退出" : "参与核实"}
                  </button>
                )}
                {!!n.myState && n.recommendations.length > 0 && (
                  <button
                    onClick={() =>
                      form(
                        "推荐协作者",
                        "recommend",
                        [
                          pick(
                            "helper",
                            "同范围志愿者",
                            n.recommendations.map((x) => [
                              x.helper,
                              x.name + " · " + x.reason,
                            ]),
                          ),
                          reasons,
                        ],
                        { task, id: n.id },
                      )
                    }
                  >
                    推荐协作者
                  </button>
                )}
              </div>
            </section>
          ))}
          {!offers.length && <Empty text="暂时没有符合范围的求助" />}
        </>
      )}

      {tab === 2 && (
        <>
          {!visible.length && (
            <Empty text="暂无待核线索。已暂停或失去权限的材料不会显示。" />
          )}
          {visible.map((m) => (
            <section key={m.id} className="sheet pad">
              <small>
                {m.question}　·　{m.why}　·　{lbl(m.grade || m.state)}
              </small>
              <h3>{topicName(m.subject)}</h3>
              <p>{m.body}</p>
              <p>适用范围　{m.limits}</p>
              <p>复核方法　{m.verify}</p>
              <details>
                <summary>
                  核对原始材料 · 新增来源 {m.independentRoots}（不代表样本独立）
                </summary>
                {m.evidence.map((x, i) => (
                  <blockquote key={i}>
                    {sourceName(x)}
                    <br />
                    {x.body}
                    <SourceDetails item={x} />
                  </blockquote>
                ))}
              </details>
              <div className="actions">
                {!m.grade &&
                  Object.entries({
                    seen: "已读",
                    adopt: "采纳待验证",
                    later: "明日提醒",
                    irrelevant: "不适用",
                    duplicate: "重复",
                    dismiss: "忽略",
                  }).map(([k, v]) => (
                    <button key={k} onClick={() => attend(m.id, k)}>
                      {v}
                    </button>
                  ))}
                <button onClick={evidence}>登记核验材料</button>
                <button
                  className="primary"
                  onClick={() =>
                    form(
                      "核实帮助结果",
                      "assess_finding",
                      [
                        pick("grade", "结果", [
                          ["helpful", "有帮助"],
                          ["verified", "条件核实"],
                          ["reject", "未通过"],
                          ["reverse", "后续反例推翻"],
                        ]),
                        pick("level", "验证方式", [...roles]),
                        yes("independent", "已核查独立性"),
                        cond(m.conditions),
                        pick(
                          "proof",
                          "核验或纠正依据",
                          refChoices,
                          undefined,
                          true,
                        ),
                        reasons,
                      ],
                      { task, id: m.id, need: m.need },
                      (d) => ({
                        ...d,
                        checks: ((d.checks || []) as string[]).map(Number),
                      }),
                    )
                  }
                >
                  记录核验
                </button>
              </div>
            </section>
          ))}
        </>
      )}
      {tab === 3 && (
        <>
          <section className="sheet pad">
            <div className="line">
              <small>
                今日普通自动分享剩余 {b.remaining} 次 · 候选不能正式引用
              </small>
              <div className="actions">
                <button onClick={evidence}>登记材料</button>
                <button onClick={() => share()} className="primary">
                  保存经验候选
                </button>
              </div>
            </div>
          </section>
          {b.signals.map((x) => (
            <section key={x.id} className="sheet pad">
              <small>
                {lbl(x.mode)} · {x.kind} · {lbl(x.state)}　{date(x.at)}
              </small>
              <h3>{x.brief}</h3>
              {x.reportedModel && (
                <small>记录模型（客户端自报）：{x.reportedModel}</small>
              )}
              <p>{x.body}</p>
              <dl className="kv">
                <dt>适用范围</dt>
                <dd>{x.limits}</dd>
                <dt>核实方法</dt>
                <dd>{x.verify}</dd>
              </dl>
              <small>复查条件　{x.trigger}</small>
              <div className="actions">
                {!x.claim && (
                  <button
                    onClick={() =>
                      form(
                        "本人确认并提交审核",
                        "submit_finding",
                        [pick("topic", "关联同版本议题", topics)],
                        { task, id: x.id },
                      )
                    }
                  >
                    提交审核
                  </button>
                )}
              </div>
            </section>
          ))}
        </>
      )}
      {tab === 4 && (
        <>
          <section className="sheet pad">
            <h3>取用与回访</h3>
            {b.work.map((w) => {
              const x = b.due.find((j) => j.issue === w.id);
              return (
                <div className="tea-row" key={w.id}>
                  <div>
                    {topicName(w.subject)}
                    <p>
                      {w.disputed
                        ? "待纠错"
                        : w.status === "ok"
                          ? "可用"
                          : "请重新核验"}
                      　{x && lbl(x.state)} {x && date(x.due)}
                    </p>
                  </div>
                  <button
                    onClick={() =>
                      form(
                        "回访计划与记录",
                        "follow_up",
                        [
                          deadline("due", "回访日期", false),
                          yes("done", "已完成回访"),
                          reasons,
                        ],
                        { task, id: w.id },
                      )
                    }
                  >
                    {x ? "跟进" : "安排回访"}
                  </button>
                </div>
              );
            })}
            {!b.work.length && <p>本任务尚无取用记录。</p>}
          </section>
          <section className="sheet pad">
            <h3>近期协作判断</h3>
            {b.trace.map((x) => (
              <div key={x.id} className="tea-row">
                <span>
                  {lbl(x.event)}　{lbl(x.choice)} · {lbl(x.reason)}
                </span>
                <small>
                  {x.rule}　{date(x.at)}
                </small>
              </div>
            ))}
            {!b.trace.length && (
              <p>已授权的客户端完成检查后，判断依据会显示在这里。</p>
            )}
          </section>
        </>
      )}
      {tab === 5 && analytics && (
        <>
          <section className="sheet pad">
            <div className="line">
              <h3>{spaceName(home, t.product)} · 效果与治理</h3>
              {b.canConfigure && (
                <button
                  onClick={() =>
                    form(
                      "产品协作策略",
                      "collab_policy",
                      Object.entries(cfg).map(([k, v]) =>
                        typeof v === "boolean"
                          ? flag(k, policyNames[k], v)
                          : qty(k, policyNames[k], Number(v)),
                      ),
                      { product: t.product },
                    )
                  }
                >
                  调整产品策略
                </button>
              )}
            </div>
            <p>
              待处理 {analytics.pending}　按期解决 {rate(analytics.onTime)}
              　独立解决 {analytics.verified}　反转 {analytics.reversed}
            </p>
            <p>
              引用任务 {analytics.adopted}　有效复用 {analytics.confirmed}
              　争议任务 {analytics.disputed}　待纠正 {analytics.correctionOpen}
            </p>
            {analytics.gaps.map((x) => (
              <p key={topicName(x.subject)}>
                {topicName(x.subject)}　{x.independentTasks} 个任务等待证据，最早{" "}
                {date(x.oldest)}
              </p>
            ))}
            {b.gaps.map((x) => (
              <p key={x.id}>待安排移交　{x.brief}</p>
            ))}
            {analytics.singleRoot.map((x) => (
              <p key={x.id}>多次使用但仅一项原始来源　{topicName(x.subject)}</p>
            ))}
          </section>
          <details className="sheet pad">
            <summary>
              <b>按实验组核对</b>（{analytics.arms.length} 组观测）
            </summary>
            <small>
              分母来自独立标注。缺少观测显示为 —，组间差异不代表因果。
            </small>
            {analytics.arms.map((x) => (
              <div key={x.group} className="tea-row">
                <b>
                  {x.group} · {x.tasks} 项任务
                </b>
                <span>
                  标注 {rate(x.coverage)}　应问 {rate(x.ask)}　应告知{" "}
                  {rate(x.tell)}　无效动作 {rate(x.waste)}　正确{" "}
                  {rate(x.correct)}　误用 {x.misuse}　打扰{" "}
                  {x.interruptions.total ?? "—"}
                </span>
              </div>
            ))}
            {analytics.review.map((x) => (
              <div key={x.id} className="tea-row">
                <span>
                  {date(x.at)}　{lbl(x.event)} · {lbl(x.choice)}
                </span>
                <button
                  onClick={() =>
                    form(
                      "对照独立标注",
                      "judge_check",
                      [
                        pick("required", "原始任务需要", [
                          ["ask", "求助"],
                          ["tell", "告知"],
                          ["silent", "静默"],
                          ["none", "其他"],
                        ]),
                        yes("effective", "行动有效"),
                        yes("correct", "结论正确"),
                        yes("misuse", "存在误用"),
                        yes("missed", "漏掉回访"),
                        reasons,
                      ],
                      { task, id: x.id },
                    )
                  }
                >
                  核对
                </button>
              </div>
            ))}
          </details>
        </>
      )}
    </div>
  );
}
