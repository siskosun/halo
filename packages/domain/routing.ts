import { archiveConditions, fields } from "./conditions.ts";
import {
  type Ctx,
  type State,
  type Obj,
  type Item,
  values,
  stamp,
  put,
  hash,
  id,
  need,
  check,
  sees,
  belongs,
  unique,
  canonical,
} from "./model.ts";
import {
  readable,
  sourceLive,
  pathAccess,
  decision,
  unresolved,
} from "./knowledge.ts";
import { clean, compileQuery } from "./chinese.ts";
import { commonsReleaseFits, isCommons, memberHasSpace } from "./commons.ts";
import { daySlot as localDay } from "./quota-time.ts";
export { localDay };
export const day = 86400000;
export const v = "tea-2.0";
export const controls = {
  matching: true,
  wake: true,
  automatic: false,
  ranked: false,
  quota: 2,
  perPerson: 6,
  direct: 2,
  reach: 6,
  referrals: 2,
  depth: 2,
  delayMinutes: 240,
  leaseMinutes: 240,
};
export function rules(s: State, p: string): typeof controls {
  return { ...controls, ...s.policies[p]?.collaboration };
}
export function scopeOf(t: Item) {
  return {
    product: t.product,
    release: t.release,
    group: t.group,
    ...(t.spaceKind ? { spaceKind: t.spaceKind } : {}),
  };
}
export const same = (a: Item, b: Item) =>
  !!a &&
  !!b &&
  a.product === b.product &&
  (a.release === b.release ||
    ((a.spaceKind === "commons" || b.spaceKind === "commons") &&
      commonsReleaseFits(a.release, b.release))) &&
  (a.group ?? "") === (b.group ?? "");
export function validTask(s: State, x: Item) {
  const t = s.tasks[x.task],
    p = s.people[x.owner];
  return (
    !!t &&
    p?.active &&
    t.owner === x.owner &&
    same(t, x) &&
    !t.workState &&
    memberHasSpace(s, p, t.product) &&
    (!t.group || belongs(p.groups, t.group))
  );
}
export function active(s: State, n: Item, at: number) {
  return (
    n &&
    validTask(s, n) &&
    ["open", "checking", "waiting", "disputed"].includes(n.state) &&
    (!n.due || n.due > at) &&
    (!n.topic || s.topics[n.topic]?.state === "open")
  );
}
export function available(s: State, c: Ctx, x: Item) {
  if (!x || !sees(c, x)) return false;
  for (const k of [x.claim, x.prior].filter(Boolean)) {
    const claim = s.claims[k];
    if (
      !claim ||
      !pathAccess(s, c, claim) ||
      !claim.reviewedBy ||
      claim.state !== "active" ||
      claim.refs.some((r: string) => !sourceLive(s, s.evidence[r]))
    )
      return false;
  }
  return (x.refs || []).every(
    (k: string) => readable(c, s.evidence[k]) && sourceLive(s, s.evidence[k]),
  );
}
export const profileFor = (s: State, task: string) => s.capabilities[task];
export function discoverable(s: State, n: Item, p: Item, at: number) {
  const owner = s.people[p?.owner];
  const agentDomainMatch =
    Boolean(n.subtopic) &&
    values(s.agentProfiles).some(
      (ap) =>
        ap.owner === p?.owner &&
        ap.active !== false &&
        ap.acceptCollab !== false &&
        ap.domains?.includes(n.subtopic),
    );
  const scopeMatch = isCommons(s, n.product)
    ? p.product === n.product &&
      commonsReleaseFits(n.release, p.release) &&
      (p.group ?? "") === (n.group ?? "")
    : same(p, n);
  return (
    p &&
    p.discover &&
    scopeMatch &&
    p.owner !== n.owner &&
    validTask(s, p) &&
    p.epoch === owner?.epoch &&
    (!p.availability || p.availability > at) &&
    (p.subjects.includes(n.subject) ||
      (n.subtopic && p.subjects.includes(n.subtopic)) ||
      owner.expert.includes(n.subject) ||
      agentDomainMatch)
  );
}
export const roundKey = (n: Item, owner: string) =>
  hash(canonical([n.id, n.round ?? 0, owner]));
export function newRound(s: State, n: Item) {
  archiveConditions(n);
  for (const h of values(s.helpers)) if (h.need === n.id) h.state = "ended";
  n.round = (n.round ?? 0) + 1;
  n.checks = [];
  n.manualChecks = [];
  n.proofs = {};
  n.solvedAt = null;
  n.stage = 0;
}
export const invitation = (s: State, n: Item, owner: string) =>
  s.helpers[roundKey(n, owner)];
