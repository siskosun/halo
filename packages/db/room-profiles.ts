import type { PoolClient } from "pg";
import { negotiate } from "../contracts/room-collab.ts";
import {
  agentsEnabled,
  bindingAvailability,
  displayNameFor,
  profileOwnership,
  publicStatus,
  type Availability,
  type ProfileOwnership,
  type PublicStatus,
} from "../domain/room-agents.ts";
import type { Store } from "./store.ts";
import { topicsEnabled } from "./room-topics.ts";

// B03 (#154): room_agent <-> agentProfiles association, per-device heartbeat
// and reconnect recheck, topic associations and the two web read models.
// Everything here is gated by the existing collabV1 intersection: no new
// environment variable is introduced.

// Same switch intersection as B01/B02 plus the collabV1 negotiation flag.
export function profileBindingsEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    negotiate(env, { agentsV2: true, collabV1: true }).pushCollab &&
    topicsEnabled(env)
  );
}

export type TopicLink = { topicId: string; title: string };

export type BindingState = {
  agentId: string;
  uid: string;
  alias: string;
  roleText: string;
  state: string;
  legacy: boolean;
  position: number;
  device: string | null;
  consent: boolean;
  mode: string | null;
  profileIdRaw: string | null;
  recheck: boolean;
  lastSeenAt: number | null;
  nowMs: number;
  devicePresent: boolean;
  deviceRevoked: boolean;
  deviceLive: boolean;
  deviceEpochOk: boolean;
  availability: Availability;
  profile: ProfileOwnership;
  displayName: string;
  topics: TopicLink[];
};

type FactRow = {
  agentId: string;
  uid: string;
  alias: string;
  roleText: string;
  state: string;
  legacy: boolean;
  position: number;
  device: string | null;
  consent: boolean;
  mode: string | null;
  profileId: string | null;
  recheck: boolean;
  lastSeenAt: number | null;
  nowMs: number;
  devicePresent: boolean;
  deviceRevoked: boolean;
  deviceLive: boolean;
  deviceEpochOk: boolean;
  personActive: boolean;
  withdrawn: boolean;
  invited: boolean;
  memberRole: string;
  profilePresent: boolean;
  profileOwner: string | null;
  profileActive: boolean;
  profileNickname: string | null;
};

export type BindingScope = "view" | "mine" | "public" | "all";

