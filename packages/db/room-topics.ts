import { createHash } from "node:crypto";
import { z } from "zod";
import type { PoolClient } from "pg";
import { collabV1Enabled, payloadDigest } from "../contracts/room-collab.ts";
import { agentsEnabled } from "../domain/room-agents.ts";
import { hash } from "../domain/model.ts";
import type { Store } from "./store.ts";

// B01 (#152): topics and public-event ownership.
// A room may hold several topics at once; every room_event belongs to exactly
// one topic of the same tenant and room (bound by the database trigger in
// migrations/room_topics.sql). New capability is gated by the intersection of
// WB_ROOM_COLLAB_V1 (strict "true"), WB_ROOM_ENABLED (strict "true") and
// agentsV2 (WB_ROOM_AGENTS_V2 !== "false"); anything else keeps the old API.
//
// Local B01 contract choices not frozen by packages/contracts/room-collab.ts:
// - topic titles are 1–200 Unicode code points (trimmed non-empty, no NUL or
//   lone surrogates); the stored title is trimmed;
// - POST /rooms/:id/topics answers {code:"ok", topicId, revision, expiresAtMs}
//   where revision is the unchanged room revision;
// - GET /rooms/:id/topics lists {topicId, title, ownerUid, revision, state,
//   createdAtMs|null, expiresAtMs}; createdAtMs stays null for upgraded topics.

export type TopicUser = { uid: string; epoch: number; sessionHash: string };
export type TopicEvent = {
  seq: number;
  actor: string;
  source: string;
  kind: string;
  text: string;
  delivery: string;
};
export type TopicView = {
  topicId: string;
  title: string;
  ownerUid: string;
  revision: number;
  state: string;
  createdAtMs: number | null;
  expiresAtMs: number;
};
export type TopicCreateResult =
  | {
      code: "ok";
      topicId: string;
      revision: number;
      expiresAtMs: number;
    }
  | { code: "conflict" | "stale_revision" | "closed" | "denied" | "expired" };
export type TopicEventPage = {
  items: TopicEvent[];
  nextAfter: number;
  hasMore: boolean;
};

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

function codePointCount(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return -1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return -1;
    }
    count++;
  }
  return count;
}

export function topicsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    collabV1Enabled(env) &&
    env.WB_ROOM_ENABLED === "true" &&
    env.WB_ROOM_AGENTS_V2 !== "false"
  );
}

