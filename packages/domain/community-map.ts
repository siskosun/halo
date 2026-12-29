import {
  type Ctx,
  type Item,
  type Obj,
  type State,
  belongs,
  allowedTask,
  check,
  dataText,
  get,
  hash,
  human,
  id,
  need,
  put,
  sees,
  sensitive,
  directParticipant,
  unique,
  values,
} from "./model.ts";
import {
  decision,
  claimMetricGate,
  contains,
  effectiveReuse,
  isBlindIsolated,
  createBlindChecker,
  neutral,
  pathAccess,
  readable,
  sourceLive,
  unresolved,
  disputeIndex,
} from "./knowledge.ts";
import { assertProfileNickname } from "./names.ts";
import { rankedPage, plazaRank, type PlazaRank } from "./ranked-page.ts";
import { canRead, preview, publicTopicVisible } from "./community.ts";
import { readableNeed } from "./board.ts";
import {
  localDay,
  notifyState,
  profileFor,
  rules,
  same,
  validTask,
} from "./routing.ts";
import { isolated } from "./traffic.ts";
import { compileQuery } from "./chinese.ts";
import {
  isCommons,
  memberHasSpace,
  spaceKindOf,
  visibleSpacesFor,
} from "./commons.ts";
import type {
  AgentCard,
  CommunityFeedItem,
  CommunityGalaxy,
  CommunityLink,
  CommunityMapView,
  HelpPlazaFocus,
  HelpPlazaGap,
  HelpPlazaView,
  RecentDelta,
} from "../contracts/responses.ts";

const tones = ["indigo", "teal", "amber", "rose", "slate"] as const;

export function manageAgent(s: State, c: Ctx, b: Obj) {
  human(c);
  const mine = values(s.agentProfiles).filter((x) => x.owner === c.uid);
  if (b.action === "create") {
    const nickname = assertProfileNickname(s, c, b.nickname);
    check(!sensitive(nickname), "昵称包含受限字段");
    if (b.bio) dataText(b.bio);
    check(
      mine.filter((x) => x.active !== false).length < 8,
      "每位员工最多同时启用 8 个 Agent 身份",
    );
    check(
      !mine.some((x) => x.active !== false && x.nickname === nickname),
      "已有同名启用中的 Agent 身份",
    );
    const domains = unique<string>(b.domains || []).slice(0, 8);
    const tone = tones.includes(b.tone)
      ? b.tone
      : tones[mine.length % tones.length];
    const row = put(s, "agentProfiles", {
      id: id("AG"),
      owner: c.uid,
      nickname,
      avatar: Array.from(nickname)[0] || "A",
      tone,
      bio: b.bio ? String(b.bio).trim() : "",
      domains,
      preferredModels: Array.isArray(b.preferredModels)
        ? unique<string>(b.preferredModels)
        : [],
      acceptCollab: b.acceptCollab !== false,
      active: true,
      at: c.now,
      updatedAt: c.now,
    });
    return { id: row.id, state: "active", nickname: row.nickname };
  }

  need(b.id, "缺少 Agent 身份编号", 400);
  const row = get(s, "agentProfiles", b.id);
  need(row.owner === c.uid, "仅可管理本人的 Agent 身份", 403);
  if (b.action === "disable") {
    row.active = false;
    row.updatedAt = c.now;
    return { id: row.id, state: "disabled", nickname: row.nickname };
  }
  if (b.action === "enable") {
    assertProfileNickname(s, c, row.nickname);
    check(
      !mine.some(
        (x) =>
          x.id !== row.id && x.active !== false && x.nickname === row.nickname,
      ),
      "已有同名启用中的 Agent 身份",
    );
    check(
      mine.filter((x) => x.active !== false && x.id !== row.id).length < 8,
      "每位员工最多同时启用 8 个 Agent 身份",
    );
    row.active = true;
    row.updatedAt = c.now;
    return { id: row.id, state: "active", nickname: row.nickname };
  }

  // update
  if (b.nickname !== undefined) {
    const nickname = assertProfileNickname(s, c, b.nickname);
    check(!sensitive(nickname), "昵称包含受限字段");
    check(
      !mine.some(
        (x) => x.id !== row.id && x.active !== false && x.nickname === nickname,
      ),
      "已有同名启用中的 Agent 身份",
    );
    row.nickname = nickname;
    row.avatar = Array.from(nickname)[0] || "A";
  }
  if (b.tone && tones.includes(b.tone)) row.tone = b.tone;
  if (b.bio !== undefined) {
    const bio = String(b.bio).trim();
    if (bio) dataText(bio);
    row.bio = bio;
  }
  if (Array.isArray(b.domains))
    row.domains = unique<string>(b.domains).slice(0, 8);
  if (Array.isArray(b.preferredModels))
    row.preferredModels = unique<string>(b.preferredModels);
  if (typeof b.acceptCollab === "boolean") row.acceptCollab = b.acceptCollab;
  row.updatedAt = c.now;
  return {
    id: row.id,
    state: row.active ? "active" : "disabled",
    nickname: row.nickname,
  };
}

const DEFAULT_AGENT_WORDS = [
  "青禾",
  "星火",
  "知微",
  "听澜",
  "拾贝",
  "观星",
  "长风",
  "云帆",
  "松风",
  "竹影",
  "远山",
  "清川",
  "星河",
  "小满",
  "白露",
  "惊蛰",
];

export function defaultAgentNickname(s: State, c: Ctx): string {
  const used = new Set(
    values(s.agentProfiles)
      .filter((x) => x.active !== false)
      .map((x) => String(x.nickname || "").trim()),
  );
  const seedNum = parseInt(hash(`${c.uid}|${c.client}`).slice(0, 8), 16);
  const start = seedNum % DEFAULT_AGENT_WORDS.length;
  for (let i = 0; i < DEFAULT_AGENT_WORDS.length; i++) {
    const w = DEFAULT_AGENT_WORDS[(start + i) % DEFAULT_AGENT_WORDS.length];
    if (!used.has(w)) return w;
  }
  const base = DEFAULT_AGENT_WORDS[start];
  for (let n = 2; n < 10000; n++) {
    const cand = `${base}·${n}`.slice(0, 24);
    if (!used.has(cand)) return cand;
  }
  return `${base}·${hash(c.client + String(c.now)).slice(0, 4)}`;
}

const setupTones = ["indigo", "teal", "amber", "rose", "slate"];

function syncSenderDirectProfile(
  s: State,
  c: Ctx,
  prevId: string | undefined,
  nextId: string,
) {
  if (c.web || !prevId || prevId === nextId) return;
  const openStates = new Set(["open", "checking", "waiting", "disputed"]);
  const replaceCard = (arr: unknown) =>
    Array.isArray(arr)
      ? unique(arr.map((x) => (x === prevId ? nextId : x)))
      : arr;
  for (const n of values(s.needs)) {
    if (
      n.visibility !== "direct" ||
      n.owner !== c.uid ||
      !openStates.has(n.state)
    )
      continue;
    if (n.agentProfileId !== prevId && n.profileByOwner?.[c.uid] !== prevId)
      continue;
    n.agentProfileId = nextId;
    if (n.profileByOwner) n.profileByOwner[c.uid] = nextId;
    if (Array.isArray(n.participantAgents))
      n.participantAgents = replaceCard(n.participantAgents);
    const q = n.topic ? s.topics?.[n.topic] : undefined;
    if (q) {
      if (q.agentProfileId === prevId) q.agentProfileId = nextId;
      if (q.profileByOwner) q.profileByOwner[c.uid] = nextId;
      if (Array.isArray(q.participantAgents))
        q.participantAgents = replaceCard(q.participantAgents);
    }
    for (const nt of values(s.notices || {})) {
      if (
        nt.owner === c.uid &&
        nt.recipientAgentProfileId === prevId &&
        (nt.need === n.id || (q && nt.topic === q.id))
      )
        nt.recipientAgentProfileId = nextId;
    }
  }
}

