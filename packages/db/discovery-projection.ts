import { pendingLegacy } from "../domain/source-key.ts";
import type { QueryResult } from "pg";
import { acting, markUnreachable } from "../domain/access.ts";
import {
  browseOrder,
  commonsLimit,
  decodeCursor,
  publicCards,
  publicScope,
  type BrowsePage,
} from "../domain/discovery.ts";
import { blindExclusions, readable, sourceLive } from "../domain/knowledge.ts";
import {
  sensitivePattern,
  values,
  type Ctx,
  type Item,
  type Obj,
  type State,
} from "../domain/model.ts";
import { isLightShare } from "../domain/share-mode.ts";
import type { Scope } from "./projection.ts";

type Query = (sql: string, args: unknown[]) => Promise<QueryResult>;

const batchSize = 256;

// Keep the domain's expression and match the current evidence text. PostgreSQL
// C collation gives ASCII case folding and digits. JS /iu additionally folds
// long s and Kelvin sign into ASCII, and has its own whitespace class.
const jsWhitespace =
  "\u0009-\u000d \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const sensitiveSqlPattern = sensitivePattern.source
  .replaceAll("\\s", `[${jsWhitespace}]`)
  .replaceAll("\\S", `[^${jsWhitespace}]`)
  .replaceAll("\\d", "[0-9]");

async function loadEvidence(
  query: Query,
  tenant: string,
  s: State,
  refs: string[],
  needText = true,
) {
  for (let depth = 0; refs.length && depth < 64; depth++) {
    const { rows } = await query(
      `select id,${needText ? "body" : "body-'body' as body"} from record
       where tenant=$1 and kind='evidence' and id=any($2::text[])`,
      [tenant, refs],
    );
    for (const { id, body } of rows) s.evidence[id] = body;
    refs = [
      ...new Set(
        rows
          .map(({ body }) => body.origin)
          .filter((id) => id && !s.evidence[id]),
      ),
    ];
  }
}

// Use the same closure for ordinary searches, the actual page and any batch
// that needs a domain check before we can count it.
export async function loadDiscoveryLinks(
  query: Query,
  tenant: string,
  s: State,
) {
  let front = values(s.claims);
  for (let depth = 0; front.length && depth < 64; depth++) {
    const next = new Set<string>();
    for (const x of front) {
      for (const k of [
        ...(x.parents ?? []),
        ...(x.mentions ?? []),
        ...(x.rebuts ?? []),
        x.base,
      ])
        // A directory blind-review marker has no refs or body. If it is
        // also a dependency, fetch the complete record for pathAccess.
        if (k && !s.claims[k]?.refs) next.add(k);
    }
    if (!next.size) break;
    const { rows } = await query(
      "select id,body from record where tenant=$1 and kind='claims' and id=any($2::text[])",
      [tenant, [...next]],
    );
    for (const { id, body } of rows) s.claims[id] = body;
    front = rows.map(({ body }) => body);
  }
  const ids = Object.keys(s.claims);
  if (!ids.length) return;
  await loadEvidence(query, tenant, s, [
    ...new Set(values(s.claims).flatMap((x) => x.refs ?? [])),
  ]);
  const { rows } = await query(
    `select kind,id,body from record where tenant=$1 and body->>'claim'=any($2::text[])
     and (kind='aliases' or (kind='disputes' and coalesce(body->>'state','') not in ('dismiss','uphold')))`,
    [tenant, ids],
  );
  for (const { kind, id, body } of rows)
    s[kind as "aliases" | "disputes"][id] = body;
}

