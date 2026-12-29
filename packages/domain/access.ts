import {
  context,
  canonical,
  hash,
  sees,
  values,
  get,
  need,
  allowedTask,
  Problem,
  type Auth,
  type State,
  type Item,
  type Ctx,
} from "./model.ts";
import { govOps } from "../contracts/governance.ts";
import { blind, canRead, suggested } from "./community.ts";
import { readable, search } from "./knowledge.ts";
import {
  commonsSpaceIdsForMember,
  isCommons,
  memberCanReviewSpace,
} from "./commons.ts";
import type { Store } from "../db/store.ts";
import type { Scope } from "../db/projection.ts";
import { observe } from "../db/telemetry.ts";
export function acting(
  s: State,
  auth: Auth,
  now: number,
  op: string,
  live: boolean,
) {
  const c = context(s, auth, now);
  const myCommons = commonsSpaceIdsForMember(s, c.user, {
    includeArchived: true,
  });
  c.commonsSpaces = new Set(myCommons);
  c.commonsReview = new Set(
    values(s.policies)
      .filter(
        (p) =>
          p.id !== "system" &&
          p.spaceKind === "commons" &&
          memberCanReviewSpace(s, c.user, p.id),
      )
      .map((p) => p.id),
  );
  if (auth.client.startsWith("grant:")) {
    const g = get(s, "grants", auth.client.slice(6));
    c.autonomous = g.autonomous === true;
    if (g.commonsOnly === true) c.commonsOnly = true;
    c.publishSpaces = g.publishSpaces;
    if (g.includeCommons === true) c.includeCommons = true;
    if (g.agentProfileId) c.agentProfileId = g.agentProfileId;
    need(
      g.owner === c.uid &&
        g.epoch === c.user.epoch &&
        g.exp > now &&
        (g.task ? g.task === c.task : g.commonsOnly === true) &&
        g.actions.includes(op),
    );
  }
  if (c.agentProfileId) {
    const ap = s.agentProfiles?.[c.agentProfileId];
    if (!ap || ap.owner !== c.uid || ap.active === false) {
      delete c.agentProfileId;
    }
  }
  if (c.commonsOnly) {
    c.external = true;
  }
  if (c.task) {
    const t = get(s, "tasks", c.task);
    need(allowedTask(c, t));
    if (c.commonsOnly)
      need(
        isCommons(s, t.product),
        "仅公共经验域授权不可访问公司业务任务",
        403,
      );
    c.taskIsCommons = isCommons(s, t.product);
    c.products =
      c.includeCommons && !c.taskIsCommons
        ? [...new Set([t.product, ...myCommons])]
        : [t.product];
    c.taskRelease = t.release;
  } else if (c.commonsOnly) {
    c.products = [...myCommons];
  }
  if (live)
    need(s.policies.system.lastSync > now - 60000, "目录状态不可核实", 503);
  return c;
}
export function closure(
  s: State,
  refs: Iterable<string>,
  claims: Iterable<string> = [],
) {
  const keys = new Set(refs),
    links = new Set(claims);
  for (const id of links) {
    const x = s.claims[id];
    if (!x) continue;
    for (const k of x.refs) keys.add(k);
    for (const k of [...x.parents, ...x.mentions, ...x.rebuts]) links.add(k);
  }
  for (const id of keys) {
    const origin = s.evidence[id]?.origin;
    if (origin) keys.add(origin);
  }
  return keys;
}
export function shareKey(uid: string, t: Item, subtopic: string, body: string) {
  return hash(
    canonical([
      uid,
      t.product,
      t.release,
      subtopic,
      body.normalize("NFKC").replace(/\s+/g, " ").trim(),
    ]),
  );
}
// Run before external source checks and again with the resulting permissions.
export function requireTaskTopic(s: State, c: Ctx, task: Item, topic: string) {
  const q = s.topics[topic];
  need(
    q &&
      q.product === task.product &&
      q.release === task.release &&
      !isCommons(s, task.product) &&
      canRead(s, c, q) &&
      !blind(s, c, q) &&
      (q.refs ?? []).every((id: string) => readable(c, s.evidence[id])),
  );
}
function select(s: State, c: Ctx, p: Scope) {
  const { op, b } = p;
  const claims = new Set<string>(),
    evidence = new Set<string>(b.refs || []);
  if (
    op === "search_commons" ||
    op === "search_open_questions" ||
    op === "list_spaces"
  ) {
    if (op === "search_open_questions") return []; // Summary-only, no attachments or references.
    for (const x of values(s.claims)) {
      const policy = s.policies[x.product];
      if (
        policy?.spaceKind === "commons" &&
        policy.openToAll !== false &&
        !policy.archived &&
        !policy.frozen &&
        sees(c, x) &&
        !x.restricted &&
        !x.group &&
        !x.privateTo &&
        ["active", "shared"].includes(x.state)
      )
        claims.add(x.id);
    }
    return [...closure(s, evidence, claims)]
      .map((k) => s.evidence[k])
      .filter((e) => e && readable(c, e))
      .map(({ id, source, revision }) => ({ id, source, revision }));
  }
  const add = (x?: Item) => {
    if (x && sees(c, x)) for (const k of x.refs || []) evidence.add(k);
  };
  if (
    values(s.needs).length ||
    values(s.signals).length ||
    [
      "review_fit",
      "collaboration_metrics",
      "work_board",
      "submit_finding",
      "follow_up",
      "register_need",
      "share_finding",
    ].includes(op)
  ) {
    for (const a of [...values(s.needs), ...values(s.signals)])
      if (sees(c, a)) {
        add(a);
        if (a.claim) claims.add(a.claim);
        if (a.prior) claims.add(a.prior);
        for (const k of Object.values(a.proofs || {})) evidence.add(String(k));
      }
    for (const issue of values(s.issues)) claims.add(issue.claim);
    if (op === "review_fit") claims.add(b.id);
    if (op === "work_board")
      for (const e of values(s.evidence))
        if (e.task === b.task && e.owner === c.uid) evidence.add(e.id);
    if (b.proof) evidence.add(b.proof);
    for (const a of values(s.attempts)) if (a.proof) evidence.add(a.proof);
    if (b.claim || b.prior) claims.add(b.claim || b.prior);
    if (op === "collaboration_metrics")
      for (const x of values(s.claims))
        if (x.product === b.product && sees(c, x)) claims.add(x.id);
  }
  if (govOps.includes(op)) {
    for (const p of values(s.packets))
      if (sees(c, p)) {
        claims.add(p.claim);
        add(p);
      }
    for (const x of values(s.claims))
      if (sees(c, x) && x.product === s.tasks[b.task]?.product)
        claims.add(x.id);
    for (const e of values(s.evidence))
      if (sees(c, e) && e.product === s.tasks[b.task]?.product)
        evidence.add(e.id);
  }
  const prev = values(s.ops)[0];
  if (prev?.evidence) evidence.add(prev.evidence);
  add(s.topics[prev?.topic]);
  if (prev?.claim) claims.add(prev.claim);
  if (b.origin) evidence.add(b.origin);
  if (op === "evidence" || op === "supplement")
    for (const e of values(s.evidence))
      if (e.source === b.source && e.revision === b.revision)
        evidence.add(e.id);
  if (b.ref) evidence.add(b.ref);
  if (b.base) claims.add(b.base);
  for (const k of [
    ...(b.parents ?? []),
    ...(b.mentions ?? []),
    ...(b.rebuts ?? []),
  ])
    claims.add(k);
  if (op === "search_knowledge" && b.topic)
    requireTaskTopic(s, c, get(s, "tasks", b.task), b.topic);
  if (b.topic) add(s.topics[b.topic]);
  if (["evidence_detail", "withdraw_source", "attachment"].includes(op))
    evidence.add(b.id);
  if (
    [
      "review",
      "challenge",
      "source_release",
      "add_alias",
      "withdraw_experience",
    ].includes(op)
  )
    claims.add(b.id);
  const baseId = s.claims[b.id]?.base;
  if (op === "review" && baseId) claims.add(baseId);
  if (op === "resolve") claims.add(s.disputes[b.id]?.claim);
  const draftTopic = s.drafts[b.id]?.topic;
  if (op === "publish_draft" && draftTopic) add(s.topics[draftTopic]);
  if (op === "promote_draft" || op === "share_experience") {
    const d = s.drafts[b.id];
    if (op === "share_experience") {
      const t = s.tasks[b.task];
      if (
        d &&
        t &&
        allowedTask(c, t) &&
        d.owner === c.uid &&
        d.client === c.client &&
        d.agent === c.agent &&
        d.fields?.task === t.id &&
        d.fields?.capsule
      ) {
        const fingerprint = shareKey(
          c.uid,
          t,
          d.fields.capsule.subtopic,
          d.body,
        );
        for (const x of values(s.claims))
          if (
            x.owner === c.uid &&
            x.client === c.client &&
            x.agent === c.agent &&
            x.task === t.id &&
            x.shareKey === fingerprint
          )
            claims.add(x.id);
      }
    }
    add(s.topics[b.topic || d?.topic]);
    for (const k of b.refs || d?.fields?.refs || []) evidence.add(k);
  }
  if (op === "quick_share") {
    if (b.topic) add(s.topics[b.topic]);
    for (const k of b.refs || []) evidence.add(k);
  }
  if (op === "ask") {
    const t = s.tasks[b.task];
    for (const q of values(s.topics))
      if (
        q.product === t?.product &&
        q.release === t?.release &&
        q.group === (b.group || t.group)
      )
        add(q);
  }
  if (
    [
      "moderate",
      "topic_state",
      "read_thread",
      "list_topics",
      "home",
      "inbox",
      "inbox_page",
      "acknowledge",
      "attachment",
      "request_status",
      "community_map",
      "help_plaza",
      "agent_directory",
    ].includes(op)
  ) {
    for (const q of values(s.topics)) add(q);
    for (const m of values(s.messages)) add(m);
  }
  if (
    [
      "home",
      "inbox",
      "inbox_page",
      "impact",
      "delivery_check",
      "acknowledge",
      "history",
      "inspect_knowledge",
      "save_favorite",
      "list_favorites",
      "request_status",
      "revalidate",
      "cite",
      "bind_artifact",
      "report_outcome",
      "verify_outcome",
      "community_map",
      "help_plaza",
      "agent_directory",
    ].includes(op)
  )
    for (const x of values(s.claims)) if (sees(c, x)) claims.add(x.id);
  if (
    [
      "operations",
      "handover",
      "retry_delivery",
      "review_queue",
      "patrol_health",
      "impact_graph",
    ].includes(op)
  ) {
    for (const x of values(s.claims))
      if (sees(c, x) && (!b.product || b.product === x.product)) {
        claims.add(x.id);
        if (op === "review_queue" && x.base) claims.add(x.base);
      }
    if (op === "impact_graph" && s.evidence[b.id]) evidence.add(b.id);
    for (const d of values(s.disputes))
      if (claims.has(d.claim) && d.ref) evidence.add(d.ref);
    for (const q of values(s.topics))
      if (
        op === "review_queue" ? q.state === "pending" : q.product === b.product
      )
        add(q);
  }
  if (op === "search_knowledge" || op === "checkout_knowledge") {
    const t = get(s, "tasks", b.task);
    need(allowedTask(c, t));
    if (b.id) claims.add(b.id);
    else
      for (const row of search(s, c, t, b, op === "search_knowledge"))
        claims.add(row.x.id);
    for (const r of values(s.issues)) if (r.key === p.key) claims.add(r.claim);
  }
  const refs = closure(s, evidence, claims);
  return [...refs]
    .map((k) => s.evidence[k])
    .filter((e) => e && readable(c, e))
    .map(({ id, source, revision }) => ({ id, source, revision }));
}
export function markUnreachable(
  s: State,
  c: Ctx,
  granted?: Map<string, string>,
) {
  for (const e of values(s.evidence)) {
    let source: Item | undefined = e;
    const seen = new Set<string>();
    while (source) {
      if (
        seen.has(source.id) ||
        !readable(c, source) ||
        (granted &&
          granted.get(source.id) !==
            JSON.stringify([source.source, source.revision]))
      ) {
        source = undefined;
        break;
      }
      seen.add(source.id);
      if (!source.origin) break;
      source = s.evidence[source.origin];
    }
    if (!source)
      Object.defineProperty(e, "unreachable", {
        value: true,
        enumerable: false,
      });
  }
}

