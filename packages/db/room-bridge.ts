import { agentsEnabled, type Management } from "../domain/room-agents.ts";
import { outboundAllowed } from "../domain/room-sync.ts";
import type { PoolClient } from "pg";
import { hash } from "../domain/model.ts";
import type { Store } from "./store.ts";
import {
  advance,
  advanceCollabTx,
  collabSchedulingEnabled,
  pauseRoom,
  RoomQueue,
  submitCollabTx,
} from "./room.ts";
import { submitControlTx } from "./room-controls.ts";
import {
  activeEmployeeEpoch,
  lockKeyFor,
  pauseWebRoom,
  verifyOriginRoom,
  webLockKey,
  webOriginEnabled,
} from "./room-origin.ts";
import { entryTx, parseGroupEntry } from "./room-entry.ts";
import {
  cancelReportPendingForChat,
  cancelReportPendingForRoom,
  reportNextRow,
  reportTransitionTx,
  type ReportOutboxRow,
} from "./room-report-outbox.ts";
import type { RoomInput } from "../contracts/room.ts";
import { RoomFeishuError } from "../adapters/room-feishu.ts";
import { reportsEnabled } from "./room-report.ts";
import { applyReportSwitchTx } from "./room-report-switch.ts";

export type EntryOutbox = {
  tenant: string;
  id: string;
  chat_id: string;
  inbound_message_id: string;
  kind: string;
  target_uid: string | null;
  uuid: string;
  text: string;
  state: string;
  attempts: number;
  first_attempt: Date | null;
  retry_at: Date | null;
  remote_id: string | null;
  needs_check: boolean;
  created_at: Date;
};

type Delivery = {
  id: string;
  room: string;
  revision: number;
  attempts: number;
  remote_id: string | null;
  text: string;
  uuid: string;
  seq: number;
  expired: boolean;
  category: string;
  channel: string;
};
type Room = {
  id: string;
  chat_id: string | null;
  origin: string;
  link_start_seq: number | null;
  state: string;
  managed: boolean;
  owner: string;
  next_seq: number;
  remaining: number;
  revision: number;
  reopen_required: boolean;
  members_snapshot: string[];
  valid: boolean;
  sync_policy: string;
};
type Member = {
  uid: string;
  slot: string | null;
  epoch: number;
  device: string | null;
  consent: boolean;
  withdrawn: boolean;
  invited: boolean;
  role: string;
  visible_from: number;
  share_history: boolean;
};
const safe = new Set([
  "已暂停",
  "调度过快，已暂停",
  "离线或未绑定，已暂停",
  "领取超时，已暂停",
  "授权失效，已暂停",
  "已结束",
]);
const failures = new Set(["答复已拦截", "已拒绝答复", "答复失败"]);

async function pause(tx: PoolClient, tenant: string, room: Room) {
  // B11 (#159): a web-origin room has no chat. Pausing it keeps the group
  // semantics (paused, revision+1, reopen_required=true, unfinished work
  // cancelled) through the shared service, whose fixed notice is written on
  // the web channel and never enters a group queue.
  if (room.origin === "web") {
    await pauseWebRoom(tx, tenant, room.id);
    return;
  }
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
  // Authorization/roster loss ends in-flight collab work too: active requests
  // pause and unfinished turns cancel without moving the cursor or publishing
  // any draft text.
  if (collabSchedulingEnabled()) {
    await tx.query(
      `UPDATE room_request_turn SET state='cancelled', updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND state IN ('pending','scheduled','awaiting_human')
         AND request IN (SELECT id FROM room_request WHERE tenant=$1 AND room=$2 AND state='active')`,
      key,
    );
    await tx.query(
      `UPDATE room_request SET state='paused', pause_reason='authorization_lost', updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND state='active'`,
      key,
    );
  }
  // C02 (#161): a paused room also retires its report deliveries. Unattemped
  // rows are cancelled; a row that already spent an attempt is quarantined as
  // uncertain instead of being reported as unsent or delivered.
  await cancelReportPendingForRoom(tx, tenant, room.id);
}

// B08 (#157): the entry outbound queue shares the same stop semantics as the
// room outbox: cancel everything pending for the chat (never falsely report a
// spent attempt as unsent), then pause the room and require re-opening.
async function stopChatLocked(tx: PoolClient, tenant: string, chat: string) {
  await tx.query(
    `UPDATE room_entry_outbox SET state='cancelled',needs_check=(attempts>0)
     WHERE tenant=$1 AND chat_id=$2 AND state='pending'`,
    [tenant, chat],
  );
  await cancelReportPendingForChat(tx, tenant, chat);
  const {
    rows: [room],
  } = await tx.query<Room>(
    "SELECT * FROM room WHERE tenant=$1 AND chat_id=$2 AND state<>'ended' FOR UPDATE",
    [tenant, chat],
  );
  if (!room) return;
  await pause(tx, tenant, room);
  await tx.query(
    "UPDATE room SET reopen_required=true WHERE tenant=$1 AND id=$2 AND state<>'ended'",
    [tenant, room.id],
  );
}

