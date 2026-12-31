import { useEffect, useMemo, useRef, useState } from "react";
import {
  go,
  newId,
  readSession,
  roomControlKey,
  roomDraftKey,
  writeSession,
} from "./client.ts";
import {
  accessLost,
  type ControlReceiptView,
  type Member,
  type Room,
  type RoomEvent,
  type TopicView,
} from "./roomTimeline.ts";

// B09 (#158): 在同一个话题内发起协作请求（邀请 / 各自一次 / 顺序点评 / 讨论）
// 并内联承载本话题的协作控制（补充 / 替换 / 打断 / 暂停 / 继续 / 结束）。
// 所有写操作都走既有 collabV1 接口；网页不发送、不显示、不缓存任何私稿。

const modes = [
  ["solo", "只问一人"],
  ["independent", "各自一次"],
  ["chain", "顺序点评"],
  ["discuss", "讨论"],
] as const;
type Mode = (typeof modes)[number][0];
const modeVerbs: Record<Mode, string> = {
  solo: "回答",
  independent: "各自回答",
  chain: "依次点评",
  discuss: "讨论",
};
const roles: Record<string, string> = {
  host: "房主",
  member: "成员",
  observer: "旁听",
};
const roleOf = (m: Member) => m.role ?? (m.slot === "A" ? "host" : "member");
const cp = (value: string) => Array.from(value).length;
const cut = (value: string, max: number) => {
  const list = Array.from(value);
  return list.length > max ? list.slice(0, max).join("") : value;
};

const phaseLabels: Record<string, string> = {
  generating: "生成中",
  previewing: "预览中",
  submitted: "已提交待送达",
  delivered: "已送达",
};
const outcomeLabels: Record<string, string> = {
  continued: "从下一次生成生效",
  kept: "当前草稿保留，追加从下一次生效",
  recorded: "已记录，不改写已提交或已送达",
  reissued: "已作废旧内容并重做一次",
  discarded: "已作废草稿并重做一次",
  uncertain: "回执不明，先核对原回执",
  preserved: "已送达内容保留",
  paused: "已暂停",
  cancelled: "已取消",
};
const requestErrors: Record<string, string> = {
  stale_revision: "房间状态已变化，已刷新，请确认后重发",
  denied: "目标不可邀请或无权限",
  closed: "房间已关闭，无法继续发起",
  expired: "房间已过期，请重新开房",
  conflict: "请求编号冲突，请刷新后重试",
  uncertain: "回执不明，请先核对",
};
const controlErrors: Record<string, string> = {
  stale_revision: "房间状态已变化，已刷新，请确认后重发",
  denied: "没有此操作权限，请核对当前角色与话题归属",
  closed: "房间或话题已关闭，无法继续",
  expired: "房间已过期，请重新开房",
  conflict: "请求编号冲突，请刷新后重试",
  uncertain: "回执不明，请先核对原回执",
};
const topicErrors: Record<string, string> = {
  stale_revision: "房间状态已变化，已刷新，请确认后重试",
  conflict: "请求编号冲突，请刷新后重试",
  closed: "房间已关闭或需要重新开房",
  expired: "房间已过期，请重新开房",
  denied: "没有创建话题的权限",
};

