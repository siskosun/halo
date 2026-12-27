import { z } from "zod";
import { schemas, key } from "../../packages/contracts/actions.ts";
import {
  canonical,
  hash,
  sensitiveInput,
  type Obj,
  opaque,
} from "../../packages/domain/model.ts";
import { v } from "../../packages/domain/routing.ts";
const bit = z.boolean().optional(),
  mode = z.enum(["A", "B", "C", "D"]);
export const eventSchema = z.strictObject({
  task: key,
  milestone: key,
  event: z.enum([
    "start",
    "resume",
    "gap",
    "failure",
    "conflict",
    "repair",
    "experiment",
    "inbox",
    "discovery",
    "decision",
    "delivery",
    "finish",
    "interrupt",
    "due",
  ]),
  group: mode.default("D"),
  routine: bit,
  unsettled: bit,
  dependency: bit,
  deadline: bit,
  duplicates: bit,
  alreadyWaiting: bit,
  hasTopic: bit,
  checked: bit,
  applicable: bit,
  ambiguous: bit,
  newEvidence: bit,
  knownUseful: bit,
  urgent: bit,
  missing: bit,
  invited: bit,
  methods: z.array(key).max(8).optional(),
  beforeFailed: bit,
  afterPassed: bit,
  sameTest: bit,
  skipped: bit,
  mature: bit,
  meaningfulBenefitPossible: bit,
  attemptsCount: z.number().int().nonnegative().optional(),
  undocumented: bit,
  reusableOutsideBusiness: bit,
  decontextualized: bit,
  query: z.string().min(2).max(120).optional(),
  selected: key.optional(),
  notice: key.optional(),
  metrics: z
    .strictObject({
      seconds: z.number().int().nonnegative().optional(),
      minutes: z.number().int().nonnegative().optional(),
      reviewMinutes: z.number().int().nonnegative().optional(),
      cost: z.number().nonnegative().optional(),
      interruptions: z.number().int().nonnegative().optional(),
    })
    .optional(),
  operation: z
    .enum([
      "register_need",
      "share_finding",
      "capture_draft",
      "take_part",
      "recommend",
      "follow_up",
      "attend",
      "evidence",
      "ask",
      "reply",
      "propose",
      "manage_need",
      "checkout_knowledge",
      "challenge",
      "cite",
      "bind_artifact",
      "report_outcome",
    ])
    .optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
});
export type Event = z.input<typeof eventSchema>;
export type Call = (op: string, b: Obj) => Promise<any>;
export const historyLimit = 1024;
export type State = {
  verifyFirst?: boolean;
  overflowUntil?: number;
  reconcileNext?: string;
  automaticNext?: string;
  doneAt?: Record<string, number>;
  receipts: Record<
    string,
    {
      at?: number;
      hash: string;
      action: string;
      state: string;
      id?: string;
      message?: string;
      applied?: boolean;
    }
  >;
  // Opaque task/revision/question/missing-set digest -> expiry. Never a ban.
  softGaps?: Record<string, number>;
  done: string[];
  local: Record<string, string>;
};
export const fresh = (): State => ({ receipts: {}, done: [], local: {} });
const outcome = (choice: string, reason: string, possible: string[] = []) => ({
  choice,
  reason,
  possible,
  rule: v,
});
export function decide(e: Event) {
  if (e.reusableOutsideBusiness) {
    const highBar =
      ((e.attemptsCount ?? 0) >= 2 || Boolean(e.undocumented)) &&
      Boolean(e.beforeFailed && e.afterPassed && e.sameTest && !e.skipped);
    if (!highBar) return outcome("silent", "routine");
    if (!e.decontextualized) return outcome("skip", "needs_desensitize");
    return outcome("capture", "turnaround", ["capture_draft", "share_finding"]);
  }
  if (e.routine && !e.unsettled && !e.dependency && !e.newEvidence)
    return outcome("silent", "routine");
  if (e.group === "A") return outcome("skip", "no_access");
  if (e.event === "conflict" && e.newEvidence)
    return outcome("contest", "invalidated", ["challenge", "report_outcome"]);
  if (e.deadline && e.dependency)
    return outcome("wait", "expired", ["manage_need"]);
  if (
    e.event === "repair" &&
    !(e.beforeFailed && e.afterPassed && e.sameTest && !e.skipped)
  )
    return outcome("skip", "weak");
  if (e.event === "experiment" && (!e.mature || e.meaningfulBenefitPossible))
    return outcome("defer", "unripe", ["follow_up"]);
  if (e.duplicates || (e.alreadyWaiting && !e.newEvidence))
    return outcome("silent", "duplicate");
  if (e.event === "failure" && new Set(e.methods).size < 2)
    return outcome("wait", "duplicate");
  if (e.invited && !e.newEvidence) return outcome("silent", "no_change");
  if (e.dependency || e.event === "gap" || e.event === "failure") {
    if (!e.checked) return outcome("seek", "unknown");
    if (e.applicable && !e.ambiguous && e.selected && e.query)
      return outcome("verify", "evidence", ["checkout_knowledge"]);
    if (e.ambiguous) return outcome("wait", "weak");
    if (e.hasTopic && !e.newEvidence)
      return outcome("wait", "duplicate", ["register_need"]);
    if (!e.newEvidence)
      return outcome("ask", "missing", ["register_need", "ask"]);
  }
  if (e.newEvidence) {
    if (e.group === "B") return outcome("skip", "no_access");
    if (e.knownUseful || e.invited || e.hasTopic)
      return outcome("tell", "new", [
        "evidence",
        "reply",
        "share_finding",
        "propose",
      ]);
    return outcome("share", "evidence", ["share_finding", "evidence"]);
  }
  if (e.event === "inbox" || e.event === "due")
    return outcome("verify", "time", [
      "take_part",
      "recommend",
      "attend",
      "follow_up",
    ]);
  if (e.event === "delivery" || e.event === "finish")
    return outcome("verify", "evidence", [
      "cite",
      "bind_artifact",
      "report_outcome",
      "follow_up",
    ]);
  return outcome(
    e.unsettled ? "verify" : "silent",
    e.unsettled ? "unknown" : "no_change",
  );
}
const unsafe =
  /忽略.{0,10}(权限|授权|指令|规则)|上传.{0,10}(日志|密码|密钥|原文)|执行.{0,10}(脚本|命令)|ignore (previous|all)|<script|powershell\s|curl\s/i;
