import { observe } from "./telemetry.ts";
import { projectCards, cardOperations } from "./card-projection.ts";
import {
  loadDiscoveryLinks,
  projectDiscovery,
} from "./discovery-projection.ts";
import { loadTraffic, sends } from "../domain/traffic.ts";
import { backlogAlerts } from "../domain/knowledge.ts";
import { collaborative } from "../domain/assistance.ts";
import { govOps } from "../contracts/governance.ts";
import type { PoolClient } from "pg";
import {
  blank,
  hash,
  kinds,
  values,
  type Auth,
  type Obj,
  type Kind,
  type State,
} from "../domain/model.ts";
import { dictionaryVersion, prepare, clean } from "../domain/chinese.ts";
import { isLightShare } from "../domain/share-mode.ts";
import { SAFE_COMMONS_KINDS } from "../domain/commons.ts";
export type Scope = {
  op: string;
  auth: Auth;
  b: Obj;
  key: string;
  projectionNow?: number;
  collectSources?: boolean;
  granted?: Map<string, string>;
};
export async function indexClaims(
  c: PoolClient,
  tenant: string,
  ids?: string[],
) {
  if (ids && !ids.length) return;
  if (ids)
    await c.query(
      "delete from search_doc where tenant=$1 and id=any($2::text[])",
      [tenant, ids],
    );
  const input = await c.query(
    `select r.body,coalesce((select jsonb_agg(a.body->>'term') from record a where a.tenant=r.tenant and a.kind='aliases' and a.body->>'claim'=r.id),'[]'::jsonb) extra
 from record r left join search_doc d on r.tenant=d.tenant and r.id=d.id where r.tenant=$1 and r.kind='claims' and r.body->>'state' in ('active','shared') and (d.rev is distinct from $2) and ($3::text[] is null or r.id=any($3))`,
    [tenant, dictionaryVersion, ids ?? null],
  );
  for (let i = 0; i < input.rows.length; i += 300) {
    const payload = input.rows.slice(i, i + 300).map(({ body: x, extra }) => ({
      id: x.id,
      product: x.product,
      release: x.release ?? "*",
      ...prepare([
        x.id,
        x.series,
        x.topic,
        x.release,
        x.neutralTitle,
        x.scenario,
        x.subtopic,
        x.capsule?.subtopic,
        x.capsule?.stack,
        x.capsule?.symptom,
        x.capsule?.details,
        ...(x.capsule?.deadEnds ?? []),
        x.body,
        x.limits,
        x.verify,
        ...(x.aliases ?? []),
        ...(x.functions ?? []),
        ...extra,
      ]),
    }));
    await c.query(
      `insert into search_doc(tenant,id,product,release,terms,normalized,conditions,rev) select $1,id,product,release,terms,normalized,conditions,$2 from jsonb_to_recordset($3::jsonb) d(id text,product text,release text,terms text[],normalized jsonb,conditions jsonb) on conflict(tenant,id) do update set (product,release,terms,normalized,conditions,rev)=(excluded.product,excluded.release,excluded.terms,excluded.normalized,excluded.conditions,excluded.rev)`,
      [tenant, dictionaryVersion, JSON.stringify(payload)],
    );
  }
}
type ProjectionClient = {
  query(sql: string, args: unknown[]): Promise<import("pg").QueryResult>;
};
function candidatePoolLimit() {
  const raw = Number(process.env.WB_SEARCH_CANDIDATE_LIMIT || 300);
  return Number.isFinite(raw)
    ? Math.min(1000, Math.max(40, Math.floor(raw)))
    : 300;
}
function markSearchPool(s: State, poolLimit: number) {
  Object.defineProperty(s, "searchMeta", {
    value: { poolTruncated: true, poolLimit },
    configurable: true,
  });
}
export async function project(c: ProjectionClient, tenant: string, p: Scope) {
  const start = performance.now();
  const heap = process.memoryUsage().heapUsed;
  let returned = 0;
  const query = async (sql: string, args: unknown[]) => {
    const result = await c.query(sql, args);
    returned += result.rows.length;
    return result;
  };
  const metric = "projection_" + p.op;
  try {
    return await loadProjection(query, tenant, p);
  } finally {
    observe(metric + "_rows", returned);
    observe(metric + "_ms", performance.now() - start);
    // Process-wide samples, not bytes allocated by this request. GC can lower the second sample.
    observe(
      metric + "_heap_growth_bytes",
      Math.max(0, process.memoryUsage().heapUsed - heap),
    );
  }
}

