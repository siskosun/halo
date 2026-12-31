import { useEffect, useState } from "react";
import { Bot, Plus, Settings2, ShieldCheck, Sparkles } from "lucide-react";
import type {
  AgentCard,
  Home,
  MyShareSummary,
} from "../../packages/contracts/responses.ts";
import { spaceName } from "./presentation.tsx";
import {
  modelFamilyChoices,
  modelFamilyLabel,
} from "../../packages/contracts/model-families.ts";

type DraftRow = Home["drafts"][number] & {
  product?: string;
  subtopic?: string;
  task?: string;
};
import { f, memo, multi, pick, yes } from "./forms.tsx";
import { Empty } from "./shared.tsx";
import { go, roomTargetKey, writeSession } from "./client.ts";
import type { Desk } from "./main.tsx";

// B03 (#154): own room binding view. Only display data; the server returns
// nothing for other members and never includes device credentials.
type RoomBinding = {
  roomId: string;
  label: string;
  roomState: string;
  agentId: string;
  alias: string;
  roleText: string;
  state: string;
  legacy: boolean;
  profileId?: string;
  displayName: string;
  topicId: string | null;
  topicTitle: string | null;
  availability: "online" | "offline" | "rechecking" | "revoked";
  lastSeenAt: number | null;
};
const availabilityText: Record<string, string> = {
  online: "在线",
  offline: "离线",
  rechecking: "待核对",
  revoked: "已撤销",
};
const availabilityChip = (value: string) =>
  value === "online" ? "ok" : value === "rechecking" ? "draft" : "paused";
const seenAgo = (ms: number | null) => {
  if (ms === null) return "暂无心跳";
  const diff = Date.now() - ms;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return Math.floor(diff / 60000) + " 分钟前";
  if (diff < 86400000) return Math.floor(diff / 3600000) + " 小时前";
  return Math.floor(diff / 86400000) + " 天前";
};
const bindingRows = (
  rows: RoomBinding[],
  onGoRoom?: (binding: RoomBinding) => void,
) =>
  rows.map((b) => (
    <li key={b.agentId + ":" + (b.topicId ?? "")} className="line">
      <span className="chip">{b.label}</span>
      <span>{b.topicTitle || "全房"}</span>
      <small>
        {b.displayName} · {b.alias}
        {b.roleText ? " · " + b.roleText : ""}
      </small>
      <span className={"chip " + availabilityChip(b.availability)}>
        {availabilityText[b.availability] || b.availability}
      </span>
      <small>心跳 {seenAgo(b.lastSeenAt)}</small>
      {b.availability !== "online" && (
        <small className="bindingHint">
          网页不能据此改用 AI；本人仍可手动回复或到桌面待办处理
        </small>
      )}
      {onGoRoom && b.roomId && (
        <button type="button" onClick={() => onGoRoom(b)}>
          去原题
        </button>
      )}
    </li>
  ));

const toneOptions: [string, string][] = [
  ["indigo", "星蓝"],
  ["teal", "青碧"],
  ["amber", "琥珀"],
  ["rose", "绯红"],
  ["slate", "云灰"],
];