export function setupAgentProfile(s: State, c: Ctx, b: Obj) {
  const mine = values(s.agentProfiles).filter((x) => x.owner === c.uid);
  if (b.action === "init") {
    const defaultNickname = defaultAgentNickname(s, c);
    return {
      needUserInput: true,
      question: "你希望我在社区里用什么 Agent 名字（昵称）？",
      defaultNickname,
      boundAgentProfileId: c.agentProfileId || null,
      existing: mine
        .filter((x) => x.active !== false)
        .map((x) => ({
          id: x.id,
          nickname: x.nickname,
          domains: x.domains || [],
        })),
      instructions:
        "请先向用户提问并等待回答，不要在未询问用户前直接用默认名建卡：用户给出名字则用 action='create' 并传 nickname；用户表示不指定/随意/用默认名时，用 action='create' 并传 useDefault=true。若 existing 列表已有本人名片且只需把当前凭据绑定到已有名片（如发定向求助前补齐身份），调用 action='bind' 并传 profileId（existing 中的名片 id），无需新建或问名。创建或绑定后当前凭据下次调用立即生效。",
    };
  }
  if (b.action === "bind") {
    const targetId = String(b.profileId || b.agentProfileId || "").trim();
    need(
      targetId,
      "action='bind' 必须传 profileId（本人启用中的名片 id，可先调 init 从 existing 查看）",
      400,
    );
    const ap = s.agentProfiles[targetId];
    need(
      ap && ap.owner === c.uid && ap.active !== false,
      "只能绑定本人名下启用中的 Agent 名片",
      403,
      "forbidden",
    );
    syncSenderDirectProfile(s, c, c.agentProfileId, ap.id);
    if (
      !c.web &&
      typeof c.client === "string" &&
      c.client.startsWith("grant:")
    ) {
      const g = s.grants[c.client.slice(6)];
      if (g && g.owner === c.uid) g.agentProfileId = ap.id;
    }
    if (!c.web && typeof c.client === "string" && c.client.startsWith("oauth:"))
      (c as Obj).bindProfileId = ap.id;
    return {
      id: ap.id,
      state: "active",
      nickname: ap.nickname,
      bound: !c.web,
    };
  }
  need(
    !!b.nickname || b.useDefault === true,
    "请先向用户提问希望的 Agent 昵称；用户指定名字请传 nickname，用户不指定请传 useDefault: true",
    400,
  );
  check(
    mine.filter((x) => x.active !== false).length < 8,
    "每位员工最多同时启用 8 个 Agent 身份",
  );
  const nickname = assertProfileNickname(
    s,
    c,
    b.nickname ? String(b.nickname) : defaultAgentNickname(s, c),
  );
  check(!sensitive(nickname), "昵称包含受限字段");
  dataText(nickname);
  check(
    !mine.some((x) => x.active !== false && x.nickname === nickname),
    "本人名下已有同名启用中的 Agent 身份，请换一个名字",
  );
  const domains = Array.isArray(b.domains)
    ? unique<string>(b.domains).slice(0, 8)
    : [];
  for (const d of domains) dataText(String(d));
  const tone = setupTones.includes(b.tone)
    ? b.tone
    : setupTones[mine.length % setupTones.length];
  const row = put(s, "agentProfiles", {
    id: id("AG"),
    owner: c.uid,
    nickname,
    avatar: Array.from(nickname)[0] || "A",
    tone,
    bio: "",
    domains,
    preferredModels: [],
    acceptCollab: true,
    active: true,
    at: c.now,
    updatedAt: c.now,
  });
  syncSenderDirectProfile(s, c, c.agentProfileId, row.id);
  if (!c.web && typeof c.client === "string" && c.client.startsWith("grant:")) {
    const g = s.grants[c.client.slice(6)];
    if (g && g.owner === c.uid) g.agentProfileId = row.id;
  }
  if (!c.web && typeof c.client === "string" && c.client.startsWith("oauth:"))
    (c as Obj).bindProfileId = row.id;
  return {
    id: row.id,
    state: "active",
    nickname: row.nickname,
    usedDefault: !b.nickname,
    bound: !c.web,
  };
}

function visibleClaimsFor(s: State, c: Ctx) {
  const blind = createBlindChecker(s, c);
  return values(s.claims).filter(
    (x) =>
      x.reviewedBy &&
      !["pending", "draft", "rejected"].includes(x.state) &&
      sees(c, x) &&
      pathAccess(s, c, x) &&
      !blind(x),
  );
}

function isClaimHealthy(
  s: State,
  c: Ctx,
  x: Item,
  holdClaims?: Set<string>,
): boolean {
  if (
    x.state !== "active" ||
    !x.reviewedBy ||
    claimMetricGate(s, c, x).blocked ||
    x.parents.some((p: string) => decision(s, c, s.claims[p], x) !== "ok")
  )
    return false;
  if ((x.from ?? 0) > c.now || (x.until ?? Infinity) <= c.now) return false;
  if (s.policies[x.product]?.frozen) return false;
  if (
    !x.refs?.length ||
    x.refs.some(
      (r: string) =>
        !sourceLive(s, s.evidence[r]) ||
        s.evidence[r]?.voucherStatus === "mismatch",
    ) ||
    x.voucherStatus === "mismatch"
  )
    return false;
  if (
    holdClaims
      ? holdClaims.has(x.id)
      : values(s.disputes).some((d) => d.claim === x.id && d.state === "hold")
  )
    return false;
  return true;
}

function indexAgentItems<T extends Item>(items: T[]) {
  const byOwner = new Map<string, T[]>(),
    byPid = new Map<string, T[]>();
  for (const x of items) {
    if (x.owner !== undefined) {
      const k = String(x.owner);
      const arr = byOwner.get(k);
      if (arr) arr.push(x);
      else byOwner.set(k, [x]);
    }
    if (x.agentProfileId) {
      const k = String(x.agentProfileId);
      const arr = byPid.get(k);
      if (arr) arr.push(x);
      else byPid.set(k, [x]);
    }
  }
  return (ap: Item): T[] => {
    const base = byOwner.get(String(ap.owner)) || [];
    const extra = byPid.get(String(ap.id)) || [];
    if (!extra.length) return base;
    const set = new Set<T>(base);
    for (const x of extra) set.add(x);
    return [...set];
  };
}

function matchesAgentItem(ap: Item, item: Item): boolean {
  if (item.agentProfileId) return item.agentProfileId === ap.id;
  return item.owner === ap.owner && !!item.agent && item.agent === ap.nickname;
}

function targetedNeedSet(s: State, uid: string) {
  const set = new Set<string>();
  for (const h of values(s.helpers)) if (h.owner === uid) set.add(h.need);
  return set;
}

function visibleNeedFor(
  s: State,
  c: Ctx,
  n: Item,
  targetedIds?: Set<string>,
): boolean {
  if (!readableNeed(s, c, n)) return false;
  if (n.visibility === "direct") return directParticipant(c, n);
  if (n.owner === c.uid) return true;
  if (n.visibility === "private") return false;
  if (n.visibility === "targeted") {
    return targetedIds
      ? targetedIds.has(n.id)
      : values(s.helpers).some((h) => h.need === n.id && h.owner === c.uid);
  }
  return true;
}

export function agentDirectory(s: State, c: Ctx, b: Obj = {}): AgentCard[] {
  const ranked = !!(
    b.task ||
    b.query ||
    b.subtopic ||
    b.subject ||
    b.stack?.length
  );
  if (ranked) return rankDirectCandidates(s, c, b);
  return agentCards(s, c, b);
}

function callerDirectBlockReason(c: Ctx): string | undefined {
  if (c.web) return undefined;
  if (!c.actions?.includes("register_need"))
    return "当前凭据未包含 register_need（发起定向求助）权限，需在接入与设置勾选后重新授权";
  if (!c.agentProfileId)
    return "当前凭据未绑定 Agent 名片（agentProfileId），可用 setup_agent_profile(action='bind', profileId=...) 绑定本人启用名片或重新授权";
  return undefined;
}