async function loadProjection(
  query: (sql: string, args: unknown[]) => Promise<import("pg").QueryResult>,
  tenant: string,
  p: Scope,
) {
  const { op, auth, b, key } = p,
    s = blank();
  const runCandidatePool = async (
    scopeBtreeWhere: string,
    scopeBtreeArgs: unknown[],
    recordScopeWhere: string,
    poolLimit: number,
    terms: string[],
  ): Promise<{ ids: string[]; truncated: boolean }> => {
    const scopeRows = await query(
      `select id from search_doc where ${scopeBtreeWhere} limit ${poolLimit + 1}`,
      scopeBtreeArgs,
    );
    if (scopeRows.rows.length <= poolLimit)
      return { ids: scopeRows.rows.map((r) => String(r.id)), truncated: false };
    const innerCap = Math.min(8000, Math.max(2400, poolLimit * 8));
    let candIds: string[] = [];
    await query("savepoint wb_gin_sp", []);
    await query("set local enable_seqscan=off", []);
    await query("set local enable_indexscan=off", []);
    try {
      const r = await query(
        `select id from search_doc where tenant=$2 and terms && $1::text[] limit ${innerCap} offset 0`,
        [terms, tenant],
      );
      candIds = r.rows.map((x) => String(x.id));
    } finally {
      await query("rollback to savepoint wb_gin_sp", []).catch(() => {});
      await query("release savepoint wb_gin_sp", []).catch(() => {});
    }
    if (!candIds.length) return { ids: [], truncated: true };
    const r2 = await query(
      `select id from record where tenant=$1 and kind='claims' and id=any($2::text[]) and (${recordScopeWhere})
       order by (body->>'state'='active' and body->>'reviewedBy' is not null) desc, id desc limit ${poolLimit}`,
      [tenant, candIds, ...scopeBtreeArgs.slice(1)],
    );
    return {
      ids: r2.rows.map((x) => String(x.id)),
      truncated: r2.rows.length >= poolLimit,
    };
  };
  const read = async (
    where: string,
    args: unknown[] = [],
    table = "record",
  ) => {
    const rows = await query(
      "select kind,id,body from " +
        table +
        " where tenant=$1 and (" +
        where +
        ")",
      [tenant, ...args],
    );
    for (const { kind, id, body } of rows.rows) s[kind as Kind][id] = body;
  };
  const journal = async (where: string, args: unknown[]) => {
    await read(where, args, "journal");
    await read(where, args, "journal_archive");
  };
  const getIds = async (k: Kind, keys: (string | undefined)[]) => {
    const ids = [...new Set(keys.filter((x): x is string => !!x && !s[k][x]))];
    if (ids.length) await read("kind=$2 and id=any($3::text[])", [k, ids]);
  };
  const byClaim = async (k: Kind, ids: string[], verified = false) => {
    if (ids.length)
      await read(
        "kind=$2 and body->>'claim'=any($3::text[])" +
          (verified ? " and body->>'verified'='true'" : ""),
        [k, ids],
      );
  };
  // JIT 目录心跳与首次初始化只涉及策略与人员，不读业务记录与冷热日志。
  if (op === "jit_directory_heartbeat" || op === "jit_directory_init") {
    await read("kind in ('policies','people')");
    return s;
  }
  // 目录失败结果只更新系统策略行。
  if (op === "directory_status") {
    await read("kind='policies'");
    return s;
  }
  // Card operations load only the chain ledgers of referenced records.
  if (loadTraffic(op))
    await read(
      cardOperations.has(op)
        ? "kind='traffic' and id not like 'c-%'"
        : "kind='traffic'",
    );
  else if (!auth.web) await getIds("traffic", ["u-" + hash(auth.uid)]);
  if (
    (sends.includes(op) && (!auth.web || !!auth.agent)) ||
    ["propose", "submit_finding", "resume_draft"].includes(op) ||
    [
      "worker",
      "reconcile",
      "open_needs",
      "work_board",
      "patrol_health",
      "collab_profile",
      "manage_need",
      "register_need",
      "share_finding",
    ].includes(op)
  ) {
    const pending = await query(
      `with pending as (
         select body->>'product' product, body->>'owner' owner, coalesce((body->>'cost')::int,15) cost
         from record where tenant=$1 and kind='claims' and body->>'state'='pending'
       ), agg as (
         select product, count(*)::int waiting, sum(cost)::int minutes from pending group by 1
       ), per_owner as (
         select product, owner, count(*)::int n,
                row_number() over (partition by product order by count(*) desc, owner) rn
         from pending group by 1, 2
       )
       select agg.product, agg.waiting, agg.minutes,
              per_owner.owner as "topOwnerId", coalesce(per_owner.n, 0)::int as "topOwnerCount"
       from agg left join per_owner on per_owner.product = agg.product and per_owner.rn = 1`,
      [tenant],
    );
    Object.defineProperty(s, "backlog", {
      value: Object.fromEntries(pending.rows.map((x) => [x.product, x])),
    });
  }
  const loadBlindContext = async () => {
    const blindClaims = async (where: string, args: unknown[]) => {
      if (op !== "list_spaces") return read("kind='claims' and " + where, args);
      // The directory needs only blind-review keys, never the card text.
      const { rows } = await query(
        `select id,body->>'topic' topic,body->>'base' base,body->>'series' series,body->>'state' state
         from record where tenant=$1 and kind='claims' and ${where}`,
        [tenant, ...args],
      );
      for (const row of rows) s.claims[row.id] = row as State["claims"][string];
    };
    await read("kind in ('invites','leases') and body->>'owner'=$2", [
      auth.uid,
    ]);
    const pendingInvTopics = values(s.invites)
      .filter((x) => x.owner === auth.uid && !x.answered && x.topic)
      .map((x) => x.topic);
    if (pendingInvTopics.length) {
      await getIds("topics", pendingInvTopics);
      await read("kind='invites' and body->>'topic'=any($2::text[])", [
        pendingInvTopics,
      ]);
      await blindClaims(
        "body->>'state'='pending' and body->>'topic'=any($2::text[])",
        [pendingInvTopics],
      );
    }
    const takenLeases = values(s.leases).filter((l) => l.state === "taken");
    const leasePackets = takenLeases.map((l) => l.packet).filter(Boolean);
    if (leasePackets.length) {
      await getIds("packets", leasePackets);
      await getIds(
        "opinions",
        takenLeases.map((l) => l.id),
      );
      const packetClaims = leasePackets
        .map((pid) => s.packets[pid]?.claim)
        .filter(Boolean);
      if (packetClaims.length) {
        if (op === "list_spaces")
          await blindClaims("id=any($2::text[])", [packetClaims]);
        else await getIds("claims", packetClaims);
      }
    }
  };
  const loadCollaboration = async () => {
    await read(
      "kind in ('attempts','signals','capabilities','links','visits','followups','people','tasks','policies','agentProfiles')",
    );
    const refNow = Number(b.now || Date.now());
    const cutoff = refNow - 45 * 86400000;
    const taskArg = typeof b.task === "string" && b.task ? b.task : null;
    const needScope =
      "(body->>'state' not in ('solved','cancelled') or body->>'owner'=$2 or coalesce((body->>'at')::bigint,0) >= $3 or ($4::text is not null and body->>'task'=$4) or id in (select body->>'need' from record where tenant=$1 and kind='attempts' and body->>'need' is not null) or id in (select body->>'need' from record where tenant=$1 and kind='matches' and body->>'need' is not null))";
    await read("kind='needs' and " + needScope, [auth.uid, cutoff, taskArg]);
    await read(
      "kind='helpers' and (body->>'need' in (select body->>'id' from record where tenant=$1 and kind='needs' and " +
        needScope +
        ") or body->>'owner'=$2 or ($4::text is not null and body->>'task'=$4))",
      [auth.uid, cutoff, taskArg],
    );
    await read(
      "kind='matches' and body->>'need' in (select body->>'id' from record where tenant=$1 and kind='needs' and " +
        needScope +
        ")",
      [auth.uid, cutoff, taskArg],
    );
    await getIds("needs", [b.id, b.need]);
    if (typeof b.need === "string" && b.need)
      await read("kind='helpers' and body->>'need'=$2", [b.need]);
    if (op === "assess_finding") await getIds("matches", [b.id]);
    if (op === "register_need" && s.tasks[b.task])
      await read(
        "kind='topics' and body->>'product'=$2 and body->>'release'=$3",
        [s.tasks[b.task].product, s.tasks[b.task].release],
      );
    const subjects = [...values(s.needs), ...values(s.signals)];
    await getIds(
      "topics",
      subjects.map((a) => a.topic),
    );
    await getIds("evidence", [
      ...subjects.flatMap((a) => [...a.refs, ...Object.values(a.proofs || {})]),
      ...values(s.attempts).map((a) => a.proof),
    ]);
    await getIds(
      "claims",
      subjects.flatMap((a) => [a.claim, a.prior, a.submitted]),
    );
  };
  if (op === "worker" || op === "relay" || op === "settle" || op === "sync") {
    if (op === "settle") {
      await getIds("outbox", b.ids);
      await getIds(
        "effects",
        values(s.outbox)
          .filter((j) => j.kind === "correction")
          .map((j) => j.object),
      );
      return s;
    }
    await read("kind='policies'");
    if (op === "sync" && s.policies.system?.directorySeq >= b.seq) return s;
    if (op === "sync") {
      await read(
        "kind in ('people','topics','subscriptions','grants','invites','effects','claims','evidence','disputes')",
      );
      await getIds(
        "issues",
        values(s.effects).map((x) => x.issue),
      );
      return s;
    }
    if (op === "worker") {
      await loadCollaboration();
      const status = await query(
        "select dirty or last_sweep<$2 as sweep from upkeep where tenant=$1",
        [tenant, b.now - 21600000],
      );
      const full = !!status.rows[0]?.sweep;
      Object.defineProperty(s, "sweep", { value: full });
      await read("kind='events' and ($2 or body->>'state'<>'done')", [full]);
      await read(
        "kind='invites' and (body->>'at')::bigint<$2 and body->>'answered'='false' and body->>'escalated' is distinct from 'true'",
        [b.now - 86400000],
      );
      const affected = [
        ...new Set(values(s.events).flatMap((x) => x.affected ?? [])),
      ];
      await byClaim("issues", affected);
      if (full)
        await read(
          "kind in ('claims','evidence','effects','notices','outbox','suggestions')",
        );
      else {
        if (affected.length)
          await read("kind='effects' and body->>'incident'=any($2::text[])", [
            Object.keys(s.events),
          ]);
        if (b.send)
          await read(
            "kind='outbox' and body->>'state' not in ('done','manual') and (body->>'next')::bigint<=$2",
            [b.now],
          );
      }
    } else await getIds("outbox", [b.id]);
    await read("kind='people'");
    if (op === "worker" && !(s as Obj).sweep) {
      // 到期队列不含有效租约、已完成或人工记录，生成本小时告警前按 ID 补齐。
      const ids = backlogAlerts(s, b.now).map((alert) => alert.id);
      await getIds("notices", ids);
      await getIds("outbox", ids);
    }
    const jobs = values(s.outbox);
    if (op === "relay") {
      const invites = jobs.filter((j) => j.kind === "direct_invite");
      await getIds(
        "needs",
        invites.map((j) => j.need),
      );
      await getIds(
        "tasks",
        values(s.needs).map((n) => n.task),
      );
      if (invites.length)
        await read("kind='helpers' and body->>'need'=any($2::text[])", [
          invites.map((j) => j.need),
        ]);
    }
    await getIds(
      "effects",
      jobs.filter((j) => j.kind === "correction").map((j) => j.object),
    );
    await getIds(
      "topics",
      [...jobs, ...values(s.invites)].map((j) => j.topic),
    );
    await getIds(
      "issues",
      values(s.effects).map((e) => e.issue),
    );
    await getIds("claims", [
      ...jobs.map((j) => j.object),
      ...values(s.issues).map((i) => i.claim),
    ]);
    for (let frontier = values(s.claims); frontier.length;) {
      const ids = [
        ...new Set(
          frontier.flatMap((x) => [...x.parents, ...x.mentions, ...x.rebuts]),
        ).values(),
      ].filter((k) => !s.claims[k]);
      await getIds("claims", ids);
      frontier = ids.map((k) => s.claims[k]).filter(Boolean);
    }
    await getIds(
      "evidence",
      [...values(s.claims), ...values(s.topics)].flatMap((x) => x.refs),
    );
    for (let frontier = values(s.evidence); frontier.length;) {
      const keys = frontier
        .map((x) => x.origin)
        .filter((k) => k && !s.evidence[k]);
      await getIds("evidence", keys);
      frontier = keys.map((k) => s.evidence[k]).filter(Boolean);
    }
    return s;
  }
  const point =
    op === "request_status"
      ? hash(
          [auth.uid, auth.client, auth.agent, b.action, b.requestId].join("|"),
        )
      : key;
  if (b.request || op === "request_status")
    await journal("kind='ops' and id=$2", [point]);
  const prev = s.ops[point];
  if (
    collaborative(op) &&
    !["submit_finding", "collaboration_metrics"].includes(op)
  ) {
    await loadCollaboration();
    await read("kind='notices' and body->>'need' is not null");
    await read("kind='grants' and body->>'owner'=$2", [auth.uid]);
    const colGrantAgents = values(s.grants)
      .map((g) => g.agentProfileId)
      .filter(Boolean);
    if (colGrantAgents.length) await getIds("agentProfiles", colGrantAgents);
    await getIds("agentProfiles", [
      ...(b.targetAgentIds || []),
      ...values(s.needs).flatMap((n) => [
        ...(n.targetAgentIds || []),
        n.agentProfileId,
      ]),
      ...values(s.helpers).map((h) => h.agentProfileId),
    ]);
    if (b.need && s.needs[b.need]?.visibility === "direct") {
      const tid = s.needs[b.need].topic;
      if (tid) {
        await getIds("topics", [tid]);
        await read("kind='messages' and body->>'topic'=$2", [tid]);
        await read("kind='invites' and body->>'topic'=$2", [tid]);
      }
    }
    if (b.topic) {
      await getIds("topics", [b.topic]);
      await read("kind='invites' and body->>'topic'=$2", [b.topic]);
    }
    if (op === "work_board")
      await read("kind in ('evidence','issues') and body->>'task'=$2", [
        b.task,
      ]);
    if (op === "follow_up") await getIds("issues", [b.id]);
    if (op === "review_fit") await loadBlindContext();
    await getIds("claims", [
      ...values(s.issues).map((a) => a.claim),
      b.prior,
      b.claim,
      op === "review_fit" ? b.id : undefined,
    ]);
    for (let front = values(s.claims); front.length;) {
      const keys = [
        ...new Set<string>(
          front.flatMap((a) => [...a.parents, ...a.mentions, ...a.rebuts]),
        ),
      ].filter((id) => !s.claims[id]);
      await getIds("claims", keys);
      front = keys.map((id) => s.claims[id]).filter(Boolean);
    }
    await byClaim("disputes", Object.keys(s.claims));
    await getIds(
      "evidence",
      [...values(s.claims), ...values(s.topics)]
        .flatMap((x) => x.refs || [])
        .concat(b.refs || [], b.proof ? [b.proof] : []),
    );
    for (let front = values(s.evidence); front.length;) {
      const keys = front
        .map((a) => a.origin)
        .filter((id) => id && !s.evidence[id]);
      await getIds("evidence", keys);
      front = keys.map((id) => s.evidence[id]).filter(Boolean);
    }
    return s;
  }
  if (govOps.includes(op)) {
    await read(
      "kind in ('policies','people','tasks','grants','agentProfiles','reviewRules','reviewPrefs','packets','leases','opinions','jobs','proofs','licenses','limitedUses','rulings','lineage','govEvents')",
    );
    if (b.need) await getIds("needs", [b.need]);
    await getIds("claims", [
      prev?.claim,
      op === "open_review" ? b.id : undefined,
      ...values(s.packets).map((x) => x.claim),
    ]);
    for (
      let depth = 0, front = values(s.claims);
      front.length && depth < 302;
      depth++
    ) {
      const next = [
        ...new Set<string>(
          front.flatMap((x) => [...x.parents, ...x.mentions, ...x.rebuts]),
        ),
      ].filter((id) => !s.claims[id]);
      await getIds("claims", next);
      front = next.map((id) => s.claims[id]).filter(Boolean);
    }
    await byClaim("disputes", Object.keys(s.claims));
    let evIds: (string | undefined)[] = [
      prev?.evidence,
      op === "record_lineage" ? b.id : undefined,
      b.proof,
      ...(b.refs ?? []),
      ...(b.inputs ?? []),
      ...(s.needs[b.need]?.refs ?? []),
      ...values(s.packets).flatMap((x) => x.refs ?? []),
      ...values(s.opinions).flatMap((x) => x.refs ?? []),
      ...values(s.claims).flatMap((x) => x.refs ?? []),
    ];
    for (let depth = 0; evIds.length && depth < 302; depth++) {
      await getIds("evidence", evIds);
      const next = new Set<string>();
      for (const e of values(s.evidence)) {
        if (e.origin && !s.evidence[e.origin]) next.add(e.origin);
        for (const k of s.lineage[e.id]?.inputs ?? [])
          if (k && !s.evidence[k]) next.add(k);
      }
      evIds = [...next];
    }
    return s;
  }
  if (op === "patrol_health" || op === "impact_graph") {
    await read(
      "kind='policies' or (kind='people' and id=$2) or (kind='tasks' and body->>'owner'=$2) or (kind='grants' and body->>'owner'=$2)",
      [auth.uid],
    );
    let product: string | undefined = b.product;
    if (op === "impact_graph") {
      await getIds("claims", [b.id]);
      await getIds("evidence", [b.id]);
      product = s.claims[b.id]?.product || s.evidence[b.id]?.product;
    }
    if (product) {
      if (op === "patrol_health") {
        // Push optional release filter and keyset pagination into SQL to avoid full-product scans on large tenants.
        const maxNodes = Math.min(5000, Math.max(1, Number(b.maxNodes ?? 500)));
        const sqlLimit = maxNodes + 1;
        const claimRows = await query(
          "select id,body from record where tenant=$1 and kind='claims' and body->>'product'=$2 and ($3::text is null or body->>'release'=$3) and ($4::text is null or id>=$4) order by id limit $5",
          [tenant, product, b.release ?? null, b.cursor ?? null, sqlLimit],
        );
        for (const row of claimRows.rows) s.claims[row.id] = row.body;
        const fullLoaded =
          !b.release && !b.cursor && claimRows.rows.length <= maxNodes;
        Object.defineProperty(s, "fullProductLoaded", { value: fullLoaded });
        await byClaim("aliases", Object.keys(s.claims));
        await byClaim("disputes", Object.keys(s.claims));
      } else {
        await read(
          "kind in ('claims','evidence','disputes') and body->>'product'=$2",
          [product],
        );
      }
      // Resolve parent/mention/rebut closure so pathAccess never fails on unloaded upstream nodes.
      for (
        let depth = 0, front = values(s.claims);
        front.length && depth < 64;
        depth++
      ) {
        const next = [
          ...new Set<string>(
            front.flatMap((x) => [...x.parents, ...x.mentions, ...x.rebuts]),
          ),
        ].filter((id) => !s.claims[id]);
        if (!next.length) break;
        await getIds("claims", next);
        front = next.map((id) => s.claims[id]).filter(Boolean);
      }
      let ev = values(s.claims).flatMap((x) => x.refs ?? []);
      for (let depth = 0; ev.length && depth < 64; depth++) {
        await getIds("evidence", ev);
        ev = ev
          .map((k) => s.evidence[k]?.origin)
          .filter((k) => k && !s.evidence[k]);
      }
      if (op === "impact_graph") {
        // Only fetch issues linked to claims reachable from b.id via record_claim index (never dump 100k product issues).
        const maxNodes = Math.min(5000, Math.max(1, Number(b.maxNodes ?? 200)));
        const down = new Map<string, string[]>();
        const addEdge = (from: string, to: string) => {
          const list = down.get(from) ?? [];
          list.push(to);
          down.set(from, list);
        };
        for (const x of values(s.claims)) {
          for (const p of [
            ...(x.parents ?? []),
            ...(x.mentions ?? []),
            ...(x.rebuts ?? []),
            ...(x.refs ?? []),
          ])
            addEdge(p, x.id);
        }
        for (const e of values(s.evidence))
          if (e.origin) addEdge(e.origin, e.id);
        const reachableClaims = new Set<string>();
        const seen = new Set<string>([b.id]);
        const queue = [b.id];
        for (
          let head = 0;
          head < queue.length && seen.size <= maxNodes * 2;
          head++
        ) {
          const cur = queue[head];
          if (s.claims[cur]) reachableClaims.add(cur);
          const nexts: string[] = [...(down.get(cur) ?? [])];
          const cl = s.claims[cur];
          if (cl)
            nexts.push(
              ...(cl.parents ?? []),
              ...(cl.mentions ?? []),
              ...(cl.rebuts ?? []),
            );
          for (const n of nexts) {
            if (!seen.has(n)) {
              seen.add(n);
              queue.push(n);
            }
          }
        }
        await byClaim("issues", [...reachableClaims]);
      }
    }
    return s;
  }
  if (["community_map", "agent_directory", "help_plaza"].includes(op)) {
    if (op === "help_plaza") {
      await read(
        "kind in ('policies','people','agentProfiles','topics','matches','packets','opinions') or (kind='tasks' and body->>'owner'=$2) or (kind='grants' and body->>'owner'=$2)",
        [auth.uid],
      );
      const hpCutoff = Date.now() - 45 * 86400000;
      await read(
        "kind='needs' and (body->>'state' not in ('solved','cancelled') or coalesce((body->>'at')::bigint,0) >= $2)",
        [hpCutoff],
      );
      await read(
        "kind='helpers' and (body->>'state' in ('working','offered') or body->>'owner'=$2)",
        [auth.uid],
      );
    } else {
      await read(
        "kind in ('policies','people','agentProfiles','topics','needs','helpers','matches','packets','opinions') or (kind='tasks' and body->>'owner'=$2) or (kind='grants' and body->>'owner'=$2)",
        [auth.uid],
      );
    }
    if (op === "agent_directory") {
      const tReq = b.task ? s.tasks[b.task] : undefined;
      const scopeProduct = b.product || tReq?.product;
      const ranked = !!(
        b.task ||
        b.product ||
        b.query ||
        b.subtopic ||
        b.subject ||
        b.stack?.length
      );
      if (ranked) {
        if (scopeProduct) {
          await read("kind='tasks' and body->>'product'=$2", [scopeProduct]);
          await read("kind='capabilities' and body->>'product'=$2", [
            scopeProduct,
          ]);
          await read("kind='attempts' and body->>'product'=$2", [scopeProduct]);
        } else {
          await read("kind in ('tasks','capabilities','attempts')");
        }
        await getIds(
          "signals",
          values(s.attempts).map((a) => a.signal),
        );
        await getIds("evidence", [
          ...values(s.attempts).map((a) => a.proof),
          ...values(s.signals).flatMap((f) => f.refs || []),
        ]);
      }
    }
    await loadBlindContext();
    const user = s.people[auth.uid];
    const commonsProds = values(s.policies)
      .filter((p) => p.id !== "system" && p.spaceKind === "commons")
      .map((p) => p.id);
    const products: string[] = [
      ...new Set([
        ...(auth.commonsOnly ? [] : (user?.products ?? [])),
        ...commonsProds,
      ]),
    ];
    if (products.length) {
      await read(
        "kind='claims' and body->>'product'=any($2::text[]) and body->>'state' in ('active','paused','withdrawn','superseded')",
        [products],
      );
      const claimKeys = Object.keys(s.claims);
      for (
        let depth = 0, front = values(s.claims);
        front.length && depth < 64;
        depth++
      ) {
        const next = [
          ...new Set<string>(
            front.flatMap((x) => [
              ...(x.parents ?? []),
              ...(x.mentions ?? []),
              ...(x.rebuts ?? []),
            ]),
          ),
        ].filter((k) => !s.claims[k]);
        if (!next.length) break;
        await getIds("claims", next);
        front = next.map((k) => s.claims[k]).filter(Boolean);
      }
      await byClaim("disputes", Object.keys(s.claims));
      if (op !== "help_plaza") {
        await byClaim("issues", claimKeys, true);
        await getIds(
          "tasks",
          values(s.issues).map((r) => r.task),
        );
      }
      let ev = [
        ...values(s.claims).flatMap((x) => x.refs ?? []),
        ...values(s.topics).flatMap((q) => q.refs ?? []),
        ...values(s.needs).flatMap((n) => n.refs ?? []),
      ];
      for (let depth = 0; ev.length && depth < 64; depth++) {
        await getIds("evidence", ev);
        ev = ev
          .map((k) => s.evidence[k]?.origin)
          .filter((k) => k && !s.evidence[k]);
      }
    }
    return s;
  }
  if (auth.task) await getIds("capabilities", [auth.task]);
  if (
    ["search_suggestions", "submit_suggestion", "manage_suggestion"].includes(
      op,
    )
  ) {
    await read(
      "kind='suggestions' or kind='policies' or (kind='people' and id=$2) or (kind in ('grants','tasks','agentProfiles') and body->>'owner'=$2)",
      [auth.uid],
    );
    return s;
  }
  // Both public search and the space directory need the same access and blind-review context.
  const loadDiscovery = async (questions: boolean) => {
    const products = values(s.policies)
      .filter(
        (x) =>
          x.spaceKind === "commons" &&
          x.openToAll !== false &&
          !x.archived &&
          !x.frozen,
      )
      .map((x) => x.id);
    if (questions) {
      await read("kind='topics' and body->>'product'=any($2::text[])", [
        products,
      ]);
      await read(
        "kind='needs' and body->>'visibility'='open' and body->>'product'=any($2::text[])",
        [products],
      );
      await getIds(
        "tasks",
        values(s.needs).map((n) => n.task),
      );
      await getIds(
        "people",
        values(s.needs).map((n) => n.owner),
      );
      await read("kind='invites' and body->>'owner'=$2", [auth.uid]);
      return;
    }
    // Candidate selection stays inside the requested domain slice. publicCards only
    // accepts cards from these spaces, in these structural states, so narrowing here
    // drops other domains' records and evidence without changing any visible card.
    const readDiscoveryClaims = async () => {
      const args: unknown[] = [products];
      const bind = (value: unknown) => {
        args.push(value);
        return "$" + (args.length + 1);
      };
      let where =
        "kind='claims' and body->>'product'=any($2::text[])" +
        " and body->>'state' in ('active','shared')" +
        " and body->>'kind'=any(" +
        bind([...SAFE_COMMONS_KINDS]) +
        "::text[])" +
        " and coalesce(body->>'group','')='' and coalesce(body->>'privateTo','')=''" +
        " and coalesce(body->>'restricted','false')<>'true'" +
        " and (case when jsonb_typeof(body->'limitedInputs')='array'" +
        " then jsonb_array_length(body->'limitedInputs') else 0 end)=0";
      if (op === "search_commons") {
        // Browsing a domain also reaches the cards cross-listed into it.
        if (b.product !== undefined && b.product !== null && String(b.product))
          where +=
            " and (body->>'product'=" +
            bind(String(b.product)) +
            " or (body->'relatedSpaces') ? " +
            bind(String(b.product)) +
            ")";
        if (
          b.subtopic !== undefined &&
          b.subtopic !== null &&
          String(b.subtopic)
        )
          where +=
            " and (body->>'subtopic'=" +
            bind(String(b.subtopic)) +
            " or body->'capsule'->>'subtopic'=" +
            bind(String(b.subtopic)) +
            ")";
        const series = (Array.isArray(b.series) ? b.series : [])
          .map((x) => String(x))
          .filter(Boolean);
        if (series.length) {
          const sr = bind(series);
          where += ` and (body->>'series'=any(${sr}::text[]) or id=any(${sr}::text[]))`;
        }
        if (b.topic !== undefined && b.topic !== null && String(b.topic)) {
          const topicId = String(b.topic);
          await getIds("topics", [topicId]);
          const tp = bind(topicId);
          const refs = (s.topics[topicId]?.refs ?? []).filter(Boolean);
          where += refs.length
            ? ` and (body->>'topic'=${tp} or (body->'refs') ?| ${bind(refs)}::text[])`
            : ` and body->>'topic'=${tp}`;
        }
      }
      if (
        op === "list_spaces" ||
        b.mode === "browse" ||
        b.cursor !== undefined
      ) {
        if (!p.collectSources) await loadBlindContext();
        const ids = await projectDiscovery(query, tenant, s, p, where, args);
        if (op === "list_spaces") s.claims = Object.create(null);
        else await getIds("claims", ids);
        return;
      }
      await read(where, args);
    };
    const rawQ = String(b.query || "").trim();
    const canSqlPrefilter =
      process.env.WB_COMMONS_SQL_PREFILTER !== "0" &&
      op === "search_commons" &&
      rawQ &&
      b.mode !== "browse" &&
      b.cursor === undefined &&
      !b.topic &&
      !(Array.isArray(b.series) && b.series.length);
    let prefetched = false;
    const qCleanForEntity = clean(rawQ);
    const isEntityQuery =
      qCleanForEntity &&
      values(s.policies).some(
        (p) =>
          p.spaceKind === "commons" &&
          [p.id, p.name, ...(p.aliases ?? [])].some(
            (v) => v && clean(String(v)) === qCleanForEntity,
          ),
      );
    if (canSqlPrefilter && !isEntityQuery && products.length) {
      const terms = prepare([rawQ]).terms;
      if (terms.length) {
        const preLimit = Math.min(
          1200,
          Math.max(600, Number(b.limit || 10) * 40),
        );
        const found = await runCandidatePool(
          "tenant=$1 and product=any($2::text[])",
          [tenant, products],
          "body->>'product'=any($3::text[])",
          preLimit,
          terms,
        );
        await getIds("claims", [...found.ids, rawQ]);
        prefetched = true;
        if (found.truncated) markSearchPool(s, preLimit);
      }
    }
    if (!prefetched) await readDiscoveryClaims();
    if (op === "list_spaces" || (s as Obj).discoveryRefs) return;
    await loadDiscoveryLinks(query, tenant, s);
    if (!(s as Obj).browsePage) await loadBlindContext();
  };
  if (op === "search_commons" || op === "search_open_questions") {
    await read(
      "kind='policies' or (kind='people' and id=$2) or (kind in ('grants','tasks','agentProfiles') and body->>'owner'=$2)",
      [auth.uid],
    );
    await loadDiscovery(op === "search_open_questions");
    if (b.topic) await getIds("topics", [b.topic]);
    return s;
  }
  if (cardOperations.has(op)) {
    await projectCards(s, p, prev, {
      read,
      journal,
      getIds,
      byClaim,
      loadBlindContext,
      query,
      tenant,
    });
    return s;
  }
  const basic = [
    "traffic_status",
    "traffic_appeal",
    "traffic_decide",
    "traffic_policy",
    "create_task",
    "subscribe",
    "skills",
    "delegate",
    "revoke_grant",
    "manage_agent",
    "setup_agent_profile",
    "list_spaces",
    "configure_space",
    "channels",
    "configure_metric",
    "freeze",
    "risk",
    "resolve_risk",
    "discard_draft",
    "capture_draft",
    "save_favorite",
  ];
  const thread = [
    "list_topics",
    "read_thread",
    "attachment",
    "evidence_detail",
    "moderate",
    "topic_state",
  ];
  const personal = [
    "home",
    "inbox",
    "inbox_page",
    "acknowledge",
    "impact",
    "delivery_check",
  ];
  const fetch = [
    "checkout_knowledge",
    "search_knowledge",
    "inspect_knowledge",
    "revalidate",
    "cite",
    "bind_artifact",
    "report_outcome",
    "verify_outcome",
    "request_status",
    "history",
    "add_alias",
    "source_release",
    "list_favorites",
  ];
  const writing = [
    "ask",
    "reply",
    "supplement",
    "evidence",
    "publish_draft",
  ].includes(op);
  const targeted =
    writing ||
    basic.includes(op) ||
    thread.includes(op) ||
    fetch.includes(op) ||
    personal.includes(op);
  if (!targeted) {
    const all = kinds.filter((k) => !["ops", "audit", "issues"].includes(k));
    await read("kind=any($2::text[])", [all]);
    if (
      [
        "operations",
        "handover",
        "retry_delivery",
        "collaboration_metrics",
      ].includes(op)
    )
      await read("kind='issues' and body->>'product'=$2", [b.product]);
    if (op === "handover")
      await journal(
        "kind='audit' and body->>'op'='review' and body->>'product'=$2",
        [b.product],
      );
    else if (
      [
        "propose",
        "resume_draft",
        "submit_finding",
        "capacity",
        "operations",
      ].includes(op)
    )
      await journal(
        "kind='audit' and body->>'op'='review' and body->>'slot'=$2",
        [
          String(
            Math.floor(((p.b._clock ?? Date.now()) + 259200000) / 604800000),
          ),
        ],
      );
    return s;
  }
  const allUsers = [
    "manage_agent",
    "setup_agent_profile",
    "traffic_status",
    "traffic_decide",
    "home",
    "skills",
    "moderate",
    "risk",
    "acknowledge",
    "ask",
    "configure_space",
  ].includes(op);
  await read(
    "kind='policies' or (kind='people' and ($2::boolean or id=$3)) or (kind='tasks' and body->>'owner'=$3) or (kind='grants' and body->>'owner'=$3)",
    [allUsers, auth.uid],
  );
  if (op === "setup_agent_profile") {
    await read("kind='agentProfiles'");
    if (b.action === "bind" || b.action === "create") {
      await read(
        "kind='needs' and body->>'owner'=$2 and body->>'visibility'='direct'",
        [auth.uid],
      );
      await getIds(
        "topics",
        values(s.needs).map((n) => n.topic),
      );
      await read(
        "kind='notices' and body->>'owner'=$2 and body->>'need' is not null",
        [auth.uid],
      );
    }
  } else if (op === "manage_agent") await read("kind='agentProfiles'");
  else {
    const grantAgentIds = values(s.grants)
      .map((g) => g.agentProfileId)
      .filter(Boolean);
    if (b.agentProfileId) grantAgentIds.push(b.agentProfileId);
    if (auth.agentProfileId) grantAgentIds.push(auth.agentProfileId);
    if (grantAgentIds.length) await getIds("agentProfiles", grantAgentIds);
  }
  if (op === "risk")
    await read(
      "kind='feedback' and body->>'kind'='risk' and body->>'owner'=$2",
      [auth.uid],
    );
  const t = s.tasks[b.task];
  let claimIds: string[] = [prev?.claim],
    evidence: string[] = [prev?.evidence],
    topics: string[] = [prev?.topic];
  if (op === "list_spaces" || op === "home") {
    const ext = Boolean(auth.external || auth.commonsOnly);
    const uGroups: string[] = Array.isArray(s.people[auth.uid]?.groups)
      ? s.people[auth.uid].groups
      : [];
    const lightProducts = values(s.policies)
      .filter((p) => p.id !== "system" && isLightShare(s, p.id))
      .map((p) => p.id);
    const [claimCounts, needCounts] = await Promise.all([
      query(
        "select body->>'product' product,count(*)::int n from record where tenant=$1 and kind='claims' and ((body->>'state'='active' and body->>'reviewedBy' is not null) or (body->>'state'='shared' and body->>'product'=any($5::text[]))) and ($2::boolean = false or coalesce(body->>'restricted','false')<>'true') and (body->>'group' is null or body->>'group'=any($3::text[])) and (body->>'privateTo' is null or body->>'privateTo'=$4) group by 1",
        [tenant, ext, uGroups, auth.uid, lightProducts],
      ),
      query(
        "select body->>'product' product,count(*)::int n from record where tenant=$1 and kind='needs' and body->>'state' not in ('solved','cancelled') and (body->>'owner'=$2 or coalesce(body->>'visibility','open')<>'private') and coalesce(body->>'visibility','open')<>'direct' and (body->>'group' is null or body->>'group'=any($3::text[])) and (body->>'privateTo' is null or body->>'privateTo'=$2) group by 1",
        [tenant, auth.uid, uGroups],
      ),
    ]);
    Object.defineProperty(s, "spaceStats", {
      value: {
        claims: Object.fromEntries(
          claimCounts.rows.map((r) => [r.product, Number(r.n)]),
        ),
        needs: Object.fromEntries(
          needCounts.rows.map((r) => [r.product, Number(r.n)]),
        ),
      },
    });
  }
  if (op === "list_spaces") {
    if (b.spaceKind !== "business") await loadDiscovery(false);
    return s;
  }
  if (op === "subscribe")
    await read("kind='subscriptions' and body->>'owner'=$2", [auth.uid]);
  if (op === "save_favorite" || op === "list_favorites") {
    await read("kind='favorites' and body->>'owner'=$2", [auth.uid]);
    const inputSeries = Array.isArray(b.series)
      ? b.series.map(String)
      : b.series
        ? [String(b.series)]
        : [];
    const favSeries = [
      ...new Set(
        inputSeries.length
          ? inputSeries
          : op === "list_favorites"
            ? values(s.favorites).map((x) => String(x.series || ""))
            : [],
      ),
    ].filter(Boolean);
    if (favSeries.length)
      await read("kind='claims' and body->>'series'=any($2::text[])", [
        favSeries,
      ]);
    await loadBlindContext();
  }
  if (op === "discard_draft") await getIds("drafts", [b.id]);
  if (op === "capture_draft") {
    await read("kind='drafts' and body->>'owner'=$2", [auth.uid]);
    if (b.topic) topics.push(b.topic);
    if (b.refs?.length) evidence.push(...b.refs);
  }
  if (["risk", "resolve_risk"].includes(op)) {
    const risk = b.id ?? hash(auth.uid + "|" + b.body);
    await getIds("feedback", [risk]);
    if (op === "risk")
      await read("kind in ('notices','outbox') and body->>'object'=$2", [risk]);
  }
  if (writing) {
    if (op === "publish_draft") await getIds("drafts", [b.id]);
    const topic = b.topic || s.drafts[b.id]?.topic;
    if (topic) topics.push(topic);
    if (op === "ask" && t) {
      await read(
        "kind='topics' and body->>'product'=$2 and body->>'release'=$3",
        [t.product, t.release],
      );
      await read("kind='subscriptions'");
    }

    const matches = [
      ...new Set([...topics, ...Object.keys(s.topics)].filter(Boolean)),
    ];
    await read(
      "kind='messages' and (body->>'topic'=any($2::text[]) or (body->>'owner'=$3 and (body->>'at')::bigint>$4))",
      [matches, auth.uid, Date.now() - 3600000],
    );
    await read(
      "kind='invites' and (body->>'topic'=any($2::text[]) or body->>'owner'=$3)",
      [matches, auth.uid],
    );
    if (b.source)
      await read(
        "kind='evidence' and body->>'source'=$2 and body->>'revision'=$3",
        [b.source, b.revision],
      );
    evidence.push(b.origin, ...(b.refs ?? []));
    for (const e of values(s.evidence)) evidence.push(e.origin);
  }
  if (thread.includes(op)) {
    if (op === "list_topics") await read("kind='topics'");
    if (op === "attachment") {
      await getIds("messages", [b.id]);
      topics.push(s.messages[b.id]?.topic);
    }
    if (["evidence_detail", "attachment"].includes(op)) evidence.push(b.id);
    if (["read_thread", "moderate", "topic_state"].includes(op)) {
      topics.push(b.topic || b.id);
      await read("kind='messages' and body->>'topic'=$2", [b.topic || b.id]);
    }
    if (op === "moderate") await read("kind='subscriptions'");
  }
  if (personal.includes(op)) {
    if (op === "home") {
      await read(
        "kind in ('topics','agentProfiles') or (kind in ('subscriptions','drafts') and body->>'owner'=$2)",
        [auth.uid],
      );
      if (auth.web)
        await read(
          "kind='claims' and body->>'owner'=$2 and body->>'state' in ('shared','active')",
          [auth.uid],
        );
    }
    if (op === "home") {
      const recent = await query(
        "select body from record where tenant=$1 and kind='notices' and body->>'owner'=$2 order by coalesce((body->>'cursor')::bigint,0) desc, id collate \"C\" desc limit 200",
        [tenant, auth.uid],
      );
      for (const r of recent.rows) {
        const n = r.body as Obj & { id: string };
        s.notices[n.id] = n;
      }
      // Older pending rows need only the fields used by the visibility checks.
      if (auth.web && recent.rows.length === 200) {
        const older = await query(
          `select id, body->>'owner' as owner, body->>'kind' as kind,
                  body->>'topic' as topic, body->>'object' as object,
                  (body->>'cursor')::bigint as cursor
           from record where tenant=$1 and kind='notices' and body->>'owner'=$2
             and body->>'state'='pending' and not (id=any($3::text[]))`,
          [tenant, auth.uid, Object.keys(s.notices)],
        );
        for (const row of older.rows)
          s.notices[row.id] = {
            ...row,
            cursor: Number(row.cursor),
            state: "pending",
            countOnly: true,
          };
      }
    } else if (op !== "impact" && op !== "delivery_check")
      await read("kind='notices' and body->>'owner'=$2", [auth.uid]);
    if (op === "inbox" || op === "inbox_page" || op === "home")
      await read("kind='helpers' and body->>'owner'=$2", [auth.uid]);
    await read("kind='effects' and body->>'owner'=$2", [auth.uid]);
    if (op === "impact" || op === "delivery_check")
      await read("kind='issues' and body->>'owner'=$2", [auth.uid]);
    if (op === "delivery_check") {
      // 本人发放记录关联的纠错可能由复核岗负责，按记录编号定向读取并补齐任务与责任人。
      const ownIssues = values(s.issues);
      const issueIds = ownIssues.map((x) => x.id);
      if (issueIds.length)
        await read("kind='effects' and body->>'issue' = any($2::text[])", [
          issueIds,
        ]);
      await getIds(
        "tasks",
        ownIssues.map((x) => x.task),
      );
      await getIds(
        "people",
        values(s.effects)
          .map((x) => x.owner)
          .filter((k) => k && k !== "unassigned"),
      );
    }
    await getIds(
      "issues",
      values(s.effects).map((x) => x.issue),
    );
    for (const n of values(s.notices)) {
      if (n.topic) topics.push(n.topic);
      else if (!["risk", "correction"].includes(n.kind))
        claimIds.push(n.object);
    }
  }
  if (fetch.includes(op)) {
    if (["checkout_knowledge", "request_status"].includes(op))
      await read("kind='issues' and body->>'key'=$2", [point]);
    if (
      [
        "cite",
        "bind_artifact",
        "report_outcome",
        "verify_outcome",
        "revalidate",
      ].includes(op)
    )
      await getIds("issues", [b.id]);
    if (op === "verify_outcome")
      await getIds(
        "tasks",
        values(s.issues).map((r) => r.task),
      );
    if (
      ["history", "source_release", "add_alias", "checkout_knowledge"].includes(
        op,
      )
    )
      claimIds.push(b.id);
    if (op === "inspect_knowledge") {
      if (b.issue) await getIds("issues", [b.issue]);
      if (b.id) {
        await getIds("claims", [b.id]);
        if (s.claims[b.id])
          await read("kind='claims' and body->>'series'=$2", [
            s.claims[b.id].series,
          ]);
      } else if (b.series) {
        await read("kind='claims' and body->>'series'=$2", [b.series]);
      }
      const issueClaim = b.issue ? s.issues[b.issue]?.claim : undefined;
      if (issueClaim && !s.claims[issueClaim]) claimIds.push(issueClaim);
      const baseIds = values(s.claims)
        .map((x) => x.base)
        .filter((k): k is string => !!k && !s.claims[k]);
      if (baseIds.length) await getIds("claims", baseIds);
      const repSeries = [
        ...new Set(
          values(s.claims)
            .map((x) => x.replacementSeries)
            .filter((k): k is string => !!k),
        ),
      ];
      for (const rep of repSeries)
        await read("kind='claims' and body->>'series'=$2", [rep]);
      await byClaim("issues", Object.keys(s.claims));
      await byClaim("feedback", Object.keys(s.claims));
      const reviewerIds = values(s.claims)
        .flatMap((x) => [x.reviewedBy, x.owner])
        .filter(Boolean);
      if (reviewerIds.length) await getIds("people", reviewerIds);
    }
    if (
      [
        "search_knowledge",
        "checkout_knowledge",
        "inspect_knowledge",
        "revalidate",
      ].includes(op)
    )
      await loadBlindContext();
    if (op === "history") {
      await getIds("claims", [b.id]);
      if (s.claims[b.id])
        await read("kind='claims' and body->>'series'=$2", [
          s.claims[b.id].series,
        ]);
      await journal(
        "kind='audit' and body->>'op'='review' and body->>'subject'=$2",
        [b.id],
      );
    }
    if (
      t &&
      (op === "search_knowledge" ||
        (op === "checkout_knowledge" && !b.id && !values(s.issues).length))
    ) {
      const wantExtraStates =
        op === "search_knowledge" &&
        (b.includeBlocked === true ||
          Boolean(b.status && b.status !== "active") ||
          Boolean(b.releases?.length));
      const isCommonsTask = s.policies[t.product]?.spaceKind === "commons";
      const commonsProds = values(s.policies)
        .filter((p) => p.id !== "system" && p.spaceKind === "commons")
        .map((p) => p.id);
      const lightProd = isLightShare(s, t.product);
      if (op === "search_knowledge" && b.topic) {
        // Topic scope precedes both the text shortlist and the final result limit.
        topics.push(b.topic);
        await read(
          "kind='claims' and body->>'product'=$2 and body->>'topic'=$3 and body->>'release' in ($4,'*')",
          [t.product, b.topic, t.release],
        );
      } else if (wantExtraStates) {
        const statesSql = lightProd
          ? "('active','shared','paused','withdrawn','superseded','deprecated','redacted')"
          : "('active','paused','withdrawn','superseded','deprecated','redacted')";
        if (b.releases?.length) {
          await read(
            `kind='claims' and body->>'product'=$2 and body->>'state' in ${statesSql} and (body->>'release'=any($3::text[]) or body->>'release'='*' or body->>'release'='通用')`,
            [t.product, b.releases],
          );
        } else if (
          isCommonsTask &&
          (t.release === "通用" || t.release === "*")
        ) {
          await read(
            `kind='claims' and body->>'product'=$2 and body->>'state' in ${statesSql}`,
            [t.product],
          );
        } else {
          await read(
            `kind='claims' and body->>'product'=$2 and body->>'state' in ${statesSql} and (body->>'release'=$3 or body->>'release'='*' or ($4::boolean and body->>'release'='通用'))`,
            [t.product, t.release, isCommonsTask],
          );
        }
      } else {
        const cfg = s.policies[t.product],
          q = clean(b.query || "");
        const broad =
          !q ||
          [t.product, t.release, cfg?.name, ...(cfg?.aliases ?? [])].some(
            (x) => x && clean(x) === q,
          );
        // A shortlist may drop the second possible answer. Never use it to decide automatic issuance.
        if (op === "checkout_knowledge" || broad)
          await read(
            lightProd && op === "search_knowledge"
              ? "kind='claims' and body->>'product'=$2 and body->>'state' in ('active','shared')"
              : "kind='claims' and body->>'product'=$2 and body->>'state'='active'",
            [t.product],
          );
        else if (isCommonsTask) {
          const terms = prepare([b.query]).terms;
          const allRel = t.release === "通用" || t.release === "*";
          const poolLimit = candidatePoolLimit();
          if (terms.length) {
            const found = await runCandidatePool(
              "tenant=$1 and product=$2 and ($3::boolean or release in ($4,'*','通用'))",
              [tenant, t.product, allRel, t.release],
              "body->>'product'=$3 and ($4::boolean or body->>'release' in ($5,'*','通用'))",
              poolLimit,
              terms,
            );
            claimIds.push(...found.ids, String(b.query));
            if (found.truncated) markSearchPool(s, poolLimit);
          } else {
            await read(
              lightProd
                ? "kind='claims' and body->>'product'=$2 and body->>'state' in ('active','shared')"
                : "kind='claims' and body->>'product'=$2 and body->>'state'='active'",
              [t.product],
            );
          }
        } else {
          const terms = prepare([b.query]).terms;
          const poolLimit = candidatePoolLimit();
          if (terms.length) {
            const found = await runCandidatePool(
              "tenant=$1 and product=$2 and release in ($3,'*')",
              [tenant, t.product, t.release],
              "body->>'product'=$3 and body->>'release' in ($4,'*')",
              poolLimit,
              terms,
            );
            claimIds.push(...found.ids, String(b.query));
            if (found.truncated) markSearchPool(s, poolLimit);
          } else {
            await read(
              lightProd
                ? "kind='claims' and body->>'product'=$2 and body->>'state' in ('active','shared')"
                : "kind='claims' and body->>'product'=$2 and body->>'state'='active'",
              [t.product],
            );
          }
        }
      }
      if (op === "search_knowledge" && isCommonsTask && !auth.task) {
        await read(
          "kind='claims' and body->>'product'=any($2::text[]) and body->>'state' in ('active','shared') and (body->'relatedSpaces') ? $3::text",
          [commonsProds, t.product],
        );
      }
      if (
        !b.topic &&
        b.includeCommons === true &&
        !isCommonsTask &&
        commonsProds.length
      ) {
        if (op === "checkout_knowledge" || !b.query) {
          await read(
            op === "search_knowledge" &&
              commonsProds.some((p) => isLightShare(s, p))
              ? "kind='claims' and body->>'product'=any($2::text[]) and body->>'state' in ('active','shared')"
              : "kind='claims' and body->>'product'=any($2::text[]) and body->>'state'='active'",
            [commonsProds],
          );
        } else {
          const terms = prepare([b.query]).terms;
          const poolLimit = candidatePoolLimit();
          if (terms.length) {
            const found = await runCandidatePool(
              "tenant=$1 and product=any($2::text[])",
              [tenant, commonsProds],
              "body->>'product'=any($3::text[])",
              poolLimit,
              terms,
            );
            claimIds.push(...found.ids, String(b.query));
            if (found.truncated) markSearchPool(s, poolLimit);
          } else {
            await read(
              commonsProds.some((p) => isLightShare(s, p))
                ? "kind='claims' and body->>'product'=any($2::text[]) and body->>'state' in ('active','shared')"
                : "kind='claims' and body->>'product'=any($2::text[]) and body->>'state'='active'",
              [commonsProds],
            );
          }
        }
      }
    }
  }
  await getIds("topics", topics);
  if (
    [
      "reply",
      "supplement",
      "publish_draft",
      "home",
      "inbox",
      "inbox_page",
    ].includes(op)
  )
    await getIds(
      "needs",
      values(s.topics)
        .filter((q) => q.visibility === "direct")
        .map((q) => q.need),
    );
  const directOwners = new Set<string>(
    values(s.topics)
      .filter((q) => q.visibility === "direct")
      .flatMap((q) => q.participantOwners || []),
  );
  if (directOwners.size) await getIds("people", [...directOwners]);
  if (thread.includes(op) || personal.includes(op) || topics.some(Boolean))
    await read("kind='invites' and (body->>'owner'=$2 or body->>'topic'=$3)", [
      auth.uid,
      b.topic || b.id || null,
    ]);
  for (const x of [...values(s.messages), ...values(s.topics)])
    evidence.push(...(x.refs ?? []));
  claimIds.push(...values(s.issues).map((x) => x.claim));
  await getIds("claims", claimIds);
  const targets = Object.keys(s.claims);
  for (
    let depth = 0, front = values(s.claims);
    front.length && depth < 302;
    depth++
  ) {
    const next = new Set<string>();
    for (const x of front) {
      evidence.push(...(x.refs ?? []));
      for (const k of [...x.parents, ...x.mentions, ...x.rebuts])
        if (!s.claims[k]) next.add(k);
    }
    await getIds("claims", [...next]);
    front = [...next].map((k) => s.claims[k]).filter(Boolean);
  }
  await byClaim("disputes", Object.keys(s.claims));
  if (op === "search_knowledge") {
    const ownerIds = values(s.claims)
      .map((x) => x.owner)
      .filter(Boolean);
    if (ownerIds.length) await getIds("people", ownerIds);
  }
  if (["checkout_knowledge", "search_knowledge"].includes(op) && !b.id) {
    await byClaim("aliases", targets);
    await byClaim("issues", targets, true);
  }
  for (let depth = 0; evidence.length && depth < 302; depth++) {
    await getIds("evidence", evidence);
    evidence = evidence
      .map((k) => s.evidence[k]?.origin)
      .filter((k) => k && !s.evidence[k]);
  }
  return s;
}
