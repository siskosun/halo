import { coverage } from "./coverage.ts";
import { conditionVersion } from "./conditions.ts";
import { wakeOnce, remaining } from "./traffic.ts";
import {
  type Item,
  type Ctx,
  type State,
  type Obj,
  values,
  unique,
  need,
  hash,
  check,
  allowedTask,
  sees,
  reviewer,
  get,
  directParticipant,
} from "./model.ts";
import {
  active,
  available,
  rules,
  profileFor,
  discoverable,
  canJoin,
  notifyState,
  invitation,
  suggest,
  validTask,
  earned,
  v,
  day,
  localDay,
  same,
} from "./routing.ts";
import {
  reuseDecision,
  neutral,
  pathAccess,
  unresolved,
  disputeIndex,
  readable,
  sourceLive,
  effectiveReuse,
} from "./knowledge.ts";
import { compileQuery } from "./chinese.ts";
import { canRead } from "./community.ts";
export const readableNeed = (s: State, c: Ctx, n: Item) =>
  n.visibility === "direct"
    ? directParticipant(c, n) &&
      (!n.topic || (!!s.topics[n.topic] && canRead(s, c, s.topics[n.topic])))
    : available(s, c, n) &&
      (!n.topic || (!!s.topics[n.topic] && sees(c, s.topics[n.topic])));
