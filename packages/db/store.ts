import { upgradeSourceKeys } from "./source-upgrade.ts";
import type { PublicationScope } from "../domain/records.ts";
import type { AdminAction } from "../domain/admin-audit.ts";
import { Pool, type PoolClient } from "pg";
import { readFile } from "node:fs/promises";
import { project, indexClaims, type Scope } from "./projection.ts";
import { observe } from "./telemetry.ts";
import {
  readSessionAbsoluteMinutes,
  readSessionMinutes,
} from "../domain/session.ts";
import {
  blank,
  check,
  context,
  hash,
  id,
  kinds,
  need,
  values,
  Problem,
  type Auth,
  type RecordFor,
  type Flags,
  type Item,
  type Kind,
  type State,
} from "../domain/model.ts";
export const WRITER_VERSION = "14";
type Delta = [Kind, string, Item | null][];
function serialize(s: State) {
  return kinds.flatMap((k) =>
    values(s[k]).map((r) => [k, r.id, r] as [Kind, string, Item]),
  );
}
function unpack(rows: Delta) {
  const s = blank();
  for (const [k, key, obj] of rows) {
    if (obj) s[k][key] = obj;
    else delete s[k][key];
  }
  return s;
}
function before(s: State) {
  return new Map(
    serialize(s).map(([k, i, r]) => [k + "\n" + i, JSON.stringify(r)]),
  );
}
function changes(old: ReturnType<typeof before>, s: State) {
  const delta: Delta = [];
  for (const [k, i, r] of serialize(s)) {
    let key = k + "\n" + i;
    if (old.get(key) !== JSON.stringify(r)) delta.push([k, i, r]);
    old.delete(key);
  }
  for (const key of old.keys()) {
    const [k, i] = key.split("\n");
    delta.push([k as Kind, i, null]);
  }
  return delta;
}
export class Store {
  pool: Pool;
  sessionTtlMs: number;
  sessionAbsoluteTtlMs: number;
  constructor(
    public url: string,
    public tenant: string,
    public flags: Flags = {},
  ) {
    check(/^[a-z0-9_-]{1,48}$/.test(tenant), "组织配置错误");
    this.sessionTtlMs = readSessionMinutes() * 60000;
    this.sessionAbsoluteTtlMs = readSessionAbsoluteMinutes() * 60000;
    // Session configuration is validated once at process construction. The
    // request path must use these snapshots rather than reinterpret the env.
    this.pool = new Pool({
      connectionString: url,
      max: 14,
      connectionTimeoutMillis: 4000,
      idleTimeoutMillis: 5000,
    });
    this.pool.on("error", () => console.error("数据库连接中断"));
  }
  async migrate() {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      await c.query("select pg_advisory_xact_lock(98231174)");
      await this.migrateOn(c);
      await c.query("commit");
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  }
  private async migrateOn(c: PoolClient) {
    await c.query(`set local wanba.writer_version='${WRITER_VERSION}'`);
    for (const file of [
      "001_community.sql",
      "002_index.sql",
      "003_oauth_broker.sql",
      "004_agent_profiles.sql",
      "005_commons_spaces.sql",
      "006_rate_limits.sql",
      "007_publish_spaces.sql",
      "008_security_hardening.sql",
      "009_notice_cursor_seq.sql",
      "010_session_absolute_until.sql",
      "011_usage_gate.sql",
      "012_write_budgets.sql",
      "013_projection_indexes.sql",
      "014_source_keys.sql",
      "duet_v1.sql",
      "room_v1.sql",
      "room_rpc.sql",
      "room_bridge.sql",
      "room_dialogue.sql",
      "room_web.sql",
      "room_agents.sql",
      "room_topics.sql",
      "room_requests.sql",
      "room_sync.sql",
      "room_profiles.sql",
      "room_controls.sql",
      "room_reports.sql",
      "room_invitations.sql",
      "room_group_entry.sql",
      "room_report_delivery.sql",
      "room_web_origin.sql",
      "room_return.sql",
      "room_tasks.sql",
      "room_artifacts.sql",
      "room_dispatch.sql",
      "room_relay.sql",
    ])
      await c.query(
        await readFile(
          new URL("../../migrations/" + file, import.meta.url),
          "utf8",
        ),
      );
    await c.query(
      "insert into workspace(tenant) values($1) on conflict do nothing",
      [this.tenant],
    );
    await c.query(
      "insert into upkeep(tenant) values($1) on conflict do nothing",
      [this.tenant],
    );
    await c.query("select seq from workspace where tenant=$1 for update", [
      this.tenant,
    ]);
    await this.upgradeSources(c);
    await indexClaims(c, this.tenant);
  }
  private async upgradeSources(c: PoolClient) {
    const system = await upgradeSourceKeys(c, this.tenant);
    if (system) await this.write(c, [["policies", "system", system]]);
  }
  private async requireEmptyTarget(c: PoolClient, allowPlaceholder: boolean) {
    // The migration advisory lock serializes creation of missing tables.
    // Block DML on existing tables until the restore transaction commits.
    const tables = [
      "workspace",
      "upkeep",
      "record",
      "changes",
      "changes_archive",
      "journal",
      "journal_archive",
      "search_doc",
      "sessions",
      "oauth_pending",
      "oauth_clients",
      "oauth_codes",
      "oauth_tokens",
      "rate_limits",
      "write_budgets",
      "duet_device",
      "duet_room",
      "duet_rate",
    ];
    const { rows } = await c.query(
      `select relname, nspname from pg_catalog.pg_class
       join pg_catalog.pg_namespace on relnamespace=pg_namespace.oid
       where relname=any($1) and relkind in ('r','p','v','m','f')`,
      [tables],
    );
    check(
      rows.every((r) => r.nspname === "public"),
      "还原目标存在其他 schema 的业务表",
    );
    const existing = tables.filter((t) => rows.some((r) => r.relname === t));
    if (!existing.length) return;
    await c.query(
      "lock table " + existing.join(",") + " in share row exclusive mode",
    );
    const params: string[] = [];
    const sources = existing.map((table) => {
      const empty =
        table === "workspace"
          ? "seq=0 and not ready"
          : table === "upkeep"
            ? "last_sweep=0 and dirty"
            : undefined;
      const select = "select tenant from " + table;
      if (!empty || !allowPlaceholder) return select;
      params[0] = this.tenant;
      return select + " where (tenant=$1 and " + empty + ") is not true";
    });
    const result = await c.query(
      "select count(*) as n from (" + sources.join(" union ") + ") occupied",
      params,
    );
    const n = Number(result.rows[0].n);
    check(n === 0, `仅允许恢复到独立新库，目标库已承载 ${n} 个组织`);
  }
  async close() {
    await this.pool.end();
  }
  private sessionNow() {
    return this.flags.now?.() ?? Date.now();
  }
  async saveSession(
    key: string,
    profile: Auth,
    expires: number,
  ): Promise<Auth> {
    const now = this.sessionNow();
    const absoluteUntil = now + this.sessionAbsoluteTtlMs;
    const effectiveExp = Math.min(expires, absoluteUntil);
    const stored = {
      ...profile,
      exp: effectiveExp,
      authenticatedAt: now,
    };
    await this.pool.query(
      `insert into sessions(
         tenant, token_hash, profile, until_at, absolute_until, authenticated_at
       ) values($1,$2,$3,$4,$5,$6)`,
      [
        this.tenant,
        hash(key),
        stored,
        new Date(effectiveExp),
        new Date(absoluteUntil),
        new Date(now),
      ],
    );
    await this.pool.query(
      "delete from sessions where tenant=$1 and (until_at<=$2 or absolute_until<=$2)",
      [this.tenant, new Date(now)],
    );
    return stored;
  }
  async loadSession(key: string) {
    const now = this.sessionNow();
    const res = await this.pool.query(
      `select profile,
              extract(epoch from until_at)*1000 as until_ms,
              extract(epoch from absolute_until)*1000 as absolute_ms,
              extract(epoch from authenticated_at)*1000 as auth_ms
         from sessions
        where tenant=$1 and token_hash=$2
          and until_at>$3 and absolute_until>$3`,
      [this.tenant, hash(key), new Date(now)],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    const base = row.profile as Auth;
    const untilMs = Math.round(Number(row.until_ms));
    const absoluteMs = Math.round(Number(row.absolute_ms));
    const authenticatedAt = Math.round(Number(row.auth_ms));
    if (!Number.isFinite(absoluteMs)) {
      // Defensive fallback for a session inserted by an older process during
      // a rolling deployment. It may not renew past its current deadline.
      return { ...base, exp: untilMs };
    }
    const freshAuth = Number.isFinite(authenticatedAt)
      ? { authenticatedAt }
      : {};
    if (untilMs - now < this.sessionTtlMs / 2 && absoluteMs > untilMs) {
      const exp = Math.min(now + this.sessionTtlMs, absoluteMs);
      const profile = { ...base, exp, ...freshAuth };
      const changed = await this.pool.query(
        "update sessions set until_at=$3, profile=$4 where tenant=$1 and token_hash=$2 and absolute_until>$5",
        [this.tenant, hash(key), new Date(exp), profile, new Date(now)],
      );
      if (!changed.rowCount) return undefined;
      return profile;
    }
    return { ...base, exp: untilMs, ...freshAuth };
  }
  async logout(key: string) {
    await this.pool.query(
      "delete from sessions where tenant=$1 and token_hash=$2",
      [this.tenant, hash(key)],
    );
  }
  // Reserve in the business transaction. The caller MUST roll back on a
  // positive wait. Sample time again after locking the conflicting row and
  // clamp to its newest grant so a backward clock cannot reorder the array.
  async reserveWriteBudget(
    c: PoolClient,
    bucket: string,
    limit: number,
    windowMs: number,
  ): Promise<number> {
    const clock =
      "coalesce($3::bigint, floor(extract(epoch from clock_timestamp()) * 1000)::bigint)";
    const { rows } = await c.query(
      `insert into write_budgets as w(tenant,bucket,events,expires_at)
       select $1,$2,array[t],t+$4::bigint from (select ${clock} as t) initial
       on conflict (tenant,bucket) do update set (events,expires_at) = (
         with grant_time as materialized (
           select greatest(${clock},w.events[cardinality(w.events)]) as t
         )
         select array(select e from unnest(w.events) e where e > t-$4::bigint order by e) || t,
                t+$4::bigint
         from grant_time
       )
       returning events`,
      [this.tenant, hash(bucket), this.flags.now?.() ?? null, windowMs],
    );
    const events: string[] = rows[0].events;
    // Include this tentative grant when locating the event that must expire,
    // even if an operator lowered the limit below the current usage.
    if (events.length <= limit) return 0;
    return (
      Number(events[events.length - 1 - Math.floor(limit)]) +
      windowMs -
      Number(events.at(-1))
    );
  }

  async checkRateLimit(bucket: string, limit: number, windowMs = 60000) {
    const now = Date.now();
    const win = Math.floor(now / windowMs) * windowMs;
    const key = hash(bucket);
    const res = await this.pool.query(
      `insert into rate_limits(tenant,bucket,window_start,hits)
       values($1,$2,$3,1)
       on conflict(tenant,bucket,window_start)
       do update set hits=rate_limits.hits+1
       returning hits`,
      [this.tenant, key, win],
    );
    if (Math.random() < 0.02) {
      await this.pool
        .query("delete from rate_limits where tenant=$1 and window_start<$2", [
          this.tenant,
          win - windowMs * 2,
        ])
        .catch(() => {});
    }
    return Number(res.rows[0]?.hits || 0) <= limit;
  }
  async savePending(
    id: string,
    kind: string,
    payload: Record<string, unknown>,
    expires: number,
  ) {
    await this.pool.query(
      "delete from oauth_pending where tenant=$1 and ctid in (select ctid from oauth_pending where tenant=$1 and until_at<=now() limit 500)",
      [this.tenant],
    );
    await this.pool.query(
      "insert into oauth_pending(tenant,id,kind,payload,until_at) values($1,$2,$3,$4,$5) on conflict(tenant,id) do update set kind=excluded.kind,payload=excluded.payload,until_at=excluded.until_at",
      [this.tenant, id, kind, payload, new Date(expires)],
    );
  }
  async countPending(kind: string, source?: string) {
    const res =
      source !== undefined
        ? await this.pool.query(
            "select count(*)::int as n from oauth_pending where tenant=$1 and kind=$2 and payload->>'_src'=$3 and until_at>now()",
            [this.tenant, kind, source],
          )
        : await this.pool.query(
            "select count(*)::int as n from oauth_pending where tenant=$1 and kind=$2 and until_at>now()",
            [this.tenant, kind],
          );
    return Number(res.rows[0]?.n || 0);
  }
  async peekPending<T = Record<string, unknown>>(id: string, kind: string) {
    const res = await this.pool.query(
      "select payload, extract(epoch from until_at)*1000 as until_ms from oauth_pending where tenant=$1 and id=$2 and kind=$3 and until_at>now()",
      [this.tenant, id, kind],
    );
    const row = res.rows[0];
    return row
      ? { payload: row.payload as T, until: Math.round(Number(row.until_ms)) }
      : undefined;
  }
  async takePending<T = Record<string, unknown>>(id: string, kind: string) {
    const res = await this.pool.query(
      "delete from oauth_pending where tenant=$1 and id=$2 and kind=$3 and until_at>now() returning payload",
      [this.tenant, id, kind],
    );
    return res.rows[0]?.payload as T | undefined;
  }
  async saveOAuthClient(client: {
    clientId: string;
    name: string;
    redirectUris: string[];
    internal: boolean;
  }) {
    await this.pool.query(
      "insert into oauth_clients(tenant,client_id,name,redirect_uris,internal) values($1,$2,$3,$4,$5)",
      [
        this.tenant,
        client.clientId,
        client.name,
        JSON.stringify(client.redirectUris),
        client.internal,
      ],
    );
  }
  async loadOAuthClient(clientId: string) {
    const res = await this.pool.query(
      "select client_id,name,redirect_uris,internal from oauth_clients where tenant=$1 and client_id=$2",
      [this.tenant, clientId],
    );
    const row = res.rows[0];
    if (!row) return undefined;
    return {
      clientId: String(row.client_id),
      name: String(row.name),
      redirectUris: row.redirect_uris as string[],
      internal: Boolean(row.internal),
    };
  }
  async countRecentOAuthClients(sinceMs: number) {
    const res = await this.pool.query(
      "select count(*)::int as n from oauth_clients where tenant=$1 and created_at>to_timestamp($2/1000.0)",
      [this.tenant, sinceMs],
    );
    return Number(res.rows[0]?.n || 0);
  }
  async saveOAuthCode(
    codeHash: string,
    clientId: string,
    payload: Record<string, unknown>,
    expires: number,
  ) {
    await this.pool.query(
      "delete from oauth_codes where tenant=$1 and until_at<=now()",
      [this.tenant],
    );
    await this.pool.query(
      "insert into oauth_codes(tenant,code_hash,client_id,payload,until_at) values($1,$2,$3,$4,$5)",
      [this.tenant, codeHash, clientId, payload, new Date(expires)],
    );
  }
  async consumeOAuthCode<T = Record<string, unknown>>(codeHash: string) {
    const res = await this.pool.query(
      "delete from oauth_codes where tenant=$1 and code_hash=$2 and until_at>now() returning client_id,payload",
      [this.tenant, codeHash],
    );
    const row = res.rows[0];
    return row
      ? { clientId: String(row.client_id), payload: row.payload as T }
      : undefined;
  }
  async createOAuthToken(
    row: PublicationScope & {
      id: string;
      accessHash: string;
      refreshHash: string;
      clientId: string;
      clientName: string;
      uid: string;
      epoch: number;
      actions: string[];
      task?: string;
      autonomous: boolean;
      external: boolean;
      commonsOnly?: boolean;
      includeCommons?: boolean;
      agentProfileId?: string;
      accessExp: number;
      refreshExp: number;
    },
  ) {
    await this.pool.query(
      `insert into oauth_tokens(tenant,id,access_hash,refresh_hash,client_id,client_name,uid,epoch,actions,task,autonomous,external,commons_only,include_commons,agent_profile_id,access_exp,refresh_exp,publish_spaces)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        this.tenant,
        row.id,
        row.accessHash,
        row.refreshHash,
        row.clientId,
        row.clientName,
        row.uid,
        row.epoch,
        JSON.stringify(row.actions),
        row.task ?? null,
        row.autonomous,
        row.external,
        row.commonsOnly === true,
        row.includeCommons === true,
        row.agentProfileId ?? null,
        new Date(row.accessExp),
        new Date(row.refreshExp),
        row.publishSpaces === undefined
          ? null
          : JSON.stringify(row.publishSpaces),
      ],
    );
    await this.pool.query(
      "update oauth_clients set last_used_at=now() where tenant=$1 and client_id=$2",
      [this.tenant, row.clientId],
    );
  }
  async loadOAuthTokenByAccess(accessHash: string) {
    const res = await this.pool.query(
      `update oauth_tokens set last_used_at=now()
       where tenant=$1 and access_hash=$2 and revoked_at is null and access_exp>now() and refresh_exp>now()
       returning id,client_id,client_name,uid,epoch,actions,task,autonomous,external,commons_only,include_commons,agent_profile_id,publish_spaces,extract(epoch from created_at)*1000 as issued_ms,extract(epoch from access_exp)*1000 as access_exp_ms`,
      [this.tenant, accessHash],
    );
    const r = res.rows[0];
    if (!r) return undefined;
    return {
      id: String(r.id),
      clientId: String(r.client_id),
      clientName: String(r.client_name),
      uid: String(r.uid),
      epoch: Number(r.epoch),
      actions: r.actions as string[],
      task: r.task ? String(r.task) : undefined,
      autonomous: Boolean(r.autonomous),
      external: Boolean(r.external),
      commonsOnly: Boolean(r.commons_only),
      includeCommons: Boolean(r.include_commons),
      publishSpaces: (r.publish_spaces ??
        undefined) as PublicationScope["publishSpaces"],
      agentProfileId: r.agent_profile_id
        ? String(r.agent_profile_id)
        : undefined,
      createdAt: Math.ceil(Number(r.issued_ms)),
      exp: Math.round(Number(r.access_exp_ms)),
    };
  }
  async rotateOAuthToken(
    refreshHash: string,
    clientId: string,
    next: {
      accessHash: string;
      refreshHash: string;
      accessExp: number;
    },
  ) {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const current = await c.query(
        `select id,client_id,client_name,uid,epoch,actions,task,autonomous,external,revoked_at,
                extract(epoch from refresh_exp)*1000 as refresh_exp_ms
         from oauth_tokens where tenant=$1 and refresh_hash=$2 for update`,
        [this.tenant, refreshHash],
      );
      if (!current.rowCount) {
        const replayed = await c.query(
          "update oauth_tokens set revoked_at=coalesce(revoked_at,now()) where tenant=$1 and prev_refresh_hash=$2 returning id,uid,client_id,client_name",
          [this.tenant, refreshHash],
        );
        await c.query("commit");
        return replayed.rowCount
          ? {
              status: "reused" as const,
              id: String(replayed.rows[0].id),
              uid: String(replayed.rows[0].uid),
              clientId: String(replayed.rows[0].client_id),
              clientName: String(replayed.rows[0].client_name),
            }
          : { status: "invalid" as const };
      }
      const r = current.rows[0];
      const refreshExp = Math.round(Number(r.refresh_exp_ms));
      if (
        r.revoked_at ||
        refreshExp <= Date.now() ||
        String(r.client_id) !== clientId
      ) {
        await c.query("commit");
        return { status: "invalid" } as const;
      }
      const person = await c.query(
        "select body from record where tenant=$1 and kind='people' and id=$2",
        [this.tenant, r.uid],
      );
      const u = person.rows[0]?.body as Item | undefined;
      if (!u?.active || Number(u.epoch) !== Number(r.epoch)) {
        await c.query(
          "update oauth_tokens set revoked_at=now() where tenant=$1 and id=$2",
          [this.tenant, r.id],
        );
        await c.query("commit");
        return { status: "revoked" } as const;
      }
      const effectiveAccessExp = Math.min(next.accessExp, refreshExp);
      await c.query(
        `update oauth_tokens
         set prev_refresh_hash=$3, access_hash=$4, refresh_hash=$5, access_exp=$6, last_used_at=now()
         where tenant=$1 and id=$2`,
        [
          this.tenant,
          r.id,
          refreshHash,
          next.accessHash,
          next.refreshHash,
          new Date(effectiveAccessExp),
        ],
      );
      await c.query("commit");
      return {
        status: "ok" as const,
        id: String(r.id),
        clientId: String(r.client_id),
        clientName: String(r.client_name),
        uid: String(r.uid),
        actions: r.actions as string[],
        task: r.task ? String(r.task) : undefined,
        autonomous: Boolean(r.autonomous),
        external: Boolean(r.external),
        accessExp: effectiveAccessExp,
        refreshExp,
      };
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  async listOAuthConnections(uid: string) {
    const res = await this.pool.query(
      `select id,client_id,client_name,actions,task,autonomous,external,commons_only,include_commons,agent_profile_id,publish_spaces,
              extract(epoch from created_at)*1000 as created_ms,
              extract(epoch from last_used_at)*1000 as last_used_ms,
              extract(epoch from refresh_exp)*1000 as refresh_exp_ms
       from oauth_tokens
       where tenant=$1 and uid=$2 and revoked_at is null and refresh_exp>now()
       order by created_at desc`,
      [this.tenant, uid],
    );
    return res.rows.map((r) => ({
      id: String(r.id),
      clientId: String(r.client_id),
      clientName: String(r.client_name),
      actions: r.actions as string[],
      task: r.task ? String(r.task) : undefined,
      autonomous: Boolean(r.autonomous),
      external: Boolean(r.external),
      commonsOnly: Boolean(r.commons_only),
      includeCommons: Boolean(r.include_commons),
      publishSpaces: (r.publish_spaces ??
        undefined) as PublicationScope["publishSpaces"],
      agentProfileId: r.agent_profile_id
        ? String(r.agent_profile_id)
        : undefined,
      createdAt: Math.ceil(Number(r.created_ms)),
      lastUsedAt: Math.round(Number(r.last_used_ms)),
      expires: Math.round(Number(r.refresh_exp_ms)),
    }));
  }
  async revokeOAuthConnection(uid: string, id: string) {
    const res = await this.pool.query(
      "update oauth_tokens set revoked_at=now() where tenant=$1 and uid=$2 and id=$3 and revoked_at is null",
      [this.tenant, uid, id],
    );
    return (res.rowCount ?? 0) > 0;
  }
  async updateOAuthConnection(
    uid: string,
    id: string,
    patch: {
      actions: string[];
      task?: string;
      autonomous: boolean;
      commonsOnly: boolean;
      includeCommons: boolean;
      agentProfileId?: string;
      publishSpaces?: string[];
    },
  ) {
    const res = await this.pool.query(
      `update oauth_tokens
       set actions=$4, task=$5, autonomous=$6, commons_only=$7, include_commons=$8, agent_profile_id=$9, publish_spaces=$10
       where tenant=$1 and id=$2 and uid=$3 and revoked_at is null and refresh_exp>now()`,
      [
        this.tenant,
        id,
        uid,
        JSON.stringify(patch.actions),
        patch.task ?? null,
        patch.autonomous,
        patch.commonsOnly,
        patch.includeCommons,
        patch.agentProfileId ?? null,
        patch.publishSpaces === undefined
          ? null
          : JSON.stringify(patch.publishSpaces),
      ],
    );
    return (res.rowCount ?? 0) > 0;
  }
  async revokeOAuthTokenBySecret(secretHash: string, clientId?: string) {
    const res = await this.pool.query(
      `update oauth_tokens set revoked_at=coalesce(revoked_at,now())
       where tenant=$1 and (access_hash=$2 or refresh_hash=$2 or prev_refresh_hash=$2)
         and ($3::text is null or client_id=$3)`,
      [this.tenant, secretHash, clientId ?? null],
    );
    return (res.rowCount ?? 0) > 0;
  }
  async revokeAllUserOAuthTokens(uid: string) {
    const res = await this.pool.query(
      "update oauth_tokens set revoked_at=now() where tenant=$1 and uid=$2 and revoked_at is null",
      [this.tenant, uid],
    );
    return res.rowCount ?? 0;
  }
  async recordAuthAudit(entry: {
    op: string;
    uid: string;
    client: string;
    agent?: string;
    target?: string;
    reason?: string;
    external?: boolean;
  }) {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      const ready = await c.query(
        "select seq from workspace where tenant=$1 and ready for update",
        [this.tenant],
      );
      if (!ready.rowCount) {
        await c.query("rollback");
        return;
      }
      const auditId = id("A");
      const row: Item = {
        id: auditId,
        by: entry.uid,
        client: entry.client,
        agent: entry.agent ?? null,
        op: entry.op,
        action: entry.op,
        target: entry.target ?? null,
        reason: entry.reason ?? null,
        external: entry.external ?? null,
        at: Date.now(),
      };
      await this.write(c, [["audit", auditId, row]]);
      await c.query("commit");
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  async read(c: PoolClient, history = true) {
    let r = await c.query(
      "SELECT kind,id,body FROM record WHERE tenant=$1" +
        (history
          ? " union all select kind,id,body from journal where tenant=$1 union all select kind,id,body from journal_archive where tenant=$1"
          : ""),
      [this.tenant],
    );
    return unpack(r.rows.map((x) => [x.kind, x.id, x.body]));
  }
  async write(c: PoolClient, d: Delta) {
    await c.query(`set local wanba.writer_version='${WRITER_VERSION}'`);
    if (!d.length) return;
    const payload = JSON.stringify(d);
    const journal = d.filter(([k]) => k === "ops" || k === "audit");
    const rows = d.filter(([k]) => k !== "ops" && k !== "audit");
    for (const [table, delta] of [
      ["record", rows],
      ["journal", journal],
    ] as const) {
      if (!delta.length) continue;
      const deletes = delta.filter(([, , v]) => !v);
      if (deletes.length)
        for (const source of table === "journal"
          ? ["journal", "journal_archive"]
          : [table])
          await c.query(
            "delete from " +
              source +
              " r using jsonb_array_elements($2::jsonb) x where r.tenant=$1 and r.kind=x->>0 and r.id=x->>1",
            [this.tenant, JSON.stringify(deletes)],
          );
      await c.query(
        "insert into " +
          table +
          "(tenant,kind,id,body) select $1,x->>0,x->>1,x->2 from jsonb_array_elements($2::jsonb) x where x->>2 is not null order by case when x->2->>'state'='active' then 1 else 0 end on conflict(tenant,kind,id) do update set body=excluded.body",
        [this.tenant, JSON.stringify(delta)],
      );
    }
    const ids = new Set<string>();
    for (const [kind, id, value] of rows) {
      if (kind === "claims") ids.add(id);
      if (kind === "aliases" && value) ids.add(value.claim);
    }
    await indexClaims(c, this.tenant, [...ids]);
    const n = await c.query(
      "update workspace set seq=seq+1 where tenant=$1 returning seq",
      [this.tenant],
    );
    await c.query("insert into changes(tenant,seq,delta) values($1,$2,$3)", [
      this.tenant,
      n.rows[0].seq,
      payload,
    ]);
  }
  async tx<T>(
    op: string,
    fn: (s: State, seq: number, undo: () => void) => T,
    readOnly = false,
    setup: boolean | "restore" | "restore-migrate" = false,
    scope?: Scope,
    // Writes outside the record projection (for example binding an OAuth
    // connection to an agent profile) that must commit or roll back together
    // with the projected delta and the idempotency receipt.
    beforeCommit?: (c: PoolClient) => Promise<void>,
  ): Promise<T> {
    const worker = op === "reconcile" && scope?.op === "worker" && !readOnly;
    for (let attempt = 0; ; attempt++) {
      const snapshot = worker && attempt < 2;
      const c = await this.pool.connect();
      try {
        await c.query(
          (readOnly
            ? "begin isolation level repeatable read read only"
            : snapshot
              ? "begin isolation level repeatable read"
              : "begin") +
            "; set local statement_timeout='15s'; set local lock_timeout='8s'",
        );
        if (setup === "restore" || setup === "restore-migrate") {
          // Take fresh snapshots after waiting for migrations or active writers.
          await c.query("set transaction isolation level read committed");
          await c.query("select pg_advisory_xact_lock(98231174)");
          check(
            (await c.query("select current_schema() as name")).rows[0].name ===
              "public",
            "仅允许还原至 public schema",
          );
          await c.query(
            "set local search_path=public; set local row_security=off",
          );
          await this.requireEmptyTarget(c, setup === "restore");
          if (setup === "restore-migrate") await this.migrateOn(c);
        }
        await this.flags.beforeLock?.();
        const start = performance.now();
        const optimistic =
          !!scope &&
          (scope.op !== "worker" || snapshot) &&
          !readOnly &&
          ![
            "checkout_knowledge",
            "withdraw_source",
            "review",
            "challenge",
            "resolve",
          ].includes(op) &&
          attempt < 2;
        const disjointSafe =
          optimistic &&
          [
            "create_task",
            "capture_draft",
            "discard_draft",
            "subscribe",
            "skills",
            "delegate",
            "revoke_grant",
            "manage_agent",
            "cite",
            "bind_artifact",
            "report_outcome",
            "acknowledge",
            "add_alias",
            // 目录心跳只读写策略与人员，其余类别的并发提交不应让它重试或等锁。
            "jit_directory_heartbeat",
          ].includes(scope!.op);
        const res = await c.query(
          "select seq,ready from workspace where tenant=$1" +
            (readOnly || optimistic ? "" : " for update"),
          [this.tenant],
        );
        need(res.rowCount && (res.rows[0].ready || setup), "服务未就绪", 503);
        if (!readOnly && !optimistic)
          observe("lock_ms", performance.now() - start);
        // The read-committed fallback cannot detect a concurrent dirty trigger
        // via serialization failure. Lock in workspace -> upkeep order first.
        if (worker && !snapshot)
          await c.query(
            "select tenant from upkeep where tenant=$1 for update",
            [this.tenant],
          );
        await this.flags.afterLock?.(op);
        const s = scope
          ? await project(c, this.tenant, scope)
          : op === "watermark"
            ? blank()
            : await this.read(
                c,
                !["sync", "reconcile", "delivery", "notification_acl"].includes(
                  op,
                ),
              );
        const prev = readOnly ? null : before(s);
        const pendingSeqNotices: string[] = [];
        if (!readOnly) {
          let seqCounter = 0;
          Object.defineProperty(s, "__allocNoticeCursor", {
            value: (noticeId: string) => {
              pendingSeqNotices.push(noticeId);
              return -++seqCounter;
            },
            configurable: true,
          });
        }
        const readSnapshotKeys =
          disjointSafe && prev ? new Set(prev.keys()) : null;
        const result = fn(s, Number(res.rows[0].seq), () => {
          // Restore the projected snapshot, then persist only the denial, summary and receipt.
          if (!prev) throw Error("read-only transaction");
          for (const k of kinds)
            for (const id of Object.keys(s[k]))
              if (!prev.has(k + "\n" + id)) delete s[k][id];
          for (const [key, json] of prev) {
            const sep = key.indexOf("\n");
            const kind = key.slice(0, sep) as Kind;
            const id = key.slice(sep + 1);
            const cur = s[kind][id];
            if (!cur || JSON.stringify(cur) !== json)
              s[kind][id] = JSON.parse(json);
          }
        });
        let delta = prev ? changes(new Map(prev), s) : [];
        if (optimistic) {
          const waiting = performance.now();
          const now = await c.query(
            "select seq from workspace where tenant=$1 for update",
            [this.tenant],
          );
          observe("lock_ms", performance.now() - waiting);
          const baseSeq = Number(res.rows[0].seq);
          const curSeq = Number(now.rows[0].seq);
          if (curSeq !== baseSeq) {
            let conflicted = true;
            if (disjointSafe && curSeq > baseSeq && curSeq - baseSeq <= 32) {
              const intervening = await c.query(
                "select delta from changes where tenant=$1 and seq>$2 and seq<=$3",
                [this.tenant, baseSeq, curSeq],
              );
              if (intervening.rows.length !== curSeq - baseSeq) {
                conflicted = true;
              } else {
                const touched = new Set<string>(readSnapshotKeys!);
                for (const [k, i] of delta) touched.add(k + "\n" + i);
                const uid = scope!.auth.uid;
                const userTrafficKey = "traffic\nu-" + hash(uid);
                touched.add(userTrafficKey);
                const opName = scope!.op;
                conflicted = false;
                outer: for (const row of intervening.rows) {
                  const entries = Array.isArray(row.delta)
                    ? (row.delta as Delta)
                    : [];
                  for (const [k, i, val] of entries) {
                    if (
                      k === "policies" ||
                      k === "people" ||
                      (k === "traffic" && i === "config") ||
                      touched.has(k + "\n" + i)
                    ) {
                      conflicted = true;
                      break outer;
                    }
                    if (
                      opName === "capture_draft" &&
                      k === "drafts" &&
                      (!val || val.owner === uid)
                    ) {
                      conflicted = true;
                      break outer;
                    }
                    if (
                      opName === "manage_agent" &&
                      k === "agentProfiles" &&
                      (!val || val.owner === uid)
                    ) {
                      conflicted = true;
                      break outer;
                    }
                    if (
                      ["cite", "bind_artifact", "report_outcome"].includes(
                        opName,
                      ) &&
                      (k === "disputes" || k === "evidence" || k === "events")
                    ) {
                      conflicted = true;
                      break outer;
                    }
                  }
                }
              }
            }
            if (conflicted) {
              observe("write_retry");
              await c.query("rollback");
              continue;
            }
            observe("disjoint_commit");
          }
        }
        // A deletion can dirty upkeep without advancing seq. Under repeatable
        // read a concurrent update here forces a retry of the entire projection.
        if (worker && "sweep" in s && s.sweep)
          await c.query(
            "update upkeep set dirty=false,last_sweep=$2 where tenant=$1",
            [this.tenant, scope.b.now],
          );
        if (prev && pendingSeqNotices.length) {
          const ids = pendingSeqNotices.filter(
            (nid) => s.notices[nid] && Number(s.notices[nid].cursor) < 0,
          );
          if (ids.length) {
            const seqRes = await c.query(
              "select nextval('wb_notice_cursor_seq') as v from generate_series(1, $1)",
              [ids.length],
            );
            ids.forEach((nid, idx) => {
              const cur = Number(seqRes.rows[idx]?.v || 0);
              s.notices[nid].cursor = cur;
              if (s.outbox[nid]) s.outbox[nid].cursor = cur;
            });
            delta = changes(new Map(prev), s);
          }
        }
        if (beforeCommit && !readOnly) await beforeCommit(c);
        if (prev) await this.write(c, delta);
        if (setup === "restore" || setup === "restore-migrate")
          await this.upgradeSources(c);
        observe(readOnly ? "read_ms" : "write_ms", performance.now() - start);
        if (setup)
          await c.query("update workspace set ready=true where tenant=$1", [
            this.tenant,
          ]);
        if (this.flags.fail?.(op))
          throw new Problem(503, "事务失败，请查询原请求", "commit_failed");
        await c.query("commit");
        return result;
      } catch (e: any) {
        await c.query("rollback").catch(() => {});
        if (attempt >= 2 || !["40001", "40P01"].includes(e.code)) throw e;
        if (snapshot) observe("write_retry");
      } finally {
        c.release();
      }
    }
  }
  async init(seed: State) {
    return this.tx(
      "init",
      (s, seq) => {
        check(seq === 0, "已有数据，不可重新初始化");
        Object.assign(s, seed);
      },
      false,
      true,
    );
  }
  async ready() {
    return Boolean(
      (
        await this.pool.query("select ready from workspace where tenant=$1", [
          this.tenant,
        ])
      ).rows[0]?.ready,
    );
  }
  async writeProbe(
    writerVersion: string | null = WRITER_VERSION,
  ): Promise<boolean> {
    const c = await this.pool.connect();
    try {
      await c.query("begin");
      await c.query(
        "set local statement_timeout='5s'; set local lock_timeout='3s'",
      );
      if (writerVersion !== null)
        await c.query("select set_config('wanba.writer_version', $1, true)", [
          writerVersion,
        ]);
      const r = await c.query(
        "update workspace set seq=seq where tenant=$1 returning ready",
        [this.tenant],
      );
      await c.query("rollback");
      return Boolean(r.rows[0]?.ready);
    } catch (e) {
      await c.query("rollback").catch(() => {});
      throw e;
    } finally {
      c.release();
    }
  }
  async backup() {
    return this.tx(
      "backup",
      (s, seq) => ({ tenant: this.tenant, seq, rows: serialize(s) }),
      true,
    );
  }
  async tail(since: number) {
    return this.tx("watermark", (_, seq) => seq, true).then(async (high) => {
      const res = await this.pool.query(
        "select seq,delta from changes where tenant=$1 and seq>$2 and seq<=$3 union all select seq,delta from changes_archive where tenant=$1 and seq>$2 and seq<=$3 order by seq",
        [this.tenant, since, high],
      );
      return {
        tenant: this.tenant,
        high,
        entries: res.rows.map((x) => ({
          seq: Number(x.seq),
          delta: x.delta as Delta,
        })),
      };
    });
  }
  async restore(
    snapshot: Awaited<ReturnType<Store["backup"]>>,
    tail: Awaited<ReturnType<Store["tail"]>>,
    expected: number,
    migrate = false,
  ) {
    check(
      snapshot.tenant === this.tenant &&
        tail.tenant === this.tenant &&
        tail.high === expected &&
        snapshot.seq <= expected,
      "缺少独立高水位",
    );
    let n = snapshot.seq;
    const rows: Delta = [...snapshot.rows];
    for (const ent of tail.entries) {
      check(++n === ent.seq, "事件缺口");
      rows.push(...ent.delta);
    }
    check(n === expected, "事件未追平");
    const state = unpack(rows);
    const restoredAt = Date.now();
    for (const u of values(state.people)) {
      u.epoch++;
      u.epochAt = restoredAt;
    }
    await this.tx(
      "restore",
      (s, seq) => {
        check(seq === 0, "仅允许恢复到独立新库");
        Object.assign(s, state);
      },
      false,
      migrate ? "restore-migrate" : "restore",
    );
  }
  async workDue(now: number, relay: boolean) {
    const r = await this.pool.query(
      `select exists(select 1 from upkeep where tenant=$1 and (dirty or last_sweep<$2))
      or exists(select 1 from record where tenant=$1 and kind='needs' and body->>'state' in ('open','checking','waiting','disputed') and ((body->>'due')::bigint<=$5 or (body->>'next')::bigint<=$5 and (body->>'stage')::integer<3))
      or exists(select 1 from record where tenant=$1 and kind='helpers' and body->>'state'='working' and (body->>'until')::bigint<=$5)
      or exists(select 1 from record where tenant=$1 and kind='events' and body->>'state'<>'done')
      or exists(select 1 from record where tenant=$1 and kind='invites' and (body->>'at')::bigint<$3 and body->>'answered'='false' and body->>'escalated' is distinct from 'true')
      or ($4 and exists(select 1 from record where tenant=$1 and kind='outbox' and body->>'state' not in ('done','manual') and (body->>'next')::bigint<=$5)) as due`,
      [this.tenant, now - 21600000, now - 86400000, relay, now],
    );
    return r.rows[0].due;
  }
  async point<K extends Kind>(kind: K, key: string, digest = false) {
    const row = await this.pool.query(
      "select body from record join workspace using(tenant) where tenant=$1 and ready and kind=$2 and " +
        (digest ? "body->>'digest'" : "id") +
        "=$3",
      [this.tenant, kind, key],
    );
    return row.rows[0]?.body as RecordFor<K> | undefined;
  }
  async profile(a: Auth) {
    const s = blank(),
      u = await this.point("people", a.uid);
    if (u) s.people[u.id] = u;
    return context(s, a, Date.now()).user;
  }
  async sensitiveActions(filters: {
    uid?: string;
    target?: string;
    cursor?: string;
  }) {
    const [at, id] = filters.cursor?.split(":") ?? [];
    const pageSize = 10;
    // One statement keeps both sides of a concurrent archive move in one snapshot.
    const { rows } = await this.pool.query<AdminAction>(
      `select id, body->'at' as at, body->>'kind' as kind, body->>'op' as op,
              body->>'uid' as uid, body->>'client' as client,
              body->>'target' as target, body->>'action' as action, body->>'reason' as reason
         from (
           select id, body from journal where tenant=$1 and kind='audit'
           union all
           select id, body from journal_archive where tenant=$1 and kind='audit'
         ) events
        where body->>'kind'='sensitive_admin_action'
          and ($2::text is null or body->>'uid'=$2)
          and ($3::text is null or body->>'target'=$3)
          and ($4::bigint is null or ((body->>'at')::bigint, id) < ($4, $5))
        order by (body->>'at')::bigint desc, id desc limit $6`,
      [this.tenant, filters.uid, filters.target, at, id, pageSize + 1],
    );
    const last = rows[pageSize - 1];
    return {
      items: rows.slice(0, pageSize),
      next: rows.length > pageSize ? last.at + ":" + last.id : null,
    };
  }
  async maintain(days: number, dryRun = true) {
    check(Number.isInteger(days) && days >= 30, "归档至少保留最近 30 天");
    const c = await this.pool.connect(),
      now = Date.now();
    try {
      await c.query("begin");
      await c.query("select seq from workspace where tenant=$1 for update", [
        this.tenant,
      ]);
      const counts: Record<string, number> = {};
      for (const [table, field] of [
        ["journal", "(body->>'at')::bigint<$2"],
        ["changes", "created_at<to_timestamp($2/1000.0)"],
      ]) {
        const sql =
          "with moved as (delete from " +
          table +
          " where tenant=$1 and ctid in (select ctid from " +
          table +
          " where tenant=$1 and " +
          field +
          " limit 5000) returning *) insert into " +
          table +
          "_archive select * from moved";
        counts[table] =
          (await c.query(sql, [this.tenant, now - days * 86400000])).rowCount ??
          0;
      }
      counts.sessions =
        (
          await c.query(
            "delete from sessions where tenant=$1 and (until_at<=now() or absolute_until<=now())",
            [this.tenant],
          )
        ).rowCount ?? 0;
      const expiredBudgets = await c.query(
        `delete from write_budgets where tenant=$1
         and expires_at <= coalesce($2::bigint, floor(extract(epoch from clock_timestamp()) * 1000)::bigint)`,
        [this.tenant, this.flags.now?.() ?? null],
      );
      if (expiredBudgets.rowCount)
        counts.writeBudgets = expiredBudgets.rowCount;
      const staleRateLimits =
        (
          await c.query(
            "delete from rate_limits where tenant=$1 and window_start<$2",
            [this.tenant, now - 3600000],
          )
        ).rowCount ?? 0;
      if (staleRateLimits) counts.rateLimits = staleRateLimits;
      const oauthCleaned =
        ((
          await c.query(
            "delete from oauth_pending where tenant=$1 and until_at<=now()",
            [this.tenant],
          )
        ).rowCount ?? 0) +
        ((
          await c.query(
            "delete from oauth_codes where tenant=$1 and until_at<=now()",
            [this.tenant],
          )
        ).rowCount ?? 0) +
        ((
          await c.query(
            "delete from oauth_tokens where tenant=$1 and (refresh_exp<=now() or (revoked_at is not null and revoked_at<now()-interval '7 days'))",
            [this.tenant],
          )
        ).rowCount ?? 0) +
        ((
          await c.query(
            "delete from oauth_clients c where c.tenant=$1 and c.last_used_at<now()-interval '30 days' and not exists(select 1 from oauth_tokens t where t.tenant=c.tenant and t.client_id=c.client_id and t.revoked_at is null and t.refresh_exp>now())",
            [this.tenant],
          )
        ).rowCount ?? 0);
      if (oauthCleaned) counts.oauth = oauthCleaned;
      const expired = await c.query(
        "select id from record where tenant=$1 and kind='grants' and (body->>'exp')::bigint<=$2 limit 5000",
        [this.tenant, now],
      );
      const stale = await c.query(
        "select kind,id from record where tenant=$1 and ((kind in ('visits','drafts') and (body->>'at')::bigint<$2) or (kind='leases' and body->>'state' in ('abstained','expired') and (body->>'until')::bigint<$2)) limit 5000",
        [this.tenant, now - days * 86400000],
      );
      counts.grants = expired.rows.length;
      if (stale.rows.length) counts.ephemeral = stale.rows.length;
      await this.write(c, [
        ...expired.rows.map(
          (x) => ["grants", x.id, null] as [Kind, string, null],
        ),
        ...stale.rows.map(
          (x) => [x.kind as Kind, x.id, null] as [Kind, string, null],
        ),
      ]);
      await c.query(dryRun ? "rollback" : "commit");
      return counts;
    } catch (e) {
      await c.query("rollback");
      throw e;
    } finally {
      c.release();
    }
  }
}
