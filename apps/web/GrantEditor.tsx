import { useRef, useState, useEffect } from "react";
import {
  BookOpen,
  MessagesSquare,
  Share2,
  SlidersHorizontal,
  Check,
} from "lucide-react";
import { abilities, delegatePresets } from "./abilities.ts";
import {
  canSuggest,
  grantPlan,
  initialChoice,
  publicScope,
  publicTask,
  publishKeys,
  readPreset,
  purposes,
  type Purpose,
  type Choice,
} from "./grantPlan.ts";
import type { Home } from "../../packages/contracts/responses.ts";
import { grantTaskName } from "./presentation.tsx";
import { go, newId, type Result } from "./client.ts";
import "./grant.css";

type Payload = ReturnType<typeof grantPlan>["payload"];
const icons = {
  read: BookOpen,
  daily: MessagesSquare,
  public: Share2,
  custom: SlidersHorizontal,
};
const dates: Record<number, string> = {
  1: "1 小时",
  8: "8 小时",
  24: "1 天",
  72: "3 天",
  168: "7 天",
};
const commonHours = [24, 72, 168];
export function AccessSummary({ actions }: { actions: string[] }) {
  return (
    <details className="accessDetails">
      <summary>查看权限明细（{actions.length} 项）</summary>
      <ul>
        {actions.map((key) => (
          <li key={key}>{abilities[key] || key}</li>
        ))}
      </ul>
    </details>
  );
}
export function GrantEditor({
  home,
  manual = false,
  task = "",
  client = "",
  initial,
  initialChosen,
  submitText,
  cancelText,
  hideDuration = false,
  approve,
  decline,
}: {
  home: Home;
  manual?: boolean;
  task?: string;
  client?: string;
  initial?: Partial<Choice>;
  initialChosen?: boolean;
  submitText?: string;
  cancelText?: string;
  hideDuration?: boolean;
  approve: (data: Payload, name: string, feedbackConsent: boolean) => Promise<void>;
  decline: () => Promise<void> | void;
}) {
  const [v, set] = useState(() => ({
    ...initialChoice(manual, task),
    ...(initial || {}),
  }));
  const [chosen, setChosen] = useState(initialChosen ?? manual);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const submitting = useRef(false);
  const feedbackInput = useRef<HTMLInputElement>(null);
  const [feedbackCleared, setFeedbackCleared] = useState(false);
  const plan = grantPlan(home, v, manual);
  const data = plan.payload;
  const feedbackAllowed = chosen && canSuggest(v);
  const feedbackOn = data.abilities.includes("submit_suggestion");
  const update = (patch: Partial<Choice>, clearFeedback = false) => {
    setError("");
    const next = { ...v, ...patch };
    // A change of publishing preset must not reset independent feedback consent.
    // Crossing a task/read-only boundary always requires a new opt-in.
    if (!canSuggest(next) || clearFeedback) {
      if (v.suggestions) setFeedbackCleared(true);
      next.suggestions = false;
    } else if (patch.suggestions !== undefined) {
      setFeedbackCleared(false);
    }
    set(next);
  };
  const reset = (patch: Partial<Choice>, clearFeedback = false) =>
    update({
      publish: false, publishSpaces:undefined,
      autonomous: false,
      includeCommons: false,
      ...patch,
    }, clearFeedback);
  const profiles = home.myAgents?.filter((a) => a.active) ?? [];
  const tasks = home.tasks.filter(
    (t) => v.purpose !== "public" || publicTask(home, t),
  );
  const choose = (purpose: Purpose) => {
    setChosen(true);
    if (purpose === v.purpose) return;
    reset({
      purpose,
      ...(purpose === "public" ? publicScope(home, v) : {}),
      custom: initialChoice(false, "").custom,
    });
  };
  const changeScope = (scope: Choice["scope"]) =>
    scope !== v.scope &&
    reset({
      scope,
      task: scope === "task" && tasks.some((t) => t.id === task) ? task : "",
    });
  const scopeText = plan.task
    ? "仅限任务「" + grantTaskName(home, plan.task.id) + "」"
    : v.scope === "task"
      ? "尚未选择任务"
      : data.commonsOnly
        ? "仅开放的公共经验工坊"
        : "本人有权限的任务";
  const allPublic = { ...v, purpose: "public" as const, scope: "commons" as const, task: "", autonomous: false, includeCommons: false };
  const eligible = grantPlan(home, allPublic, manual).available;
  function chooseAll(withFeedback: boolean) {
    setChosen(true);
    reset({
      purpose: "public", scope: "commons", task: "",
      publish: true, publishSpaces: [...eligible],
      ...(withFeedback ? { suggestions: true } : {}),
    });
  }
  const valid = chosen && !plan.error && (!manual || !!name.trim());
  async function submit(yes: boolean) {
    if (submitting.current || (yes && !valid)) return;
    const checked = feedbackAllowed && feedbackInput.current?.checked === true;
    if (yes) {
      if (checked !== feedbackOn || checked !== !!v.suggestions ||
          (checked && (!data.abilities.includes("search_suggestions") ||
            !data.abilities.includes("request_status")))) {
        setError("自动反馈选择与授权内容不一致，请重新选择后再确认。");
        return;
      }
    }
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      if (yes) await approve(data, name.trim(), checked);
      else await decline();
    } catch (e) {
      setError(e instanceof Error ? e.message : "授权失败，请检查连接。");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="grantEditor" aria-busy={busy}>
      <fieldset disabled={busy} className="grantFields">
        {manual && (
          <label className="grantField">
            客户端名称
            <input
              autoComplete="off"
              maxLength={80}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 Codex"
            />
          </label>
        )}
        <fieldset className="grantStep">
          <legend>1　允许做什么？</legend>
          {!manual && v.scope !== "task" && eligible.length > 0 && (
            <>
              <button type="button" className="grantAll" aria-label={`选择直发全部 ${eligible.length} 个公共域`} onClick={() => chooseAll(false)}>
                <b>选择直发全部 {eligible.length} 个公共域</b>
                <small>可发布和撤回个人分享，不改变自动反馈选择。</small>
              </button>
              <button type="button" className="grantAll" onClick={() => chooseAll(true)}>
                <b>选择 {eligible.length} 域直发并开启自动反馈</b>
                <small>同时允许向管理员反馈脱敏的星环使用问题。下方可取消，确认后才生效。</small>
              </button>
            </>
          )}
          <div className="grantChoices">
            {(Object.keys(purposes) as Purpose[]).map((p) => {
              const Icon = icons[p];
              const selected = chosen && p === v.purpose;
              return (
                <button
                  key={p}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => choose(p)}
                >
                  <Icon size={18} />
                  <span>
                    <b>{purposes[p][0]}</b>
                    <small>{purposes[p][1]}</small>
                  </span>
                  {selected && <Check size={17} />}
                </button>
              );
            })}
          </div>
          {v.purpose === "custom" && (
            <div className="customActions">
              <label className="grantField">
                从常用组合开始
                <select
                  value=""
                  onChange={(e) => {
                    const preset = delegatePresets.find(
                      (p) => p.label === e.target.value,
                    );
                    if (preset)
                      reset({
                        custom: preset.values,
                        ...("commonsOnly" in preset
                          ? publicScope(home, v)
                          : {}),
                      }, preset === readPreset);
                  }}
                >
                  <option value="" disabled>
                    选择组合后可逐项调整
                  </option>
                  {delegatePresets.map((p) => (
                    <option key={p.label}>{p.label}</option>
                  ))}
                </select>
              </label>
              <details open>
                <summary>逐项调整</summary>
                <div className="grantChecks">
                  {Object.entries(abilities)
                    .filter(([k]) => k!=="submit_suggestion" && !publishKeys.includes(k))
                    .map(([k, text]) => (
                      <label key={k}>
                        <input
                          type="checkbox"
                          checked={data.abilities.includes(k)}
                          disabled={
                            plan.dependencies.includes(k) ||
                            (v.scope === "task" && k === "create_task")
                          }
                          onChange={(e) =>
                            update({
                              custom: e.target.checked
                                ? [...v.custom, k]
                                : v.custom.filter((x) => x !== k),
                            })
                          }
                        />
                        {text}
                      </label>
                    ))}
                </div>
              </details>
            </div>
          )}
        </fieldset>
        <fieldset className="grantStep">
          <legend>2　允许访问哪里？</legend>
          <div className="grantSegments">
            {!manual && (
              <button
                type="button"
                aria-pressed={v.scope === "all"}
                onClick={() => changeScope("all")}
              >
                本人有权限的任务
              </button>
            )}
            <button
              type="button"
              aria-pressed={v.scope === "task"}
              onClick={() => changeScope("task")}
            >
              指定任务
            </button>
            <button
              type="button"
              aria-pressed={v.scope === "commons"}
              onClick={() => changeScope("commons")}
            >
              仅公共工坊
            </button>
          </div>
          {v.scope === "task" && (
            <label className="grantField">
              任务范围
              <select
                value={v.task}
                onChange={(e) => reset({ task: e.target.value })}
              >
                <option value="">请选择任务</option>
                {tasks.map((t) => (
                  <option key={t.id} value={t.id}>
                    {grantTaskName(home, t.id)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div>
            <small className="grantScopeHint">
              {v.scope === "task"
                ? "只允许操作下方选中的这一个任务：其他任务操作、跨任务发单和新建任务（create_task）都不可用。"
                : v.scope === "commons"
                  ? "只访问开放的公共经验主题域，完全不能访问公司内部业务产品；可在公共域内建任务和跨域协作。"
                  : "可在您有权限的多个任务上执行已勾选的操作，也可新建任务和跨任务发定向求助。"}
            </small>
          </div>
          {data.commonsOnly && <small>不允许访问公司内部业务产品。</small>}
          {plan.task && !data.commonsOnly && (
            <label className="grantCheck">
              <input
                type="checkbox"
                checked={v.includeCommons}
                onChange={(e) => update({ includeCommons: e.target.checked })}
              />
              允许该业务任务联查公共工坊
            </label>
          )}
          {plan.canPublish && (
            <label className="grantCheck publishOption">
              <input
                type="checkbox"
                checked={plan.direct}
                onChange={(e) => update({ publish: e.target.checked,publishSpaces:e.target.checked?plan.selected:undefined })}
              />
              <span>
                <b>委托发布和撤回个人分享</b>
                <small>
                  仅限下方列出的轻量公共域。有效期内无需逐次网页确认，服务端无法核对聊天指令。只能撤回本次委托发布且尚未复核的分享。
                </small>
              </span>
            </label>
          )}
          {plan.canPublish && v.publish && <div className="row">
            <span aria-live="polite">已选 {plan.selected.length} / {plan.available.length} 个直发域</span>
            <button type="button" onClick={()=>update({publishSpaces:[...plan.available]})}>全选当前可用域</button>
            <button type="button" onClick={()=>update({publishSpaces:[]})}>清空选择</button>
          </div>}
          {plan.canPublish&&<div className="grantChecks">{plan.available.map(id=>
            <label key={id}><input type="checkbox" disabled={!v.publish} checked={plan.direct&&plan.selected.includes(id)}
            onChange={e=>update({publishSpaces:e.target.checked?[...plan.selected,id]:plan.selected.filter(x=>x!==id)})}/>{home.catalog.find(x=>x.product===id)?.name||id}</label>)}</div>}
          {plan.canPublish && (
            <div className="grantConsequences">
              <b>开启直发后的后果与边界</b>
              <ul>
                <li>
                  Agent 可以：在勾选域内把整理好的锦囊直接发布为「个人分享」（未经独立复核），并撤回其中尚未被复核的部分。
                </li>
                <li>
                  本次直发域：{plan.selected.length
                    ? plan.selected.map((id) => home.catalog.find((x) => x.product === id)?.name || id).join("、")
                    : "尚未勾选任何直发域（未选域不会直发）"}。
                </li>
                <li>
                  不能做的事：不能代替你签认正式经验；每次直发不会在「我的待办」里发提醒通知你（直发不写待办）。
                </li>
                <li>
                  事后抓手：可在网页「我的 Agent → 我的发布与草稿」查看并撤回本人未复核分享；撤销授权只停止后续调用，不会自动撤回已发布的分享。
                </li>
              </ul>
            </div>
          )}
          {v.purpose === "public" && !plan.error && !plan.canPublish && (
            <small>当前范围不支持委托直发，可以整理草稿。</small>
          )}
        </fieldset>
        {!hideDuration && (
        <fieldset className="grantStep">
          <legend>3　授权多久？</legend>
          <div className="grantSegments">
            {commonHours.map((h) => (
              <button
                type="button"
                key={h}
                aria-pressed={v.hours === h}
                onClick={() => update({ hours: h })}
              >
                {dates[h]}
              </button>
            ))}
            <select
              aria-label="更短期限"
              value={commonHours.includes(v.hours) ? "" : v.hours}
              onChange={(e) => update({ hours: Number(e.target.value) })}
            >
              <option value="" disabled>
                更短
              </option>
              <option value="1">1 小时</option>
              <option value="8">8 小时</option>
            </select>
          </div>
        </fieldset>
        )}
        {hideDuration && (
          <p className="grantRevokeNote">
            原地更新只修改权限范围、任务范围与绑定名片；有效期保持原连接不变，不更换访问令牌。
          </p>
        )}
        {(profiles.length > 0 || plan.canAuto) && (
          <details className="grantAdvanced" open={hideDuration || undefined}>
            <summary>更多设置（Agent 名片绑定与自动协作）</summary>
            {profiles.length > 0 && (
              <div>
                <label className="grantField">
                  绑定 Agent 社区身份
                  <select
                    aria-label="绑定 Agent 社区身份"
                    value={v.profile}
                    onChange={(e) => update({ profile: e.target.value })}
                  >
                    <option value="">仅显示客户端名称（不绑定名片）</option>
                    {profiles.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.nickname} · {a.domains.join(" / ") || "通用"}
                      </option>
                    ))}
                  </select>
                </label>
                <small>
                  发起定向求助需要绑定发送方名片；经 MCP 接收定向邀请需要绑定受邀的那张名片。选「不绑定名片」则凭据只代表员工本人身份。
                </small>
              </div>
            )}
            {plan.canAuto && (
              <label className="grantCheck">
                <input
                  type="checkbox"
                  checked={v.autonomous}
                  onChange={(e) =>
                    update({ autonomous: e.target.checked, publish: false })
                  }
                />
                允许协作广场自动动作，开启后关闭个人分享直发
              </label>
            )}
          </details>
        )}
      </fieldset>
      <div className="grantSummary" data-testid="grant-summary">
        {!chosen ? <strong>请先选择用途，尚未授予任何权限。</strong> : <>
        <div aria-live="polite">
          <strong>
            {(manual ? name.trim() : client) || "该客户端"} · {hideDuration ? "有效期不变" : dates[v.hours]}
          </strong>
          <p>
            {scopeText}
            {data.includeCommons ? "，可联查公共工坊" : ""}。
            {plan.profile ? "使用身份「" + plan.profile.nickname + "」。" : ""}
            {v.purpose === "read"
              ? "只可查阅，不会登记取用。"
              : v.purpose === "daily"
                ? "可参与讨论和保存私稿。"
                : v.purpose === "public"
                  ? "可核验取用、讨论和整理私稿。"
                  : "按下方明细执行。"}
            {plan.direct
              ? "允许直接发布和撤回个人分享。直发范围："+(plan.selected.map(id=>home.catalog.find(x=>x.product===id)?.name||id).join("、")||"未选择")+"。"
              : "不能直接发布个人分享。"}
            {data.autonomous ? "已开启协作广场自动动作。" : ""}
            {data.abilities.includes("create_task") ? "可创建个人任务。" : ""}
            不能代替本人签认。
          </p>
        </div>
        {v.purpose === "custom" ? (
          <ul>
            {data.abilities.map((k) => (
              <li key={k}>{abilities[k]}</li>
            ))}
          </ul>
        ) : (
          <AccessSummary actions={data.abilities} />
        )}
        </>}
      </div>
      {chosen && (
        <div className="grantFeedback">
          {feedbackAllowed && (
            <label className="grantCheck">
              <input
                ref={feedbackInput}
                type="checkbox"
                disabled={busy}
                checked={!!v.suggestions}
                onChange={(e) => update({ suggestions: e.target.checked })}
              />
              <span>
                <b>允许自动反馈星环使用问题</b>
                <small>仅向管理员发送脱敏的操作障碍和复现步骤。每人每天最多新增一条，每周三条，不公开发帖。</small>
                <small>
                  后果：Agent 遇到使用问题时无需逐次问你即可提交。「已脱敏」由提交方声明（服务端另拦截链接、@、IP、本机路径与常见密钥格式）；取消勾选可停止后续反馈，已提交给管理员的记录暂不支持自助撤回。
                </small>
              </span>
            </label>
          )}
          <div role="status">
            {feedbackOn ? "自动反馈已开启" : feedbackAllowed ? "自动反馈未开启" : "自动反馈在仅查阅或指定任务时不可用"}
            {feedbackCleared && "。已清除之前的选择，如需开启请重新勾选。"}
          </div>
        </div>
      )}
      <p className="grantRevokeNote">
        授权可随时在「接入与设置」撤销或断开连接：撤销会立即停止后续调用，但不会自动撤回已经发布的分享。已发布分享请在「我的 Agent → 我的发布与草稿」单独撤回。
      </p>
      {(error || plan.error) && (
        <div className="warn" role="alert">
          {error || plan.error}
        </div>
      )}
      <div className="grantActions">
        <button
          type="button"
          disabled={busy}
          onClick={() => void submit(false)}
        >
          {cancelText || (manual ? "取消" : "拒绝")}
        </button>
        <button
          type="button"
          className="primary"
          disabled={!valid || busy}
          onClick={() => void submit(true)}
        >
          {busy ? "正在处理…" : submitText || (manual ? "确认生成令牌" : !chosen ? "请先选择用途" : plan.direct ? `确认授权直发 ${plan.selected.length} 个域` : v.purpose === "read" ? "确认仅查阅" : v.purpose === "public" ? "确认授权（不含直发）" : "确认授权")}
          {!busy && feedbackOn && !submitText && "（含自动反馈）"}
        </button>
      </div>
    </div>
  );
}

export function ManualGrant({
  home,
  task,
  csrf,
  close,
  issued,
}: {
  home: Home;
  task: string;
  csrf: string;
  close: () => void;
  issued: (token: string, expires: number) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<{
    signature: string;
    body: Record<string, unknown>;
  } | null>(null);
  useEffect(() => {
    const d = dialog.current!;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      className="manualGrant"
      aria-labelledby="manual-title"
      onCancel={(e) => {
        e.preventDefault();
        if (!dialog.current?.querySelector('[aria-busy="true"]')) close();
      }}
    >
      <header>
        <h2 id="manual-title">手动授权</h2>
      </header>
      <GrantEditor
        home={home}
        manual
        task={task}
        decline={close}
        approve={async ({ durationHours, ...p }, agent) => {
          const signature = JSON.stringify({ p, agent, durationHours });
          if (pending.current?.signature !== signature)
            pending.current = {
              signature,
              body: {
                ...p,
                agent,
                expires: Date.now() + durationHours * 3600000,
                request: newId(),
              },
            };
          const result = await go<Result>(
            "/api/delegate",
            pending.current.body,
            csrf,
          );
          if (!result.token || !result.expires)
            throw Error("未收到令牌，请核对已有授权。");
          issued(result.token, result.expires);
        }}
      />
    </dialog>
  );
}