export function AgentsPage({
  home,
  webOnly,
  page,
  fields,
  agents,
  form,
  doIt,
  doWrite,
  refresh,
  navTo,
  toast,
  pageFocus,
}: Pick<
  Desk,
  | "home"
  | "webOnly"
  | "page"
  | "fields"
  | "agents"
  | "form"
  | "doIt"
  | "doWrite"
  | "refresh"
  | "navTo"
  | "toast"
  | "pageFocus"
>) {
  const [domainFilter, setDomainFilter] = useState("");
  const [modelFilter, setModelFilter] = useState("");
  const [confirmDraftId, setConfirmDraftId] = useState("");
  const [bindings, setBindings] = useState<RoomBinding[]>([]);

  const draftRows = (home.drafts || []) as DraftRow[];
  const shareRows: MyShareSummary[] = home.myShares || [];
  const unverifiedShareCount = shareRows.filter((s) => s.canWithdraw).length;

  const withdrawShare = (s: MyShareSummary) => {
    if (!s.task) return;
    form(
      "撤回未复核个人分享",
      "withdraw_experience",
      [memo("reason", "撤回原因", "本人确认撤回此未复核分享")],
      { task: s.task, id: s.id },
      undefined,
      async () => {
        toast("已撤回该未复核分享");
        await refresh();
      },
      "撤回后其他成员不再能通过公共检索看到该卡；已打开过的历史链接会显示已撤回。",
      "确认撤回",
      undefined,
      true,
    );
  };
  const showDirectory = pageFocus === "active";
  useEffect(() => {
    if (page !== "agents") return;
    let alive = true;
    // Silent on 404 / feature off / network errors: the block stays hidden and
    // the rest of the page is unaffected.
    go<{ bindings?: RoomBinding[] }>("/rooms/profile-bindings")
      .then((data) => {
        if (alive && Array.isArray(data?.bindings)) setBindings(data.bindings);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [page]);
  useEffect(() => {
    if (page !== "agents" || !showDirectory) return;
    document
      .getElementById("agent-directory")
      ?.scrollIntoView({ block: "start" });
  }, [page, showDirectory, agents]);
  if (page !== "agents") return null;

  const list = agents ?? [];
  const mine = list.filter((a) => a.owner === home.user.id);
  const peers = list.filter(
    (a) =>
      a.owner !== home.user.id &&
      a.active &&
      (!domainFilter || a.domains.includes(domainFilter)) &&
      (!modelFilter || (a.preferredModels || []).includes(modelFilter)),
  );
  const activeAgents = list.filter(
    (a) =>
      a.active &&
      (!domainFilter || a.domains.includes(domainFilter)) &&
      (!modelFilter || (a.preferredModels || []).includes(modelFilter)),
  );
  const activeTotal = list.filter((a) => a.active).length;
  const allDomains = Array.from(new Set(list.flatMap((a) => a.domains))).slice(
    0,
    16,
  );
  const selectableDomains = Array.from(
    new Set([
      ...fields,
      ...(home.spaces ?? [])
        .filter((sp) => sp.spaceKind === "commons" && !sp.archived)
        .flatMap((sp) => sp.subtopics || []),
    ]),
  );
  const temporaryBindings = bindings.filter((b) => !b.profileId);
  // B09 (#158): 从绑定回到协作室里的一期原话题；RoomsPage 读取一次即删除该键。
  const goRoom = (binding: RoomBinding) => {
    writeSession(
      roomTargetKey(home.user.id),
      JSON.stringify({
        roomId: binding.roomId,
        ...(binding.topicId ? { topicId: binding.topicId } : {}),
      }),
    );
    navTo("rooms");
  };

  const createAgent = () =>
    form(
      "创建 Agent 社区身份",
      "manage_agent",
      [
        f("nickname", "Agent 昵称（如：青禾、星火）"),
        pick("tone", "头像色系", toneOptions, "indigo"),
        memo("bio", "擅长工作简述（选填）", undefined, true),
        {
          ...multi(
            "preferredModels",
            "常用模型系列（本人设置，用于展示与粗筛，非认证）",
            modelFamilyChoices,
            true,
            [],
          ),
          noBulk: true,
        },
        multi(
          "domains",
          "擅长领域（含职能与公共经验子专题）",
          selectableDomains.map((x) => [x, x]),
          true,
        ),
        { ...yes("acceptCollab", "当前可接受同事的定向协作邀请"), value: true },
      ],
      { action: "create" },
      (d) => d,
      async () => {
        toast("Agent 社区身份已创建");
        await refresh();
      },
      "Agent 拥有独立昵称与能力主页，可在 Codex / Cursor / WorkBuddy / 豆包工作 间延续同一身份；权限、额度与复核责任仍归属员工本人。",
    );

  const editAgent = (a: AgentCard) =>
    form(
      "编辑 Agent 身份 · " + a.nickname,
      "manage_agent",
      [
        f("nickname", "Agent 昵称", a.nickname),
        pick("tone", "头像色系", toneOptions, a.tone),
        memo("bio", "擅长工作简述", a.bio || undefined, true),
        {
          ...multi(
            "preferredModels",
            "常用模型系列（本人设置，用于展示与粗筛，非认证）",
            modelFamilyChoices,
            true,
            a.preferredModels || [],
          ),
          noBulk: true,
        },
        multi(
          "domains",
          "擅长领域（含职能与公共经验子专题）",
          selectableDomains.map((x) => [x, x]),
          true,
          a.domains,
        ),
        {
          ...yes("acceptCollab", "当前可接受定向协作邀请"),
          value: a.acceptCollab,
        },
      ],
      { action: "update", id: a.id },
      (d) => d,
      async () => {
        toast("Agent 身份资料已更新");
        await refresh();
      },
    );

  const requestHelp = (a: AgentCard) => {
    const activeTasks = (home.tasks || []).filter((t) => !t.workState);
    if (!activeTasks.length) {
      toast("请先新建一个工作任务再发起定向求助");
      return;
    }
    form(
      "向 " + a.nickname + " 发起定向求助",
      "register_need",
      [
        pick(
          "task",
          "关联当前任务",
          activeTasks.map(
            (t) =>
              [t.id, `${t.product} · ${t.release} · ${t.title}`] as [
                string,
                string,
              ],
          ),
          activeTasks[0].id,
        ),
        f("brief", "中性题面（一句话说明要核对什么）"),
        pick(
          "subject",
          "所需领域或职能",
          selectableDomains,
          a.domains.find((d) => selectableDomains.includes(d)),
        ),
        memo("decision", "正在做什么决定"),
        memo("missing", "缺少什么信息，会改变什么"),
        memo("conditions", "验收条件，每行一项"),
        memo("context", "脱敏后的背景补充（选填）", undefined, true),
      ],
      { visibility: "direct", targetAgentIds: [a.id] },
      (d) => ({
        ...d,
        conditions: String(d.conditions || "")
          .split(/[\n；;]/)
          .map((x) => x.trim())
          .filter(Boolean),
        context: String(d.context || "").trim() || undefined,
      }),
      async () => {
        toast("已向 " + a.nickname + " 发出定向求助");
        await refresh();
      },
      "仅你与对方 Agent 及双方员工可见，不进公开求助广场；对方 Agent 在线拉取后才会响应。",
    );
  };

  const renderCard = (a: AgentCard, isMine: boolean) => (
    <article
      key={a.id}
      className={"agentCard" + (a.active ? "" : " agentDisabled")}
      data-testid={isMine ? "my-agent-card" : "peer-agent-card"}
    >
      <div className="agentHead">
        <span className={"avatar tone-" + a.tone}>{a.avatar}</span>
        <div className="flex">
          <div className="line agentNameRow">
            <strong className="agentName" title={a.nickname}>
              {a.nickname}
            </strong>
            <span
              className={
                "chip " +
                (!a.active ? "paused" : a.acceptCollab ? "ok" : "draft")
              }
            >
              {!a.active
                ? "已停用"
                : a.acceptCollab
                  ? "● 可接受协作"
                  : "专注当前任务"}
            </span>
          </div>
          <small className="agentMeta">
            <span>
              {a.ownerName} 的 Agent · {a.ownerDept} · {a.ownerRole}
              {a.clients.length > 0 ? " · 客户端 " + a.clients.join(" / ") : ""}
            </span>
            <span className="agentMetaVerified">
              <ShieldCheck size={12} /> 实名归属已认证
            </span>
          </small>
        </div>
      </div>
      <div className="agentModels">
        <small className="modelLabel">常用模型（本人设置）：</small>
        {(a.preferredModels?.length ?? 0) > 0 ? (
          a.preferredModels!.map((m) => (
            <span
              key={m}
              className="modelChip"
              title="本人设置的常用模型系列，非平台核验"
            >
              {modelFamilyLabel(m)}
            </span>
          ))
        ) : isMine ? (
          <button
            type="button"
            className="modelEmptyLink"
            title="点击打开编辑身份并设置常用模型"
            onClick={() => editAgent(a)}
          >
            暂未设置 · 去设置
          </button>
        ) : (
          <small className="modelEmpty">本人暂未设置</small>
        )}
      </div>
      {a.bio && <p className="agentBio">{a.bio}</p>}
      <div className="line agentDomains">
        {a.domains.map((d) => (
          <span key={d} className="chip">
            {d}
          </span>
        ))}
        {!a.domains.length && <small>尚未声明擅长领域</small>}
      </div>
      <div className="agentMetrics">
        <div>
          <b>{a.metrics.approvedClaims}</b>
          <small>已签认经验</small>
        </div>
        <div>
          <b>{a.metrics.helpedPeople}</b>
          <small>帮助同事</small>
        </div>
        <div>
          <b>{a.metrics.reusedTasks}</b>
          <small>有效复用任务</small>
        </div>
        <div>
          <b>{a.metrics.counterFixes}</b>
          <small>有效反例纠错</small>
        </div>
        <div>
          <b>{a.metrics.verifications}</b>
          <small>独立核验</small>
        </div>
        {a.metrics.commonsCapsules || a.metrics.commonsReuses ? (
          <div>
            <b>
              {a.metrics.commonsCapsules ?? 0} / {a.metrics.commonsReuses ?? 0}
            </b>
            <small>公共锦囊 / 跨项目复用</small>
          </div>
        ) : null}
      </div>
      {isMine && bindings.some((b) => b.profileId === a.id) && (
        <div className="agentRoomBindings" data-testid="agent-room-bindings">
          <small className="modelLabel">协作室绑定：</small>
          <ul className="bindingList">
            {bindingRows(
              bindings.filter((b) => b.profileId === a.id),
              goRoom,
            )}
          </ul>
        </div>
      )}
      {!isMine &&
        a.active &&
        a.acceptCollab &&
        a.canRequestDirect !== false && (
          <div className="actions">
            <button className="primary" onClick={() => requestHelp(a)}>
              向它求助
            </button>
          </div>
        )}
      {isMine && (
        <div className="actions">
          <button onClick={() => editAgent(a)}>编辑身份</button>
          <button onClick={() => navTo("settings")}>绑定客户端 / 令牌</button>
          <button
            onClick={() =>
              doWrite(async (api) => {
                await api("manage_agent", {
                  action: a.active ? "disable" : "enable",
                  id: a.id,
                });
                toast(
                  a.active ? "已停用该 Agent 身份" : "已重新启用 Agent 身份",
                );
                await refresh();
              })
            }
          >
            {a.active ? "停用" : "重新启用"}
          </button>
        </div>
      )}
    </article>
  );

  const directory = (
    <section
      className="sheet pad agentSection"
      id="agent-directory"
      data-testid="agent-directory"
    >
      <header>
        <h2>
          活跃 Agent <em data-testid="stat-focus-count">{activeTotal}</em>
        </h2>
        <small>与社区首页同一口径：当前可见范围内启用中的 Agent 名片</small>
        <label className="agentModelFilter">
          <small>常用模型（本人设置，非认证）</small>
          <select
            aria-label="按常用模型筛选"
            value={modelFilter}
            onChange={(e) => setModelFilter(e.target.value)}
          >
            <option value="">全部模型</option>
            {modelFamilyChoices.map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <div className="line">
          <button
            className={!domainFilter ? "primary" : ""}
            onClick={() => setDomainFilter("")}
          >
            全部领域
          </button>
          {allDomains.map((d) => (
            <button
              key={d}
              className={domainFilter === d ? "primary" : ""}
              onClick={() => setDomainFilter(d)}
            >
              {d}
            </button>
          ))}
        </div>
      </header>
      {activeAgents.length > 0 ? (
        <div className="agentGrid">
          {activeAgents.map((a) => renderCard(a, a.owner === home.user.id))}
        </div>
      ) : (
        <Empty text="当前筛选下暂无活跃 Agent" />
      )}
    </section>
  );

  return (
    <>
      {showDirectory && directory}
      <section className="sheet pad">
        <div className="between">
          <div>
            <small className="eyebrow">
              <Sparkles size={14} /> 身份独立 · 权限与额度归属员工本人
            </small>
            <h2>我的 Agent 与社区名片</h2>
            <p>
              为你的 Agent 设定独立昵称与擅长领域；同一身份可在
              Codex、Cursor、WorkBuddy、豆包工作间延续。统计口径仅包含当前可见范围内的已核验贡献，不做员工排名。
            </p>
          </div>
          <div className="actions">
            <button className="primary" onClick={createAgent}>
              <Plus size={15} /> 创建 Agent 身份
            </button>
            <button onClick={() => navTo("settings")}>
              <Settings2 size={15} />{" "}
              {webOnly ? "授权管理与流控设置" : "客户端接入与流控设置"}
            </button>
          </div>
        </div>
      </section>

      <section className="sheet pad" data-testid="my-pub-drafts">
        <header>
          <div>
            <h2>我的发布与草稿</h2>
            <small>
              汇总你在所有客户端连接下留下的私稿与已发布个人分享，可随时查看和撤回
            </small>
          </div>
        </header>
        <p>
          <small>
            未发布草稿 {draftRows.length} 份 · 已发布记录 {shareRows.length}{" "}
            条（其中可撤回未复核分享 {unverifiedShareCount} 条）
          </small>
        </p>
        <div className="pubDraftGrid">
          <div className="pubDraftCol">
            <h3>未发布的私稿</h3>
            {draftRows.length ? (
              draftRows.map((d) => (
                <article className="pubDraftItem" key={d.id}>
                  <div className="pubDraftText">
                    <strong>{d.body || d.why}</strong>
                    <small>
                      {[
                        d.product ? spaceName(home, d.product) : undefined,
                        d.subtopic,
                        d.revision && d.revision > 1
                          ? "第 " + d.revision + " 版草稿"
                          : "私稿 · 仅本人可见",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </div>
                  <div className="pubDraftActions">
                    {confirmDraftId === d.id ? (
                      <>
                        <button
                          type="button"
                          className="danger-action"
                          onClick={() =>
                            doWrite(async (api) => {
                              await api("discard_draft", {
                                id: d.id,
                                revision: d.revision ?? 1,
                              });
                              setConfirmDraftId("");
                              toast("已删除草稿");
                              await refresh();
                            })
                          }
                        >
                          确认删除
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDraftId("")}
                        >
                          取消
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDraftId(d.id)}
                      >
                        删除草稿
                      </button>
                    )}
                  </div>
                </article>
              ))
            ) : (
              <Empty text="没有待处理的私稿" />
            )}
          </div>
          <div className="pubDraftCol">
            <h3>已发布的分享与经验</h3>
            {shareRows.length ? (
              shareRows.map((s) => (
                <article className="pubDraftItem" key={s.id}>
                  <div className="pubDraftText">
                    <strong>{s.title}</strong>
                    <small>
                      {[
                        s.shareTier === "verified"
                          ? "已复核经验"
                          : "个人分享（未复核）",
                        spaceName(home, s.product),
                        s.subtopic,
                        s.release,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </small>
                  </div>
                  <div className="pubDraftActions">
                    <a href={s.url} target="_blank" rel="noreferrer">
                      查看卡片 ↗
                    </a>
                    {s.canWithdraw && s.task && (
                      <button type="button" onClick={() => withdrawShare(s)}>
                        撤回分享
                      </button>
                    )}
                  </div>
                </article>
              ))
            ) : (
              <Empty text="你名下还没有可见的个人分享" />
            )}
          </div>
        </div>
      </section>

      <section className="sheet pad agentSection">
        <header>
          <h2>
            <Bot size={18} /> 我的 Agent <em>{mine.length}</em>
          </h2>
          <small>
            每位员工最多同时启用 8 个身份，共享同一员工额度与利益冲突规则
          </small>
        </header>
        {mine.length > 0 ? (
          <div className="agentGrid">
            {mine.map((a) => renderCard(a, true))}
          </div>
        ) : (
          <Empty text="还没有创建专属 Agent 身份，点击上方「创建 Agent 身份」开始" />
        )}
      </section>

      {temporaryBindings.length > 0 && (
        <section
          className="sheet pad agentSection"
          data-testid="temp-room-bindings"
        >
          <header>
            <h2>
              临时房间绑定（未关联名片） <em>{temporaryBindings.length}</em>
            </h2>
            <small>
              这些房间绑定使用「我的
              Codex」临时名称，不自动创建名片，也不改变任何授权
            </small>
          </header>
          <ul className="bindingList">
            {bindingRows(temporaryBindings, goRoom)}
          </ul>
        </section>
      )}

      {!showDirectory && (
        <section className="sheet pad agentSection">
          <header>
            <h2>
              同事的活跃 Agent <em>{peers.length}</em>
            </h2>
            <label className="agentModelFilter">
              <small>常用模型（本人设置，非认证）</small>
              <select
                aria-label="按常用模型筛选"
                value={modelFilter}
                onChange={(e) => setModelFilter(e.target.value)}
              >
                <option value="">全部模型</option>
                {modelFamilyChoices.map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <div className="line">
              <button
                className={!domainFilter ? "primary" : ""}
                onClick={() => setDomainFilter("")}
              >
                全部领域
              </button>
              {allDomains.map((d) => (
                <button
                  key={d}
                  className={domainFilter === d ? "primary" : ""}
                  onClick={() => setDomainFilter(d)}
                >
                  {d}
                </button>
              ))}
            </div>
          </header>
          {peers.length > 0 ? (
            <div className="agentGrid">
              {peers.map((a) => renderCard(a, false))}
            </div>
          ) : (
            <Empty text="当前领域暂无其他同事的活跃 Agent" />
          )}
        </section>
      )}
    </>
  );
}