type Draft = {
  mode: Mode;
  targets: string[];
  question: string;
  material: string;
  sourceSeq?: number;
  rounds: 1 | 2 | 3;
  questionTouched: boolean;
  materialTouched: boolean;
  title: string;
  titleTouched: boolean;
};
const emptyDraft = (): Draft => ({
  mode: "solo",
  targets: [],
  question: "",
  material: "",
  rounds: 1,
  questionTouched: false,
  materialTouched: false,
  title: "",
  titleTouched: false,
});
function parseDraft(raw: unknown): Draft {
  const base = emptyDraft();
  if (!raw || typeof raw !== "object") return base;
  const value = raw as Record<string, unknown>;
  if (modes.some(([key]) => key === value.mode)) base.mode = value.mode as Mode;
  if (Array.isArray(value.targets))
    base.targets = value.targets.filter(
      (item): item is string => typeof item === "string" && item.length > 0,
    );
  if (typeof value.question === "string") base.question = value.question;
  if (typeof value.material === "string") base.material = value.material;
  if (
    typeof value.sourceSeq === "number" &&
    Number.isInteger(value.sourceSeq) &&
    value.sourceSeq >= 1
  )
    base.sourceSeq = value.sourceSeq;
  if (value.rounds === 2 || value.rounds === 3) base.rounds = value.rounds;
  base.questionTouched = value.questionTouched === true;
  base.materialTouched = value.materialTouched === true;
  if (typeof value.title === "string") base.title = value.title;
  base.titleTouched = value.titleTouched === true;
  return base;
}
// 未编辑预填：只随模式、对象与材料首行重算；用户一经编辑就不再自动改写。
function suggest(mode: Mode, targets: string[], material: string): string {
  const who = targets.length ? targets.join("、") : "对象";
  const line = (material.split(/\r?\n/).find((row) => row.trim()) ?? "").trim();
  const short = cut(line, 60);
  return cut(
    "请 " + who + " " + modeVerbs[mode] + (short ? "：" + short : ""),
    800,
  );
}

export type PickedEvent = { event: RoomEvent; nonce: number };

type Props = {
  uid: string;
  room: Room;
  path: string;
  topicId: string | undefined;
  topic: TopicView | undefined;
  host: boolean;
  member: boolean;
  observer: boolean;
  ended: boolean;
  view: "form" | "list";
  newTopic: boolean;
  pick: PickedEvent | undefined;
  onChanged: () => void;
  onRevoke: () => void;
  onCreatedTopic: (topicId: string) => void;
  onCancelledNewTopic: () => void;
  onSubmitted: () => void;
};