// Directory fresh + every live member is an active person + the room snapshot
// and member epochs still match. Fail-closed: any gap stops the chat.
async function entrySynced(
  tx: PoolClient,
  tenant: string,
  chat: string,
  ids: string[],
): Promise<boolean> {
  const unique = [...new Set(ids)].sort();
  if (!unique.length) return false;
  const directory = await tx.query(
    `SELECT 1 FROM record WHERE tenant=$1 AND kind='policies' AND id='system'
 AND (body->>'lastSync')::bigint > extract(epoch from clock_timestamp()-interval '60 seconds')*1000
 AND (body#>>'{directorySync,state}') IS DISTINCT FROM 'failed' FOR SHARE`,
    [tenant],
  );
  if (!directory.rowCount) return false;
  const { rows: people } = await tx.query<{ id: string; epoch: number }>(
    `SELECT p.id,(p.body->>'epoch')::int epoch FROM record p JOIN workspace w ON w.tenant=p.tenant AND w.ready
 WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[]) AND p.body->>'active'='true' ORDER BY p.id FOR SHARE OF p,w`,
    [tenant, unique],
  );
  if (
    people.length !== unique.length ||
    people.some((person) => !Number.isInteger(person.epoch))
  )
    return false;
  const epochs = new Map(people.map((person) => [person.id, person.epoch]));
  const {
    rows: [room],
  } = await tx.query<Room>(
    "SELECT * FROM room WHERE tenant=$1 AND chat_id=$2 AND state<>'ended' FOR UPDATE",
    [tenant, chat],
  );
  if (!room) return true;
  if (
    JSON.stringify([...room.members_snapshot].sort()) !== JSON.stringify(unique)
  )
    return false;
  const { rows: members } = await tx.query<{
    uid: string;
    epoch: number;
    withdrawn: boolean;
  }>(
    "SELECT uid,epoch,withdrawn FROM room_member WHERE tenant=$1 AND room=$2",
    [tenant, room.id],
  );
  return !members.some(
    (member) => !member.withdrawn && epochs.get(member.uid) !== member.epoch,
  );
}

// A minimal private notice is only useful while the owner still has an open,
// unexpired invitation in a live room of this chat.
async function privateAllowed(
  tx: PoolClient,
  tenant: string,
  chat: string,
  id: string,
): Promise<boolean> {
  const result = await tx.query(
    `SELECT 1 FROM room_entry_outbox o
     JOIN room_invitation i ON i.tenant=o.tenant AND i.owner_uid=o.target_uid
     JOIN room r ON r.tenant=i.tenant AND r.id=i.room AND r.chat_id=o.chat_id
     JOIN room_request q ON q.tenant=i.tenant AND q.room=i.room AND q.id=i.request
     WHERE o.tenant=$1 AND o.chat_id=$2 AND o.id=$3 AND o.target_uid IS NOT NULL
       AND i.state IN ('pending','later','accepted') AND i.expires>clock_timestamp()
       AND q.state NOT IN ('completed','cancelled','failed')
       AND r.state<>'ended' AND r.expires>clock_timestamp() AND NOT r.reopen_required
     LIMIT 1`,
    [tenant, chat, id],
  );
  return (result.rowCount ?? 0) > 0;
}