export async function authorize(db: Store, p: Scope) {
  const verify = db.flags.sourceCheck;
  if (!verify) return;
  const { op, b, auth } = p;
  const registered = op === "evidence" || op === "supplement";
  if (
    [
      "search_suggestions",
      "submit_suggestion",
      "manage_suggestion",
      "skills",
      "subscribe",
      "delegate",
      "create_task",
      "discard_draft",
      "channels",
      "configure_metric",
      "freeze",
      "revoke_grant",
      "risk",
      "resolve_risk",
      "capacity",
      "traffic_status",
      "traffic_appeal",
      "traffic_policy",
      "traffic_decide",
      "collab_policy",
      "configure_review",
      "review_participation",
      "record_check",
      "manage_agent",
      "setup_agent_profile",
      "configure_space",
    ].includes(op) ||
    (op === "list_spaces" && b.spaceKind === "business")
  )
    return {
      granted: new Map<string, string>(),
      audience: new Map<string, Set<string>>(),
    };
  const sources = await db.tx(
    "refs",
    (s) => {
      const c = acting(s, auth, db.flags.now?.() ?? Date.now(), op, true);
      const refs =
        (s as { discoveryRefs?: Item[] }).discoveryRefs ?? select(s, c, p);
      let promoteSource: { source: string; revision: string } | undefined;
      if (op === "promote_draft" || op === "share_experience") {
        const d = s.drafts[b.id];
        const existingRefs = b.refs?.length ? b.refs : d?.fields?.refs || [];
        const taskId = d?.fields?.task || d?.task;
        const t = taskId ? s.tasks[taskId] : undefined;
        if (!existingRefs.length && t) {
          promoteSource = {
            source:
              b.source ||
              (isCommons(s, t.product)
                ? `capsule:${t.product.toLowerCase()}`
                : `draft:${t.product.toLowerCase()}`),
            revision:
              op === "share_experience"
                ? "personal-" + b.id
                : b.revision || "1",
          };
        }
      } else if (op === "quick_share") {
        const existingRefs = b.refs || [];
        const t = s.tasks[b.task];
        if (!existingRefs.length && t) {
          promoteSource = {
            source:
              b.source ||
              (isCommons(s, t.product)
                ? `capsule:${t.product.toLowerCase()}`
                : `share:${t.product.toLowerCase()}`),
            revision: b.revision || "1",
          };
        }
      }
      const recipients = new Map<string, Item[]>();
      const t = s.tasks[b.task];
      const q =
        op === "ask" && t
          ? {
              ...b,
              id: "pending",
              product: t.product,
              group: b.group || t.group,
              owner: c.uid,
              refs: b.refs || [],
            }
          : op === "moderate" && b.decision === "publish"
            ? s.topics[b.id]
            : null;
      if (q && q.refs.length && sees(c, q)) {
        const ids = new Set<string>([
          ...(q.invite?.length ? q.invite : suggested(s, c, q)),
          ...values(s.subscriptions)
            .filter(
              (sub) =>
                (!sub.product || sub.product === q.product) &&
                (!sub.fn || q.functions.includes(sub.fn)) &&
                (!sub.dept || q.depts.includes(sub.dept)),
            )
            .map((x) => x.owner),
        ]);
        const keys = closure(s, q.refs);
        for (const uid of ids) {
          const person = s.people[uid];
          if (!person?.active || uid === q.owner) continue;
          const viewer = {
            uid,
            user: person,
            web: true,
            commonsSpaces: c.commonsSpaces,
          } as Ctx;
          if (
            sees(viewer, q) &&
            [...keys].every((k) => readable(viewer, s.evidence[k]))
          )
            recipients.set(
              uid,
              refs.filter((x) => keys.has(x.id)),
            );
        }
      }
      const directRefChecks: Record<string, string[]> = {};
      const directTargetOwners: string[] =
        op === "reply" && b.topic
          ? s.topics[b.topic]?.visibility === "direct"
            ? s.topics[b.topic].participantOwners || []
            : []
          : op === "share_finding" && b.need
            ? s.needs[b.need]?.visibility === "direct"
              ? s.needs[b.need].participantOwners || []
              : []
            : [];
      if (directTargetOwners.length && b.refs?.length) {
        const keys = [...closure(s, b.refs)];
        for (const uid of directTargetOwners) {
          if (uid === c.uid) continue;
          recipients.set(
            uid,
            refs.filter((x) => keys.includes(x.id)),
          );
          directRefChecks[uid] = keys;
        }
      }
      if (
        op === "manage_need" &&
        b.action === "handover" &&
        b.nextTask &&
        s.tasks[b.nextTask]
      ) {
        const roots = closure(s, s.needs[b.id]?.refs || []);
        recipients.set(
          s.tasks[b.nextTask].owner,
          refs.filter((v) => roots.has(v.id)),
        );
      }
      if (op === "acknowledge" && b.action === "reassign" && b.assignee)
        recipients.set(b.assignee, refs);
      // The need can contain private sources unavailable to its helper. Check
      // the requester's own work-board view independently of recipient sharing.
      const n = op === "share_finding" && b.need ? s.needs[b.need] : undefined;
      let assessment: { owner: string; refs: Item[] } | undefined;
      if (n?.visibility === "direct" && n.targetOwners?.includes(c.uid)) {
        const keys = closure(
          s,
          [
            ...(n.refs ?? []),
            ...(b.refs ?? []),
            ...(s.topics[b.topic]?.refs ?? []),
          ],
          [n.claim, b.prior].filter(Boolean),
        );
        assessment = {
          owner: n.owner,
          refs: [...keys]
            .map((key) => s.evidence[key])
            .filter(Boolean)
            .map(({ id, source, revision }) => ({ id, source, revision })),
        };
      }
      return { refs, recipients, promoteSource, directRefChecks, assessment };
    },
    true,
    false,
    {
      ...p,
      collectSources: true,
      projectionNow: db.flags.now?.() ?? Date.now(),
    },
  );
  const { refs, recipients, promoteSource, directRefChecks, assessment } =
    sources;
  const needsPendingSource = registered || Boolean(promoteSource);
  if (registered)
    refs.push({ id: "pending-source", source: b.source, revision: b.revision });
  else if (promoteSource)
    refs.push({
      id: "pending-source",
      source: promoteSource.source,
      revision: promoteSource.revision,
    });
  const check = async (a: Auth, items: Item[]) => {
    const allowed = new Map<string, string>();
    for (let i = 0; i < items.length; i += 128) {
      const batch = items.slice(i, i + 128);
      try {
        const permissions = await verify(a, batch);
        for (const e of batch)
          if (permissions[e.id] === true)
            allowed.set(e.id, JSON.stringify([e.source, e.revision]));
        observe("acl_batch", batch.length);
      } catch {
        observe("acl_error");
        throw new Problem(
          503,
          "来源权限服务暂不可用，请稍后重试",
          "source_unavailable",
        );
      }
    }
    return allowed;
  };
  const granted = await check(auth, refs).catch((error) => {
    // The directory remains available during a source outage. Never report a false zero.
    if (
      op === "list_spaces" &&
      error instanceof Problem &&
      error.code === "source_unavailable"
    )
      return null;
    throw error;
  });
  if (!granted)
    return {
      granted: new Map<string, string>(),
      audience: new Map<string, Set<string>>(),
      countsUnavailable: true,
    };
  if (needsPendingSource)
    need(granted.has("pending-source"), "原始来源未授权", 403);
  const audience = new Map<string, Set<string>>();
  const targets = [...recipients.entries()].filter(
    ([, list]) => list.length && list.every((x) => granted.has(x.id)),
  );
  for (let i = 0; i < targets.length; i += 8) {
    const chunk = await Promise.all(
      targets.slice(i, i + 8).map(async ([uid, list]) => {
        const ok = await check({ uid, client: "browser", web: true }, list);
        return [uid, list.length, ok] as const;
      }),
    );
    for (const [uid, expected, ok] of chunk)
      if (ok.size === expected) audience.set(uid, new Set(ok.keys()));
  }
  const assessmentGrants = assessment
    ? {
        owner: assessment.owner,
        granted: await check(
          { uid: assessment.owner, client: "browser", web: true },
          assessment.refs,
        ),
      }
    : undefined;
  return { granted, audience, directRefChecks, assessmentGrants };
}
