import type { PoolClient } from "pg";
import type { Store } from "./store.ts";
import { agentsEnabled } from "../domain/room-agents.ts";
import {
  type RelayWebAction,
  type RelayWebPropose,
  type RoomRelayResult,
} from "../domain/room-relay.ts";
import {
  activeEmployeeEpoch,
  sessionValid,
  verifyOriginRoom,
  webLockKey,
  type OriginMember,
  type OriginRoom,
} from "./room-origin.ts";
import { tasksEnabled, type TaskRoom, type TaskUser } from "./room-task.ts";
import {
  relayCreateEnabled,
  relayEnabled,
  relayOpTx,
  relayWebActTx,
  relayWebListTx,
  type RelayCaller,
  type RelayWebList,
} from "./room-relay.ts";

// D03 (#164): web service over the D01 relay state machine. Read-only
// evidence is available whenever the shared relay switch is on; creation and
// actions are a new server capability gated by relayCreateEnabled()
// (WB_ROOM_RELAY_CREATE === "true"), default off. No migration, no new table:
// all writes go through the D01 relay tables / ledger and T01 task create.
// Nothing here calls a model, a worker, the network or writes room_event /
// room_outbox / room_job / room_report*.

export { relayCreateEnabled };

export type RoomRelayListResponse = RelayWebList & {
  create: boolean;
  serverNowMs: number;
};

export class RoomRelayWeb {
  constructor(
    private db: Store,
    private now: () => number = Date.now,
  ) {}