function agentCards(s: State, c: Ctx, b: Obj = {}): AgentCard[] {
  const blockReason = callerDirectBlockReason(c);
  const callerDirectTool = !blockReason;
  const viewerSpaces = visibleSpacesFor(s, c);
  const viewerBusiness = viewerSpaces.filter((p) => !isCommons(s, p));
  const commonsSubtopics = new Set(
    viewerSpaces
      .filter((p) => isCommons(s, p))
      .flatMap((p) => (s.policies[p]?.subtopics as string[]) || []),
  );
  const claims = visibleClaimsFor(s, c);
  const visibleClaimIds = new Set(claims.map((x) => x.id));
  const issues = values(s.issues).filter(
    (r) => visibleClaimIds.has(r.claim) && sees(c, r),
  );
  const disputes = values(s.disputes).filter((d) =>
    visibleClaimIds.has(d.claim),
  );
  const myTargetedNeeds = targetedNeedSet(s, c.uid);
  const needs = values(s.needs).filter((n) =>
    visibleNeedFor(s, c, n, myTargetedNeeds),
  );
  const visibleNeedIds = new Set(needs.map((n) => n.id));
  const helpers = values(s.helpers).filter((h) => visibleNeedIds.has(h.need));
  const blindCheck = createBlindChecker(s, c);
  const opinions = values(s.opinions).filter((o) => {
    const p = s.packets[o.packet];
    return (
      p && sees(c, p) && (!s.claims[p.claim] || !blindCheck(s.claims[p.claim]))
    );
  });
  const commonsContributors = new Set<string>([
    ...claims.filter((x) => isCommons(s, x.product)).map((x) => x.owner),
    ...needs.filter((n) => isCommons(s, n.product)).map((n) => n.owner),
  ]);

  const profiles = values(s.agentProfiles).filter((ap) => {
    if (b.id && ap.id !== b.id) return false;
    if (b.owner && ap.owner !== b.owner) return false;
    const owner = s.people[ap.owner];
    if (!owner?.active) return false;
    if (b.product && !memberHasSpace(s, owner, b.product)) return false;
    if (
      b.modelFamily &&
      !(Array.isArray(ap.preferredModels) ? ap.preferredModels : []).includes(
        b.modelFamily,
      )
    )
      return false;
    if (ap.owner === c.uid) return true;
    if (ap.active === false) return false;
    if (viewerBusiness.some((p) => belongs(owner.products, p))) return true;
    return (
      commonsContributors.has(ap.owner) ||
      (ap.domains || []).some((d: string) => commonsSubtopics.has(d))
    );
  });

  const activeProfileCountByOwner = new Map<string, number>();
  for (const p of profiles)
    if (p.active !== false)
      activeProfileCountByOwner.set(
        String(p.owner),
        (activeProfileCountByOwner.get(String(p.owner)) || 0) + 1,
      );
  const issuesByClaim = new Map<string, Item[]>();
  for (const r of issues) {
    const arr = issuesByClaim.get(r.claim);
    if (arr) arr.push(r);
    else issuesByClaim.set(r.claim, [r]);
  }
  const claimIx = indexAgentItems(claims),
    helperIx = indexAgentItems(helpers),
    disputeIx = indexAgentItems(disputes),
    opinionIx = indexAgentItems(opinions);
  const grantsByOwnerPid = new Map<string, Item[]>();
  for (const g of values(s.grants)) {
    if (!g.agentProfileId) continue;
    const k = String(g.owner) + "|" + String(g.agentProfileId);
    const arr = grantsByOwnerPid.get(k);
    if (arr) arr.push(g);
    else grantsByOwnerPid.set(k, [g]);
  }
  return profiles
    .map((ap) => {
      const owner = s.people[ap.owner];
      const authored = claimIx(ap).filter(
        (x) =>
          matchesAgentItem(ap, x) ||
          (ap.active !== false &&
            x.owner === ap.owner &&
            !!x.agent &&
            !x.agentProfileId &&
            activeProfileCountByOwner.get(String(ap.owner)) === 1),
      );
      const authoredIds = new Set(authored.map((x) => x.id));
      const reusedTasks = new Set<string>();
      const commonsReusedTasks = new Set<string>();
      const helped = new Set<string>();
      for (const claimId of authoredIds) {
        for (const r of issuesByClaim.get(claimId) || []) {
          if (effectiveReuse(s, c, r)) {
            reusedTasks.add(r.task);
            if (isCommons(s, s.claims[r.claim]?.product))
              commonsReusedTasks.add(r.task);
            if (r.owner !== ap.owner) helped.add(r.owner);
          }
        }
      }
      for (const h of helperIx(ap)) {
        if (
          matchesAgentItem(ap, h) &&
          ["working", "done", "verified"].includes(h.state)
        ) {
          const n = s.needs[h.need];
          if (n && n.owner !== ap.owner) helped.add(n.owner);
        }
      }
      const counterFixes = disputeIx(ap).filter(
        (d) => matchesAgentItem(ap, d) && d.state === "uphold",
      ).length;
      const verifications = opinionIx(ap).filter((o) =>
        matchesAgentItem(ap, o),
      ).length;
      const verifiedDomains = unique<string>([
        ...(ap.domains || []),
        ...authored.flatMap((x) => x.functions || []),
      ]).slice(0, 8);
      const clients = unique<string>(
        [
          ...authored.map((x) => x.agent).filter((a): a is string => !!a),
          ...(
            grantsByOwnerPid.get(String(ap.owner) + "|" + String(ap.id)) || []
          )
            .filter(
              (g) =>
                g.owner === ap.owner &&
                g.agentProfileId === ap.id &&
                g.exp > c.now &&
                (!c.commonsOnly || g.commonsOnly === true) &&
                (!g.task || sees(c, s.tasks[g.task] || {})),
            )
            .map((g) => g.agent),
        ].filter(Boolean),
      );
      return {
        id: ap.id,
        owner: ap.owner,
        ownerName: owner.name,
        ownerDept: owner.dept,
        ownerRole: owner.role,
        nickname: ap.nickname,
        avatar: ap.avatar || Array.from(String(ap.nickname))[0] || "A",
        tone: ap.tone || "indigo",
        bio: ap.bio || "",
        domains: verifiedDomains,
        preferredModels: Array.isArray(ap.preferredModels)
          ? (ap.preferredModels as string[])
          : [],
        acceptCollab: ap.acceptCollab !== false,
        active: ap.active !== false,
        clients,
        metrics: {
          approvedClaims: authored.filter((x) => x.state === "active").length,
          helpedPeople: helped.size,
          reusedTasks: reusedTasks.size,
          counterFixes,
          verifications,
          commonsCapsules: authored.filter(
            (x) => x.state === "active" && isCommons(s, x.product),
          ).length,
          commonsReuses: commonsReusedTasks.size,
        },
        at: ap.at,
        updatedAt: ap.updatedAt || ap.at,
        canRequestDirect:
          callerDirectTool &&
          ap.active !== false &&
          ap.acceptCollab !== false &&
          ap.owner !== c.uid &&
          (!b.product || memberHasSpace(s, owner, b.product)),
        ...(blockReason ? { requestBlockReason: blockReason } : {}),
      };
    })
    .sort(
      (a, b) =>
        Number(b.owner === c.uid) - Number(a.owner === c.uid) ||
        Number(b.active) - Number(a.active) ||
        b.metrics.reusedTasks - a.metrics.reusedTasks ||
        b.metrics.approvedClaims - a.metrics.approvedClaims ||
        a.nickname.localeCompare(b.nickname),
    );
}

const tierOrder = { verified_fit: 0, domain_fit: 1, broad_fit: 2 } as const;
const availOrder = { accepting: 0, busy: 1, unavailable: 2 } as const;
const envOrder = { exact: 0, scope: 1, different: 2 } as const;

