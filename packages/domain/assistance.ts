import {
  type State,
  type Ctx,
  type Item,
  type Obj,
  allowedTask,
  values,
  check,
  need,
  get,
  put,
  stamp,
  hash,
  id,
  canonical,
  unique,
  dataText,
  human,
  reviewer,
  sees,
  belongs,
} from "./model.ts";
import {
  rules,
  v,
  newRound,
  roundKey,
  active,
  available,
  validTask,
  profileFor,
  notifyState,
  canJoin,
  invitation,
  pair,
  fanout,
  environment,
  localDay,
  day,
  invite,
  fields,
  same,
  scopeOf,
  suggest,
} from "./routing.ts";
import { canRead } from "./community.ts";
import {
  pathAccess,
  sourceLive,
  decision,
  readable,
  unresolved,
} from "./knowledge.ts";
import {
  board,
  openings,
  metrics,
  matchVisible,
  readableNeed,
} from "./board.ts";
import { budget, propose } from "./review.ts";
import { assess } from "./fit.ts";
import { clean, compileQuery, queryFitsContext } from "./chinese.ts";
import { assistanceOps, collabReads } from "../contracts/collaboration.ts";
import {
  assertSpaceWritable,
  commonsAllowedSubjects,
  hasLocalPathLeak,
  isCommons,
  spaceKindOf,
  validateCommonsCapsule,
  validateCommonsSubtopic,
} from "./commons.ts";
// Preserve case-sensitive business keys (e.g., SKU-A vs sku-a) when proposing cross-task need matches.
const CASE_KEY_RE = /\b[A-Za-z][A-Za-z0-9_-]{1,31}\b/g;
function hasCaseKeyConflict(a: string, b: string): boolean {
  const keysA = new Set(a.match(CASE_KEY_RE) || []);
  const keysB = new Set(b.match(CASE_KEY_RE) || []);
  for (const ka of keysA) {
    for (const kb of keysB) {
      if (ka.toLowerCase() === kb.toLowerCase() && ka !== kb) return true;
    }
  }
  return false;
}
function findSimilarNeeds(
  s: State,
  c: Ctx,
  t: Item,
  b: Obj,
  excludeId?: string,
) {
  const queryText = [b.brief, b.missing, ...(b.conditions || [])]
    .filter(Boolean)
    .join(" ");
  const matcher = compileQuery(queryText);
  return values(s.needs)
    .filter(
      (n) =>
        n.id !== excludeId &&
        !["solved", "cancelled"].includes(n.state) &&
        (n.owner === c.uid || n.visibility !== "private") &&
        same(t, n) &&
        n.subject === b.subject &&
        readableNeed(s, c, n) &&
        !hasCaseKeyConflict(queryText, [n.brief, n.missing].join(" ")),
    )
    .map((n) => ({
      n,
      score: matcher([n.brief, n.missing, ...(n.conditions || [])]).score,
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.n.at - a.n.at)
    .slice(0, 5)
    .map(({ n }) => ({
      id: n.id as string,
      brief: n.brief as string,
      state: n.state as string,
      sameTask: n.task === t.id,
    }));
}
const validates = (s: State, c: Ctx, t: Item, k: string) => {
  const e = get(s, "evidence", k);
  need(
    e.task === t.id &&
      e.owner === c.uid &&
      same(t, e) &&
      readable(c, e) &&
      sourceLive(s, e),
  );
  return e;
};
export const collaborative = (op: string) =>
  [
    ...assistanceOps,
    ...collabReads,
    "collab_profile",
    "collab_policy",
    "judge_check",
    "submit_finding",
    "assess_finding",
  ].includes(op);
export function control(s: State, c: Ctx, t: Item, op: string) {
  const profile = profileFor(s, t.id),
    cfg = rules(s, t.product);
  need(
    c.autonomous &&
      c.verified &&
      c.task === t.id &&
      c.actions?.includes(op) &&
      cfg.automatic &&
      profile?.epoch === c.user.epoch &&
      profile?.owner === c.uid &&
      profile.enabled.includes(op) &&
      !t.workState &&
      (!profile.agent || profile.agent === c.agent) &&
      (!profile.availability || profile.availability > c.now),
    "请确认任务、自动协作开关与本人授权",
    403,
  );
  if (
    [
      "manage_need",
      "register_need",
      "share_finding",
      "take_part",
      "recommend",
      "ask",
      "evidence",
      "reply",
      "propose",
    ].includes(op)
  )
    need(!s.policies[t.product]?.pauseAgents, "已暂停自动投稿", 403);
}
const change = (row: Item, c: Ctx, state: string, reason: string) => {
  (row.history ??= []).push({
    prior: row.state,
    at: c.now,
    state,
    reason,
    by: c.uid,
  });
  row.state = state;
  row.reason = reason;
  row.updated = c.now;
};
function stop(s: State, n: Item) {
  for (const h of values(s.helpers))
    if (h.need === n.id && ["offered", "working"].includes(h.state))
      h.state = "ended";
  for (const m of values(s.matches))
    if (m.need === n.id && !m.grade && m.state !== "adopt") m.state = "dismiss";
}
const receipt = (x: Item) => ({ id: x.id, state: x.state, applied: true });
const merged = (x: Item) => ({ id: x.id, state: "merged", applied: false });
const humanFields = [
  "decision",
  "missing",
  "body",
  "brief",
  "limits",
  "verify",
  "trigger",
  "reason",
  "method",
  "denominator",
  "window",
];
function guardBody(b: Obj, op: string) {
  for (const name of humanFields)
    if (b[name] && op !== "record_check") dataText(b[name]);
  for (const item of b.conditions ?? []) dataText(item);
}
function signed(s: State, c: Ctx, t: Item, b: Obj, mode: string): Obj {
  const refs = unique<string>(b.refs ?? []),
    ev = refs.map((k) => validates(s, c, t, k));
  const topic = b.topic ? get(s, "topics", b.topic) : undefined;
  if (topic)
    need(
      same(t, topic) &&
        canRead(s, c, topic) &&
        !topic.rejected &&
        topic.state !== "pending",
    );
  if (b.claim || b.prior) {
    const x = get(s, "claims", b.claim || b.prior);
    need(
      same(t, x) &&
        x.reviewedBy &&
        pathAccess(s, c, x) &&
        x.state === "active" &&
        x.refs.every((k: string) => sourceLive(s, s.evidence[k])),
    );
  }
  const linked = s.claims[b.claim || b.prior];
  const all = unique([...refs, ...(topic?.refs ?? [])]) as string[];
  for (const k of all)
    need(readable(c, s.evidence[k]) && sourceLive(s, s.evidence[k]));
  for (const k of fields)
    check(!t[k] || !b[k] || b[k] === t[k], "请核对当前任务的统计范围");
  check(
    queryFitsContext(b.brief, t.product, t.release, s.policies),
    "请核对题面范围",
  );
  const extraSubjects = commonsAllowedSubjects(s, t.product);
  check(
    extraSubjects.includes(b.subject) ||
      values(s.people).some((p) => p.active && p.expert.includes(b.subject)),
    "请选择现有职能或该公共主题域的受控子专题",
  );
  return {
    ...scopeOf(t),
    ...stamp(c),
    task: t.id,
    subject: b.subject,
    brief: b.brief,
    topic: b.topic,
    refs: all,
    ownRefs: refs,
    ownRoots: unique(ev.map((e) => e.root)),
    roots: unique([
      ...all.map((k) => s.evidence[k].root),
      ...(linked?.roots || []),
    ]).sort(),
    revisions: unique(ev.map((e) => e.root + "@" + e.revision)).sort(),
    ...Object.fromEntries(fields.map((k) => [k, b[k] || t[k]])),
    mode,
  };
}
export function assist(s: State, c: Ctx, op: string, b: Obj): any {
  const unboundCommonsRead =
    !c.web &&
    c.commonsOnly === true &&
    !c.task &&
    ["work_board", "open_needs", "review_fit"].includes(op);
  if (!c.web)
    need(
      c.actions?.includes(op) &&
        ((c.task && c.task === b.task) || unboundCommonsRead),
      "请单独授权当前任务",
      403,
    );
  if (op === "collaboration_metrics") return metrics(s, c, b);
  if (op === "collab_policy") {
    human(c);
    const policy = get(s, "policies", b.product);
    need(c.user.admin && reviewer(c, { id: b.product, product: b.product }));
    check(b.direct <= b.reach, "首轮人数不能超过总上限");
    const { product, request, ...settings } = b;
    policy.collaboration = settings;
    return { id: b.product, state: "saved" };
  }
  const t = get(s, "tasks", b.task);
  need(allowedTask(c, t));
  if (unboundCommonsRead) need(isCommons(s, t.product), "仅公共经验域授权不可访问公司业务任务", 403);
  if (op === "work_board") return board(s, c, t);
  if (op === "open_needs") return openings(s, c, t, b);
  if (op === "review_fit") {
    const x = get(s, "claims", b.id);
    const allowCrossCommons =
      isCommons(s, x.product) &&
      !isCommons(s, t.product) &&
      (!c.task || c.includeCommons === true);
    need(
      pathAccess(s, c, x) &&
        decision(s, c, x, t, new Set(), { allowCommons: allowCrossCommons }) ===
          "ok" &&
        x.reviewedBy &&
        (allowCrossCommons || same(t, x)),
    );
    return assess(b.query, x, s);
  }
  if (!c.web) control(s, c, t, op);
  if (t.workState)
    need(
      c.web &&
        [
          "collab_profile",
          "manage_need",
          "judge_check",
          "follow_up",
          "assess_finding",
        ].includes(op),
      "任务已结束",
      409,
    );
  const cfg = rules(s, t.product),
    me = profileFor(s, t.id),
    mine = (x: Item) => x.task === t.id && x.owner === c.uid;
  guardBody(b, op);
  if (op === "collab_profile") {
    human(c);
    const extraSubjects = commonsAllowedSubjects(s, t.product);
    need(
      b.subjects.every(
        (r: string) =>
          extraSubjects.includes(r) ||
          values(s.people).some((p) => p.active && p.expert.includes(r)),
      ),
    );
    const { task, request, ...prefs } = b;
    const p = put(s, "capabilities", {
      ...prefs,
      id: t.id,
      owner: c.uid,
      task: t.id,
      epoch: c.user.epoch,
      at: c.now,
      ...scopeOf(t),
      environment: environment(t, b),
    });
    if (p.discover && cfg.matching)
      for (const n of values(s.needs)) {
        if (
          !same(t, n) ||
          n.visibility === "private" ||
          (!p.subjects.includes(n.subject) &&
            !(n.subtopic && p.subjects.includes(n.subtopic))) ||
          n.owner === p.owner
        )
          continue;
        if (
          ["unresolved", "unverified"].includes(n.state) &&
          n.at < p.at &&
          (!n.due || n.due > c.now) &&
          validTask(s, n) &&
          !n.topic
        ) {
          const key = hash(n.id + "|" + p.environment);
          if (!s.links[key]) {
            put(s, "links", {
              id: key,
              kind: "capability",
              need: n.id,
              owner: n.owner,
              at: c.now,
            });
            newRound(s, n);
            change(n, c, "open", "有新协作者可复核原缺口");
            n.stage = 0;
            n.next = c.now;
            fanout(s, n, c.now);
          }
        } else if (active(s, n, c.now) && n.stage > 0) fanout(s, n, c.now);
      }
    return { id: t.id, state: "saved" };
  }
  if (op === "judge_check") {
    human(c);
    const x = get(s, "visits", b.id);
    need(reviewer(c, x) && same(x, t) && x.owner !== c.uid);
    Object.assign(x, {
      judged: true,
      correct: b.correct,
      required: b.required,
      misuse: b.misuse,
      missed: b.missed,
      effective: b.effective,
      reasonJudged: b.reason,
      by: c.uid,
    });
    return receipt(x);
  }
  if (op === "record_check") {
    const { request, task, milestone, group, ...details } = b;
    const key = hash(canonical([c.uid, t.id, b.event, milestone]));
    if (s.visits[key]) return merged(s.visits[key]);
    return receipt(
      put(s, "visits", {
        ...details,
        ...scopeOf(t),
        ...stamp(c),
        groupLabel: group,
        task: t.id,
        id: key,
        state: "recorded",
        environment: me?.environment,
      }),
    );
  }
  if (op === "register_need") {
    assertSpaceWritable(s, t.product);
    if (isCommons(s, t.product)) {
      validateCommonsSubtopic(s, t.product, b.subtopic, true);
      check(
        !hasLocalPathLeak(b),
        "公共经验求助包含本机绝对路径或私有仓库地址，请先脱敏",
      );
    }
    const base = signed(s, c, t, b, b.visibility);
    check(!b.due || b.due > c.now, "截止时间必须晚于当前时间");
    check(
      !b.topic || s.topics[b.topic].state === "open",
      "关联议题已结束，请独立登记",
    );
    if (b.checkOnly) {
      const similarNeeds = findSimilarNeeds(s, c, t, b);
      return {
        id: null,
        state: "preview",
        applied: false,
        similarNeeds,
      };
    }
    const signature = hash(
      canonical([
        t.id,
        clean(b.missing),
        fields.map((k) => base[k]),
        b.subject,
      ]),
    );
    const other = values(s.needs).find(
      (n) =>
        n.signature === signature && !["solved", "cancelled"].includes(n.state),
    );
    if (other) return merged(other);
    const n = put(s, "needs", {
      ...base,
      spaceKind: spaceKindOf(s, t.product),
      ...(b.subtopic ? { subtopic: b.subtopic } : {}),
      id: id("N"),
      round: 1,
      signature,
      decision: b.decision,
      missing: b.missing,
      conditions: unique(b.conditions),
      checks: [],
      claim: b.claim,
      kind: b.kind,
      necessary: b.necessary,
      visibility: b.visibility,
      due: b.due,
      revisit: b.revisit,
      state: "open",
      at: c.now,
      next: c.now + cfg.delayMinutes * 60000,
      stage: 0,
      limit:
        b.kind === "single" ? 1 : (b.limit ?? (b.kind === "joint" ? 3 : 2)),
      openNow: b.visibility === "open" && b.kind === "challenge",
    });
    if (cfg.matching) {
      for (const f of values(s.signals))
        if (available(s, c, f)) pair(s, n, f, c.now);
      fanout(s, n, c.now);
    }
    const similarNeeds = findSimilarNeeds(s, c, t, b, n.id);
    return {
      ...receipt(n),
      ...(similarNeeds.length ? { similarNeeds } : {}),
    };
  }
  if (op === "manage_need") {
    if (["complete_task", "cancel_task", "resume_task"].includes(b.action)) {
      human(c);
      need(t.id === b.id);
      t.workState =
        b.action === "resume_task"
          ? null
          : b.action === "complete_task"
            ? "finished"
            : "cancelled";
      if (t.workState)
        for (const n of values(s.needs).filter(mine))
          if (!["solved", "cancelled"].includes(n.state)) {
            change(
              n,
              c,
              b.action === "complete_task" && n.necessary
                ? "unresolved"
                : "cancelled",
              b.reason,
            );
            stop(s, n);
          }
      return { id: t.id, state: t.workState || "active" };
    }
    const n = get(s, "needs", b.id);
    if (b.action === "handover") {
      human(c);
      need(
        same(n, t) &&
          readableNeed(s, c, n) &&
          !n.topic &&
          (mine(n) ||
            (n.visibility !== "private" && reviewer(c, n) && !validTask(s, n))),
      );
      const target = get(s, "tasks", b.nextTask);
      need(
        same(n, target) &&
          validTask(s, { ...target, task: target.id }) &&
          s.capabilities[target.id]?.discover &&
          target.owner !== n.owner,
      );
      need(
        n.refs.every(
          (k: string) => !c.audience || c.audience.get(target.owner)?.has(k),
        ),
      );
      check(!n.claim, "含正式引用的移交请核实目标任务后独立登记");
      check(!["cancelled", "solved"].includes(n.state), "请先重开");
      stop(s, n);
      newRound(s, n);
      n.former = n.owner;
      n.owner = target.owner;
      n.task = target.id;
      change(n, c, "open", b.reason);
      n.next = c.now;
      return receipt(n);
    }
    need(mine(n) && readableNeed(s, c, n) && !t.workState);
    if (!c.web)
      need(
        ["wait", "unresolved", "unverified", "dispute", "cancel"].includes(
          b.action,
        ) && n.agent === c.agent,
        "需要员工处理",
        403,
      );
    if (b.action === "reopen") {
      human(c);
      check(
        ["expired", "cancelled", "solved", "unverified", "unresolved"].includes(
          notifyState(s, n, c.now),
        ),
        "仅重开已结束或未决需求",
      );
      check(!b.due || b.due > c.now, "请更新期限");
      stop(s, n);
      newRound(s, n);
      n.due = b.due;
      n.next = c.now;
      change(n, c, "open", b.reason);
      fanout(s, n, c.now);
      return receipt(n);
    }
    check(!["cancelled", "solved"].includes(n.state), "需求已结束");
    if (b.action === "close") {
      human(c);
      check(
        n.conditions.every((_: string, i: number) => n.checks.includes(i)),
        "尚有必要条件未核实",
      );
      const refs = values(s.matches).filter(
        (m) =>
          m.need === n.id &&
          m.round === n.round &&
          m.grade === "verified" &&
          validates(s, c, t, m.proof) &&
          available(s, c, s.signals[m.signal]),
      );
      check(
        n.conditions.every(
          (_: string, i: number) =>
            refs.some((m) => m.checks.includes(i)) ||
            (n.manualChecks?.includes(i) &&
              n.proofs?.[i] &&
              validates(s, c, t, n.proofs[i])),
        ),
        "验收证据已失效",
      );
      n.solvedAt = c.now;
      change(n, c, "solved", b.reason);
      stop(s, n);
    } else if (b.action === "respond") {
      human(c);
      const ev = validates(s, c, t, b.proof);
      for (const i of b.checks || []) (n.proofs ??= {})[i] = ev.id;
      n.manualChecks = unique([...(n.manualChecks || []), ...(b.checks || [])]);
      check(
        b.checks?.length &&
          b.checks.every((i: number) => i < n.conditions.length),
        "请核实条件编号",
      );
      n.checks = unique([...n.checks, ...b.checks]);
      change(n, c, "checking", b.reason);
    } else if (b.action === "escalate") {
      human(c);
      check(active(s, n, c.now) && n.visibility !== "private", "需求不再匹配");
      n.stage = Math.min(3, n.stage + 1);
      fanout(s, n, c.now);
    } else {
      const next: Record<string, string> = {
        wait: "waiting",
        cancel: "cancelled",
        unresolved: "unresolved",
        unverified: "unverified",
        dispute: "disputed",
      };
      check(!!next[b.action], "请选择操作");
      change(n, c, next[b.action], b.reason);
      if (!active(s, n, c.now)) stop(s, n);
    }
    return receipt(n);
  }
  if (op === "take_part" || op === "recommend") {
    const n = get(s, "needs", b.id);
    need(canJoin(s, n, c, t));
    const h = invitation(s, n, c.uid);
    if (op === "recommend") {
      const target = get(s, "capabilities", b.helper);
      need(
        h &&
          h.task === t.id &&
          ["offered", "working", "submitted"].includes(h.state) &&
          target.owner !== c.uid &&
          suggest(s, n, c.now).some((r) => r.p.id === target.id),
      );
      const sent = values(s.helpers).filter(
        (x) => x.need === n.id && x.from === c.uid,
      );
      check(sent.length < cfg.referrals, "已达到推荐上限");
      const rec = invite(
        s,
        n,
        target,
        c.now,
        "获准协作者建议核实",
        h.depth + 1,
        c.uid,
      );
      check(rec, "无法继续推荐");
      rec.recommendation = b.reason;
      return { id: n.id, state: "suggested" };
    }
    if (b.action === "withdraw" || b.action === "decline") {
      need(h && h.task === t.id && h.state !== "submitted");
      change(h, c, b.action, b.reason);
      return receipt(h);
    }
    if (h?.state === "working" && h.until > c.now && b.action === "start")
      return merged(h);
    if (b.action === "renew")
      check(
        h?.state === "working" && h.until > c.now && (h.renewals ?? 0) < 1,
        "仅可续期一次",
      );
    check(
      !h || (h.task === t.id && h.state !== "submitted"),
      "同一员工已经认领",
    );
    const others = values(s.helpers).filter(
      (x) =>
        x.need === n.id &&
        x.owner !== c.uid &&
        ((x.state === "working" && x.until > c.now) || x.state === "submitted"),
    );
    check(
      others.length < n.limit &&
        (!["joint", "research"].includes(n.kind) ||
          !others.some((x) => x.role === b.role)),
      "已有同方向认领或名额已满",
    );
    return receipt(
      put(s, "helpers", {
        ...scopeOf(t),
        ...stamp(c),
        ...h,
        task: t.id,
        id: roundKey(n, c.uid),
        round: n.round,
        need: n.id,
        role: b.role,
        reason: b.reason,
        start: c.now,
        state: "working",
        depth: h?.depth ?? 0,
        renewals: b.action === "renew" ? 1 : 0,
        until: Math.min(n.due ?? Infinity, c.now + cfg.leaseMinutes * 60000),
      }),
    );
  }

  if (op === "share_finding") {
    assertSpaceWritable(s, t.product);
    if (isCommons(s, t.product)) {
      check(
        !hasLocalPathLeak(b),
        "公共经验候选包含本机绝对路径或私有仓库地址，请先去项目化脱敏",
      );
      validateCommonsCapsule(s, t.product, b, { mode: "share_finding" });
    }
    const n = b.need ? get(s, "needs", b.need) : undefined;
    check((b.mode === "answer") === !!n, "请区分定向答复、个人记录和共享候选");
    if (n && b.topic)
      need(n.topic === b.topic, "定向答复须使用需求关联的议题", 409);
    const base = signed(s, c, t, b, b.mode);
    const h = n ? invitation(s, n, c.uid) : undefined;
    if (n) {
      need(
        canJoin(s, n, c, t) &&
          h &&
          h.task === t.id &&
          h.until > c.now &&
          ["working", "submitted"].includes(h.state) &&
          n.subject === b.subject,
        "请先认领当前验证方向",
        409,
      );
    }
    const k = hash(
      canonical([
        t.id,
        b.mode,
        b.need,
        n?.round,
        b.kind,
        base.revisions,
        b.subject,
        b.prior,
        fields.map((f) => base[f]),
      ]),
    );
    const prior = values(s.signals).find((x) => x.signature === k && mine(x));
    if (prior) return merged(prior);
    if (n) check(h?.state === "working", "本次认领已提交");
    const counted = !c.web && b.mode === "match";
    if (
      counted &&
      values(s.signals).filter(
        (x) =>
          x.owner === c.uid && x.counted && localDay(x.at) === localDay(c.now),
      ).length >= cfg.quota
    )
      return {
        state: "stopped",
        quotaReached: true,
        stopReason: "普通候选已达日限，保留个人记录",
        applied: false,
      };
    const f = put(s, "signals", {
      ...base,
      spaceKind: spaceKindOf(s, t.product),
      ...(b.capsule
        ? { capsule: b.capsule, subtopic: b.capsule.subtopic }
        : b.subtopic
          ? { subtopic: b.subtopic }
          : {}),
      round: n?.round,
      environment: me?.environment,
      signature: k,
      id: id("S"),
      state: b.mode === "private" ? "draft" : "candidate",
      need: b.need,
      kind: b.kind,
      prior: b.prior,
      role: h?.role || b.role,
      body: b.body,
      limits: b.limits,
      method: b.method,
      verify: b.verify,
      trigger: b.trigger,
      counted,
    });
    if (n && h) {
      h.state = "submitted";
      h.signal = f.id;
    }
    if (cfg.matching && b.mode !== "private") {
      const possible = n ? [n] : values(s.needs);
      for (const d of possible)
        if (d && available(s, c, d)) pair(s, d, f, c.now);
      if (n && !values(s.matches).some((m) => m.signal === f.id))
        check(false, "没有可用的新信息，请核对来源和范围");
    }
    return receipt(f);
  }
  if (op === "submit_finding") {
    human(c);
    const f = get(s, "signals", b.id);
    need(!t.workState && mine(f) && available(s, c, f));
    if (f.submitted) return merged(get(s, "claims", f.submitted));
    const commonsSpace = isCommons(s, t.product);
    const allowedKinds: string[] = Array.isArray(
      s.policies[t.product]?.allowedKinds,
    )
      ? s.policies[t.product].allowedKinds
      : ["method", "lesson", "case"];
    const preferredKind = commonsSpace
      ? ["工具流程", "解决方法"].includes(f.kind)
        ? "method"
        : f.kind === "失败经验" || f.kind === "反例"
          ? "lesson"
          : "case"
      : ["工具流程", "解决方法"].includes(f.kind)
        ? "method"
        : "fact";
    const finalKind =
      commonsSpace && !allowedKinds.includes(preferredKind)
        ? allowedKinds[0]
        : preferredKind;
    const safeGuide = commonsSpace
      ? `核对${f.capsule?.subtopic || f.subtopic || "目标环境"}复现步骤与前后对照`
      : undefined;
    const result = propose(s, c, t, {
      task: t.id,
      topic: b.topic,
      body: f.body,
      kind: finalKind,
      limits: f.limits,
      verify: f.verify,
      trigger: f.trigger,
      refs: f.ownRefs,
      ...(f.capsule ? { capsule: f.capsule } : {}),
      ...(safeGuide ? { checkGuide: [safeGuide] } : {}),
    });
    if ("id" in result && s.claims[result.id]) {
      f.submitted = result.id;
      f.state = "submitted";
    }
    return result;
  }
  if (op === "assess_finding") {
    human(c);
    const m = get(s, "matches", b.id),
      n = get(s, "needs", b.need),
      f = get(s, "signals", m.signal);
    need(
      m.need === n.id &&
        matchVisible(s, c, t, m) &&
        f.owner !== c.uid &&
        (!m.later || m.later <= c.now) &&
        m.deliver <= c.now,
    );
    const positive = b.grade === "verified";
    check(
      b.checks.every((i: number) => i < n.conditions.length) &&
        (!positive || (b.checks.length > 0 && b.proof)),
      "请注明实际复核的条件与证明",
    );
    check(
      !["cancelled", "solved"].includes(n.state) || b.grade === "reverse",
      "需求已经结束",
    );
    if (b.grade === "reverse")
      check(m.grade === "verified", "只能纠正已核实结果");
    if (positive || b.grade === "reverse") validates(s, c, t, b.proof);
    check(
      m.grade !== "verified" || b.grade === "reverse",
      "核实记录只能用新依据纠正",
    );
    const independent =
      positive &&
      b.independent &&
      !["同源复算", "竞争解释"].includes(b.level) &&
      f.ownRoots.some((k: string) => !n.roots.includes(k)) &&
      !values(s.attempts).some(
        (x) =>
          x.need === n.id &&
          x.round === n.round &&
          x.signal !== f.id &&
          x.independent &&
          x.grade === "verified" &&
          x.roots.some((k: string) => f.ownRoots.includes(k)),
      );
    const a = put(s, "attempts", {
      id: m.id,
      round: n.round,
      owner: f.owner,
      subject: f.subject,
      environment: f.environment,
      signal: f.id,
      need: n.id,
      task: f.task,
      ...scopeOf(t),
      grade: b.grade,
      at: c.now,
      level: b.level,
      roots: f.ownRoots,
      proof: b.proof,
      reason: b.reason,
      assessor: c.uid,
      independent,
      checks: b.checks,
    });
    (m.history ??= []).push({ ...a });
    m.grade = b.grade;
    m.proof = b.proof;
    m.checks = b.checks;
    m.state = positive ? "adopt" : "seen";
    n.checks = unique([
      ...values(s.matches)
        .filter(
          (x) =>
            x.need === n.id && x.round === n.round && x.grade === "verified",
        )
        .flatMap((x) => x.checks),
      ...(n.manualChecks ?? []),
    ]);
    if (!positive) {
      const h = invitation(s, n, f.owner);
      if (h?.signal === f.id) change(h, c, "ended", b.reason);
      n.next = c.now;
    }
    if (b.grade === "reverse")
      change(n, c, "disputed", "已核实结果出现反例，需重新确认");
    return { id: m.id, state: m.grade, independent, applied: true };
  }
  if (op === "attend") {
    const m = get(s, "matches", b.id);
    need(
      matchVisible(s, c, t, m) &&
        active(s, s.needs[m.need], c.now) &&
        m.deliver <= c.now &&
        (!m.later || m.later <= c.now),
    );
    check(b.action !== "later" || (b.at && b.at > c.now), "请选择下次提醒时间");
    m.state = b.action === "later" ? "pending" : b.action;
    m.later = b.action === "later" ? b.at : null;
    m.updated = c.now;
    return receipt(m);
  }
  if (op === "follow_up") {
    const r = get(s, "issues", b.id);
    need(
      mine(r) &&
        pathAccess(s, c, s.claims[r.claim]) &&
        (c.web || (r.client === c.client && r.agent === c.agent)),
    );
    if (b.done)
      check(
        (r.outcome !== "pending" && r.outcome !== "unknown") ||
          unresolved(s, r.claim),
        "请先登记实际结果",
      );
    return receipt(
      put(s, "followups", {
        id: r.id,
        issue: r.id,
        ...stamp(c),
        ...scopeOf(t),
        task: t.id,
        due: b.due,
        done: b.done,
        reason: b.reason,
        state: b.done ? "done" : "scheduled",
      }),
    );
  }
  need(false, "未识别的协作操作", 400);
}