// Loads bindings of one room with every fact needed to derive availability,
// profile ownership, display name and topic links. Never selects tokens or
// raw device credentials.
export async function loadBindingStates(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  options: { scope: BindingScope; uid?: string; agentId?: string },
): Promise<BindingState[]> {
  const where = ["a.tenant=$1", "a.room=$2"];
  const args: unknown[] = [tenant, roomId];
  if (options.scope === "view")
    where.push(
      "a.state<>'removed'",
      "NOT m.withdrawn",
      "NOT m.invited",
      "m.role<>'observer'",
    );
  if (options.scope === "mine") where.push("a.state<>'removed'");
  if (options.scope === "public")
    where.push(
      "a.state='active'",
      "NOT a.legacy",
      "NOT m.withdrawn",
      "NOT m.invited",
      "m.role<>'observer'",
    );
  if (options.uid !== undefined) {
    args.push(options.uid);
    where.push(`a.uid=$${args.length}`);
  }
  if (options.agentId !== undefined) {
    args.push(options.agentId);
    where.push(`a.agent_id=$${args.length}::uuid`);
  }
  const { rows } = await tx.query<FactRow>(
    `SELECT a.agent_id::text AS "agentId",a.uid,a.alias,a.role_text AS "roleText",
            a.state,a.legacy,a.position,a.device,a.consent,a.mode,
            a.profile_id AS "profileId",a.recheck,
            CASE WHEN a.seen IS NULL THEN NULL
              ELSE floor(extract(epoch FROM a.seen)*1000)::float8 END AS "lastSeenAt",
            floor(extract(epoch FROM clock_timestamp())*1000)::float8 AS "nowMs",
            (d.id IS NOT NULL) AS "devicePresent",
            coalesce(d.revoked,false) AS "deviceRevoked",
            coalesce(d.expires>clock_timestamp(),false) AS "deviceLive",
            coalesce(d.uid=a.uid AND d.epoch=m.epoch,false) AS "deviceEpochOk",
            coalesce(p.body->>'active'='true' AND (p.body->>'epoch')::int=m.epoch,false) AS "personActive",
            m.withdrawn,m.invited,m.role AS "memberRole",
            (ap.id IS NOT NULL) AS "profilePresent",
            ap.body->>'owner' AS "profileOwner",
            coalesce(ap.body->>'active'='true',false) AS "profileActive",
            ap.body->>'nickname' AS "profileNickname"
     FROM room_agent a
     JOIN room_member m ON m.tenant=a.tenant AND m.room=a.room AND m.uid=a.uid
     LEFT JOIN duet_device d ON d.tenant=a.tenant AND d.id=a.device
     LEFT JOIN record ap ON ap.tenant=a.tenant AND ap.kind='agentProfiles' AND ap.id=a.profile_id
     LEFT JOIN record p ON p.tenant=a.tenant AND p.kind='people' AND p.id=a.uid
     WHERE ${where.join(" AND ")}
     ORDER BY a.position,a.alias,a.agent_id`,
    args,
  );
  const topicsByAgent = await loadTopicLinks(tx, tenant, roomId);
  return rows.map((row) => {
    const memberOk =
      row.personActive === true &&
      !row.withdrawn &&
      !row.invited &&
      (row.memberRole === "host" || row.memberRole === "member");
    const device: Parameters<typeof bindingAvailability>[0]["device"] =
      row.device === null || !row.devicePresent
        ? "missing"
        : row.deviceRevoked
          ? "revoked"
          : !row.deviceEpochOk
            ? "epoch"
            : !row.deviceLive
              ? "expired"
              : "ok";
    const profile =
      row.profileId === null
        ? "none"
        : profileOwnership(
            row.profilePresent
              ? { owner: row.profileOwner, active: row.profileActive }
              : null,
            row.uid,
          );
    let availability = bindingAvailability({
      consent: row.consent === true,
      device: memberOk ? device : "owner",
      recheck: row.recheck === true,
      lastSeenMs: row.lastSeenAt,
      nowMs: row.nowMs,
    });
    if (profile === "mismatch") availability = "revoked";
    return {
      agentId: row.agentId,
      uid: row.uid,
      alias: row.alias,
      roleText: row.roleText,
      state: row.state,
      legacy: row.legacy === true,
      position: row.position,
      device: row.device,
      consent: row.consent === true,
      mode: row.mode,
      profileIdRaw: row.profileId,
      recheck: row.recheck === true,
      lastSeenAt: row.lastSeenAt,
      nowMs: row.nowMs,
      devicePresent: row.devicePresent === true,
      deviceRevoked: row.deviceRevoked === true,
      deviceLive: row.deviceLive === true,
      deviceEpochOk: row.deviceEpochOk === true,
      availability,
      profile,
      displayName: displayNameFor(profile, row.profileNickname),
      topics: topicsByAgent.get(row.agentId) ?? [],
    };
  });
}