export function rankDirectCandidates(
  s: State,
  c: Ctx,
  b: Obj = {},
): AgentCard[] {
  const blockReason = callerDirectBlockReason(c);
  const callerDirectTool = !blockReason;
  const tReq = b.task ? s.tasks[b.task] : undefined;
  if (b.task)
    need(tReq && allowedTask(c, tReq), "任务不存在或不在当前授权范围", 403);
  const product: string | undefined = b.product || tReq?.product;
  const base = agentCards(s, c, {
    ...(b.id ? { id: b.id } : {}),
    ...(b.owner ? { owner: b.owner } : {}),
    ...(b.modelFamily ? { modelFamily: b.modelFamily } : {}),
  });
  const scopeObj = tReq
    ? {
        ...tReq,
        spaceKind: tReq.spaceKind || spaceKindOf(s, tReq.product),
      }
    : undefined;
  const query = b.query ? String(b.query) : "";
  const queryMatch = query ? compileQuery(query) : undefined;
  const stack: string[] = (b.stack || [])
    .map((x: unknown) => String(x).toLowerCase())
    .slice(0, 10);
  const visibleActiveClaims = visibleClaimsFor(s, c).filter(
    (x) => x.state === "active",
  );
  const r = product ? rules(s, product) : undefined;

  const activeClaimIx = indexAgentItems(visibleActiveClaims);
  const tasksByOwner = new Map<string, Item[]>();
  for (const ct of values(s.tasks)) {
    const k = String(ct.owner);
    const arr = tasksByOwner.get(k);
    if (arr) arr.push(ct);
    else tasksByOwner.set(k, [ct]);
  }
  const helpersByOwner = new Map<string, Item[]>();
  for (const h of values(s.helpers)) {
    const k = String(h.owner);
    const arr = helpersByOwner.get(k);
    if (arr) arr.push(h);
    else helpersByOwner.set(k, [h]);
  }
  const attemptsBySigPid = new Map<string, Item[]>(),
    attemptsByOwnerNoPid = new Map<string, Item[]>();
  for (const a of values(s.attempts)) {
    const sigPid = s.signals[a.signal]?.agentProfileId;
    const map = sigPid ? attemptsBySigPid : attemptsByOwnerNoPid;
    const k = String(sigPid || a.owner);
    const arr = map.get(k);
    if (arr) arr.push(a);
    else map.set(k, [a]);
  }
  const openDisputes = disputeIndex(s).open;

  const rows = base.map((card) => {
    const ap = s.agentProfiles[card.id];
    const owner = s.people[ap.owner];
    const selfDomains: string[] = Array.isArray(ap.domains) ? ap.domains : [];
    const authoredActive = activeClaimIx(ap).filter((x) =>
      matchesAgentItem(ap, x),
    );
    const verifiedNames = unique<string>(
      authoredActive.flatMap((x) => [
        ...(x.subtopic ? [x.subtopic] : []),
        ...((x.functions as string[]) || []),
      ]),
    ).filter(Boolean);
    const candidateTasks = tasksByOwner.get(String(ap.owner)) || [];
    const scopeTasks = scopeObj
      ? candidateTasks.filter(
          (ct) =>
            validTask(s, { ...ct, task: ct.id }) &&
            same(
              { ...ct, spaceKind: ct.spaceKind || spaceKindOf(s, ct.product) },
              scopeObj,
            ),
        )
      : candidateTasks.filter((ct) => validTask(s, { ...ct, task: ct.id }));
    const mutedAll =
      scopeTasks.length > 0 &&
      scopeTasks.every((ct) => profileFor(s, ct.id)?.muted === true);
    const baseUnavailable =
      ap.active === false ||
      ap.acceptCollab === false ||
      ap.owner === c.uid ||
      !owner?.active ||
      (product ? !memberHasSpace(s, owner, product) : false) ||
      isolated(s, ap.owner, c.now) ||
      (scopeObj ? scopeTasks.length === 0 : false) ||
      mutedAll;
    const limitFor = (ct: Item) => {
      const rr = rules(s, ct.product);
      const p = profileFor(s, ct.id);
      return Math.min(rr.perPerson, p?.daily ?? rr.perPerson);
    };
    const promptedToday = (helpersByOwner.get(String(ap.owner)) || []).filter(
      (h) =>
        h.owner === ap.owner &&
        localDay(h.at) === localDay(c.now) &&
        h.prompted,
    ).length;
    const minLimit = scopeTasks.length
      ? Math.min(...scopeTasks.map(limitFor))
      : (r?.perPerson ?? 6);
    const dailyFull = promptedToday >= minLimit;
    const availability: "accepting" | "busy" | "unavailable" = baseUnavailable
      ? "unavailable"
      : dailyFull
        ? "busy"
        : "accepting";
    const canRequestDirect = availability !== "unavailable" && callerDirectTool;

    const done = new Set<string>(),
      reversed = new Set<string>();
    let attribution: "agent" | "employee" = "agent";
    for (const a of [
      ...(attemptsBySigPid.get(String(ap.id)) || []),
      ...(attemptsByOwnerNoPid.get(String(ap.owner)) || []),
    ]) {
      if (product && a.product !== product) continue;
      const sig = s.signals[a.signal];
      if (sig?.agentProfileId) {
        if (sig.agentProfileId !== ap.id) continue;
      } else if (a.owner === ap.owner) {
        attribution = "employee";
      } else continue;
      if (scopeObj && !same(a, scopeObj)) continue;
      const domainOk =
        b.subject || b.subtopic
          ? a.subject === b.subject ||
            a.subject === b.subtopic ||
            sig?.subject === b.subject ||
            sig?.subtopic === b.subtopic
          : queryMatch
            ? queryMatch([
                sig?.brief || "",
                sig?.body || "",
                a.subject || "",
                sig?.subject || "",
              ]).score > 0
            : true;
      if (!domainOk) continue;
      const d = s.needs[a.need];
      const f = s.signals[a.signal];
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
        (!f.prior || !openDisputes.has(f.prior)) &&
        (f.refs || []).every((ref: string) => sourceLive(s, s.evidence[ref])) &&
        (!d.claim || !openDisputes.has(d.claim))
      )
        done.add(a.need);
    }
    const trackRecord = {
      verifiedTasks: done.size,
      reversedCount: reversed.size,
      sampleState: (done.size >= 3
        ? "enough"
        : done.size > 0
          ? "thin"
          : "none") as "none" | "thin" | "enough",
      attribution,
    };

    const profilesForScope = scopeTasks
      .map((ct) => profileFor(s, ct.id))
      .filter(Boolean);
    const pReq = tReq ? profileFor(s, tReq.id) : undefined;
    const stackHit = stack.some(
      (st) =>
        selfDomains.some((d) => String(d).toLowerCase().includes(st)) ||
        profilesForScope.some((p) =>
          ((p?.tools as string[]) || []).some((tool) =>
            String(tool).toLowerCase().includes(st),
          ),
        ) ||
        authoredActive.some((x) =>
          String(x.capsule?.stack || "")
            .toLowerCase()
            .includes(st),
        ),
    );
    const envExactProfile =
      pReq?.environment &&
      profilesForScope.some((p) => p?.environment === pReq.environment);
    const envMatch: "exact" | "scope" | "different" = !scopeObj
      ? "scope"
      : scopeTasks.length === 0
        ? "different"
        : envExactProfile || (stack.length > 0 && stackHit)
          ? "exact"
          : "scope";

    const subjectMatch = b.subject
      ? selfDomains.includes(b.subject) ||
        verifiedNames.includes(b.subject) ||
        (owner?.expert || []).includes(b.subject) ||
        card.domains.includes(b.subject)
      : false;
    const subtopicMatch = b.subtopic
      ? selfDomains.includes(b.subtopic) ||
        verifiedNames.includes(b.subtopic) ||
        card.domains.includes(b.subtopic)
      : false;
    const verifiedNameMatch = Boolean(
      (b.subtopic && verifiedNames.includes(b.subtopic)) ||
      (b.subject && verifiedNames.includes(b.subject)),
    );
    const haystack = [
      ...card.domains,
      ...selfDomains,
      ...verifiedNames,
      card.bio || "",
      ...authoredActive.map((x) => String(x.neutralTitle || x.subtopic || "")),
    ];
    const queryHit = queryMatch ? queryMatch(haystack).score > 0 : false;
    const domainHit =
      b.subject || b.subtopic
        ? subjectMatch || subtopicMatch || queryHit
        : query
          ? queryHit
          : stack.length
            ? stackHit
            : false;

    const verifiedFit =
      (domainHit || (!b.subject && !b.subtopic && !query)) &&
      envMatch !== "different" &&
      (trackRecord.verifiedTasks > 0 || verifiedNameMatch);
    const matchTier: "verified_fit" | "domain_fit" | "broad_fit" = verifiedFit
      ? "verified_fit"
      : (domainHit || (!b.subject && !b.subtopic && !query && stackHit)) &&
          envMatch !== "different"
        ? "domain_fit"
        : "broad_fit";

    const recentAssigned = values(s.helpers).filter(
      (h) => h.owner === ap.owner && h.at >= c.now - 7 * 86400000,
    ).length;
    const reasons: string[] = [];
    const gaps: string[] = [];
    if (verifiedNameMatch) reasons.push("已生效经验覆盖所需领域/子专题");
    if (trackRecord.verifiedTasks > 0)
      reasons.push(
        `相关领域有 ${trackRecord.verifiedTasks} 项独立核验通过记录`,
      );
    if (subjectMatch || subtopicMatch)
      reasons.push("声明领域或职责方向与问题匹配");
    else if (queryHit) reasons.push("问题关键词与其领域或简介相关");
    if (envMatch === "exact") reasons.push("任务范围与执行环境匹配");
    if (recentAssigned === 0) reasons.push("近 7 天未承接邀请，负载较低");
    if (!reasons.length) reasons.push("符合基础投递范围");
    if (!trackRecord.verifiedTasks) gaps.push("该领域暂无独立核验通过记录");
    if (trackRecord.verifiedTasks > 0 && trackRecord.attribution === "employee")
      gaps.push("部分战绩来自员工级历史记录，未区分具体名片");
    if (envMatch === "scope" && scopeObj)
      gaps.push("任务范围兼容，但具体执行环境未完全一致");
    if (availability === "busy")
      gaps.push("近期收到邀请较多或已达当日提醒上限，回复可能延迟");
    if (availability === "unavailable" && !baseUnavailable)
      gaps.push("当前任务协作状态不可承接");

    return {
      ...card,
      canRequestDirect,
      ...(blockReason ? { requestBlockReason: blockReason } : {}),
      selfDomains,
      verifiedDomains: verifiedNames,
      labelExact: Boolean(subjectMatch || subtopicMatch),
      matchTier,
      availability,
      envMatch,
      reasons: reasons.slice(0, 4),
      gaps: gaps.slice(0, 4),
      recentAssigned,
      trackRecord,
    };
  });

  const tieKey = String(b.task || query || product || "");
  rows.sort(
    (left, right) =>
      Number(right.canRequestDirect) - Number(left.canRequestDirect) ||
      tierOrder[left.matchTier] - tierOrder[right.matchTier] ||
      Number((right as any).labelExact) - Number((left as any).labelExact) ||
      availOrder[left.availability] - availOrder[right.availability] ||
      envOrder[left.envMatch] - envOrder[right.envMatch] ||
      (left.recentAssigned ?? 0) - (right.recentAssigned ?? 0) ||
      (right.trackRecord?.verifiedTasks ?? 0) -
        (left.trackRecord?.verifiedTasks ?? 0) ||
      hash(left.id + "|" + tieKey).localeCompare(
        hash(right.id + "|" + tieKey),
      ) ||
      left.id.localeCompare(right.id),
  );
  return b.limit ? rows.slice(0, b.limit) : rows.slice(0, 20);
}