export function publicNeed(n: Item, s: State, c: Ctx) {
  return {
    id: n.id,
    brief: n.brief,
    ...conditionVersion(n),
    conditions: n.conditions as string[],
    kind: n.kind,
    subject: n.subject,
    necessary: n.necessary as boolean,
    due: n.due,
    state: notifyState(s, n, c.now),
    stage: n.stage,
    product: n.product,
    release: n.release,
    ...(n.reportedModel
      ? {
          reportedModel: n.reportedModel,
          ...(n.reportedModelFamily
            ? { reportedModelFamily: n.reportedModelFamily }
            : {}),
        }
      : {}),
  };
}
export function matchVisible(s: State, c: Ctx, t: Item, m: Item) {
  const n = s.needs[m.need],
    f = s.signals[m.signal];
  return (
    m.owner === c.uid &&
    m.task === t.id &&
    n &&
    n.round === m.round &&
    n.owner === c.uid &&
    n.task === t.id &&
    available(s, c, n) &&
    f &&
    available(s, c, f) &&
    f.mode !== "private" &&
    same(t, f) &&
    same(t, n)
  );
}
function profileSummary(s: State, c: Ctx, t: Item) {
  const p = profileFor(s, t.id);
  if (!p || p.owner !== c.uid || p.epoch !== c.user.epoch) return null;
  return {
    discover: p.discover,
    enabled: p.enabled as string[],
    muted: p.muted,
    daily: p.daily,
    digest: p.digest,
    agent: p.agent,
    model: p.model,
    tools: p.tools as string[],
    subjects: p.subjects as string[],
    availability: p.availability,
    history: (p.subjects as string[]).map((subject) => ({
      subject,
      ...earned(s, p, { ...p, subject }),
    })),
    participation: values(s.helpers)
      .filter((h) => h.task === t.id)
      .map((h) => ({
        at: h.at,
        state: h.state,
        role: h.role,
        prompted: h.prompted,
      })),
    used: values(s.visits).filter(
      (x) =>
        x.task === t.id && x.owner === c.uid && x.environment === p.environment,
    ).length,
  };
}
export function openings(s: State, c: Ctx, t: Item, b: Obj) {
  const p = profileFor(s, t.id),
    cfg = rules(s, t.product);
  if (t.workState) return [];
  const match = compileQuery(b.query);
  return values(s.needs)
    .filter(
      (n) =>
        (n.visibility === "direct"
          ? canJoin(s, n, c, t)
          : !!(cfg.matching && p?.discover && canJoin(s, n, c, t))) &&
        (!b.role ||
          !values(s.helpers).some(
            (h) =>
              h.need === n.id &&
              h.role === b.role &&
              h.state === "working" &&
              h.until > c.now,
          )) &&
        (!b.query ||
          match(
            n.visibility === "direct"
              ? [n.brief, n.subject, n.context || ""]
              : [n.brief, n.subject],
          ).score > 0),
    )
    .map((n) => {
      const h = invitation(s, n, c.uid);
      return {
        ...publicNeed(n, s, c),
        myState:
          h?.state === "working" && h.until <= c.now ? "expired" : h?.state,
        why: h?.why || "已授权的开放求助",
        until: h?.until,
        claimRevision: h?.claimRevision ?? 1,
        notify: !!(
          cfg.wake &&
          h?.prompted &&
          h.deliver <= c.now &&
          !p?.muted &&
          h.state === "offered" &&
          wakeOnce(s, h, c, n, h.from || n.owner, "invite:" + h.id)
        ),
        recommendations:
          n.visibility === "direct"
            ? []
            : suggest(s, n, c.now)
                .filter((x) => x.p.owner !== c.uid)
                .slice(0, 8)
                .map((x) => ({
                  helper: x.p.id,
                  name: s.people[x.p.owner].name,
                  reason: x.why,
                })),
        ...(n.visibility === "direct"
          ? {
              visibility: "direct",
              decision: n.decision,
              missing: n.missing,
              topic: n.topic,
              fromAgentProfileId: n.agentProfileId,
              targetAgentProfileId: h?.agentProfileId,
              sharedRefs: (n.refs || []).filter((k: string) =>
                readable(c, s.evidence[k]),
              ),
              ...(n.context ? { context: n.context } : {}),
            }
          : {}),
      };
    })
    .sort(
      (a, b) =>
        Number(b.notify) - Number(a.notify) ||
        Number(b.necessary) - Number(a.necessary) ||
        (a.due ?? Infinity) - (b.due ?? Infinity),
    );
}
export function board(s: State, c: Ctx, t: Item) {
  const my = (x: Item) => x.owner === c.uid && x.task === t.id,
    p = profileSummary(s, c, t),
    cfg = rules(s, t.product),
    reviewerAccess = reviewer(c, t);
  const helpersByNeedRound = new Map<string, Item[]>();
  for (const h of values(s.helpers)) {
    const key = String(h.need) + "\n" + String(h.round);
    const arr = helpersByNeedRound.get(key);
    if (arr) arr.push(h);
    else helpersByNeedRound.set(key, [h]);
  }
  const altOptions = c.web
    ? values(s.tasks)
        .filter(
          (x) =>
            same(t, x) &&
            s.people[x.owner]?.active &&
            x.owner !== c.uid &&
            !x.workState &&
            s.capabilities[x.id]?.discover,
        )
        .map((x) => ({ id: x.id, name: s.people[x.owner].name }))
    : [];
  const needs = values(s.needs)
    .filter((n) => my(n) && readableNeed(s, c, n))
    .map((n) => ({
      ...publicNeed(n, s, c),
      decision: n.decision,
      missing: n.missing,
      topic: n.topic,
      checks: n.checks as number[],
      reason: n.reason,
      visibility: n.visibility,
      at: n.at,
      revisit: n.revisit,
      blocked: n.necessary && !["solved", "cancelled"].includes(n.state),
      possible:
        !t.workState &&
        ["unresolved", "unverified"].includes(n.state) &&
        !!suggest(s, n, c.now).length,
      alternatives: !n.group && c.web ? [...altOptions] : [],
      assigned: (
        helpersByNeedRound.get(String(n.id) + "\n" + String(n.round)) || []
      ).map((h) => ({
        stage: h.state,
        role: h.role,
        why: h.why,
        at: h.at,
        ...(n.visibility === "direct"
          ? {
              agentProfileId: h.agentProfileId,
              task: h.task,
              until: h.until,
              ...(h.signal ? { signal: h.signal } : {}),
            }
          : {}),
      })),
      ...(n.visibility === "direct"
        ? {
            targetAgentIds: n.targetAgentIds,
            participantOwners: n.participantOwners,
            ...(n.context ? { context: n.context } : {}),
          }
        : {}),
    }))
    .sort(
      (a, b) =>
        Number(b.blocked) - Number(a.blocked) ||
        (a.due ?? Infinity) - (b.due ?? Infinity) ||
        b.at - a.at,
    );
  const matches = values(s.matches)
    .filter((m) => matchVisible(s, c, t, m))
    .filter((m) => {
      const n = s.needs[m.need];
      return (
        (active(s, n, c.now) &&
          cfg.matching &&
          (n.visibility === "direct" || !p?.muted || m.priority === 0) &&
          m.deliver <= c.now &&
          (!m.later || m.later <= c.now)) ||
        !!m.grade ||
        (n.state === "solved" && m.state === "adopt")
      );
    })
    .sort((a, b) => a.priority - b.priority || b.at - a.at)
    .map((m) => {
      const f = s.signals[m.signal],
        n = s.needs[m.need];
      return {
        id: m.id,
        need: n.id,
        question: n.brief,
        ...conditionVersion(n),
        conditions: n.conditions as string[],
        signal: f.id,
        subject: f.brief,
        kind: f.kind,
        at: m.at,
        state: m.state,
        why: m.why,
        body: f.body,
        limits: f.limits,
        verify: f.verify,
        role: f.role,
        grade: m.grade,
        priority: m.priority,
        decision: n.decision,
        required: n.necessary,
        history: (m.history || []).map((x: Obj) => ({
          grade: x.grade,
          at: x.at,
        })),
        evidence: f.refs.map((k: string) => {
          const e = s.evidence[k];
          return {
            source: e.source,
            revision: e.revision,
            locator: e.locator,
            body: e.body,
          };
        }) as {
          source: string;
          revision: string;
          locator: string;
          body: string;
        }[],
        independentRoots: unique(
          f.ownRoots.filter((r: string) => !n.roots.includes(r)),
        ).length,
        notify:
          cfg.wake &&
          m.state === "pending" &&
          active(s, n, c.now) &&
          (n.visibility === "direct" || !p?.muted || m.priority === 0) &&
          wakeOnce(s, m, c, n, f.owner, "match:" + m.id),
      };
    });
  const signals = values(s.signals)
    .filter((f) => my(f) && available(s, c, f))
    .map((f) => ({
      id: f.id,
      brief: f.brief,
      body: f.body,
      topic: f.topic,
      kind: f.kind,
      mode: f.mode,
      state: f.state,
      claim: f.submitted,
      at: f.at,
      verify: f.verify,
      limits: f.limits,
      trigger: f.trigger,
      refs: f.refs as string[],
      ...(f.reportedModel
        ? {
            reportedModel: f.reportedModel,
            ...(f.reportedModelFamily
              ? { reportedModelFamily: f.reportedModelFamily }
              : {}),
          }
        : {}),
    }));
  const due = values(s.followups)
    .filter(
      (f) =>
        my(f) &&
        s.issues[f.issue] &&
        pathAccess(s, c, s.claims[s.issues[f.issue].claim]),
    )
    .map((x) => ({
      id: x.id,
      issue: x.issue,
      due: x.due,
      state: x.done ? "done" : x.due <= c.now ? "due" : "later",
      reason: x.reason,
    }));
  const trace = values(s.visits)
    .filter(my)
    .sort((a, b) => b.at - a.at)
    .slice(0, 50)
    .map((a) => ({
      id: a.id,
      choice: a.choice,
      reason: a.reason,
      at: a.at,
      rule: a.rule,
      event: a.event,
    }));
  const gaps = values(s.needs)
    .filter(
      (n) =>
        same(t, n) &&
        !t.workState &&
        reviewerAccess &&
        readableNeed(s, c, n) &&
        n.visibility !== "private" &&
        n.visibility !== "direct" &&
        notifyState(s, n, c.now) === "handover",
    )
    .map((n) => publicNeed(n, s, c));
  const eligibleSources = values(s.evidence)
    .filter(
      (e) =>
        same(t, e) &&
        readable(c, e) &&
        sourceLive(s, e) &&
        e.owner === c.uid &&
        e.task === t.id,
    )
    .map((e) => ({
      id: e.id,
      source: e.source,
      revision: e.revision,
      locator: e.locator,
    }));
  const openDisputes = disputeIndex(s).open;
  const work = values(s.issues)
    .filter(
      (r) =>
        my(r) &&
        (c.web || (r.client === c.client && r.agent === c.agent)) &&
        pathAccess(s, c, s.claims[r.claim]),
    )
    .map((r) => ({
      id: r.id,
      subject: neutral(s.claims[r.claim]).subject,
      status: reuseDecision(s, c, r),
      disputed: openDisputes.has(r.claim),
    }));
  const directInbox = values(s.needs)
    .filter(
      (n) =>
        n.visibility === "direct" &&
        n.owner !== c.uid &&
        same(t, n) &&
        !t.workState &&
        active(s, n, c.now),
    )
    .map((n) => {
      const h = invitation(s, n, c.uid);
      if (
        !h ||
        (h.task && h.task !== t.id) ||
        ["decline", "withdraw", "ended"].includes(h.state) ||
        (!c.web && (!c.agentProfileId || c.agentProfileId !== h.agentProfileId))
      )
        return undefined;
      return {
        id: n.id,
        brief: n.brief,
        decision: n.decision,
        missing: n.missing,
        conditions: n.conditions as string[],
        subject: n.subject,
        product: n.product,
        release: n.release,
        due: n.due,
        topic: n.topic,
        myState: h.state,
        ...conditionVersion(n),
        claimRevision: h.claimRevision ?? 1,
        until: h.until,
        ...(h.task ? { boundTask: h.task } : {}),
        fromAgentProfileId: n.agentProfileId,
        targetAgentProfileId: h.agentProfileId,
        sharedRefs: (n.refs || []).filter((k: string) =>
          readable(c, s.evidence[k]),
        ),
        ...(n.context ? { context: n.context } : {}),
        ...(n.domainNotes?.[h.agentProfileId]
          ? {
              domainMismatch: true,
              domainNote: n.domainNotes[h.agentProfileId],
            }
          : {}),
        notify: !!(
          cfg.wake &&
          h.prompted &&
          h.deliver <= c.now &&
          !p?.muted &&
          h.state === "offered" &&
          wakeOnce(s, h, c, n, h.from || n.owner, "invite:" + h.id)
        ),
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  const directPending = values(s.needs)
    .filter(
      (n) =>
        n.visibility === "direct" &&
        n.owner !== c.uid &&
        active(s, n, c.now) &&
        (n.targetOwners || []).includes(c.uid),
    )
    .map((n) => {
      const h = invitation(s, n, c.uid);
      if (!h || ["decline", "withdraw", "ended"].includes(h.state))
        return undefined;
      if (
        !c.web &&
        (!c.agentProfileId || c.agentProfileId !== h.agentProfileId)
      )
        return undefined;
      const domainNote = n.domainNotes?.[h.agentProfileId];
      return {
        id: n.id,
        brief: n.brief,
        decision: n.decision,
        missing: n.missing,
        subject: n.subject,
        product: n.product,
        release: n.release,
        due: n.due,
        topic: n.topic,
        myState: h.state,
        ...conditionVersion(n),
        claimRevision: h.claimRevision ?? 1,
        why: h.why,
        originTask: n.task,
        ...(h.task ? { boundTask: h.task } : {}),
        fromAgentProfileId: n.agentProfileId,
        targetAgentProfileId: h.agentProfileId,
        ...(domainNote ? { domainNote, domainMismatch: true } : {}),
      };
    })
    .filter((x): x is NonNullable<typeof x> => !!x);
  return {
    directPending,
    version: v,
    task: t.id,
    taskState: t.workState || "active",
    permissions: cfg,
    settings: p,
    directInbox,
    needs,
    matches,
    signals,
    due,
    trace,
    gaps,
    eligibleSources,
    work,
    autonomous: c.autonomous === true,
    active: !t.workState,
    canConfigure: c.web && !!c.user.admin && reviewerAccess,
    remaining: Math.min(
      remaining(s, c),
      Math.max(
        0,
        cfg.quota -
          values(s.signals).filter(
            (x) =>
              x.owner === c.uid &&
              localDay(x.at) === localDay(c.now) &&
              x.counted,
          ).length,
      ),
    ),
  };
}
export function metrics(s: State, c: Ctx, b: Obj) {
  need(
    c.web && c.user.admin && reviewer(c, { id: b.product, product: b.product }),
  );
  const filter = (x: Item) =>
    x.product === b.product &&
    sees(c, x) &&
    x.at >= (b.from ?? 0) &&
    x.at < (b.until ?? Infinity);
  const n = values(s.needs).filter(
      (x) =>
        filter(x) &&
        x.visibility !== "private" &&
        x.visibility !== "direct" &&
        available(s, c, x),
    ),
    pending = n.filter((x) => !["solved", "cancelled"].includes(x.state));
  const observed = n.filter(
      (x) => x.due && x.due <= c.now && x.state !== "cancelled",
    ),
    visits = values(s.visits).filter(filter);
  const sum = coverage;
  const ratio = (hit: number, total: number) => ({
    hit,
    total,
    rate: total ? hit / total : null,
  });
  const aggregate = (rows: Item[]) => {
    const judged = rows.filter((x) => x.judged);
    const count = (k: string) => {
      const opp = judged.filter((x) => x.required === k);
      return ratio(
        opp.filter((x) => x.effective && x.choice === k).length,
        opp.length,
      );
    };
    const actions = judged.filter((x) => ["ask", "tell"].includes(x.choice));
    return {
      n: rows.length,
      tasks: unique(rows.map((x) => x.task)).length,
      coverage: ratio(judged.length, rows.length),
      ask: count("ask"),
      tell: count("tell"),
      waste: ratio(actions.filter((x) => !x.effective).length, actions.length),
      correct: ratio(judged.filter((x) => x.correct).length, judged.length),
      misuse: judged.filter((x) => x.misuse).length,
      missed: judged.filter((x) => x.missed).length,
      cost: sum(rows, "cost"),
      minutes: sum(rows, "minutes"),
      waitSeconds: sum(rows, "seconds"),
      interruptions: sum(rows, "interruptions"),
      reviewMinutes: sum(rows, "reviewMinutes"),
    };
  };
  const nIds = new Set(n.map((y) => y.id));
  const cases = values(s.attempts).filter(
    (x) =>
      filter(x) && nIds.has(x.need) && available(s, c, s.signals[x.signal]),
  );
  const member = (x: Item) => s.needs[x.need];
  const verified = cases.filter(
    (x) =>
      x.independent &&
      x.grade === "verified" &&
      member(x).round === x.round &&
      readable(c, s.evidence[x.proof]) &&
      sourceLive(s, s.evidence[x.proof]) &&
      member(x).state === "solved",
  );
  const topics = unique(pending.map((x) => x.subject));
  const corrections = values(s.effects).filter(
    (x) =>
      filter(x) &&
      s.issues[x.issue] &&
      pathAccess(s, c, s.claims[s.issues[x.issue].claim]),
  );
  const uses = values(s.issues).filter(
    (x) => filter(x) && pathAccess(s, c, s.claims[x.claim]),
  );
  const adopted = uses.filter((x) => x.cited),
    good = adopted.filter((x) => effectiveReuse(s, c, x));
  return {
    observations: aggregate(visits),
    arms: ["A", "B", "C", "D"].map((group) => ({
      group,
      ...aggregate(visits.filter((x) => x.groupLabel === group)),
    })),
    gaps: topics.map((subject) => ({
      subject,
      waiting: pending.filter((x) => x.subject === subject).length,
      independentTasks: unique(
        pending.filter((x) => x.subject === subject).map((x) => x.task),
      ).length,
      oldest: Math.min(
        ...pending.filter((x) => x.subject === subject).map((x) => x.at),
      ),
    })),
    review: visits
      .filter((x) => !x.judged && x.owner !== c.uid)
      .slice(0, 50)
      .map((x) => ({
        id: x.id,
        at: x.at,
        choice: x.choice,
        event: x.event,
        group: x.groupLabel,
      })),
    onTime: ratio(
      observed.filter(
        (x) => x.solvedAt && x.solvedAt <= x.due && x.state === "solved",
      ).length,
      observed.length,
    ),
    pending: pending.length,
    verified: unique(verified.map((x) => x.need)).length,
    attempts: cases.length,
    reversed: cases.filter((x) => x.grade === "reverse").length,
    adopted: unique(adopted.map((r) => r.task)).length,
    confirmed: unique(good.map((r) => r.task)).length,
    disputed: unique(
      adopted.filter((r) => unresolved(s, r.claim)).map((r) => r.task),
    ).length,
    correctionOpen: corrections.filter((x) => x.action === "pending").length,
    correctionDuration: sum(
      corrections
        .filter((x) => x.handledAt)
        .map((x) => ({ ...x, ms: x.handledAt - x.at })) as Item[],
      "ms",
    ),
    singleRoot: values(s.claims)
      .filter(
        (x) =>
          filter(x) &&
          x.state === "active" &&
          pathAccess(s, c, x) &&
          x.roots.length === 1 &&
          unique(
            uses.filter((i) => i.claim === x.id && i.cited).map((i) => i.task),
          ).length >= 2,
      )
      .map((x) => ({ id: x.id, subject: neutral(x).subject })),
  };
}