// Collect distinct source keys for the external permission pass, including
// parent/mention/rebuttal paths. No claim bodies leave Postgres here. UNION
// also terminates for repeated links and cycles.
async function collectSources(
  query: Query,
  tenant: string,
  s: State,
  c: Ctx,
  where: string,
  args: unknown[],
) {
  const fields = `id, body->'refs' refs,
    coalesce(body->'parents','[]') || coalesce(body->'mentions','[]') || coalesce(body->'rebuts','[]') links`;
  const { rows } = await query(
    `with recursive chain as (
       select ${fields} from record x where ${where}
       union
       select ${fields} from record x join (
         select jsonb_array_elements_text(links) as target from chain
       ) parent on x.id=parent.target where tenant=$1 and kind='claims'
     ) select distinct jsonb_array_elements_text(refs) ref from chain`,
    args,
  );
  const refs = new Map<string, Item>();
  for (let start = 0; start < rows.length; start += batchSize) {
    const temp: State = { ...s, evidence: Object.create(null) };
    const ids = rows.slice(start, start + batchSize).map((row) => row.ref);
    await loadEvidence(query, tenant, temp, ids, !!c.external);
    for (const e of values(temp.evidence))
      if (readable(c, e))
        refs.set(e.id, { id: e.id, source: e.source, revision: e.revision });
  }
  Object.defineProperty(s, "discoveryRefs", { value: [...refs.values()] });
}

// Chinese query matching, graph access and promotion/rule decisions must run
// before LIMIT. Bound the amount of text kept at once, and pass back IDs only.
async function checkedClaims(
  query: Query,
  tenant: string,
  s: State,
  c: Ctx,
  p: Scope,
  where: string,
  args: unknown[],
) {
  const accepted: string[] = [];
  let after: string | null = null;
  for (;;) {
    const rows: Obj[] = (
      await query(
        `select id,body from record x where ${where}
       and ($${args.length + 1}::text is null or id > $${args.length + 1})
       order by id limit ${batchSize}`,
        [...args, after],
      )
    ).rows;
    if (!rows.length) break;
    const batch: State = {
      ...s,
      claims: Object.assign(Object.create(null), s.claims),
      evidence: Object.create(null),
      disputes: Object.create(null),
      aliases: Object.create(null),
    };
    for (const { id, body } of rows) batch.claims[id] = body;
    await loadDiscoveryLinks(query, tenant, batch);
    markUnreachable(batch, c, p.granted);
    const ids = new Set(rows.map((row) => row.id));
    for (const { x } of publicCards(batch, c, p.b))
      if (ids.has(x.id)) accepted.push(x.id);
    if (rows.length < batchSize) break;
    after = rows[rows.length - 1].id;
  }
  return accepted;
}

