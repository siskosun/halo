// B11 (#159): web-origin rooms ("星环网页独立发起").
//
// A signed-in employee may open a room directly on the halo web without
// binding any Feishu group: room.origin='web', room.chat_id IS NULL, and no
// placeholder group id is ever invented (enforced by room_origin_chat). The
// new capability is gated by the same switch intersection as B01/B02/B08/B09
// (topicsEnabled) and adds no environment variable: switching it off closes
// web room creation and group linking and leaves existing web rooms readable
// only.
//
// Every source-aware verification lives here so the four web access chains
// (room-bridge.web, room-topics, room-invitations, room-profiles) and the
// device RPC path share one implementation: group rooms keep the directory +
// roster-snapshot + epoch chain unchanged; web rooms never consult the group
// member list, require a fresh directory and an active directory person with
// the recorded epoch for every non-withdrawn member (including invited ones),
// and serialize on the web:<roomId> advisory lock instead of a chat id.
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { hash } from "../domain/model.ts";
import type { Store } from "./store.ts";
import { pauseRoom } from "./room.ts";
import { commitPublicEvent, topicsEnabled } from "./room-topics.ts";

export type RoomOrigin = "feishu" | "web";
export type OriginUser = { uid: string; epoch: number; sessionHash: string };
export type OriginMember = {
  uid: string;
  epoch: number;
  slot: string | null;
  device: string | null;
  consent: boolean;
  withdrawn: boolean;
  invited: boolean;
  role: string;
  visible_from: number;
  share_history: boolean;
};
export type OriginRoom = {
  id: string;
  chat_id: string | null;
  origin: string;
  owner: string;
  managed: boolean;
  state: string;
  revision: number;
  next_seq: number;
  reopen_required: boolean;
  members_snapshot: string[];
  link_start_seq: number | null;
  live?: boolean;
};

// Same intersection as topicsEnabled: WB_ROOM_COLLAB_V1 strictly "true",
// WB_ROOM_ENABLED strictly "true" and agentsV2 not disabled. Default off.
export function webOriginEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return topicsEnabled(env);
}

// Advisory lock key for a web room. Group rooms keep locking on their chat id;
// the two key spaces never collide because a chat id is never "web:<uuid>".
export function webLockKey(roomId: string): string {
  return "web:" + roomId;
}
export function lockKeyFor(room: {
  id: string;
  chat_id: string | null;
}): string {
  return room.chat_id ?? webLockKey(room.id);
}

export function allowedChats(
  env: Record<string, string | undefined> = process.env,
): string[] {
  return [
    ...new Set(
      (env.WB_ROOM_CHAT_IDS ?? "")
        .split(",")
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ];
}

export async function lockKey(
  tx: PoolClient,
  tenant: string,
  key: string,
): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
    tenant,
    key,
  ]);
}

// Directory freshness (60 seconds, fail-closed on a failed sync).
export async function directoryFresh(
  tx: PoolClient,
  tenant: string,
): Promise<boolean> {
  const result = await tx.query(
    `SELECT 1 FROM record WHERE tenant=$1 AND kind='policies' AND id='system'
 AND (body->>'lastSync')::bigint > extract(epoch from clock_timestamp()-interval '60 seconds')*1000
 AND (body#>>'{directorySync,state}') IS DISTINCT FROM 'failed' FOR SHARE`,
    [tenant],
  );
  return (result.rowCount ?? 0) > 0;
}

export async function sessionValid(
  tx: PoolClient,
  tenant: string,
  user: OriginUser,
): Promise<boolean> {
  return (
    ((
      await tx.query(
        `SELECT 1 FROM sessions WHERE tenant=$1 AND token_hash=$2
        AND until_at>clock_timestamp() AND absolute_until>clock_timestamp()
        AND profile->>'uid'=$3 AND (profile->>'epoch')::int=$4 FOR SHARE`,
        [tenant, user.sessionHash, user.uid, user.epoch],
      )
    ).rowCount ?? 0) > 0
  );
}

