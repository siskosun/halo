import type { PoolClient } from "pg";
import { canonical, hash, type Item } from "../domain/model.ts";
import { pendingLegacy, sourceKey } from "../domain/source-key.ts";

// Caller holds the workspace row lock. A directory revocation can overwrite a
// legacy marker without an audit, even for a source with no surviving records.
// Only a single transition in a complete log can establish ownership.
export async function upgradeSourceKeys(c: PoolClient, tenant: string) {
  const system: Item = (
    await c.query(
      "select body from record where tenant=$1 and kind='policies' and id='system'",
      [tenant],
    )
  ).rows[0]?.body;
  const pending = Object.keys(system?.tombstones ?? {}).filter((d) =>
    pendingLegacy(system, d),
  );
  if (!pending.length) return;
  const before = canonical(system);
  const history = await c.query(
    `
 with log as (
   select seq,delta from changes where tenant=$1
   union all select seq,delta from changes_archive where tenant=$1
 ), policies as (
   select seq,delta,coalesce(p->2->'tombstones','{}') marks
   from log cross join lateral jsonb_array_elements(delta) p
   where p->>0='policies' and p->>1='system'
 ), snapshots as (
   select *, lag(marks) over(order by seq) prev from policies
 ), transitions as (
   select seq,delta,digest,marks->digest at_ms,prev is null initial
   from snapshots cross join unnest($2::text[]) digest
   where prev->digest is distinct from marks->digest
 )
 select digest,at_ms,initial,
   (select count(distinct seq)=w.seq and count(*)=w.seq and min(seq)=1 and max(seq)=w.seq
    from log) complete,
   array(select a->2 from jsonb_array_elements(delta) a
     where a->>0='audit' and a->2->>'op'='operation' and a->2->>'action'='withdraw_source') audits,
   array(select jsonb_build_object('id',e->>1,'source',e->2->>'source','revision',e->2->>'revision') from jsonb_array_elements(delta) e
     where e->>0='evidence' and e->2->'withdrawn'=at_ms and e->2->>'live'='false'
     and encode(sha256(convert_to((e->2->>'source')||'@'||(e->2->>'revision'),'UTF8')),'hex')=digest) stopped
 from transitions,workspace w where w.tenant=$1`,
    [tenant, pending],
  );
  const { rows } = await c.query(
    `
 with actions as (
   select body from journal where tenant=$1 and kind='audit'
   union all select body from journal_archive where tenant=$1 and kind='audit'
 )
 select a.body audit,e.body evidence from actions a
 left join record e on e.tenant=$1 and e.kind='evidence' and e.id=a.body->>'target'
 where a.body->>'op'='operation' and a.body->>'action'='withdraw_source'`,
    [tenant],
  );
  const unresolved: Record<string, unknown> = {};
  for (const digest of pending) {
    const at = system.tombstones[digest];
    const changes = history.rows.filter((r) => r.digest === digest);
    const matching = rows.filter(
      ({ evidence: e }) => !e || hash(e.source + "@" + e.revision) === digest,
    );
    const [entry] = changes;
    const { audit, evidence: e } = matching[0] ?? {};
    let reason;
    if (
      changes.length !== 1 ||
      !entry.complete ||
      entry.initial ||
      entry.at_ms !== at
    )
      reason = "incomplete_or_repeated_history";
    else if (
      matching.length !== 1 ||
      !e ||
      audit.at !== at ||
      entry.audits.length !== 1 ||
      canonical(entry.audits[0]) !== canonical(audit)
    )
      reason = "missing_or_conflicting_audit";
    else if (
      e.live !== false ||
      e.withdrawn !== at ||
      !entry.stopped.some((r: Item) => r.id === e.id) ||
      entry.stopped.some(
        (r: Item) => r.source !== e.source || r.revision !== e.revision,
      )
    )
      reason = "inconsistent_evidence";
    else {
      const key = sourceKey(e.source, e.revision);
      (system.sourceTombstones ??= {})[key] ??= at;
      (system.resolvedTombstones ??= {})[digest] = { at, key };
      continue;
    }
    unresolved[digest] = { tenant, digest, at, reason };
  }
  system.unresolvedTombstones = unresolved;
  if (before !== canonical(system)) return system;
}