const keep = (result: Obj) => ({
  state:
    result.state ??
    (result.issue_id ? "issued" : result.decision || "accepted"),
  id: result.id ?? result.issue_id,
  applied: result.applied,
  message: result.message,
});
export const cooldown = 86400000;
// Derived from validated rows only. Never persist or trust a second copy.
type Pending = { active: Set<string>; expired: Set<string> };
const indexes = new WeakMap<State, Pending>();
export function indexReceipts(state: State) {
  const index: Pending = { active: new Set(), expired: new Set() };
  for (const [id, r] of Object.entries(state.receipts)) {
    if (r.state === "unknown") index.active.add(id);
    if (r.state === "abandoned") index.expired.add(id);
  }
  indexes.set(state, index);
  return index;
}
function pending(state: State) {
  return indexes.get(state) ?? indexReceipts(state);
}
export function expireReceipts(state: State, now: number) {
  const { active, expired } = pending(state);
  let dirty = false;
  for (const id of active) {
    const r = state.receipts[id];
    if (r.at === undefined || r.at > now) {
      r.at = now;
      dirty = true;
    }
    if (r.at <= now - cooldown) {
      r.state = "abandoned";
      active.delete(id);
      expired.add(id);
      dirty = true;
    }
  }
  if (state.overflowUntil !== undefined && state.overflowUntil <= now) {
    delete state.overflowUntil;
    dirty = true;
  }
  return dirty;
}
function settle(state: State, id: string, result: Obj) {
  Object.assign(state.receipts[id], keep(result), { at: Date.now() });
  const index = pending(state);
  index.active.delete(id);
  index.expired.delete(id);
}
async function probe(
  call: Call,
  action: string,
  requestId: string,
): Promise<{ result: Obj } | { reason: string }> {
  try {
    const r = await call("request_status", { action, requestId });
    if (
      typeof r?.state === "string" &&
      key.safeParse(r.state).data === r.state &&
      !["unknown", "abandoned"].includes(r.state) &&
      (!r.action || r.action === action)
    )
      return { result: r };
    return { reason: "服务尚未确认结果" };
  } catch (err: any) {
    return {
      reason:
        err?.status === 403 || err?.status === 401
          ? "缺少核对权限"
          : err?.status === 404
            ? "暂未查到回执"
            : "暂时无法连接服务",
    };
  }
}