// Active directory person with an integer epoch, in a ready workspace.
export async function activeEmployeeEpoch(
  tx: PoolClient,
  tenant: string,
  uid: string,
): Promise<number | undefined> {
  const {
    rows: [row],
  } = await tx.query<{ epoch: number | null }>(
    `SELECT (p.body->>'epoch')::int AS epoch FROM record p
     JOIN workspace w ON w.tenant=p.tenant AND w.ready
     WHERE p.tenant=$1 AND p.kind='people' AND p.id=$2 AND p.body->>'active'='true'
     FOR SHARE OF p,w`,
    [tenant, uid],
  );
  return row && Number.isInteger(row.epoch) ? (row.epoch as number) : undefined;
}

// Source-aware verification. `roster` is the live group member list for a
// group room (the legacy chain) and is ignored for a web room: the web path
// never compares members_snapshot (always '[]' until linked) and never needs
// the group list. Fail-closed: any gap yields synced=false.
export async function verifyOriginRoom(
  tx: PoolClient,
  tenant: string,
  room: OriginRoom | undefined,
  roster: string[] | undefined,
): Promise<{
  members: OriginMember[];
  epochs: Map<string, number>;
  synced: boolean;
}> {
  const web = room?.origin === "web";
  const fresh = await directoryFresh(tx, tenant);
  const members = room
    ? (
        await tx.query<OriginMember>(
          "SELECT * FROM room_member WHERE tenant=$1 AND room=$2 ORDER BY uid FOR UPDATE",
          [tenant, room.id],
        )
      ).rows
    : [];
  if (web) {
    const active = members.filter((m) => !m.withdrawn);
    const ids = [...new Set(active.map((m) => m.uid))].sort();
    if (!fresh || !room || !ids.length)
      return { members, epochs: new Map(), synced: false };
    const { rows } = await tx.query<{ id: string; epoch: number }>(
      `SELECT p.id,(p.body->>'epoch')::int epoch FROM record p JOIN workspace w ON w.tenant=p.tenant AND w.ready
 WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[]) AND p.body->>'active'='true' ORDER BY p.id FOR SHARE OF p,w`,
      [tenant, ids],
    );
    const epochs = new Map(rows.map((p) => [p.id, p.epoch]));
    const synced =
      rows.length === ids.length &&
      rows.every((p) => Number.isInteger(p.epoch)) &&
      active.every((m) => epochs.get(m.uid) === m.epoch);
    return { members, epochs, synced };
  }
  const ids = fresh ? (roster ?? []) : [];
  const { rows } = await tx.query<{ id: string; epoch: number }>(
    `SELECT p.id,(p.body->>'epoch')::int epoch FROM record p JOIN workspace w ON w.tenant=p.tenant AND w.ready
 WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[]) AND p.body->>'active'='true' ORDER BY p.id FOR SHARE OF p,w`,
    [tenant, ids],
  );
  const epochs = new Map(rows.map((p) => [p.id, p.epoch]));
  const synced =
    ids.length > 0 &&
    epochs.size === ids.length &&
    rows.every((p) => Number.isInteger(p.epoch)) &&
    (!room ||
      (JSON.stringify([...ids].sort()) ===
        JSON.stringify([...room.members_snapshot].sort()) &&
        members.every((m) => m.withdrawn || epochs.get(m.uid) === m.epoch)));
  return { members, epochs, synced };
}

// Authorization/roster loss on a web room: same semantics as a group room
// pause (state=paused, revision+1, reopen_required=true, unfinished work
// cancelled) plus the fixed notice. pauseRoom writes the notice outbox row on
// the web channel (delivered, remote_id NULL) for a web-origin room, so no
// group outbox row is ever produced.
export async function pauseWebRoom(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  notice = "授权失效，已暂停",
): Promise<void> {
  await pauseRoom(tx, tenant, roomId, notice);
  await tx.query(
    "UPDATE room SET reopen_required=true WHERE tenant=$1 AND id=$2 AND state<>'ended'",
    [tenant, roomId],
  );
}