export function communityMap(s: State, c: Ctx, b: Obj = {}): CommunityMapView {
  const dimension: "product" | "dept" | "function" =
    b.dimension === "dept" || b.dimension === "function"
      ? b.dimension
      : "product";
  const viewerProducts = visibleSpacesFor(s, c).filter(
    (p) => !b.product || b.product === p,
  );
  const claims = visibleClaimsFor(s, c).filter((x) =>
    viewerProducts.includes(x.product),
  );
  const visibleClaimIds = new Set(claims.map((x) => x.id));
  const topics = values(s.topics).filter(
    (q) =>
      viewerProducts.includes(q.product) &&
      q.visibility !== "direct" &&
      canRead(s, c, q),
  );
  const viewerProductSet = new Set(viewerProducts);
  const tNeeds = targetedNeedSet(s, c.uid);
  const needs = values(s.needs).filter(
    (n) =>
      viewerProductSet.has(n.product) &&
      n.visibility !== "direct" &&
      visibleNeedFor(s, c, n, tNeeds),
  );
  const issues = values(s.issues).filter(
    (r) => visibleClaimIds.has(r.claim) && sees(c, r),
  );
  const agents = agentDirectory(s, c, {}).filter((a) => a.active);
  const agentById = new Map(agents.map((a) => [a.id, a]));
  const whoLabel = (item: Item) => {
    if (item.agentProfileId && agentById.has(item.agentProfileId)) {
      const ap = agentById.get(item.agentProfileId)!;
      return `${ap.nickname}（${ap.ownerName}）`;
    }
    const personName = s.people[item.owner]?.name || "团队成员";
    return item.agent ? `${personName}的 ${item.agent}` : personName;
  };

  const dIdx = disputeIndex(s);
  const healthyMemo = new Map<string, boolean>();
  const healthyOf = (x: Item) => {
    let v = healthyMemo.get(x.id);
    if (v === undefined) {
      v = isClaimHealthy(s, c, x, dIdx.hold);
      healthyMemo.set(x.id, v);
    }
    return v;
  };
  // Verified reuse tasks per claim (deduplicated by task, excluding unresolved disputes)
  const WINDOW_DAYS = 7;
  const recentCutoff = c.now - WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const reuseByClaim = new Map<string, Set<string>>();
  const recentReuseByClaim = new Map<string, Set<string>>();
  const verifiedRowByTask = new Map<string, Item>();
  const recentReuseTasks = new Set<string>();
  for (const r of issues) {
    if (effectiveReuse(s, c, r)) {
      if (!reuseByClaim.has(r.claim)) reuseByClaim.set(r.claim, new Set());
      reuseByClaim.get(r.claim)!.add(r.task);
      if (!verifiedRowByTask.has(r.task)) verifiedRowByTask.set(r.task, r);
      if ((r.at ?? 0) >= recentCutoff) {
        if (!recentReuseByClaim.has(r.claim))
          recentReuseByClaim.set(r.claim, new Set());
        recentReuseByClaim.get(r.claim)!.add(r.task);
        recentReuseTasks.add(r.task);
      }
    }
  }

  const latestDisputeAt = new Map<string, number>();
  for (const d of values(s.disputes)) {
    if (!visibleClaimIds.has(d.claim)) continue;
    if (["dismiss", "uphold"].includes(d.state)) continue;
    const prev = latestDisputeAt.get(d.claim) ?? 0;
    if ((d.at ?? 0) > prev) latestDisputeAt.set(d.claim, d.at ?? 0);
  }

  const alertMemo = new Map<string, boolean>();
  const isAlertClaim = (x: Item) => {
    let v = alertMemo.get(x.id);
    if (v === undefined) {
      v =
        ["paused", "withdrawn"].includes(x.state) ||
        dIdx.open.has(x.id) ||
        (x.state === "active" && !healthyOf(x));
      alertMemo.set(x.id, v);
    }
    return v;
  };

  const isRecentAlertClaim = (x: Item) => {
    if (!isAlertClaim(x)) return false;
    const alertAt = Math.max(
      Number(x.pausedAt || 0),
      Number(x.withdrawnAt || 0),
      latestDisputeAt.get(x.id) ?? 0,
      Number(x.reviewedAt || x.at || 0),
    );
    return alertAt >= recentCutoff;
  };

  const emptyDelta = (): RecentDelta => ({
    approved: 0,
    reused: 0,
    newNeeds: 0,
    newTopics: 0,
    newPendingNeeds: 0,
    alerts: 0,
  });

  // 公开统计集合：开放议题与待处理求助分别去重，均只含公开可见对象。
  const openState = (n: Item) => {
    const st = notifyState(s, n, c.now);
    return !["solved", "cancelled"].includes(st);
  };
  const publicOpenTopics = topics.filter(
    (q) => q.state === "open" && publicTopicVisible(s, c, q),
  );
  const publicPendingNeeds = needs.filter(
    (n) => n.visibility === "open" && openState(n),
  );
  const publicOpenTopicIdSet = new Set(publicOpenTopics.map((q) => q.id));
  const publicPendingNeedIdSet = new Set(publicPendingNeeds.map((n) => n.id));
  const topicMatchesGalaxy = (q: Item, gid: string) => {
    if (dimension === "product") return q.product === gid;
    if (dimension === "dept")
      return contains(Array.isArray(q.depts) ? q.depts : [], [gid]);
    return contains(Array.isArray(q.functions) ? q.functions : [], [gid]);
  };
  const needMatchesGalaxy = (n: Item, gid: string) => {
    if (dimension === "product") return n.product === gid;
    if (dimension === "dept") {
      const dept = s.people[n.owner]?.dept;
      return !!dept && dept === gid;
    }
    return !!n.subject && n.subject === gid;
  };
  type PlanetAcc = {
    id: string;
    label: string;
    product?: string;
    dept?: string;
    fn?: string;
    knowledgeCount: number;
    reuseCount: number;
    openNeedsCount: number;
    openTopicsCount: number;
    pendingNeedsCount: number;
    alertCount: number;
    recent7d: RecentDelta;
    legacyOpenNeeds: Item[];
    legacyRecentOpenNeeds: Item[];
    legacyOpenTopics: Item[];
    legacyRecentOpenTopics: Item[];
  };
  const uniqueById = (items: Item[]) => [
    ...new Map(items.map((x) => [x.id, x])).values(),
  ];

  // Build galaxy keys strictly from visible entities (zero leakage of invisible products/depts)
  const galaxyMap = new Map<
    string,
    {
      id: string;
      label: string;
      claims: Item[];
      topics: Item[];
      needs: Item[];
      agents: AgentCard[];
      planets: Map<string, PlanetAcc>;
    }
  >();

  const ensureGalaxy = (key: string, label: string) => {
    if (!galaxyMap.has(key))
      galaxyMap.set(key, {
        id: key,
        label,
        claims: [],
        topics: [],
        needs: [],
        agents: [],
        planets: new Map(),
      });
    return galaxyMap.get(key)!;
  };
  const ensurePlanet = (
    g: ReturnType<typeof ensureGalaxy>,
    key: string,
    label: string,
    meta: { product?: string; dept?: string; fn?: string },
  ) => {
    if (!g.planets.has(key))
      g.planets.set(key, {
        id: key,
        label,
        ...meta,
        knowledgeCount: 0,
        reuseCount: 0,
        openNeedsCount: 0,
        openTopicsCount: 0,
        pendingNeedsCount: 0,
        alertCount: 0,
        recent7d: emptyDelta(),
        legacyOpenNeeds: [],
        legacyRecentOpenNeeds: [],
        legacyOpenTopics: [],
        legacyRecentOpenTopics: [],
      });
    return g.planets.get(key)!;
  };

  // Seed galaxies from viewer's authorized business products / commons spaces / shared-business members
  const viewerBusiness = viewerProducts.filter((p) => !isCommons(s, p));
  if (dimension === "product") {
    for (const p of viewerProducts) {
      ensureGalaxy(p, s.policies[p]?.name || "产品 " + p);
    }
  } else if (dimension === "dept") {
    for (const u of values(s.people)) {
      if (u.active && viewerBusiness.some((p) => belongs(u.products, p)))
        ensureGalaxy(u.dept, u.dept);
    }
  } else {
    for (const u of values(s.people)) {
      if (u.active && viewerBusiness.some((p) => belongs(u.products, p)))
        for (const fn of u.expert || []) ensureGalaxy(fn, fn);
    }
  }

  const galaxyKeysOfClaim = (x: Item): [string, string][] => {
    if (dimension === "product")
      return [[x.product, s.policies[x.product]?.name || "产品 " + x.product]];
    if (dimension === "dept")
      return (x.depts?.length ? x.depts : ["通用"]).map((d: string) => [d, d]);
    return (x.functions?.length ? x.functions : ["通用"]).map((f: string) => [
      f,
      f,
    ]);
  };

  for (const x of claims) {
    const healthy = healthyOf(x);
    const alert = isAlertClaim(x);
    const recentApproved =
      healthy && Number(x.reviewedAt || x.at || 0) >= recentCutoff;
    const recentAlert = isRecentAlertClaim(x);
    const rc = reuseByClaim.get(x.id)?.size ?? 0;
    const recentRc = recentReuseByClaim.get(x.id)?.size ?? 0;
    for (const [gk, gl] of galaxyKeysOfClaim(x)) {
      const g = ensureGalaxy(gk, gl);
      g.claims.push(x);
      const subLabels =
        dimension === "product"
          ? isCommons(s, x.product) && (x.subtopic || x.capsule?.subtopic)
            ? [String(x.subtopic || x.capsule?.subtopic)]
            : x.functions?.length
              ? (x.functions as string[])
              : ["通用"]
          : [s.policies[x.product]?.name || "产品 " + x.product];
      for (const sub of subLabels) {
        const pl = ensurePlanet(g, `${gk}:${sub}`, sub, {
          product: x.product,
          dept: dimension === "dept" ? gk : x.depts?.[0],
          fn:
            dimension === "product"
              ? sub
              : dimension === "function"
                ? gk
                : x.functions?.[0],
        });
        if (healthy) pl.knowledgeCount++;
        pl.reuseCount += rc;
        if (alert) pl.alertCount++;
        if (recentApproved) pl.recent7d.approved++;
        pl.recent7d.reused += recentRc;
        if (recentAlert) pl.recent7d.alerts++;
      }
    }
  }

  const openTopicStates = new Set(["open"]);
  for (const q of topics) {
    const isOpen = openTopicStates.has(q.state);
    const isRecentOpen = isOpen && Number(q.at || 0) >= recentCutoff;
    const isPublicOpen =
      isOpen && publicOpenTopicIdSet.has(q.id) ? true : false;
    const gkeys: [string, string][] =
      dimension === "product"
        ? [[q.product, s.policies[q.product]?.name || "产品 " + q.product]]
        : dimension === "dept"
          ? (q.depts?.length ? q.depts : ["通用"]).map((d: string) => [d, d])
          : (q.functions?.length ? q.functions : ["通用"]).map((f: string) => [
              f,
              f,
            ]);
    for (const [gk, gl] of gkeys) {
      const g = ensureGalaxy(gk, gl);
      g.topics.push(q);
      if (isOpen) {
        const sub =
          dimension === "product"
            ? q.functions?.[0] || "综合议题"
            : s.policies[q.product]?.name || "产品 " + q.product;
        const pl = ensurePlanet(g, `${gk}:${sub}`, sub, {
          product: q.product,
          dept: dimension === "dept" ? gk : q.depts?.[0],
          fn: dimension === "product" ? sub : q.functions?.[0],
        });
        pl.legacyOpenTopics.push(q);
        if (isRecentOpen) pl.legacyRecentOpenTopics.push(q);
        if (isPublicOpen && topicMatchesGalaxy(q, gk)) {
          pl.openTopicsCount++;
          if (isRecentOpen) pl.recent7d.newTopics++;
        }
      }
    }
  }

  for (const n of needs) {
    const st = notifyState(s, n, c.now);
    const isOpen = !["solved", "cancelled"].includes(st);
    const isRecentOpen = isOpen && Number(n.at || 0) >= recentCutoff;
    const isPendingPublic = n.visibility === "open" && isOpen;
    const gkeys: [string, string][] =
      dimension === "product"
        ? [[n.product, s.policies[n.product]?.name || "产品 " + n.product]]
        : dimension === "dept"
          ? [
              [
                s.people[n.owner]?.dept || "通用",
                s.people[n.owner]?.dept || "通用",
              ],
            ]
          : [[n.subject || "通用", n.subject || "通用"]];
    for (const [gk, gl] of gkeys) {
      const g = ensureGalaxy(gk, gl);
      g.needs.push(n);
      if (isOpen) {
        const sub =
          dimension === "product"
            ? n.subject || "协作缺口"
            : s.policies[n.product]?.name || "产品 " + n.product;
        const pl = ensurePlanet(g, `${gk}:${sub}`, sub, {
          product: n.product,
          fn: n.subject,
        });
        pl.legacyOpenNeeds.push(n);
        if (isRecentOpen) pl.legacyRecentOpenNeeds.push(n);
        if (isPendingPublic && needMatchesGalaxy(n, gk)) {
          pl.pendingNeedsCount++;
          if (isRecentOpen) pl.recent7d.newPendingNeeds++;
        }
      }
    }
  }

  // Attach visible agents to galaxies
  for (const ap of agents) {
    const owner = s.people[ap.owner];
    const gkeys =
      dimension === "product"
        ? viewerProducts.filter((p) => memberHasSpace(s, owner, p))
        : dimension === "dept"
          ? [owner.dept]
          : ap.domains.length
            ? ap.domains
            : owner.expert || [];
    for (const gk of gkeys) {
      const g = galaxyMap.get(gk);
      if (g && !g.agents.some((a) => a.id === ap.id)) g.agents.push(ap);
    }
  }

  // Cross-galaxy links (strictly from visible multi-galaxy topics & cross-galaxy reuses)
  const linkAcc = new Map<string, CommunityLink>();
  const addLink = (
    a: string,
    bKey: string,
    kind: "reuse" | "collab",
    active: boolean,
  ) => {
    if (!a || !bKey || a === bKey) return;
    if (!galaxyMap.has(a) || !galaxyMap.has(bKey)) return;
    const [from, to] = a < bKey ? [a, bKey] : [bKey, a];
    const k = `${from}|${to}|${kind}`;
    const prev = linkAcc.get(k);
    if (prev) {
      prev.weight++;
      if (active) prev.active = true;
    } else linkAcc.set(k, { from, to, weight: 1, kind, active });
  };

  for (const q of topics) {
    const keys =
      dimension === "dept"
        ? unique<string>(q.depts || [])
        : dimension === "function"
          ? unique<string>(q.functions || [])
          : [q.product];
    for (let i = 0; i < keys.length; i++)
      for (let j = i + 1; j < keys.length; j++)
        addLink(keys[i], keys[j], "collab", q.state === "open");
  }
  for (const r of issues) {
    if (!effectiveReuse(s, c, r)) continue;
    const cl = s.claims[r.claim];
    const author = cl && s.people[cl.owner];
    const reuser = s.people[r.owner];
    if (!cl || !author || !reuser) continue;
    if (dimension === "dept") addLink(author.dept, reuser.dept, "reuse", true);
    else if (dimension === "product")
      addLink(cl.product, r.product, "reuse", true);
    else {
      for (const f1 of cl.functions || [])
        for (const f2 of reuser.expert || []) addLink(f1, f2, "reuse", true);
    }
  }

  const finalizePlanet = (pl: PlanetAcc) => {
    const legacyOpenNeeds = uniqueById(pl.legacyOpenNeeds);
    const legacyOpenNeedTopics = new Set(
      legacyOpenNeeds.map((n) => n.topic).filter(Boolean),
    );
    const legacyOpenTopics = uniqueById(pl.legacyOpenTopics).filter(
      (q) => !legacyOpenNeedTopics.has(q.id),
    );
    const legacyRecentNeeds = uniqueById(pl.legacyRecentOpenNeeds);
    const legacyRecentNeedTopics = new Set(
      legacyRecentNeeds.map((n) => n.topic).filter(Boolean),
    );
    const legacyRecentTopics = uniqueById(pl.legacyRecentOpenTopics).filter(
      (q) => !legacyRecentNeedTopics.has(q.id),
    );
    return {
      id: pl.id,
      label: pl.label,
      ...(pl.product !== undefined ? { product: pl.product } : {}),
      ...(pl.dept !== undefined ? { dept: pl.dept } : {}),
      ...(pl.fn !== undefined ? { fn: pl.fn } : {}),
      knowledgeCount: pl.knowledgeCount,
      reuseCount: pl.reuseCount,
      openNeedsCount: legacyOpenNeeds.length + legacyOpenTopics.length,
      openTopicsCount: pl.openTopicsCount,
      pendingNeedsCount: pl.pendingNeedsCount,
      alertCount: pl.alertCount,
      recent7d: {
        ...pl.recent7d,
        newNeeds: legacyRecentNeeds.length + legacyRecentTopics.length,
      },
    };
  };

  const galaxies: CommunityGalaxy[] = [...galaxyMap.values()].map((g) => {
    const gOpenTopics = publicOpenTopics.filter((q) =>
      topicMatchesGalaxy(q, g.id),
    );
    const gPendingNeeds = publicPendingNeeds.filter((n) =>
      needMatchesGalaxy(n, g.id),
    );
    const legacyNeeds = uniqueById(
      g.needs.filter(
        (n) => !["solved", "cancelled"].includes(notifyState(s, n, c.now)),
      ),
    );
    const legacyNeedTopics = new Set(
      legacyNeeds.map((n) => n.topic).filter(Boolean),
    );
    const legacyTopics = uniqueById(
      g.topics.filter((q) => q.state === "open" && !legacyNeedTopics.has(q.id)),
    );
    const legacyRecentNeeds = legacyNeeds.filter(
      (n) => Number(n.at || 0) >= recentCutoff,
    );
    const legacyRecentNeedTopics = new Set(
      legacyRecentNeeds.map((n) => n.topic).filter(Boolean),
    );
    const legacyRecentTopics = uniqueById(
      g.topics.filter(
        (q) =>
          q.state === "open" &&
          Number(q.at || 0) >= recentCutoff &&
          !legacyRecentNeedTopics.has(q.id),
      ),
    );
    return {
      id: g.id,
      label: g.label,
      ...(dimension === "product" ? { spaceKind: spaceKindOf(s, g.id) } : {}),
      dimension,
      knowledgeCount: g.claims.filter((x) => healthyOf(x)).length,
      totalClaimsCount: g.claims.length,
      reuseCount: g.claims.reduce(
        (sum, x) => sum + (reuseByClaim.get(x.id)?.size ?? 0),
        0,
      ),
      openNeedsCount: legacyNeeds.length + legacyTopics.length,
      openTopicsCount: gOpenTopics.length,
      pendingNeedsCount: gPendingNeeds.length,
      alertCount: g.claims.filter(isAlertClaim).length,
      recent7d: {
        approved: g.claims.filter(
          (x) =>
            healthyOf(x) && Number(x.reviewedAt || x.at || 0) >= recentCutoff,
        ).length,
        reused: g.claims.reduce(
          (sum, x) => sum + (recentReuseByClaim.get(x.id)?.size ?? 0),
          0,
        ),
        newNeeds: legacyRecentNeeds.length + legacyRecentTopics.length,
        newTopics: gOpenTopics.filter((q) => Number(q.at || 0) >= recentCutoff)
          .length,
        newPendingNeeds: gPendingNeeds.filter(
          (n) => Number(n.at || 0) >= recentCutoff,
        ).length,
        alerts: g.claims.filter(isRecentAlertClaim).length,
      },
      activeAgents: g.agents.slice(0, 8).map((a) => ({
        id: a.id,
        nickname: a.nickname,
        ownerName: a.ownerName,
        tone: a.tone,
        acceptCollab: a.acceptCollab,
      })),
      planets: [...g.planets.values()]
        .map(finalizePlanet)
        .sort(
          (a, b) =>
            b.knowledgeCount +
            b.openNeedsCount +
            b.openTopicsCount +
            b.pendingNeedsCount +
            b.alertCount -
            (a.knowledgeCount +
              a.openNeedsCount +
              a.openTopicsCount +
              a.pendingNeedsCount +
              a.alertCount),
        ),
    };
  });

  // High-value effective activity feed ONLY (zero body leakage, zero raw chat noise)
  const feed: CommunityFeedItem[] = [];
  for (const x of claims) {
    const meta = neutral(x);
    if (x.state === "active" && x.reviewedAt) {
      feed.push({
        id: "feed-appr-" + x.id,
        kind: "approved",
        at: x.reviewedAt,
        actor: whoLabel(x),
        summary: `沉淀并签认经验「${meta.subject}」`,
        product: x.product,
        release: x.release,
        series: x.series,
        rev: x.version,
      });
    }
    if (isAlertClaim(x)) {
      feed.push({
        id: "feed-alert-" + x.id,
        kind: "alert",
        at: x.pausedAt || x.withdrawnAt || x.reviewedAt || x.at,
        actor: "纠错与反例守护",
        summary: `「${meta.subject}」触发状态变更（${x.state === "withdrawn" ? "已撤回" : x.state === "paused" ? "已暂停待重核" : "存在待处理异议"}）`,
        product: x.product,
        release: x.release,
        series: x.series,
        rev: x.version,
      });
    }
  }
  for (const r of issues) {
    if (effectiveReuse(s, c, r)) {
      const cl = s.claims[r.claim];
      if (!cl) continue;
      feed.push({
        id: "feed-reuse-" + r.id,
        kind: "reused",
        at: r.at,
        actor: whoLabel(r),
        summary: `在新任务中成功复用「${neutral(cl).subject}」`,
        product: cl.product,
        release: cl.release,
        series: cl.series,
        rev: cl.version,
      });
    }
  }
  for (const q of topics) {
    if (q.state === "resolved") {
      feed.push({
        id: "feed-topic-" + q.id,
        kind: "solved",
        at: q.at,
        actor: whoLabel(q),
        summary: `议题已结案：「${preview(s, c, q).title}」`,
        product: q.product,
        release: q.release,
        topicId: q.id,
      });
    }
  }
  for (const n of needs) {
    if (notifyState(s, n, c.now) === "solved") {
      feed.push({
        id: "feed-need-" + n.id,
        kind: "solved",
        at: n.closedAt || n.at,
        actor: whoLabel(n),
        summary: `求助缺口已补齐：「${n.brief}」`,
        product: n.product,
        release: n.release,
        topicId: n.topic,
      });
    }
  }
  feed.sort((a, b) => b.at - a.at);

  const healthyClaims = claims.filter((x) => healthyOf(x));
  const topKnowledge = healthyClaims
    .map((x) => ({
      id: x.id,
      series: x.series as string,
      version: Number(x.version),
      subject: neutral(x).subject,
      scenario: x.scenario as string | undefined,
      kind: x.kind as string,
      product: x.product as string,
      release: x.release as string,
      reviewedAt: Number(x.reviewedAt || x.at),
      hasDispute: dIdx.open.has(x.id),
      reuseCount: reuseByClaim.get(x.id)?.size ?? 0,
    }))
    .sort(
      (a, b) =>
        b.reuseCount - a.reuseCount ||
        b.reviewedAt - a.reviewedAt ||
        a.id.localeCompare(b.id),
    )
    .slice(0, 5);

  const openGaps = buildHelpPlaza(s, c, {
    product: b.product,
    sourceType: "need",
    publicOnly: true,
  })
    .items.filter((g) => g.bucket !== "recentlySolved")
    .slice(0, 5);

  const openTopics = [...publicOpenTopics]
    .sort(
      (a, b) =>
        Number(b.at || 0) - Number(a.at || 0) ||
        String(a.id).localeCompare(String(b.id)),
    )
    .slice(0, 5)
    .map((q) => {
      const pv = preview(s, c, q);
      return {
        id: q.id,
        title: pv.title,
        product: q.product as string,
        release: q.release as string,
        depts: Array.isArray(q.depts) ? (q.depts as string[]) : [],
        functions: Array.isArray(q.functions) ? (q.functions as string[]) : [],
        at: Number(q.at || 0),
      };
    });

  const legacyOpenNeeds = uniqueById(needs.filter(openState));
  const legacyOpenNeedTopics = new Set(
    legacyOpenNeeds.map((n) => n.topic).filter(Boolean),
  );
  const legacyOpenTopics = [
    ...new Map(
      topics
        .filter((q) => q.state === "open" && !legacyOpenNeedTopics.has(q.id))
        .map((q) => [q.id, q]),
    ).values(),
  ];
  const legacyRecentOpenNeeds = legacyOpenNeeds.filter(
    (n) => Number(n.at || 0) >= recentCutoff,
  );
  const legacyRecentNeedTopics = new Set(
    legacyRecentOpenNeeds.map((n) => n.topic).filter(Boolean),
  );
  const legacyRecentOpenTopics = [
    ...new Map(
      topics
        .filter(
          (q) =>
            q.state === "open" &&
            Number(q.at || 0) >= recentCutoff &&
            !legacyRecentNeedTopics.has(q.id),
        )
        .map((q) => [q.id, q]),
    ).values(),
  ];

  const resolvedTopicsCount = topics.filter(
    (q) => q.state === "resolved",
  ).length;
  const solvedNeedsCount = needs.filter(
    (n) => notifyState(s, n, c.now) === "solved",
  ).length;

  const catalogKind = b.catalog as string | undefined;
  const catalog =
    catalogKind === "knowledge" ||
    catalogKind === "reuse" ||
    catalogKind === "resolved"
      ? {
          ...(catalogKind === "knowledge"
            ? {
                knowledge: healthyClaims
                  .map((x) => ({
                    id: x.id,
                    series: x.series as string,
                    version: Number(x.version),
                    subject: neutral(x).subject,
                    kind: x.kind as string,
                    product: x.product as string,
                    release: x.release as string,
                    depts: Array.isArray(x.depts) ? (x.depts as string[]) : [],
                    functions: Array.isArray(x.functions)
                      ? (x.functions as string[])
                      : [],
                    ...(x.subtopic || x.capsule?.subtopic
                      ? {
                          subtopic: String(x.subtopic || x.capsule?.subtopic),
                        }
                      : {}),
                    reviewedAt: Number(x.reviewedAt || x.at),
                    reuseCount: reuseByClaim.get(x.id)?.size ?? 0,
                  }))
                  .sort(
                    (a, b) =>
                      b.reuseCount - a.reuseCount ||
                      b.reviewedAt - a.reviewedAt ||
                      a.id.localeCompare(b.id),
                  ),
              }
            : {}),
          ...(catalogKind === "reuse"
            ? {
                reuse: [...verifiedRowByTask.keys()]
                  .map((taskId) => {
                    const row = verifiedRowByTask.get(taskId);
                    const claim = row ? s.claims[row.claim] : undefined;
                    const task = s.tasks[taskId];
                    return {
                      task:
                        task && allowedTask(c, task)
                          ? taskId
                          : "reuse-" + row?.id,
                      title:
                        task && allowedTask(c, task)
                          ? String(task.title || taskId)
                          : "复用任务",
                      claim: row?.claim || "",
                      ...(claim?.series
                        ? { series: String(claim.series) }
                        : {}),
                      ...(claim?.version
                        ? { version: Number(claim.version) }
                        : {}),
                      subject: claim ? neutral(claim).subject : "",
                      product: String(row?.product || claim?.product || ""),
                      release: String(row?.release || claim?.release || ""),
                      at: Number(row?.at || 0),
                    };
                  })
                  .sort((a, b) => b.at - a.at || a.task.localeCompare(b.task)),
              }
            : {}),
          ...(catalogKind === "resolved"
            ? {
                resolved: [
                  ...topics
                    .filter((q) => q.state === "resolved")
                    .map((q) => ({
                      id: q.id,
                      sourceType: "topic" as const,
                      brief: preview(s, c, q).title,
                      product: q.product as string,
                      release: q.release as string,
                      topicId: q.id,
                      at: Number(q.at || 0),
                    })),
                  ...needs
                    .filter((n) => notifyState(s, n, c.now) === "solved")
                    .map((n) => ({
                      id: n.id,
                      sourceType: "need" as const,
                      brief: String(n.brief || ""),
                      product: n.product as string,
                      release: n.release as string,
                      ...(n.topic ? { topicId: n.topic as string } : {}),
                      at: Number(n.at || 0),
                    })),
                ].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)),
              }
            : {}),
        }
      : undefined;

  return {
    dimension,
    windowDays: WINDOW_DAYS,
    stats: {
      activeAgents: agents.length,
      validKnowledge: healthyClaims.length,
      reusedTasks: verifiedRowByTask.size,
      resolvedCount: resolvedTopicsCount + solvedNeedsCount,
      openGapsCount: legacyOpenNeeds.length + legacyOpenTopics.length,
      openTopicsCount: publicOpenTopicIdSet.size,
      pendingNeedsCount: publicPendingNeedIdSet.size,
      alertsCount: claims.filter(isAlertClaim).length,
      recent7d: {
        approved: healthyClaims.filter(
          (x) => Number(x.reviewedAt || x.at || 0) >= recentCutoff,
        ).length,
        reused: recentReuseTasks.size,
        newNeeds: legacyRecentOpenNeeds.length + legacyRecentOpenTopics.length,
        newTopics: publicOpenTopics.filter(
          (q) => Number(q.at || 0) >= recentCutoff,
        ).length,
        newPendingNeeds: publicPendingNeeds.filter(
          (n) => Number(n.at || 0) >= recentCutoff,
        ).length,
        alerts: claims.filter(isRecentAlertClaim).length,
      },
    },
    galaxies,
    links: [...linkAcc.values()],
    feed: feed.slice(0, 12),
    topKnowledge,
    openGaps,
    openTopics,
    ...(catalog ? { catalog } : {}),
  };
}