async function loadTopicLinks(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<Map<string, TopicLink[]>> {
  const { rows } = await tx.query<{
    agent_id: string;
    topic_id: string;
    title: string;
  }>(
    `SELECT at.agent_id::text AS agent_id,at.topic_id::text AS topic_id,t.title
     FROM room_agent_topic at
     JOIN room_topic t ON t.tenant=at.tenant AND t.room=at.room AND t.id=at.topic_id
     WHERE at.tenant=$1 AND at.room=$2
     ORDER BY at.created_at,at.topic_id`,
    [tenant, roomId],
  );
  const map = new Map<string, TopicLink[]>();
  for (const row of rows) {
    const list = map.get(row.agent_id) ?? [];
    list.push({ topicId: row.topic_id, title: row.title });
    map.set(row.agent_id, list);
  }
  return map;
}

// ----- Bind validation helpers -----

export type ResolvedProfile =
  | { status: "ok"; nickname: string | null }
  | { status: "forbidden" }
  | { status: "inactive" };

// A binding may only reference an active profile owned by the caller. Missing
// and foreign profiles answer identically so existence is never leaked.
export async function resolveBindProfile(
  tx: PoolClient,
  tenant: string,
  uid: string,
  profileId: string,
): Promise<ResolvedProfile> {
  const {
    rows: [row],
  } = await tx.query<{
    owner: string | null;
    nickname: string | null;
    active: boolean;
  }>(
    `SELECT body->>'owner' AS owner,body->>'nickname' AS nickname,
            coalesce(body->>'active'='true',false) AS active
     FROM record WHERE tenant=$1 AND kind='agentProfiles' AND id=$2 FOR SHARE`,
    [tenant, profileId],
  );
  if (!row || row.owner !== uid) return { status: "forbidden" };
  if (row.active !== true) return { status: "inactive" };
  return { status: "ok", nickname: row.nickname };
}

export async function profileInUse(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  profileId: string,
  exceptAgentId: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM room_agent
     WHERE tenant=$1 AND room=$2 AND profile_id=$3 AND agent_id<>$4 AND state<>'removed'
     LIMIT 1`,
    [tenant, roomId, profileId, exceptAgentId],
  );
  return (rowCount ?? 0) > 0;
}

export async function activeTopicExists(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  topicId: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    "SELECT 1 FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3 AND state='active'",
    [tenant, roomId, topicId],
  );
  return (rowCount ?? 0) > 0;
}

// ----- Same-device heartbeat and reconnect recheck -----

// "Previously offline" is decided on the same-device bindings before their
// seen value is refreshed: null (never seen) or older than the 45s window.
export async function deviceWasOffline(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
  deviceId: string,
): Promise<boolean> {
  const {
    rows: [row],
  } = await tx.query<{ seen: Date | null; changed: boolean }>(
    `SELECT max(a.seen) AS seen,
            coalesce(max(a.seen) < clock_timestamp()-interval '45 seconds',true) AS changed
     FROM room_agent a
     WHERE a.tenant=$1 AND a.room=$2 AND a.uid=$3 AND a.device=$4 AND NOT a.legacy`,
    [tenant, roomId, uid, deviceId],
  );
  return row?.changed !== false;
}

// Pending work for the same device in this room: a non-legacy job still
// waiting to be claimed, or a claimed job that still holds a deadline.
// Claimed rows without a deadline (submitted, awaiting delivery), failed,
// cancelled and delivered rows never count.
export async function deviceHasPendingJobs(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
  deviceId: string,
): Promise<boolean> {
  const { rowCount } = await tx.query(
    `SELECT 1 FROM room_job j
     JOIN room_agent a ON a.tenant=j.tenant AND a.room=j.room AND a.agent_id=j.agent_id
     WHERE j.tenant=$1 AND j.room=$2 AND a.uid=$3 AND a.device=$4
       AND NOT a.legacy AND NOT j.legacy
       AND j.state IN ('pending','claimed')
       AND (j.state='pending' OR j.deadline IS NOT NULL)
     LIMIT 1`,
    [tenant, roomId, uid, deviceId],
  );
  return (rowCount ?? 0) > 0;
}

// Recheck latch: cleared once no pending job remains; latched when a
// previously offline device reconnects with pending work; otherwise kept.
async function settleRecheck(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
  deviceId: string,
  wasOffline: boolean,
): Promise<void> {
  const pending = await deviceHasPendingJobs(tx, tenant, roomId, uid, deviceId);
  await tx.query(
    `UPDATE room_agent SET recheck=CASE WHEN NOT $5 THEN false WHEN $6 THEN true ELSE recheck END
     WHERE tenant=$1 AND room=$2 AND uid=$3 AND device=$4 AND NOT legacy`,
    [tenant, roomId, uid, deviceId, pending, wasOffline],
  );
}

export async function recomputeDeviceRecheck(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
  deviceId: string,
): Promise<void> {
  await settleRecheck(tx, tenant, roomId, uid, deviceId, false);
}

// Heartbeat for every non-legacy binding of this device in the room.
// When wasOffline is omitted it is derived from the stored seen values
// before the refresh.
export async function deviceHeartbeat(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  uid: string,
  deviceId: string,
  wasOffline?: boolean,
): Promise<void> {
  const offline =
    wasOffline ?? (await deviceWasOffline(tx, tenant, roomId, uid, deviceId));
  await tx.query(
    `UPDATE room_agent SET seen=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND uid=$3 AND device=$4 AND NOT legacy`,
    [tenant, roomId, uid, deviceId],
  );
  await settleRecheck(tx, tenant, roomId, uid, deviceId, offline);
}

// ----- Web read models -----

export type ProfileUser = { uid: string; epoch: number; sessionHash: string };
export type PublicAgent = {
  uid: string;
  agentId: string;
  displayName: string;
  status: PublicStatus;
};
export type OwnBinding = {
  roomId: string;
  label: string;
  roomState: string;
  agentId: string;
  alias: string;
  roleText: string;
  state: string;
  legacy: boolean;
  profileId?: string;
  displayName: string;
  topicId: string | null;
  topicTitle: string | null;
  availability: Availability;
  lastSeenAt: number | null;
};

type RoomRow = {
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
type MemberRow = {
  uid: string;
  epoch: number;
  slot: string | null;
  withdrawn: boolean;
  invited: boolean;
  role: string;
  visible_from: number;
};

export class RoomProfiles {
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

  // Same verification chain as RoomTopics: directory freshness, member
  // epochs, roster snapshot, session row, invited members.
  private async verify(
    tx: PoolClient,
    room: RoomRow | undefined,
    ids: string[],
  ) {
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
          await tx.query<MemberRow>(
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

  private async pause(tx: PoolClient, tenant: string, room: RoomRow) {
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
    user: ProfileUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    action: (tx: PoolClient, room: RoomRow) => Promise<T>,
  ): Promise<T | undefined> {
    if (!profileBindingsEnabled()) return undefined;
    const tenant = this.db.tenant;
    const candidates = await this.db.pool.query<{
      id: string;
      chat_id: string;
    }>(
      `SELECT r.id,r.chat_id FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn
       AND r.expires>now() AND r.id=$4 ORDER BY r.expires DESC`,
      [tenant, user.uid, user.epoch, roomId],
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
      } = await tx.query<RoomRow>(
        `SELECT *,floor(extract(epoch FROM expires)*1000)::float8 AS "expiresAtMs",
                expires>clock_timestamp() AS live
         FROM room WHERE tenant=$1 AND id=$2 AND chat_id=$3
         AND expires>clock_timestamp() FOR UPDATE`,
        [...key, chat],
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
      return action(tx, room);
    });
  }

  // Public roster: only uid, agentId, displayName and a coarse status.
  async publicAgents(
    user: ProfileUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    topicId?: string,
  ): Promise<{ agents: PublicAgent[] } | undefined> {
    return this.access(user, listMembers, roomId, async (tx, room) => {
      const states = await loadBindingStates(tx, this.db.tenant, room.id, {
        scope: "public",
      });
      return {
        agents: states.map((state) => ({
          uid: state.uid,
          agentId: state.agentId,
          displayName: state.displayName,
          status: publicStatus({
            availability: state.availability,
            state: state.state,
            topics: state.topics.map((item) => item.topicId),
            ...(topicId === undefined ? {} : { topicId }),
          }),
        })),
      };
    });
  }

  // Own binding view used by AgentsPage: aggregated across every room the
  // signed-in person currently belongs to. A room failing verification is
  // skipped, never revealed.
  async myProfileBindings(
    user: ProfileUser,
    listMembers: (chat: string) => Promise<string[]>,
  ): Promise<{ bindings: OwnBinding[] } | undefined> {
    if (!profileBindingsEnabled()) return undefined;
    const tenant = this.db.tenant;
    const candidates = await this.db.pool.query<{ id: string }>(
      `SELECT r.id FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn
       AND NOT m.invited AND r.state<>'ended' AND r.expires>now()
       ORDER BY r.expires DESC,r.id`,
      [tenant, user.uid, user.epoch],
    );
    const bindings: OwnBinding[] = [];
    for (const candidate of candidates.rows) {
      const rows = await this.access(
        user,
        listMembers,
        candidate.id,
        async (tx, room) => {
          const states = await loadBindingStates(tx, tenant, room.id, {
            scope: "mine",
            uid: user.uid,
          });
          const list: OwnBinding[] = [];
          for (const state of states) {
            const topics: { topicId: string | null; title: string | null }[] =
              state.topics.length
                ? state.topics.map((item) => ({
                    topicId: item.topicId,
                    title: item.title,
                  }))
                : [{ topicId: null, title: null }];
            for (const topic of topics)
              list.push({
                roomId: room.id,
                label: room.id.slice(0, 8),
                roomState: room.state,
                agentId: state.agentId,
                alias: state.alias,
                roleText: state.roleText,
                state: state.state,
                legacy: state.legacy,
                ...(state.profile === "valid" && state.profileIdRaw
                  ? { profileId: state.profileIdRaw }
                  : {}),
                displayName: state.displayName,
                topicId: topic.topicId,
                topicTitle: topic.title,
                availability: state.availability,
                lastSeenAt: state.lastSeenAt,
              });
          }
          return list;
        },
      );
      if (rows) bindings.push(...rows);
    }
    return { bindings };
  }
}
