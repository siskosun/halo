import {
  canonical,
  hash,
  human,
  need,
  put,
  values,
  type State,
  type Obj,
  type Item,
  type Ctx,
} from "./model.ts";
import { defaults, type Limits } from "../contracts/traffic.ts";

const minute = 60000,
  day = 1440 * minute;
const today = (t: number) => Math.floor((t + 480 * minute) / day);
const norm = (x: unknown) =>
  String(x ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\p{Cf}\s]/gu, "");
const digest = (...parts: unknown[]) => hash(canonical(parts));
const staff = (uid: string) => "u-" + hash(uid);
export const chain = (root: string) => "c-" + hash(root);
export const limits = (s: State): Limits => ({
  ...defaults,
  ...s.traffic.config?.limits,
});
export const management = [
  "traffic_status",
  "traffic_policy",
  "traffic_appeal",
  "traffic_decide",
];
export const sends = [
  "acknowledge",
  "open_review",
  "ask",
  "reply",
  "supplement",
  "evidence",
  "publish_draft",
  "promote_draft",
  "quick_share",
  "share_experience",
  "propose",
  "submit_finding",
  "resume_draft",
  "challenge",
  "risk",
  "report_outcome",
  "register_need",
  "share_finding",
  "recommend",
  "manage_need",
  "take_part",
  "collab_profile",
  "moderate",
  "topic_state",
  "add_alias",
];
export const loadTraffic = (op: string) =>
  [
    ...sends,
    ...management,
    "worker",
    "relay",
    "work_board",
    "open_needs",
    "review_offers",
    "patrol_health",
    "review",
    "source_release",
    "handover",
    "acknowledge",
    "withdraw_source",
    "resolve",
    "sync",
    "reconcile",
  ].includes(op);