export async function projectDiscovery(
  query: Query,
  tenant: string,
  s: State,
  p: Scope,
  filter: string,
  params: unknown[],
): Promise<string[]> {
  const c = acting(s, p.auth, p.projectionNow ?? Date.now(), p.op, false);
  const { spaces } = publicScope(s, c);
  const { b } = p;
  const directory = p.op === "list_spaces";
  const cursor =
    b.cursor !== undefined ? decodeCursor(String(b.cursor)) : undefined;
  const args = [tenant, ...params];
  const bind = (value: unknown) => "$" + args.push(value);
  const visible = bind(spaces) + "::text[]";
  // Within the task's visible commons, sees() checks each release separately.
  // A wildcard card cannot confer access to evidence from another release.
  const release =
    c.taskRelease &&
    !["*", "通用"].includes(c.taskRelease) &&
    (c.taskIsCommons || !c.includeCommons)
      ? bind(c.taskRelease)
      : undefined;
  const releaseScope = (row: "x" | "e") =>
    release
      ? ` and coalesce(${row}.body->>'release','') in ('','*','通用',${release})`
      : "";
  let where = `x.tenant=$1 and ${filter} and x.body->>'product'=any(${visible})${releaseScope("x")}`;
  if (p.collectSources) {
    await collectSources(query, tenant, s, c, where, args);
    return [];
  }
  if (!spaces.length || (p.granted && !p.granted.size)) {
    if (directory) (s as Obj).spaceStats.discoverableClaims = new Map();
    else
      Object.defineProperty(s, "browsePage", {
        value: {
          ids: new Set<string>(),
          total: 0,
          more: false,
        } satisfies BrowsePage,
      });
    return [];
  }
  const light = spaces.filter((id) => isLightShare(s, id));
  const shareable = light.filter((id) => !s.policies[id].moderate);
  const now = bind(c.now) + "::float8";
  where += ` and ((body->>'state'='active' and coalesce(body->>'reviewedBy','')<>'')
      or (body->>'state'='shared' and body->>'product'=any(${bind(light)}::text[])))
    and coalesce((body->>'from')::float8,0)<=${now}
    and coalesce((body->>'until')::float8,'Infinity')>${now}
    and coalesce(body->>'channel','') in ('','*')
    and coalesce(body->>'metric','') in ('','*')
    and coalesce(body->>'cohort','') in ('','*')
    and body->>'voucherStatus' is distinct from 'mismatch'
    and jsonb_array_length(body->'refs')>0
    and not exists (select from record d where d.tenant=$1 and d.kind='disputes'
      and d.body->>'state'='hold' and d.body->>'claim'=x.id)`;
  if (b.product) {
    const id = bind(b.product);
    where += ` and (body->>'product'=${id} or (${bind(!c.task && spaces.includes(b.product))}::boolean
      and (body->>'state'='active' or ${bind(shareable.includes(b.product))}::boolean)
      and body->'relatedSpaces' ? ${id}))`;
  }
  const hidden = blindExclusions(s, c);
  if (hidden.ids.size)
    where += ` and id<>all(${bind([...hidden.ids])}::text[])`;
  if (hidden.series.size)
    where += ` and coalesce(body->>'series','')<>all(${bind([...hidden.series])}::text[])`;
  if (hidden.topics.size)
    where += ` and coalesce(body->>'topic','')<>all(${bind([...hidden.topics])}::text[])`;
  if (hidden.baseTopics.size)
    where += ` and not exists (
    select from record base where base.tenant=$1 and base.kind='claims'
    and base.id=x.body->>'base' and base.body->>'topic'=any(${bind([...hidden.baseTopics])}::text[]))`;

  const complex = b.query
    ? "true"
    : `(coalesce(body->>'promote','false')='true'
    or coalesce(body->>'knowledgeUse','')='rule'
    or coalesce(body->'parents','[]')<>'[]'
    or coalesce(body->'mentions','[]')<>'[]'
    or coalesce(body->'rebuts','[]')<>'[]')`;
  const checked = await checkedClaims(
    query,
    tenant,
    s,
    c,
    p,
    where + " and " + complex,
    args,
  );

  // Direct public sources, including external commonsOnly grants, stay in
  // SQL. Resolve ACLs, origin chains and scoped evidence in the domain.
  const evidenceNeedsCheck = p.granted
    ? "true"
    : `(coalesce(e.body->>'origin','')<>'' or coalesce(e.body->>'group','')<>''
        or coalesce(e.body->>'privateTo','')<>'' or coalesce(e.body->>'product','')<>all(${visible}))`;
  const { rows: special } = await query(
    `select e.id from record e where e.tenant=$1 and e.kind='evidence' and ${evidenceNeedsCheck}
      and e.id in (select jsonb_array_elements_text(body->'refs') from record x
                   where ${where} and not ${complex})`,
    args,
  );
  const accepted: string[] = [];
  for (let start = 0; start < special.length; start += batchSize) {
    const ids = special.slice(start, start + batchSize).map((row) => row.id);
    const temp: State = { ...s, evidence: Object.create(null) };
    await loadEvidence(query, tenant, temp, ids, !!c.external);
    markUnreachable(temp, c, p.granted);
    for (const id of ids) {
      const e = temp.evidence[id];
      if (
        readable(c, e) &&
        sourceLive(temp, e) &&
        e.voucherStatus !== "mismatch"
      )
        accepted.push(id);
    }
  }
  const publicText = c.external
    ? `and e.body->>'restricted' is distinct from 'true'
       and translate(coalesce(e.body->>'body',''),'ſK','sk') collate "C" !~* ${bind(sensitiveSqlPattern)}`
    : "";
  const liveSource = liveSourceSql(s.policies.system, bind);
  // Check approved exceptions as one set. Repeatedly scanning a parameter
  // array inside the per-reference lookup becomes quadratic for large ACLs.
  const eligible = `with eligible as (
    select id,coalesce((body->>'at')::float8,0) at_ms,body->>'product' product,
      body->>'state' status,body->'relatedSpaces' related
    from record x where ${where} and (id=any(${bind(checked)}::text[]) or
      (not ${complex} and not exists (
        select from jsonb_array_elements_text(x.body->'refs') r(ref)
        where r.ref is null or (r.ref not in (select unnest(${bind(accepted)}::text[]))
          and not exists (
            select from record e where e.tenant=$1 and e.kind='evidence' and e.id=r.ref
             and not ${evidenceNeedsCheck} and e.body->>'live'='true' and coalesce(e.body->>'root','')<>''
             and e.body->>'access' is distinct from 'false' and e.body->>'unreachable' is distinct from 'true'
             and e.body->>'voucherStatus' is distinct from 'mismatch'
             ${releaseScope("e")} ${publicText} ${liveSource}
          )
        )
      ))
    )
  )`;
  if (directory) {
    const { rows } = await query(
      `${eligible}, routes as (
        select id,product from eligible
        union
        select id,route from eligible cross join lateral jsonb_array_elements_text(related) r(route)
        where ${bind(!c.task)}::boolean and route=any(${visible})
          and (status='active' or route=any(${bind(shareable)}::text[]))
      ) select product,count(*)::int n from routes group by product`,
      args,
    );
    (s as Obj).spaceStats.discoverableClaims = new Map(
      rows.map((row) => [row.product, row.n]),
    );
    return [];
  }

  // The database default can be C. Use the Node locale's ICU collation for
  // keyset pagination, including large ties. Without ICU, resolve boundary
  // timestamps with localeCompare over IDs only, before fetching any bodies.
  const limit = commonsLimit(b);
  const locale = new Intl.Locale(Intl.Collator().resolvedOptions().locale);
  const names = [locale.baseName, locale.maximize().baseName].map(
    (name) => name + "-x-icu",
  );
  const collations = await query(
    `select collname from pg_catalog.pg_collation where collnamespace='pg_catalog'::regnamespace
     and collprovider='i' and collname=any($1::text[])`,
    [names],
  );
  const name = names.find((n) =>
    collations.rows.some((row) => row.collname === n),
  );
  const at = cursor ? bind(cursor.at) + "::float8" : null;
  const size = bind(limit + 1);
  let windowSql: string;
  if (name && !cursor?.id.includes("\0")) {
    // Only ICU names constructed from Intl.Locale can enter the identifier.
    const id = `id collate pg_catalog."${name}"`;
    const after = cursor
      ? `where at_ms<${at} or (at_ms=${at} and ${id}>${bind(cursor.id)})`
      : "";
    windowSql = `select id,at_ms from eligible ${after} order by at_ms desc,${id} limit ${size}`;
  } else {
    windowSql = `(select id,at_ms from eligible ${at ? "where at_ms<" + at : ""}
       order by at_ms desc fetch first ${size} rows with ties)
      ${at ? "union all select id,at_ms from eligible where at_ms=" + at : ""}`;
  }
  const { rows } = await query(
    `${eligible}, page as (${windowSql})
      select id,at_ms as at,total from (select count(*)::int total from eligible) totals
      left join page on true`,
    args,
  );
  const page = rows
    .filter(
      (row) => row.id && (!cursor || browseOrder(row as Item, cursor) > 0),
    )
    .sort((a, b) => browseOrder(a as Item, b as Item));
  const ids = page.slice(0, limit).map((row) => row.id as string);
  const result: BrowsePage = {
    ids: new Set(ids),
    total: rows[0].total,
    more: page.length > limit,
  };
  Object.defineProperty(s, "browsePage", { value: result });
  return ids;
}

export function liveSourceSql(system: Item, bind: (value: unknown) => string) {
  const withdrawn = Object.entries(system.tombstones ?? {})
    .filter(([digest]) => pendingLegacy(system, digest))
    .map(([digest]) => digest);
  const legacySource = withdrawn.length
    ? `and encode(sha256(convert_to((e.body->>'source') || '@' || (e.body->>'revision'),'UTF8')),
                   'hex') not in (select unnest(${bind(withdrawn)}::text[]))`
    : "";
  const exact = Object.keys(system.sourceTombstones ?? {});
  return (
    legacySource +
    (exact.length
      ? ` and ('v2:' || encode(sha256(convert_to(
            encode(convert_to(e.body->>'source','UTF8'),'hex') || ':' ||
            encode(convert_to(e.body->>'revision','UTF8'),'hex'),'UTF8')),'hex'))
            not in (select unnest(${bind(exact)}::text[]))`
      : "")
  );
}
