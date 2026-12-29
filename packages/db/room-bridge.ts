import type { PoolClient } from "pg";
import type { Store } from "./store.ts";
import { advance, pauseRoom, RoomQueue } from "./room.ts";
import type { RoomInput } from "../contracts/room.ts";
import { RoomFeishuError } from "../adapters/room-feishu.ts";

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
};
type Room = {
  id: string;
  state: string;
  revision: number;
  reopen_required: boolean;
  members_snapshot: string[];
  valid: boolean;
};
type Member = {
  uid: string;
  slot: string;
  epoch: number;
  device: string | null;
  consent: boolean;
  withdrawn: boolean;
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
 WHERE r.tenant=$1 AND r.chat_id=$2 AND o.state='pending'
 ORDER BY (r.state='ended') DESC,r.expires,o.seq LIMIT 1`,
      [this.db.tenant, chat],
    );
    return row?.due ? row : undefined;
  }
  private async lock(tx: PoolClient, chat: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      this.db.tenant,
      chat,
    ]);
  }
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
    const valid =
      ids.length > 0 &&
      epochs.size === ids.length &&
      rows.every((p) => Number.isInteger(p.epoch)) &&
      (!room ||
        (!room.reopen_required &&
          JSON.stringify([...ids].sort()) ===
            JSON.stringify(room.members_snapshot) &&
          members.every((m) => m.withdrawn || epochs.get(m.uid) === m.epoch)));
    return { epochs, members, valid };
  }
  async consume(input: RoomInput, ids: string[]) {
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
      const { members, valid } = await this.verify(tx, room, ids);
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
      const devices = members.filter((m) => m.device).map((m) => m.device);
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
      if (!room.valid || room.revision !== o.revision) {
        await tx.query(
          "UPDATE room_outbox SET state='cancelled' WHERE tenant=$1 AND id=$2",
          id,
        );
        return;
      }
      const fixed = !job && safe.has(o.text);
      const member = members.find((m) => m.slot === job?.slot);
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
      if (
        !fixed &&
        (!valid || (room.state !== "active" && !failure) || !deviceOk)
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
        if (answer) {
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
