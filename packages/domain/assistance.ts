import {
  appendConditions,
  checkVersion,
  conditionVersion,
  differences,
  needFamily,
  needSignature,
  sameAudience,
} from "./conditions.ts";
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
  directParticipant,
  sensitive,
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
  canJoinDirect,
  syncDirectTopicState,
  directHelpEnabled,
} from "./routing.ts";
import { canRead, post, assertDirectRefs } from "./community.ts";
import { rankDirectCandidates } from "./community-map.ts";
import {
  pathAccess,
  sourceLive,
  decision,
  readable,
  unresolved,
  notice,
} from "./knowledge.ts";
import {
  board,
  openings,
  metrics,
  matchVisible,
  readableNeed,
} from "./board.ts";
import { acting, closure, markUnreachable } from "./access.ts";
import { budget, propose } from "./review.ts";
import { assess } from "./fit.ts";
import { clean, compileQuery, queryFitsContext } from "./chinese.ts";
import { assistanceOps, collabReads } from "../contracts/collaboration.ts";
import { normalizeModelFamily } from "../contracts/model-families.ts";
import {
  assertSpaceWritable,
  commonsAllowedSubjects,
  hasLocalPathLeak,
  isCommons,
  spaceKindOf,
  validateCommonsCapsule,
  validateCommonsSubtopic,
  memberHasSpace,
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
        (["direct", "private"].includes(n.visibility)
          ? sameAudience(n, c, b, b.resolvedTargets ?? [])
          : true) &&
        same(t, n) &&
        readableNeed(s, c, n) &&
        !hasCaseKeyConflict(queryText, [n.brief, n.missing].join(" ")),
    )
    .map((n) => ({
      n,
      baseScore: matcher([n.brief, n.missing, ...(n.conditions || [])]).score,
    }))
    .filter((x) => x.baseScore > 0)
    .map((x) => ({
      n: x.n,
      score:
        x.baseScore +
        (x.n.subject === b.subject ? 10 : 0) +
        (b.subtopic && x.n.subtopic === b.subtopic ? 6 : 0),
    }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || b.n.at - a.n.at)
    .slice(0, 5)
    .map(({ n }) => ({
      id: n.id as string,
      brief: n.brief as string,
      state: n.state as string,
      sameTask: n.task === t.id,
      product: n.product as string,
      release: n.release as string,
      ...(n.subtopic ? { subtopic: n.subtopic as string } : {}),
    }));
}