export function canJoinDirect(s: State, n: Item, c: Ctx, t: Item) {
  if (!n || n.visibility !== "direct" || !sees(c, n) || !active(s, n, c.now))
    return false;
  if (
    !t ||
    t.owner !== c.uid ||
    n.owner === c.uid ||
    !validTask(s, { ...t, task: t.id }) ||
    !same(t, n)
  )
    return false;
  const h = invitation(s, n, c.uid);
  if (!h || ["ended", "decline", "withdraw"].includes(h.state)) return false;
  if (h.task && h.task !== t.id) return false;
  if (profileFor(s, t.id)?.muted) return false;
  if (!c.web && (!c.agentProfileId || c.agentProfileId !== h.agentProfileId))
    return false;
  return true;
}
export function canJoin(s: State, n: Item, c: Ctx, t: Item) {
  if (n?.visibility === "direct") return canJoinDirect(s, n, c, t);
  const p = profileFor(s, t.id),
    h = n && invitation(s, n, c.uid);
  return (
    active(s, n, c.now) &&
    rules(s, n.product).matching &&
    available(s, c, n) &&
    discoverable(s, n, p, c.now) &&
    (h?.task === t.id ||
      (n.visibility === "open" && n.stage >= 3) ||
      (n.visibility === "open" && n.openNow))
  );
}
export function earned(s: State, p: Item, n: Item) {
  const done = new Set<string>(),
    reversed = new Set<string>(),
    helped = new Set<string>();
  let samples = 0;
  for (const a of values(s.attempts)) {
    if (
      a.owner !== p.owner ||
      a.subject !== n.subject ||
      a.environment !== p.environment ||
      !same(a, n)
    )
      continue;
    const d = s.needs[a.need],
      f = s.signals[a.signal];
    if (!d || !f || d.round !== a.round || a.grade === "reject") continue;
    if (a.grade === "reverse") {
      reversed.add(a.need);
      continue;
    }
    if (
      a.grade === "verified" &&
      a.independent &&
      a.assessor !== a.owner &&
      d.state === "solved" &&
      d.owner !== a.owner &&
      sourceLive(s, s.evidence[a.proof]) &&
      (!f.prior || !unresolved(s, f.prior)) &&
      f.refs.every((ref: string) => sourceLive(s, s.evidence[ref])) &&
      (!d.claim || !unresolved(s, d.claim))
    ) {
      done.add(a.need);
      if (d.owner === n.owner) helped.add(a.need);
    }
    samples++;
  }
  return {
    tasks: done.size,
    previous: helped.size,
    reversed: reversed.size,
    samples,
  };
}
function eligible(s: State, n: Item, p: Item, at: number) {
  const r = rules(s, n.product);
  if (!discoverable(s, n, p, at) || p.muted || invitation(s, n, p.owner))
    return false;
  const count = values(s.helpers).filter(
    (h) => h.owner === p.owner && localDay(h.at) === localDay(at) && h.prompted,
  ).length;
  return count < Math.min(r.perPerson, p.daily ?? r.perPerson);
}
export function suggest(s: State, n: Item, at: number) {
  const r = rules(s, n.product),
    owners = new Set(n.refs.map((k: string) => s.evidence[k]?.owner));
  const row = values(s.capabilities)
    .filter((p) => eligible(s, n, p, at))
    .map((p) => {
      const e = earned(s, p, n);
      const assigned = values(s.helpers).filter(
        (h) =>
          h.owner === p.owner &&
          h.product === n.product &&
          h.at >= at - 7 * day,
      ).length;
      const direct = owners.has(p.owner),
        expert = s.people[p.owner]?.expert.includes(n.subject);
      // 历史只是平局线索。分配次数先于分数，避免反复只邀请同一人。
      return {
        p,
        direct,
        assigned,
        score:
          (expert ? 1 : 0) +
          (r.ranked && e.tasks >= 3
            ? Math.min(2, (e.tasks + e.previous) / (e.tasks + e.reversed + 3))
            : 0),
        order: hash(n.id + "|" + p.owner + "|" + p.task),
        why: direct
          ? "原始材料责任人"
          : r.ranked && e.tasks >= 3
            ? "同类独立核验记录"
            : expert
              ? "职责匹配"
              : "本人愿意协助",
      };
    });
  row.sort(
    (a, b) =>
      Number(b.direct) - Number(a.direct) ||
      a.assigned - b.assigned ||
      b.score - a.score ||
      a.order.localeCompare(b.order),
  );
  const seen = new Set<string>();
  return row.filter((r) => !seen.has(r.p.owner) && seen.add(r.p.owner));
}
import {
  backlogged,
  canInvite,
  isolated,
  reserve,
  chainOf,
  muted,
} from "./traffic.ts";
export function invite(
  s: State,
  n: Item,
  p: Item,
  now: number,
  why: string,
  depth = 0,
  from?: string,
) {
  const cfg = rules(s, n.product);
  if (
    !active(s, n, now) ||
    !cfg.matching ||
    !cfg.wake ||
    n.visibility === "private" ||
    n.visibility === "direct" ||
    !eligible(s, n, p, now) ||
    depth > cfg.depth ||
    values(s.helpers).filter((h) => h.need === n.id && h.prompted).length >=
      cfg.reach
  )
    return;
  if (
    backlogged(s, n.product) ||
    !canInvite(s, chainOf(n), n.owner, p.owner, now) ||
    isolated(s, p.owner, now)
  )
    return;
  const silent = !reserve(
    s,
    p.owner,
    chainOf(n),
    from || n.owner,
    "invite:" + roundKey(n, p.owner),
    now,
    depth,
    !from,
    true,
  );
  return put(s, "helpers", {
    silent,
    id: roundKey(n, p.owner),
    round: n.round,
    ...scopeOf(n),
    task: p.task,
    owner: p.owner,
    need: n.id,
    why,
    depth,
    from,
    at: now,
    prompted: true,
    state: "offered",
    deliver: p.digest ? now + cfg.delayMinutes * 60000 : now,
  });
}
export function fanout(s: State, n: Item, at: number) {
  const cfg = rules(s, n.product);
  if (
    !active(s, n, at) ||
    !cfg.matching ||
    !cfg.wake ||
    n.visibility === "private" ||
    n.visibility === "direct"
  )
    return;
  const live = values(s.helpers).filter(
    (h) =>
      h.need === n.id &&
      ((h.state === "working" && h.until > at) || h.state === "submitted"),
  ).length;
  if (live < n.limit) {
    const list = suggest(s, n, at);
    const count = Math.min(n.limit - live, cfg.direct);
    for (const { p, why } of list.slice(0, count)) invite(s, n, p, at, why);
  }
  n.next = at + cfg.delayMinutes * 60000;
}
export { fields };
export function pair(s: State, n: Item, f: Item, at: number) {
  if (n?.visibility === "direct") {
    if (
      !f ||
      f.mode !== "answer" ||
      f.need !== n.id ||
      f.round !== n.round ||
      !(n.targetOwners || []).includes(f.owner)
    )
      return;
  }
  if (
    !active(s, n, at) ||
    isolated(s, n.owner, at) ||
    isolated(s, f.owner, at) ||
    !rules(s, n.product).matching ||
    !same(n, f) ||
    n.owner === f.owner ||
    f.mode === "private" ||
    (f.need && (f.need !== n.id || f.round !== n.round)) ||
    (!f.need && (n.visibility === "private" || f.subject !== n.subject)) ||
    !validTask(s, f)
  )
    return;
  if (fields.some((k) => n[k] && f[k] && n[k] !== f[k])) return;
  if (
    !f.need &&
    !compileQuery(n.brief)([f.brief, f.body, ...(f.terms ?? [])]).score &&
    !compileQuery(f.brief)([n.brief, n.missing]).score
  )
    return;
  if (
    f.roots.every((r: string) => n.roots.includes(r)) &&
    f.kind !== "反例" &&
    f.role !== "同源复算" &&
    f.kind !== "补充边界"
  )
    return;
  const match = hash(
    canonical([
      n.id,
      n.round,
      n.owner,
      f.revisions,
      f.kind,
      f.need ? "answer" : "match",
    ]),
  );
  if (s.matches[match]) return;
  const cfg = rules(s, n.product),
    p = profileFor(s, n.task);
  const next = fields.some((k) => n[k] && !f[k])
    ? "关键条件待核"
    : f.need
      ? "定向答复"
      : "范围与主题吻合";
  const priority = f.kind === "反例" ? 0 : n.necessary ? 1 : 2;
  const deferred =
    priority > 0 &&
    (p?.digest ||
      priority === 2 ||
      values(s.matches).filter(
        (x) => x.owner === n.owner && localDay(x.at) === localDay(at),
      ).length >= Math.min(cfg.perPerson, p?.daily ?? cfg.perPerson));
  const silent =
    backlogged(s, n.product) ||
    muted(s, chainOf(n), n.owner, at) ||
    !reserve(
      s,
      n.owner,
      chainOf(n),
      f.owner,
      "match:" + match,
      at,
      1,
      !f.need,
      true,
    );
  put(s, "matches", {
    silent,
    id: match,
    round: n.round,
    ...scopeOf(n),
    task: n.task,
    owner: n.owner,
    need: n.id,
    signal: f.id,
    why: next,
    priority,
    state: "pending",
    at,
    deliver:
      deferred && n.visibility !== "direct"
        ? at + cfg.delayMinutes * 60000
        : at,
  });
  if (n.state === "open") n.state = "checking";
}
export function schedule(s: State, now: number) {
  for (const h of values(s.helpers))
    if (h.state === "working" && h.until <= now) h.state = "expired";
  for (const n of values(s.needs)) {
    if (!["open", "waiting", "checking", "disputed"].includes(n.state)) {
      if (n.visibility === "direct") syncDirectTopicState(s, n);
      continue;
    }
    if (!validTask(s, n)) {
      n.state = n.visibility === "direct" ? "cancelled" : "handover";
      if (n.visibility === "direct") {
        for (const h of values(s.helpers))
          if (h.need === n.id && ["offered", "working"].includes(h.state))
            h.state = "ended";
        syncDirectTopicState(s, n);
      }
      continue;
    }
    if (n.due && n.due <= now) {
      n.state = "expired";
      if (n.visibility === "direct") {
        for (const h of values(s.helpers))
          if (h.need === n.id && ["offered", "working"].includes(h.state))
            h.state = "ended";
        syncDirectTopicState(s, n);
      }
      continue;
    }
    if (n.visibility === "direct") {
      syncDirectTopicState(s, n);
      continue;
    }
    if (n.topic && s.topics[n.topic]?.state !== "open") {
      if (n.state !== "waiting") n.state = "waiting";
      n.stage = 3;
      continue;
    }
    if (
      n.next <= now &&
      (!rules(s, n.product).wake ||
        !rules(s, n.product).matching ||
        n.visibility === "private")
    ) {
      n.next = now + 3600000;
      continue;
    }
    if (
      n.next <= now &&
      n.stage < 3 &&
      rules(s, n.product).wake &&
      rules(s, n.product).matching
    ) {
      n.stage++;
      fanout(s, n, now);
    }
  }
}
export function syncDirectTopicState(s: State, n: Item) {
  if (n.visibility !== "direct" || !n.topic || !s.topics[n.topic]) return;
  const q = s.topics[n.topic];
  const states: Record<string, string> = { ...(q.helperStates || {}) };
  for (const h of values(s.helpers))
    if (h.need === n.id && h.round === n.round) states[h.owner] = h.state;
  q.helperStates = states;
  if (q.state === "pending" || q.rejected) return;
  q.state = ["open", "checking", "waiting", "disputed"].includes(n.state)
    ? "open"
    : n.state === "solved"
      ? "resolved"
      : "archived";
}
export function convergeDirectHelp(s: State) {
  let converged = 0;
  const needIds = new Set<string>();
  for (const n of values(s.needs)) {
    if (n.visibility !== "direct") continue;
    needIds.add(n.id);
    converged++;
    n.visibility = "private";
    if (!["solved", "cancelled"].includes(n.state)) n.state = "cancelled";
    n.reason = "回滚收敛：定向求助转为仅本人历史记录";
    if (n.topic && s.topics[n.topic]) {
      s.topics[n.topic].state = "archived";
      s.topics[n.topic].rejected = true;
      s.topics[n.topic].refs = [];
    }
  }
  for (const h of values(s.helpers))
    if (needIds.has(h.need) && ["offered", "working"].includes(h.state))
      h.state = "ended";
  return { converged };
}
export function directHelpEnabled() {
  return process.env.WB_DIRECT_HELP !== "0";
}
export function notifyState(s: State, n: Item, now: number) {
  if (!validTask(s, n) && !["cancelled", "solved"].includes(n.state))
    return "handover";
  if (
    n.due &&
    n.due <= now &&
    ["open", "checking", "waiting", "disputed"].includes(n.state)
  )
    return "expired";
  return n.state;
}
export function environment(t: Item, b: Obj) {
  return hash(
    canonical([
      t.owner,
      t.product,
      t.release,
      t.group,
      b.agent,
      b.model,
      unique(b.tools as string[]).sort(),
    ]),
  );
}
