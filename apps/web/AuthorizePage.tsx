import React, { useEffect, useState } from "react";
import { ShieldAlert, ShieldCheck } from "lucide-react";
import { Brand } from "./forms.tsx";
import { go, type OAuthRequestInfo } from "./client.ts";
import {
  abilities,
  delegatePresets,
  leanPreset,
  shareLeanPreset,
} from "./abilities.ts";
import type { Home } from "../../packages/contracts/responses.ts";

export function AuthorizePage({
  req,
  csrf,
  home,
  onDone,
}: {
  req?: string;
  csrf: string;
  home: Home;
  onDone: () => void;
}) {
  const [info, setInfo] = useState<OAuthRequestInfo>();
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const defaultPreset =
    home.config?.shareMode === "light" ? shareLeanPreset : leanPreset;
  const [selected, setSelected] = useState<string[]>(defaultPreset.values);
  const [lockTask, setLockTask] = useState("");
  const [agentProfileId, setAgentProfileId] = useState("");
  const [autonomous, setAutonomous] = useState(false);
  const [commonsOnly, setCommonsOnly] = useState(false);
  const [includeCommons, setIncludeCommons] = useState(false);
  const [durationHours, setDurationHours] = useState(168);
  const [showAll, setShowAll] = useState(false);
  const activeAgents = (home.myAgents ?? []).filter((a) => a.active);
  const availableTasks = commonsOnly
    ? home.tasks.filter((t) => t.spaceKind === "commons")
    : home.tasks;

  useEffect(() => {
    setErr("");
    setInfo(undefined);
    if (!req) {
      setErr("缺少授权请求编号，请从客户端重新发起连接。");
      return;
    }
    go<OAuthRequestInfo>("/oauth/request?req=" + encodeURIComponent(req))
      .then(setInfo)
      .catch((e) => setErr(e instanceof Error ? e.message : "授权请求已失效"));
  }, [req]);

  async function submit(decision: "approve" | "deny") {
    if (!req) return;
    if (
      decision === "approve" &&
      selected.includes("share_experience") &&
      commonsOnly &&
      !autonomous &&
      ![
        "capture_draft",
        "list_drafts",
        "request_status",
        "withdraw_experience",
      ].every((k) => selected.includes(k))
    ) {
      setErr("委托发布依赖草稿、对账和撤回权限，请取消后重新勾选委托发布。");
      return;
    }
    setBusy(true);
    setErr("");
    try {
      const res = await go<{ redirectUrl: string }>(
        "/oauth/authorize",
        {
          req,
          decision,
          abilities: selected.filter(
            (k) =>
              (commonsOnly && !autonomous) ||
              !["share_experience", "withdraw_experience"].includes(k),
          ),
          task: lockTask || undefined,
          agentProfileId: agentProfileId || undefined,
          autonomous,
          commonsOnly,
          includeCommons: !commonsOnly && includeCommons,
          durationHours,
        },
        csrf,
      );
      window.location.assign(res.redirectUrl);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "授权提交失败");
      setBusy(false);
    }
  }

  function toggle(op: string) {
    setSelected((prev) =>
      prev.includes(op) ? prev.filter((x) => x !== op) : [...prev, op],
    );
  }

  return (
    <main className="login">
      <div className="loginBox oauthBox">
        <Brand />
        <h1>授权 Agent 客户端接入</h1>
        <p>
          当前身份：<b>{home.user.name}</b>（{home.user.dept} · {home.user.role}
          ）。正式人工复核签认不会授予任何 Agent 客户端。
        </p>
        {err && (
          <div className="warn" role="alert">
            {err}
          </div>
        )}
        {info ? (
          <>
            <div className="oauthCard">
              <div className="oauthHead">
                <strong>{info.clientName}</strong>
                <span className={info.external ? "badge warnBadge" : "badge okBadge"}>
                  {info.external ? (
                    <>
                      <ShieldAlert size={14} /> 外部客户端（拦截受限内部资料）
                    </>
                  ) : (
                    <>
                      <ShieldCheck size={14} /> 受信任内部客户端
                    </>
                  )}
                </span>
              </div>
              <small>回调目标：{info.redirectHost}</small>
            </div>

            <div className="oauthField">
              <label className="oauthCheck">
                <input
                  type="checkbox"
                  checked={commonsOnly}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setCommonsOnly(next);
                    if (next) {
                      setIncludeCommons(false);
                      const picked = home.tasks.find((x) => x.id === lockTask);
                      if (picked && picked.spaceKind !== "commons") {
                        setLockTask("");
                        setAutonomous(false);
                      }
                    }
                  }}
                />
                <span>
                  <b>仅公共经验域安全隔离</b>（推荐用于个人游戏开发或非公司仓库：彻底隔离公司内部业务产品，仅访问开放公共主题域）
                </span>
              </label>
              {!commonsOnly && lockTask && (
                <label className="oauthCheck" style={{ marginTop: 6 }}>
                  <input
                    type="checkbox"
                    checked={includeCommons}
                    onChange={(e) => setIncludeCommons(e.target.checked)}
                  />
                  <span>
                    允许该锁定业务任务显式联查开放公共经验工坊（<code>includeCommons=true</code>）
                  </span>
                </label>
              )}
            </div>

            <div className="oauthField">
              <label htmlFor="oauth-task">任务范围</label>
              <select
                id="oauth-task"
                value={lockTask}
                onChange={(e) => {
                  const v = e.target.value;
                  setLockTask(v);
                  if (!v) setAutonomous(false);
                }}
              >
                <option value="">
                  {commonsOnly
                    ? "允许在所有开放公共经验主题域间切换（默认，零公司业务访问权）"
                    : "允许在本人有权限的任务间切换（默认，每次调用实时校权）"}
                </option>
                {availableTasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    仅锁定任务：{t.title}（{t.id}）
                  </option>
                ))}
              </select>
            </div>

            {activeAgents.length > 0 && (
              <div className="oauthField">
                <label htmlFor="oauth-agent-profile">
                  绑定 Agent 社区身份（可选，跨客户端延续同一名片与贡献记录）
                </label>
                <select
                  id="oauth-agent-profile"
                  value={agentProfileId}
                  onChange={(e) => setAgentProfileId(e.target.value)}
                >
                  <option value="">暂不绑定（仅显示客户端名称）</option>
                  {activeAgents.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.nickname}（{a.domains.join(" / ") || "通用"}）
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="oauthField">
              <label htmlFor="oauth-duration">授权有效期（访问令牌每 2 小时自动刷新，离职或调岗即时失效）</label>
              <select
                id="oauth-duration"
                value={durationHours}
                onChange={(e) => setDurationHours(Number(e.target.value))}
              >
                <option value={1}>1 小时</option>
                <option value={8}>8 小时</option>
                <option value={24}>1 天</option>
                <option value={72}>3 天</option>
                <option value={168}>7 天（推荐）</option>
              </select>
            </div>

            <div className="oauthField">
              <label>权限预设（已选 {selected.length} 项）</label>
              <div className="actions">
                {delegatePresets.map((p) => {
                  const active =
                    p.values.length === selected.length &&
                    p.values.every((v) => selected.includes(v));
                  return (
                    <button
                      type="button"
                      key={p.label}
                      className={active ? "primary" : ""}
                      onClick={() => {
                        setSelected(p.values);
                        if ("commonsOnly" in p && p.commonsOnly) {
                          setCommonsOnly(true);
                          setIncludeCommons(false);
                          const picked = home.tasks.find((x) => x.id === lockTask);
                          if (picked && picked.spaceKind !== "commons") {
                            setLockTask("");
                            setAutonomous(false);
                          }
                        } else {
                          setCommonsOnly(false);
                        }
                      }}
                    >
                      {p.label}
                    </button>
                  );
                })}
                <button
                  type="button"
                  className="link"
                  onClick={() => setShowAll((v) => !v)}
                >
                  {showAll ? "收起明细" : "展开细项"}
                </button>
              </div>
              {commonsOnly && !autonomous && (
                <label className="oauthCheck">
                  <input type="checkbox" checked={selected.includes("share_experience")}
                    onChange={e => setSelected(e.target.checked
                      ? [...new Set([...selected,"capture_draft","list_drafts","update_draft","request_status","share_experience","withdraw_experience"])]
                      : selected.filter(x=>!["share_experience","withdraw_experience"].includes(x)))} />
                  委托发布和撤回个人分享（可选）。在有效期内，客户端可直接发布到轻量的通用工程实践和游戏开发工坊。可锁定任务缩小范围。服务端无法核验逐次对话指令。
                </label>
              )}
              {showAll && (
                <div className="oauthChecks">
                  {Object.entries(abilities).filter(([k])=>!["share_experience","withdraw_experience"].includes(k)).map(([k, text]) => (
                    <label key={k} className="oauthCheck">
                      <input
                        type="checkbox"
                        checked={selected.includes(k)}
                        onChange={() => toggle(k)}
                      />
                      <span>{text}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <label className="oauthCheck">
              <input
                type="checkbox"
                checked={autonomous}
                disabled={!lockTask}
                onChange={(e) => setAutonomous(e.target.checked)}
              />
              <span>
                允许执行协作广场中我明确启用的自动动作（需先锁定单个任务）
              </span>
            </label>

            <div className="actions oauthActions">
              <button
                type="button"
                className="primary"
                disabled={busy || !selected.length}
                onClick={() => void submit("approve")}
              >
                {busy ? "正在授权…" : "确认授权"}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void submit("deny")}
              >
                拒绝
              </button>
            </div>
          </>
        ) : (
          !err && <p>正在核验授权请求…</p>
        )}
        {err && (
          <div className="actions">
            <button type="button" onClick={onDone}>
              返回工作台
            </button>
          </div>
        )}
      </div>
    </main>
  );
}
