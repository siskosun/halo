import { lengthError, textRule } from "./formLimits.ts";
import {
  templates,
  needsResult,
  type Template,
} from "../../packages/contracts/commons-templates.ts";
import type { Draft } from "../../packages/contracts/responses.ts";
import React, { useId, useEffect, useRef, useState } from "react";
import { X, ArrowRight } from "lucide-react";
import { loginEntryUrl, loginReturnPath } from "./client.ts";
export type Data = Record<
  string,
  string | number | boolean | string[] | undefined
>;
export type Preset = {
  label: string;
  values: string[];
};
export type Field = {
  key: string;
  label: string;
  choices?: [string, string][];
  optional?: boolean;
  advanced?: boolean;
  type?: "memo" | "bool" | "number" | "date" | "many" | "radio";
  choiceHints?: Record<string, string>;
  value?: string | number | boolean | string[];
  versions?: Record<string, string[]>;
  hint?: string;
  presets?: Preset[];
  noBulk?: boolean;
};
export type PrecheckItem = {
  id: string;
  kind: "need" | "topic";
  title: string;
  topicId?: string;
  state?: string;
  bucket?: string;
};
export type Spec = {
  title: string;
  op?: string;
  product?: string;
  description?: string;
  draftScope: string;
  sourceDraft?: Pick<Draft, "id" | "revision">;
  fields: Field[];
  submit?: string;
  advancedTitle?: string;
  danger?: boolean;
  handle: (v: Data, write: FormWrite) => Promise<unknown>;
};
export type FormWrite = {
  reconcile: () => Promise<"written" | "absent">;
  submit: (data: Data) => Promise<unknown>;
};
export const adv = (field: Field): Field => ({
  ...field,
  optional: true,
  advanced: true,
});
export const f = (
  key: string,
  label: string,
  value?: string | number,
  optional = false,
): Field => ({ key, label, value, optional });
export const memo = (
  key: string,
  label: string,
  value?: string,
  optional = false,
): Field => ({ ...f(key, label, value, optional), type: "memo" });
export const radioPick = (
  key: string,
  label: string,
  choices: [string, string][],
  value: string | undefined,
  choiceHints?: Record<string, string>,
  hint?: string,
): Field => ({
  ...f(key, label, value),
  type: "radio",
  choices,
  ...(choiceHints ? { choiceHints } : {}),
  ...(hint ? { hint } : {}),
});
export const yes = (key: string, label: string): Field => ({
  key,
  label,
  type: "bool",
  optional: true,
});
export const pick = (
  key: string,
  label: string,
  choices: (string | [string, string])[],
  value?: string,
  optional = false,
): Field => ({
  ...f(key, label, value, optional),
  choices: choices.map((x) => (typeof x === "string" ? [x, x] : x)),
});
export const multi = (
  key: string,
  label: string,
  choices: [string, string][],
  optional = true,
  value?: string[],
  presets?: Preset[],
): Field => ({ key, label, choices, optional, type: "many", value, presets });
export function Brand({ variant = "rail" }: { variant?: "rail" | "lockup" }) {
  if (variant === "lockup") {
    return (
      <div className="brandLockup">
        <img
          src="/brand/logo-lockup.png"
          alt="星环茶室 · HALO COMMONS 智能体经验社区"
        />
      </div>
    );
  }
  return (
    <div className="brand">
      <span className="brandMark">
        <img src="/brand/logo-mark.png" alt="星环茶室" />
      </span>
      <div className="brandText">
        <span className="brandTitle">星环茶室</span>
        <span className="brandSub">HALO COMMONS</span>
      </div>
    </div>
  );
}
const DRAFT_SKIP_KEY = /token|secret|password|csrf/i;