// Canonical digest of "link this web room to this group now": room id, room
// revision, the sorted live group roster and the next public seq. Any change
// to the room or to the group list invalidates a previously previewed link.
export function linkDigest(
  roomId: string,
  revision: number,
  roster: string[],
  nextSeq: number,
): string {
  return hash(
    JSON.stringify([roomId, revision, [...new Set(roster)].sort(), nextSeq]),
  );
}

export type LinkCandidate = {
  chatId: string;
  groupSize: number;
  diff: { missingInGroup: string[]; notInRoom: string[] };
  canLink: boolean;
  reason?: "members_not_in_group" | "group_has_room";
  digest: string;
  existingRoomId?: string;
  label?: string;
};
export type LinkPreview = {
  roomId: string;
  origin: RoomOrigin;
  revision: number;
  linked: boolean;
  startSeq: number;
  candidates: LinkCandidate[];
};
export type LinkOutcome =
  | {
      code: "ok";
      roomId: string;
      origin: RoomOrigin;
      chatId?: string;
      linkStartSeq?: number;
      revision: number;
    }
  | {
      code:
        | "stale_group"
        | "group_unavailable"
        | "group_has_room"
        | "members_not_in_group"
        | "stale_revision"
        | "busy"
        | "closed";
      diff?: { missingInGroup: string[] };
    };

export type CreateOutcome = {
  code: "created" | "exists";
  roomId: string;
  label: string;
  state: string;
  revision: number;
  expiresAtMs: number;
  origin: "web";
};

export type LinkGroupBody =
  | { action: "preview" }
  | {
      action: "link";
      chatId: string;
      expectedRevision: number;
      expectedDigest: string;
    }
  | { action: "unlink"; expectedRevision: number };

export class RoomOrigins {
  constructor(
    private db: Store,
    private tenantKey: string,
  ) {}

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

  // POST /rooms: open a web room for the signed-in employee, or return the
  // one open web room they already own (idempotent). Only an active directory
  // person whose epoch matches the session may open one.
  async create(user: OriginUser): Promise<CreateOutcome | undefined> {
    if (!webOriginEnabled()) return undefined;
    const tenant = this.db.tenant;
    const existing = async (): Promise<CreateOutcome | undefined> => {
      const {
        rows: [row],
      } = await this.db.pool.query<{
        id: string;
        state: string;
        revision: number;
        expiresAtMs: number;
        live: boolean;
      }>(
        `SELECT id,state,revision,floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs",
                expires>clock_timestamp() AS live
         FROM room WHERE tenant=$1 AND owner=$2 AND origin='web' AND state<>'ended'
         ORDER BY expires DESC LIMIT 1`,
        [tenant, user.uid],
      );
      return row?.live
        ? {
            code: "exists",
            roomId: row.id,
            label: row.id.slice(0, 8),
            state: row.state,
            revision: row.revision,
            expiresAtMs: row.expiresAtMs,
            origin: "web",
          }
        : undefined;
    };
    try {
      return await this.transaction(async (tx) => {
        await lockKey(tx, tenant, "web:create:" + user.uid);
        if (!(await sessionValid(tx, tenant, user))) return undefined;
        if (!(await directoryFresh(tx, tenant))) return undefined;
        const epoch = await activeEmployeeEpoch(tx, tenant, user.uid);
        if (epoch === undefined || epoch !== user.epoch) return undefined;
        const {
          rows: [open],
        } = await tx.query<{ id: string; live: boolean }>(
          `SELECT id,expires>clock_timestamp() AS live FROM room
           WHERE tenant=$1 AND owner=$2 AND origin='web' AND state<>'ended'
           ORDER BY expires DESC LIMIT 1 FOR UPDATE`,
          [tenant, user.uid],
        );
        if (open?.live) {
          const {
            rows: [row],
          } = await tx.query<{
            id: string;
            state: string;
            revision: number;
            expiresAtMs: number;
          }>(
            `SELECT id,state,revision,floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs"
             FROM room WHERE tenant=$1 AND id=$2`,
            [tenant, open.id],
          );
          return {
            code: "exists",
            roomId: row.id,
            label: row.id.slice(0, 8),
            state: row.state,
            revision: row.revision,
            expiresAtMs: row.expiresAtMs,
            origin: "web",
          };
        }
        // An expired web room still occupies the per-owner unique slot; drop
        // it exactly like the expiry sweep would, then open a fresh one.
        if (open)
          await tx.query(
            "DELETE FROM room WHERE tenant=$1 AND id=$2 AND origin='web' AND expires<=statement_timestamp()",
            [tenant, open.id],
          );
        const {
          rows: [created],
        } = await tx.query<{
          id: string;
          state: string;
          revision: number;
          expiresAtMs: number;
        }>(
          `INSERT INTO room(tenant,chat_id,id,owner,members_snapshot,origin,managed)
           VALUES($1,NULL,$2,$3,'[]'::jsonb,'web',true)
           RETURNING id,state,revision,floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs"`,
          [tenant, randomUUID(), user.uid],
        );
        await tx.query(
          "INSERT INTO room_member(tenant,room,uid,epoch,role,invited,visible_from) VALUES($1,$2,$3,$4,'host',false,1)",
          [tenant, created.id, user.uid, user.epoch],
        );
        await commitPublicEvent(tx, {
          tenant,
          room: created.id,
          actor: "system",
          kind: "opened",
          text: "已开房 " + created.id.slice(0, 8),
          revision: created.revision,
          source: "web",
        });
        return {
          code: "created",
          roomId: created.id,
          label: created.id.slice(0, 8),
          state: created.state,
          revision: created.revision,
          expiresAtMs: created.expiresAtMs,
          origin: "web",
        };
      });
    } catch (error) {
      if ((error as { code?: string }).code === "23505")
        return await existing();
      throw error;
    }
  }