export function RoomRequestPanel({
  uid,
  room,
  path,
  topicId,
  topic,
  host,
  member,
  observer,
  ended,
  view,
  newTopic,
  pick,
  onChanged,
  onRevoke,
  onCreatedTopic,
  onCancelledNewTopic,
  onSubmitted,
}: Props) {
  const draftScope = newTopic ? "new" : (topicId ?? "none");
  const draftKey = roomDraftKey(uid, room.roomId, draftScope);
  const [form, setForm] = useState<Draft>(emptyDraft);
  const [loadedKey, setLoadedKey] = useState<string>();
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const questionRef = useRef<HTMLTextAreaElement>(null);
  const titleRef = useRef<HTMLInputElement>(null);
  const lastPick = useRef(0);
  const formRef = useRef(form);
  formRef.current = form;
  // 控制动作的未决 requestId：仅同一动作与同一载荷的重试复用，不同意图绝不复用。
  const [appendText, setAppendText] = useState("");
  const [replaceText, setReplaceText] = useState("");
  const [controlNotice, setControlNotice] = useState("");
  const [controlError, setControlError] = useState("");
  const [controlBusy, setControlBusy] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);

  const eligible = room.members.filter((m) => roleOf(m) !== "observer");
  const eligibleIds = useMemo(
    () => new Set(eligible.map((m) => m.uid)),
    [eligible],
  );
  const targets = form.targets.filter((id) => eligibleIds.has(id));
  const effectiveQuestion = form.questionTouched
    ? form.question
    : suggest(form.mode, targets, form.material);
  const effectiveTitle = form.titleTouched
    ? form.title
    : cut(
        (
          effectiveQuestion.split(/\r?\n/).find((row) => row.trim()) ?? ""
        ).trim(),
        200,
      );

  // 载入当前草稿作用域；切换话题、进入/离开新建话题都只换草稿键，不丢编辑。
  // 进入「新建话题」（scope=new）且尚无草稿时，以当前正在编辑的内容作起点，
  // 这样创建话题后同一份编辑会落到新话题的草稿里。
  useEffect(() => {
    const raw = readSession(draftKey);
    let next = emptyDraft();
    if (raw) {
      try {
        next = parseDraft(JSON.parse(raw));
      } catch {
        next = emptyDraft();
      }
    } else if (draftKey.endsWith(":new")) {
      next = formRef.current;
    }
    setForm(next);
    setLoadedKey(draftKey);
  }, [draftKey]);
  useEffect(() => {
    if (loadedKey !== draftKey) return;
    writeSession(draftKey, JSON.stringify(form));
  }, [form, draftKey, loadedKey]);
  useEffect(() => {
    if (!pick || pick.nonce === lastPick.current) return;
    lastPick.current = pick.nonce;
    setForm((current) => ({
      ...current,
      material: cut(pick.event.text, 4000),
      materialTouched: false,
      sourceSeq: pick.event.seq,
    }));
    questionRef.current?.focus();
  }, [pick]);
  useEffect(() => {
    if (newTopic) titleRef.current?.focus();
  }, [newTopic]);

  const topicEnded = topic?.state === "ended";
  const readOnly = observer || ended || topicEnded;
  const readOnlyText = observer
    ? "旁听只读：不能发起请求或控制话题。"
    : ended
      ? "房间已结束，只读。"
      : topicEnded
        ? "话题已结束，只读。"
        : "";

  let reason = "";
  if (readOnly) reason = readOnlyText;
  else if (newTopic) reason = "请先创建话题，再发出邀请";
  else if (!topicId) reason = "请先选择或创建话题";
  else if (cp(effectiveQuestion) > 800 || !effectiveQuestion.trim())
    reason = "问题需为 1–800 个字符";
  else if (form.material.trim() && cp(form.material) > 4000)
    reason = "材料不得超过 4000 个字符";
  else if (form.mode === "solo" && targets.length !== 1)
    reason = "只问一人需要正好 1 位对象";
  else if (form.mode === "independent" && targets.length !== 2)
    reason = "各自一次需要正好 2 位对象";
  else if (form.mode === "chain" && (targets.length < 2 || targets.length > 6))
    reason = "顺序点评需要 2–6 位对象";
  else if (
    form.mode === "discuss" &&
    (targets.length < 1 || targets.length > 6)
  )
    reason = "讨论需要 1–6 位对象";

  function toggle(uidTarget: string) {
    setForm((current) => {
      const has = current.targets.includes(uidTarget);
      const next = has
        ? current.targets.filter((item) => item !== uidTarget)
        : current.targets.length >= 6
          ? current.targets
          : [...current.targets, uidTarget];
      return { ...current, targets: next };
    });
  }
  async function createTopic() {
    if (busy || readOnly) return;
    const title = effectiveTitle.trim();
    if (!title || cp(title) > 200) {
      setError("新话题标题须为 1–200 个字符");
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = await go<{ code: string; topicId?: string }>(
        path + "/topics",
        { requestId: newId(), expectedRevision: room.revision, title },
        "",
      );
      if (result.code === "ok" && result.topicId) {
        // 同一份编辑落到新话题的草稿键，切过去后继续保留。
        writeSession(
          roomDraftKey(uid, room.roomId, result.topicId),
          JSON.stringify(form),
        );
        setNotice("已创建话题：" + title);
        onCreatedTopic(result.topicId);
      } else setError(topicErrors[result.code] ?? "话题未创建，请稍后重试");
    } catch (caught) {
      if (accessLost(caught)) {
        onRevoke();
        return;
      }
      const { status, code, body } = caught as {
        status?: number;
        code?: string;
        body?: { code?: string };
      };
      const why = body?.code ?? code ?? "";
      setError(
        status === 400
          ? "话题标题须为 1–200 个字符"
          : (topicErrors[why] ?? "话题未创建，请稍后重试"),
      );
      if (why === "stale_revision") onChanged();
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (busy || reason || !topicId) return;
    setBusy(true);
    setError("");
    setNotice("");
    const material = form.material.trim() ? form.material : undefined;
    try {
      const result = await go<{
        result?: { code?: string; seq?: number };
        queued?: boolean;
      }>(
        path + "/requests",
        {
          topicId,
          requestId: newId(),
          expectedRevision: room.revision,
          mode: form.mode,
          question: effectiveQuestion,
          targets: targets.map((id) => ({ uid: id })),
          ...(form.sourceSeq !== undefined
            ? { sourceSeq: form.sourceSeq }
            : {}),
          ...(material !== undefined ? { material: { text: material } } : {}),
          ...(form.mode === "discuss" ? { rounds: form.rounds } : {}),
        },
        "",
      );
      const code = result.result?.code;
      if (code === "ok" || code === "replayed") {
        setNotice(
          result.queued
            ? "已有进行中的请求，本条已排队"
            : "已发出邀请，等待 " + targets.join("、") + " 回应",
        );
        const reset = emptyDraft();
        reset.mode = form.mode;
        reset.rounds = form.mode === "discuss" ? form.rounds : 1;
        setForm(reset);
        writeSession(draftKey, null);
        onSubmitted();
        onChanged();
      } else setError(requestErrors[code ?? ""] ?? "请求未发出，请稍后重试");
    } catch (caught) {
      if (accessLost(caught)) {
        onRevoke();
        return;
      }
      const { status, code, body } = caught as {
        status?: number;
        code?: string;
        body?: { result?: { code?: string } };
      };
      const why = body?.result?.code ?? code ?? "";
      setError(
        status === 400
          ? "内容不符合要求，请检查对象、问题与材料"
          : (requestErrors[why] ?? "请求未发出，请稍后重试"),
      );
      if (why === "stale_revision") onChanged();
    } finally {
      setBusy(false);
    }
  }

  const controlKey = roomControlKey(uid, room.roomId, topicId ?? "none");
  const readAttempts = (): Record<string, string> => {
    const raw = readSession(controlKey);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        return {};
      const out: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed))
        if (typeof value === "string" && value) out[key] = value;
      return out;
    } catch {
      return {};
    }
  };
  const writeAttempts = (attempts: Record<string, string>) =>
    writeSession(
      controlKey,
      Object.keys(attempts).length ? JSON.stringify(attempts) : null,
    );
  function applyReceipt(
    result: { code?: string },
    receipt: ControlReceiptView | undefined,
  ) {
    if (!receipt) {
      if (result.code === "ok") setControlNotice("已生效");
      else if (result.code === "replayed") setControlNotice("已重放原回执");
      return;
    }
    setControlNotice(
      "从「" +
        (phaseLabels[receipt.phase] ?? receipt.phase) +
        "」阶段生效：" +
        (outcomeLabels[receipt.outcome] ?? receipt.outcome) +
        "；剩余次数：" +
        receipt.remainingTurns +
        "；说明：" +
        receipt.notice,
    );
  }
  async function control(
    action: "append" | "replace" | "interrupt" | "pause" | "resume" | "end",
    rawText?: string,
  ) {
    if (controlBusy || readOnly || !topicId) return;
    const text = rawText?.trim();
    if (
      (action === "append" || action === "replace") &&
      (!text || cp(text) > 800)
    ) {
      setControlError("内容需为 1–800 个字符");
      return;
    }
    const attempt = action + "\n" + (text ?? "");
    const attempts = readAttempts();
    let requestId = attempts[attempt];
    if (!requestId) {
      requestId = newId();
      attempts[attempt] = requestId;
      writeAttempts(attempts);
    }
    const settle = () => {
      const current = readAttempts();
      delete current[attempt];
      writeAttempts(current);
    };
    setControlBusy(true);
    setControlError("");
    setControlNotice("");
    setConfirmEnd(false);
    try {
      const result = await go<{
        result?: { code?: string; seq?: number };
        receipt?: ControlReceiptView;
      }>(
        path + "/controls",
        {
          agentsV2: true,
          collabV1: true,
          control: {
            roomId: room.roomId,
            topicId,
            requestId,
            expectedRevision: room.revision,
            action,
            ...(action === "append" || action === "replace" ? { text } : {}),
            ...(action === "append" && form.sourceSeq !== undefined
              ? { sourceSeq: form.sourceSeq }
              : {}),
          },
        },
        "",
      );
      settle();
      applyReceipt(result.result ?? {}, result.receipt);
      if (action === "append") setAppendText("");
      if (action === "replace") setReplaceText("");
      onChanged();
    } catch (caught) {
      if (accessLost(caught)) {
        onRevoke();
        return;
      }
      const { status, body } = caught as {
        status?: number;
        code?: string;
        body?: {
          result?: { code?: string };
          receipt?: ControlReceiptView;
        };
      };
      if (status === 400) {
        settle();
        setControlError("内容不符合要求，请检查后重试");
      } else if (status === 409 && body?.result) {
        settle();
        applyReceipt(body.result, body.receipt);
        setControlError(
          controlErrors[body.result.code ?? ""] ?? "操作未完成，请稍后重试",
        );
        onChanged();
      } else if (status === 409) {
        settle();
        setControlError("操作未完成，请核对房间状态后重试");
        onChanged();
      } else if (status === undefined) {
        // 连接中断：保留同一 requestId 供原样重试核对，不自动换号。
        setControlError("连接中断，请核对原回执后原样重试");
      } else {
        settle();
        setControlError("操作未完成，请稍后重试");
      }
    } finally {
      setControlBusy(false);
    }
  }
  const canAmend = host || topic?.ownerUid === uid;
  const appendLabel =
    "补充要求（1–800 字" +
    (form.sourceSeq !== undefined ? "，引用 #" + form.sourceSeq : "") +
    "）";
  const paused = room.state === "paused";

  if (observer || ended || topicEnded)
    return (
      <section className="rooms-request" aria-label="协作请求">
        <p role="status">{readOnlyText}</p>
      </section>
    );

  return (
    <section className="rooms-request" aria-label="协作请求">
      <div className="rooms-request-form" hidden={view === "list"}>
        <h2>新建问题</h2>
        {newTopic && (
          <div className="rooms-request-row">
            <label>
              <small>新话题标题（1–200 字）</small>
              <input
                ref={titleRef}
                aria-label="新话题标题"
                value={effectiveTitle}
                disabled={busy}
                onChange={(e) =>
                  setForm((current) => ({
                    ...current,
                    title: e.target.value,
                    titleTouched: true,
                  }))
                }
              />
            </label>
            <button
              type="button"
              className="primary"
              disabled={busy}
              aria-busy={busy}
              onClick={() => void createTopic()}
            >
              创建话题
            </button>
            <button type="button" disabled={busy} onClick={onCancelledNewTopic}>
              取消
            </button>
          </div>
        )}
        <div className="rooms-request-row">
          <label>
            <small>模式</small>
            <select
              aria-label="协作模式"
              value={form.mode}
              disabled={busy || newTopic}
              onChange={(e) =>
                setForm((current) => ({
                  ...current,
                  mode: e.target.value as Mode,
                  rounds: e.target.value === "discuss" ? current.rounds : 1,
                }))
              }
            >
              {modes.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {form.mode === "discuss" && (
            <label>
              <small>轮数</small>
              <select
                aria-label="讨论轮数"
                value={form.rounds}
                disabled={busy || newTopic}
                onChange={(e) =>
                  setForm((current) => ({
                    ...current,
                    rounds: Number(e.target.value) as 1 | 2 | 3,
                  }))
                }
              >
                {[1, 2, 3].map((round) => (
                  <option key={round} value={round}>
                    {round} 轮
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <fieldset className="rooms-request-targets">
          <legend>
            <small>对象（按选择顺序即点评顺序）</small>
          </legend>
          {eligible.map((m) => (
            <label key={m.uid}>
              <input
                type="checkbox"
                aria-label={"对象 " + m.uid}
                checked={targets.includes(m.uid)}
                disabled={busy || newTopic}
                onChange={() => toggle(m.uid)}
              />
              {m.uid}
              {m.uid === uid ? "（我）" : ""} · {roles[roleOf(m)] ?? roleOf(m)}
            </label>
          ))}
        </fieldset>
        <label className="rooms-request-field">
          <small>问题（1–800 字）</small>
          <textarea
            ref={questionRef}
            rows={2}
            aria-label="协作问题"
            value={effectiveQuestion}
            disabled={busy || newTopic}
            onChange={(e) =>
              setForm((current) => ({
                ...current,
                question: e.target.value,
                questionTouched: true,
              }))
            }
          />
        </label>
        <label className="rooms-request-field">
          <small>材料（可选，1–4000 字；只带公开内容）</small>
          <textarea
            rows={3}
            aria-label="协作材料"
            value={form.material}
            disabled={busy || newTopic}
            onChange={(e) =>
              setForm((current) => ({
                ...current,
                material: e.target.value,
                materialTouched: true,
              }))
            }
          />
        </label>
        {form.sourceSeq !== undefined && (
          <p className="rooms-request-ref">
            引用事件 #{form.sourceSeq}
            <button
              type="button"
              disabled={busy || newTopic}
              onClick={() =>
                setForm((current) => ({ ...current, sourceSeq: undefined }))
              }
            >
              取消引用
            </button>
          </p>
        )}
        {notice && <p role="status">{notice}</p>}
        <div className="rooms-request-row">
          <button
            type="button"
            className="primary"
            disabled={busy || !!reason}
            aria-busy={busy}
            onClick={() => void submit()}
          >
            {busy ? "提交中" : "发出协作邀请"}
          </button>
          {reason && <small>{reason}</small>}
        </div>
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="rooms-controls" aria-label="话题控制">
        <h3>本话题的协作控制</h3>
        {canAmend && (
          <div className="rooms-request-row">
            <label className="rooms-request-field">
              <small>{appendLabel}</small>
              <input
                aria-label="协作补充内容"
                value={appendText}
                disabled={controlBusy}
                onChange={(e) => setAppendText(e.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => void control("append", appendText)}
            >
              协作补充
            </button>
          </div>
        )}
        {canAmend && (
          <div className="rooms-request-row">
            <label className="rooms-request-field">
              <small>替换本人要求（1–800 字）</small>
              <input
                aria-label="协作替换内容"
                value={replaceText}
                disabled={controlBusy}
                onChange={(e) => setReplaceText(e.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => void control("replace", replaceText)}
            >
              协作替换
            </button>
          </div>
        )}
        <div className="rooms-row">
          {member && (
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => void control("interrupt")}
            >
              协作打断
            </button>
          )}
          {member && !paused && (
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => void control("pause")}
            >
              协作暂停
            </button>
          )}
          {host && paused && (
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => void control("resume")}
            >
              协作继续
            </button>
          )}
          {host && !confirmEnd && (
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => setConfirmEnd(true)}
            >
              结束协作
            </button>
          )}
        </div>
        {host && confirmEnd && (
          <div className="rooms-row">
            <span>结束后无法继续；已公开的他人发言会保留，不会删除。</span>
            <button
              type="button"
              disabled={controlBusy}
              onClick={() => void control("end")}
            >
              确认结束协作
            </button>
            <button type="button" onClick={() => setConfirmEnd(false)}>
              取消
            </button>
          </div>
        )}
        {controlNotice && <p role="status">{controlNotice}</p>}
        {controlError && <p role="alert">{controlError}</p>}
      </div>
    </section>
  );
}
