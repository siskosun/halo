import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { payloadDigest } from "../contracts/room-collab.ts";
import { agentsEnabled } from "../domain/room-agents.ts";
import { hash } from "../domain/model.ts";
import {
  allows,
  allowedCategories,
  citationsAllowed,
  parseProposal,
  parseSummaryJob,
  summaryAction,
  summaryCitations,
  summaryMaterial,
  summaryPublishText,
  syncAction,
  syncEnabled,
  widens,
  type SummaryAction,
  type SummaryJobMeta,
  type SummarySourceEvent,
  type SyncAction,
  type SyncPolicy,
  type SyncProposal,
} from "../domain/room-sync.ts";
import type { Store } from "./store.ts";
import { commitPublicEvent } from "./room-topics.ts";

// W05 (#133): room sync policy and private phase summaries.
//
// Every mutating call runs in one transaction under the same chain as
// RoomTopics: tenant membership row, chat advisory lock, room FOR UPDATE,
// directory/roster/session verification (verify()) and the existing pause on
// roster loss. Access failures return undefined so the route answers 404 with
// an empty body and never reveals whether the room exists.

export type SyncUser = { uid: string; epoch: number; sessionHash: string };
type ListMembers = (chat: string) => Promise<string[]>;

type Room = {
  id: string;
  chat_id: string;
  state: string;
  managed: boolean;
  owner: string;
  revision: number;
  reopen_required: boolean;
  members_snapshot: string[];
  expires: Date;
  expiresAtMs: number;
  live: boolean;
  sync_policy: SyncPolicy;
  sync_proposal: unknown;
};
type Member = {
  uid: string;
  epoch: number;
  slot: string | null;
  withdrawn: boolean;
  invited: boolean;
  role: string;
  visible_from: number;
};

export type SyncView = {
  policy: SyncPolicy;
  revision: number;
  pending?: SyncProposal;
};

export type SyncOutcome =
  | {
      code: "ok";
      policy: SyncPolicy;
      revision: number;
      pending?: SyncProposal;
      applied?: boolean;
    }
  | {
      code:
        | "conflict"
        | "stale_revision"
        | "denied"
        | "closed"
        | "expired"
        | "no_proposal"
        | "not_widening"
        | "requires_proposal";
    };

export type SummaryView = {
  draftId: string;
  agentId: string | null;
  floorSeq: number;
  fromSeq: number;
  toSeq: number;
  state: "draft" | "invalid";
  text: string;
  citations: number[];
  createdAtMs: number;
};

export type SummaryList = { revision: number; summaries: SummaryView[] };

export type SummaryOutcome =
  | {
      code: "ok";
      action: "request";
      revision: number;
      jobId: string;
      agentId: string;
      fromSeq: number;
      toSeq: number;
    }
  | {
      code: "ok";
      action: "confirm";
      revision: number;
      draftId: string;
      seq: number;
      channel: "feishu" | "web";
    }
  | {
      code: "ok";
      action: "discard";
      revision: number;
      draftId: string;
    }
  | {
      code:
        | "busy"
        | "offline"
        | "conflict"
        | "stale_revision"
        | "stale_scope"
        | "out_of_scope"
        | "denied"
        | "closed"
        | "expired"
        | "invalid"
        | "not_found";
    };

type DraftRow = {
  id: string;
  owner_uid: string;
  floor_seq: number;
  from_seq: number;
  to_seq: number;
  state: string;
  text: string;
  citations: unknown;
  job_id: string | null;
};

type SummaryTarget = {
  agentId: string;
  alias: string;
  device: string;
  roleText: string;
  visibleFrom: number;
};

function citationsOf(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((n): n is number => typeof n === "number")
    : [];
}

export class RoomSync {
  constructor(private db: Store) {}

  private async transaction<T>(action: (tx: PoolClient) => Promise<T>) {
    const tx = await this.db.pool.connect();
    try {
      await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const value = await action(tx);
      await tx.query("COMMIT");
      return value;
    } catch (error) {
      await tx.query("ROLLBACK");
      throw error;
    } finally {
      tx.release();
    }
  }