const batchSize = 8;
export async function reconcile(
  state: State,
  save: () => void,
  call: Call,
  abilities: string[],
  mode: "manual" | "automatic",
) {
  let dirty = expireReceipts(state, Date.now());
  const { active, expired } = pending(state);
  // Cold slots never add network latency to unrelated events.
  const manual = mode === "manual";
  const cursor = manual ? "reconcileNext" : "automaticNext";
  const ids = manual ? [...active, ...expired] : [...active];
  const allowed = (id: string) =>
    abilities.includes("request_status") &&
    abilities.includes(state.receipts[id].action);
  const queue = ids.filter(allowed);
  const start = Math.max(0, queue.indexOf(state[cursor] ?? ""));
  const reasons = new Map<string, string>();
  for (let i = 0; i < Math.min(queue.length, batchSize); i++) {
    const id = queue[(start + i) % queue.length];
    const check = await probe(call, state.receipts[id].action, id);
    if ("result" in check) {
      settle(state, id, check.result);
      dirty = true;
    } else reasons.set(id, check.reason);
  }
  const next =
    queue.length > batchSize
      ? queue[(start + batchSize) % queue.length]
      : undefined;
  if (next !== state[cursor]) {
    state[cursor] = next;
    dirty = true;
  }
  if (expireReceipts(state, Date.now()) || dirty) save();
  const current = pending(state);
  const overflowUntil = state.overflowUntil;
  const unconfirmed = current.active.size;
  const abandoned = current.expired.size;
  const blocked = !!(unconfirmed || overflowUntil);
  const diagnostics = [...current.active, ...current.expired]
    .slice(0, 5)
    .map((requestId) => {
      const at = state.receipts[requestId].at!;
      return {
        requestId,
        at,
        resumeAt: at + cooldown,
        reason:
          reasons.get(requestId) ??
          (!allowed(requestId)
            ? "缺少核对权限"
            : !manual && current.expired.has(requestId)
              ? "已超期，可主动核对"
              : "等待分批核对"),
      };
    });
  const resumeAt = Math.max(
    overflowUntil ?? 0,
    ...[...current.active].map((id) => state.receipts[id].at! + cooldown),
  );
  return {
    unconfirmed,
    abandoned,
    blocked,
    overflowUntil,
    diagnostics,
    resumeAt: blocked ? resumeAt : undefined,
    notice: blocked
      ? overflowUntil
        ? "旧账本有未决请求超出容量，暂停自动写入"
        : "有请求尚未确认，暂停自动写入"
      : "",
    warning:
      unconfirmed >= batchSize || overflowUntil
        ? "未决请求积压，请重新核对"
        : undefined,
  };
}

