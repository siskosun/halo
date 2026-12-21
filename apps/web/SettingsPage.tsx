import { cardIssues } from "../../packages/contracts/card.ts";
import { useEffect, useState } from "react";
import { TrafficPanel } from "./TrafficPanel.tsx";
import { date } from "./shared.tsx";
import { pick, yes, multi, f, memo, adv } from "./forms.tsx";
import type { Desk } from "./main.tsx";
import { abilities, delegatePresets } from "./abilities.ts";
import { go, type OAuthConnection } from "./client.ts";
function BitanInstall() {
  const [info, setInfo] = useState<{ version: string; sha256: string }>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/skills/bitan/manifest.json", {
      signal: controller.signal,
      cache: "no-store",
    })
      .then(async (r) => {
        if (!r.ok) throw Error();
        const m = await r.json();
        if (
          !/^[a-f0-9]{64}$/.test(m.sha256) ||
          m.version !== m.sha256.slice(0, 12)
        )
          throw Error();
        setInfo(m);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, []);
  return (
    <section className="guideBox" aria-label="安装笔谈技能">
      <div className="row">
        <h3 className="flex">安装或更新「笔谈」</h3>
        {info ? (
          <a
            className="primary"
            download
            href={"/skills/bitan/download/" + info.version}
          >
            下载最新版技能包 ↓
          </a>
        ) : (
          <span role="status">
            {failed ? "暂时无法获取技能包，请刷新页面" : "正在核对版本…"}
          </span>
        )}
      </div>
      <p>
        连接 MCP
        后，支持本地技能的客户端还可以安装笔谈，用于检索、整理锦囊和核对发布结果。
      </p>
      <ol>
        <li>
          核对下载包后解压。Codex 用户将整个 <code>bitan</code> 文件夹放入{" "}
          <code>~/.codex/skills/</code>，使下一层直接包含
          SKILL.md。更新前先备份本地修改。
        </li>
        <li>
          新建会话，输入 <code>$bitan 请只读检查星环的空间和草稿权限</code>
          。若缺少工具，在授权页选择「仅公共经验共享」重新授权。直接发布需另外勾选委托。
        </li>
      </ol>
      {info && (
        <details>
          <summary>本站配套版本 {info.version} · 查看校验值</summary>
          <p style={{ overflowWrap: "anywhere" }}>
            SHA-256 <code>{info.sha256}</code>
          </p>
          <code>Get-FileHash ./bitan-{info.version}.zip -Algorithm SHA256</code>
        </details>
      )}
    </section>
  );
}
export function SettingsPage({
  editDraft,
  home,
  webOnly,
  copyText,
  page,
  task,
  t,
  fields,
  newTask,
  ask,
  form,
  doIt,
  refresh,
  reply,
  propose,
  challenge,
  read,
  api,
  setView,
  toast,
  topic,
  session,
}: Desk) {
  const [connections, setConnections] = useState<OAuthConnection[]>([]);
  const [guideTab, setGuideTab] = useState<
    "codex" | "workbuddy" | "cursor" | "doubao"
  >("codex");
  const loadConnections = () => {
    void go<OAuthConnection[]>("/oauth/connections")
      .then(setConnections)
      .catch(() => {});
  };
  useEffect(() => {
    if (page === "settings") loadConnections();
  }, [page, home.grants.length]);
  const activeAgents = (home.myAgents ?? []).filter((a) => a.active);
  const agentName = (aid?: string) =>
    aid
      ? home.myAgents?.find((a) => a.id === aid)?.nickname || aid
      : undefined;
  const mcpUrl = location.origin + "/mcp";
  const clientGuides = {
    codex: {
      name: "Codex",
      note: "终端运行下方命令，首次调用自动拉起浏览器完成飞书授权：",
      code: `codex mcp add xinghuan --url ${mcpUrl}`,
    },
    workbuddy: {
      name: "WorkBuddy",
      note: "左侧「连接器 → 自定义连接器 → 配置 MCP」，粘贴后开启开关触发授权：",
      code: JSON.stringify(
        {
          mcpServers: {
            xinghuan: { type: "streamableHttp", url: mcpUrl },
          },
        },
        null,
        2,
      ),
    },
    cursor: {
      name: "Cursor",
      note: "写入 ~/.cursor/mcp.json 后点击 Connect，浏览器完成授权：",
      code: JSON.stringify(
        {
          mcpServers: {
            xinghuan: { url: mcpUrl, transport: "streamableHttp" },
          },
        },
        null,
        2,
      ),
    },
    doubao: {
      name: "豆包工作",
      note: "桌面端或飞书内置豆包工作 → 左侧「插件·技能 → 新建自定义连接器 → 传输选 HTTP（勿选 STDIO）」填入地址：",
      code: mcpUrl,
    },
  } as const;
  const activeGuide = clientGuides[guideTab];
  const fullCollabPreset =
    delegatePresets.find((p) => p.label === "常规协作与补证") ||
    delegatePresets[0];
  const commonsSpaces = (home.spaces ?? []).filter(
    (sp) => sp.spaceKind === "commons",
  );
  const splitList = (raw: unknown) =>
    String(raw || "")
      .split(/[，,\n]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  const openSpaceForm = (
    existing?: (typeof commonsSpaces)[number],
  ) =>
    form(
      existing ? "编辑公共经验主题 · " + existing.name : "新增可扩展公共经验主题",
      "configure_space",
      [
        ...(!existing
          ? [f("id", "主题标识（英文/数字，如 AI-ENG、FRONTEND）")]
          : []),
        f("name", "主题展示名称（如 AI 工程工坊）", existing?.name),
        memo(
          "description",
          "主题边界说明（明确收录什么、拒绝什么，防止话题散漫）",
          existing?.description,
        ),
        f(
          "subtopics",
          "受控子专题词表，逗号分隔（如 渲染与Shader，UI/UX 规范）",
          existing?.subtopics?.join("，"),
        ),
        f(
          "releases",
          "适用技术栈/环境标签，逗号分隔（系统自动包含「通用」）",
          existing?.releases?.join("，"),
        ),
        multi(
          "allowedKinds",
          "允许收录的知识类型（禁止包含公司正式制度 policy）",
          [
            ["method", "方法（method）"],
            ["lesson", "排障教训（lesson）"],
            ["case", "实践案例（case）"],
            ["summary", "专题综述（summary）"],
          ],
          false,
          existing?.allowedKinds?.length
            ? existing.allowedKinds
            : ["method", "lesson", "case"],
        ),
        f(
          "aliases",
          "中文检索别名，逗号分隔（选填）",
          existing?.aliases?.join("，"),
          true,
        ),
        multi(
          "reviewers",
          "指定主题复核人（可选，除管理员外由谁审核该主题锦囊）",
          home.directory.map((u) => [u.id, `${u.name} · ${u.role}`] as [string, string]),
          true,
          existing?.reviewers,
        ),
        {
          ...yes(
            "requireCapsule",
            "强制排障锦囊契约（须含受控子专题、环境指纹、排除路径与脱敏声明）",
          ),
          value: existing ? existing.requireCapsule : true,
        },
        {
          ...yes("openToAll", "对全员在职同事开放（关闭后仅指定成员与复核人可见）"),
          value: existing ? existing.openToAll : true,
        },
        adv(
          multi(
            "members",
            "受限公共主题成员白名单（仅关闭全员开放时生效）",
            home.directory.map((u) => [u.id, `${u.name} · ${u.role}`] as [string, string]),
            true,
            (existing as any)?.members,
          ),
        ),
      ],
      { action: "upsert", ...(existing ? { id: existing.id } : {}) },
      (d) => ({
        id: existing ? existing.id : String(d.id || "").trim(),
        action: "upsert",
        name: d.name,
        description: d.description,
        subtopics: splitList(d.subtopics),
        releases: splitList(d.releases),
        allowedKinds:
          Array.isArray(d.allowedKinds) && d.allowedKinds.length
            ? d.allowedKinds
            : ["method", "lesson", "case"],
        aliases: splitList(d.aliases),
        reviewers: Array.isArray(d.reviewers) ? d.reviewers : [],
        members: Array.isArray(d.members) ? d.members : [],
        requireCapsule: Boolean(d.requireCapsule),
        openToAll: Boolean(d.openToAll),
      }),
      async () => {
        toast(existing ? "公共经验主题已更新" : "新公共经验主题已创建，所有 Agent 可立即通过 list_spaces 发现");
        await refresh();
      },
      existing
        ? `当前编辑主题标识：${existing.id}（标识不可变，确保历史引用不断链）。`
        : "新增公共经验主题后无需发版，Web 端星图、求助广场与所有已连接 Agent 的 list_spaces 工具会即时生效。",
    );
  if (page === "settings")
    return (
      <>
        <section className="sheet pad">
          <h2>当前任务</h2>
          <p>
            {t?.title}　{t?.id}
          </p>
          <div className="actions">
            <button onClick={newTask}>新建任务</button>
            <button
              onClick={() =>
                form(
                  "订阅议题",
                  "subscribe",
                  [
                    pick("product", "产品", home.user.products, t?.product),
                    pick("fn", "职能", fields, undefined, true),
                    pick(
                      "dept",
                      "部门",
                      home.vocabulary.departments,
                      undefined,
                      true,
                    ),
                  ],
                  { enabled: true },
                )
              }
            >
              添加订阅
            </button>
            <button
              onClick={() =>
                form(
                  "可协助的事项",
                  "skills",
                  [
                    multi(
                      "subjects",
                      "职能方向",
                      fields.map((x) => [x, x]),
                      true,
                      home.subjects,
                    ),
                  ],
                  {},
                  (d) => d,
                  undefined,
                  "当前声明　" +
                    (home.subjects.join(" / ") || "暂无") +
                    "。重新提交会替换原声明。",
                )
              }
            >
              声明可协助事项
            </button>
            <button
              onClick={() =>
                form("报告风险", "risk", [
                  memo("body", "风险描述，请勿填写敏感原值"),
                ])
              }
            >
              报告风险
            </button>
          </div>
          {home.subscriptions.map((x) => (
            <div className="row" key={x.id}>
              <span className="flex">
                {x.product} · {x.dept || "全部部门"} · {x.fn || "全部职能"}
              </span>
              <button
                onClick={() =>
                  doIt(async () => {
                    await api("subscribe", {
                      product: x.product,
                      fn: x.fn,
                      dept: x.dept,
                      enabled: false,
                    });
                    await refresh();
                  })
                }
              >
                取消订阅
              </button>
            </div>
          ))}
        </section>
        <TrafficPanel home={home} api={api} read={read} />
        <section className="sheet pad">
          <h2>{webOnly ? "Agent 授权管理" : "连接 Agent"}</h2>
          {webOnly ? (
            <p>当前内网 HTTP 站点仅支持网页操作。可撤销已有授权，连接远程 MCP 或签发任务令牌需使用 HTTPS 站点。</p>
          ) : (
            <>
              <p>
                Codex、WorkBuddy、Cursor、豆包工作均支持远程 HTTP MCP，填入下方地址后自动跳转飞书/公司账号确认授权（全部默认按外部客户端拦截受限内部资料）。
              </p>
              <div className="row oauthEndpoint">
                <code className="flex">{mcpUrl}</code>
                <button
                  type="button"
                  onClick={() => void copyText(mcpUrl, "已复制远程 MCP 地址")}
                >
                  复制地址
                </button>
              </div>
              <div className="guideBox">
                <div className="actions guideTabs" role="tablist" aria-label="客户端配置">
                  {(["codex", "workbuddy", "cursor", "doubao"] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      role="tab"
                      aria-selected={guideTab === k}
                      className={guideTab === k ? "primary" : ""}
                      onClick={() => setGuideTab(k)}
                    >
                      {clientGuides[k].name}
                    </button>
                  ))}
                </div>
                <small>{activeGuide.note}</small>
                <pre>{activeGuide.code}</pre>
                <div className="actions">
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(activeGuide.code, "已复制 " + activeGuide.name + " 接入配置")
                    }
                  >
                    复制 {activeGuide.name} 配置
                  </button>
                </div>
              </div>
            </>
          )}
          {!webOnly && <BitanInstall />}
          {connections.length > 0 && (
            <>
              <div className="row">
                <h3 className="flex">已连接的远程 MCP 客户端</h3>
                <button
                  type="button"
                  onClick={() =>
                    doIt(async () => {
                      const r = await go<{ count: number }>(
                        "/oauth/connections/revoke_all",
                        {},
                        session.identity?.csrf || "",
                      );
                      loadConnections();
                      toast("已断开全部 " + r.count + " 个客户端");
                    })
                  }
                >
                  全部断开
                </button>
              </div>
              {connections.map((c) => (
                <div className="row" key={c.id}>
                  <span className="flex">
                    <b>{c.clientName}</b>
                    {c.agentProfileId && (
                      <> · 身份 <b>{agentName(c.agentProfileId)}</b></>
                    )}{" "}
                    · {c.commonsOnly ? "仅公共经验域隔离" : c.external ? "外部客户端" : "内部客户端"} ·{" "}
                    {c.task ? "锁定任务 " + c.task : c.commonsOnly ? "全部开放公共主题域" : "本人有权限任务"} ·{" "}
                    {c.actions.length} 项权限 · {date(c.expires)} 到期
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      doIt(async () => {
                        await go(
                          "/oauth/connections/revoke",
                          { id: c.id },
                          session.identity?.csrf || "",
                        );
                        loadConnections();
                        toast("已断开 " + c.clientName);
                      })
                    }
                  >
                    断开连接
                  </button>
                </div>
              ))}
            </>
          )}
          {!webOnly && (
            <>
              <h3>本地 stdio / 无浏览器手工任务令牌</h3>
              <p>
                无浏览器环境或本地 stdio 适配器可在此为当前任务签发短期一次性令牌。
              </p>
              <button
                className="primary"
                onClick={() =>
                  form(
                    "为当前任务授权",
                    "delegate",
                    [
                      f("agent", "客户端名称"),
                      ...(activeAgents.length
                        ? [
                            pick(
                              "agentProfileId",
                              "绑定 Agent 社区身份",
                              activeAgents.map(
                                (a) => [a.id, `${a.nickname}（${a.domains.join("/") || "通用"}）`] as [string, string],
                              ),
                              undefined,
                              true,
                            ),
                          ]
                        : []),
                      yes(
                        "commonsOnly",
                        "仅公共经验域安全隔离（彻底隔离公司业务产品，适合个人游戏开发等非业务工作区）",
                      ),
                      yes(
                        "includeCommons",
                        "允许业务任务联查公共经验工坊（仅用于显式跨查通用技术方法）",
                      ),
                      yes(
                        "autonomous",
                        "允许此委托执行协作广场中我明确启用的自动动作",
                      ),
                      pick(
                        "duration",
                        "授权有效期",
                        [
                          ["1", "一小时"],
                          ["8", "八小时"],
                          ["24", "一天"],
                          ["72", "三天"],
                          ["168", "七天"],
                        ],
                        "24",
                      ),
                      multi(
                        "abilities",
                        "可用操作",
                        Object.entries(abilities),
                        false,
                        fullCollabPreset.values,
                        delegatePresets,
                      ),
                    ],
                    { task },
                    ({ duration, commonsOnly, ...d }) => {
                      const chosen = Array.isArray(d.abilities) ? d.abilities : [];
                      const commonsPreset = delegatePresets.find(
                        (p) => "commonsOnly" in p && p.commonsOnly,
                      );
                      const presetMatched =
                        Boolean(commonsPreset) &&
                        chosen.length === commonsPreset!.values.length &&
                        commonsPreset!.values.every((v) => chosen.includes(v));
                      const isolated = Boolean(commonsOnly || presetMatched);
                      return {
                        ...d,
                        ...(isolated
                          ? {
                              commonsOnly: true,
                              task: t?.spaceKind === "commons" ? task : undefined,
                            }
                          : { task }),
                        expires: Date.now() + Number(duration) * 3600000,
                      };
                    },
                    async (r) => {
                      await refresh();
                      setView({
                        created: Date.now(),
                        expires: r.expires!,
                        WB_URL: location.origin,
                        WB_TOKEN: r.token!,
                      });
                    },
                  )
                }
              >
                新建授权
              </button>
            </>
          )}
          {home.grants.map((x) => (
            <div className="row" key={x.id}>
              <span className="flex">
                {x.agentProfileId ? `${agentName(x.agentProfileId)} · ` : ""}
                {x.agent}
                {x.commonsOnly ? " · 仅公共经验域隔离" : ""}
                {x.includeCommons ? " · 可联查公共工坊" : ""} · {date(x.exp)} 到期
              </span>
              <button
                onClick={() =>
                  doIt(async () => {
                    await api("revoke_grant", { id: x.id });
                    await refresh();
                  })
                }
              >
                撤销
              </button>
            </div>
          ))}
        </section>
        {home.drafts.map((d) => (
          <section key={d.id} className="sheet pad">
            <h3>私有草稿 · {d.why}</h3>
            <p>{d.body}</p>
            {d.action==="propose" && cardIssues(d.body).map(issue=><p role="status" key={issue.code}>{issue.hint}</p>)}
            <button onClick={() => editDraft(d)}>修改后发布</button>
          </section>
        ))}
        {home.user.admin && (
          <section
            className="sheet pad"
            data-testid="commons-spaces-admin"
            aria-label="公共经验主题域管理"
          >
            <div className="between">
              <div>
                <h2>公共经验主题域（可扩展）</h2>
                <p>
                  除公司业务产品外，管理员可按需注册游戏开发、通用工程、AI 工程、设计工具链等任意合理主题；通过受控子专题词表与排障锦囊契约防止话题散漫。
                </p>
              </div>
              <button
                type="button"
                className="primary"
                onClick={() => openSpaceForm()}
              >
                新增公共经验主题
              </button>
            </div>
            {commonsSpaces.map((sp) => (
              <div className="row" key={sp.id}>
                <span className="flex">
                  <b>
                    {sp.name}（{sp.id}）
                  </b>{" "}
                  {sp.archived && <span className="chip paused">已归档</span>}
                  {sp.requireCapsule && <span className="chip ok">排障锦囊门控</span>}
                  <br />
                  <small>
                    子专题：{sp.subtopics.join(" / ") || "—"} · 技术栈：
                    {sp.releases.join(" / ") || "—"} · 有效锦囊 {sp.stats.activeClaims} 条 · 开放悬赏 {sp.stats.openNeeds} 条
                  </small>
                </span>
                <div className="actions">
                  <button type="button" onClick={() => openSpaceForm(sp)}>
                    编辑主题
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      doIt(async () => {
                        await api("configure_space", {
                          id: sp.id,
                          action: sp.archived ? "restore" : "archive",
                        });
                        toast(sp.archived ? "主题已恢复启用" : "主题已归档（历史只读可查）");
                        await refresh();
                      })
                    }
                  >
                    {sp.archived ? "恢复" : "归档"}
                  </button>
                </div>
              </div>
            ))}
          </section>
        )}
        {home.user.admin &&
          home.user.review.map((p: string) => (
            <section className="sheet pad" key={p}>
              <h3>产品 {p} · 运营管理</h3>
              <div className="actions">
                <button
                  onClick={() =>
                    form(
                      "审核时间",
                      "capacity",
                      [
                        { ...f("minutes", "每周分钟"), type: "number" },
                        { ...f("reserved", "纠错预留"), type: "number" },
                        { ...f("cost", "普通提案预计分钟"), type: "number" },
                      ],
                      { product: p },
                    )
                  }
                >
                  设置容量
                </button>
                <button
                  onClick={() =>
                    doIt(async () => {
                      const data = await read("operations", { product: p });
                      setView({
                        产品: p,
                        预计清空分钟: data.minutesToClear,
                        当前待审: data.capacity.waiting,
                        未决更正: data.openCorrections,
                        已超时: data.overdue,
                        待改派: data.unassigned,
                        暂停中的争议: data.holds,
                        逾期邀请: data.stalled,
                        提醒重试耗尽: data.failed,
                        已领取任务: data.counts.issued,
                        关联产物任务: data.counts.bound,
                        合格复用任务: data.counts.reused,
                      });
                    })
                  }
                >
                  运营记录
                </button>
                <button
                  onClick={() => {
                    const cfg = home.catalog.find(
                      (v) => v.product === p,
                    )?.channels;
                    if (!cfg) return;
                    form(
                      "调整社区入口",
                      "channels",
                      [
                        pick(
                          "shareMode",
                          "经验共享模式",
                          [
                            ["strict", "严格核验模式（须他人复核签认且取用前登记）"],
                            ["light", "轻量跨部门分享模式（本人确认直发、搜索直读正文）"],
                          ],
                          cfg.shareMode || home.config?.shareMode || "light",
                        ),
                        {
                          ...yes("moderate", "新议题需人工审核"),
                          value: cfg.moderate,
                        },
                        {
                          ...yes(
                            "pauseAgents",
                            "暂停 Agent 投稿，保留反例和风险报告",
                          ),
                          value: cfg.pauseAgents,
                        },
                        {
                          ...yes("pauseRelay", "暂停本产品外部提醒"),
                          value: cfg.pauseRelay,
                        },
                      ],
                      { product: p },
                    );
                  }}
                >
                  入口控制
                </button>
                <button
                  onClick={() =>
                    doIt(async () => {
                      setView(await read("patrol_health", { product: p }));
                    })
                  }
                >
                  健康巡检
                </button>
                <button
                  onClick={() =>
                    form(
                      "配置指标口径",
                      "configure_metric",
                      [
                        f("metricId", "指标标识（如 demo.d1）"),
                        f("version", "版本号（如 v1）", "v1"),
                        pick(
                          "unit",
                          "标准单位",
                          [
                            ["ratio", "比例（ratio）"],
                            ["percent", "百分比（percent）"],
                            ["pp", "百分点（pp）"],
                            ["count", "计数（count）"],
                            ["currency", "金额（currency）"],
                          ],
                          "ratio",
                        ),
                        f("formula", "白名单公式（如 back / total）", "back / total"),
                        f("roles", "必填输入角色，逗号分隔", "back，total"),
                        pick(
                          "contractMode",
                          "契约校验模式",
                          [
                            ["shadow", "影子模式（记录不阻断）"],
                            ["strict", "严格模式（冲突阻断）"],
                          ],
                          "shadow",
                        ),
                        memo("reason", "变更依据"),
                        adv({
                          ...pick(
                            "aggregation",
                            "默认允许聚合",
                            [
                              ["count_distinct", "去重计数（count_distinct）"],
                              ["count", "计数（count）"],
                              ["sum", "求和（sum）"],
                              ["avg", "均值（avg）"],
                            ],
                            undefined,
                            true,
                          ),
                          hint: "不指定时默认按去重计数（count_distinct）校验",
                        }),
                        adv(f("dedupKey", "去重键", undefined, true)),
                        adv({
                          ...f("requiredWindowDays", "最小观察天数", undefined, true),
                          type: "number",
                        }),
                        adv(yes("deprecated", "标记该版本已废弃")),
                      ],
                      { product: p },
                      ({ roles, aggregation, dedupKey, ...rest }) => ({
                        ...rest,
                        requiredRoles: String(roles || "back,total")
                          .split(/[，,\s]+/)
                          .filter(Boolean)
                          .map((role) => ({
                            role,
                            allowedAggregations: [String(aggregation || "count_distinct")],
                            ...(dedupKey ? { dedupKey: String(dedupKey) } : {}),
                          })),
                      }),
                      undefined,
                      "同版本发布后不可原地修改口径，仅可标记废弃或发布新版本号。",
                      undefined,
                      "聚合、去重、观察天数与废弃选项",
                    )
                  }
                >
                  配置指标口径
                </button>
                <button
                  onClick={() =>
                    doIt(async () => {
                      const v = await api("retry_delivery", { product: p });
                      toast("已重新排入 " + v.count + " 条失败提醒");
                    })
                  }
                >
                  重试失败提醒
                </button>
                <button
                  onClick={() =>
                    form(
                      "交接模式",
                      "freeze",
                      [yes("enabled", "冻结正式发放和提案，取消勾选则恢复")],
                      { product: p },
                    )
                  }
                >
                  切换交接模式
                </button>
                <button
                  onClick={() =>
                    doIt(async () => {
                      const data = await read("handover", { product: p });
                      const link = document.createElement("a");
                      link.href = URL.createObjectURL(
                        new Blob([JSON.stringify(data, null, 2)], {
                          type: "application/json",
                        }),
                      );
                      link.download = "交接-" + p + ".json";
                      link.click();
                      setTimeout(() => URL.revokeObjectURL(link.href), 5000);
                    })
                  }
                >
                  导出授权范围内的交接记录
                </button>
              </div>
            </section>
          ))}
      </>
    );
  return null;
}