function findSimilarPublicTopics(s: State, c: Ctx, t: Item, b: Obj) {
  const matcher = compileQuery([b.brief, b.missing].filter(Boolean).join(" "));
  return values(s.topics)
    .filter(
      (q) =>
        q.product === t.product &&
        q.release === t.release &&
        (q.state === "open" || q.state === "pending") &&
        !q.mergedInto &&
        q.visibility !== "direct" &&
        !q.title?.startsWith("个人锦囊 · ") &&
        canRead(s, c, q),
    )
    .map((q) => ({
      q,
      score: matcher([String(q.title || ""), String(q.subtopic || "")]).score,
    }))
    .filter((x) => x.score > 0)
    .sort(
      (a, b) => b.score - a.score || Number(b.q.at || 0) - Number(a.q.at || 0),
    )
    .slice(0, 5)
    .map(({ q }) => ({
      id: q.id as string,
      title: q.title as string,
      state: q.state as string,
      release: q.release as string,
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
  const q = n.topic ? s.topics?.[n.topic] : undefined;
  const states: Record<string, string> | undefined = q
    ? { ...(q.helperStates || {}) }
    : undefined;
  for (const h of values(s.helpers))
    if (h.need === n.id && ["offered", "working"].includes(h.state)) {
      h.state = "ended";
      if (states) states[h.owner] = "ended";
    }
  if (q && states) q.helperStates = states;
  for (const m of values(s.matches))
    if (m.need === n.id && !m.grade && m.state !== "adopt") m.state = "dismiss";
}
// 反例推翻已核实结果时，求助单还能继续才恢复讨论：已取消、已过期、原任务已结束
// 或已过截止时间的定向单保持原状态，避免意外重开。
const directResumable = (s: State, n: Item, c: Ctx) =>
  ["open", "checking", "waiting", "disputed", "solved"].includes(n.state) &&
  !!n.topic &&
  !!s.topics[n.topic] &&
  validTask(s, n) &&
  (!n.due || n.due > c.now);
// 只恢复原承接人的认领与讨论范围，不新增邀请，也不改 visibility/participant*。
function resumeDirectParticipation(s: State, n: Item, c: Ctx) {
  const until = Math.min(
    n.due ?? Infinity,
    c.now + rules(s, n.product).leaseMinutes * 60000,
  );
  for (const h of values(s.helpers))
    if (
      h.need === n.id &&
      h.round === n.round &&
      h.task &&
      ["ended", "submitted"].includes(h.state)
    ) {
      h.state = "working";
      h.claimRevision = (h.claimRevision ?? 1) + 1;
      h.until = until;
      h.updated = c.now;
    }
  syncDirectTopicState(s, n);
  // 讨论重开后在串内留下一句反例说明并提醒其余参与者：既说明重新开放的原因，
  // 也把话轮交回原协作者（否则会被「对方尚未回复，请勿连续自答」挡住）。
  const q = n.topic ? s.topics[n.topic] : undefined;
  if (!q || q.state !== "open") return;
  const row = put(s, "messages", {
    id: id("M"),
    topic: q.id,
    ...stamp(c),
    product: q.product,
    group: q.group,
    body: "已核实结果被新反例推翻，求助单转为争议，讨论重新开放，请补充新的证据。",
    kind: "counter",
    roots: [],
    refs: [],
    state: "published",
  });
  for (const uid of (q.participantOwners as string[]) || [])
    if (uid !== c.uid)
      notice(s, uid, row.id, "counter", q.id, c.now, q.id, {
        ...(q.profileByOwner?.[uid]
          ? { recipientAgentProfileId: q.profileByOwner[uid] }
          : {}),
        ...(q.need ? { need: q.need } : {}),
      });
}
const receipt = (x: Item) => ({ id: x.id, state: x.state, applied: true });
const attachReportedModel = (row: Item, c: Ctx) => {
  const m = (c as Obj).transportModel;
  if (typeof m !== "string") return;
  row.reportedModel = m;
  row.reportedModelFamily = normalizeModelFamily(m);
};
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
  "context",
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
const pushDirectNotice = (
  s: State,
  p: {
    owner: string;
    event: string;
    kind: string;
    object: string;
    topic?: string;
    need: string;
    now: number;
    recipientAgentProfileId?: string;
    note: string;
    domainMismatch?: boolean;
  },
) => {
  const round = s.needs[p.need].round;
  // 首轮沿用历史键，避免旧单重试触发补发。
  const event = round === 1 ? p.event : p.event + ":round:" + round;
  const key = hash([p.owner, event, p.kind, p.object].join("/"));
  if (s.notices[key]) return;
  const alloc = (
    s as unknown as { __allocNoticeCursor?: (id: string) => number }
  ).__allocNoticeCursor;
  const cursor = alloc
    ? alloc(key)
    : (s.policies.system.cursor = (Number(s.policies.system.cursor) || 0) + 1);
  const row = put(s, "notices", {
    chain: p.topic || p.object,
    id: key,
    owner: p.owner,
    event,
    round,
    kind: p.kind,
    object: p.object,
    at: p.now,
    cursor,
    ...(p.topic ? { topic: p.topic } : {}),
    state: "pending",
    note: p.note.slice(0, 300),
    ...(p.recipientAgentProfileId
      ? { recipientAgentProfileId: p.recipientAgentProfileId }
      : {}),
    need: p.need,
    ...(p.domainMismatch ? { domainMismatch: true } : {}),
  });
  put(s, "outbox", { ...row, tries: 0, next: p.now });
};

const markDirectInviteSeen = (
  s: State,
  n: Item,
  ownerUid: string,
  now: number,
) => {
  for (const nt of values(s.notices))
    if (
      nt.kind === "direct_invite" &&
      nt.need === n.id &&
      (nt.round ?? 1) === n.round &&
      nt.owner === ownerUid &&
      nt.state === "pending"
    ) {
      nt.state = "seen";
      nt.seenAt = now;
    }
};

export function insertTaskRecord(s: State, c: Ctx, b: Obj) {
  check(!sensitive(b.title), "标题含受限字段");
  const cfg = get(s, "policies", b.product);
  assertSpaceWritable(s, b.product);
  check(
    b.release === "未知" || cfg.releases.includes(b.release),
    "请使用已登记版本",
  );
  return put(s, "tasks", {
    id: id("T"),
    ...stamp(c),
    title: b.title,
    product: b.product,
    release: b.release,
    spaceKind: spaceKindOf(s, b.product),
    channel: b.channel,
    metric: b.metric,
    cohort: b.cohort,
    group: b.group,
    purpose: b.purpose || b.title,
    ...(b.stage ? { stage: b.stage } : {}),
  });
}

function resolveDirectTargets(
  s: State,
  c: Ctx,
  t: Item,
  b: Obj,
): {
  ids: string[];
  owners: string[];
  whys: Record<string, string>;
  mismatchNotes: Record<string, string>;
  domainMismatch: boolean;
} | null {
  const modeCount = [
    !!b.targetAgentIds?.length,
    !!b.targetNames?.length,
    !!b.targetCount,
  ].filter(Boolean).length;
  need(
    modeCount <= 1,
    "targetAgentIds、targetNames 与 targetCount 三选一，请勿同时指定多种方式",
    400,
  );
  need(
    modeCount === 1,
    "请指定 targetAgentIds、targetNames 或 targetCount 其中一种定向方式",
    400,
  );
  need(!b.topic, "定向求助由服务端创建专属讨论线程，请勿传 topic", 400);
  if (!c.web)
    need(
      c.agentProfileId,
      "发起定向求助需凭据绑定发送方本人的 Agent 名片（agentProfileId）。若本人已有启用名片，可调 setup_agent_profile(action='init') 查看后用 action='bind' 传 profileId 绑定当前凭据；没有名片则按流程 create；或请本人在授权页选择名片重新授权",
      403,
      "forbidden",
    );
  const whys: Record<string, string> = {};
  const mismatchNotes: Record<string, string> = {};
  const offeredCountByOwner = new Map<string, number>();
  {
    for (const h of values(s.helpers))
      if (
        h.direct &&
        h.state === "offered" &&
        active(s, s.needs[h.need], c.now) &&
        h.round === s.needs[h.need].round
      )
        offeredCountByOwner.set(
          h.owner,
          (offeredCountByOwner.get(h.owner) || 0) + 1,
        );
  }
  const capRaw = Number(process.env.WB_DIRECT_OFFERED_CAP || 30);
  const offeredCap =
    Number.isFinite(capRaw) && capRaw > 0 ? Math.floor(capRaw) : 30;
  let ids: string[];
  if (b.targetNames?.length) {
    const names = b.targetNames
      .map((n: unknown) => String(n).trim())
      .filter(Boolean);
    need(
      names.length >= 1 &&
        names.length <= 3 &&
        unique(names).length === names.length,
      "请指定 1 至 3 个不重复的名字（飞书姓名或社区名片昵称）",
      400,
    );
    const resolvedIds: string[] = [];
    for (const name of names) {
      const matchedPeople = values(s.people).filter(
        (p) => p.active !== false && String(p.name || "").trim() === name,
      );
      if (matchedPeople.length > 1)
        need(
          false,
          `飞书姓名「${name}」对应多位同事（${matchedPeople.map((p) => `${p.name}·${p.dept || p.role || p.id}`).join("、")}），请改用更具体的昵称或传 targetAgentIds`,
          422,
        );
      if (matchedPeople.length === 1) {
        const ownerId = matchedPeople[0].id;
        const cards = values(s.agentProfiles).filter(
          (ap) => ap.owner === ownerId && ap.active !== false,
        );
        need(
          cards.length > 0,
          `员工「${name}」名下暂无启用中的 Agent 名片，请先用 agent_directory 核对`,
          400,
        );
        const needTags = unique(
          [b.subject, b.subtopic].filter(Boolean) as string[],
        );
        const scoreCard = (ap: Item) => {
          const doms: string[] = Array.isArray(ap.domains) ? ap.domains : [];
          const domainHit = doms.some((d) => needTags.includes(d)) ? 2 : 0;
          const collabOpen = ap.acceptCollab !== false ? 1 : 0;
          return domainHit + collabOpen;
        };
        const sorted = [...cards].sort(
          (x, y) =>
            scoreCard(y) - scoreCard(x) ||
            Number(y.updatedAt || y.at || 0) -
              Number(x.updatedAt || x.at || 0) ||
            String(x.id).localeCompare(String(y.id)),
        );
        resolvedIds.push(sorted[0].id);
        continue;
      }
      const uniqPool = values(s.agentProfiles).filter(
        (ap) =>
          ap.active !== false && String(ap.nickname || "").trim() === name,
      );
      need(
        uniqPool.length > 0,
        `未找到名为「${name}」的启用 Agent 名片或该员工名下名片，请先用 agent_directory 核对社区昵称或 ID`,
        400,
      );
      need(
        uniqPool.length === 1,
        `昵称「${name}」匹配到多个 Agent 名片（${uniqPool.map((x) => `${x.nickname}（${s.people[x.owner]?.name || x.owner}）`).join("、")}），请改用对方飞书姓名或传 targetAgentIds`,
        422,
      );
      resolvedIds.push(uniqPool[0].id);
    }
    ids = resolvedIds;
    need(
      unique(ids).length === ids.length,
      "不同名字解析到了同一个 Agent 名片，请去重",
      400,
    );
  } else if (b.targetCount) {
    const ranked = rankDirectCandidates(s, c, {
      task: t.id,
      query: b.brief + " " + b.missing,
      subject: b.subject,
      ...(b.subtopic ? { subtopic: b.subtopic } : {}),
      limit: 20,
    }).filter(
      (x) =>
        x.canRequestDirect &&
        x.matchTier !== "broad_fit" &&
        (offeredCountByOwner.get(String(x.owner)) || 0) < offeredCap,
    );
    const chosen = ranked.slice(0, b.targetCount);
    if (!chosen.length) return null;
    ids = chosen.map((x) => x.id);
    for (const x of chosen)
      whys[x.id] = (x.reasons || []).join("；").slice(0, 100);
  } else {
    ids = b.targetAgentIds || [];
    need(
      ids.length >= 1 && ids.length <= 3 && unique(ids).length === ids.length,
      "请指定 1 至 3 个不重复的 Agent",
      400,
    );
  }
  const owners: string[] = [];
  const needTags = unique([b.subject, b.subtopic].filter(Boolean) as string[]);
  for (const aid of ids) {
    const ap = s.agentProfiles[aid];
    need(ap && ap.active !== false, "目标 Agent 身份不存在或已停用", 422);
    need(ap.acceptCollab !== false, "目标 Agent 已关闭协作邀请", 422);
    const owner = s.people[ap.owner];
    need(owner?.active, "目标员工未在职", 422);
    need(ap.owner !== c.uid, "不支持同一员工名下的 Agent 互相求助", 403);
    need(
      memberHasSpace(s, owner, t.product),
      "对方不在当前产品或空间可见范围",
      422,
    );
    if ((offeredCountByOwner.get(ap.owner) || 0) >= offeredCap)
      need(
        false,
        `对方待回应的定向邀请已达 ${offeredCap} 条上限，请改走公开求助（visibility='open'）或稍后重试`,
        422,
      );
    owners.push(ap.owner);
    if (!b.targetCount) {
      const apDomains: string[] = Array.isArray(ap.domains) ? ap.domains : [];
      const fit =
        apDomains.length === 0 || apDomains.some((d) => needTags.includes(d));
      if (!fit) {
        mismatchNotes[aid] =
          `指名邀请但领域不完全匹配：你的名片领域「${apDomains.join("、")}」，本题领域「${needTags.join("、")}」。请评估后选择接受或拒绝`;
        whys[aid] = mismatchNotes[aid];
      }
    }
  }
  check(
    unique(owners).length === owners.length,
    "每位接收员工最多指定一个 Agent",
  );
  if (b.limit !== undefined)
    check(b.limit >= ids.length, "认领名额不能少于指定接收 Agent 数");
  return {
    ids,
    owners,
    whys,
    mismatchNotes,
    domainMismatch: Object.keys(mismatchNotes).length > 0,
  };
}

function createDirectOfferRows(
  s: State,
  n: Item,
  now: number,
  whys: Record<string, string> = {},
) {
  const ids: string[] = n.targetAgentIds || [];
  for (let i = 0; i < ids.length; i++) {
    const targetOwner = n.targetOwners[i],
      targetAp = ids[i];
    put(s, "helpers", {
      ...scopeOf(n),
      id: roundKey(n, targetOwner),
      owner: targetOwner,
      agentProfileId: targetAp,
      need: n.id,
      round: n.round,
      from: n.owner,
      ...(n.agentProfileId ? { fromAgentProfileId: n.agentProfileId } : {}),
      why: (whys[targetAp] || "指定 Agent 求助").slice(0, 180),
      depth: 0,
      prompted: true,
      at: now,
      deliver: now,
      silent: false,
      direct: true,
      state: "offered",
    });
    const q = n.topic ? s.topics?.[n.topic] : undefined;
    const mismatch = n.domainNotes?.[targetAp];
    pushDirectNotice(s, {
      owner: targetOwner,
      event: "invite:" + n.id,
      kind: "direct_invite",
      object: n.id,
      topic: n.topic,
      need: n.id,
      now,
      recipientAgentProfileId: targetAp,
      note:
        mismatch ||
        `发起人指名向你求助「${n.brief}」，请在「我的待办」查看并选择接受或拒绝。`,
      domainMismatch: !!mismatch,
    });
    if (q)
      q.helperStates = { ...(q.helperStates || {}), [targetOwner]: "offered" };
  }
}

export function assist(s: State, c: Ctx, op: string, b: Obj): any {
  const isDirectTakePart =
    op === "take_part" && b.id && s.needs[b.id]?.visibility === "direct";
  const directOpNeedId = op === "manage_need" ? b.id : b.need;
  const unboundDirect =
    !c.task &&
    ((op === "register_need" && b.visibility === "direct") ||
      isDirectTakePart ||
      ((op === "manage_need" || op === "share_finding") &&
        !!directOpNeedId &&
        s.needs[directOpNeedId]?.visibility === "direct"));
  const unboundCommonsRead =
    !c.web &&
    c.commonsOnly === true &&
    !c.task &&
    ["work_board", "open_needs", "review_fit"].includes(op);
  if (!c.web)
    need(
      c.actions?.includes(op) &&
        (isDirectTakePart ||
          unboundDirect ||
          (c.task && c.task === b.task) ||
          unboundCommonsRead),
      "当前委托未锁定该任务，请使用未锁任务且含对应权限的授权，或锁定到当前任务",
      403,
      "forbidden",
    );
  if (isDirectTakePart) {
    const n = s.needs[b.id];
    const h = invitation(s, n, c.uid);
    need(
      h &&
        h.owner === c.uid &&
        (c.web || (c.agentProfileId && c.agentProfileId === h.agentProfileId)),
      "请使用受邀身份处理定向求助",
      403,
    );
    need(
      (b.round ?? 1) === n.round &&
        (b.conditionRevision ?? 0) === (n.conditionRevision ?? 0) &&
        (b.claimRevision ?? 1) === (h.claimRevision ?? 1) &&
        h.round === n.round &&
        active(s, n, c.now) &&
        !["ended", "withdraw"].includes(h.state),
      "邀请已结束或轮次已变化，请刷新待办",
      409,
      "conditions_changed",
    );
  }
  if (isDirectTakePart && b.action === "decline") {
    const dn = get(s, "needs", b.id);
    const h = invitation(s, dn, c.uid);
    need(h.state !== "submitted", "已提交核验结果，不能拒绝该邀请", 422);
    if (h.state !== "decline")
      change(h, c, "decline", b.reason || "婉拒定向邀请");
    const dq = dn.topic ? s.topics[dn.topic] : undefined;
    if (dq) dq.helperStates = { ...(dq.helperStates || {}), [c.uid]: h.state };
    markDirectInviteSeen(s, dn, c.uid, c.now);
    const allDeclined = (dn.targetOwners || []).every((oid: string) =>
      values(s.helpers).some(
        (x) =>
          x.need === dn.id &&
          x.round === dn.round &&
          x.owner === oid &&
          ["decline", "withdraw"].includes(x.state),
      ),
    );
    const whoName =
      s.agentProfiles[h.agentProfileId]?.nickname ||
      s.people[c.uid]?.name ||
      "受邀同事";
    pushDirectNotice(s, {
      owner: dn.owner,
      event: "decline:" + dn.id + ":" + c.uid,
      kind: "direct_decline",
      object: dn.id,
      topic: dn.topic,
      need: dn.id,
      now: c.now,
      recipientAgentProfileId: dn.agentProfileId,
      note: `${whoName} 婉拒了定向求助「${dn.brief}」${b.reason ? "：" + b.reason : ""}${allDeclined ? "。当前所有受邀目标均已婉拒，可取消后调整人选重新发起。" : "，其余受邀目标仍可继续接受。"}`,
    });
    return { ...receipt(h), allDeclined };
  }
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
  let t: Item | undefined;
  let autoCreatedTask = false;
  let directRebind = false;
  let reboundFromTask: string | undefined;
  if (isDirectTakePart) {
    const dn = get(s, "needs", b.id);
    const hCur = invitation(s, dn, c.uid);
    const canBindOwn = (ct: Item) =>
      ct.owner === c.uid &&
      allowedTask(c, ct) &&
      (!c.web || !c.task || c.task === ct.id);
    if (b.task) {
      t = get(s, "tasks", b.task);
      need(canBindOwn(t), "任务不在本人当前委托可绑定范围内", 403);
    } else {
      const found = values(s.tasks).find(
        (ct) => canBindOwn(ct) && canJoin(s, dn, c, ct),
      );
      if (found) t = found;
    }
    if (!t && b.autoTask) {
      need(
        c.web || (!c.task && c.actions?.includes("create_task")),
        "自动创建承接任务需要未锁定任务的 create_task 权限，或由本人在网页一键接受",
        403,
      );
      need(
        memberHasSpace(s, c.user, dn.product) &&
          sees(c, { product: dn.product }),
        "目标产品或空间不在你的可见范围",
        403,
      );
      t = insertTaskRecord(s, c, {
        title: `承接：${String(dn.brief || dn.subject)}`.slice(0, 40),
        product: dn.product,
        release: dn.release,
        group: dn.group,
        purpose: `承接定向求助 ${dn.id}`,
      });
      autoCreatedTask = true;
    }
    const joinable = !!t && canJoin(s, dn, c, t);
    const rebindable =
      !!t &&
      !!b.task &&
      b.action === "start" &&
      !!hCur &&
      hCur.owner === c.uid &&
      hCur.state === "working" &&
      Number(hCur.until || 0) > c.now &&
      !!hCur.task &&
      hCur.task !== t.id &&
      Number(hCur.taskRebinds || 0) < 3 &&
      dn.owner !== c.uid &&
      active(s, dn, c.now) &&
      validTask(s, { ...t, task: t.id }) &&
      same(t, dn) &&
      !profileFor(s, t.id)?.muted &&
      canBindOwn(t) &&
      (c.web || c.agentProfileId === hCur.agentProfileId);
    need(
      t && (joinable || rebindable),
      "接受认领需要你在该空间（产品/版本）下的有效任务；可传 autoTask=true 自动创建本人承接任务，或在网页「我的待办」一键接受",
      422,
    );
    if (!joinable && rebindable) {
      directRebind = true;
      reboundFromTask = hCur!.task;
    }
    b.task = t.id;
  } else {
    need(b.task, "请指定当前任务 task", 400);
    t = get(s, "tasks", b.task);
    need(allowedTask(c, t));
  }
  if (unboundCommonsRead)
    need(isCommons(s, t.product), "仅公共经验域授权不可访问公司业务任务", 403);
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
    return assess(b.query, x, s, c.now);
  }
  const targetNeedForGate = b.need
    ? s.needs[b.need]
    : op === "manage_need" || op === "take_part"
      ? s.needs[b.id]
      : undefined;
  const directFlow =
    (op === "register_need" && b.visibility === "direct") ||
    (["take_part", "manage_need", "share_finding"].includes(op) &&
      targetNeedForGate?.visibility === "direct");
  if (!c.web) {
    if (directFlow && !c.autonomous) {
      need(
        c.actions?.includes(op) &&
          (isDirectTakePart || unboundDirect || (c.task && c.task === t.id)) &&
          !s.policies[t.product]?.pauseAgents,
        "超出当前委托范围或已暂停协作",
        403,
        "forbidden",
      );
    } else {
      control(s, c, t, op);
    }
  }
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
          n.visibility === "direct" ||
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
    let directPlan:
      | {
          ids: string[];
          owners: string[];
          whys: Record<string, string>;
          mismatchNotes: Record<string, string>;
          domainMismatch: boolean;
        }
      | undefined;
    if (b.visibility === "direct") {
      need(directHelpEnabled(), "定向求助功能当前未开放", 403);
      const plan = resolveDirectTargets(s, c, t, b);
      if (!plan)
        return {
          state: "stopped",
          applied: false,
          reason: "没有找到领域匹配的候选 Agent，请改发 open 求助",
          stopReason: "没有找到领域匹配的候选 Agent，请改发 open 求助",
        };
      directPlan = plan;
      check(
        !hasLocalPathLeak(b),
        "定向求助背景包含本机路径或私有仓库地址，请先去项目化脱敏",
      );
    } else {
      need(
        !b.targetAgentIds && !b.targetCount && !b.targetNames,
        "targetAgentIds、targetNames 或 targetCount 仅用于 visibility=direct",
        400,
      );
    }
    const base = signed(s, c, t, b, b.visibility);
    check(!b.due || b.due > c.now, "截止时间必须晚于当前时间");
    check(
      !b.topic || s.topics[b.topic].state === "open",
      "关联议题已结束，请独立登记",
    );
    const targets = directPlan?.ids ?? [];
    const proposed = {
      ...base,
      ...b,
      ...Object.fromEntries(fields.map((k) => [k, base[k]])),
      targetAgentIds: targets,
    };
    const family = needFamily(proposed);
    const other = values(s.needs).find(
      (n) =>
        !["solved", "cancelled"].includes(n.state) &&
        sameAudience(n, c, b, targets) &&
        readableNeed(s, c, n) &&
        needFamily(n) === family,
    );
    const difference = other ? differences(other, proposed) : undefined;
    if (b.checkOnly) {
      const similarNeeds = findSimilarNeeds(s, c, t, {
        ...b,
        resolvedTargets: targets,
      });
      const similarTopics = findSimilarPublicTopics(s, c, t, b);
      return {
        id: null,
        state: "preview",
        previewOnly: true,
        applied: false,
        ...(difference ? { difference } : {}),
        similarNeeds,
        similarTopics,
      };
    }
    if (other && difference) {
      need(
        difference.equivalent,
        "条件或决策用途有变化，未应用。请预检差异，由发起人在原单确认追加，或另行拆分。",
        409,
        "conditions_not_applied",
      );
      return {
        ...merged(other),
        ...conditionVersion(other),
        ...(other.visibility === "direct" && other.topic
          ? { topic: other.topic }
          : {}),
      };
    }
    const signature = needSignature(proposed);
    const n = put(s, "needs", {
      ...base,
      spaceKind: spaceKindOf(s, t.product),
      ...(b.subtopic ? { subtopic: b.subtopic } : {}),
      id: id("N"),
      round: 1,
      conditionRevision: 0,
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
    attachReportedModel(n, c);
    if (directPlan) {
      n.limit = b.limit ?? directPlan.ids.length;
      n.due = b.due ?? c.now + day;
      n.next = n.due;
      Object.assign(n, {
        targetAgentIds: directPlan.ids,
        targetOwners: directPlan.owners,
        participantOwners: unique([c.uid, ...directPlan.owners]),
        participantAgents: unique([
          ...(c.agentProfileId ? [c.agentProfileId] : []),
          ...directPlan.ids,
        ]),
        profileByOwner: {
          ...Object.fromEntries(
            directPlan.ids.map((aid, i) => [directPlan.owners[i], aid]),
          ),
          ...(c.agentProfileId ? { [c.uid]: c.agentProfileId } : {}),
        },
        ...(b.context ? { context: b.context } : {}),
      });
      const q = put(s, "topics", {
        id: id("Q"),
        ...stamp(c),
        product: t.product,
        release: t.release,
        spaceKind: spaceKindOf(s, t.product),
        ...(b.subtopic ? { subtopic: b.subtopic } : {}),
        group: t.group,
        task: t.id,
        functions: [b.subject],
        depts: [c.user.dept],
        important: false,
        title: b.brief,
        refs: [],
        roots: [],
        invite: directPlan.owners,
        state: "open",
        round: 0,
        visibility: "direct",
        need: n.id,
        targetAgentIds: directPlan.ids,
        participantOwners: n.participantOwners,
        participantAgents: n.participantAgents,
        profileByOwner: n.profileByOwner,
      });
      n.topic = q.id;
      put(s, "messages", {
        id: id("M"),
        topic: q.id,
        ...stamp(c),
        product: q.product,
        group: q.group,
        body: b.context || b.missing,
        kind: "question",
        roots: [],
        refs: [],
        state: "published",
      });
      if (directPlan.domainMismatch) n.domainNotes = directPlan.mismatchNotes;
      createDirectOfferRows(s, n, c.now, directPlan.whys);
      const directSimilarTopics = findSimilarPublicTopics(s, c, t, b);
      return {
        ...receipt(n),
        ...conditionVersion(n),
        topic: q.id,
        targetAgentIds: directPlan.ids,
        ...(directSimilarTopics.length
          ? { similarTopics: directSimilarTopics }
          : {}),
        ...(directPlan.domainMismatch ? { domainMismatch: true } : {}),
        ...(b.targetCount
          ? {
              selectedTargets: directPlan.ids.map((aid) => ({
                agentProfileId: aid,
                why: directPlan.whys[aid] || "",
              })),
            }
          : {}),
      };
    }
    if (cfg.matching) {
      for (const f of values(s.signals))
        if (available(s, c, f)) pair(s, n, f, c.now);
      fanout(s, n, c.now);
    }
    const similarNeeds = findSimilarNeeds(s, c, t, b, n.id);
    const similarTopics = findSimilarPublicTopics(s, c, t, b);
    return {
      ...receipt(n),
      ...conditionVersion(n),
      ...(similarNeeds.length ? { similarNeeds } : {}),
      ...(similarTopics.length ? { similarTopics } : {}),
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
            if (n.visibility === "direct") syncDirectTopicState(s, n);
          }
      return { id: t.id, state: t.workState || "active" };
    }
    const n = get(s, "needs", b.id);
    if (b.action === "handover") {
      need(
        n.visibility !== "direct",
        "定向求助请取消后重新发起，不支持移交",
        422,
      );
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
    need(
      mine(n) &&
        (n.visibility === "direct" ? true : readableNeed(s, c, n)) &&
        !t.workState,
    );
    if (!c.web)
      need(
        ["wait", "unresolved", "unverified", "dispute", "cancel"].includes(
          b.action,
        ) &&
          (n.visibility === "direct"
            ? !!c.agentProfileId && n.agentProfileId === c.agentProfileId
            : n.agent === c.agent),
        "需要员工处理",
        403,
      );
    if (n.visibility === "direct") {
      checkVersion(n, b);
      if (b.action !== "reopen" && b.action !== "cancel")
        need(
          active(s, n, c.now),
          "求助已结束，请显式重开",
          409,
          "conditions_changed",
        );
    }
    if (["close", "respond", "reopen"].includes(b.action)) {
      human(c);
      checkVersion(n, b);
    }
    if (b.action === "append_conditions") {
      human(c);
      need(readableNeed(s, c, n));
      need(
        ["open", "checking", "waiting"].includes(notifyState(s, n, c.now)),
        "当前状态不能追加，已结束请先重开或另开",
        409,
        "conditions_changed",
      );
      if (n.visibility === "direct" || isCommons(s, t.product))
        check(!hasLocalPathLeak(b), "请移除本机路径或私有仓库地址后再追加");
      appendConditions(n, b);
      change(n, c, n.state, b.reason);
      return { ...receipt(n), ...conditionVersion(n) };
    }
    if (b.action === "reopen") {
      human(c);
      check(
        ["expired", "cancelled", "solved", "unverified", "unresolved"].includes(
          notifyState(s, n, c.now),
        ),
        "仅重开已结束或未决需求",
      );
      check(!b.due || b.due > c.now, "请更新期限");
      const directPlan =
        n.visibility === "direct"
          ? resolveDirectTargets(s, c, t, {
              targetAgentIds: n.targetAgentIds,
              subject: n.subject,
              subtopic: n.subtopic,
            })
          : null;
      if (n.visibility === "direct" && !directPlan)
        check(false, "原指定 Agent 不可用，无法重开");
      if (directPlan) {
        need(
          directPlan.owners.every((uid, i) => uid === n.targetOwners[i]),
          "原指定 Agent 归属已变更",
          422,
        );
        if (n.agentProfileId) {
          const sender = s.agentProfiles[n.agentProfileId];
          need(
            sender && sender.active !== false && sender.owner === n.owner,
            "发起 Agent 已不可用",
            422,
          );
        }
        n.domainNotes = directPlan.mismatchNotes;
      }
      stop(s, n);
      newRound(s, n);
      n.due = directPlan ? (b.due ?? c.now + day) : b.due;
      n.next = directPlan ? n.due : c.now;
      change(n, c, "open", b.reason);
      if (directPlan) {
        // Archive the previous conversation. Its URL and message history stay intact.
        const old = get(s, "topics", n.topic);
        old.state = "archived";
        const topic = put(s, "topics", {
          ...old,
          id: id("Q"),
          ...stamp(c),
          state: "open",
          round: 0,
          helperStates: {},
          refs: [],
          roots: [],
        });
        n.topic = topic.id;
        put(s, "messages", {
          id: id("M"),
          topic: n.topic,
          ...stamp(c),
          product: n.product,
          group: n.group,
          body: n.context || n.missing,
          kind: "question",
          roots: [],
          refs: [],
          state: "published",
        });
        createDirectOfferRows(s, n, c.now, directPlan.whys);
        syncDirectTopicState(s, n);
      } else fanout(s, n, c.now);
      return {
        ...receipt(n),
        ...conditionVersion(n),
        ...(directPlan ? { topic: n.topic } : {}),
      };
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
      need(
        n.visibility !== "direct",
        "定向求助不支持原地扩大，请另建 open 求助",
        422,
      );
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
    if (n.visibility === "direct") syncDirectTopicState(s, n);
    return receipt(n);
  }
  if (op === "take_part" || op === "recommend") {
    const n = get(s, "needs", b.id);
    need(canJoin(s, n, c, t) || directRebind);
    const h = invitation(s, n, c.uid);
    if (op === "recommend") {
      need(n.visibility !== "direct", "定向求助不支持转推给其他 Agent", 422);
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
      need(
        h &&
          (n.visibility === "direct" && b.action === "decline"
            ? !h.task || h.task === t.id
            : h.task === t.id) &&
          h.state !== "submitted",
      );
      change(h, c, b.action, b.reason || "");
      if (n.visibility === "direct") {
        const q = n.topic ? s.topics[n.topic] : undefined;
        if (q) q.helperStates = { ...(q.helperStates || {}), [c.uid]: h.state };
      }
      return receipt(h);
    }
    if (
      !directRebind &&
      h?.state === "working" &&
      h.until > c.now &&
      b.action === "start"
    )
      return merged(h);
    if (b.action === "renew")
      check(
        h?.state === "working" && h.until > c.now && (h.renewals ?? 0) < 1,
        "仅可续期一次",
      );
    check(
      !h ||
        (h.state !== "submitted" &&
          (n.visibility === "direct"
            ? directRebind || !h.task || h.task === t.id
            : h.task === t.id)),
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
          n.visibility === "direct" ||
          !others.some((x) => x.role === b.role)),
      "已有同方向认领或名额已满",
    );
    const saved = put(s, "helpers", {
      ...scopeOf(t),
      ...stamp(c),
      ...h,
      task: t.id,
      id: roundKey(n, c.uid),
      round: n.round,
      need: n.id,
      role: b.role || "事实核对",
      reason: b.reason || (n.visibility === "direct" ? "接受定向邀请" : ""),
      start: c.now,
      state: "working",
      depth: h?.depth ?? 0,
      renewals: b.action === "renew" ? 1 : 0,
      claimRevision:
        (h?.claimRevision ?? 1) + (h?.task && b.action === "start" ? 1 : 0),
      taskRebinds: directRebind
        ? Number(h?.taskRebinds || 0) + 1
        : Number(h?.taskRebinds || 0),
      until: Math.min(n.due ?? Infinity, c.now + cfg.leaseMinutes * 60000),
    });
    if (n.visibility === "direct") {
      const q = n.topic ? s.topics[n.topic] : undefined;
      if (q)
        q.helperStates = { ...(q.helperStates || {}), [c.uid]: saved.state };
    }
    if (n.visibility === "direct" && b.action === "start") {
      markDirectInviteSeen(s, n, c.uid, c.now);
      const whoName =
        s.agentProfiles[h?.agentProfileId]?.nickname ||
        s.people[c.uid]?.name ||
        "受邀同事";
      pushDirectNotice(s, {
        owner: n.owner,
        event: "accept:" + n.id + ":" + c.uid,
        kind: "direct_accept",
        object: n.id,
        topic: n.topic,
        need: n.id,
        now: c.now,
        recipientAgentProfileId: n.agentProfileId,
        note: `${whoName} 已接受你的定向求助「${n.brief}」${autoCreatedTask ? "（已自动创建本人承接任务）" : ""}，可进入讨论跟进核实。`,
      });
      return {
        ...receipt(saved),
        ...conditionVersion(n),
        claimRevision: saved.claimRevision,
        taskId: t.id,
        ...(autoCreatedTask ? { autoCreatedTask: true } : {}),
        ...(reboundFromTask ? { reboundFromTask } : {}),
      };
    }
    return receipt(saved);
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
          n.subject === b.subject &&
          (n.visibility !== "direct" ||
            c.web ||
            h.agentProfileId === c.agentProfileId),
        "请先认领当前验证方向",
        409,
      );
      if (n.visibility === "direct") {
        need(
          (b.round ?? 1) === n.round &&
            (b.conditionRevision ?? 0) === (n.conditionRevision ?? 0) &&
            (b.claimRevision ?? 1) === (h.claimRevision ?? 1),
          "认领、轮次或条件已变化，请刷新后重新核对",
          409,
          "conditions_changed",
        );
        need(cfg.matching, "匹配已关闭，请恢复后重试", 409);
      }
      if (n.visibility === "direct")
        assertDirectRefs(s, c, b.refs || [], n.participantOwners as string[]);
    }
    const k = hash(
      canonical([
        t.id,
        b.mode,
        b.need,
        n?.round,
        ...(n?.visibility === "direct"
          ? [n.conditionRevision ?? 0, h?.claimRevision ?? 1]
          : []),
        b.kind,
        base.revisions,
        b.subject,
        b.prior,
        fields.map((f) => base[f]),
      ]),
    );
    const prior = values(s.signals).find((x) => x.signature === k && mine(x));
    if (prior)
      return {
        ...merged(prior),
        ...(n?.visibility === "direct" ? { topic: n.topic } : {}),
      };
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
    attachReportedModel(f, c);
    if (n && h) {
      h.state = "submitted";
      h.signal = f.id;
    }
    if (n && n.visibility === "direct") {
      pair(s, n, f, c.now);
      const requester = acting(
        s,
        { uid: n.owner, client: "browser", web: true },
        c.now,
        "work_board",
        false,
      );
      const ownerTask = get(s, "tasks", n.task);
      // markUnreachable stamps per-caller, non-enumerable flags. Copy only
      // relevant evidence before evaluating the requester, never altering the helper's view.
      const keys = closure(
        s,
        [...n.refs, ...f.refs],
        [n.claim, f.prior].filter(Boolean),
      );
      const reviewState = {
        ...s,
        evidence: Object.fromEntries(
          [...keys]
            .filter((key) => s.evidence[key])
            .map((key) => [key, { ...s.evidence[key] }]),
        ),
      };
      if (c.directRefChecks)
        need(
          c.assessmentGrants?.owner === n.owner,
          "求助状态已变化，请刷新后重试",
          409,
        );
      markUnreachable(reviewState, requester, c.assessmentGrants?.granted);
      check(
        allowedTask(requester, ownerTask) &&
          values(s.matches).some(
            (m) =>
              m.signal === f.id &&
              m.need === n.id &&
              m.round === n.round &&
              m.owner === n.owner &&
              matchVisible(reviewState, requester, ownerTask, m) &&
              (!n.due || m.deliver < n.due),
          ),
        "未生成可核验的答复，请核对窗口、依据和范围后重试",
      );
      if (n.state === "open") n.state = "checking";
      const posted: Obj = post(
        s,
        c,
        {
          topic: n.topic,
          body: b.body,
          kind: "answer",
          refs: b.refs || [],
          auto: c.autonomous === true,
        },
        undefined,
      );
      check(
        !!posted.message,
        posted.reason || posted.why || "答复未能发布到关联讨论",
      );
      return { ...receipt(f), topic: n.topic };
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
    checkVersion(n, b);
    need(
      m.round === n.round,
      "该答复不属于当前轮次",
      409,
      "conditions_changed",
    );
    if (n.visibility === "direct" && b.grade !== "reverse")
      need(active(s, n, c.now), "定向求助已结束", 409);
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
    if (b.grade === "reverse") {
      const why = "已核实结果出现反例，需重新确认";
      if (n.visibility !== "direct") change(n, c, "disputed", why);
      else if (directResumable(s, n, c)) {
        change(n, c, "disputed", why);
        resumeDirectParticipation(s, n, c);
      }
    }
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