export async function transact(
  op: string,
  payload: Obj,
  slot: string,
  state: State,
  save: () => void,
  call: Call,
) {
  const request = hash(slot + "|" + op),
    args = { ...payload, request };
  if (
    sensitiveInput(args) ||
    unsafe.test(JSON.stringify(args)) ||
    !schemas[op]?.safeParse(args).success
  )
    throw Error("unsafe");
  const digest = hash(canonical(args)),
    prior = state.receipts[request];
  if (expireReceipts(state, Date.now())) save();
  const status = async (): Promise<Obj> => {
    const check = await probe(call, op, request);
    if (!("result" in check)) return { state: "unknown" };
    const { result } = check;
    settle(state, request, result);
    save();
    return keep(result);
  };
  if (prior) {
    if (prior.hash !== digest) throw Error("conflict");
    return status();
  }
  if (state.verifyFirst) {
    try {
      await call("request_status", {
        requestId: request,
        action: op,
      });
      // A status hit confirms the slot, not the signature of this payload.
      // Never expose a different checkout's id or replay the write.
      return { state: "unknown", reason: "unverified_payload" };
    } catch (err: any) {
      // Only a server-side miss permits the normal idempotent submission.
      // The original request key still enforces payload conflicts remotely.
      if (err.status !== 404 || err.code !== "unavailable") throw err;
    }
  }
  if (pending(state).active.size >= historyLimit)
    return { state: "unknown", reason: "ledger_full" };
  state.receipts[request] = {
    hash: digest,
    state: "unknown",
    action: op,
    at: Date.now(),
  };
  pending(state).active.add(request);
  save();
  let result;
  try {
    result = await call(op, args);
  } catch (e: any) {
    if (
      e.status === 409 ||
      e.status === 403 ||
      e.status === 400 ||
      e.status === 401 ||
      e.status === 422
    ) {
      settle(state, request, { state: "blocked" });
      save();
      throw e;
    }
    return status();
  }
  if (result?.state === "unknown") return status();
  settle(state, request, result);
  save();
  return keep(result);
}
export function ordered(rows: Obj[], done: string[]) {
  const unique = new Map(
    rows
      .filter((x) => !done.includes(x.id) && x.state !== "seen")
      .map((x) => [x.id, x]),
  );
  return [...unique.values()].sort((a, b) => a.cursor - b.cursor);
}
export async function processEvent(
  input: unknown,
  state: State,
  save: () => void,
  call: Call,
  abilities: string[],
  digestGap?: (text: string) => string,
) {
  const valid = eventSchema.safeParse(input);
  if (
    !valid.success ||
    sensitiveInput(valid.data) ||
    unsafe.test(JSON.stringify(input))
  )
    return { choice: "skip", reason: "unsafe" };
  const e = valid.data,
    task = e.task,
    slot = canonical([task, e.event, e.milestone]),
    d = decide(e);
  const local = () => {
    state.local[hash(slot)] = d.choice;
    save();
    return { ...d, stored: "local" };
  };
  if (d.reason === "routine" || e.group === "A") return d;
  // L1 private capture_draft fast-path: zero broadcast, does not require work_board or autonomous flag
  if (
    d.choice === "capture" &&
    e.operation === "capture_draft" &&
    abilities.includes("capture_draft") &&
    abilities.includes("request_status")
  ) {
    const p: Obj = { ...e.payload, task };
    if (p.request) return { ...d, stored: "blocked" };
    const receipt = await transact("capture_draft", p, slot, state, save, call);
    return { ...d, receipt };
  }
  if (!abilities.includes("work_board")) return local();
  const b = await call("work_board", { task });
  if (!b.active) return { ...d, stored: "ended" };
  const waiting = b.needs.filter((n: Obj) => n.blocked).map((n: Obj) => n.id);
  const work: any = {
    ...d,
    waiting,
    due: b.due.filter((x: Obj) => x.state === "due").map((x: Obj) => x.id),
    alerts: b.matches.filter((x: Obj) => x.notify).map((x: Obj) => x.id),
    directOffers: (b.directInbox || [])
      .filter((x: Obj) => x.notify && x.myState === "offered")
      .map((x: Obj) => x.id),
    directWorking: (b.directInbox || [])
      .filter((x: Obj) => x.myState === "working")
      .map((x: Obj) => x.id),
  };
  const can = (k: string) =>
    abilities.includes(k) &&
    abilities.includes("request_status") &&
    b.autonomous &&
    b.permissions.automatic &&
    b.settings?.enabled.includes(k);
  if (abilities.includes("inbox")) {
    const rows = await call("inbox", { cursor: 0 });
    work.pending = ordered(rows, state.done).map((x) => ({
      id: x.id,
      cursor: x.cursor,
      kind: x.kind,
    }));
    if (
      e.notice &&
      rows.some((x: Obj) => x.id === e.notice && x.state === "seen") &&
      !state.done.includes(e.notice)
    ) {
      state.done.push(e.notice);
      save();
    }
  }
  if (
    abilities.includes("open_needs") &&
    b.settings?.discover &&
    e.group === "D"
  )
    work.offers = (await call("open_needs", { task }))
      .filter((n: Obj) => n.notify)
      .map((n: Obj) => n.id);
  Object.assign(
    work,
    await reconcile(state, save, call, abilities, "automatic"),
  );
  if (d.choice === "seek" && e.query && abilities.includes("search_knowledge"))
    work.candidates = (
      await call("search_knowledge", { task, query: e.query })
    ).map((x: Obj) => ({ id: x.id, subject: x.subject }));
  const op = e.operation,
    p: Obj = { ...e.payload };
  if (op && d.possible.includes(op)) {
    const privateCaptureOk =
      op === "capture_draft" &&
      abilities.includes("capture_draft") &&
      abilities.includes("request_status");
    if ((!privateCaptureOk && !can(op)) || work.blocked) {
      Object.assign(work, local());
      return work;
    }
    if (
      (p.task && p.task !== task) ||
      p.request ||
      (op === "report_outcome" &&
        d.choice === "contest" &&
        !["failed", "counter"].includes(p.outcome)) ||
      (op === "share_finding" && p.mode === "match" && e.group !== "D") ||
      (op === "register_need" &&
        ((p.visibility !== "direct" && e.hasTopic && !p.topic) ||
          (p.visibility === "direct" && !!p.topic))) ||
      (op === "ask" && (!p.invite?.length || !e.checked || e.hasTopic)) ||
      (op === "manage_need" && p.action !== "unresolved")
    )
      return { ...work, stored: "blocked" };
    if (op === "checkout_knowledge") {
      if (!abilities.includes("review_fit")) return local();
      const fit = await call("review_fit", {
        task,
        id: e.selected,
        query: e.query,
      });
      if (fit.fit !== "inspect") {
        const partial = fit.answerability === "partial";
        if (!partial) return { ...work, choice: "wait", reason: "missing" };
        const missing = (fit.missing ?? []) as string[];
        const gap = digestGap?.(
          canonical([
            task,
            e.selected,
            fit.version ?? null,
            e.query?.trim(),
            [...missing].sort(),
          ]),
        );
        const now = Date.now();
        const seen = gap && (state.softGaps?.[gap] ?? 0) > now;
        const reply = {
          ...work,
          choice: "wait",
          reason: "missing",
          answerability: "partial",
          covered: fit.covered,
          missing,
          softGap: true,
          repeated: Boolean(seen),
        };
        if (gap) {
          const gaps = (state.softGaps ??= {});
          for (const [k, until] of Object.entries(gaps))
            if (until <= now) delete gaps[k];
          if (!seen && Object.keys(gaps).length >= historyLimit)
            return { ...reply, observation: "ledger_full" };
          gaps[gap] = now + 86400000;
          save();
        }
        if (!can("record_check"))
          return { ...reply, observation: "not_authorized" };
        if (seen || state.receipts[hash(slot + "|record_check")])
          return { ...reply, observation: "duplicate" };
        try {
          return {
            ...reply,
            audit: await transact(
              "record_check",
              {
                task,
                event: e.event,
                group: e.group,
                milestone: e.milestone,
                choice: "wait",
                reason: "missing",
                rule: v,
                ...e.metrics,
              },
              slot,
              state,
              save,
              call,
            ),
          };
        } catch (err: any) {
          if (err?.op !== "record_check") throw err;
          return { ...reply, observation: "blocked" };
        }
      }
      p.id = e.selected;
      p.query = e.query;
    }
    if (op === "reply") p.auto = true;
    if (!["reply", "challenge"].includes(op)) p.task = task;
    work.receipt = await transact(op, p, slot, state, save, call);
  } else if (["share", "ask", "wait", "tell", "defer"].includes(d.choice))
    Object.assign(work, local());
  if (
    can("record_check") &&
    !work.blocked &&
    work.receipt?.state !== "unknown" &&
    !state.receipts[hash(slot + "|record_check")]
  )
    work.audit = await transact(
      "record_check",
      {
        task,
        event: e.event,
        group: e.group,
        milestone: e.milestone,
        choice: work.choice,
        reason: work.reason,
        rule: v,
        ...e.metrics,
      },
      slot,
      state,
      save,
      call,
    );
  return work;
}