const levels = ["normal", "throttle", "review", "quarantine", "disabled"];
function account(s: State, uid: string) {
  const id = staff(uid);
  return (
    s.traffic[id] ??
    put(s, "traffic", {
      id,
      owner: uid,
      level: "normal",
      events: [],
      received: [],
      rejects: [],
      history: [],
      summary: {},
    })
  );
}
function status(p: Item | undefined, now: number) {
  return p?.level === "throttle" && p.until <= now
    ? "normal"
    : (p?.level ?? "normal");
}
function log(p: Item, now: number, by: string, reason: string) {
  p.history = [{ at: now, by, level: p.level, reason }, ...p.history].slice(
    0,
    30,
  );
}
function combine(p: Item, now: number, reason: string) {
  if (p.summary.day !== today(now))
    p.summary = { day: today(now), count: 0, byReason: {} };
  p.summary.count++;
  p.summary.last = now;
  p.summary.byReason[reason] = (p.summary.byReason[reason] || 0) + 1;
}
export function backlogged(s: State, product: string) {
  const b = (s as Obj).backlog?.[product],
    cfg = limits(s);
  return !!b && (b.waiting >= cfg.backlog || b.minutes >= cfg.queuedMinutes);
}
export function remaining(s: State, c: Ctx) {
  const p = s.traffic[staff(c.uid)],
    cfg = limits(s);
  if (status(p, c.now) !== "normal") return 0;
  const todayAuto = (p?.events || []).filter(
    (a: Obj) => a.auto && !a.urgent && today(a.at) === today(c.now),
  );
  return Math.max(
    0,
    Math.min(
      cfg.daily - todayAuto.length,
      cfg.candidates - todayAuto.filter((a: Obj) => a.candidate).length,
    ),
  );
}
export function isolated(s: State, owner: string, now: number) {
  return ["quarantine", "disabled"].includes(
    status(s.traffic[staff(owner)], now),
  );
}
export function allowProductFeedback(s: State,c: Ctx) {
  return status(s.traffic[staff(c.uid)],c.now)==="normal";
}
export function enforceSuspension(s: State, c: Ctx, op: string, b: Obj) {
  if (c.web || status(s.traffic[staff(c.uid)], c.now) !== "disabled") return;
  need(
    ["acknowledge", "request_status", "inbox"].includes(op),
    "员工的 Agent 已停用，仅保留待办查看与确认收尾；请本人登录网页「接入与设置」提交申诉或在「引用与纠错」反馈问题",
    403,
    "suspended",
  );
}
export function governTraffic(s: State, c: Ctx, op: string, b: Obj) {
  human(c);
  const cfg = limits(s),
    now = c.now;
  if (op === "traffic_status") {
    const describe = (x: Item | undefined, uid: string) => {
      const events = (x?.events ?? []).filter(
        (a: Obj) => today(a.at) === today(now),
      );
      return {
        uid,
        level: status(x, now),
        until: x?.until,
        appeal: x?.appeal,
        review: x?.review,
        history: x?.history ?? [],
        summary:
          x?.summary?.day === today(now)
            ? x.summary
            : { count: 0, byReason: {} },
        sent: events.filter((a: Obj) => !a.urgent).length,
        auto: events.filter((a: Obj) => a.auto && !a.urgent).length,
        urgent: events.filter((a: Obj) => a.urgent).length,
        received: (x?.received ?? []).filter(
          (a: Obj) => today(a.at) === today(now),
        ).length,
      };
    };
    return {
      limits: cfg,
      self: describe(s.traffic[staff(c.uid)], c.uid),
      admin: !!c.user.admin,
      team: c.user.admin
        ? values(s.people)
            .filter((x) => x.active || s.traffic[staff(x.id)])
            .map((x) => describe(s.traffic[staff(x.id)], x.id))
        : [],
    };
  }
  if (op === "traffic_appeal") {
    const p = account(s, c.uid);
    need(
      status(p, now) !== "normal" || p.summary.count > 0,
      "当前没有需要申诉的限制",
      409,
    );
    need(!p.appeal, "申诉已在处理", 409);
    p.appeal = { at: now, reason: b.reason };
    return { state: "pending" };
  }
  need(c.user.admin, "仅管理员可处理", 403);
  if (op === "traffic_policy") {
    const next = { ...cfg, ...b.limits };
    need(
      next.burst <= next.daily &&
        next.totalBurst <= next.totalDaily &&
        next.burst <= next.totalBurst &&
        next.daily <= next.totalDaily &&
        next.throttleAt < next.reviewAt &&
        next.reviewAt < next.isolateAt &&
        next.isolateAt < next.disableAt,
      "请核对额度及分级顺序",
      422,
    );
    put(s, "traffic", {
      id: "config",
      limits: next,
      at: now,
      by: c.uid,
      reason: b.reason,
    });
    return { state: "saved" };
  }
  need(
    c.uid !== b.employee && s.people[b.employee],
    "不能处理自己或未知员工",
    403,
  );
  const p = account(s, b.employee);
  p.level = b.level;
  p.until = b.level === "throttle" ? now + cfg.cooldown * minute : null;
  if (b.level === "normal") {
    // Never erase admitted events, dedup or recipient counters when restoring access.
    p.rejects = [];
    p.review = null;
  } else p.review = { at: now, reason: b.reason };
  p.appeal = null;
  log(p, now, c.uid, b.reason);
  return { state: b.level };
}
function deny(
  s: State,
  c: Ctx,
  why: string,
  abusive: boolean,
  op: string,
  undo: () => void,
) {
  undo();
  const p = account(s, c.uid),
    cfg = limits(s),
    now = c.now;
  combine(p, now, why);
  if (abusive) {
    p.rejects = [
      ...p.rejects.filter((t: number) => t > now - 10 * minute),
      now,
    ].slice(-cfg.disableAt);
    const n = p.rejects.length;
    const rank =
      n >= cfg.disableAt
        ? 4
        : n >= cfg.isolateAt
          ? 3
          : n >= cfg.reviewAt
            ? 2
            : n >= cfg.throttleAt
              ? 1
              : 0;
    if (rank > levels.indexOf(status(p, now))) {
      p.level = levels[rank];
      p.until = rank === 1 ? now + cfg.cooldown * minute : null;
      if (rank >= 2) p.review = { at: now, operation: op, reason: why };
      log(p, now, "system", why);
    }
  }
  const stopReason =
    why + "，已合并到本人摘要。请在接入与设置中查看限制或申诉。";
  return {
    state: "stopped",
    applied: false,
    limitedByTraffic: true,
    stopReason,
    reason: stopReason,
  };
}
export function chainOf(n: Item) {
  return n.topic || n.id;
}
function ledger(s: State, root: string) {
  const id = chain(root);
  return (
    s.traffic[id] ?? put(s, "traffic", { id, count: 0, people: [], depth: 0 })
  );
}
export function muted(
  s: State,
  root: string | undefined,
  owner: string | undefined,
  now: number,
) {
  const l = root ? s.traffic[chain(root)] : undefined;
  const cfg = limits(s);
  return !!(
    (owner && status(s.traffic[staff(owner)], now) !== "normal") ||
    (l &&
      (l.stopped ||
        l.count > cfg.messages ||
        l.people.length > cfg.reach ||
        l.depth > cfg.depth))
  );
}
export function canInvite(
  s: State,
  root: string,
  sender: string,
  recipient: string,
  now: number,
) {
  const l = ledger(s, root);
  if (muted(s, root, sender, now)) return false;
  if (!l.people.includes(recipient) && l.people.length >= limits(s).reach) {
    l.stopped = true;
    combine(account(s, sender), now, "协作链已达上限");
    return false;
  }
  return true;
}
export function reserve(
  s: State,
  recipient: string,
  root: string,
  source: string | undefined,
  key: string,
  now: number,
  depth = 0,
  secondary = false,
  deferred = false,
) {
  const cfg = limits(s),
    p = account(s, recipient),
    l = ledger(s, root);
  const event = hash(key);
  p.received = p.received.filter((x: Obj) => today(x.at) === today(now));
  const existing = p.received.find((x: Obj) => x.event === event);
  if (muted(s, root, source, now)) return false;
  if (existing) return existing.allowed;
  const fresh = !l.people.includes(recipient);
  if (
    depth > cfg.depth ||
    (fresh && l.people.length >= cfg.reach) ||
    (secondary && l.count >= cfg.messages)
  ) {
    l.stopped = true;
    if (source) combine(account(s, source), now, "协作链已达上限");
    return false;
  }
  if (
    !deferred &&
    p.received.filter((x: Obj) => today(x.at) === today(now) && x.allowed)
      .length >= cfg.recipient
  ) {
    combine(p, now, "普通提醒已合并");
    return false;
  }
  if (fresh) l.people.push(recipient);
  if (secondary) l.count++;
  l.depth = Math.max(l.depth, depth);
  if (!deferred) p.received.push({ at: now, event, allowed: true });
  return true;
}
// The record is marked atomically when an authorised client first sees this alert.
export function wakeOnce(
  s: State,
  item: Item,
  c: Ctx,
  n: Item,
  source: string,
  key: string,
) {
  if (item.silent || item.wakeChecked || muted(s, chainOf(n), n.owner, c.now))
    return false;
  (c as Obj).woke = true;
  if (backlogged(s, n.product)) {
    const acc = account(s, c.uid);
    item.wakeChecked = c.now;
    if (acc.lastBacklogDigest && c.now - acc.lastBacklogDigest < 30 * minute) {
      combine(acc, c.now, "审核积压，提醒已降频合并");
      return false;
    }
    acc.lastBacklogDigest = c.now;
    delete acc.lastBacklogEvent; // 这轮由站内唤醒占用，不能沿用上一轮的外发事件。
    return reserve(s, c.uid, chainOf(n), source, key, c.now);
  }
  item.wakeChecked = c.now;
  return reserve(s, c.uid, chainOf(n), source, key, c.now);
}
export const vital = (kind: string) =>
  ["correction", "repair", "recheck", "dispute", "risk"].includes(kind);