  // Owner-only read: which whitelisted, already-admitted groups could take
  // this web room, what the member difference is and where "future messages
  // only" starts. Only groups the caller is a member of are listed.
  async preview(
    user: OriginUser,
    roomId: string,
    source: { listMembers: (chat: string) => Promise<string[]> },
  ): Promise<LinkPreview | undefined> {
    if (!webOriginEnabled()) return undefined;
    const tenant = this.db.tenant;
    const snapshot = await this.transaction(async (tx) => {
      if (!(await sessionValid(tx, tenant, user))) return undefined;
      const {
        rows: [room],
      } = await tx.query<OriginRoom & { live: boolean }>(
        `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2`,
        [tenant, roomId],
      );
      if (!room || room.owner !== user.uid || !room.live) return undefined;
      if (room.origin !== "web" && room.link_start_seq === null)
        return undefined;
      const host = await tx.query(
        "SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND role='host' AND NOT withdrawn AND NOT invited AND epoch=$4",
        [tenant, roomId, user.uid, user.epoch],
      );
      if (!host.rowCount) return undefined;
      if (room.origin === "web") {
        const { synced } = await verifyOriginRoom(tx, tenant, room, undefined);
        if (!synced) return undefined;
      }
      const { rows: members } = await tx.query<{ uid: string }>(
        "SELECT uid FROM room_member WHERE tenant=$1 AND room=$2 AND NOT withdrawn ORDER BY uid",
        [tenant, roomId],
      );
      return { room, members: members.map((m) => m.uid) };
    });
    if (!snapshot) return undefined;
    const { room, members } = snapshot;
    if (room.origin !== "web")
      return {
        roomId,
        origin: "feishu",
        revision: room.revision,
        linked: true,
        startSeq: room.next_seq,
        candidates: [],
      };
    const candidates: LinkCandidate[] = [];
    for (const chatId of allowedChats()) {
      const roster = await source.listMembers(chatId).catch(() => undefined);
      if (!roster || !roster.length || !roster.includes(user.uid)) continue;
      const sorted = [...new Set(roster)].sort();
      const missingInGroup = members.filter((uid) => !sorted.includes(uid));
      const notInRoom = sorted.filter((uid) => !members.includes(uid));
      const {
        rows: [existing],
      } = await this.db.pool.query<{ id: string }>(
        "SELECT id FROM room WHERE tenant=$1 AND chat_id=$2 AND state<>'ended' AND id<>$3 LIMIT 1",
        [tenant, chatId, roomId],
      );
      let existingRoomId: string | undefined;
      if (existing) {
        const mine = await this.db.pool.query(
          "SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn",
          [tenant, existing.id, user.uid],
        );
        if (mine.rowCount) existingRoomId = existing.id;
      }
      const reason = existing
        ? ("group_has_room" as const)
        : missingInGroup.length
          ? ("members_not_in_group" as const)
          : undefined;
      candidates.push({
        chatId,
        groupSize: sorted.length,
        diff: { missingInGroup, notInRoom },
        canLink: !reason,
        ...(reason ? { reason } : {}),
        digest: linkDigest(roomId, room.revision, sorted, room.next_seq),
        ...(existingRoomId
          ? { existingRoomId, label: existingRoomId.slice(0, 8) }
          : {}),
      });
    }
    return {
      roomId,
      origin: "web",
      revision: room.revision,
      linked: false,
      startSeq: room.next_seq,
      candidates,
    };
  }