export class BridgeQueue {
  readonly queue: RoomQueue;
  constructor(
    private db: Store,
    private tenantKey: string,
  ) {
    this.queue = new RoomQueue(db, tenantKey);
  }
  async head(chat: string) {
    const {
      rows: [row],
    } = await this.db.pool.query<{ input: RoomInput; delay: number }>(
      `SELECT input,extract(epoch from clock_timestamp()-received)::int AS delay FROM room_inbox
 WHERE tenant=$1 AND chat_id=$2 AND state='pending' ORDER BY ordinal LIMIT 1`,
      [this.db.tenant, chat],
    );
    return row;
  }
  async next(chat: string) {
    // Across close/reopen, drain the old room's final notification first.
    const {
      rows: [row],
    } = await this.db.pool.query<{ id: string; room: string; due: boolean }>(
      `SELECT o.id,o.room,o.retry_at IS NULL OR o.retry_at<=clock_timestamp() AS due
 FROM room_outbox o JOIN room r ON r.tenant=o.tenant AND r.id=o.room
 WHERE r.tenant=$1 AND r.chat_id=$2 AND o.state='pending' AND o.channel='feishu'
 ORDER BY (r.state='ended') DESC,r.expires,o.seq LIMIT 1`,
      [this.db.tenant, chat],
    );
    return row?.due ? row : undefined;
  }
  // B08 (#157): entry outbound queue. Same due/backoff rule as the room
  // outbox; rows are keyed by the inbound entry message.
  async entryNext(chat: string) {
    const {
      rows: [row],
    } = await this.db.pool.query<EntryOutbox & { due: boolean }>(
      `SELECT *,coalesce(retry_at<=clock_timestamp(),true) AS due
 FROM room_entry_outbox WHERE tenant=$1 AND chat_id=$2 AND state='pending'
 ORDER BY created_at,target_uid NULLS FIRST,id LIMIT 1`,
      [this.db.tenant, chat],
    );
    return row?.due ? row : undefined;
  }
  async entryReady(chat: string, ids: string[]) {
    return this.queue.transaction(async (tx) => {
      await this.lock(tx, chat);
      return { ok: await entrySynced(tx, this.db.tenant, chat, ids) };
    });
  }
  async entryTransition(
    chat: string,
    ref: { id: string },
    ids: string[],
    action: "claim" | "check" | "finish" | "cancel",
    attempt?: number,
    outcome?: string | RoomFeishuError,
  ) {
    const tenant = this.db.tenant;
    return this.queue.transaction(async (tx) => {
      await this.lock(tx, chat);
      const {
        rows: [o],
      } = await tx.query<EntryOutbox & { expired: boolean }>(
        `SELECT *,coalesce(first_attempt<=clock_timestamp()-interval '59 minutes',false) AS expired
 FROM room_entry_outbox WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending' FOR UPDATE`,
        [tenant, chat, ref.id],
      );
      if (!o) return;
      if (attempt !== undefined && attempt !== o.attempts) return;
      const drop = () =>
        tx.query(
          `UPDATE room_entry_outbox SET state='cancelled',needs_check=(attempts>0)
 WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending'`,
          [tenant, chat, o.id],
        );
      if (action === "cancel") {
        await drop();
        return;
      }
      // Every claim/check/finish is fenced by the same stop conditions as the
      // worker gate, so a membership change committed mid-tick can never let
      // a pending entry notice slip out.
      if (!(await entrySynced(tx, tenant, chat, ids))) {
        await stopChatLocked(tx, tenant, chat);
        return;
      }
      if (o.target_uid && !(await privateAllowed(tx, tenant, chat, o.id))) {
        await drop();
        return;
      }
      if (action === "check") return o;
      if (action === "claim") {
        if (o.attempts >= 5 || o.expired) {
          await tx.query(
            `UPDATE room_entry_outbox SET state='uncertain',needs_check=true
 WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending'`,
            [tenant, chat, o.id],
          );
          return;
        }
        const {
          rows: [claimed],
        } = await tx.query<EntryOutbox>(
          `UPDATE room_entry_outbox SET attempts=attempts+1,
 first_attempt=coalesce(first_attempt,clock_timestamp()),
 retry_at=clock_timestamp()+interval '30 seconds'
 WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending'
   AND (retry_at IS NULL OR retry_at<=clock_timestamp()) RETURNING *`,
          [tenant, chat, o.id],
        );
        return claimed;
      }
      if (typeof outcome === "string") {
        await tx.query(
          `UPDATE room_entry_outbox SET state='delivered',remote_id=$4,retry_at=NULL
 WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending'`,
          [tenant, chat, o.id, outcome],
        );
        return;
      }
      if (!outcome || outcome.kind === "denied") {
        if (outcome && outcome.kind === "denied") await drop();
        else
          await tx.query(
            `UPDATE room_entry_outbox SET state='uncertain',needs_check=true
 WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending'`,
            [tenant, chat, o.id],
          );
        return;
      }
      if (o.attempts >= 5 || o.expired || outcome.retryMs >= 3540000) {
        await tx.query(
          `UPDATE room_entry_outbox SET state='uncertain',needs_check=true
 WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending'`,
          [tenant, chat, o.id],
        );
        return;
      }
      const delay = Math.max(
        outcome.retryMs,
        [1000, 3000, 10000, 30000][Math.max(0, o.attempts - 1)],
      );
      await tx.query(
        `UPDATE room_entry_outbox SET retry_at=clock_timestamp()+$4*interval '1 millisecond'
 WHERE tenant=$1 AND chat_id=$2 AND id=$3 AND state='pending'`,
        [tenant, chat, o.id, delay],
      );
    });
  }
  // Bot removed / group unavailable / roster or directory gap: cancel every
  // pending entry notice of the chat and pause the room for re-opening.
  async stopChat(chat: string) {
    return this.queue.transaction(async (tx) => {
      await this.lock(tx, chat);
      await stopChatLocked(tx, this.db.tenant, chat);
    });
  }
  // After a private send was denied in this process, pending private notices
  // are dropped instead of being attempted for other owners.
  async cancelPrivate(chat: string) {
    await this.db.pool.query(
      `UPDATE room_entry_outbox SET state='cancelled',needs_check=(attempts>0)
 WHERE tenant=$1 AND chat_id=$2 AND state='pending' AND target_uid IS NOT NULL`,
      [this.db.tenant, chat],
    );
  }
  // C02 (#161): report delivery queue. `reportNext` returns only a due row
  // (same back-off rule as the room / entry queues); `reportTransition` runs
  // the whole state machine from room-report-outbox.ts inside the same chat
  // advisory lock and transaction as the other queues. The SQL details are
  // delegated there so no policy rule is copied into this file.
  async reportNext(chat: string): Promise<ReportOutboxRow | undefined> {
    return reportNextRow(this.db.pool, this.db.tenant, chat);
  }
  async reportTransition(
    chat: string,
    ref: { id: string; room: string },
    ids: string[],
    action: "claim" | "check" | "finish",
    attempt?: number,
    outcome?: string | RoomFeishuError,
  ): Promise<ReportOutboxRow | undefined> {
    const tenant = this.db.tenant;
    return this.queue.transaction(async (tx) => {
      await this.lock(tx, chat);
      return reportTransitionTx(tx, {
        tenant,
        chat,
        ids,
        ref,
        action,
        attempt,
        outcome,
        synced: () => entrySynced(tx, tenant, chat, ids),
        stopChat: () => stopChatLocked(tx, tenant, chat),
      });
    });
  }
  private async lock(tx: PoolClient, chat: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      this.db.tenant,
      chat,
    ]);
  }
  private async verify(
    tx: PoolClient,
    room: Room | undefined,
    ids: string[] | undefined,
  ) {
    const tenant = this.db.tenant;
    // B11 (#159): a web-origin room is verified from the directory and its own
    // member rows only; the live group roster is neither needed nor fetched.
    if (room?.origin === "web") {
      const { epochs, members, synced } = await verifyOriginRoom(
        tx,
        tenant,
        room,
        undefined,
      );
      return {
        epochs,
        members,
        synced,
        valid: synced && !room.reopen_required,
      };
    }
    const directory = await tx.query(
      `SELECT 1 FROM record WHERE tenant=$1 AND kind='policies' AND id='system'
 AND (body->>'lastSync')::bigint > extract(epoch from clock_timestamp()-interval '60 seconds')*1000
 AND (body#>>'{directorySync,state}') IS DISTINCT FROM 'failed' FOR SHARE`,
      [tenant],
    );
    if (!directory.rowCount) ids = [];
    ids = ids ?? [];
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
    return { epochs, members, synced, valid: synced && !room?.reopen_required };
  }
  async reauthorize(tx: PoolClient, id: string, ids: string[] | undefined) {
    const {
      rows: [room],
    } = await tx.query<Room>(
      "SELECT * FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE",
      [this.db.tenant, id],
    );
    if (!room) return false;
    // A web-origin room is only writable while the capability is on; with the
    // switch off the device path fails closed (404) without pausing the room.
    if (room.origin === "web" && !webOriginEnabled()) return false;
    const { valid } = await this.verify(tx, room, ids);
    if (!valid) await pause(tx, this.db.tenant, room);
    return valid;
  }
  async web(
    user: { uid: string; epoch: number; sessionHash: string },
    listMembers: (chat: string) => Promise<string[]>,
    id?: string,
    request?:
      | Management
      | { after: number; limit: number }
      | { clientMessageId: string; text: string }
      | { collab: unknown }
      | { collabControl: unknown },
  ) {
    const tenant = this.db.tenant;
    const candidates = await this.db.pool.query<{
      id: string;
      chat_id: string | null;
      origin: string;
    }>(
      `
      SELECT r.id,r.chat_id,r.origin FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
      WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn AND r.expires>now()
      AND ($4::text IS NULL OR r.id=$4) ORDER BY r.expires DESC`,
      [tenant, user.uid, user.epoch, id],
    );
    const rooms = [];
    const invitations = [];
    const rosters = new Map<string, string[]>();
    for (const candidate of candidates.rows) {
      const chat = candidate.chat_id;
      // B11 (#159): a web-origin room has no chat id and never consults the
      // group member list; it serializes on its own web:<roomId> lock key.
      const web = candidate.origin === "web";
      let ids: string[] | undefined;
      if (!web && chat !== null) {
        if (!rosters.has(chat))
          rosters.set(chat, await listMembers(chat).catch(() => []));
        ids = rosters.get(chat)!;
      }

      const value = await this.queue.transaction(async (tx) => {
        await this.lock(tx, web ? webLockKey(candidate.id) : chat!);
        const key = [tenant, candidate.id];
        const {
          rows: [room],
        } = await tx.query<Room & { expiresAtMs: number }>(
          `
          SELECT *,floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs"
          FROM room WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp()
            AND (($3::text IS NOT NULL AND chat_id=$3)
              OR ($3::text IS NULL AND origin='web' AND chat_id IS NULL))
          FOR UPDATE`,
          [...key, chat],
        );
        if (!room) return;
        const { synced, members, epochs } = await this.verify(tx, room, ids);
        if (
          !synced &&
          room.managed &&
          room.state !== "ended" &&
          !room.reopen_required
        )
          await pause(tx, tenant, room);
        if (room.managed && (!agentsEnabled() || room.reopen_required)) return;
        const me = members.find(
          (m) => m.uid === user.uid && !m.withdrawn && m.epoch === user.epoch,
        );
        if (!synced || !me) return;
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
          return;
        // B11 (#159): with the switch off an existing web room stays readable
        // (list item, timeline) but every write is denied without pausing it
        // or changing its state.
        if (room.origin === "web" && !webOriginEnabled()) {
          if (me.invited)
            return request
              ? undefined
              : {
                  roomId: room.id,
                  invited: true,
                  role: me.role,
                  origin: "web" as const,
                };
          if (request && !("after" in request)) return;
          if (!request)
            return {
              roomId: room.id,
              label: room.id.slice(0, 8),
              state: room.state,
              revision: room.revision,
              expiresAtMs: room.expiresAtMs,
              origin: "web" as const,
              members: members
                .filter((m) => !m.withdrawn && !m.invited)
                .map(({ uid, slot, role, share_history }) => ({
                  uid,
                  slot,
                  role,
                  shareHistory: share_history,
                })),
            };
        }
        if (me.invited) {
          if (!request)
            return {
              roomId: room.id,
              invited: true,
              role: me.role,
              ...(room.origin === "web" ? { origin: "web" as const } : {}),
            };
          if (!("action" in request && request.action === "accept")) return;
        }
        if (request && "action" in request)
          return manage(
            tx,
            key,
            room,
            members,
            me,
            epochs,
            request,
            room.origin === "web",
          );
        if (!request)
          return {
            roomId: room.id,
            label: room.id.slice(0, 8),
            state: room.state,
            revision: room.revision,
            expiresAtMs: room.expiresAtMs,
            ...(room.origin === "web" ? { origin: "web" as const } : {}),
            ...(room.link_start_seq !== null
              ? { linkStartSeq: room.link_start_seq }
              : {}),
            members: members
              .filter((m) => !m.withdrawn && !m.invited)
              .map(({ uid, slot, role, share_history }) => ({
                uid,
                slot,
                role,
                shareHistory: share_history,
              })),
            ...(agentsEnabled()
              ? {
                  agents: (
                    await tx.query(
                      `SELECT uid,alias,agent_id AS "agentId",role_text AS "roleText",position,state,legacy,consent,
             coalesce(seen>clock_timestamp()-interval '45 seconds',false) AS online FROM room_binding WHERE tenant=$1 AND room=$2 ORDER BY position,alias`,
                      key,
                    )
                  ).rows,
                }
              : {}),
          };
        if ("after" in request) {
          // An answer reserves a sequence before it becomes public. Never
          // advance a reader past a hole that could still be filled.
          const { rows } = await tx.query(
            `WITH timeline AS (
              SELECT tenant,room,seq,actor,source,kind,public_text,text FROM room_event
              WHERE tenant=$1 AND room=$2 AND seq>$3
              UNION ALL
              -- Never publish an unconfirmed answer. Fill its reserved sequence
              -- only with a fixed notice, excluding declined/failed receipts.
              SELECT p.tenant,p.room,p.seq,'system','system','delivery_check',NULL,'答复投递待核对'
              FROM room_outbox p JOIN room_job j USING(tenant,room,id)
              WHERE p.tenant=$1 AND p.room=$2 AND p.seq>$3 AND p.needs_check
              AND p.state IN ('uncertain','cancelled')
              AND starts_with(p.text,'【'||j.slot||' · Codex】'||chr(10))
              AND NOT EXISTS(SELECT 1 FROM room_event e WHERE e.tenant=p.tenant AND e.room=p.room AND e.seq=p.seq)
            )
            SELECT e.seq,e.actor,
            coalesce(e.source,CASE WHEN e.kind='answer' THEN 'agent' ELSE 'feishu' END) AS source,
            e.kind,coalesce(e.public_text,e.text) AS text,
            CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery
            FROM timeline e LEFT JOIN room_outbox o USING(tenant,room,seq)
            WHERE e.tenant=$1 AND e.room=$2 AND e.seq>$3
            AND NOT EXISTS(SELECT 1 FROM room_outbox p JOIN room_job j USING(tenant,room,id)
              WHERE p.tenant=$1 AND p.room=$2 AND p.state='pending' AND j.state='claimed' AND p.seq<e.seq)
            ORDER BY e.seq LIMIT $4`,
            [
              ...key,
              Math.max(request.after, me.visible_from - 1),
              request.limit + 1,
            ],
          );
          const items = rows.slice(0, request.limit);
          return {
            items,
            nextAfter: items.at(-1)?.seq ?? request.after,
            hasMore: rows.length > request.limit,
          };
        }
        // Explicit collab request on the web path shares the exact service the
        // group entry and worker use; the legacy /messages body never reaches
        // this branch, so old requests keep their old results.
        if ("collab" in request) {
          if (!collabSchedulingEnabled()) return { code: "denied" };
          const outcome = await submitCollabTx(tx, tenant, {
            request: request.collab,
            actorUid: user.uid,
            actorEpoch: user.epoch,
            source: "web",
            // B11 (#159): a web-origin room has no group roster; the shared
            // service still checks every member's directory person and epoch.
            roster: room.origin === "web" ? undefined : ids,
          });
          return { collab: outcome };
        }
        // CTRL (#149): control requests (append / replace / interrupt / pause /
        // resume / end) share the exact service the group entry and the tests
        // use; the legacy /messages body never reaches this branch.
        if ("collabControl" in request) {
          if (!collabSchedulingEnabled())
            return { collabControl: { code: "denied", result: null } };
          const outcome = await submitControlTx(tx, tenant, {
            control: request.collabControl,
            actorUid: user.uid,
            actorEpoch: user.epoch,
            source: "web",
            roster: room.origin === "web" ? undefined : ids,
            sessionHash: user.sessionHash,
          });
          return { collabControl: outcome };
        }
        // B11 (#159): the legacy /messages text commands belong to the group
        // A/B slot scheduler. A web-origin room converses through topics and
        // collaboration requests; pause/resume/end go through /controls, so a
        // slot-less web room is never pushed into a spurious pause.
        if (room.origin === "web" || chat === null) return { code: "denied" };
        const client = [...key, user.uid, request.clientMessageId];
        const {
          rows: [prior],
        } = await tx.query(
          "SELECT command,result FROM room_web_request WHERE tenant=$1 AND room=$2 AND uid=$3 AND client_id=$4",
          client,
        );
        if (prior)
          return prior.command === hash(request.text)
            ? prior.result
            : { code: "conflict" };
        if (room.state === "ended" || room.reopen_required)
          return { code: "closed" };
        if (
          (
            await tx.query(
              "SELECT 1 FROM room_inbox WHERE tenant=$1 AND chat_id=$2 AND state='pending' LIMIT 1",
              [tenant, chat],
            )
          ).rowCount
        )
          return { code: "wait" };
        const result = await this.queue.execute(
          tx,
          {
            tenantKey: this.tenantKey,
            chatId: chat,
            messageId: request.clientMessageId,
            eventId: request.clientMessageId,
            senderId: user.uid,
            text: request.text,
            createdAtMs: Date.now(),
          },
          { tenant, uid: user.uid, epoch: user.epoch },
          { tenantKey: this.tenantKey, chatId: chat, uids: ids ?? [] },
          room.id,
        );
        // Under a policy that does not allow human bodies in the group, the
        // web message is confirmed for web delivery in this same transaction:
        // it is already public to room members, and the bridge must never send
        // it to Feishu. No Feishu receipt is invented; remote_id stays NULL.
        if (
          result.seq !== undefined &&
          !outboundAllowed(room.sync_policy, "human")
        )
          await tx.query(
            `UPDATE room_outbox SET state='delivered',channel='web',remote_id=NULL
             WHERE tenant=$1 AND room=$2 AND seq=$3 AND state='pending' AND category='human' AND channel='feishu'`,
            [tenant, room.id, result.seq],
          );
        await tx.query(
          "INSERT INTO room_web_request(tenant,room,uid,client_id,command,result) VALUES($1,$2,$3,$4,$5,$6)",
          [...client, hash(request.text), result],
        );
        return result;
      });
      if (id) return value;
      if (value && "invited" in value) invitations.push(value);
      else if (value) rooms.push(value);
    }
    return id
      ? undefined
      : { rooms, ...(invitations.length ? { invitations } : {}) };
  }
  async consume(
    input: RoomInput,
    ids: string[],
    entry: { direct?: boolean } = {},
  ) {
    const tenant = this.db.tenant,
      chat = input.chatId;
    return this.queue.transaction(async (tx) => {
      await this.lock(tx, chat);
      const {
        rows: [head],
      } = await tx.query(
        `SELECT message_id, (input->>'createdAtMs')::bigint BETWEEN extract(epoch FROM clock_timestamp()-interval '5 minutes')*1000 AND extract(epoch FROM clock_timestamp()+interval '30 seconds')*1000 AS fresh
 FROM room_inbox WHERE tenant=$1 AND chat_id=$2 AND state='pending' ORDER BY ordinal LIMIT 1 FOR UPDATE`,
        [tenant, chat],
      );
      if (head?.message_id !== input.messageId) return "wait";
      const {
        rows: [room],
      } = await tx.query<Room>(
        "SELECT * FROM room WHERE tenant=$1 AND chat_id=$2 AND state<>'ended' AND expires>clock_timestamp() FOR UPDATE",
        [tenant, chat],
      );
      const { epochs, valid } = await this.verify(tx, room, ids);
      const stop = ["暂停", "结束", "退出"].includes(input.text.trim());
      if (room && !valid && !room.reopen_required)
        await pause(tx, tenant, room);
      const {
        rows: [latest],
      } = await tx.query(
        "SELECT max(command_ms) AS ms FROM room_inbox WHERE tenant=$1 AND chat_id=$2",
        [tenant, chat],
      );
      const fresh = head.fresh && input.createdAtMs >= Number(latest.ms);
      // B08 (#157): the group entry ("一起看看") is only routed while the
      // collab switch intersection is on. Otherwise the text falls through to
      // the legacy path byte for byte (generic help).
      const command = collabSchedulingEnabled()
        ? parseGroupEntry(input.text)
        : ({ kind: "none" } as const);
      if (command.kind !== "none") {
        // Entry commands verify members themselves (entryTx); a paused or
        // re-open-required room still answers progress/cancel, and a confirm
        // against it is refused by the reuse check with a fixed notice.
        const outcome = fresh
          ? await entryTx(tx, tenant, input, command, {
              ids,
              direct: entry.direct !== false,
            })
          : { code: "expired" };
        await tx.query(
          `UPDATE room_inbox SET state='done',input=NULL,result=$4
 WHERE tenant=$1 AND chat_id=$2 AND message_id=$3`,
          [tenant, chat, input.messageId, { code: outcome.code }],
        );
        if (outcome.roomId && head.fresh)
          await tx.query(
            "UPDATE room_inbox SET command_ms=$4 WHERE tenant=$1 AND chat_id=$2 AND message_id=$3",
            [tenant, chat, input.messageId, input.createdAtMs],
          );
        return outcome.code;
      }
      // C04 (#162): natural-language report switch. Only a verified in-group
      // mention that missed the group-entry syntax and hits an exact whole-
      // sentence template reaches the report service; ordinary chat, bot
      // echoes, materials/quotes and legacy commands return handled:false and
      // fall through byte for byte to the legacy path below. Off unless the
      // reports switch intersection is on.
      if (
        collabSchedulingEnabled() &&
        reportsEnabled() &&
        room &&
        fresh &&
        valid &&
        epochs.has(input.senderId)
      ) {
        const outcome = await applyReportSwitchTx(tx, tenant, {
          roomId: room.id,
          actorUid: input.senderId,
          text: input.text,
          messageId: input.messageId,
          verified: true,
        });
        if (outcome.handled) {
          await tx.query(
            `UPDATE room_inbox SET state='done',input=NULL,result=$4
 WHERE tenant=$1 AND chat_id=$2 AND message_id=$3`,
            [tenant, chat, input.messageId, { code: outcome.code }],
          );
          if (head.fresh)
            await tx.query(
              "UPDATE room_inbox SET command_ms=$4 WHERE tenant=$1 AND chat_id=$2 AND message_id=$3",
              [tenant, chat, input.messageId, input.createdAtMs],
            );
          return outcome.code;
        }
      }
      const result = await this.queue.apply(
        tx,
        input,
        {
          tenant,
          uid: input.senderId,
          epoch: epochs.get(input.senderId) ?? NaN,
        },
        {
          tenantKey: this.tenantKey,
          chatId: chat,
          uids: (fresh && valid) || stop ? ids : [],
        },
      );
      if (result.roomId && head.fresh)
        await tx.query(
          "UPDATE room_inbox SET command_ms=$4 WHERE tenant=$1 AND chat_id=$2 AND message_id=$3",
          [tenant, chat, input.messageId, input.createdAtMs],
        );
      return result.code;
    });
  }
  // Every transition is fenced by room revision, pending state and attempt number.
  async transition(
    chat: string,
    ref: { id: string; room: string },
    ids: string[],
    action: "claim" | "check" | "finish",
    attempt?: number,
    outcome?: string | RoomFeishuError,
  ) {
    const tenant = this.db.tenant,
      key = [tenant, ref.room];
    return this.queue.transaction(async (tx) => {
      await this.lock(tx, chat);
      // Snapshot under the chat lock, but never let a pending command
      // mask a failed authorization check observed on this delivery.
      const pending = (
        await tx.query(
          "SELECT 1 FROM room_inbox WHERE tenant=$1 AND chat_id=$2 AND state='pending' LIMIT 1",
          [tenant, chat],
        )
      ).rowCount;
      const {
        rows: [room],
      } = await tx.query<Room>(
        "SELECT *,expires>clock_timestamp() AS valid FROM room WHERE tenant=$1 AND id=$2 AND chat_id=$3 FOR UPDATE",
        [...key, chat],
      );
      if (!room) return;
      // Record the receipt even when an intervention won the race. A pending
      // inbox may defer finalization until a later tick (including restart).
      if (action === "finish" && typeof outcome === "string") {
        await tx.query(
          `UPDATE room_outbox SET remote_id=$5,retry_at=NULL
           WHERE tenant=$1 AND room=$2 AND id=$3 AND attempts=$4 AND state IN ('pending','cancelled','uncertain')`,
          [...key, ref.id, attempt, outcome],
        );
      }
      const { valid } = await this.verify(tx, room, ids);
      if (
        !valid &&
        room.valid &&
        !room.reopen_required &&
        room.state !== "ended"
      ) {
        if (room.state === "active") {
          await pause(tx, tenant, room);
          return;
        }
        // Already paused, including a concurrent revocation. Preserve its fixed
        // notification but do not allow a subsequent resume to bypass re-opening.
        await tx.query(
          "UPDATE room SET reopen_required=true WHERE tenant=$1 AND id=$2",
          key,
        );
      }
      const bindings = (
        await tx.query(
          "SELECT * FROM room_binding WHERE tenant=$1 AND room=$2 AND state='active'",
          key,
        )
      ).rows;
      const devices = bindings.filter((m) => m.device).map((m) => m.device);
      const { rows: authorized } = await tx.query(
        `SELECT id,uid,epoch FROM duet_device WHERE tenant=$1 AND id=ANY($2::text[]) AND NOT revoked AND expires>clock_timestamp() ORDER BY id FOR SHARE`,
        [tenant, devices],
      );
      const {
        rows: [job],
      } = await tx.query(
        "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE",
        [...key, ref.id],
      );
      const {
        rows: [o],
      } = await tx.query<Delivery>(
        `SELECT *,first_attempt<=clock_timestamp()-interval '59 minutes' AS expired FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending' FOR UPDATE`,
        [...key, ref.id],
      );
      if (!o || (attempt !== undefined && attempt !== o.attempts)) return;
      const id = [tenant, o.id];
      // Rows confirmed for web delivery never reach the Feishu bridge.
      if (o.channel !== "feishu") return;
      // Outbound policy gate: re-read the current policy and revision on every
      // claim/check. A row that is no longer allowed is cancelled; an attempt
      // that may already be in flight is marked for manual check, never
      // reported as delivered or withdrawn. Returning here makes the worker's
      // check yield before the adapter sends anything.
      if (!outboundAllowed(room.sync_policy, o.category)) {
        await tx.query(
          "UPDATE room_outbox SET state='cancelled',needs_check=(attempts>0) WHERE tenant=$1 AND id=$2 AND state='pending'",
          id,
        );
        return;
      }
      if (!room.valid || room.revision !== o.revision) {
        await tx.query(
          "UPDATE room_outbox SET state='cancelled' WHERE tenant=$1 AND id=$2",
          id,
        );
        return;
      }
      const web =
        !job &&
        (
          await tx.query(
            "SELECT 1 FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3 AND source='web'",
            [...key, o.seq],
          )
        ).rowCount;
      const fixed = !job && safe.has(o.text);
      const member = bindings.find(
        (m) =>
          m.agent_id === job?.agent_id &&
          m.slot === job?.slot &&
          m.legacy === job?.legacy,
      );
      const prefix = "【" + job?.slot + " · Codex】\n";
      const answer =
        job && o.text.startsWith(prefix)
          ? o.text.slice(prefix.length)
          : undefined;
      const failure = job?.state === "failed" && failures.has(o.text);
      const deviceOk =
        !job ||
        ((job.state === "claimed" || failure) &&
          job.deadline === null &&
          job.revision === o.revision &&
          member?.consent &&
          !member.withdrawn &&
          member.device === job.device &&
          authorized.some(
            (d) =>
              d.id === member.device &&
              d.uid === member.uid &&
              d.epoch === member.epoch,
          ) &&
          (answer || failures.has(o.text)));
      // CTRL (#149): an explicit collab pause only stops dispatching new
      // turns. An answer that was already submitted (room_control keeps its
      // job/outbox revision aligned with the room) may still be delivered and
      // its receipt confirmed exactly once; the next turn is not dispatched
      // until the host resumes.
      const collabHold =
        !!job &&
        !!job.request &&
        room.state === "paused" &&
        !room.reopen_required &&
        job.state === "claimed" &&
        job.deadline === null &&
        job.revision === o.revision &&
        o.channel === "feishu";
      if (
        !fixed &&
        (!valid ||
          (room.managed && !agentsEnabled()) ||
          (room.state !== "active" && !failure && !web && !collabHold) ||
          !deviceOk)
      ) {
        if (room.state === "paused" && valid && !job)
          await tx.query(
            "UPDATE room_outbox SET state='cancelled' WHERE tenant=$1 AND id=$2",
            id,
          );
        else await pause(tx, tenant, room);
        return;
      }
      if (pending && (action !== "finish" || typeof outcome === "string")) {
        // The final check can yield to a command committed during member lookup.
        // Release only our reservation. No send occurred, so no retry was spent.
        if (action === "check")
          await tx.query(
            `UPDATE room_outbox SET attempts=attempts-1,
            first_attempt=CASE WHEN attempts=1 THEN NULL ELSE first_attempt END,
            retry_at=NULL
           WHERE tenant=$1 AND room=$2 AND id=$3 AND state='pending'
             AND attempts=$4 AND attempts>0`,
            [...key, ref.id, attempt],
          );
        return;
      }
      // Never resend a successful attempt held behind a human command.
      if (o.remote_id && action === "claim") {
        action = "finish";
        outcome = o.remote_id;
      }
      const uncertain = async () => {
        await tx.query(
          "UPDATE room_outbox SET state='uncertain',needs_check=true WHERE tenant=$1 AND id=$2",
          id,
        );
        await pause(tx, tenant, room);
      };
      if (action !== "finish" && o.expired) return uncertain();
      if (action === "check") return o;
      if (action === "claim") {
        if (o.attempts >= 5) return uncertain();
        const {
          rows: [claimed],
        } = await tx.query<Delivery>(
          `UPDATE room_outbox SET attempts=attempts+1,first_attempt=coalesce(first_attempt,clock_timestamp()),retry_at=clock_timestamp()+interval '30 seconds'
 WHERE tenant=$1 AND id=$2 AND (retry_at IS NULL OR retry_at<=clock_timestamp()) RETURNING *`,
          id,
        );
        return claimed;
      }
      if (typeof outcome !== "string") {
        if (
          !outcome ||
          outcome.kind === "denied" ||
          o.attempts >= 5 ||
          o.expired ||
          outcome.retryMs >= 3540000
        )
          return uncertain();
        const delay = Math.max(
          outcome.retryMs,
          [1000, 3000, 10000, 30000][o.attempts - 1],
        );
        await tx.query(
          "UPDATE room_outbox SET retry_at=clock_timestamp()+$3*interval '1 millisecond' WHERE tenant=$1 AND id=$2",
          [...id, delay],
        );
        return;
      }
      await tx.query(
        "UPDATE room_outbox SET state='delivered',remote_id=$3 WHERE tenant=$1 AND id=$2",
        [...id, outcome],
      );
      if (job) {
        await tx.query(
          "UPDATE room_job SET state='delivered' WHERE tenant=$1 AND id=$2",
          id,
        );
        if (job.request) {
          // Collab job: the public answer and the cursor advance happen only
          // here, once, through the shared service after confirmed delivery.
          if (answer)
            await advanceCollabTx(tx, tenant, room.id, job.id, outcome);
          else if (!failure) await pauseRoom(tx, tenant, room.id, "已暂停");
        } else if (answer) {
          await tx.query(
            "INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision) VALUES($1,$2,$3,$4,'answer',$5,$6)",
            [...key, o.seq, job.slot, answer, o.revision],
          );
          await advance(tx, tenant, room.id, job.slot);
        } else if (!failure) {
          // A legacy failure submitted before this version has not paused yet.
          await pauseRoom(tx, tenant, room.id, "已暂停");
        }
      }
    });
  }
}

