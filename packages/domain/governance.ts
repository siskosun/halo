import {
  type Ctx,
  type Item,
  type Obj,
  type State,
  allowedTask,
  values,
  get,
  need,
  check,
  put,
  human,
  reviewer,
  hash,
  id,
  unique,
  canonical,
  sees,
  stamp,
  dataText,
} from "./model.ts";
import { govTools, defaults, domains } from "../contracts/governance.ts";
import {
  sourceLive,
  pathAccess,
  unresolved,
  readable,
  decision,
} from "./knowledge.ts";
import { same, scopeOf, validTask, day, localDay } from "./routing.ts";
export const digest = (value: unknown) =>
  hash(canonical(JSON.parse(JSON.stringify(value))));
export const field = (x: Item, domain: string) =>
  digest([x.product, x.release, x.group, domain]);
export const currentRule = (s: State, x: Item, domain: string) =>
  s.reviewRules[s.policies[x.product]?.ruleIds?.[field(x, domain)]];
const fprint = (x: Item) =>
  digest([
    x.id,
    x.product,
    x.release,
    x.group,
    x.body,
    x.kind,
    x.refs,
    x.parents,
    x.limits,
    x.verify,
    x.subtopic ?? null,
    x.capsule ?? null,
    x.from,
    x.until,
  ]);
export const listOf = (s: State, p: Item) =>
  values(s.opinions).filter((x) => x.packet === p.id);
export const activePacket = (s: State, p: Item, now: number) => {
  const x = s.claims[p.claim],
    r = currentRule(s, p, p.domain);
  return !!(
    x &&
    x.state === "pending" &&
    !x.limitedInputs?.length &&
    x.packet === p.id &&
    p.version === fprint(x) &&
    p.deadline > now &&
    (!x.until || x.until > now) &&
    (!x.from || x.from <= now) &&
    r &&
    r.mode !== "off" &&
    r.id === p.policy &&
    !r.frozen &&
    !s.policies[x.product].frozen &&
    !unresolved(s, x.id) &&
    p.refs.every((k: string) => sourceLive(s, s.evidence[k])) &&
    !["replaced", "closed", "disputed"].includes(p.state)
  );
};
const view = (s: State, c: Ctx, p: Item) =>
  !!p &&
  sees(c, p) &&
  pathAccess(s, c, s.claims[p.claim]) &&
  p.refs.every((k: string) => readable(c, s.evidence[k]));
const independent = (s: State, p: Item, u: string) =>
  !s.claims[p.claim].authors.includes(u) &&
  !p.refs.some((k: string) => s.evidence[k]?.owner === u);
const responsible = (s: State, p: Item, uid: string, at: number) => {
  const u = s.people[uid];
  if (!u?.active || !independent(s, p, uid)) return false;
  const c = { user: u, uid, now: at, web: true } as Ctx;
  return sees(c, p) && view(s, c, p);
};
const titles: Record<string, string> = {
  repair: "同一检查的失败与修复复现",
  metric: "按固定统计口径独立复算",
  general: "核实单项主张与来源的支持关系",
};
const checks: Record<string, string[]> = {
  repair: ["原断言失败", "同断言通过", "回归未削弱"],
  metric: ["分母及时区", "窗口与排除项", "独立复算及容差"],
  general: ["原件存在", "支持范围", "相反证据"],
};
export function issuePacket(
  s: State,
  c: Ctx,
  x: Item,
  domain: string,
  reason: string,
  extra: string[] = [],
  restart = false,
  needId?: string,
) {
  const rule = currentRule(s, x, domain);
  if (!rule || rule.mode === "off" || rule.frozen || x.state !== "pending")
    return;
  const old = s.packets[x.packet];
  if (old && !restart && old.policy === rule.id) return old;
  if (old) old.state = "replaced";
  const refs = unique<string>([...x.refs, ...extra]),
    round = (old?.round ?? 0) + 1;
  const snapshot = digest(
    refs.map((k) => [
      k,
      s.evidence[k].root,
      s.evidence[k].revision,
      s.evidence[k].key,
    ]),
  );
  const version = fprint(x),
    key = digest([x.id, version, rule.id, round, domain, snapshot]);
  const p = put(s, "packets", {
    initiator: c.uid,
    id: key,
    ...scopeOf(x),
    round,
    domain,
    refs,
    claim: x.id,
    policy: rule.id,
    version,
    snapshot,
    at: c.now,
    deadline: c.now + rule.ttl * 60000,
    why: reason,
    state: "queued",
    need: needId,
    title: titles[domain],
    sample: parseInt(key.slice(0, 6), 16) % 100 < rule.sample,
  });
  x.packet = p.id;
  return p;
}
const prefOK = (s: State, p: Item, pref: Item, now: number) =>
  !!(
    pref?.enabled &&
    pref.epoch === s.people[pref.owner]?.epoch &&
    pref.domains.includes(p.domain) &&
    same(p, pref) &&
    pref.until > now &&
    validTask(s, pref) &&
    independent(s, p, pref.owner)
  );