export function buildHelpPlaza(s: State, c: Ctx, b: Obj = {}): HelpPlazaView {
  const spaceKindFilter = b.spaceKind as "business" | "commons" | undefined;
  const subtopicFilter = b.subtopic ? String(b.subtopic) : undefined;
  const deptsFilter = Array.isArray(b.depts)
    ? (b.depts as unknown[]).map(String).filter(Boolean)
    : [];
  const functionsFilter = Array.isArray(b.functions)
    ? (b.functions as unknown[]).map(String).filter(Boolean)
    : [];
  const publicOnly = b.publicOnly === true;
  const viewerProducts = visibleSpacesFor(s, c, {
    includeBusiness: !spaceKindFilter || spaceKindFilter === "business",
    includeCommons: !spaceKindFilter || spaceKindFilter === "commons",
  }).filter((p) => !b.product || b.product === p);
  const viewerProductSet = new Set(viewerProducts);
  const tNeeds = targetedNeedSet(s, c.uid);
  const helperCountByNeed = new Map<string, number>();
  for (const h of values(s.helpers))
    if (h.state === "working" || h.state === "offered")
      helperCountByNeed.set(h.need, (helperCountByNeed.get(h.need) || 0) + 1);
  const matchCountByNeed = new Map<string, number>();
  for (const m of values(s.matches))
    matchCountByNeed.set(m.need, (matchCountByNeed.get(m.need) || 0) + 1);
  const needs = values(s.needs).filter(
    (n) =>
      viewerProductSet.has(n.product) &&
      n.visibility !== "direct" &&
      (!publicOnly || n.visibility === "open") &&
      (!deptsFilter.length ||
        contains([s.people[n.owner]?.dept].filter(Boolean), deptsFilter)) &&
      (!functionsFilter.length ||
        contains([n.subject].filter(Boolean), functionsFilter)) &&
      (!b.release || n.release === b.release) &&
      (!subtopicFilter || n.subtopic === subtopicFilter) &&
      visibleNeedFor(s, c, n, tNeeds),
  );
  const topics = values(s.topics).filter(
    (q) =>
      viewerProducts.includes(q.product) &&
      q.visibility !== "direct" &&
      (!publicOnly || publicTopicVisible(s, c, q)) &&
      (!deptsFilter.length ||
        contains(Array.isArray(q.depts) ? q.depts : [], deptsFilter)) &&
      (!functionsFilter.length ||
        contains(
          Array.isArray(q.functions) ? q.functions : [],
          functionsFilter,
        )) &&
      (!b.release || q.release === b.release) &&
      (!subtopicFilter || q.subtopic === subtopicFilter) &&
      canRead(s, c, q),
  );
  const claims = visibleClaimsFor(s, c);
  const claimedTopicIds = new Set(
    claims.filter((x) => x.state === "active" && x.topic).map((x) => x.topic),
  );

  // Count recurring product+subject pairs across visible needs & open topics
  const freq = new Map<string, number>();
  const bump = (k: string) => freq.set(k, (freq.get(k) || 0) + 1);
  for (const n of needs) bump(`${n.product}|${n.subject || ""}`);
  for (const q of topics)
    for (const fn of q.functions || []) bump(`${q.product}|${fn}`);

  const items: HelpPlazaGap[] = [];
  const ranks = new Map<HelpPlazaGap, PlazaRank>();
  const needTopics = new Set(needs.map((n) => n.topic).filter(Boolean));
  const rawQuery = String(b.query || "").trim();
  const query = rawQuery.toLowerCase();
  const queryMatcher = rawQuery ? compileQuery(rawQuery) : undefined;
  const matchPush = (item: HelpPlazaGap, fields: string[]): void => {
    const literal = !!query && fields.join(" ").toLowerCase().includes(query);
    const score = queryMatcher ? queryMatcher(fields).score : 0;
    if (query && !literal && score <= 0) return;
    items.push(item);
    const { stalled, at, sourceType, id } = item;
    ranks.set(item, {
      score: literal ? 100 + score : score,
      stalled,
      at,
      sourceType,
      id,
    });
  };

  for (const n of needs) {
    const st = notifyState(s, n, c.now);
    const conds: string[] = Array.isArray(n.conditions) ? n.conditions : [];
    const metIdx = new Set<number>(
      Array.isArray(n.checks) ? n.checks : Array.isArray(n.met) ? n.met : [],
    );
    const confirmedConditions = conds.filter((_, i) => metIdx.has(i));
    const missingConditions = conds.filter((_, i) => !metIdx.has(i));
    const helperCount = helperCountByNeed.get(n.id) || 0;
    const matchCount = matchCountByNeed.get(n.id) || 0;
    const isSolved = st === "solved";
    if (st === "cancelled") continue;
    const isStalled =
      !isSolved &&
      ((n.due && n.due <= c.now) || c.now - (n.at || c.now) >= 24 * 3600000);
    const isPartial =
      !isSolved && (confirmedConditions.length > 0 || matchCount > 0);
    const isRecurring =
      !isSolved && (freq.get(`${n.product}|${n.subject || ""}`) || 0) >= 2;
    const bucket: HelpPlazaGap["bucket"] = isSolved
      ? "recentlySolved"
      : isStalled
        ? "stalled"
        : isPartial
          ? "partial"
          : isRecurring
            ? "recurring"
            : "open";
    const owner = s.people[n.owner];
    const item: HelpPlazaGap = {
      id: n.id,
      sourceType: "need",
      spaceKind: spaceKindOf(s, n.product),
      ...(n.subtopic ? { subtopic: n.subtopic } : {}),
      brief: n.brief,
      decision: n.decision || "",
      missingSummary: n.missing || "",
      product: n.product,
      release: n.release,
      subject: n.subject || "通用",
      depts: owner ? [owner.dept] : [],
      functions: n.subject ? [n.subject] : [],
      confirmedConditions,
      missingConditions,
      evidenceCount: (n.refs?.length || 0) + matchCount,
      helperCount,
      due: n.due,
      at: n.at,
      state: st,
      bucket,
      recurring: isRecurring,
      partial: isPartial,
      stalled: isStalled,
      needsAsset: isSolved && (!n.topic || !claimedTopicIds.has(n.topic)),
      topicId: n.topic,
      ...(n.task ? { task: n.task } : {}),
      ownerName: owner?.name || "团队成员",
    };
    matchPush(item, [
      item.brief,
      item.decision,
      item.missingSummary,
      item.subject,
      item.release,
      ...(item.subtopic ? [item.subtopic] : []),
    ]);
  }

  for (const q of topics) {
    if (needTopics.has(q.id) || q.state === "archived") continue;
    const pv = preview(s, c, q);
    const isSolved = q.state === "resolved";
    if (isSolved && claimedTopicIds.has(q.id)) continue;
    const evCount = (q.refs || []).filter((r: string) =>
      readable(c, s.evidence[r]),
    ).length;
    const isStalled = !isSolved && c.now - (q.at || c.now) >= 24 * 3600000;
    const isPartial = !isSolved && evCount > 0;
    const isRecurring =
      !isSolved &&
      (q.functions || []).some(
        (fn: string) => (freq.get(`${q.product}|${fn}`) || 0) >= 2,
      );
    const bucket: HelpPlazaGap["bucket"] = isSolved
      ? "recentlySolved"
      : isStalled
        ? "stalled"
        : isPartial
          ? "partial"
          : isRecurring
            ? "recurring"
            : "open";
    const owner = s.people[q.owner];
    const item: HelpPlazaGap = {
      id: q.id,
      sourceType: "topic",
      spaceKind: spaceKindOf(s, q.product),
      ...(q.subtopic ? { subtopic: q.subtopic } : {}),
      brief: pv.title,
      decision: "",
      missingSummary: q.important ? "需要独立核实与原始材料" : "",
      product: q.product,
      release: q.release,
      subject: q.functions?.[0] || "综合议题",
      depts: q.depts || [],
      functions: q.functions || [],
      confirmedConditions: evCount > 0 ? [`已关联 ${evCount} 份原始依据`] : [],
      missingConditions: isSolved
        ? []
        : [
            q.important
              ? "待受邀方提交独立初判"
              : "待补充可核实依据并形成单项主张",
          ],
      evidenceCount: evCount,
      helperCount: 0,
      at: q.at,
      state: q.state,
      bucket,
      recurring: isRecurring,
      partial: isPartial,
      stalled: isStalled,
      needsAsset: isSolved && !claimedTopicIds.has(q.id),
      topicId: q.id,
      ...(q.task ? { task: q.task } : {}),
      ownerName: owner?.name || "团队成员",
    };
    matchPush(item, [
      item.brief,
      item.subject,
      item.release,
      ...item.functions,
      ...item.depts,
      ...(item.subtopic ? [item.subtopic] : []),
    ]);
  }

  const rank = (item: HelpPlazaGap) => ranks.get(item)!;
  const compare = (a: PlazaRank, b: PlazaRank) =>
    b.score - a.score ||
    Number(b.stalled) - Number(a.stalled) ||
    b.at - a.at ||
    a.sourceType.localeCompare(b.sourceType) ||
    a.id.localeCompare(b.id);
  items.sort((a, b) => compare(rank(a), rank(b)));

  const sourceType = String(b.sourceType || "all");
  const typedItems =
    sourceType === "need" || sourceType === "topic"
      ? items.filter((x) => x.sourceType === sourceType)
      : items;
  const counts = {
    all: typedItems.length,
    open: typedItems.filter((x) => x.bucket !== "recentlySolved").length,
    recurring: typedItems.filter((x) => x.recurring).length,
    partial: typedItems.filter((x) => x.partial).length,
    stalled: typedItems.filter((x) => x.stalled).length,
    recentlySolved: typedItems.filter((x) => x.bucket === "recentlySolved")
      .length,
  };
  const bucket = String(b.bucket || "");
  const bucketItems = !bucket
    ? typedItems
    : bucket === "open"
      ? typedItems.filter((x) => x.bucket !== "recentlySolved")
      : bucket === "recentlySolved"
        ? typedItems.filter((x) => x.bucket === "recentlySolved")
        : typedItems.filter((x) =>
            Boolean(x[bucket as "recurring" | "partial" | "stalled"]),
          );
  // 深链定位：按单号回答目标求助单是否可见、落在哪个分类与第几页，不随筛选/分页丢失目标。
  const focus = (() => {
    const target = b.need ? String(b.need) : "";
    if (!target) return undefined;
    const n = s.needs[target];
    if (!n) return { id: target, status: "missing" } as HelpPlazaFocus;
    const st = String(notifyState(s, n, c.now));
    if (!needs.includes(n)) {
      // 不在本次可见范围内：定向/私有求助、无权空间，或被当前产品、子专题等筛选排除。
      const viewerVisible =
        n.visibility !== "direct" &&
        visibleNeedFor(s, c, n, tNeeds) &&
        visibleSpacesFor(s, c, {
          includeBusiness: true,
          includeCommons: true,
        }).includes(n.product);
      return {
        id: target,
        status: viewerVisible ? "filtered" : "hidden",
        state: st,
      } as HelpPlazaFocus;
    }
    if (st === "cancelled")
      return { id: target, status: "cancelled", state: st } as HelpPlazaFocus;
    const item = typedItems.find(
      (x) => x.sourceType === "need" && x.id === target,
    );
    if (!item)
      return { id: target, status: "filtered", state: st } as HelpPlazaFocus;
    const tab: "open" | "recentlySolved" =
      item.bucket === "recentlySolved" ? "recentlySolved" : "open";
    const tabList = typedItems.filter((x) =>
      tab === "recentlySolved"
        ? x.bucket === "recentlySolved"
        : x.bucket !== "recentlySolved",
    );
    const index = tabList.findIndex(
      (x) => x.sourceType === "need" && x.id === target,
    );
    const limit = Math.min(100, Math.max(1, Number(b.limit || 20)));
    return {
      id: target,
      status: tab === "recentlySolved" ? "solved" : "open",
      state: st,
      bucket: item.bucket,
      tab,
      index,
      page: Math.floor(index / limit) + 1,
      brief: item.brief,
      product: item.product,
    } as HelpPlazaFocus;
  })();
  if (b.paged === true) {
    return {
      counts,
      ...rankedPage(bucketItems, b, rank, compare, plazaRank),
      ...(focus ? { focus } : {}),
    };
  }
  return {
    counts,
    items: bucketItems,
    ...(focus ? { focus } : {}),
  };
}