  private async lock(tx: PoolClient, chat: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      this.db.tenant,
      chat,
    ]);
  }

  // Mirrors RoomTopics.verify: directory freshness, member epochs and roster
  // snapshot must all agree before a caller may see or change anything.
  private async verify(tx: PoolClient, room: Room | undefined, ids: string[]) {
    const tenant = this.db.tenant;
    const directory = await tx.query(
      `SELECT 1 FROM record WHERE tenant=$1 AND kind='policies' AND id='system'
 AND (body->>'lastSync')::bigint > extract(epoch from clock_timestamp()-interval '60 seconds')*1000
 AND (body#>>'{directorySync,state}') IS DISTINCT FROM 'failed' FOR SHARE`,
      [tenant],
    );
    if (!directory.rowCount) ids = [];
    const { rows } = await tx.query<{ id: string; epoch: number }>(
      `SELECT p.id,(p.body->>'epoch')::int epoch FROM record p JOIN workspace w ON w.tenant=p.tenant AND w.ready
 WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[]) AND p.body->>'active'='true' ORDER BY p.id FOR SHARE OF p,w`,
      [tenant, ids],
    );
    const epochs = new Map(rows.map((p) => [p.id, p.epoch]));
    const members = room
      ? (
          await tx.query<Member>(
            "SELECT * FROM room_member WHERE tenant=$1 AND room=$2 ORDER BY uid FOR UPDATE",
            [tenant, room.id],
          )
        ).rows
      : [];
    const synced =
      ids.length > 0 &&
      epochs.size === ids.length &&
      rows.every((p) => Number.isInteger(p.epoch)) &&
      (!room ||
        (JSON.stringify([...ids].sort()) ===
          JSON.stringify(room.members_snapshot) &&
          members.every((m) => m.withdrawn || epochs.get(m.uid) === m.epoch)));
    return { members, synced };
  }

  private async pause(tx: PoolClient, tenant: string, room: Room) {
    const key = [tenant, room.id];
    await tx.query(
      "UPDATE room SET state='paused',revision=revision+1,reopen_required=true WHERE tenant=$1 AND id=$2 AND state<>'ended' AND NOT reopen_required",
      key,
    );
    await tx.query(
      "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
      key,
    );
    await tx.query(
      "UPDATE room_outbox SET state='cancelled',needs_check=attempts>0 WHERE tenant=$1 AND room=$2 AND state='pending'",
      key,
    );
  }

  private async access<T>(
    user: SyncUser,
    listMembers: ListMembers,
    roomId: string,
    options: { allowExpired: boolean },
    action: (tx: PoolClient, room: Room, me: Member) => Promise<T>,
  ): Promise<T | undefined> {
    if (!syncEnabled() || !agentsEnabled()) return undefined;
    const tenant = this.db.tenant;
    const candidates = await this.db.pool.query<{
      id: string;
      chat_id: string;
    }>(
      `SELECT r.id,r.chat_id FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn
       AND ($4::boolean OR r.expires>now()) AND r.id=$5 ORDER BY r.expires DESC`,
      [tenant, user.uid, user.epoch, options.allowExpired, roomId],
    );
    const candidate = candidates.rows[0];
    if (!candidate) return undefined;
    const chat = candidate.chat_id;
    const ids = await listMembers(chat).catch(() => []);
    return this.transaction(async (tx) => {
      await this.lock(tx, chat);
      const key = [tenant, candidate.id];
      const {
        rows: [room],
      } = await tx.query<Room>(
        `SELECT *,floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs",
                expires>clock_timestamp() AS live
         FROM room WHERE tenant=$1 AND id=$2 AND chat_id=$3
         AND ($4::boolean OR expires>clock_timestamp()) FOR UPDATE`,
        [...key, chat, options.allowExpired],
      );
      if (!room) return undefined;
      const { members, synced } = await this.verify(tx, room, ids);
      if (
        !synced &&
        room.managed &&
        room.state !== "ended" &&
        !room.reopen_required &&
        room.live
      )
        await this.pause(tx, tenant, room);
      if (room.managed && (!agentsEnabled() || room.reopen_required))
        return undefined;
      const me = members.find(
        (m) => m.uid === user.uid && !m.withdrawn && m.epoch === user.epoch,
      );
      if (!synced || !me) return undefined;
      if (
        !(
          await tx.query(
            `SELECT 1 FROM sessions WHERE tenant=$1 AND token_hash=$2
        AND until_at>clock_timestamp() AND absolute_until>clock_timestamp()
        AND profile->>'uid'=$3 AND (profile->>'epoch')::int=$4 FOR SHARE`,
            [tenant, user.sessionHash, user.uid, user.epoch],
          )
        ).rowCount
      )
        return undefined;
      if (me.invited) return undefined;
      return action(tx, room, me);
    });
  }

  private async prior<T>(
    tx: PoolClient,
    tenant: string,
    room: string,
    uid: string,
    requestId: string,
    command: string,
  ): Promise<T | { code: "conflict" } | undefined> {
    const {
      rows: [row],
    } = await tx.query<{ command: string; result: T }>(
      "SELECT command,result FROM room_web_request WHERE tenant=$1 AND room=$2 AND uid=$3 AND client_id=$4",
      [tenant, room, uid, requestId],
    );
    if (!row) return undefined;
    return row.command === command
      ? row.result
      : ({ code: "conflict" } as const);
  }

  private async remember(
    tx: PoolClient,
    tenant: string,
    room: string,
    uid: string,
    requestId: string,
    command: string,
    result: unknown,
  ) {
    await tx.query(
      "INSERT INTO room_web_request(tenant,room,uid,client_id,command,result) VALUES($1,$2,$3,$4,$5,$6)",
      [tenant, room, uid, requestId, command, result],
    );
  }

  // Apply a same-level/narrowing policy or a fully confirmed widening. One
  // revision bump fences every in-flight delivery; out-of-scope pending rows
  // are cancelled in the same transaction (attempts>0 is marked for manual
  // check, never claimed as withdrawn). In-scope pending rows carry over to
  // the new revision, and no historical row is ever re-created or backfilled.
  private async applyPolicy(
    tx: PoolClient,
    room: Room,
    policy: SyncPolicy,
    actor: string,
    auditAction: string,
  ): Promise<number> {
    const tenant = this.db.tenant;
    const {
      rows: [updated],
    } = await tx.query<{ revision: number }>(
      "UPDATE room SET sync_policy=$3,sync_proposal=NULL,revision=revision+1 WHERE tenant=$1 AND id=$2 RETURNING revision",
      [tenant, room.id, policy],
    );
    const revision = updated.revision;
    const allowed = allowedCategories(policy) as string[];
    const blockJob = !allows(policy, "answer");
    const blockWebHuman = !allows(policy, "human");
    const cancelled = await tx.query<{ id: string }>(
      `UPDATE room_outbox o SET state='cancelled',needs_check=(o.attempts>0)
       WHERE o.tenant=$1 AND o.room=$2 AND o.state='pending' AND o.channel='feishu'
         AND (o.category <> ALL($3::text[])
           OR ($4::boolean AND EXISTS(SELECT 1 FROM room_job j
                WHERE j.tenant=o.tenant AND j.room=o.room AND j.id=o.id AND j.state IN ('pending','claimed')))
           OR ($5::boolean AND EXISTS(SELECT 1 FROM room_event e
                WHERE e.tenant=o.tenant AND e.room=o.room AND e.seq=o.seq AND e.source='web' AND e.kind='question')))
       RETURNING o.id`,
      [tenant, room.id, allowed, blockJob, blockWebHuman],
    );
    if (cancelled.rows.length)
      await tx.query(
        "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND id=ANY($3::text[]) AND state IN ('pending','claimed')",
        [tenant, room.id, cancelled.rows.map((row) => row.id)],
      );
    await tx.query(
      "UPDATE room_outbox SET revision=$3 WHERE tenant=$1 AND room=$2 AND state='pending' AND revision<>$3",
      [tenant, room.id, revision],
    );
    await tx.query("INSERT INTO room_audit VALUES($1,$2,$3,$4,$5)", [
      tenant,
      room.id,
      actor,
      auditAction,
      policy,
    ]);
    return revision;
  }

  async state(
    user: SyncUser,
    listMembers: ListMembers,
    roomId: string,
  ): Promise<SyncView | undefined> {
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: false },
      async (_tx, room) => {
        const pending = parseProposal(room.sync_proposal);
        return {
          policy: room.sync_policy,
          revision: room.revision,
          ...(pending ? { pending } : {}),
        };
      },
    );
  }

  async act(
    user: SyncUser,
    listMembers: ListMembers,
    roomId: string,
    request: SyncAction,
  ): Promise<SyncOutcome | undefined> {
    const parsed = syncAction.safeParse(request);
    if (!parsed.success) return { code: "denied" };
    const action = parsed.data;
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: true },
      async (tx, room, me) => {
        const tenant = this.db.tenant;
        const payload = {
          action: action.action,
          expectedRevision: action.expectedRevision,
          ...("policy" in action ? { policy: action.policy } : {}),
        };
        const command = "sync:" + hash(payloadDigest(payload));
        const prior = await this.prior<SyncOutcome>(
          tx,
          tenant,
          room.id,
          user.uid,
          action.requestId,
          command,
        );
        if (prior) return prior;
        const finish = async (result: SyncOutcome): Promise<SyncOutcome> => {
          if (result.code === "ok")
            await this.remember(
              tx,
              tenant,
              room.id,
              user.uid,
              action.requestId,
              command,
              result,
            );
          return result;
        };
        if (
          (action.action === "set" ||
            action.action === "propose" ||
            action.action === "withdraw") &&
          me.role !== "host"
        )
          return finish({ code: "denied" });
        if (
          action.action === "confirm" &&
          me.role !== "host" &&
          me.role !== "member"
        )
          return finish({ code: "denied" });
        if (!room.live) return finish({ code: "expired" });
        if (room.state === "ended" || room.reopen_required)
          return finish({ code: "closed" });
        if (action.expectedRevision !== room.revision)
          return finish({ code: "stale_revision" });
        const pending = parseProposal(room.sync_proposal);
        switch (action.action) {
          case "set": {
            // Widening never applies directly; it needs a confirmed proposal.
            if (widens(room.sync_policy, action.policy))
              return finish({ code: "requires_proposal" });
            const revision = await this.applyPolicy(
              tx,
              room,
              action.policy,
              user.uid,
              "sync_set",
            );
            return finish({
              code: "ok",
              policy: action.policy,
              revision,
            });
          }
          case "propose": {
            if (!widens(room.sync_policy, action.policy))
              return finish({ code: "not_widening" });
            const { rows } = await tx.query<{ uid: string }>(
              `SELECT uid FROM room_member WHERE tenant=$1 AND room=$2
               AND NOT invited AND NOT withdrawn AND role IN ('host','member') ORDER BY uid`,
              [tenant, room.id],
            );
            const required = rows.map((row) => row.uid);
            if (!required.includes(user.uid)) return finish({ code: "denied" });
            const proposal: SyncProposal = {
              id: randomUUID(),
              policy: action.policy,
              baseRevision: room.revision,
              createdBy: user.uid,
              createdAtMs: Date.now(),
              required,
              confirmed: [],
            };
            await tx.query(
              "UPDATE room SET sync_proposal=$3::jsonb WHERE tenant=$1 AND id=$2",
              [tenant, room.id, JSON.stringify(proposal)],
            );
            await tx.query(
              "INSERT INTO room_audit VALUES($1,$2,$3,'sync_propose',$4)",
              [tenant, room.id, user.uid, action.policy],
            );
            return finish({
              code: "ok",
              policy: room.sync_policy,
              revision: room.revision,
              pending: proposal,
            });
          }
          case "confirm": {
            if (!pending) return finish({ code: "no_proposal" });
            if (!pending.required.includes(user.uid))
              return finish({ code: "denied" });
            const confirmed = pending.confirmed.includes(user.uid)
              ? pending.confirmed
              : [...pending.confirmed, user.uid].sort();
            const updated = { ...pending, confirmed };
            if (pending.required.every((uid) => confirmed.includes(uid))) {
              const revision = await this.applyPolicy(
                tx,
                room,
                pending.policy,
                user.uid,
                "sync_confirmed",
              );
              return finish({
                code: "ok",
                policy: pending.policy,
                revision,
                applied: true,
              });
            }
            await tx.query(
              "UPDATE room SET sync_proposal=$3::jsonb WHERE tenant=$1 AND id=$2",
              [tenant, room.id, JSON.stringify(updated)],
            );
            await tx.query(
              "INSERT INTO room_audit VALUES($1,$2,$3,'sync_confirm_ack',$4)",
              [tenant, room.id, user.uid, pending.policy],
            );
            return finish({
              code: "ok",
              policy: room.sync_policy,
              revision: room.revision,
              pending: updated,
              applied: false,
            });
          }
          case "withdraw": {
            if (!pending)
              return finish({
                code: "ok",
                policy: room.sync_policy,
                revision: room.revision,
              });
            await tx.query(
              "UPDATE room SET sync_proposal=NULL WHERE tenant=$1 AND id=$2",
              [tenant, room.id],
            );
            await tx.query(
              "INSERT INTO room_audit VALUES($1,$2,$3,'sync_withdraw',$4)",
              [tenant, room.id, user.uid, pending.policy],
            );
            return finish({
              code: "ok",
              policy: room.sync_policy,
              revision: room.revision,
            });
          }
        }
      },
    );
  }

  async summaries(
    user: SyncUser,
    listMembers: ListMembers,
    roomId: string,
  ): Promise<SummaryList | undefined> {
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: false },
      async (tx, room) => {
        const { rows } = await tx.query<{
          draftId: string;
          agentId: string | null;
          floorSeq: number;
          fromSeq: number;
          toSeq: number;
          state: "draft" | "invalid";
          text: string;
          citations: unknown;
          createdAtMs: number;
        }>(
          `SELECT id::text AS "draftId",agent_id::text AS "agentId",
                  floor_seq AS "floorSeq",from_seq AS "fromSeq",to_seq AS "toSeq",
                  state,text,citations,
                  floor(extract(epoch FROM created_at)*1000)::float8 AS "createdAtMs"
           FROM room_summary
           WHERE tenant=$1 AND room=$2 AND owner_uid=$3 AND state IN ('draft','invalid')
           ORDER BY created_at DESC,id`,
          [this.db.tenant, room.id, user.uid],
        );
        return {
          revision: room.revision,
          summaries: rows.map((row) => ({
            ...row,
            citations: citationsOf(row.citations),
          })),
        };
      },
    );
  }

  private async summaryTarget(
    tx: PoolClient,
    roomId: string,
    agentId: string,
  ): Promise<SummaryTarget | undefined> {
    const tenant = this.db.tenant;
    const {
      rows: [row],
    } = await tx.query<{
      agentId: string;
      alias: string;
      device: string | null;
      roleText: string;
      state: string;
      consent: boolean;
      online: boolean;
      withdrawn: boolean;
      invited: boolean;
      role: string;
      visibleFrom: number;
      personActive: boolean;
      personEpoch: number | null;
      epoch: number;
      deviceOk: boolean;
    }>(
      `SELECT a.agent_id::text AS "agentId",a.alias,a.device,a.role_text AS "roleText",
              a.state,a.consent,
              coalesce(a.seen BETWEEN clock_timestamp()-interval '45 seconds' AND clock_timestamp(),false) AS online,
              m.epoch,m.withdrawn,m.invited,m.role,m.visible_from AS "visibleFrom",
              coalesce(p.body->>'active'='true',false) AS "personActive",
              (p.body->>'epoch')::int AS "personEpoch",
              coalesce(d.id IS NOT NULL AND NOT d.revoked AND d.expires>clock_timestamp()
                AND d.uid=a.uid AND d.epoch=m.epoch,false) AS "deviceOk"
       FROM room_agent a
       JOIN room_member m ON m.tenant=a.tenant AND m.room=a.room AND m.uid=a.uid
       LEFT JOIN record p ON p.tenant=a.tenant AND p.kind='people' AND p.id=a.uid
       LEFT JOIN duet_device d ON d.tenant=a.tenant AND d.id=a.device
       WHERE a.tenant=$1 AND a.room=$2 AND a.agent_id=$3`,
      [tenant, roomId, agentId],
    );
    if (
      !row ||
      row.state !== "active" ||
      !row.consent ||
      !row.device ||
      !row.online ||
      row.withdrawn ||
      row.invited ||
      (row.role !== "host" && row.role !== "member") ||
      !row.personActive ||
      row.personEpoch !== row.epoch ||
      !row.deviceOk
    )
      return undefined;
    return {
      agentId: row.agentId,
      alias: row.alias,
      device: row.device,
      roleText: row.roleText,
      visibleFrom: row.visibleFrom,
    };
  }

  async summariesAct(
    user: SyncUser,
    listMembers: ListMembers,
    roomId: string,
    request: SummaryAction,
  ): Promise<SummaryOutcome | undefined> {
    const parsed = summaryAction.safeParse(request);
    if (!parsed.success) return { code: "invalid" };
    const action = parsed.data;
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: true },
      async (tx, room, me) => {
        const tenant = this.db.tenant;
        const payload =
          action.action === "request"
            ? {
                action: action.action,
                expectedRevision: action.expectedRevision,
                agentId: action.agentId,
                ...(action.fromSeq !== undefined
                  ? { fromSeq: action.fromSeq }
                  : {}),
                ...(action.toSeq !== undefined ? { toSeq: action.toSeq } : {}),
              }
            : action.action === "confirm"
              ? {
                  action: action.action,
                  expectedRevision: action.expectedRevision,
                  draftId: action.draftId,
                }
              : { action: action.action, draftId: action.draftId };
        const command = "summary:" + hash(payloadDigest(payload));
        const prior = await this.prior<SummaryOutcome>(
          tx,
          tenant,
          room.id,
          user.uid,
          action.requestId,
          command,
        );
        if (prior) return prior;
        const finish = async (
          result: SummaryOutcome,
        ): Promise<SummaryOutcome> => {
          if (result.code === "ok")
            await this.remember(
              tx,
              tenant,
              room.id,
              user.uid,
              action.requestId,
              command,
              result,
            );
          return result;
        };
        if (me.role !== "host" && me.role !== "member")
          return finish({ code: "denied" });
        if (action.action === "request") {
          if (!room.live) return finish({ code: "expired" });
          if (room.state === "ended" || room.reopen_required)
            return finish({ code: "closed" });
          if (action.expectedRevision !== room.revision)
            return finish({ code: "stale_revision" });
          // No online, consenting, authorised target: change nothing, keep
          // the room and its history untouched so a later retry can succeed.
          const target = await this.summaryTarget(tx, room.id, action.agentId);
          if (!target) return finish({ code: "offline" });
          const busy = await tx.query(
            "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed') LIMIT 1",
            [tenant, room.id],
          );
          if (room.state !== "active" || busy.rowCount)
            return finish({ code: "busy" });
          const rate = await tx.query<{ count: number }>(
            `SELECT count(*)::int AS count FROM room_job
             WHERE tenant=$1 AND room=$2 AND scheduled_at>statement_timestamp()-interval '1 minute'`,
            [tenant, room.id],
          );
          if (rate.rows[0].count >= 12) return finish({ code: "busy" });
          const {
            rows: [scope],
          } = await tx.query<{ floor: number; maxseq: number }>(
            `SELECT coalesce((SELECT max(visible_from) FROM room_member
                       WHERE tenant=$1 AND room=$2 AND NOT invited AND NOT withdrawn),1)::int AS floor,
                    coalesce((SELECT max(seq) FROM room_event WHERE tenant=$1 AND room=$2),0)::int AS maxseq`,
            [tenant, room.id],
          );
          // Summary floor is the web visibility floor of every current member
          // (and of the requester and the target's owner), never the looser
          // agent context floor: shareHistory cannot widen a summary.
          const floor = Math.max(
            scope.floor,
            me.visible_from,
            target.visibleFrom,
          );
          const maxSeq = scope.maxseq;
          const toSeq = Math.min(action.toSeq ?? maxSeq, maxSeq);
          const fromSeq = action.fromSeq ?? floor;
          if (toSeq < floor || fromSeq < floor || fromSeq > toSeq)
            return finish({ code: "out_of_scope" });
          const { rows: sourceEvents } = await tx.query<
            SummarySourceEvent & { kind: string }
          >(
            `SELECT seq,actor,coalesce(public_text,text) AS text,kind FROM room_event
             WHERE tenant=$1 AND room=$2 AND seq BETWEEN $3 AND $4
               AND kind IN ('question','answer','material') ORDER BY seq LIMIT 200`,
            [tenant, room.id, fromSeq, toSeq],
          );
          const material = summaryMaterial(sourceEvents, {
            floorSeq: floor,
            fromSeq,
            toSeq,
          });
          if (material.length <= 1) return finish({ code: "out_of_scope" });
          const jobId = randomUUID();
          const meta: SummaryJobMeta = {
            ownerUid: user.uid,
            floorSeq: floor,
            fromSeq,
            toSeq,
          };
          const inserted = await tx.query(
            `INSERT INTO room_job(tenant,room,id,revision,slot,events,device,agent_id,role_text,legacy,purpose,summary)
             SELECT tenant,id,$3,revision,$4,$5,$6,$7,$8,false,'summary',$9::jsonb
             FROM room WHERE tenant=$1 AND id=$2
             ON CONFLICT DO NOTHING`,
            [
              tenant,
              room.id,
              jobId,
              target.alias,
              JSON.stringify(material),
              target.device,
              target.agentId,
              target.roleText,
              JSON.stringify(meta),
            ],
          );
          if (inserted.rowCount !== 1) return finish({ code: "busy" });
          await tx.query(
            "INSERT INTO room_audit VALUES($1,$2,$3,'summary_request',$4)",
            [tenant, room.id, user.uid, target.agentId],
          );
          return finish({
            code: "ok",
            action: "request",
            revision: room.revision,
            jobId,
            agentId: target.agentId,
            fromSeq,
            toSeq,
          });
        }
        const {
          rows: [draft],
        } = await tx.query<DraftRow>(
          "SELECT * FROM room_summary WHERE tenant=$1 AND room=$2 AND id=$3 AND owner_uid=$4 FOR UPDATE",
          [tenant, room.id, action.draftId, user.uid],
        );
        // Another member's draft id and a non-existent one are indistinguishable.
        if (!draft) return finish({ code: "not_found" });
        if (action.action === "discard") {
          if (draft.state === "discarded")
            return finish({
              code: "ok",
              action: "discard",
              revision: room.revision,
              draftId: draft.id,
            });
          if (draft.state !== "draft" && draft.state !== "invalid")
            return finish({ code: "conflict" });
          await tx.query(
            "UPDATE room_summary SET state='discarded',updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3",
            [tenant, room.id, draft.id],
          );
          await tx.query(
            "INSERT INTO room_audit VALUES($1,$2,$3,'summary_discard',$4)",
            [tenant, room.id, user.uid, draft.id],
          );
          return finish({
            code: "ok",
            action: "discard",
            revision: room.revision,
            draftId: draft.id,
          });
        }
        // confirm
        if (!room.live) return finish({ code: "expired" });
        if (room.state === "ended" || room.reopen_required)
          return finish({ code: "closed" });
        if (room.state !== "active") return finish({ code: "busy" });
        if (action.expectedRevision !== room.revision)
          return finish({ code: "stale_revision" });
        if (draft.state === "invalid") return finish({ code: "invalid" });
        if (draft.state !== "draft") return finish({ code: "conflict" });
        const {
          rows: [scope],
        } = await tx.query<{ floor: number }>(
          `SELECT coalesce(max(visible_from),1)::int AS floor FROM room_member
           WHERE tenant=$1 AND room=$2 AND NOT invited AND NOT withdrawn`,
          [tenant, room.id],
        );
        // Someone joined after the draft was generated: the visible floor grew,
        // so the old draft could expose pre-join content. Never publish it.
        if (scope.floor !== draft.floor_seq || draft.to_seq < scope.floor)
          return finish({ code: "stale_scope" });
        const { rows: anchors } = await tx.query<{ seq: number }>(
          "SELECT seq FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3 AND kind IN ('question','answer','material')",
          [tenant, room.id, draft.to_seq],
        );
        if (!anchors.length) return finish({ code: "stale_scope" });
        const citations = citationsOf(draft.citations);
        if (citations.length) {
          const { rows } = await tx.query<{ seq: number }>(
            "SELECT seq FROM room_event WHERE tenant=$1 AND room=$2 AND seq=ANY($3::int[]) AND kind IN ('question','answer','material')",
            [tenant, room.id, citations],
          );
          if (
            !citationsAllowed(
              citations,
              draft.floor_seq,
              draft.to_seq,
              new Set(rows.map((row) => Number(row.seq))),
            )
          )
            return finish({ code: "invalid" });
        }
        const text = summaryPublishText(draft.text);
        const committed = await commitPublicEvent(tx, {
          tenant,
          room: room.id,
          authorUid: user.uid,
          actor: me.slot ?? "member",
          kind: "answer",
          text,
          revision: room.revision,
          source: "web",
        });
        const toFeishu = allows(room.sync_policy, "summary");
        await tx.query(
          `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel,state,remote_id)
           VALUES($1,$2,$3,$4,$5,$6,$7,'summary',$8,$9,NULL)`,
          [
            tenant,
            room.id,
            randomUUID(),
            room.revision,
            committed.seq,
            text,
            randomUUID(),
            toFeishu ? "feishu" : "web",
            toFeishu ? "pending" : "delivered",
          ],
        );
        await tx.query(
          "UPDATE room_summary SET state='published',confirmed_at=clock_timestamp(),updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3",
          [tenant, room.id, draft.id],
        );
        await tx.query(
          "INSERT INTO room_audit VALUES($1,$2,$3,'summary_publish',$4)",
          [tenant, room.id, user.uid, draft.id],
        );
        return finish({
          code: "ok",
          action: "confirm",
          revision: room.revision,
          draftId: draft.id,
          seq: committed.seq,
          channel: toFeishu ? "feishu" : "web",
        });
      },
    );
  }
}