export function mayRelay(s: State, j: Item, now: number) {
  if (vital(j.kind)) return true;
  const q = s.topics[j.topic],
    sender =
      j.sender ||
      s.messages[j.event]?.owner ||
      q?.owner ||
      s.claims[j.object]?.owner;
  if (j.silent || muted(s, j.chain || j.topic, sender, now)) return false;
  if (
    j.kind === "direct_invite" ||
    j.kind === "direct_accept" ||
    j.kind === "direct_decline"
  ) {
    const ok = reserve(
      s,
      j.owner,
      j.chain || j.topic || j.object,
      j.sender,
      j.id,
      now,
      0,
      false,
      true,
    );
    if (ok) j.reservedAt = now;
    return ok;
  }
  if (q && backlogged(s, q.product)) {
    const acc = account(s, j.owner);
    // 同一投递事件重试仍要核对静默和当天配额，但不占用新的降频窗口。
    const inWindow =
      acc.lastBacklogDigest && now - acc.lastBacklogDigest < 30 * minute;
    if (inWindow && acc.lastBacklogEvent !== j.id) {
      combine(acc, now, "审核积压，提醒已降频合并");
      return false;
    }
    if (
      !reserve(s, j.owner, j.chain || j.topic || j.object, j.sender, j.id, now)
    )
      return false;
    if (!inWindow) {
      acc.lastBacklogDigest = now;
      acc.lastBacklogEvent = j.id;
    }
    j.reservedAt = now;
    return true;
  }
  // Existing queues and retries on a later day reserve the current recipient budget too.
  if (j.reservedAt && today(j.reservedAt) === today(now)) return true;
  if (!reserve(s, j.owner, j.chain || j.topic || j.object, j.sender, j.id, now))
    return false;
  j.reservedAt = now;
  return true;
}