export function currentLease(s: State, x: Item, at: number) {
  const p = s.packets[x.packet],
    pref = s.reviewPrefs[x.task];
  return (
    p &&
    x.state === "taken" &&
    x.until > at &&
    activePacket(s, p, at) &&
    prefOK(s, p, pref, at) &&
    pref.environment === x.environment &&
    (!x.grant || s.grants[x.grant]?.exp > at)
  );
}
const getLease = (s: State, p: Item, uid: string) =>
  s.leases[digest([p.id, uid])];
const label = (p: Item) => ({
  id: p.id,
  domain: p.domain,
  title: p.title,
  round: p.round,
  deadline: p.deadline,
  checks: checks[p.domain],
  policy: p.policy,
});
const receipt = (p: Item) => ({ id: p.id, state: p.state, applied: true });
const myLease = (s: State, p: Item, c: Ctx, t: Item) => {
  const x = getLease(s, p, c.uid);
  return x &&
    x.task === t.id &&
    x.client === c.client &&
    x.agent === (c.agent ?? null) &&
    currentLease(s, x, c.now) &&
    view(s, c, p)
    ? x
    : null;
};
export function permit(s: State, c: Ctx, x: Item, t: Item) {
  const p = s.packets[x.packet],
    r = p && currentRule(s, p, p.domain);
  if (
    !p ||
    !r ||
    !same(p, t) ||
    !view(s, c, p) ||
    !activePacket(s, p, c.now) ||
    x.expires <= c.now ||
    !r.using ||
    !r.issuing ||
    r.mode !== "limited" ||
    x.state !== "limited" ||
    !c.trust ||
    c.trust.tenant !== c.tenant ||
    c.trust.keyVersion !== x.keyVersion ||
    c.trust.issuer !== x.issuer ||
    hash(c.trust.publicKey) !== x.anchor
  )
    return false;
  const j = s.jobs[x.job],
    source = s.claims[p.claim];
  if (!j) return false;
  const pref = s.reviewPrefs[j.task];
  return !!(
    j &&
    s.proofs[j.id]?.state === "passed" &&
    prefOK(s, p, pref, c.now) &&
    pref.environment === j.environment &&
    !!s.leases[j.lease] &&
    (!s.leases[j.lease].grant ||
      s.grants[s.leases[j.lease].grant]?.exp > c.now) &&
    source.parents.every(
      (k: string) => decision(s, c, s.claims[k], t) === "ok",
    ) &&
    !source.promote &&
    !source.limitedInputs?.length &&
    !p.refs.some((k: string) => s.lineage[k]?.uses.length)
  );
}
const limitation =
  "仅限本任务验证，未经正式签认。不得用于正式报告、写生产或作为业务决策依据。";