// Store the private draft produced by a purpose='summary' room_result. The
// public timeline is not touched here; citations are validated against the
// public events inside [floorSeq, toSeq] and an out-of-range or non-public
// reference makes the draft unusable ('invalid'), never publishable.
export async function saveSummaryDraft(
  tx: PoolClient,
  tenant: string,
  input: {
    room: string;
    jobId: string;
    ownerUid: string;
    agentId: string | null;
    floorSeq: number;
    fromSeq: number;
    toSeq: number;
    text: string;
  },
): Promise<{
  draftId: string;
  state: "draft" | "invalid";
  citations: number[];
}> {
  const citations = summaryCitations(input.text);
  let state: "draft" | "invalid" = "draft";
  if (citations.some((seq) => seq < input.floorSeq || seq > input.toSeq))
    state = "invalid";
  if (state === "draft" && citations.length) {
    const { rows } = await tx.query<{ seq: number }>(
      "SELECT seq FROM room_event WHERE tenant=$1 AND room=$2 AND seq=ANY($3::int[]) AND kind IN ('question','answer','material')",
      [tenant, input.room, citations],
    );
    if (
      !citationsAllowed(
        citations,
        input.floorSeq,
        input.toSeq,
        new Set(rows.map((row) => Number(row.seq))),
      )
    )
      state = "invalid";
  }
  const {
    rows: [row],
  } = await tx.query<{ id: string }>(
    `INSERT INTO room_summary(tenant,room,id,owner_uid,agent_id,floor_seq,from_seq,to_seq,state,text,citations,job_id)
     VALUES($1,$2,gen_random_uuid(),$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11)
     RETURNING id::text AS id`,
    [
      tenant,
      input.room,
      input.ownerUid,
      input.agentId,
      input.floorSeq,
      input.fromSeq,
      input.toSeq,
      state,
      input.text,
      JSON.stringify(citations),
      input.jobId,
    ],
  );
  return { draftId: row.id, state, citations };
}

// Parse the private metadata of a summary job (used by room_result).
export { parseSummaryJob };