export function protect(
  s: State,
  c: Ctx,
  op: string,
  b: Obj,
  out: Obj,
  undo: () => void,
) {
  if (op === "share_finding" && out.state === "stopped" && out.quotaReached)
    return deny(s, c, "自动候选额度已满", true, op, undo);
  if (
    !sends.includes(op) ||
    out.duplicate ||
    ["merged", "stopped", "draft", "discarded", "preview"].includes(out.state)
  )
    return out;
  if (
    (op === "acknowledge" && b.action !== "reassign") ||
    (op === "report_outcome" && !["counter", "failed"].includes(b.outcome)) ||
    (op === "share_finding" && b.mode === "private") ||
    (op === "register_need" && b.visibility === "private") ||
    (op === "manage_need" &&
      !["handover", "reopen", "escalate"].includes(b.action)) ||
    (op === "take_part" && b.action !== "start") ||
    (op === "collab_profile" && !b.discover) ||
    (op === "moderate" && b.decision !== "publish") ||
    (op === "topic_state" && b.state !== "open")
  )
    return out;
  const urgent = [
    "risk",
    "challenge",
    "report_outcome",
    "acknowledge",
  ].includes(op);
  const auto = !c.web || !!c.agent,
    now = c.now,
    cfg = limits(s);
  const p = account(s, c.uid),
    level = status(p, now);
  const block = (msg: string, abusive = true) =>
    deny(s, c, msg, abusive, op, undo);
  const ev: Obj[] = p.events.filter((a: Obj) => a.at > now - day);
  const active = ev.filter((a) => a.urgent === urgent);
  const daily = active.filter((a) => today(a.at) === today(now)),
    short = active.filter((a) => a.at > now - 10 * minute);
  const signal = s.signals[out.id] || s.signals[b.id];
  const n =
    (op === "open_review" ? undefined : s.needs[b.need]) ||
    s.needs[b.id] ||
    s.needs[out.id];
  const q = s.topics[b.topic] || s.topics[out.id] || s.topics[n?.topic];
  if (op === "moderate" && q && isolated(s, q.owner, c.now))
    return block("发起人传播已暂停", false);
  const card = s.claims[out.id] || s.claims[b.id];
  const m = s.messages[out.message];
  const t = s.tasks[b.task || c.task!];
  const product =
    q?.product || n?.product || card?.product || signal?.product || t?.product;
  const release = q?.release || n?.release || card?.release || t?.release;
  const root =
    (n && chainOf(n)) ||
    q?.id ||
    card?.topic ||
    signal?.topic ||
    card?.id ||
    signal?.id;
  const seeking =
    op === "ask" ||
    op === "register_need" ||
    (op === "reply" && b.kind === "question") ||
    op === "manage_need";
  const candidate =
    ["propose", "submit_finding", "resume_draft"].includes(op) ||
    (op === "share_finding" && b.mode === "match");
  const source = s.evidence[out.evidence || out.id || b.ref];
  const roots: string[] = Array.from(
    new Set<string>(
      source
        ? [source.root]
        : (m?.roots ??
            signal?.ownRoots ??
            card?.roots ??
            (b.refs ?? [])
              .map((k: string) => s.evidence[k]?.root)
              .filter(Boolean)),
    ),
  ).sort();
  // A repost, alias, model change or category change is not a new source. Distinct workflow transitions remain possible.
  const family =
    op === "ask" || op === "register_need"
      ? "need"
      : m || (op === "share_finding" && b.need)
        ? "message"
        : candidate
          ? "candidate"
          : op;
  const target =
    family === "need"
      ? [
          product,
          release,
          t?.group || q?.group,
          norm(b.title || b.brief),
          norm(b.missing || b.body),
          ...((b.visibility === "direct" || n?.visibility === "direct")
            ? [
                "direct",
                [...(n?.targetAgentIds || b.targetAgentIds || [])]
                  .sort()
                  .join(","),
              ]
            : []),
        ]
      : op === "evidence"
        ? [product, release, b.source, b.revision, norm(b.locator)]
        : op === "recommend"
          ? [root, n?.round, s.capabilities[b.helper]?.owner]
          : op === "manage_need" || op === "take_part"
            ? [root, n?.round, b.action, out.state]
            : op === "collab_profile"
              ? [b.task, hash(canonical({ ...b, request: undefined }))]
              : op === "open_review"
                ? [b.id, out.id]
                : op === "add_alias"
                  ? [b.id, norm(b.term)]
                  : candidate
                    ? [
                        product,
                        release,
                        q?.id || signal?.topic,
                        card?.base,
                        card?.parents?.slice().sort(),
                        norm(card?.body || signal?.body),
                        card?.limits || signal?.limits,
                      ]
                    : op === "acknowledge"
                      ? [b.id, b.assignee]
                      : op === "risk"
                        ? norm(b.body)
                        : op === "report_outcome"
                          ? [b.id, b.outcome, norm(b.reason)]
                          : op === "challenge"
                            ? [b.id, b.locator, norm(b.reason), out.state]
                            : [
                                root || b.id || product,
                                n?.round,
                                roots.length
                                  ? null
                                  : norm(b.body || b.reason || b.term),
                              ];
  const key = digest(family, target, roots);
  // Human evidence can represent distinct experimental runs at the same site.
  // Publishing it still shares a source-location key, even if a run label changes.
  const refs: string[] = source
    ? [source.id]
    : (m?.refs ?? signal?.ownRefs ?? card?.refs ?? b.refs ?? []);
  const anchors = Array.from(
    new Set(
      refs.map((k) => {
        let e = s.evidence[k];
        const seen = new Set<string>();
        while (e?.origin && !seen.has(e.id) && s.evidence[e.origin]) {
          seen.add(e.id);
          e = s.evidence[e.origin];
        }
        return e
          ? digest(e.product, e.release, e.source, e.revision, norm(e.locator))
          : k;
      }),
    ),
  ).sort();
  const bySource =
    anchors.length && op !== "evidence"
      ? digest(family, target, anchors)
      : null;
  const duplicate = active.some(
    (a) => a.key === key || (bySource && a.bySource === bySource),
  );
  if (
    duplicate &&
    !(op === "propose" && !auto) &&
    ![
      "take_part",
      "manage_need",
      "collab_profile",
      "topic_state",
      "moderate",
      "report_outcome",
    ].includes(op)
  )
    return block("同来源和业务对象已受理", false);
  if (urgent) {
    if (short.length >= cfg.urgentBurst || daily.length >= cfg.urgentDaily)
      return block("紧急通道额度已满", false);
  } else {
    if (level !== "normal")
      return block(
        (
          {
            throttle: "短时限流",
            review: "等待人工复核",
            quarantine: "已隔离传播",
            disabled: "传播已停用",
          } as Obj
        )[level],
      );
    if (
      short.length >= cfg.totalBurst ||
      daily.length >= cfg.totalDaily ||
      (auto &&
        (short.filter((a) => a.auto).length >= cfg.burst ||
          daily.filter((a) => a.auto).length >= cfg.daily))
    )
      return block("员工传播额度已满");
    if (
      auto &&
      seeking &&
      daily.filter((a) => a.auto && a.seeking).length >= cfg.questions
    )
      return block("自动求助额度已满");
    if (
      auto &&
      candidate &&
      daily.filter((a) => a.auto && a.candidate).length >= cfg.candidates
    )
      return block("自动候选额度已满");
    if (candidate && product && backlogged(s, product)) {
      const bl = (s as Obj).backlog?.[product];
      const shareCap = Math.max(5, Math.floor(cfg.backlog / 3));
      if (
        bl?.topOwnerId === c.uid &&
        Number(bl.topOwnerCount || 0) >= shareCap
      )
        return block(
          "该产品待审积压中您的提案占比较高，请先在原提案补充材料或等待复核",
          false,
        );
    }
    const onExistingChain = Boolean(b.topic || b.need);
    if (
      auto &&
      backlogged(s, product) &&
      (candidate || !onExistingChain || b.kind === "question")
    )
      return block("产品审核积压", false);
    if (root) {
      const l = ledger(s, root);
      const depth =
        op === "recommend"
          ? (values(s.helpers).find(
              (h) =>
                h.need === n?.id && h.owner === c.uid && h.round === n?.round,
            )?.depth ?? 0) + 1
          : m
            ? m.parent
              ? (s.messages[m.parent]?.chainDepth ?? 1) + 1
              : op === "ask"
                ? 0
                : 1
            : b.need
              ? (values(s.helpers).find(
                  (h) =>
                    h.need === n?.id &&
                    h.owner === c.uid &&
                    h.round === n?.round,
                )?.depth ?? 0) + 1
              : 0;
      if (
        l.count >= cfg.messages ||
        depth > cfg.depth ||
        (l.stopped && op === "recommend")
      ) {
        const r = block("协作链已达上限", false);
        ledger(s, root).stopped = true;
        return r;
      }
      l.count++;
      l.depth = Math.max(l.depth, depth);
      if (m) m.chainDepth = depth;
    }
  }
  ev.push({ at: now, auto, urgent, key, bySource, seeking, candidate });
  p.events = ev;
  return out;
}