// Called only after the chat, room, directory, membership and session checks.
async function manage(
  tx: PoolClient,
  key: string[],
  room: Room,
  members: Member[],
  me: Member,
  epochs: Map<string, number>,
  request: Management,
  web = false,
) {
  const denied = { code: "denied" };
  if (!agentsEnabled() || room.state === "ended" || room.reopen_required)
    return denied;
  const host = me.uid === room.owner;
  const action = request.action;
  const target = "uid" in request ? request.uid : me.uid;
  switch (request.action) {
    case "invite": {
      // B11 (#159): a web room has no group roster; an invite target must be
      // an active directory person of the same tenant with an integer epoch.
      const epoch = web
        ? await activeEmployeeEpoch(tx, key[0], target)
        : epochs.get(target);
      if (
        !host ||
        epoch === undefined ||
        members.some((m) => m.uid === target) ||
        members.filter((m) => !m.withdrawn).length >= 12
      )
        return denied;
      await tx.query(
        "INSERT INTO room_member(tenant,room,uid,epoch,role,invited) VALUES($1,$2,$3,$4,$5,true)",
        [...key, target, epoch, request.role],
      );
      break;
    }
    case "accept": {
      if (!me.invited) return denied;
      await tx.query(
        "UPDATE room_member SET invited=false,visible_from=$4 WHERE tenant=$1 AND room=$2 AND uid=$3",
        [...key, target, room.next_seq],
      );
      await tx.query(
        "UPDATE room_member SET share_history=false WHERE tenant=$1 AND room=$2",
        key,
      );
      break;
    }
    case "shareHistory":
      await tx.query(
        "UPDATE room_member SET share_history=true WHERE tenant=$1 AND room=$2 AND uid=$3",
        [...key, target],
      );
      break;
    case "remove":
    case "leave": {
      if (
        target === room.owner ||
        (!host && target !== me.uid) ||
        !members.some((m) => m.uid === target && !m.withdrawn)
      )
        return denied;
      await tx.query(
        "UPDATE room_member SET withdrawn=true,device=NULL,mode=NULL,seen=NULL,consent=false,share_history=false WHERE tenant=$1 AND room=$2 AND uid=$3",
        [...key, target],
      );
      break;
    }
    case "removeAgent": {
      if (!host) return denied;
      const {
        rows: [removed],
      } = await tx.query(
        "UPDATE room_agent SET state='removed',device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND agent_id=$3 AND state<>'removed' RETURNING uid,alias",
        [...key, request.agentId],
      );
      if (!removed) return denied;
      await tx.query(
        "UPDATE room_member SET slot=NULL,device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3 AND slot=$4",
        [...key, removed.uid, removed.alias],
      );
      break;
    }
    case "configure": {
      if (!host) return denied;
      const result = await tx.query(
        "UPDATE room_agent SET state=$4,position=$5 WHERE tenant=$1 AND room=$2 AND agent_id=$3 AND state<>'removed'",
        [...key, request.agentId, request.state, request.position],
      );
      if (!result.rowCount) return denied;
      break;
    }
  }
  if (
    ["remove", "removeAgent", "leave", "configure", "accept"].includes(action)
  ) {
    const busy = await tx.query(
      "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
      key,
    );
    if (room.remaining || busy.rowCount) {
      await pauseRoom(tx, key[0], room.id, "已暂停");
      await tx.query(
        "UPDATE room SET remaining=0 WHERE tenant=$1 AND id=$2",
        key,
      );
    }
  }
  await tx.query("UPDATE room SET managed=true WHERE tenant=$1 AND id=$2", key);
  await tx.query("INSERT INTO room_audit VALUES($1,$2,$3,$4,$5)", [
    ...key,
    me.uid,
    action,
    "agentId" in request ? request.agentId : target,
  ]);
  return { code: "ok" };
}