// Deterministic default topic id: RFC 9562/4122 version-3 (MD5 name-based)
// UUID built from md5("room-default-topic:" + tenant + ":" + room) with the
// version nibble set to 3 and the variant bits set to 10xx. Mirrors the SQL
// room_default_topic_id() in migrations/room_topics.sql bit for bit, so both
// sides map every room to the same id and z.uuid() (the frozen collab
// contracts) accepts it.
export function defaultTopicId(tenant: string, room: string): string {
  const bytes = createHash("md5")
    .update("room-default-topic:" + tenant + ":" + room)
    .digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x30;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export const topicTitle = z.string().refine(
  (value) => {
    if (value.includes("\0")) return false;
    const length = codePointCount(value);
    if (length < 0) return false;
    const trimmed = codePointCount(value.trim());
    return trimmed >= 1 && length <= 200;
  },
  {
    message:
      "标题须为 1–200 个 Unicode 码点，trim 后非空，禁止 NUL 与孤立代理码",
  },
);

export const topicCreate = z.strictObject({
  requestId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  expectedRevision: z.int().min(1),
  title: topicTitle,
});
export type TopicCreate = z.infer<typeof topicCreate>;

// Same timeline expression as the legacy /events query: only public text is
// shown and an unconfirmed receipt is reported as uncertain, never success.
const timelineColumns = `e.seq,e.actor,
  coalesce(e.source,CASE WHEN e.kind='answer' THEN 'agent' ELSE 'feishu' END) AS source,
  e.kind,coalesce(e.public_text,e.text) AS text,
  CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery`;

export class RoomTopics {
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

  // Mirrors BridgeQueue.web: directory freshness, member epochs and roster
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

  // Shared access chain for every topic read/write: tenant membership row,
  // chat advisory lock, room row lock, directory/roster/session verification.
  // Any failure returns undefined so the route answers 404 with an empty body
  // and never reveals whether the room exists.
  private async access<T>(
    user: TopicUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    options: { allowExpired: boolean },
    action: (tx: PoolClient, room: Room, me: Member) => Promise<T>,
  ): Promise<T | undefined> {
    if (!topicsEnabled()) return undefined;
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

  private async ensureDefaultTopic(tx: PoolClient, room: Room) {
    await tx.query(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       SELECT r.tenant, r.id, room_default_topic_id(r.tenant,r.id),
              '默认话题', r.owner, 1, 'active', NULL, r.expires
       FROM room r WHERE r.tenant=$1 AND r.id=$2
       ON CONFLICT (tenant,room,id) DO NOTHING`,
      [this.db.tenant, room.id],
    );
  }

  async list(
    user: TopicUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
  ): Promise<{ topics: TopicView[] } | undefined> {
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: false },
      async (tx, room) => {
        await this.ensureDefaultTopic(tx, room);
        const { rows } = await tx.query<TopicView>(
          `SELECT id AS "topicId",title,owner AS "ownerUid",revision,state,
             CASE WHEN created_at IS NULL THEN NULL
               ELSE floor(extract(epoch FROM created_at)*1000)::float8 END AS "createdAtMs",
             floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs"
           FROM room_topic WHERE tenant=$1 AND room=$2
           ORDER BY created_at NULLS FIRST,id`,
          [this.db.tenant, room.id],
        );
        return { topics: rows };
      },
    );
  }

  async create(
    user: TopicUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    request: TopicCreate,
  ): Promise<TopicCreateResult | undefined> {
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: true },
      async (tx, room, me) => {
        const tenant = this.db.tenant;
        const title = request.title.trim();
        // Idempotency scope: tenant + room + caller + requestId, stored in the
        // existing room_web_request table. Same normalized payload replays the
        // original result even after the room revision moved on.
        const command =
          "topic:" +
          hash(
            payloadDigest({
              expectedRevision: request.expectedRevision,
              title,
            }),
          );
        const {
          rows: [prior],
        } = await tx.query<{ command: string; result: TopicCreateResult }>(
          "SELECT command,result FROM room_web_request WHERE tenant=$1 AND room=$2 AND uid=$3 AND client_id=$4",
          [tenant, room.id, user.uid, request.requestId],
        );
        if (prior)
          return prior.command === command
            ? prior.result
            : { code: "conflict" };
        if (me.role !== "host" && me.role !== "member")
          return { code: "denied" };
        if (!room.live) return { code: "expired" };
        if (room.state === "ended" || room.reopen_required)
          return { code: "closed" };
        if (request.expectedRevision !== room.revision)
          return { code: "stale_revision" };
        // Only the topic and the idempotency row are written: room state,
        // revision, jobs, outbox and members stay untouched, so switching
        // topics never cancels or moves in-flight work.
        const {
          rows: [topic],
        } = await tx.query<{ id: string }>(
          `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
           VALUES($1,$2,gen_random_uuid(),$3,$4,1,'active',clock_timestamp(),$5) RETURNING id`,
          [tenant, room.id, title, user.uid, room.expires],
        );
        const result: TopicCreateResult = {
          code: "ok",
          topicId: topic.id,
          revision: room.revision,
          expiresAtMs: room.expiresAtMs,
        };
        await tx.query(
          "INSERT INTO room_web_request(tenant,room,uid,client_id,command,result) VALUES($1,$2,$3,$4,$5,$6)",
          [tenant, room.id, user.uid, request.requestId, command, result],
        );
        return result;
      },
    );
  }

  // Topic-scoped timeline: same ordering, paging and visibility floor as the
  // legacy query, filtered to one topic of this room. Only a reservation that
  // can still turn into a room_event stops paging: a pending outbox row whose
  // job is pending or claimed. A reserved seq has no topic until it fills, so
  // such a hole is never attributed to a topic and paging stops in front of it
  // with hasMore=true. Terminal receipts (uncertain / cancelled with
  // needs_check, or a cancelled/failed receipt) never produce a room_event at
  // their seq; they are skipped instead of blocking every topic of the room
  // forever, and their body is never exposed here (the legacy timeline keeps
  // its fixed delivery_check notice).
  async readEvents(
    user: TopicUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    query: { after: number; limit: number; topicId: string },
  ): Promise<TopicEventPage | undefined> {
    return this.access(
      user,
      listMembers,
      roomId,
      { allowExpired: false },
      async (tx, room, me) => {
        const tenant = this.db.tenant;
        const topicId = query.topicId.toLowerCase();
        const topic = await tx.query(
          "SELECT 1 FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3",
          [tenant, room.id, topicId],
        );
        if (!topic.rowCount) return undefined;
        const after = Math.max(query.after, me.visible_from - 1);
        const {
          rows: [hole],
        } = await tx.query<{ hole: number | null }>(
          `SELECT min(o.seq) AS hole FROM room_outbox o
           JOIN room_job j ON j.tenant=o.tenant AND j.room=o.room AND j.id=o.id
           WHERE o.tenant=$1 AND o.room=$2 AND o.seq>$3
             AND o.state='pending' AND j.state IN ('pending','claimed')
             AND NOT EXISTS(SELECT 1 FROM room_event e WHERE e.tenant=o.tenant AND e.room=o.room AND e.seq=o.seq)`,
          [tenant, room.id, after],
        );
        const holeSeq = hole?.hole ?? null;
        const { rows } = await tx.query<TopicEvent>(
          `SELECT ${timelineColumns}
           FROM room_event e LEFT JOIN room_outbox o USING(tenant,room,seq)
           WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 AND e.seq>$4
             AND ($5::int IS NULL OR e.seq<$5)
             AND NOT EXISTS(SELECT 1 FROM room_outbox p JOIN room_job j USING(tenant,room,id)
               WHERE p.tenant=$1 AND p.room=$2 AND p.state='pending' AND j.state IN ('pending','claimed') AND p.seq<e.seq)
           ORDER BY e.seq LIMIT $6`,
          [tenant, room.id, topicId, after, holeSeq, query.limit + 1],
        );
        const items = rows.slice(0, query.limit);
        return {
          items,
          nextAfter: items.at(-1)?.seq ?? query.after,
          hasMore: rows.length > query.limit || holeSeq !== null,
        };
      },
    );
  }
}

// Reusable writer for B02/CTRL and tests: appends one public event to the
// room timeline in the caller's transaction, allocating the next room seq and
// letting the database trigger bind the topic, created_at and author_uid.
export async function commitPublicEvent(
  tx: PoolClient,
  event: {
    tenant: string;
    room: string;
    topicId?: string | null;
    authorUid?: string | null;
    actor: string;
    kind: string;
    text: string;
    revision: number;
    source?: string | null;
    // collabPublicEvent author.agentId; omitted/NULL keeps legacy rows intact.
    agentId?: string | null;
    // Pre-reserved room seq (e.g. the room_outbox row created by room_result).
    // Filling it avoids allocating a second seq and leaving an unfilled hole;
    // omitted means allocate the next room seq as before.
    seq?: number;
  },
): Promise<{ seq: number; topicId: string; createdAtMs: number }> {
  let seq: number;
  if (event.seq !== undefined) {
    const reserved = await tx.query(
      "SELECT 1 FROM room WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp() AND next_seq>$3",
      [event.tenant, event.room, event.seq],
    );
    if (!reserved.rowCount) throw new Error("room expired or seq not reserved");
    seq = event.seq;
  } else {
    const {
      rows: [allocated],
    } = await tx.query<{ seq: number }>(
      `UPDATE room SET next_seq=next_seq+1
       WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp() RETURNING next_seq-1 AS seq`,
      [event.tenant, event.room],
    );
    if (!allocated) throw new Error("room expired during commit");
    seq = allocated.seq;
  }
  const {
    rows: [row],
  } = await tx.query<{ topic_id: string; created_at: Date }>(
    `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,source,topic_id,author_uid,agent_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
     RETURNING topic_id,created_at`,
    [
      event.tenant,
      event.room,
      seq,
      event.actor,
      event.kind,
      event.text,
      event.revision,
      event.source ?? null,
      event.topicId ?? null,
      event.authorUid ?? null,
      event.agentId ?? null,
    ],
  );
  return {
    seq,
    topicId: row.topic_id,
    createdAtMs: row.created_at.getTime(),
  };
}