const limited = (x: Item) => ({
  id: x.id,
  scope: scopeOf(x),
  fact: x.fact,
  expires_at: x.expires,
  allowed_purpose: "verify",
  limitations: limitation,
  can_cite: false as const,
  can_use_limited: true as const,
});
export function screening(s: State, c: Ctx, t: Item) {
  const pref = s.reviewPrefs[t.id];
  if (
    !pref ||
    !pref.enabled ||
    pref.epoch !== c.user.epoch ||
    pref.until <= c.now ||
    (!c.web && pref.agent !== c.agent)
  )
    return [];
  return values(s.packets)
    .filter(
      (p) =>
        activePacket(s, p, c.now) && prefOK(s, p, pref, c.now) && view(s, c, p),
    )
    .flatMap((p) => {
      const r = currentRule(s, p, p.domain),
        h = getLease(s, p, c.uid);
      if (
        (!r.accepting && !h) ||
        (h && (!myLease(s, p, c, t) || h.state !== "taken"))
      )
        return [];
      const open = values(s.leases).filter(
        (x) => x.packet === p.id && currentLease(s, x, c.now),
      );
      if (!h && open.length + listOf(s, p).length >= r.slots) return [];
      return [
        {
          ...label(p),
          product: p.product,
          release: p.release,
          scope: s.claims[p.claim]?.limits,
          sources: p.refs.map(
            (k: string) =>
              s.evidence[k].source + " · " + s.evidence[k].locator,
          ),
          until: h?.until,
          taken: !!h,
          estimated: 1,
          notify: !!r.notify,
          reason: "本人自愿参与且在当前核验范围",
        },
      ];
    })
    .sort((a, b) => a.deadline - b.deadline);
}
function visibleUses(s: State, c: Ctx, t: Item) {
  return values(s.limitedUses)
    .filter(
      (u) =>
        u.task === t.id &&
        u.owner === c.uid &&
        (c.web || u.client === c.client) &&
        view(s, c, s.packets[u.packet]),
    )
    .map((u) => ({
      id: u.id,
      state: u.state,
      at: u.at,
      artifacts: u.artifacts as Obj[],
      valid: permit(s, c, s.licenses[u.license], t),
      warning: limitation,
      proof: u.proof,
    }));
}
const admin = (c: Ctx, t: Item) => !!(c.web && c.user.admin && reviewer(c, t));
export function preferences(s: State, c: Ctx, t: Item) {
  const p = s.reviewPrefs[t.id],
    audit = reviewer(c, t);
  return {
    configured: Boolean(p),
    enabled: !!p?.enabled,
    model: p?.model,
    agent: p?.agent,
    daily: p?.daily,
    concurrent: p?.concurrent,
    tools: p?.tools,
    until: p?.until,
    domains: (p?.domains ?? []) as string[],
    canManage: admin(c, t),
    canAudit: audit,
    uses: visibleUses(s, c, t),
    policy: domains.map((domain) => {
      const r = currentRule(s, t, domain);
      return {
        domain,
        mode: r?.mode ?? "off",
        state: r?.frozen ? "frozen" : "ok",
        epoch: r?.generation ?? 0,
      };
    }),
    assignments: values(s.rulings)
      .filter(
        (x) =>
          x.state === "escalate" &&
          x.target === c.uid &&
          same(x, t) &&
          view(s, c, s.packets[x.packet]) &&
          responsible(s, s.packets[x.packet], c.uid, c.now),
      )
      .map((x) => ({
        ...label(s.packets[x.packet]),
        impact: x.impact,
        reason: x.reason,
      })),
  };
}
export function auditRows(s: State, c: Ctx, t: Item) {
  need(reviewer(c, t));
  return values(s.packets)
    .filter((p) => same(p, t) && view(s, c, p))
    .map((p) => {
      const decisions = values(s.rulings).filter((x) => x.packet === p.id);
      const first = decisions.find((r) => r.state === "initial"),
        opinions = listOf(s, p),
        sealed = !!first && opinions.length > 0;
      const conflict =
        sealed && opinions.some((x) => x.verdict !== first.verdict);
      return {
        ...label(p),
        sample: p.sample,
        active: activePacket(s, p, c.now),
        state: p.state,
        claim: p.claim,
        sentence: s.claims[p.claim].body,
        refs: p.refs.map((k: string) => ({
          id: k,
          source: s.evidence[k].source,
          revision: s.evidence[k].revision,
          locator: s.evidence[k].locator,
        })),
        initial: first?.verdict,
        conflict,
        opinions: sealed
          ? opinions
              .filter((x) =>
                x.refs.every((k: string) => readable(c, s.evidence[k])),
              )
              .map((x) => ({
                id: x.id,
                verdict: x.verdict,
                scope: x.scope,
                unknown: x.unknown,
                advice: x.advice,
                method: x.method,
                roots: x.roots.length,
              }))
          : [],
        decisions: decisions
          .filter((x) => x.state !== "initial" || sealed || x.owner === c.uid)
          .map((r) => ({
            at: r.at,
            action: r.state,
            verdict: r.verdict,
            reason: r.reason,
          })),
        jobs: values(s.jobs)
          .filter((x) => x.packet === p.id)
          .map((x) => ({
            at: x.at,
            resource: x.resource,
            state: x.state,
            proof: s.proofs[x.id]?.state,
          })),
      };
    });
}
export function govern(s: State, c: Ctx, op: string, b: Obj): any {
  const t = s.tasks[b.task];
  need(t, "所选任务不存在或已不在当前可见范围内，请刷新任务列表", 404, "unavailable");
  need(
    allowedTask(c, t),
    "只能处理本人名下且在可见范围内的任务，请切换为本人当前任务",
    403,
    "forbidden",
  );
  if (!c.web)
    need(
      c.task === t.id &&
        c.verified &&
        c.actions?.includes(op) &&
        Object.hasOwn(govTools, op),
      "请单独委托核验动作",
      403,
    );
  if (b.reason) dataText(b.reason);
  if (op === "review_preferences") return preferences(s, c, t);
  if (op === "review_audit") return auditRows(s, c, t);
  if (op === "review_metrics") {
    const rows = auditRows(s, c, t);
    return domains.map((domain) => {
      const a = rows.filter((x) => x.domain === domain),
        pending = a.filter((x) => x.active),
        judged = a.filter((x) => x.initial && x.opinions.length);
      return {
        domain,
        total: a.length,
        pending: pending.length,
        oldest: pending.length
          ? Math.min(...pending.map((x) => s.packets[x.id].at))
          : null,
        disagreements: judged.filter((x) => x.conflict).length,
        paired: judged.length,
        reopened: a.filter((x) => x.round > 1).length,
        jobs: a.flatMap((x) => x.jobs).length,
        unassigned: pending.filter(
          (x) =>
            !values(s.leases).some(
              (l) => l.packet === x.id && currentLease(s, l, c.now),
            ),
        ).length,
      };
    });
  }
  if (op === "configure_review" || op === "incident_review") {
    human(c);
    need(admin(c, t));
    const prior = currentRule(s, t, b.domain);
    const { task, request, ...details } = b;
    if (op === "configure_review") {
      if (b.mode === "limited")
        need(
          c.trust?.testOnly && c.trust.tenant === c.tenant,
          "未接入通过准入的验证域",
          403,
        );
      if (b.owner)
        need(
          s.people[b.owner]?.active &&
            s.people[b.owner].products.includes(t.product),
        );
      if (b.deputy)
        need(!!b.until && b.until > c.now && s.people[b.deputy]?.active);
      if (prior?.frozen) need(prior.replayed, "恢复前需登记独立复验", 409);
    } else {
      need(prior);
      if (b.action === "replay") {
        const e = get(s, "evidence", b.proof);
        need(
          prior.frozen &&
            same(t, e) &&
            readable(c, e) &&
            sourceLive(s, e) &&
            prior.at <= e.at,
        );
        prior.replayed = e.id;
        return receipt(prior);
      }
    }
    const r = put(s, "reviewRules", {
      ...(op === "incident_review" ? prior : {}),
      ...details,
      ...stamp(c),
      businessOwner: b.owner,
      ...scopeOf(t),
      id: id("G"),
      state: "configured",
      generation: (prior?.generation ?? 0) + 1,
      frozen: op === "incident_review",
      replayed: null,
    });
    (s.policies[t.product].ruleIds ??= {})[field(t, b.domain)] = r.id;
    return receipt(r);
  }
  if (op === "review_participation") {
    human(c);
    const { request, ...prefs } = b;
    const pref = put(s, "reviewPrefs", {
      ...prefs,
      ...stamp(c),
      ...scopeOf(t),
      id: t.id,
      epoch: c.user.epoch,
      agent: b.agent,
      state: b.enabled ? "enabled" : "disabled",
      environment: digest([t.id, c.user.epoch, b.model, b.agent, b.tools]),
    });
    return receipt(pref);
  }
  if (op === "close_limited") {
    human(c);
    const u = get(s, "limitedUses", b.id);
    need(
      u.owner === c.uid &&
        u.task === t.id &&
        u.state === "used" &&
        view(s, c, s.packets[u.packet]),
    );
    u.state = b.action;
    u.proof = b.proof;
    u.reason = b.reason;
    u.handledAt = c.now;
    return receipt(u);
  }
  if (t.workState && (op === "review_offers" || op === "limited_search"))
    return [];
  need(
    !t.workState,
    "当前任务已结束或已取消，不能执行新的核验操作",
    409,
    "conflict",
  );
  if (op === "record_lineage") {
    human(c);
    const e = get(s, "evidence", b.id);
    need(
      e.owner === c.uid &&
        e.task === t.id &&
        readable(c, e) &&
        sourceLive(s, e) &&
        !s.lineage[e.id],
    );
    const roots = new Set<string>(),
      walk = (k: string, path: string[]) => {
        check(!path.includes(k) && path.length < 60, "来源循环或过深");
        const x = get(s, "evidence", k);
        need(same(x, t) && readable(c, x) && sourceLive(s, x));
        const more = s.lineage[k]?.inputs ?? (x.origin ? [x.origin] : []);
        if (!more.length) roots.add(x.root);
        else for (const i of more) walk(i, [...path, k]);
      };
    for (const k of b.inputs) walk(k, [e.id]);
    for (const k of b.uses) {
      const u = get(s, "limitedUses", k);
      need(u.task === t.id && u.owner === c.uid);
      const p = s.packets[u.packet];
      need(view(s, c, p));
      for (const i of p.refs) walk(i, [e.id]);
    }
    check(b.uses.length || b.inputs.length, "不能凭空补齐未知来源");
    return receipt(
      put(s, "lineage", {
        id: e.id,
        ...stamp(c),
        inputs: b.inputs,
        uses: b.uses,
        version: b.version,
        roots: [...roots],
        state: "linked",
      }),
    );
  }
  if (op === "open_review") {
    human(c);
    const x = get(s, "claims", b.id);
    need(
      same(t, x) &&
        reviewer(c, x) &&
        pathAccess(s, c, x) &&
        !x.authors.includes(c.uid),
    );
    if (b.need)
      need(
        s.needs[b.need] &&
          same(s.needs[b.need], x) &&
          s.needs[b.need].visibility !== "private" &&
          s.needs[b.need].visibility !== "direct" &&
          s.needs[b.need].refs.every((k: string) => readable(c, s.evidence[k])),
      );
    for (const k of b.refs ?? []) {
      const e = get(s, "evidence", k);
      need(same(e, t) && readable(c, e) && sourceLive(s, e));
    }
    const oldPacket = x.packet;
    const p = issuePacket(
      s,
      c,
      x,
      b.domain,
      b.reason,
      b.refs,
      b.restart,
      b.need,
    );
    need(p);
    // Looking up the already-open packet does not issue another invitation.
    if (oldPacket === p.id)
      return { ...receipt(p), duplicate: true, applied: false };
    return receipt(p);
  }
  if (op === "review_offers") return screening(s, c, t);
  if (op === "limited_search")
    return values(s.licenses)
      .filter((x) => permit(s, c, x, t))
      .map(limited);
  if (op === "limited_use" || op === "bind_limited") {
    const u = op === "bind_limited" ? get(s, "limitedUses", b.id) : undefined;
    if (u)
      need(
        u.task === t.id &&
          u.owner === c.uid &&
          (c.web || u.client === c.client) &&
          u.state === "used",
      );
    const x = get(s, "licenses", u?.license ?? b.id);
    need(permit(s, c, x, t), "不具备限定用途", 403);
    const row =
      u ??
      put(s, "limitedUses", {
        id: "limited-" + id("V"),
        license: x.id,
        packet: x.packet,
        ...scopeOf(t),
        ...stamp(c),
        task: t.id,
        state: "used",
        purpose: "verify",
        artifacts: [],
      });
    if (
      u &&
      !u.artifacts.some(
        (k: Obj) => k.artifact === b.artifact && k.version === b.version,
      )
    )
      u.artifacts.push({
        artifact: b.artifact,
        version: b.version,
        limited: true,
        at: c.now,
      });
    return { ...limited(x), use_id: row.id, state: "limited" };
  }
  const p = get(s, "packets", b.id);
  need(same(t, p) && view(s, c, p));
  const r = currentRule(s, t, p.domain);
  if (op === "decide_review") {
    human(c);
    need(
      independent(s, p, c.uid) &&
        r?.id === p.policy &&
        !r.frozen &&
        p.deadline > c.now,
    );
    const old = values(s.rulings).filter((x) => x.packet === p.id),
      escalated = old.find((x) => x.state === "escalate");
    const key = digest([p.id, b.action]);
    check(!s.rulings[key], "本轮已经封存");
    if (b.action === "decision") {
      need(
        escalated?.target === c.uid &&
          responsible(s, p, c.uid, c.now) &&
          (!escalated.deputy || r.until > c.now),
      );
    } else need(reviewer(c, t));
    if (b.action === "initial")
      check(
        ["support", "partial", "unknown", "refute"].includes(b.verdict),
        "只能封存初判",
      );
    if (b.action === "arbitrate")
      need(old.some((x) => x.state === "initial") && listOf(s, p).length > 0);
    let target: string | undefined;
    if (b.action === "escalate" || b.action === "reassign") {
      check(b.impact, "请列明实际待决影响");
      dataText(b.impact);
      target = [
        ...(b.action === "reassign" ? [b.delegate] : []),
        r.businessOwner,
        r.until > c.now ? r.deputy : undefined,
      ].find((u) => u && responsible(s, p, u, c.now));
      if (!target) {
        p.state = "unresolved";
        return receipt(p);
      }
      if (b.action === "reassign" && escalated) escalated.target = target;
    }
    return receipt(
      put(s, "rulings", {
        id: key,
        packet: p.id,
        ...stamp(c),
        state: b.action,
        reason: b.reason,
        impact: b.impact,
        verdict: b.verdict,
        target,
        deputy: !!target && target === r.deputy,
      }),
    );
  }
  need(activePacket(s, p, c.now) && prefOK(s, p, s.reviewPrefs[t.id], c.now));
  const pref = s.reviewPrefs[t.id],
    h = getLease(s, p, c.uid);
  need(c.web || c.agent === pref.agent);
  if (op === "take_review") {
    if (b.action !== "take") {
      need(myLease(s, p, c, t));
      if (b.action === "abstain") {
        h.state = "abstained";
        h.reason = b.reason;
        return receipt(h);
      }
      check(!h.extended, "只可续期一次");
      h.extended = true;
      h.until = Math.min(p.deadline, c.now + r.lease * 60000);
      return receipt(h);
    }
    if (h && myLease(s, p, c, t))
      return { id: h.id, state: "merged", applied: false };
    need(!h && r.accepting && !listOf(s, p).some((x) => x.owner === c.uid));
    const all = values(s.leases),
      live = all.filter((x) => currentLease(s, x, c.now)),
      mine = all.filter((x) => x.owner === c.uid);
    const peers = live.filter((x) => x.packet === p.id);
    check(
      peers.length + listOf(s, p).length < r.slots &&
        !peers.some((x) => x.direction === b.direction),
      "名额或方向已经占用",
    );
    check(
      mine.filter((x) => localDay(x.at) === localDay(c.now)).length <
        pref.daily &&
        live.filter((x) => x.owner === c.uid).length < pref.concurrent,
      "已达到个人额度",
    );
    const lease = put(s, "leases", {
      id: digest([p.id, c.uid]),
      ...stamp(c),
      ...scopeOf(t),
      task: t.id,
      packet: p.id,
      environment: pref.environment,
      direction: b.direction,
      state: "taken",
      grant: c.client.startsWith("grant:") ? c.client.slice(6) : undefined,
      until: Math.min(p.deadline, c.now + r.lease * 60000),
    });
    return receipt(lease);
  }
  const lease = myLease(s, p, c, t);
  need(lease);
  if (op === "review_packet")
    return {
      ...label(p),
      until: lease.until,
      statement: p.domain === "general" ? s.claims[p.claim].body : undefined,
      evidence: p.refs.map((k: string) => {
        const e = s.evidence[k];
        return {
          id: e.id,
          source: e.source,
          revision: e.revision,
          locator: e.locator,
          body: p.domain === "metric" ? undefined : e.body,
        };
      }),
    };
  if (op === "submit_opinion") {
    for (const k of ["method", "scope", "counter", "unknown", "advice"])
      dataText(b[k]);
    const refs = unique<string>(b.refs);
    for (const k of refs) {
      const e = get(s, "evidence", k);
      need(
        same(t, e) &&
          readable(c, e) &&
          sourceLive(s, e) &&
          (e.task === t.id || p.refs.includes(k)),
      );
    }
    check(
      b.verdict === "unknown" ||
        (refs.length > 0 && unique(b.checks).length === 4),
      "请补齐核对项和证据",
    );
    const { request, id: packet, ...details } = b;
    const a = put(s, "opinions", {
      ...details,
      id: lease.id,
      packet,
      ...stamp(c),
      state: "sealed",
      environment: lease.environment,
      direction: lease.direction,
      roots: unique(
        refs.flatMap((k) => s.lineage[k]?.roots ?? [s.evidence[k].root]),
      ),
    });
    lease.state = "sealed";
    if (b.verdict === "refute" && refs.some((k) => !p.refs.includes(k))) {
      p.state = "disputed";
    }
    return receipt(a);
  }
  if (op === "request_check") {
    check(
      r.executing &&
        ((p.domain === "repair" && b.resource === "build-pair") ||
          (p.domain === "metric" && b.resource === "snapshot-pair")),
      "没有对应的登记模板",
    );
    const jobId = digest([p.id, b.resource, lease.id]);
    if (s.jobs[jobId]) return receipt(s.jobs[jobId]);
    if (
      values(s.jobs).filter(
        (j) => j.policy === r.id && localDay(j.at) === localDay(c.now),
      ).length >= r.daily
    )
      return { state: "queued", applied: false };
    return receipt(
      put(s, "jobs", {
        id: jobId,
        lease: lease.id,
        packet: p.id,
        task: t.id,
        environment: pref.environment,
        policy: r.id,
        ...stamp(c),
        tenant: c.tenant,
        resource: b.resource,
        version: p.version,
        snapshot: p.snapshot,
        template: p.domain + "-v1",
        challenge: id("G"),
        deadline: lease.until,
        state: "requested",
        ...scopeOf(t),
      }),
    );
  }
  need(false);
}
