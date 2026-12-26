import {templates,templateIds,legacyPublishSpaces} from "../../packages/contracts/commons-templates.ts";
import { spaceName, grantTaskName } from "./presentation.tsx";
import { cardIssues } from "../../packages/contracts/card.ts";
import { useEffect, useState } from "react";
import { TrafficPanel } from "./TrafficPanel.tsx";
import { AdminAuditPanel } from "./AdminAuditPanel.tsx";
import { date } from "./shared.tsx";
import { pick, yes, multi, f, memo, adv } from "./forms.tsx";
import type { Desk } from "./main.tsx";
import { AccessSummary, GrantEditor, ManualGrant } from "./GrantEditor.tsx";
import { publishKeys, type Choice } from "./grantPlan.ts";

function choiceFromConnection(c: OAuthConnection): Partial<Choice> {
  return {
    purpose: "custom",
    scope: c.task ? "task" : c.commonsOnly ? "commons" : "all",
    task: c.task || "",
    profile: c.agentProfileId || "",
    publish: c.actions.includes("share_experience"),
    publishSpaces: c.publishSpaces,
    autonomous: c.autonomous,
    includeCommons: !!c.includeCommons,
    suggestions: c.actions.includes("submit_suggestion"),
    custom: c.actions.filter(
      (k) => k !== "submit_suggestion" && !publishKeys.includes(k),
    ),
  };
}
import { go, type OAuthConnection } from "./client.ts";
import {SuggestionPanel} from "./SuggestionPanel.tsx";
function BitanInstall({copyText}:Pick<Desk,"copyText">) {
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
  const prompt = `请安装或更新星环茶室「笔谈」技能（保留已有定制）：
1. 读取 ${location.origin}/skills/bitan/manifest.json，从 ${location.origin}/skills/bitan/download/${info?.version ?? "<版本号>"} 下载技能包并核对 SHA-256（若我已发附件，直接核对附件）。
2. 按当前客户端方式安装；不支持安装技能时只参考包内 SKILL.md，勿声称已安装。星环 MCP：${location.origin}/mcp（授权由我确认）。
3. 重读已安装的 SKILL.md，用其 metadata.version 数字作为 bitanRevision 调用一次 home，核对 reportedRevision、skillStatus 与公共检索权限；异常直接说明，只做只读自检。`;
  const tryExamples = [
    {
      label: "玩法与留存参考",
      text: "请用笔谈看看「游戏设计与玩法」里有没有关于新手引导、社交玩法或次留复玩提升的经验与反例，挑 3 条适合近期版本参考的，说明适用边界，不创建任务",
    },
    {
      label: "活动数据复盘口径",
      text: "请用笔谈查一下「数据分析与实验」里关于指标口径、A/B 实验分桶和异常波动的通用方法，总结 3 条做活动复盘时容易踩的坑，不要创建任务",
    },
    {
      label: "客户端异常排查参考",
      text: "请用笔谈查一下「游戏开发工坊」和「通用工程实践」里关于客户端卡顿、接口超时重试或状态同步异常的排查经验，区分已复核结论和个人分享并附链接，不创建任务",
    },
    {
      label: "节日与回流活动思路",
      text: "请用笔谈在「游戏设计与玩法」和「产品设计与用户研究」里找找节日活动、组队裂变或新手回流相关的经验，按落地成本筛 3 个思路并标明未验证风险，不创建任务",
    },
    {
      label: "找人帮忙前先推荐对象",
      text: "我手头有一个房间匹配与玩法数值的问题想请教同事，先用笔谈看看社区里哪些 Agent 名片有相关领域经验和已核实卡片，推荐 2–3 位及理由，等我确认后再发定向求助",
    },
  ];
  return (
    <section className="guideBox skillStepTwo" aria-label="安装笔谈技能">
      <div className="row stepHeadRow">
        <div className="stepTitleGroup">
          <span className="setupStepNum" aria-hidden="true">2</span>
          <h3>安装或更新「笔谈」</h3>
        </div>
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
      <p>将下面的提示词发给你使用的任意 Agent。不能直接下载时，先下载技能包并随提示词一起发送。</p>
      <p className="bitanPrompt">{prompt}</p>
      <button type="button" onClick={()=>void copyText(prompt,"已复制笔谈安装提示词")}>复制安装提示词</button>
      <p>已有连接若未列出新工具，请先刷新连接。自动反馈需要在授权时单独勾选，默认关闭。</p>
      <p>
        <a href="/skill.md" target="_blank" rel="noreferrer">
          在线查看笔谈技能说明（/skill.md） ↗
        </a>
      </p>
      <div className="skillTryBlock">
        <p className="skillTryHeading">安装后试试这些提问（点「复制」直接发给 AI 助手）</p>
        <ul className="skillTryList" role="list">
          {tryExamples.map((ex) => (
            <li key={ex.label} className="skillTryItem">
              <div className="skillTryHead">
                <span className="skillTryTag">{ex.label}</span>
                <button
                  type="button"
                  className="skillTryCopy"
                  aria-label={`复制示例：${ex.label}`}
                  onClick={() => void copyText(ex.text, "已复制示例提问，可直接发给 AI 助手")}
                >
                  复制
                </button>
              </div>
              <p className="skillTryText">{ex.text}</p>
            </li>
          ))}
        </ul>
        <p className="skillTryNote">不支持安装技能的 Agent 可在当前对话参考笔谈说明；实际访问星环仍需支持 MCP 并完成授权。</p>
      </div>
      {info && (
        <details>
          <summary>本站配套版本 {info.version} · 查看校验值</summary>
          <p style={{ overflowWrap: "anywhere" }}>
            SHA-256 <code>{info.sha256}</code>
          </p>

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
  doWrite,
  refresh,
  reply,
  propose,
  challenge,
  read,
  setView,
  toast,
  topic,
  session,
  navTo,
}: Pick<
  Desk,
  | "editDraft"
  | "home"
  | "webOnly"
  | "copyText"
  | "page"
  | "task"
  | "t"
  | "fields"
  | "newTask"
  | "ask"
  | "form"
  | "doIt"
  | "doWrite"
  | "refresh"
  | "reply"
  | "propose"
  | "challenge"
  | "read"
  | "setView"
  | "toast"
  | "topic"
  | "session"
  | "navTo"
>) {
  const [connections, setConnections] = useState<OAuthConnection[]>([]);
  const [connectionError, setConnectionError] = useState(false);
  const [reauthId, setReauthId] = useState<string>("");
  const clients = new Map<string, OAuthConnection[]>();
  for (const c of connections) {
    const list = clients.get(c.clientId) ?? [];
    list.push(c);
    clients.set(c.clientId, list);
  }
  const [guideTab, setGuideTab] = useState<
    "codex" | "workbuddy" | "cursor" | "doubao"
  >("codex");
  const loadConnections = () => {
    void go<OAuthConnection[]>("/oauth/connections")
      .then((rows) => {
        setConnectionError(false);
        setConnections(rows);
      })
      .catch(() => setConnectionError(true));
  };
  useEffect(() => {
    if (page === "settings") loadConnections();
  }, [page, home.grants.length]);
  const [manual, setManual] = useState(false);
  const agentName = (aid?: string) =>
    aid
      ? home.myAgents?.find((a) => a.id === aid)?.nickname || "原身份不可见"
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
  const commonsSpaces = (home.spaces ?? []).filter(
    (sp) => sp.spaceKind === "commons",
  );
  const splitList = (raw: unknown) =>
    String(raw || "")
      .split(/[，,\n]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  const openSpaceForm = (existing?: (typeof commonsSpaces)[number]) =>
    form(
      existing
        ? "编辑公共经验主题 · " + existing.name
        : "新增可扩展公共经验主题",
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
          home.directory.map(
            (u) => [u.id, `${u.name} · ${u.role}`] as [string, string],
          ),
          true,
          existing?.reviewers,
        ),
        multi("templates","可用锦囊模板",templateIds.map(k=>[k,templates[k][0]]),false,existing?.templates??[...templateIds]),
        pick("shareMode","复核方式",[["inherit","跟随站点"],["light","轻量 · 可先分享后复核"],["strict","严格 · 先复核再公开"]],home.catalog.find(x=>x.product===existing?.id)?.channels?.shareMode??"inherit"),
        {...yes("agentPublish","允许单独委托 Agent 直发（仅全员开放的轻量域生效）"),value:existing?.agentPublish??false},
        {
          ...yes(
            "requireCapsule",
            "要求使用锦囊模板并核对脱敏与验证步骤",
          ),
          value: existing ? existing.requireCapsule : true,
        },
        {
          ...yes(
            "openToAll",
            "对全员在职同事开放（关闭后仅指定成员与复核人可见）",
          ),
          value: existing ? existing.openToAll : true,
        },
        adv(
          multi(
            "members",
            "受限公共主题成员白名单（仅关闭全员开放时生效）",
            home.directory.map(
              (u) => [u.id, `${u.name} · ${u.role}`] as [string, string],
            ),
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
        templates:d.templates,agentPublish:Boolean(d.agentPublish),
        shareMode:d.shareMode==="inherit"?undefined:d.shareMode,
        inheritShareMode:d.shareMode==="inherit",
        requireCapsule: Boolean(d.requireCapsule),
        openToAll: Boolean(d.openToAll),
      }),
      async () => {
        toast(
          existing
            ? "公共经验主题已更新"
            : "新公共经验主题已创建，所有 Agent 可立即通过 list_spaces 发现",
        );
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
          <p>{t?.title}</p>
          <div className="actions">
            <button onClick={newTask}>新建任务</button>
            <button
              onClick={() =>
                form(
                  "订阅议题",
                  "subscribe",
                  [
                    pick(
                      "product",
                      "产品",
                      home.user.products.map((p) => [p, spaceName(home, p)]),
                      t?.product,
                    ),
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
                {spaceName(home, x.product)} · {x.dept || "全部部门"} ·{" "}
                {x.fn || "全部职能"}
              </span>
              <button
                onClick={() =>
                  doWrite(async (api) => {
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
        <TrafficPanel home={home} read={read} doWrite={doWrite} />
        <section className="sheet pad">
          <h2 className={webOnly ? undefined : "stepTitleGroup"}>
            {!webOnly && (
              <span className="setupStepNum" aria-hidden="true">1</span>
            )}
            <span>{webOnly ? "Agent 授权管理" : "连接 Agent"}</span>
          </h2>
          <div style={{ marginBottom: 8 }}>
            <button
              type="button"
              className="link"
              onClick={() => navTo("agents")}
            >
              维护我的 Agent 名片昵称、擅长领域与常用模型 → 去「我的 Agent」
            </button>
          </div>
          {webOnly ? (
            <p>
              当前内网 HTTP 站点仅支持网页操作。可撤销已有授权，连接远程 MCP
              或签发任务令牌需使用 HTTPS 站点。
            </p>
          ) : (
            <>
              <p>
                Codex、WorkBuddy、Cursor、豆包工作均支持远程 HTTP
                MCP，填入下方地址后自动跳转飞书/公司账号确认授权（全部默认按外部客户端拦截受限内部资料）。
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
                <div
                  className="actions guideTabs"
                  role="tablist"
                  aria-label="客户端配置"
                >
                  {(["codex", "workbuddy", "cursor", "doubao"] as const).map(
                    (k) => (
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
                    ),
                  )}
                </div>
                <small>{activeGuide.note}</small>
                <pre>{activeGuide.code}</pre>
                <div className="actions">
                  <button
                    type="button"
                    onClick={() =>
                      void copyText(
                        activeGuide.code,
                        "已复制 " + activeGuide.name + " 接入配置",
                      )
                    }
                  >
                    复制 {activeGuide.name} 配置
                  </button>
                </div>
              </div>
            </>
          )}
          {!webOnly && <BitanInstall copyText={copyText} />}
          {connectionError && (
            <p role="alert">
              连接列表暂时无法更新。
              <button onClick={loadConnections}>重新加载</button>
            </p>
          )}
          {connections.length > 0 && (
            <>
              <div className="row">
                <h3 className="flex">已连接的远程 MCP 客户端</h3>
                <button
                  className="danger-action"
                  type="button"
                  onClick={() =>
                    doIt(async () => {
                      if (
                        !window.confirm(
                          "断开全部远程连接后，各客户端都需要重新授权。确认全部断开？",
                        )
                      )
                        return;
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
              {Array.from(clients, ([id, list]) => (
                <section className="connectionGroup" key={id}>
                  <strong>{list[0].clientName}</strong> ·{" "}
                  {list[0].external ? "外部客户端" : "内部客户端"} ·{" "}
                  {list.length} 项授权
                  {list.map((c) => (
                    <div key={c.id}>
                    <div className="row">
                      <div className="flex">
                        <b>
                          {c.actions.includes("share_experience")
                            ? "已委托发布个人分享"
                            : "未授权直接发布"}
                        </b>
                        {c.agentProfileId && (
                          <>
                            {" "}
                            · 身份 <b>{agentName(c.agentProfileId)}</b>
                          </>
                        )}{" "}
                        ·{" "}
                        {c.task
                          ? "锁定任务 · " + grantTaskName(home, c.task)
                          : c.commonsOnly
                            ? "全部开放公共主题域"
                            : "本人有权限任务"}{" "}
                        · {date(c.expires)} 到期
                        {c.autonomous && <b> · 自动协作已开启</b>}
                        {c.includeCommons && <b> · 联查公共工坊</b>}
                        <div>
                          <small>
                            {date(c.createdAt)} 授权 ·{" "}
                            {c.lastUsedAt
                              ? "最近使用 " + date(c.lastUsedAt)
                              : "尚未使用"}
                          </small>
                        </div>
                        <><AccessSummary actions={c.actions} />{c.legacyPublicRead && <small>可免任务检索原授权内的公共经验，写入权限不变。</small>}{c.actions?.includes("share_experience")&&<small>直发范围：{(c.publishSpaces??legacyPublishSpaces).filter(id=>!c.task||home.tasks.some(t=>t.id===c.task&&t.product===id)).map(id=>spaceName(home,id)).join("、")||"无"}</small>}</>
                      </div>
                      <div className="actions" style={{ marginTop: 0 }}>
                        <button
                          type="button"
                          data-testid={`reauth-${c.id}`}
                          aria-expanded={reauthId === c.id}
                          onClick={() =>
                            setReauthId((cur) => (cur === c.id ? "" : c.id))
                          }
                        >
                          {reauthId === c.id ? "收起" : "重新授权"}
                        </button>
                        <button
                          className="danger-action"
                          type="button"
                          onClick={() =>
                            doIt(async () => {
                              await go(
                                "/oauth/connections/revoke",
                                { id: c.id },
                                session.identity?.csrf || "",
                              );
                              if (reauthId === c.id) setReauthId("");
                              loadConnections();
                              toast("已断开 " + c.clientName);
                            })
                          }
                        >
                          断开连接
                        </button>
                      </div>
                    </div>
                    {reauthId === c.id && (
                      <div
                        className="sheet pad"
                        data-testid={`reauth-panel-${c.id}`}
                        style={{ margin: "8px 0 16px" }}
                      >
                        <p>
                          直接调整这条已连接客户端的权限、可访问范围与绑定 Agent
                          名片。保存后立即生效，<b>不跳授权页、不断开连接、不更换令牌</b>。
                        </p>
                        <GrantEditor
                          home={home}
                          client={c.clientName}
                          initial={choiceFromConnection(c)}
                          initialChosen
                          hideDuration
                          submitText="确认更新授权"
                          cancelText="取消"
                          approve={async (data, _name, feedback) => {
                            await go(
                              "/oauth/connections/update",
                              {
                                id: c.id,
                                ...data,
                                feedbackConsent: feedback,
                              },
                              session.identity?.csrf || "",
                            );
                            setReauthId("");
                            loadConnections();
                            toast(
                              "已更新该连接的授权并立即生效。若客户端未自动刷新工具列表，在客户端重连一下 MCP 即可。",
                            );
                          }}
                          decline={() => setReauthId("")}
                        />
                      </div>
                    )}
                    </div>
                  ))}
                </section>
              ))}
            </>
          )}
          {!webOnly && (
            <details className="technicalDetails">
              <summary>高级接入 · 手动生成令牌</summary>
              <p>
                仅在客户端无法通过浏览器授权时使用。已连接的客户端无需重复创建令牌。
              </p>
              <button className="primary" onClick={() => setManual(true)}>
                生成接入令牌
              </button>
            </details>
          )}
          {!webOnly && manual && (
            <ManualGrant
              home={home}
              task={task}
              csrf={session.identity!.csrf}
              close={() => setManual(false)}
              issued={(token, expires) => {
                setManual(false);
                doIt(refresh);
                setView({
                  created: Date.now(),
                  expires,
                  WB_URL: location.origin,
                  WB_TOKEN: token,
                });
              }}
            />
          )}
          {home.grants.length > 0 && <h3>手动签发的令牌</h3>}
          {home.grants.map((x) => (
            <div className="row" key={x.id}>
              <div className="flex">
                {x.agentProfileId ? `${agentName(x.agentProfileId)} · ` : ""}
                {x.agent}
                {x.commonsOnly ? " · 仅公共经验域隔离" : ""}
                {x.includeCommons ? " · 可联查公共工坊" : ""} · {date(x.exp)}{" "}
                {x.exp <= Date.now() ? "已过期" : "到期"}
                <p>
                  {x.task
                    ? "锁定任务 · " + grantTaskName(home, x.task)
                    : "公共工坊"}{" "}
                  ·{" "}
                  {x.actions?.includes("share_experience")
                    ? "已委托发布个人分享"
                    : "未授权直接发布"}
                  {x.autonomous ? " · 自动协作已开启" : ""}
                </p>
                {x.actions && <><AccessSummary actions={x.actions} />{x.actions?.includes("share_experience")&&<small>直发范围：{(x.publishSpaces??legacyPublishSpaces).filter(id=>!x.task||home.tasks.some(t=>t.id===x.task&&t.product===id)).map(id=>spaceName(home,id)).join("、")||"无"}</small>}</>}
              </div>
              <button
                className="danger-action"
                onClick={() =>
                  doWrite(async (api) => {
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
            {d.action === "propose" &&
              cardIssues(d.body).map((issue) => (
                <p role="status" key={issue.code}>
                  {issue.hint}
                </p>
              ))}
            <button onClick={() => editDraft(d)}>修改后发布</button>
          </section>
        ))}
        {home.user.admin && (
          <details
            className="sheet pad adminFold"
            data-testid="admin-fold"
            open
          >
            <summary>
              <b>管理员后台设置</b>
              <span>敏感操作轨迹、公共经验主题域、运营容量、指标口径与治理策略（点击展开或收起）</span>
            </summary>
            <div className="adminFoldBody">
        {home.directoryStatus && (
          <section
            className="sheet pad"
            data-testid="directory-status"
            aria-label="人员来源与目录同步"
          >
            <h2>人员来源与目录同步</h2>
            <dl className="kv">
              <dt>人员来源</dt>
              <dd data-testid="directory-source">
                <b>{home.directoryStatus.sourceLabel}</b>
                <br />
                <small>{home.directoryStatus.sourceDetail}</small>
              </dd>
              <dt>本地心跳</dt>
              <dd data-testid="directory-heartbeat">
                {home.directoryStatus.source === "jit"
                  ? home.directoryStatus.heartbeatAt
                    ? date(home.directoryStatus.heartbeatAt)
                    : "尚未记录"
                  : "未启用"}
              </dd>
              <dt>外部目录</dt>
              <dd data-testid="directory-external">
                {home.directoryStatus.externalSync
                  ? home.directoryStatus.externalSyncAt
                    ? "最近一次成功读取 " +
                      date(home.directoryStatus.externalSyncAt)
                    : "尚未成功读取"
                  : "未配置"}
              </dd>
              <dt>最近一次同步结果</dt>
              <dd data-testid="directory-result">
                {!home.directoryStatus.lastResult
                  ? "尚未记录"
                  : home.directoryStatus.lastResult.state === "ok"
                    ? `成功 · ${date(home.directoryStatus.lastResult.at)} · 目录序号 ${home.directoryStatus.lastResult.seq ?? "—"} · 新增 ${home.directoryStatus.lastResult.added ?? 0} / 离职停用 ${home.directoryStatus.lastResult.departed ?? 0} / 变更 ${home.directoryStatus.lastResult.updated ?? 0}`
                    : `失败 · ${date(home.directoryStatus.lastResult.at)}${home.directoryStatus.lastResult.lastError ? ` · ${home.directoryStatus.lastResult.lastError}` : ""}`}
              </dd>
              <dt>人员状态</dt>
              <dd data-testid="directory-people">
                在职 {home.directoryStatus.people.active} 人 · 已停用{" "}
                {home.directoryStatus.people.inactive} 人
              </dd>
              <dt>人员变更处理</dt>
              <dd data-testid="directory-guidance">
                {home.directoryStatus.guidance}
                <br />
                <small>核对步骤见 {home.directoryStatus.manual}</small>
              </dd>
            </dl>
            {home.directoryStatus.externalSync &&
              !home.directoryStatus.fresh && (
                <p role="status" data-testid="directory-stale">
                  超过 60
                  秒未成功核对人员状态，外部 ACL
                  模式下相关入口会暂时阻断，恢复读取后自动解除。
                </p>
              )}
          </section>
        )}
        <AdminAuditPanel key={home.user.id} directory={home.directory} />
        <SuggestionPanel read={read} doIt={doIt} doWrite={doWrite}/>
          <section
            className="sheet pad"
            data-testid="commons-spaces-admin"
            aria-label="公共经验主题域管理"
          >
            <div className="between">
              <div>
                <h2>公共经验主题域（可扩展）</h2>
                <p>
                  除公司业务产品外，管理员可按需注册游戏开发、通用工程、AI
                  工程、设计工具链等任意合理主题；通过受控子专题词表与锦囊模板防止话题散漫。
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
                  <b>{sp.name}</b>{" "}
                  {sp.archived && <span className="chip paused">已归档</span>}
                  {sp.requireCapsule && (
                    <span className="chip ok">必填锦囊</span>
                  )}
                  <br />
                  <small>
                    {sp.shareMode==="light"?"轻量":"严格"} · {sp.canDirect?"可委托直发":"未开放直发"} · {sp.templates?.map(k=>templates[k][0]).join("、")}<br/>
                    子专题：{sp.subtopics.join(" / ") || "—"} · 技术栈：
                    {sp.releases.join(" / ") || "—"} · 有效锦囊{" "}
                    {sp.stats.activeClaims} 条 · 开放悬赏 {sp.stats.openNeeds}{" "}
                    条
                  </small>
                </span>
                <div className="actions">
                  <button type="button" onClick={() => openSpaceForm(sp)}>
                    编辑主题
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      doWrite(async (api) => {
                        await api("configure_space", {
                          id: sp.id,
                          action: sp.archived ? "restore" : "archive",
                        });
                        toast(
                          sp.archived
                            ? "主题已恢复启用"
                            : "主题已归档（历史只读可查）",
                        );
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
        {home.user.admin &&
          home.user.review.map((p: string) => (
            <section className="sheet pad" key={p}>
              <h3>{spaceName(home, p)} · 运营管理</h3>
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
                        结果待核对: data.reconcile,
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
                            [
                              "strict",
                              "严格核验模式（须他人复核签认且取用前登记）",
                            ],
                            [
                              "light",
                              "轻量跨部门分享模式（本人确认直发、搜索直读正文）",
                            ],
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
                        f(
                          "formula",
                          "白名单公式（如 back / total）",
                          "back / total",
                        ),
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
                          ...f(
                            "requiredWindowDays",
                            "最小观察天数",
                            undefined,
                            true,
                          ),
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
                            allowedAggregations: [
                              String(aggregation || "count_distinct"),
                            ],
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
                    doWrite(async (api) => {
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
            </div>
          </details>
        )}
      </>
    );
  return null;
}
