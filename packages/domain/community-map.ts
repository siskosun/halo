import {
  type Ctx,
  type Item,
  type Obj,
  type State,
  belongs,
  check,
  dataText,
  get,
  human,
  id,
  need,
  put,
  sees,
  sensitive,
  unique,
  values,
} from "./model.ts";
import {
  decision,
  isBlindIsolated,
  neutral,
  pathAccess,
  readable,
  sourceLive,
  unresolved,
} from "./knowledge.ts";
import { canRead, preview } from "./community.ts";
import { readableNeed } from "./board.ts";
import { notifyState } from "./routing.ts";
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
  HelpPlazaGap,
  HelpPlazaView,
  RecentDelta,
} from "../contracts/responses.ts";

const tones = ["indigo", "teal", "amber", "rose", "slate"] as const;

export function manageAgent(s: State, c: Ctx, b: Obj) {
  human(c);
  const mine = values(s.agentProfiles).filter((x) => x.owner === c.uid);
  if (b.action === "create") {
    const nickname = String(b.nickname || "").trim();
    check(nickname.length >= 1 && nickname.length <= 24, "请填写 1 至 24 字昵称");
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
    const tone = tones.includes(b.tone) ? b.tone : tones[mine.length % tones.length];
    const row = put(s, "agentProfiles", {
      id: id("AG"),
      owner: c.uid,
      nickname,
      avatar: Array.from(nickname)[0] || "A",
      tone,
      bio: b.bio ? String(b.bio).trim() : "",
      domains,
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
    const nickname = String(b.nickname).trim();
    check(nickname.length >= 1 && nickname.length <= 24, "请填写 1 至 24 字昵称");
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
  if (Array.isArray(b.domains)) row.domains = unique<string>(b.domains).slice(0, 8);
  if (typeof b.acceptCollab === "boolean") row.acceptCollab = b.acceptCollab;
  row.updatedAt = c.now;
  return { id: row.id, state: row.active ? "active" : "disabled", nickname: row.nickname };
}

function visibleClaimsFor(s: State, c: Ctx) {
  return values(s.claims).filter(
    (x) =>
      x.reviewedBy &&
      !["pending", "draft", "rejected"].includes(x.state) &&
      sees(c, x) &&
      pathAccess(s, c, x) &&
      !isBlindIsolated(s, c, x),
  );
}

function isClaimHealthy(s: State, c: Ctx, x: Item): boolean {
  if (x.state !== "active") return false;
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
  if (values(s.disputes).some((d) => d.claim === x.id && d.state === "hold"))
    return false;
  return true;
}

function matchesAgentItem(ap: Item, item: Item): boolean {
  if (item.agentProfileId) return item.agentProfileId === ap.id;
  return item.owner === ap.owner && !!item.agent && item.agent === ap.nickname;
}

function visibleNeedFor(s: State, c: Ctx, n: Item): boolean {
  if (!readableNeed(s, c, n)) return false;
  if (n.owner === c.uid) return true;
  if (n.visibility === "private") return false;
  if (n.visibility === "targeted") {
    return values(s.helpers).some(
      (h) => h.need === n.id && h.owner === c.uid,
    );
  }
  return true;
}

export function agentDirectory(s: State, c: Ctx, b: Obj = {}): AgentCard[] {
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
  const disputes = values(s.disputes).filter((d) => visibleClaimIds.has(d.claim));
  const needs = values(s.needs).filter((n) => visibleNeedFor(s, c, n));
  const visibleNeedIds = new Set(needs.map((n) => n.id));
  const helpers = values(s.helpers).filter((h) => visibleNeedIds.has(h.need));
  const opinions = values(s.opinions).filter((o) => {
    const p = s.packets[o.packet];
    return p && sees(c, p) && (!s.claims[p.claim] || !isBlindIsolated(s, c, s.claims[p.claim]));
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
    if (ap.owner === c.uid) return true;
    if (ap.active === false) return false;
    if (viewerBusiness.some((p) => belongs(owner.products, p))) return true;
    return (
      commonsContributors.has(ap.owner) ||
      (ap.domains || []).some((d: string) => commonsSubtopics.has(d))
    );
  });

  return profiles
    .map((ap) => {
      const owner = s.people[ap.owner];
      const authored = claims.filter(
        (x) =>
          matchesAgentItem(ap, x) ||
          (ap.active !== false &&
            x.owner === ap.owner &&
            !!x.agent &&
            !x.agentProfileId &&
            profiles.filter((p) => p.owner === ap.owner && p.active !== false)
              .length === 1),
      );
      const authoredIds = new Set(authored.map((x) => x.id));
      const reusedTasks = new Set<string>();
      const commonsReusedTasks = new Set<string>();
      const helped = new Set<string>();
      for (const r of issues) {
        if (
          authoredIds.has(r.claim) &&
          r.verified &&
          r.independent &&
          r.outcome === "success" &&
          !unresolved(s, r.claim)
        ) {
          reusedTasks.add(r.task);
          if (isCommons(s, s.claims[r.claim]?.product))
            commonsReusedTasks.add(r.task);
          if (r.owner !== ap.owner) helped.add(r.owner);
        }
      }
      for (const h of helpers) {
        if (
          matchesAgentItem(ap, h) &&
          ["working", "done", "verified"].includes(h.state)
        ) {
          const n = s.needs[h.need];
          if (n && n.owner !== ap.owner) helped.add(n.owner);
        }
      }
      const counterFixes = disputes.filter(
        (d) => matchesAgentItem(ap, d) && d.state === "uphold",
      ).length;
      const verifications = opinions.filter((o) =>
        matchesAgentItem(ap, o),
      ).length;
      const verifiedDomains = unique<string>([
        ...(ap.domains || []),
        ...authored.flatMap((x) => x.functions || []),
      ]).slice(0, 8);
      const clients = unique<string>(
        [
          ...authored.map((x) => x.agent).filter((a): a is string => !!a),
          ...values(s.grants)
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
    (q) => viewerProducts.includes(q.product) && canRead(s, c, q),
  );
  const needs = values(s.needs).filter(
    (n) => viewerProducts.includes(n.product) && visibleNeedFor(s, c, n),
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

  // Verified reuse tasks per claim (deduplicated by task, excluding unresolved disputes)
  const WINDOW_DAYS = 7;
  const recentCutoff = c.now - WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const reuseByClaim = new Map<string, Set<string>>();
  const recentReuseByClaim = new Map<string, Set<string>>();
  const allReuseTasks = new Set<string>();
  const recentReuseTasks = new Set<string>();
  for (const r of issues) {
    if (
      r.verified &&
      r.independent &&
      r.outcome === "success" &&
      !unresolved(s, r.claim)
    ) {
      if (!reuseByClaim.has(r.claim)) reuseByClaim.set(r.claim, new Set());
      reuseByClaim.get(r.claim)!.add(r.task);
      allReuseTasks.add(r.task);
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

  const isAlertClaim = (x: Item) =>
    ["paused", "withdrawn"].includes(x.state) ||
    unresolved(s, x.id) ||
    (x.state === "active" && !isClaimHealthy(s, c, x));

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
    alerts: 0,
  });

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
      planets: Map<
        string,
        {
          id: string;
          label: string;
          product?: string;
          dept?: string;
          fn?: string;
          knowledgeCount: number;
          reuseCount: number;
          openNeedsCount: number;
          alertCount: number;
          recent7d: RecentDelta;
        }
      >;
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
        alertCount: 0,
        recent7d: emptyDelta(),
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
      if (
        u.active &&
        viewerBusiness.some((p) => belongs(u.products, p))
      )
        ensureGalaxy(u.dept, u.dept);
    }
  } else {
    for (const u of values(s.people)) {
      if (
        u.active &&
        viewerBusiness.some((p) => belongs(u.products, p))
      )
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
    const healthy = isClaimHealthy(s, c, x);
    const alert = isAlertClaim(x);
    const recentApproved = healthy && Number(x.reviewedAt || x.at || 0) >= recentCutoff;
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
          fn: dimension === "product" ? sub : dimension === "function" ? gk : x.functions?.[0],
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
        pl.openNeedsCount++;
        if (isRecentOpen) pl.recent7d.newNeeds++;
      }
    }
  }

  for (const n of needs) {
    const st = notifyState(s, n, c.now);
    const isOpen = !["solved", "cancelled"].includes(st);
    const isRecentOpen = isOpen && Number(n.at || 0) >= recentCutoff;
    const gkeys: [string, string][] =
      dimension === "product"
        ? [[n.product, s.policies[n.product]?.name || "产品 " + n.product]]
        : dimension === "dept"
          ? [[s.people[n.owner]?.dept || "通用", s.people[n.owner]?.dept || "通用"]]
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
        pl.openNeedsCount++;
        if (isRecentOpen) pl.recent7d.newNeeds++;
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
    if (!r.verified || !r.independent || r.outcome !== "success") continue;
    const cl = s.claims[r.claim];
    const author = cl && s.people[cl.owner];
    const reuser = s.people[r.owner];
    if (!cl || !author || !reuser) continue;
    if (dimension === "dept") addLink(author.dept, reuser.dept, "reuse", true);
    else if (dimension === "product") addLink(cl.product, r.product, "reuse", true);
    else {
      for (const f1 of cl.functions || [])
        for (const f2 of reuser.expert || []) addLink(f1, f2, "reuse", true);
    }
  }

  const galaxies: CommunityGalaxy[] = [...galaxyMap.values()].map((g) => ({
    id: g.id,
    label: g.label,
    ...(dimension === "product" ? { spaceKind: spaceKindOf(s, g.id) } : {}),
    dimension,
    knowledgeCount: g.claims.filter((x) => isClaimHealthy(s, c, x)).length,
    totalClaimsCount: g.claims.length,
    reuseCount: g.claims.reduce(
      (sum, x) => sum + (reuseByClaim.get(x.id)?.size ?? 0),
      0,
    ),
    openNeedsCount:
      g.topics.filter((q) => q.state === "open").length +
      g.needs.filter((n) => !["solved", "cancelled"].includes(notifyState(s, n, c.now)))
        .length,
    alertCount: g.claims.filter(isAlertClaim).length,
    recent7d: {
      approved: g.claims.filter(
        (x) =>
          isClaimHealthy(s, c, x) &&
          Number(x.reviewedAt || x.at || 0) >= recentCutoff,
      ).length,
      reused: g.claims.reduce(
        (sum, x) => sum + (recentReuseByClaim.get(x.id)?.size ?? 0),
        0,
      ),
      newNeeds:
        g.topics.filter(
          (q) => q.state === "open" && Number(q.at || 0) >= recentCutoff,
        ).length +
        g.needs.filter(
          (n) =>
            !["solved", "cancelled"].includes(notifyState(s, n, c.now)) &&
            Number(n.at || 0) >= recentCutoff,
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
    planets: [...g.planets.values()].sort(
      (a, b) =>
        b.knowledgeCount +
        b.openNeedsCount +
        b.alertCount -
        (a.knowledgeCount + a.openNeedsCount + a.alertCount),
    ),
  }));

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
    if (
      r.verified &&
      r.independent &&
      r.outcome === "success" &&
      !unresolved(s, r.claim)
    ) {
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

  const healthyClaims = claims.filter((x) => isClaimHealthy(s, c, x));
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
      hasDispute: unresolved(s, x.id),
      reuseCount: reuseByClaim.get(x.id)?.size ?? 0,
    }))
    .sort(
      (a, b) =>
        b.reuseCount - a.reuseCount ||
        b.reviewedAt - a.reviewedAt ||
        a.id.localeCompare(b.id),
    )
    .slice(0, 5);

  const openGaps = buildHelpPlaza(s, c, { product: b.product }).items
    .filter((g) => g.bucket !== "recentlySolved")
    .slice(0, 5);

  const resolvedTopicsCount = topics.filter((q) => q.state === "resolved").length;
  const solvedNeedsCount = needs.filter(
    (n) => notifyState(s, n, c.now) === "solved",
  ).length;

  return {
    dimension,
    windowDays: WINDOW_DAYS,
    stats: {
      activeAgents: agents.length,
      validKnowledge: healthyClaims.length,
      reusedTasks: allReuseTasks.size,
      resolvedCount: resolvedTopicsCount + solvedNeedsCount,
      openGapsCount: galaxies.reduce((sum, g) => sum + g.openNeedsCount, 0),
      alertsCount: claims.filter(isAlertClaim).length,
      recent7d: {
        approved: healthyClaims.filter(
          (x) => Number(x.reviewedAt || x.at || 0) >= recentCutoff,
        ).length,
        reused: recentReuseTasks.size,
        newNeeds:
          topics.filter(
            (q) => q.state === "open" && Number(q.at || 0) >= recentCutoff,
          ).length +
          needs.filter(
            (n) =>
              !["solved", "cancelled"].includes(notifyState(s, n, c.now)) &&
              Number(n.at || 0) >= recentCutoff,
          ).length,
        alerts: claims.filter(isRecentAlertClaim).length,
      },
    },
    galaxies,
    links: [...linkAcc.values()],
    feed: feed.slice(0, 12),
    topKnowledge,
    openGaps,
  };
}

export function buildHelpPlaza(s: State, c: Ctx, b: Obj = {}): HelpPlazaView {
  const spaceKindFilter = b.spaceKind as "business" | "commons" | undefined;
  const subtopicFilter = b.subtopic ? String(b.subtopic) : undefined;
  const viewerProducts = visibleSpacesFor(s, c, {
    includeBusiness: !spaceKindFilter || spaceKindFilter === "business",
    includeCommons: !spaceKindFilter || spaceKindFilter === "commons",
  }).filter((p) => !b.product || b.product === p);
  const needs = values(s.needs).filter(
    (n) =>
      viewerProducts.includes(n.product) &&
      (!b.release || n.release === b.release) &&
      (!subtopicFilter || n.subtopic === subtopicFilter) &&
      visibleNeedFor(s, c, n),
  );
  const topics = values(s.topics).filter(
    (q) =>
      viewerProducts.includes(q.product) &&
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
  const needTopics = new Set(needs.map((n) => n.topic).filter(Boolean));
  const query = String(b.query || "")
    .trim()
    .toLowerCase();

  for (const n of needs) {
    const st = notifyState(s, n, c.now);
    const conds: string[] = Array.isArray(n.conditions) ? n.conditions : [];
    const metIdx = new Set<number>(
      Array.isArray(n.checks) ? n.checks : Array.isArray(n.met) ? n.met : [],
    );
    const confirmedConditions = conds.filter((_, i) => metIdx.has(i));
    const missingConditions = conds.filter((_, i) => !metIdx.has(i));
    const helperCount = values(s.helpers).filter(
      (h) => h.need === n.id && ["working", "offered"].includes(h.state),
    ).length;
    const matchCount = values(s.matches).filter((m) => m.need === n.id).length;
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
      ownerName: owner?.name || "团队成员",
    };
    if (
      !query ||
      [item.brief, item.decision, item.missingSummary, item.subject, item.release]
        .join(" ")
        .toLowerCase()
        .includes(query)
    )
      items.push(item);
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
        : [q.important ? "待受邀方提交独立初判" : "待补充可核实依据并形成单项主张"],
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
      ownerName: owner?.name || "团队成员",
    };
    if (
      !query ||
      [item.brief, item.subject, item.release, ...item.functions, ...item.depts]
        .join(" ")
        .toLowerCase()
        .includes(query)
    )
      items.push(item);
  }

  items.sort((a, b) => Number(b.stalled) - Number(a.stalled) || b.at - a.at);

  return {
    counts: {
      all: items.length,
      open: items.filter((x) => x.bucket !== "recentlySolved").length,
      recurring: items.filter((x) => x.recurring).length,
      partial: items.filter((x) => x.partial).length,
      stalled: items.filter((x) => x.stalled).length,
      recentlySolved: items.filter((x) => x.bucket === "recentlySolved").length,
    },
    items,
  };
}