  // Same access chain as RoomTasks: membership row -> source-aware lock ->
  // room FOR UPDATE -> directory/roster verification -> session/directory
  // epoch. Any failure returns undefined (route answers an empty 404).
  private async access<T>(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    action: (
      tx: PoolClient,
      room: TaskRoom,
      me: OriginMember,
      roster: string[] | undefined,
    ) => Promise<T>,
  ): Promise<T | undefined> {
    if (!relayEnabled() || !tasksEnabled()) return undefined;
    const tenant = this.db.tenant;
    const candidates = await this.db.pool.query<{
      id: string;
      chat_id: string | null;
      origin: string;
    }>(
      `SELECT r.id,r.chat_id,r.origin FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn
       AND r.id=$4 ORDER BY r.expires DESC`,
      [tenant, user.uid, user.epoch, roomId],
    );
    const candidate = candidates.rows[0];
    if (!candidate) return undefined;
    const chat = candidate.chat_id;
    const lock = chat ?? webLockKey(candidate.id);
    const ids =
      candidate.origin === "web" || chat === null
        ? undefined
        : await listMembers(chat).catch(() => []);
    const tx = await this.db.pool.connect();
    try {
      await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await tx.query(
        "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
        [tenant, lock],
      );
      const {
        rows: [room],
      } = await tx.query<OriginRoom & { live: boolean }>(
        `SELECT id,chat_id,origin,owner,managed,state,revision,next_seq,reopen_required,
           members_snapshot,link_start_seq,expires>clock_timestamp() AS live
         FROM room WHERE tenant=$1 AND id=$2
           AND (($3::text IS NOT NULL AND chat_id=$3)
             OR ($3::text IS NULL AND origin='web' AND chat_id IS NULL))
         FOR UPDATE`,
        [tenant, candidate.id, chat],
      );
      if (!room) {
        await tx.query("ROLLBACK");
        return undefined;
      }
      const snapshot = Array.isArray(room.members_snapshot)
        ? room.members_snapshot.map(String)
        : [];
      const normalized: TaskRoom = { ...room, members_snapshot: snapshot };
      const { members, synced } = await verifyOriginRoom(
        tx,
        tenant,
        normalized as unknown as OriginRoom,
        ids,
      );
      if (
        !synced &&
        room.managed &&
        room.state !== "ended" &&
        !room.reopen_required &&
        room.live
      ) {
        await tx.query(
          "UPDATE room SET state='paused',revision=revision+1,reopen_required=true WHERE tenant=$1 AND id=$2 AND state<>'ended' AND NOT reopen_required",
          [tenant, room.id],
        );
        await tx.query(
          "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
          [tenant, room.id],
        );
        await tx.query(
          "UPDATE room_outbox SET state='cancelled',needs_check=attempts>0 WHERE tenant=$1 AND room=$2 AND state='pending'",
          [tenant, room.id],
        );
      }
      const me = members.find(
        (m) => m.uid === user.uid && !m.withdrawn && m.epoch === user.epoch,
      );
      const sessionOk = me ? await sessionValid(tx, tenant, user) : false;
      const directoryEpoch = sessionOk
        ? await activeEmployeeEpoch(tx, tenant, user.uid)
        : undefined;
      if (
        !me ||
        !sessionOk ||
        directoryEpoch === undefined ||
        directoryEpoch !== user.epoch ||
        !synced ||
        (room.managed && !agentsEnabled()) ||
        me.invited
      ) {
        await tx.query("ROLLBACK");
        return undefined;
      }
      const value = await action(tx, normalized, me, ids);
      await tx.query("COMMIT");
      return value;
    } catch (error) {
      await tx.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
  }

  // Read-only evidence: members (including observers) see the same whitelisted
  // projection; invited or unrelated users get an empty 404.
  async list(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
  ): Promise<RoomRelayListResponse | undefined> {
    return this.access(user, listMembers, roomId, async (tx) => {
      const data = await relayWebListTx(tx, this.db.tenant, roomId);
      return {
        ...data,
        create: relayCreateEnabled(),
        serverNowMs: this.now(),
      };
    });
  }

  async propose(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    body: RelayWebPropose,
    nowMs: number = Date.now(),
  ): Promise<RoomRelayResult | undefined> {
    if (!relayCreateEnabled()) return undefined;
    return this.access(
      user,
      listMembers,
      roomId,
      async (tx, _room, me, roster) => {
        if (me.role === "observer") return { code: "denied" as const };
        const caller: RelayCaller = {
          uid: user.uid,
          epoch: user.epoch,
          deviceId: "web:" + user.uid,
        };
        const envelope = {
          op: "task_relay_propose" as const,
          roomId,
          agentsV2: true as const,
          collabV1: true as const,
          requestId: body.requestId,
          expectedVersion: 0,
          topicId: body.topicId,
          sourceSeq: body.sourceSeq,
          goal: body.goal,
          acceptance: body.acceptance,
          scope: body.scope,
          participants: body.participants,
          inputArtifactId: body.inputArtifactId,
          inputArtifactVersion: body.inputArtifactVersion,
          ...(body.limit !== undefined ? { limit: body.limit } : {}),
          ...(body.reportId !== undefined ? { reportId: body.reportId } : {}),
        };
        return (
          (await relayOpTx(
            tx,
            this.db.tenant,
            roomId,
            caller,
            envelope,
            roster,
            nowMs,
          )) ?? { code: "not_found" as const }
        );
      },
    );
  }

  async act(
    user: TaskUser,
    listMembers: (chat: string) => Promise<string[]>,
    roomId: string,
    relayId: string,
    action: RelayWebAction,
    nowMs: number = Date.now(),
  ): Promise<RoomRelayResult | undefined> {
    if (!relayCreateEnabled()) return undefined;
    return this.access(
      user,
      listMembers,
      roomId,
      async (tx, room, me, roster) => {
        if (me.role === "observer") return { code: "denied" as const };
        const caller: RelayCaller = {
          uid: user.uid,
          epoch: user.epoch,
          deviceId: "web:" + user.uid,
        };
        return relayWebActTx(
          tx,
          this.db.tenant,
          roomId,
          room,
          caller,
          relayId,
          action,
          roster,
          me.role,
          nowMs,
        );
      },
    );
  }
}
