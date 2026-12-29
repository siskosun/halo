import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Store } from "./store.ts";
import type {
  PublicEvent,
  RoomInput,
  RoomResult,
  Slot,
  VerifiedSender,
  VerifiedMembers,
} from "../contracts/room.ts";
import { parseRoom, roomContext } from "../domain/room.ts";

type Room = {
  id: string;
  owner: string;
  state: string;
  revision: number;
  members_snapshot: string[];
};
type Member = {
  uid: string;
  epoch: number;
  slot: Slot;
  withdrawn: boolean;
  consent: boolean;
  device: string | null;
};

export class RoomQueue {
  constructor(
    private db: Store,
    private tenantKey: string,
  ) {
    if (!tenantKey.trim()) throw new Error("missing tenant key");
  }

  async transaction<T>(action: (tx: PoolClient) => Promise<T>) {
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

  private async lock(tx: PoolClient, input: RoomInput) {
    if (input.tenantKey !== this.tenantKey) throw new Error("wrong tenant");
    await this.lockChat(tx, input.chatId);
    return [this.db.tenant, input.chatId, input.messageId];
  }

  private async lockChat(tx: PoolClient, chatId: string) {
    await tx.query("SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))", [
      this.db.tenant,
      chatId,
    ]);
  }

  // Caller holds the chat lock. Use the exact deleted rows, including their
  // original deadlines, so the cutoff cannot move between cleanup steps.
  private async expireRooms(tx: PoolClient, chatId: string) {
    await tx.query(
      `WITH expired AS (
         DELETE FROM room WHERE tenant=$1 AND chat_id=$2 AND expires<=statement_timestamp()
         RETURNING state,expires
       )
       UPDATE room_inbox SET state='done',input=NULL,result='{"code":"expired"}'
       WHERE tenant=$1 AND chat_id=$2 AND state='pending'
       AND received <= (SELECT expires FROM expired WHERE state<>'ended')`,
      [this.db.tenant, chatId],
    );
  }

  async enqueue(input: RoomInput) {
    return this.transaction(async (tx) => {
      const key = await this.lock(tx, input);
      const inserted = await tx.query(
        `INSERT INTO room_inbox(tenant,chat_id,message_id,input)
 VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
        [...key, input],
      );
      return inserted.rowCount === 1;
    });
  }

  async apply(
    tx: PoolClient,
    input: RoomInput,
    sender: VerifiedSender,
    members: VerifiedMembers,
  ): Promise<RoomResult> {
    const key = await this.lock(tx, input);
    await this.expireRooms(tx, input.chatId);
    const {
      rows: [row],
    } = await tx.query(
      `SELECT ordinal,state,result,input=$4::jsonb AS matches,
 received<=clock_timestamp()-interval '24 hours' AS stale FROM room_inbox
 WHERE tenant=$1 AND chat_id=$2 AND message_id=$3 FOR UPDATE`,
      [...key, input],
    );
    if (!row) throw new Error("not enqueued");
    if (row.state !== "pending") return row.result;
    if (!row.matches) throw new Error("message mismatch");
    const earlier = await tx.query(
      `SELECT 1 FROM room_inbox WHERE tenant=$1 AND chat_id=$2
 AND state='pending' AND ordinal<$3 LIMIT 1`,
      [key[0], key[1], row.ordinal],
    );
    if (earlier.rowCount) return { code: "wait" };
    const result = row.stale
      ? { code: "expired" }
      : await this.execute(tx, input, sender, members);
    await tx.query(
      `UPDATE room_inbox SET state='done',input=NULL,result=$4
 WHERE tenant=$1 AND chat_id=$2 AND message_id=$3`,
      [...key, result],
    );
    return result;
  }

  private async execute(
    tx: PoolClient,
    input: RoomInput,
    sender: VerifiedSender,
    members: VerifiedMembers,
  ): Promise<RoomResult> {
    const tenant = this.db.tenant;
    const { chatId, senderId } = input;
    const denied = { code: "denied" };
    if (
      sender.tenant !== tenant ||
      sender.uid !== senderId ||
      members.tenantKey !== this.tenantKey ||
      members.chatId !== chatId ||
      !members.uids.includes(senderId)
    )
      return denied;
    const snapshot = [...new Set(members.uids)].sort();
    const chat = [tenant, chatId];
    const {
      rows: [current],
    } = await tx.query<Room>(
      `SELECT * FROM room WHERE tenant=$1 AND chat_id=$2 AND state<>'ended' FOR UPDATE`,
      chat,
    );
    // Lock the directory rows until the command and any job have committed.
    const people = await tx.query<{ id: string; epoch: number }>(
      `SELECT p.id,(p.body->>'epoch')::int AS epoch
 FROM record p JOIN workspace w ON w.tenant=p.tenant AND w.ready
 WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[]) AND p.body->>'active'='true'
 ORDER BY p.id FOR SHARE OF p,w`,
      [tenant, snapshot],
    );
    const command = parseRoom(input.text);
    const stopping = ["结束", "暂停", "退出"].includes(command.kind);
    const epochs = new Map(people.rows.map((p) => [p.id, p.epoch]));
    if (
      (!stopping && epochs.size !== snapshot.length) ||
      !Number.isInteger(sender.epoch) ||
      epochs.get(senderId) !== sender.epoch
    )
      return denied;
    if (!current && command.kind !== "开房") return { code: "closed" };
    const room =
      current ??
      (
        await tx.query<Room>(
          `INSERT INTO room(tenant,chat_id,id,owner,members_snapshot)
 VALUES($1,$2,$3,$4,$5) RETURNING *`,
          [...chat, randomUUID(), senderId, JSON.stringify(snapshot)],
        )
      ).rows[0];
    const key = [tenant, room.id];
    const { rows: players } = await tx.query<Member>(
      "SELECT * FROM room_member WHERE tenant=$1 AND room=$2 FOR UPDATE",
      key,
    );
    const me = players.find((p) => p.uid === senderId);
    const owner = senderId === room.owner;
    const joining = current && command.kind === "加入" && !me;
    if (
      current &&
      !joining &&
      (!me ||
        me.epoch !== sender.epoch ||
        (me.withdrawn && !(owner && command.kind === "结束")))
    )
      return denied;
    if (joining && players.length >= 2) return denied;
    if (
      JSON.stringify(snapshot) !== JSON.stringify(room.members_snapshot) &&
      !stopping
    )
      return denied;

    const reply = async (code: string, text: string, question?: string) => {
      const {
        rows: [allocated],
      } = await tx.query(
        `UPDATE room SET next_seq=next_seq+1
 WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp() RETURNING next_seq-1 AS seq`,
        key,
      );
      if (!allocated) throw new Error("room expired during command, retry");
      const seq: number = allocated.seq;
      await tx.query(
        `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          ...key,
          seq,
          me?.slot ?? (joining ? "B" : "A"),
          question ? "question" : code,
          question ?? text,
          room.revision,
        ],
      );
      await tx.query(
        `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [...key, randomUUID(), room.revision, seq, text, randomUUID()],
      );
      return { code, roomId: room.id, seq };
    };

    if (!current || joining) {
      if (joining && room.state !== "active") return denied;
      await tx.query(
        "INSERT INTO room_member(tenant,room,uid,epoch,slot) VALUES($1,$2,$3,$4,$5)",
        [...key, senderId, sender.epoch, joining ? "B" : "A"],
      );
      return joining
        ? reply("joined", "已加入 B")
        : reply("opened", "已开房 " + room.id.slice(0, 8) + "，你是 A");
    }

    const readiness = async (slot: Slot) => {
      const p = players.find((p) => p.slot === slot);
      if (
        !p ||
        p.withdrawn ||
        !p.consent ||
        !p.device ||
        epochs.get(p.uid) !== p.epoch
      )
        return "未绑定";
      const device = await tx.query(
        `SELECT 1 FROM duet_device WHERE tenant=$1 AND id=$2 AND uid=$3
 AND epoch=$4 AND NOT revoked AND expires>clock_timestamp() FOR SHARE`,
        [tenant, p.device, p.uid, p.epoch],
      );
      if (!device.rowCount) return "未绑定";
      const online = await tx.query(
        `SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND slot=$3
 AND seen BETWEEN clock_timestamp()-interval '45 seconds' AND clock_timestamp()`,
        [...key, slot],
      );
      return online.rowCount ? "就绪" : "离线";
    };

    switch (command.kind) {
      case "开房":
      case "加入":
        return reply("exists", "已在房间中");
      case "状态":
        return reply(
          "status",
          "A " + (await readiness("A")) + "，B " + (await readiness("B")),
        );
      case "结束":
      case "退出":
      case "暂停": {
        if (command.kind === "结束" && !owner) return denied;
        if (command.kind === "退出")
          await tx.query(
            "UPDATE room_member SET withdrawn=true,device=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3",
            [...key, senderId],
          );
        const ended = command.kind === "结束";
        await tx.query(
          "UPDATE room SET state=$3,revision=revision+1 WHERE tenant=$1 AND id=$2",
          [...key, ended ? "ended" : "paused"],
        );
        room.revision++;
        await tx.query(
          "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
          key,
        );
        await tx.query(
          "UPDATE room_outbox SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state NOT IN ('delivered','cancelled')",
          key,
        );
        return ended ? reply("ended", "已结束") : reply("paused", "已暂停");
      }
      case "继续":
        if (!owner || room.state !== "paused") return denied;
        await tx.query(
          "UPDATE room SET state='active' WHERE tenant=$1 AND id=$2",
          key,
        );
        return reply("resumed", "已继续");
      case "question": {
        if (room.state !== "active") return reply("paused", "已暂停");
        const { slot, question } = command;
        const status = await readiness(slot);
        if (status !== "就绪")
          return reply(
            status === "离线" ? "offline" : "unbound",
            slot + " " + status,
          );
        const busy = await tx.query(
          "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
          key,
        );
        if (busy.rowCount) return reply("busy", "正在回答，请稍后再问");
        const result = await reply("queued", "已点名 " + slot, question);
        const events = await tx.query<PublicEvent>(
          `SELECT seq,actor,text FROM room_event WHERE tenant=$1 AND room=$2
 AND kind IN ('question','answer') ORDER BY seq DESC LIMIT 8`,
          key,
        );
        await tx.query(
          `INSERT INTO room_job(tenant,room,id,revision,slot,events,device)
 VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [
            ...key,
            randomUUID(),
            room.revision,
            slot,
            JSON.stringify(roomContext(events.rows)),
            players.find((p) => p.slot === slot)!.device,
          ],
        );
        return result;
      }
      case "invalid":
        return reply("invalid", "问题请写 1–800 字");
      case "help":
        return reply(
          "help",
          "可用：加入、状态、A 问题、B 问题、暂停、继续、结束、退出",
        );
    }
  }

  async cleanup() {
    const { rows } = await this.db.pool.query<{ chat_id: string }>(
      `SELECT chat_id FROM room WHERE tenant=$1 AND expires<=statement_timestamp()
       UNION SELECT chat_id FROM room_inbox WHERE tenant=$1 AND
       (received<=statement_timestamp()-interval '48 hours'
        OR (state='pending' AND received<=statement_timestamp()-interval '24 hours'))`,
      [this.db.tenant],
    );
    for (const { chat_id } of rows) {
      await this.transaction(async (tx) => {
        await this.lockChat(tx, chat_id);
        await this.expireRooms(tx, chat_id);
        const key = [this.db.tenant, chat_id];
        await tx.query(
          `UPDATE room_inbox SET state='done',input=NULL,result='{"code":"expired"}'
           WHERE tenant=$1 AND chat_id=$2 AND state='pending'
           AND received<=statement_timestamp()-interval '24 hours'`,
          key,
        );
        await tx.query(
          `DELETE FROM room_inbox WHERE tenant=$1 AND chat_id=$2
           AND received<=statement_timestamp()-interval '48 hours'`,
          key,
        );
      });
    }
  }
}