  // Bind this web room to an admitted group. Both sides confirm locally: the
  // owner confirms revision + digest and the server re-reads the live group
  // roster and directory inside the chat lock. Only future messages sync: no
  // pre-link event ever had a Feishu outbox row, and link_start_seq records
  // the boundary. Any failure leaves the web room untouched.
  async link(
    user: OriginUser,
    roomId: string,
    body: {
      chatId: string;
      expectedRevision: number;
      expectedDigest: string;
    },
    source: { listMembers: (chat: string) => Promise<string[]> },
  ): Promise<LinkOutcome | undefined> {
    if (!webOriginEnabled()) return undefined;
    const tenant = this.db.tenant;
    if (!allowedChats().includes(body.chatId)) return undefined;
    // Never trust a cached roster for the confirmation: read it fresh now.
    const roster = await source.listMembers(body.chatId).catch(() => undefined);
    if (roster === undefined) return { code: "group_unavailable" };
    const sorted = [...new Set(roster)].sort();
    try {
      return await this.transaction(async (tx) => {
        // Same lock order as the group bridge: chat advisory lock first, then
        // the room row. Unlinking and the group path use the same order.
        await lockKey(tx, tenant, body.chatId);
        const {
          rows: [room],
        } = await tx.query<OriginRoom & { live: boolean }>(
          `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
          [tenant, roomId],
        );
        if (!room || room.owner !== user.uid) return undefined;
        if (!(await sessionValid(tx, tenant, user))) return undefined;
        const host = await tx.query(
          "SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND role='host' AND NOT withdrawn AND NOT invited AND epoch=$4",
          [tenant, roomId, user.uid, user.epoch],
        );
        if (!host.rowCount) return undefined;
        if (room.origin !== "web") return { code: "closed" as const };
        if (room.state === "ended" || room.reopen_required || !room.live)
          return { code: "closed" as const };
        if (room.revision !== body.expectedRevision)
          return { code: "stale_revision" as const };
        if (!(await directoryFresh(tx, tenant)))
          return { code: "group_unavailable" as const };
        if (
          linkDigest(roomId, room.revision, sorted, room.next_seq) !==
          body.expectedDigest
        )
          return { code: "stale_group" as const };
        const { members, synced } = await verifyOriginRoom(
          tx,
          tenant,
          room,
          undefined,
        );
        if (!synced) return { code: "group_unavailable" as const };
        const missingInGroup = members
          .filter((m) => !m.withdrawn)
          .map((m) => m.uid)
          .filter((uid) => !sorted.includes(uid));
        if (missingInGroup.length)
          return {
            code: "members_not_in_group" as const,
            diff: { missingInGroup },
          };
        const existing = await tx.query(
          "SELECT 1 FROM room WHERE tenant=$1 AND chat_id=$2 AND state<>'ended' AND id<>$3 LIMIT 1",
          [tenant, body.chatId, roomId],
        );
        if (existing.rowCount) return { code: "group_has_room" as const };
        await tx.query(
          `UPDATE room SET origin='feishu',chat_id=$3,members_snapshot=$4::jsonb,link_start_seq=next_seq
           WHERE tenant=$1 AND id=$2 AND origin='web'`,
          [tenant, roomId, body.chatId, JSON.stringify(sorted)],
        );
        await tx.query(
          "INSERT INTO room_audit VALUES($1,$2,$3,'link_group',$4)",
          [tenant, roomId, user.uid, body.chatId],
        );
        return {
          code: "ok" as const,
          roomId,
          origin: "feishu" as const,
          chatId: body.chatId,
          linkStartSeq: room.next_seq,
          revision: room.revision,
        };
      });
    } catch (error) {
      // Concurrency backstop: the legacy room_open unique index rejects a
      // second open room for the same chat. The transaction is rolled back, so
      // the web room stays exactly as it was.
      if ((error as { code?: string }).code === "23505")
        return { code: "group_has_room" };
      throw error;
    }
  }

  // Detach a web-linked room from its group and return to pure web delivery.
  // Only a room linked from the web (link_start_seq set) can be unlinked;
  // native group rooms answer 404. Pending group deliveries or in-flight jobs
  // make it busy instead of guessing what happened to them.
  async unlink(
    user: OriginUser,
    roomId: string,
    body: { expectedRevision: number },
  ): Promise<LinkOutcome | undefined> {
    if (!webOriginEnabled()) return undefined;
    const tenant = this.db.tenant;
    return this.transaction(async (tx) => {
      const {
        rows: [found],
      } = await tx.query<OriginRoom & { live: boolean }>(
        `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2`,
        [tenant, roomId],
      );
      if (
        !found ||
        found.owner !== user.uid ||
        found.origin !== "feishu" ||
        found.link_start_seq === null ||
        found.chat_id === null
      )
        return undefined;
      if (!(await sessionValid(tx, tenant, user))) return undefined;
      await lockKey(tx, tenant, found.chat_id);
      const {
        rows: [room],
      } = await tx.query<OriginRoom & { live: boolean }>(
        `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
        [tenant, roomId],
      );
      if (
        !room ||
        room.origin !== "feishu" ||
        room.link_start_seq === null ||
        room.chat_id === null
      )
        return undefined;
      const host = await tx.query(
        "SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND role='host' AND NOT withdrawn AND NOT invited AND epoch=$4",
        [tenant, roomId, user.uid, user.epoch],
      );
      if (!host.rowCount) return undefined;
      if (room.state === "ended") return { code: "closed" as const };
      if (room.revision !== body.expectedRevision)
        return { code: "stale_revision" as const };
      const pending = await tx.query(
        "SELECT 1 FROM room_outbox WHERE tenant=$1 AND room=$2 AND state='pending' AND channel='feishu' LIMIT 1",
        [tenant, roomId],
      );
      const jobs = await tx.query(
        "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed') LIMIT 1",
        [tenant, roomId],
      );
      if (pending.rowCount || jobs.rowCount) return { code: "busy" as const };
      const next = room.revision + 1;
      await tx.query(
        `UPDATE room SET origin='web',chat_id=NULL,members_snapshot='[]'::jsonb,link_start_seq=NULL,revision=revision+1
         WHERE tenant=$1 AND id=$2`,
        [tenant, roomId],
      );
      await tx.query(
        "INSERT INTO room_audit VALUES($1,$2,$3,'unlink_group',$4)",
        [tenant, roomId, user.uid, room.chat_id],
      );
      return {
        code: "ok" as const,
        roomId,
        origin: "web" as const,
        revision: next,
      };
    });
  }
}
