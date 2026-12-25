import {
  type Ctx,
  type Item,
  type Obj,
  type State,
  get,
  need,
  reviewer,
  sees,
  values,
  unique,
} from "./model.ts";
import {
  decision,
  isBlindIsolated,
  createBlindChecker,
  neutral,
  pathAccess,
  readable,
  sourceLive,
} from "./knowledge.ts";
import type { ImpactGraphNodeDetail } from "../contracts/responses.ts";
import { backlogged, remaining } from "./traffic.ts";
import { clean } from "./chinese.ts";

export type EdgeRelation = "depends" | "mention" | "rebut" | "evidence" | "issue";

export type GraphEdge = {
  from: string;
  to: string;
  relation: EdgeRelation;
};

export type TraversalResult = {
  nodes: string[];
  edges: GraphEdge[];
  cycles: GraphEdge[];
  visitedCount: number;
  truncated: boolean;
  nextCursor?: string;
};

// Bounded, non-recursive BFS traversal with per-node and per-edge authorization
// checked strictly before enqueueing so hidden nodes never leak into counts or truncation.
export function traverseBounded(opts: {
  starts: string[];
  getEdges: (nodeId: string) => GraphEdge[];
  canVisitNode: (nodeId: string) => boolean;
  canVisitEdge?: (edge: GraphEdge) => boolean;
  maxDepth: number;
  maxNodes: number;
}): TraversalResult {
  const maxDepth = Math.max(1, opts.maxDepth);
  const maxNodes = Math.max(1, opts.maxNodes);
  const visited = new Set<string>();
  const nodes: string[] = [];
  const edges: GraphEdge[] = [];
  const cycles: GraphEdge[] = [];
  const queue: { id: string; depth: number }[] = [];
  let head = 0;
  let truncated = false;
  let nextCursor: string | undefined;

  for (const s of opts.starts) {
    if (!opts.canVisitNode(s) || visited.has(s)) continue;
    if (visited.size >= maxNodes) {
      truncated = true;
      nextCursor ??= s;
      break;
    }
    visited.add(s);
    nodes.push(s);
    queue.push({ id: s, depth: 0 });
  }

  while (head < queue.length) {
    const cur = queue[head++];
    const outEdges = opts.getEdges(cur.id);
    for (const edge of outEdges) {
      if (!opts.canVisitNode(edge.to)) continue;
      if (opts.canVisitEdge && !opts.canVisitEdge(edge)) continue;
      edges.push(edge);
      if (visited.has(edge.to)) {
        cycles.push(edge);
        continue;
      }
      if (cur.depth >= maxDepth) {
        truncated = true;
        nextCursor ??= edge.to;
        continue;
      }
      if (visited.size >= maxNodes) {
        truncated = true;
        nextCursor ??= edge.to;
        continue;
      }
      visited.add(edge.to);
      nodes.push(edge.to);
      queue.push({ id: edge.to, depth: cur.depth + 1 });
    }
  }

  return {
    nodes,
    edges,
    cycles,
    visitedCount: nodes.length,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

// Half-open [from, until) validity overlap check: touching endpoints (aUntil === bFrom) do NOT overlap.
export function intervalsOverlap(
  aFrom?: number,
  aUntil?: number,
  bFrom?: number,
  bUntil?: number,
): boolean {
  const s1 = aFrom ?? 0;
  const e1 = aUntil ?? Infinity;
  const s2 = bFrom ?? 0;
  const e2 = bUntil ?? Infinity;
  return Math.max(s1, s2) < Math.min(e1, e2);
}

// Overlap grouping key: only claims sharing the same series OR the same canonical
// metricId within identical scope dimensions can conflict on validity window.
export function overlapGroupKeys(x: Item): string[] {
  const keys = ["series:" + x.series];
  const ref: string | undefined = x.metricContract?.metricRef;
  if (ref) {
    const metricId = ref.split("@")[0];
    keys.push(
      [
        "metric",
        metricId,
        x.product,
        x.release,
        x.channel ?? "",
        x.metric ?? "",
        x.cohort ?? "",
        x.group ?? "",
      ].join("|"),
    );
  }
  return keys;
}

export type OverlapFinding = {
  groupKey: string;
  a: string;
  b: string;
  from: number;
  until: number | null;
};

export function findValidityOverlaps(claims: Item[]): OverlapFinding[] {
  const buckets = new Map<string, Item[]>();
  for (const x of claims) {
    if (x.state !== "active") continue;
    for (const k of overlapGroupKeys(x)) {
      const list = buckets.get(k) ?? [];
      list.push(x);
      buckets.set(k, list);
    }
  }
  const findings: OverlapFinding[] = [];
  const seenPairs = new Set<string>();
  for (const [groupKey, list] of buckets) {
    if (list.length < 2) continue;
    list.sort(
      (a, b) =>
        (a.from ?? 0) - (b.from ?? 0) ||
        (a.until ?? Infinity) - (b.until ?? Infinity) ||
        a.id.localeCompare(b.id),
    );
    let active: Item[] = [];
    for (const cur of list) {
      const curFrom = cur.from ?? 0;
      active = active.filter((prev) => (prev.until ?? Infinity) > curFrom);
      for (const prev of active) {
        if (intervalsOverlap(prev.from, prev.until, cur.from, cur.until)) {
          const pairKey = [prev.id, cur.id].sort().join("|") + "|" + groupKey;
          if (!seenPairs.has(pairKey)) {
            seenPairs.add(pairKey);
            const until = Math.min(prev.until ?? Infinity, cur.until ?? Infinity);
            findings.push({
              groupKey,
              a: prev.id,
              b: cur.id,
              from: Math.max(prev.from ?? 0, curFrom),
              until: Number.isFinite(until) ? until : null,
            });
          }
        }
      }
      active.push(cur);
    }
  }
  return findings;
}

export function findClaimOverlapsForApproval(
  s: State,
  candidate: Item,
  supersededId?: string,
): OverlapFinding[] {
  const keys = new Set(overlapGroupKeys(candidate));
  const out: OverlapFinding[] = [];
  for (const other of values(s.claims)) {
    if (
      other.id === candidate.id ||
      other.id === supersededId ||
      other.state !== "active"
    )
      continue;
    const shared = overlapGroupKeys(other).find((k) => keys.has(k));
    if (
      shared &&
      intervalsOverlap(candidate.from, candidate.until, other.from, other.until)
    ) {
      const until = Math.min(
        candidate.until ?? Infinity,
        other.until ?? Infinity,
      );
      out.push({
        groupKey: shared,
        a: other.id,
        b: candidate.id,
        from: Math.max(candidate.from ?? 0, other.from ?? 0),
        until: Number.isFinite(until) ? until : null,
      });
    }
  }
  return out;
}

export function impactGraph(s: State, c: Ctx, b: Obj) {
  const isClaim = !!s.claims[b.id];
  const isEvidence = !!s.evidence[b.id];
  need(isClaim || isEvidence, "未找到目标记录", 404);
  if (isClaim) need(pathAccess(s, c, s.claims[b.id]));
  else need(readable(c, s.evidence[b.id]));

  const direction: "upstream" | "downstream" | "both" =
    b.direction ?? "downstream";
  const maxDepth = b.maxDepth ?? 8;
  const maxNodes = b.maxNodes ?? 200;

  // Precompute reverse adjacency maps strictly over loaded records.
  const downstream = new Map<string, GraphEdge[]>();
  const addDown = (from: string, to: string, relation: EdgeRelation) => {
    const arr = downstream.get(from) ?? [];
    arr.push({ from, to, relation });
    downstream.set(from, arr);
  };
  for (const x of values(s.claims)) {
    for (const p of x.parents ?? []) addDown(p, x.id, "depends");
    for (const m of x.mentions ?? []) addDown(m, x.id, "mention");
    for (const r of x.rebuts ?? []) addDown(r, x.id, "rebut");
    for (const e of x.refs ?? []) addDown(e, x.id, "evidence");
  }
  for (const e of values(s.evidence)) {
    if (e.origin) addDown(e.origin, e.id, "evidence");
  }
  for (const issue of values(s.issues)) {
    addDown(issue.claim, issue.id, "issue");
  }

  const canVisitNode = (nodeId: string): boolean => {
    if (s.claims[nodeId]) return pathAccess(s, c, s.claims[nodeId]);
    if (s.evidence[nodeId]) return readable(c, s.evidence[nodeId]);
    if (s.issues[nodeId]) {
      const iss = s.issues[nodeId];
      const cl = s.claims[iss.claim];
      return (
        !!cl &&
        sees(c, iss) &&
        pathAccess(s, c, cl) &&
        (iss.owner === c.uid || reviewer(c, cl))
      );
    }
    return false;
  };

  const getEdges = (nodeId: string): GraphEdge[] => {
    const out: GraphEdge[] = [];
    if (direction === "upstream" || direction === "both") {
      const cl = s.claims[nodeId];
      if (cl) {
        for (const p of cl.parents ?? [])
          out.push({ from: nodeId, to: p, relation: "depends" });
        for (const m of cl.mentions ?? [])
          out.push({ from: nodeId, to: m, relation: "mention" });
        for (const r of cl.rebuts ?? [])
          out.push({ from: nodeId, to: r, relation: "rebut" });
        for (const e of cl.refs ?? [])
          out.push({ from: nodeId, to: e, relation: "evidence" });
      }
      const ev = s.evidence[nodeId];
      if (ev?.origin)
        out.push({ from: nodeId, to: ev.origin, relation: "evidence" });
    }
    if (direction === "downstream" || direction === "both") {
      for (const e of downstream.get(nodeId) ?? []) out.push(e);
    }
    return out;
  };

  const full = traverseBounded({
    starts: [b.id],
    getEdges,
    canVisitNode,
    maxDepth,
    maxNodes,
  });

  // Explicit adoption impact ONLY traverses depends/evidence/issue edges, never mentions or rebuts.
  const adoption = traverseBounded({
    starts: [b.id],
    getEdges: (id) =>
      (downstream.get(id) ?? []).filter(
        (e) =>
          e.relation === "depends" ||
          e.relation === "evidence" ||
          e.relation === "issue",
      ),
    canVisitNode,
    maxDepth,
    maxNodes,
  });

  const nodeDetails: Record<string, ImpactGraphNodeDetail> = {};
  const blindCheck = createBlindChecker(s, c);
  for (const nodeId of full.nodes) {
    const cl = s.claims[nodeId];
    if (cl) {
      const blind = blindCheck(cl);
      const meta = blind ? undefined : neutral(cl);
      nodeDetails[nodeId] = {
        id: nodeId,
        kind: "claim",
        label: meta ? meta.subject : "盲审隔离项",
        sublabel: `${cl.product} · ${cl.release} · 第 ${cl.version} 版`,
        state: cl.state,
        product: cl.product,
        release: cl.release,
        ...(blind ? {} : { series: cl.series, version: Number(cl.version) }),
      };
      continue;
    }
    const ev = s.evidence[nodeId];
    if (ev) {
      nodeDetails[nodeId] = {
        id: nodeId,
        kind: "evidence",
        label: `${ev.source} · v${ev.revision}`,
        sublabel: ev.locator,
        live: Boolean(ev.live),
        state: ev.live ? "live" : "withdrawn",
        product: ev.product,
        release: ev.release,
      };
      continue;
    }
    const iss = s.issues[nodeId];
    if (iss) {
      nodeDetails[nodeId] = {
        id: nodeId,
        kind: "issue",
        label: `${iss.product} · ${iss.release} 发放`,
        sublabel: iss.cited ? "已引用" : "已发放",
        state: iss.outcome || "unknown",
        product: iss.product,
        release: iss.release,
      };
    }
  }

  const visibleNodeSet = new Set(full.nodes);
  const flowEdgeKeys = new Set<string>();
  const flowEdges: GraphEdge[] = [];
  const pushFlow = (from: string, to: string, relation: EdgeRelation) => {
    if (!visibleNodeSet.has(from) || !visibleNodeSet.has(to)) return;
    const k = `${from}|${to}|${relation}`;
    if (flowEdgeKeys.has(k)) return;
    flowEdgeKeys.add(k);
    flowEdges.push({ from, to, relation });
  };
  for (const nodeId of full.nodes) {
    const cl = s.claims[nodeId];
    if (cl) {
      for (const p of cl.parents ?? []) pushFlow(p, cl.id, "depends");
      for (const m of cl.mentions ?? []) pushFlow(m, cl.id, "mention");
      for (const r of cl.rebuts ?? []) pushFlow(r, cl.id, "rebut");
      for (const e of cl.refs ?? []) pushFlow(e, cl.id, "evidence");
    }
    const ev = s.evidence[nodeId];
    if (ev?.origin) pushFlow(ev.origin, ev.id, "evidence");
    const iss = s.issues[nodeId];
    if (iss?.claim) pushFlow(iss.claim, iss.id, "issue");
  }

  return {
    root: b.id,
    direction,
    ...full,
    adoptionImpacted: adoption.nodes.filter((id) => id !== b.id),
    nodeDetails,
    flowEdges,
  };
}

export type PatrolFinding = {
  kind:
    | "broken_source"
    | "stale_reference"
    | "orphan_dependency"
    | "cycle"
    | "stale_alias"
    | "expired_active"
    | "same_source_duplicate"
    | "validity_overlap";
  rootCause: string;
  version: string;
  claimId: string;
  relatedId?: string;
  detail: string;
};

export type MergedPatrolAlert = {
  rootCause: string;
  version: string;
  kinds: PatrolFinding["kind"][];
  impactedClaims: string[];
  findings: PatrolFinding[];
  notify: boolean;
  suppressedReason?: string;
};

export function patrolHealth(s: State, c: Ctx, b: Obj) {
  need(sees(c, { product: b.product, release: b.release }));
  const maxDepth = b.maxDepth ?? 16;
  const maxNodes = b.maxNodes ?? 500;
  const fullLoaded = Boolean((s as Obj).fullProductLoaded);

  const visibleClaims = values(s.claims)
    .filter(
      (x) =>
        x.product === b.product &&
        (!b.release || x.release === b.release) &&
        pathAccess(s, c, x),
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  const startOffset = b.cursor
    ? Math.max(0, visibleClaims.findIndex((x) => x.id === b.cursor))
    : 0;
  const sliced = visibleClaims.slice(startOffset, startOffset + maxNodes);
  let truncated = startOffset + sliced.length < visibleClaims.length;
  let nextCursor = truncated
    ? visibleClaims[startOffset + sliced.length]?.id
    : undefined;

  const findings: PatrolFinding[] = [];
  const activeClaims = sliced.filter((x) => x.state === "active");

  // 1. Broken sources, stale references, orphan dependencies, expired active claims
  for (const x of activeClaims) {
    const version = x.release || "*";
    for (const refId of x.refs ?? []) {
      const ev = s.evidence[refId];
      if (!ev || !sourceLive(s, ev)) {
        findings.push({
          kind: "broken_source",
          rootCause: ev?.root || refId,
          version,
          claimId: x.id,
          relatedId: refId,
          detail: "关联原始来源已撤回或失效",
        });
      }
    }
    for (const parentId of x.parents ?? []) {
      const parent = s.claims[parentId];
      if (!parent) {
        if (fullLoaded) {
          findings.push({
            kind: "orphan_dependency",
            rootCause: parentId,
            version,
            claimId: x.id,
            relatedId: parentId,
            detail: "明确依赖的上游版本不存在",
          });
        }
      } else if (pathAccess(s, c, parent) && decision(s, c, parent, x) !== "ok") {
        findings.push({
          kind: "stale_reference",
          rootCause: parent.id,
          version,
          claimId: x.id,
          relatedId: parent.id,
          detail: "明确依赖的上游版本已失效或停用",
        });
      }
    }
    if (x.until && x.until <= c.now) {
      findings.push({
        kind: "expired_active",
        rootCause: x.id,
        version,
        claimId: x.id,
        detail: "已过有效期但仍处于 active 状态",
      });
    }
  }

  // 2. Bounded cycle detection over authorized parent edges
  const cycleScan = traverseBounded({
    starts: activeClaims.map((x) => x.id),
    getEdges: (id) =>
      (s.claims[id]?.parents ?? []).map((p: string) => ({
        from: id,
        to: p,
        relation: "depends" as const,
      })),
    canVisitNode: (id) => !!s.claims[id] && pathAccess(s, c, s.claims[id]),
    maxDepth,
    maxNodes,
  });
  if (cycleScan.truncated) {
    truncated = true;
    nextCursor ??= cycleScan.nextCursor;
  }
  for (const cyc of cycleScan.cycles) {
    const cl = s.claims[cyc.from];
    findings.push({
      kind: "cycle",
      rootCause: cyc.to,
      version: cl?.release || "*",
      claimId: cyc.from,
      relatedId: cyc.to,
      detail: "依赖关系存在环路",
    });
  }

  // 3. Stale aliases pointing to non-active claims
  for (const al of values(s.aliases)) {
    const cl = s.claims[al.claim];
    if (
      cl &&
      cl.product === b.product &&
      (!b.release || cl.release === b.release) &&
      pathAccess(s, c, cl) &&
      cl.state !== "active"
    ) {
      findings.push({
        kind: "stale_alias",
        rootCause: cl.id,
        version: cl.release || "*",
        claimId: cl.id,
        relatedId: al.id,
        detail: `别名「${al.term}」指向非现行版本（${cl.state}）`,
      });
    }
  }

  // 4. Same-source duplicates within identical scope
  const dupBuckets = new Map<string, Item[]>();
  for (const x of activeClaims) {
    const rootsKey = [...(x.roots ?? [])].sort().join(",");
    if (!rootsKey) continue;
    const key = [
      x.product,
      x.release,
      x.channel ?? "",
      x.metric ?? "",
      x.cohort ?? "",
      rootsKey,
      clean(x.body),
    ].join("|");
    const arr = dupBuckets.get(key) ?? [];
    arr.push(x);
    dupBuckets.set(key, arr);
  }
  for (const arr of dupBuckets.values()) {
    if (arr.length < 2) continue;
    const anchor = arr[0];
    for (let i = 1; i < arr.length; i++) {
      findings.push({
        kind: "same_source_duplicate",
        rootCause: anchor.roots[0] || anchor.id,
        version: anchor.release || "*",
        claimId: arr[i].id,
        relatedId: anchor.id,
        detail: "同来源、同范围存在重复现行主张",
      });
    }
  }

  // 5. Validity-window half-open [from, until) overlaps within same business target group
  for (const ov of findValidityOverlaps(activeClaims)) {
    const cl = s.claims[ov.a];
    findings.push({
      kind: "validity_overlap",
      rootCause: ov.groupKey,
      version: cl?.release || "*",
      claimId: ov.b,
      relatedId: ov.a,
      detail: "同口径同范围存在有效期交叉",
    });
  }

  // Merge findings by (rootCause, version) and apply backlog/quota wake suppression.
  const wakeSuppressed = backlogged(s, b.product) || remaining(s, c) <= 0;
  const suppressedReason = wakeSuppressed
    ? "审核积压或传播额度耗尽，普通巡检唤醒已合并静默（紧急纠错与撤回通道保留）"
    : undefined;

  const grouped = new Map<string, PatrolFinding[]>();
  for (const f of findings) {
    const gk = f.rootCause + "|" + f.version;
    const arr = grouped.get(gk) ?? [];
    arr.push(f);
    grouped.set(gk, arr);
  }
  const mergedAlerts: MergedPatrolAlert[] = [...grouped.values()].map((list) => ({
    rootCause: list[0].rootCause,
    version: list[0].version,
    kinds: unique(list.map((f) => f.kind)),
    impactedClaims: unique(list.map((f) => f.claimId)),
    findings: list,
    notify: !wakeSuppressed,
    ...(suppressedReason ? { suppressedReason } : {}),
  }));

  return {
    product: b.product,
    release: b.release ?? null,
    scannedClaims: sliced.length,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
    complete: !truncated,
    wakeSuppressed,
    ...(suppressedReason ? { suppressedReason } : {}),
    findingsCount: findings.length,
    mergedAlerts,
  };
}