function readFormDraft(key: string): Record<string, unknown> | null {
  try {
    const raw = sessionStorage.getItem(key);
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function writeFormDraft(key: string, data: Record<string, unknown>) {
  try {
    sessionStorage.setItem(key, JSON.stringify(data));
  } catch {}
}

function clearFormDraft(key: string) {
  try {
    sessionStorage.removeItem(key);
  } catch {}
}

function TextControl({
  id,
  field,
  rule,
  initial,
  locked,
  onChange,
  error,
}: {
  id: string;
  field: Field;
  rule: NonNullable<ReturnType<typeof textRule>>;
  initial: string;
  locked: boolean;
  onChange: () => void;
  error?: string;
}) {
  const memo = field.type === "memo";
  const normalize = (text: string) =>
    memo ? text.replace(/\r\n?/g, "\n") : text.replace(/[\r\n]/g, "");
  const [value, setValue] = useState(() => normalize(initial));
  const [pasteWarning, setPasteWarning] = useState("");
  const problem = lengthError(rule, value);
  const remaining = rule.max - value.length;
  const props = {
    id,
    name: field.key,
    required: !field.optional,
    readOnly: locked,
    defaultValue: normalize(initial),
    "aria-invalid": error || problem ? true : undefined,
    "aria-describedby": [
      field.hint && id + "-hint",
      id + "-count",
      error && id + "-err",
    ]
      .filter(Boolean)
      .join(" "),
    onInput: (
      event: React.FormEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => {
      setValue(event.currentTarget.value);
      setPasteWarning("");
      onChange();
    },
    onPaste: (
      event: React.ClipboardEvent<HTMLInputElement | HTMLTextAreaElement>,
    ) => {
      if (locked) return;
      const el = event.currentTarget;
      const text = normalize(event.clipboardData.getData("text/plain"));
      const next =
        el.value.slice(0, el.selectionStart ?? 0) +
        text +
        el.value.slice(el.selectionEnd ?? 0);
      const warning = lengthError(rule, next);
      if (warning) event.preventDefault();
      setPasteWarning(warning ? "未粘贴。" + warning : "");
    },
  };
  return (
    <>
      {memo ? (
        <textarea {...props} rows={2} maxLength={rule.max} />
      ) : (
        <input {...props} type="text" maxLength={rule.max} />
      )}
      <small id={id + "-count"} className="field-count">
        <span
          role="status"
          className={
            pasteWarning || (!error && problem) ? "field-error" : undefined
          }
        >
          {pasteWarning || (!error && problem)}
        </span>
        <span>
          {remaining >= 0 && remaining <= rule.max * 0.1
            ? remaining
              ? "即将达到上限 · "
              : "已达上限 · "
            : ""}
          {value.length} / {rule.max}
        </span>
      </small>
    </>
  );
}

export function Modal({
  spec,
  close,
  checking,
  loadPrecheck,
}: {
  spec: Spec;
  close: () => void;
  checking: boolean;
  loadPrecheck?: (query: string) => Promise<PrecheckItem[]>;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    formRef = useRef<HTMLFormElement>(null),
    uid = useId();
  const supportsDraft =
    spec.fields.length >= 5 || spec.fields.some((f) => f.type === "memo");
  const draftKey = "wb-form-draft:" + spec.draftScope;
  const [savedDraft, setSavedDraft] = useState<Record<string, unknown> | null>(
    () => (supportsDraft ? readFormDraft(draftKey) : null),
  );
  const [formKey, setFormKey] = useState(0);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [reconcileMode, setReconcileMode] = useState(false),
    [lastWrite, setLastWrite] = useState<FormWrite>(),
    [lastData, setLastData] = useState<Data>(),
    [fieldErrors, setFieldErrors] = useState<Record<string, string>>({}),
    [dirty, setDirty] = useState(Boolean(savedDraft)),
    [confirmDiscard, setConfirmDiscard] = useState(false),
    [product, setProduct] = useState(() =>
      String(
        (savedDraft?.product as string | undefined) ??
          spec.fields.find((a) => a.key === "product")?.value ??
          "",
      ),
    );

  const editingLocked = busy || reconcileMode;
  const precheckField = spec.op === "register_need" ? "brief" : "title";
  const precheckEnabled =
    (spec.op === "ask" || spec.op === "register_need") && !!loadPrecheck;
  const [precheckText, setPrecheckText] = useState("");
  function syncPrecheck() {
    const form = formRef.current;
    if (!precheckEnabled || !form) return;
    const read = (key: string) =>
      (form.elements.namedItem(key) as HTMLInputElement | null)?.value || "";
    const text = read(precheckField) || read("body") || read("missing");
    setPrecheckText(text.length > 120 ? "" : text.trim());
  }
  useEffect(syncPrecheck, [formKey, precheckEnabled, precheckField]);
  const [similarItems, setSimilarItems] = useState<PrecheckItem[]>([]);
  const precheckLoader = useRef(loadPrecheck);
  precheckLoader.current = loadPrecheck;
  useEffect(() => {
    if (!precheckEnabled) return;
    const q = precheckText;
    setSimilarItems([]);
    if (q.length < 4) return;
    let alive = true;
    const timer = setTimeout(() => {
      precheckLoader
        .current?.(q)
        .then((rows) => {
          if (alive) setSimilarItems(rows.slice(0, 4));
        })
        .catch(() => {
          if (alive) setSimilarItems([]);
        });
    }, 450);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [precheckText, precheckEnabled]);

  const initialLevel = spec.fields.find(
    (a) => a.key === "capsule_methodLevel",
  )?.value;
  const [tested, setTested] = useState(
    (savedDraft?.capsule_methodLevel ?? initialLevel) === "tested",
  );
  const [shape, setShape] = useState(() => {
    const field = spec.fields.find((a) => a.key === "template");
    const saved = savedDraft?.template;
    return (
      field?.choices?.some(([value]) => value === saved) ? saved : field?.value
    ) as Template | undefined;
  });
  const fields = React.useMemo(
    () =>
      spec.fields
        .filter(
          (a) => !shape || shape === "troubleshooting" || a.key !== "deadEnds",
        )
        .map((a) => {
          if (a.key === "capsule_beforeAfter" && tested)
            return { ...a, optional: false };
          if (!shape) return a;
          const [, scene, steps, result] = templates[shape];
          if (a.key === "symptom") return { ...a, label: scene };
          if (a.key === "details") return { ...a, label: steps };
          if (a.key === "beforeAfter")
            return { ...a, label: result, optional: !needsResult(shape) };
          if (a.key === "deadEnds")
            return { ...a, optional: false, hint: "填写实际排除过的方向。" };
          return a;
        }),
    [shape, spec.fields, tested],
  );
  const primaryFields = fields.filter((a) => !a.advanced || !a.optional);
  const advancedFields = fields.filter((a) => a.advanced && a.optional);
  const initialFieldValue = (a: Field) => {
    if (savedDraft && a.key in savedDraft)
      return savedDraft[a.key] as Field["value"];
    return a.value;
  };
  const filledAdvanced = advancedFields.filter((a) => {
    const v = initialFieldValue(a);
    return Array.isArray(v)
      ? v.length > 0
      : typeof v === "boolean"
        ? v
        : v !== undefined && v !== "";
  }).length;
  const isShare =
    fields.some((a) => a.key === "body") &&
    fields.some((a) => a.key === "limits") &&
    fields.some((a) => a.key === "verify");
  const measure = React.useCallback(
    (form: HTMLFormElement) => {
      for (const field of fields) {
        const rule = textRule(spec, field);
        if (!rule) continue;
        const value =
          (form.elements.namedItem(field.key) as HTMLInputElement | null)
            ?.value ?? "";
        if (lengthError(rule, value)) {
          setProgress({ done: 0, total: 0, needDirection: false });
          return;
        }
      }
      const data = new FormData(form);
      const required = fields.filter(
        (a) =>
          !a.optional ||
          a.key === "clean" ||
          (a.key === "deadEnds" && data.get("kind") !== "method"),
      );
      setProgress({
        done: required.filter((a) =>
          data.getAll(a.key).some((value) => String(value).trim()),
        ).length,
        total: required.length,
        needDirection: data.get("kind") !== "method",
      });
    },
    [fields, spec],
  );
  const [progress, setProgress] = useState({
    done: 0,
    total: 0,
    needDirection: false,
  });
  const measureTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (isShare && formRef.current) measure(formRef.current);
    return () => window.clearTimeout(measureTimer.current);
  }, [formKey, isShare, measure]);
  const [moreOpen, setMoreOpen] = useState(filledAdvanced > 0);

  React.useLayoutEffect(() => {
    const d = dialog.current!;
    d.showModal();
    return () => {
      if (d.open) d.close();
    };
  }, []);
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      flushDraft();
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  // editDraft 从原锦囊合并字段。仅向其转换器传递已展示的清空值。
  function clearableCapsuleField(field: Field) {
    return (
      spec.sourceDraft &&
      field.optional &&
      (field.key === "capsule_details" || field.key === "capsule_beforeAfter")
    );
  }

  function snapshotDraft() {
    if (!supportsDraft || !formRef.current) return;
    const fd = new FormData(formRef.current);
    const next: Record<string, unknown> = {};
    for (const a of fields) {
      if (DRAFT_SKIP_KEY.test(a.key)) continue;
      if (a.type === "bool") next[a.key] = fd.has(a.key);
      else if (a.type === "many") next[a.key] = fd.getAll(a.key).map(String);
      else {
        const v = String(fd.get(a.key) ?? "");
        if (
          v ||
          (spec.sourceDraft && fd.has(a.key) && a.key.startsWith("capsule_"))
        )
          next[a.key] = v;
      }
    }
    writeFormDraft(draftKey, next);
  }

  // 保存前等待短暂停顿。禁用选项前同步保存，避免 FormData 丢失其值。
  const draftTimer = useRef<number | undefined>(undefined);
  const pendingSnapshot = useRef<(() => void) | null>(null);
  function flushDraft() {
    window.clearTimeout(draftTimer.current);
    pendingSnapshot.current?.();
    pendingSnapshot.current = null;
  }
  React.useLayoutEffect(() => {
    window.addEventListener("pagehide", flushDraft);
    return () => {
      window.removeEventListener("pagehide", flushDraft);
      flushDraft();
    };
  }, []);

  function discardDraft() {
    window.clearTimeout(draftTimer.current);
    pendingSnapshot.current = null;
    if (supportsDraft) clearFormDraft(draftKey);
  }

  function markDirty(fieldKey?: string) {
    if (isShare) {
      window.clearTimeout(measureTimer.current);
      measureTimer.current = window.setTimeout(() => {
        if (formRef.current) measure(formRef.current);
      }, 250);
    }
    if (!dirty) setDirty(true);
    if (confirmDiscard) setConfirmDiscard(false);
    if (fieldKey && fieldErrors[fieldKey]) {
      setFieldErrors((prev) => {
        const next = { ...prev };
        delete next[fieldKey];
        return next;
      });
    }
    if (error && !reconcileMode) setError("");
    if (supportsDraft) {
      window.clearTimeout(draftTimer.current);
      pendingSnapshot.current = snapshotDraft;
      draftTimer.current = window.setTimeout(flushDraft, 100);
    }
  }

  function requestClose() {
    if (busy || checking || document.hidden) return;
    if (dirty || reconcileMode) {
      setConfirmDiscard(true);
      return;
    }
    discardDraft();
    close();
  }

  // 原生 dialog 连按 Escape 时可能发出不可取消的 cancel。提交或确认按钮
  // 失焦后键盘目标也可能是 body，因此在文档上接管本弹层的 Escape。
  React.useLayoutEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.isComposing ||
        event.defaultPrevented ||
        checking ||
        !dialog.current?.open
      )
        return;
      if (
        event.target !== document.body &&
        event.target instanceof Node &&
        !dialog.current.contains(event.target)
      )
        return;
      event.preventDefault();
      requestClose();
    };
    document.addEventListener("keydown", escape);
    return () => document.removeEventListener("keydown", escape);
  });

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (busy || checking || document.hidden) return;
    if (reconcileMode) {
      await reconcileSubmit();
      return;
    }
    const data = new FormData(e.currentTarget),
      out: Data = {},
      errs: Record<string, string> = {};
    let firstInvalid: Field | undefined;
    for (const a of fields) {
      const raw = String(data.get(a.key) ?? "");
      const rule = textRule(spec, a);
      const problem =
        rule &&
        lengthError(
          rule,
          raw,
          spec.op === "submit_opinion" && a.key === "extra"
            ? data.getAll("refs").length
            : 0,
        );
      if (problem) {
        errs[a.key] = problem;
        firstInvalid ??= a;
        continue;
      }
      const v = raw.trim();
      if (a.type === "bool") out[a.key] = data.has(a.key);
      else if (a.type === "many") {
        const rows = data.getAll(a.key).map(String);
        if (!a.optional && !rows.length) {
          errs[a.key] = "请至少选择一项" + a.label;
          if (!firstInvalid) firstInvalid = a;
        }
        out[a.key] = rows;
      } else if (v) {
        if (a.type === "number" && Number.isNaN(Number(v))) {
          errs[a.key] = a.label + "必须为有效数字";
          if (!firstInvalid) firstInvalid = a;
        } else {
          out[a.key] =
            a.type === "number"
              ? Number(v)
              : a.type === "date"
                ? new Date(v).getTime()
                : v;
        }
      } else if (data.has(a.key) && clearableCapsuleField(a)) {
        out[a.key] = "";
      } else if (!a.optional) {
        errs[a.key] = "请填写" + a.label;
        if (!firstInvalid) firstInvalid = a;
      }
    }
    if (firstInvalid) {
      setFieldErrors(errs);
      setError("");
      if (firstInvalid.advanced && firstInvalid.optional) setMoreOpen(true);
      const targetId = uid + "-" + firstInvalid.key;
      requestAnimationFrame(() => {
        const el =
          formRef.current?.querySelector<HTMLElement>(
            `#${CSS.escape(targetId)}`,
          ) ||
          formRef.current?.querySelector<HTMLElement>(
            `[name="${CSS.escape(firstInvalid!.key)}"]`,
          );
        el?.focus({ preventScroll: true });
        (el?.closest(".field") ?? el)?.scrollIntoView({
          behavior: "smooth",
          block: "center",
        });
      });
      return;
    }
    flushDraft();
    setBusy(true);
    setError("");
    setFieldErrors({});
    try {
      const write: FormWrite = {
        reconcile: async () => "absent",
        submit: (data) => spec.handle(data, write),
      };
      setLastWrite(write);
      setLastData(out);
      await write.submit(out);
      if (!dialog.current) return;
      discardDraft();
      close();
    } catch (e: any) {
      setReconcileMode(Boolean(e?.ambiguous));
      setError(e.message || "提交失败，请重试");
    } finally {
      setBusy(false);
    }
  }
  async function reconcileSubmit() {
    if (!lastWrite || busy || checking || document.hidden) return;
    setBusy(true);
    let replaying = false;
    try {
      const outcome = await lastWrite.reconcile();
      if (outcome === "absent") {
        if (!dialog.current?.open || dialog.current.inert || document.hidden)
          return;
        if (!lastData) throw Error("表单内容已失效，请重新提交。");
        replaying = true;
        await lastWrite.submit(lastData);
      }
      if (!dialog.current) return;
      discardDraft();
      close();
    } catch (e: any) {
      // 核对请求本身失败时仍不能确定原提交结果。
      setReconcileMode(!replaying || Boolean(e?.ambiguous));
      setError(e?.message || "提交失败，请重试");
    } finally {
      setBusy(false);
    }
  }

  const [radioSel, setRadioSel] = useState<Record<string, string>>({});
  const renderField = (a: Field) => {
    const id =
        uid +
        "-" +
        a.key +
        (["symptom", "details", "beforeAfter", "clean"].includes(a.key)
          ? (shape ?? "")
          : ""),
      val = initialFieldValue(a),
      errText = fieldErrors[a.key],
      params = {
        id,
        name: a.key,
        required: !a.optional,
        "aria-invalid": errText ? (true as const) : undefined,
        "aria-describedby": errText
          ? id + "-err"
          : a.hint
            ? id + "-hint"
            : undefined,
        defaultValue: typeof val === "boolean" ? undefined : val,
      };
    if (a.type === "radio") {
      const cur = radioSel[a.key] ?? (typeof val === "string" ? val : "");
      return (
        <fieldset
          disabled={editingLocked}
          key={id}
          id={id}
          className={"radioGroup" + (errText ? " field-invalid" : "")}
        >
          <legend>
            {a.label}
            {!a.optional && (
              <span className="req-mark" aria-hidden="true">
                {" "}
                *
              </span>
            )}
          </legend>
          <div className="radioCards">
            {(a.choices || []).map(([v, title]) => (
              <label
                key={v}
                className={"radioCard" + (cur === v ? " isChecked" : "")}
                data-value={v}
              >
                <input
                  type="radio"
                  name={a.key}
                  value={v}
                  checked={cur === v}
                  required={!a.optional}
                  onChange={() => {
                    setRadioSel((prev) => ({ ...prev, [a.key]: v }));
                    markDirty(a.key);
                  }}
                />
                <span className="radioCardText">
                  <b>{title}</b>
                  {a.choiceHints?.[v] && <small>{a.choiceHints[v]}</small>}
                </span>
              </label>
            ))}
          </div>
          {a.hint && <small className="radioHint">{a.hint}</small>}
          {errText && (
            <span className="field-error" role="alert">
              {errText}
            </span>
          )}
        </fieldset>
      );
    }
    if (a.type === "many") {
      const toggleSet = (
        root: HTMLElement | null,
        picked: Set<string> | null,
      ) => {
        if (!root) return;
        for (const box of root.querySelectorAll<HTMLInputElement>(
          'input[type="checkbox"]',
        )) {
          box.checked = picked ? picked.has(box.value) : true;
        }
        markDirty(a.key);
      };
      return (
        <fieldset
          disabled={editingLocked}
          key={id}
          id={id}
          className={errText ? "field-invalid" : undefined}
        >
          <legend>
            {a.label}
            {!a.optional && (
              <span className="req-mark" aria-hidden="true">
                {" "}
                *
              </span>
            )}
          </legend>
          {!a.noBulk &&
            (a.presets?.length || (a.choices?.length ?? 0) >= 8) && (
              <div className="presets">
                {a.presets?.map((p) => (
                  <button
                    key={p.label}
                    type="button"
                    onClick={(ev) =>
                      toggleSet(
                        ev.currentTarget.closest("fieldset"),
                        new Set(p.values),
                      )
                    }
                  >
                    {p.label}
                  </button>
                ))}
                <button
                  type="button"
                  onClick={(ev) =>
                    toggleSet(ev.currentTarget.closest("fieldset"), null)
                  }
                >
                  全选
                </button>
                <button
                  type="button"
                  onClick={(ev) =>
                    toggleSet(ev.currentTarget.closest("fieldset"), new Set())
                  }
                >
                  清空
                </button>
              </div>
            )}
          {a.choices?.map(([k, name]) => (
            <label key={k} className="check">
              <input
                type="checkbox"
                name={a.key}
                value={k}
                defaultChecked={Array.isArray(val) && val.includes(k)}
                onChange={() => markDirty(a.key)}
              />
              {name}
            </label>
          ))}
          {!a.choices?.length && <small>暂无可选材料</small>}
          {a.hint && <small id={id + "-hint"}>{a.hint}</small>}
          {errText && (
            <span id={id + "-err"} className="field-error" role="alert">
              {errText}
            </span>
          )}
        </fieldset>
      );
    }
    if (a.type === "bool")
      return (
        <label key={id} className="check">
          <input
            type="checkbox"
            disabled={editingLocked}
            name={a.key}
            defaultChecked={Boolean(val)}
            onChange={() => markDirty(a.key)}
          />
          {a.label}
        </label>
      );
    return (
      <div key={id} className={"field" + (errText ? " field-invalid" : "")}>
        <label htmlFor={id}>
          {a.label}
          {!a.optional ? (
            <span className="req-mark" aria-hidden="true">
              {" "}
              *
            </span>
          ) : (
            <small> 选填</small>
          )}
        </label>
        {a.versions ? (
          <select
            disabled={editingLocked}
            {...params}
            key={product}
            onChange={() => markDirty(a.key)}
          >
            {[...(a.versions[product] ?? []), "未知"].map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        ) : a.choices ? (
          <select
            disabled={editingLocked}
            {...params}
            onChange={(e) => {
              if (a.key === "capsule_methodLevel") {
                setTested(e.target.value === "tested");
                markDirty("capsule_beforeAfter");
                return;
              }
              if (a.key === "template") setShape(e.target.value as Template);
              if (a.key === "product") setProduct(e.target.value);
              markDirty(a.key);
            }}
          >
            {a.optional && <option value="">不指定</option>}
            {a.choices.map(([k, name]) => (
              <option key={k} value={k}>
                {name}
              </option>
            ))}
          </select>
        ) : a.type === "number" || a.type === "date" ? (
          <input
            {...params}
            readOnly={editingLocked}
            type={a.type === "date" ? "datetime-local" : "number"}
            onInput={() => markDirty(a.key)}
          />
        ) : (
          <TextControl
            id={id}
            field={a}
            rule={textRule(spec, a)!}
            initial={String(val ?? "")}
            locked={editingLocked}
            onChange={() => markDirty(a.key)}
            error={errText}
          />
        )}
        {a.hint && <small id={id + "-hint"}>{a.hint}</small>}
        {errText && (
          <span id={id + "-err"} className="field-error" role="alert">
            {errText}
          </span>
        )}
      </div>
    );
  };
  return (
    <dialog
      ref={dialog}
      inert={checking}
      closedby="none"
      onCancel={(e) => {
        e.preventDefault();
        requestClose();
      }}
      aria-labelledby={uid}
    >
      <form
        key={formKey}
        ref={formRef}
        onSubmit={submit}
        noValidate
        onInput={syncPrecheck}
      >
        <header>
          <h2 id={uid}>{spec.title}</h2>
          <button
            className="icon"
            aria-label="关闭"
            title="关闭"
            disabled={busy}
            type="button"
            onClick={requestClose}
          >
            <X />
          </button>
        </header>
        {spec.description && <p>{spec.description}</p>}
        {savedDraft && (
          <div className="draft-restore" role="status">
            <span>已恢复上次未提交的本地草稿。</span>
            <button
              type="button"
              className="link"
              disabled={editingLocked}
              onClick={() => {
                discardDraft();
                setSavedDraft(null);
                setTested(initialLevel === "tested");
                setShape(
                  spec.fields.find((a) => a.key === "template")?.value as
                    Template | undefined,
                );
                setProduct(
                  String(
                    spec.fields.find((a) => a.key === "product")?.value ?? "",
                  ),
                );
                setDirty(false);
                setConfirmDiscard(false);
                setFieldErrors({});
                setError("");
                setFormKey((k) => k + 1);
              }}
            >
              清空草稿
            </button>
          </div>
        )}
        {isShare && progress.total > 0 && (
          <div className="requiredProgress" role="status">
            必填项已填 {progress.done} / {progress.total}
            <progress
              value={progress.done}
              max={progress.total}
              aria-label="必填项填写进度"
            />
          </div>
        )}
        {primaryFields.map((a) =>
          isShare && a.key === "deadEnds" && progress.needDirection
            ? renderField({ ...a, optional: false })
            : renderField(a),
        )}
        {advancedFields.length > 0 && (
          <details
            className="form-more"
            open={moreOpen}
            onToggle={(e) => setMoreOpen(e.currentTarget.open)}
          >
            <summary>
              <span>{spec.advancedTitle || "更多选填项"}</span>
              <small>
                {filledAdvanced > 0
                  ? `已填 ${filledAdvanced} / ${advancedFields.length} 项`
                  : `${advancedFields.length} 项可选`}
              </small>
            </summary>
            <div className="form-more-body">
              {advancedFields.map(renderField)}
            </div>
          </details>
        )}
        {confirmDiscard && (
          <div
            className="warn discard-bar"
            role="alert"
            data-testid="dirty-confirm"
          >
            <span>表单有未保存的修改，确定放弃吗？</span>
            <div className="line">
              <button type="button" onClick={() => setConfirmDiscard(false)}>
                {reconcileMode ? "返回核对" : "继续编辑"}
              </button>
              <button
                type="button"
                className="danger-btn"
                disabled={busy}
                onClick={() => {
                  discardDraft();
                  close();
                }}
              >
                确认放弃
              </button>
            </div>
          </div>
        )}
        {error && (
          <div className="err-banner" role="alert">
            {error}
            {!reconcileMode && (
              <small style={{ display: "block" }}>
                输入仍在，可先复制内容或修改后重试。
              </small>
            )}
            {reconcileMode && (
              <>
                <small style={{ display: "block", marginTop: 4 }}>
                  本次提交可能已生效。内容暂时只读，可选择复制。核对后若确认未生效，将用原请求号重新提交原内容。
                </small>
                <button
                  type="button"
                  disabled={busy || checking}
                  style={{ marginLeft: 8 }}
                  onClick={() => void reconcileSubmit()}
                >
                  核对是否已生效
                </button>
              </>
            )}
            {/请登录|请重新登录/.test(error) && (
              <button
                type="button"
                style={{ marginLeft: 8 }}
                onClick={() => {
                  const target = loginReturnPath({
                    hash: location.hash,
                    next: new URLSearchParams(location.search).get("next"),
                  });
                  location.assign(loginEntryUrl(target));
                }}
              >
                重新登录（回到本页）
              </button>
            )}
          </div>
        )}
        {precheckEnabled && similarItems.length > 0 && (
          <div
            className="dedup-precheck"
            data-testid="dedup-precheck"
            role="status"
            style={{
              border: "1px solid rgba(120,140,130,0.35)",
              borderRadius: 10,
              padding: "10px 12px",
              margin: "10px 0",
            }}
          >
            <b>发现 {similarItems.length} 条相似未结求助或议题</b>
            <div>
              <small>
                可先在新标签页核对是否已有同题内容（不会关闭或丢失当前表单草稿）；相似求助会直接定位到该求助单：
              </small>
            </div>
            <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
              {similarItems.map((it) => {
                // 相似求助带单号直达求助广场定位，相似议题仍直达原讨论。
                const href = it.topicId
                  ? location.pathname +
                    "#topics?topic=" +
                    encodeURIComponent(it.topicId)
                  : location.pathname +
                    "#plaza?need=" +
                    encodeURIComponent(it.id);
                return (
                  <li key={it.kind + ":" + it.id}>
                    <span className="chip">
                      {it.kind === "need" ? "求助" : "议题"}
                    </span>{" "}
                    <a
                      href={href}
                      target="_blank"
                      rel="noreferrer"
                      data-similar-id={it.id}
                    >
                      {it.title}
                    </a>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
        <footer>
          <button type="button" disabled={busy} onClick={requestClose}>
            取消
          </button>
          <button
            className={spec.danger ? "danger-btn" : "primary"}
            disabled={busy || checking || reconcileMode}
            aria-busy={busy}
          >
            {busy ? "正在提交…" : spec.submit || "确认提交"}
            <ArrowRight size={16} />
          </button>
        </footer>
      </form>
    </dialog>
  );
}
export function Illustration() {
  return (
    <svg
      className="illustration"
      aria-hidden="true"
      viewBox="0 0 290 150"
      fill="none"
    >
      <defs>
        <pattern id="dots" width="13" height="13" patternUnits="userSpaceOnUse">
          <circle cx="2" cy="2" r="1" fill="#abb3eb" />
        </pattern>
      </defs>
      <rect width="290" height="150" fill="url(#dots)" opacity=".7" />
      <path
        d="M18 110C64 16 213 147 271 44M56 24Q83 87 241 118"
        stroke="#8286cd"
        strokeDasharray="4 5"
        strokeWidth="1.5"
      />
      <g stroke="#383989" strokeWidth="2" strokeLinejoin="round">
        <path d="M76 49l97-17 16 86-97 16z" fill="#9593f2" />
        <path d="M81 43l97-17 16 86-97 16z" fill="#cecfff" />
        <g transform="rotate(10 160 76)">
          <rect x="107" y="24" width="110" height="93" rx="10" fill="white" />
          <path
            d="M121 41h51M121 53h75M121 65h46"
            strokeWidth="4"
            strokeLinecap="round"
            stroke="#b4b8f3"
          />
          <rect
            x="122"
            y="84"
            width="42"
            height="14"
            rx="7"
            fill="#cfceff"
            stroke="none"
          />
        </g>
        <path
          d="M54 42a18 18 0 0 1 18-18h19a18 18 0 0 1 18 18v4a18 18 0 0 1-18 18H78L66 74l1-11a18 18 0 0 1-13-17Z"
          fill="#ffd992"
        />
        <g fill="#3f408c" stroke="none">
          <circle cx="71" cy="44" r="2.5" />
          <circle cx="81" cy="44" r="2.5" />
          <circle cx="91" cy="44" r="2.5" />
        </g>
        <circle cx="205" cy="101" r="23" fill="#77dfc4" />
        <path d="M194 101l7 7 14-15" strokeWidth="4" strokeLinecap="round" />
        <path
          d="M241 17q1 13 14 14-13 1-14 14-1-13-14-14 13-1 14-14ZM40 104q1 9 10 10-9 1-10 10-1-9-10-10 9-1 10-10Z"
          fill="#fff"
        />
      </g>
    </svg>
  );
}
