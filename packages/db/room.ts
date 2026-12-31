import { agentsEnabled } from "../domain/room-agents.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Store } from "./store.ts";
import type {
  RoomInput,
  RoomResult,
  Slot,
  VerifiedSender,
  VerifiedMembers,
} from "../contracts/room.ts";
import {
  parseRoom,
  roomHint,
  roomMaterial,
  ROOM_HELP_MENU,
  ROOM_HINT_EXAMPLE,
  ROOM_MENTION_GUIDE,
  type RoomEntry,
  type RoomEvent,
  type RoomHint,
} from "../domain/room.ts";

// 只列已选槽位字母（按 room_binding.position,alias 顺序传入），不暴露身份信息。
const roomSlots = (agents: { slot: string }[]) => {
  const slots = [
    ...new Set(
      agents.map((a) => a.slot).filter((slot) => /^[A-F]$/.test(slot)),
    ),
  ];
  return "当前已选：" + (slots.length ? slots.join("、") : "无");
};

const roomHintText = (hint: RoomHint, selected: string) => {
  switch (hint.kind) {
    case "missing_separator":
      return `缺少分隔符：命令与内容之间加空格（半角、全角或制表符）；${ROOM_MENTION_GUIDE}；例：${hint.example}。${selected}`;
    case "wrong_mention":
      return `不用手动提及：${ROOM_MENTION_GUIDE}；例：${hint.example}。${selected}`;
    case "empty_question":
      return `缺少问题：${ROOM_MENTION_GUIDE}；例：${hint.example}。${selected}`;
    case "invalid_rounds":
      return `轮数只支持 1–3：${ROOM_MENTION_GUIDE}；例：${hint.example}。${selected}`;
    case "too_long":
      return `内容过长：${hint.example}；${ROOM_MENTION_GUIDE}。${selected}`;
  }
};

const roomHelpText = (selected: string) =>
  `${ROOM_HELP_MENU}。${ROOM_MENTION_GUIDE}；例：${ROOM_HINT_EXAMPLE}。${selected}`;

type Room = {
  id: string;
  owner: string;
  managed: boolean;
  next_seq: number;
  state: string;
  revision: number;
  remaining: number;
  next_slot: Slot;
  members_snapshot: string[];
};
type Member = {
  uid: string;
  epoch: number;
  slot: Slot;
  withdrawn: boolean;
  role: string;
  invited: boolean;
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

  async execute(
    tx: PoolClient,
    input: RoomInput,
    sender: VerifiedSender,
    members: VerifiedMembers,
    webRoom?: string,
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
    if (webRoom && current?.id !== webRoom) return denied;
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
    if (joining && (players.length >= 2 || room.managed)) return denied;
    if (
      me?.invited ||
      (me?.role === "observer" && !["退出", "状态"].includes(command.kind))
    )
      return denied;
    if (room.managed && !agentsEnabled() && !stopping) return denied;
    if (
      JSON.stringify(snapshot) !== JSON.stringify(room.members_snapshot) &&
      !stopping
    )
      return denied;

    const reply = async (
      code: string,
      text: string,
      question?: string,
    ): Promise<RoomResult> => {
      if (webRoom && !question && !stopping && code !== "resumed")
        return { code, roomId: room.id };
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
        `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,source,public_text) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          ...key,
          seq,
          me?.slot ?? (me ? "member" : joining ? "B" : "A"),
          question ? "question" : code,
          question ?? text,
          room.revision,
          webRoom ? "web" : "feishu",
          question ||
          stopping ||
          code === "resumed" ||
          code === "joined" ||
          code === "opened" ||
          code === "status"
            ? input.text
            : text,
        ],
      );
      await tx.query(
        `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid) VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          ...key,
          randomUUID(),
          room.revision,
          seq,
          webRoom
            ? "【" + (me!.slot ?? "member") + " · 网页用户】\n" + input.text
            : text,
          randomUUID(),
        ],
      );
      return { code, roomId: room.id, seq };
    };

    if (!current || joining) {
      if (joining && room.state !== "active") return denied;
      if (joining) {
        // Do not expose a pending answer generated from pre-join context.
        const busy = await tx.query(
          "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
          key,
        );
        if (busy.rowCount) return denied;
      }
      await tx.query(
        "INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from) VALUES($1,$2,$3,$4,$5,$6,$7)",
        [
          ...key,
          senderId,
          sender.epoch,
          joining ? "B" : "A",
          joining ? "member" : "host",
          room.next_seq,
        ],
      );
      return joining
        ? reply("joined", "已加入 B")
        : reply("opened", "已开房 " + room.id.slice(0, 8) + "，你是 A");
    }

    const { rows: agents } = await tx.query(
      `SELECT * FROM room_binding WHERE tenant=$1 AND room=$2 AND state='active' ORDER BY position,alias`,
      key,
    );
    const readiness = async (slot: Slot) => {
      const p = agents.find((p) => p.slot === slot);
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
        `SELECT 1 FROM room_binding WHERE tenant=$1 AND room=$2 AND slot=$3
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
          room.id.slice(0, 8) +
            " A " +
            (await readiness("A")) +
            "，B " +
            (await readiness("B")),
        );
      case "结束":
      case "退出":
      case "暂停": {
        if (command.kind === "结束" && !owner) return denied;
        if (command.kind === "退出") {
          // The previous rotation may point at the departing agent. A plain
          // pause, in contrast, keeps the cursor for the host to resume.
          await tx.query(
            "UPDATE room SET remaining=0,next_slot=NULL,topic_seq=NULL,instruction_seq=NULL WHERE tenant=$1 AND id=$2",
            key,
          );
          await tx.query("INSERT INTO room_audit VALUES($1,$2,$3,'leave',$3)", [
            ...key,
            senderId,
          ]);
          await tx.query(
            "UPDATE room_member SET withdrawn=true,share_history=false,mode=NULL,device=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3",
            [...key, senderId],
          );
        }
        const ended = command.kind === "结束";
        await tx.query(
          "UPDATE room SET state=$3,revision=revision+1 WHERE tenant=$1 AND id=$2",
          [...key, ended ? "ended" : "paused"],
        );
        room.revision++;
        await cancelWork(tx, key);
        return ended ? reply("ended", "已结束") : reply("paused", "已暂停");
      }
      case "继续": {
        if (!owner || room.state !== "paused") return denied;
        if (
          room.remaining &&
          !(await schedule(tx, tenant, room.id, room.next_slot, "relay"))
        )
          return { code: "paused", roomId: room.id };
        await tx.query(
          "UPDATE room SET state='active' WHERE tenant=$1 AND id=$2",
          key,
        );
        return reply("resumed", "已继续");
      }
      case "discussion":
      case "supplement":
      case "question": {
        // Commands can beat the timeout sweep. Under the room lock also
        // recognize pending failure receipts from before the RPC upgrade.
        const {
          rows: [currentJob],
        } = await tx.query(
          `SELECT j.id,j.slot,j.deadline<=clock_timestamp() AS overdue,o.text
           FROM room_job j LEFT JOIN room_outbox o USING(tenant,room,id,revision)
           WHERE j.tenant=$1 AND j.room=$2 AND j.state IN ('pending','claimed')`,
          key,
        );
        let busy = currentJob;
        if (busy?.overdue) {
          await pauseRoom(tx, tenant, room.id, "领取超时，已暂停");
          room.state = "paused";
          room.revision++;
          busy = undefined;
        } else if (
          busy &&
          ["答复已拦截", "已拒绝答复", "答复失败"].includes(busy.text)
        ) {
          await failJob(tx, tenant, room.id, busy.id);
          room.state = "paused";
          busy = undefined;
        }
        const supplement = command.kind === "supplement";
        if (!supplement && room.state !== "active")
          return reply("paused", "已暂停");
        if (
          busy &&
          !supplement &&
          (command.kind === "discussion" || !room.remaining)
        )
          return reply("busy", "正在回答，请稍后再问");
        const slot: Slot =
          command.kind === "question"
            ? command.slot
            : (busy?.slot ?? agents[0]?.slot ?? "A");
        if (command.kind === "discussion" && agents.length < 2)
          return reply(
            "unbound",
            room.managed
              ? "请先选择并绑定至少两个 Agent"
              : "请先加入 B 并绑定双方设备",
          );
        if (command.kind === "question") {
          // Never replace the current turn with a missing or excluded agent.
          // A selected agent going offline during discussion still pauses via
          // schedule(), preserving the requested turn for a later resume.
          const status = await readiness(slot);
          if (status === "未绑定")
            return reply(
              "unbound",
              slot +
                " 未绑定，未派发。" +
                roomSlots(agents) +
                "；例：" +
                ROOM_HINT_EXAMPLE,
            );
          if (!busy && status === "离线") {
            if (!room.managed) return reply("offline", slot + " " + status);
            await pauseRoom(tx, tenant, room.id, "离线或未绑定，已暂停");
            return { code: "paused", roomId: room.id };
          }
        }
        if (busy) {
          await tx.query(
            "UPDATE room SET revision=revision+1 WHERE tenant=$1 AND id=$2",
            key,
          );
          room.revision++;
          await cancelWork(tx, key);
        }
        const idle = supplement && !busy;
        const result = await reply(
          idle ? "recorded" : "queued",
          idle ? "已记录补充" : "已点名 " + slot,
          command.question,
        );
        const starting = command.kind === "discussion";
        const remaining = starting
          ? command.rounds * agents.length
          : room.remaining;
        await tx.query(
          `UPDATE room SET instruction_seq=$3,
           topic_seq=CASE WHEN $4 THEN $3 ELSE topic_seq END,
           remaining=$5,next_slot=coalesce($6,next_slot)
           WHERE tenant=$1 AND id=$2`,
          [
            ...key,
            result.seq,
            starting || (!busy && !supplement),
            remaining,
            idle ? null : slot,
          ],
        );
        // The entry is explicit: a turn left to run (remaining>0) is a relay,
        // an idle single question (remaining=0) only carries its own prompt.
        if (
          !idle &&
          !(await schedule(
            tx,
            tenant,
            room.id,
            slot,
            remaining > 0 ? "relay" : "single",
          ))
        )
          return { ...result, code: "paused" };
        return result;
      }
      case "invalid": {
        const hint = roomHint(input.text);
        return reply(
          "invalid",
          hint
            ? roomHintText(hint, roomSlots(agents))
            : "请写 1–800 字，讨论限 1–3 轮",
        );
      }
      case "help": {
        const hint = roomHint(input.text);
        return reply(
          "help",
          hint
            ? roomHintText(hint, roomSlots(agents))
            : roomHelpText(roomSlots(agents)),
        );
      }
    }
  }

  async cleanup() {
    const due = await this.db.pool.query(
      `SELECT r.id FROM room r WHERE r.tenant=$1 AND r.state<>'ended' AND r.expires>now()
      AND ((r.remaining>0 AND r.state='active' AND EXISTS (
        SELECT 1 FROM room_binding m WHERE m.tenant=r.tenant AND m.room=r.id AND m.state='active' AND m.seen<now()-interval '45 seconds'))
        OR EXISTS (SELECT 1 FROM room_job j WHERE j.tenant=r.tenant AND j.room=r.id AND j.state='claimed' AND j.deadline<=now())
        OR EXISTS (SELECT 1 FROM room_binding m WHERE m.tenant=r.tenant AND m.room=r.id AND m.device IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM duet_device d JOIN record p ON p.tenant=d.tenant AND p.kind='people' AND p.id=d.uid
          WHERE d.tenant=m.tenant AND d.id=m.device AND d.uid=m.uid AND d.epoch=m.epoch
          AND NOT d.revoked AND d.expires>now() AND p.body->>'active'='true' AND (p.body->>'epoch')::int=m.epoch)))
      ORDER BY r.id`,
      [this.db.tenant],
    );
    for (const { id } of due.rows) {
      await this.transaction((tx) => refreshRoom(tx, this.db.tenant, id));
    }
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

// The room row serializes commands, RPCs and delivery. Never wait for this
// lock while holding a device row. Timed-out work cannot be reassigned.
export async function pauseRoom(
  tx: PoolClient,
  tenant: string,
  id: string,
  notice: string,
) {
  const key = [tenant, id];
  const {
    rows: [r],
  } = await tx.query(
    `UPDATE room SET state='paused',revision=revision+1,next_seq=next_seq+1
 WHERE tenant=$1 AND id=$2 AND state<>'ended' RETURNING revision,next_seq-1 AS seq`,
    key,
  );
  if (!r) return;
  await cancelWork(tx, key);
  await tx.query(
    `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,source)
     SELECT tenant,id,$3,'system','paused',$4,revision,'system' FROM room
     WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp()`,
    [...key, r.seq, notice],
  );
  await tx.query(
    `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid)
 SELECT tenant,id,$3,$4,$5,$6,$7 FROM room WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp()`,
    [...key, randomUUID(), r.revision, r.seq, notice, randomUUID()],
  );
}

export async function refreshRoom(tx: PoolClient, tenant: string, id: string) {
  const key = [tenant, id];
  const {
    rows: [room],
  } = await tx.query(
    "SELECT managed,reopen_required,state,revision,remaining,expires<=clock_timestamp() AS expired FROM room WHERE tenant=$1 AND id=$2 AND state<>'ended' FOR UPDATE",
    key,
  );
  if (!room) return;
  await tx.query(
    `SELECT p.id FROM record p JOIN room_member m ON m.tenant=p.tenant AND m.uid=p.id
 WHERE m.tenant=$1 AND m.room=$2 AND p.kind='people' ORDER BY p.id FOR SHARE OF p`,
    key,
  );
  await tx.query(
    "SELECT uid FROM room_member WHERE tenant=$1 AND room=$2 FOR UPDATE",
    key,
  );
  await tx.query(
    `SELECT d.id FROM duet_device d JOIN room_binding m ON m.tenant=d.tenant AND m.device=d.id
 WHERE m.tenant=$1 AND m.room=$2 ORDER BY d.id FOR SHARE OF d`,
    key,
  );
  const lost = await tx.query(
    `UPDATE room_member m SET device=NULL,mode=NULL,consent=false,seen=NULL
 WHERE m.tenant=$1 AND m.room=$2 AND m.device IS NOT NULL AND ($3 OR NOT EXISTS (
 SELECT 1 FROM duet_device d JOIN record p ON p.tenant=d.tenant AND p.kind='people' AND p.id=d.uid
 WHERE d.tenant=m.tenant AND d.id=m.device AND d.uid=m.uid AND d.epoch=m.epoch
 AND NOT d.revoked AND d.expires>clock_timestamp() AND p.body->>'active'='true' AND (p.body->>'epoch')::int=m.epoch))`,
    [...key, room.expired],
  );
  const lostAgents = await tx.query(
    `UPDATE room_agent a SET device=NULL,mode=NULL,consent=false,seen=NULL
     FROM room_member m WHERE a.tenant=$1 AND a.room=$2 AND NOT a.legacy AND a.device IS NOT NULL
     AND m.tenant=a.tenant AND m.room=a.room AND a.uid=m.uid AND ($3 OR NOT EXISTS (
       SELECT 1 FROM duet_device d JOIN record p ON p.tenant=d.tenant AND p.kind='people' AND p.id=d.uid
       WHERE d.tenant=m.tenant AND d.id=a.device AND d.uid=m.uid AND d.epoch=m.epoch
       AND NOT d.revoked AND d.expires>clock_timestamp() AND p.body->>'active'='true' AND (p.body->>'epoch')::int=m.epoch))`,
    [...key, room.expired],
  );
  const overdue = await tx.query(
    "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state='claimed' AND deadline<=clock_timestamp()",
    key,
  );
  const offline =
    room.remaining &&
    room.state === "active" &&
    (
      await tx.query(
        "SELECT 1 FROM room_binding WHERE tenant=$1 AND room=$2 AND state='active' AND seen<clock_timestamp()-interval '45 seconds'",
        key,
      )
    ).rowCount;
  if (
    offline ||
    lost.rowCount ||
    lostAgents.rowCount ||
    overdue.rowCount ||
    (room.expired && room.state === "active")
  ) {
    await pauseRoom(
      tx,
      tenant,
      id,
      overdue.rowCount
        ? "领取超时，已暂停"
        : offline
          ? "离线或未绑定，已暂停"
          : "授权失效，已暂停",
    );
    room.state = "paused";
    room.revision++;
  }
  return room.expired ? undefined : room;
}

async function cancelWork(tx: PoolClient, key: string[]) {
  // Human messages survive interventions. They still need fresh roster verification.
  await tx.query(
    `UPDATE room_outbox o SET revision=r.revision FROM room r,room_event e
     WHERE o.tenant=$1 AND o.room=$2 AND o.state='pending'
     AND r.tenant=o.tenant AND r.id=o.room AND e.tenant=o.tenant AND e.room=o.room
     AND e.seq=o.seq AND e.source='web'`,
    key,
  );

  await tx.query(
    "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
    key,
  );
  await tx.query(
    "UPDATE room_outbox SET state='cancelled',needs_check=attempts>0 WHERE tenant=$1 AND room=$2 AND state='pending' AND NOT EXISTS (SELECT 1 FROM room_event e WHERE e.tenant=$1 AND e.room=$2 AND e.seq=room_outbox.seq AND e.source='web')",
    key,
  );
}

// All callers hold the room row. Only group-confirmed answers advance the cursor.
export async function advance(
  tx: PoolClient,
  tenant: string,
  id: string,
  slot: Slot,
) {
  const { rows } = await tx.query(
    "SELECT slot FROM room_binding WHERE tenant=$1 AND room=$2 AND state='active' ORDER BY position,alias",
    [tenant, id],
  );
  const next =
    rows[(rows.findIndex((a) => a.slot === slot) + 1) % rows.length]?.slot;
  if (!next) return pauseRoom(tx, tenant, id, "离线或未绑定，已暂停");
  const {
    rows: [cursor],
  } = await tx.query(
    `UPDATE room SET remaining=remaining-1,next_slot=$3
     WHERE tenant=$1 AND id=$2 AND remaining>0 AND next_slot=$4 RETURNING remaining`,
    [tenant, id, next, slot],
  );
  if (cursor?.remaining) await schedule(tx, tenant, id, next, "relay");
}

async function schedule(
  tx: PoolClient,
  tenant: string,
  id: string,
  slot: Slot,
  entry: RoomEntry,
) {
  const key = [tenant, id];
  const {
    rows: [room],
  } = await tx.query(
    `SELECT managed,remaining,topic_seq,instruction_seq,
       (SELECT count(*) FROM room_binding WHERE tenant=$1 AND room=$2 AND state='active')::int AS selected,
       (SELECT CASE WHEN bool_and(share_history AND NOT withdrawn) THEN 1 ELSE max(visible_from) END
        FROM room_member WHERE tenant=$1 AND room=$2 AND NOT invited) AS floor_seq,
       (SELECT count(*) FROM room_job WHERE tenant=$1 AND room=$2
        AND scheduled_at>statement_timestamp()-interval '1 minute')>=12 AS limited
     FROM room WHERE tenant=$1 AND id=$2`,
    key,
  );
  const { rows: ready } = await tx.query(
    `SELECT m.* FROM room_binding m
     JOIN duet_device d ON d.tenant=m.tenant AND d.id=m.device AND d.uid=m.uid AND d.epoch=m.epoch
     JOIN record p ON p.tenant=m.tenant AND p.kind='people' AND p.id=m.uid
     WHERE m.tenant=$1 AND m.room=$2 AND m.state='active' AND m.consent AND NOT m.withdrawn
     AND p.body->>'active'='true' AND (p.body->>'epoch')::int=m.epoch
     AND NOT d.revoked AND d.expires>clock_timestamp()
     AND m.seen BETWEEN clock_timestamp()-interval '45 seconds' AND clock_timestamp()
     ORDER BY d.id FOR SHARE OF p,d`,
    key,
  );
  const target = ready.find((m) => m.slot === slot);
  if (
    (room.managed && !agentsEnabled()) ||
    room.limited ||
    !target ||
    (room.remaining &&
      (ready.length !== room.selected ||
        ready.length < 2 ||
        room.topic_seq < room.floor_seq))
  ) {
    await pauseRoom(
      tx,
      tenant,
      id,
      room.limited ? "调度过快，已暂停" : "离线或未绑定，已暂停",
    );
    return false;
  }
  const floorSeq = Number(room.floor_seq ?? 0);
  const events = await tx.query<RoomEvent>(
    `SELECT seq,actor,text,kind FROM room_event
     WHERE tenant=$1 AND room=$2 AND seq >= $3 AND kind IN ('question','answer')
     ORDER BY seq DESC`,
    [...key, floorSeq],
  );
  const material = roomMaterial(events.rows, entry, {
    slot,
    topicSeq: room.topic_seq,
    instructionSeq: room.instruction_seq,
    floorSeq,
  });
  // Missing public prompt, hidden instruction or floor violation: never fall
  // back to stale material or dispatch a job without the current question.
  if (!material.some((e) => e.seq === room.instruction_seq)) {
    await pauseRoom(tx, tenant, id, "缺少公开原题，已暂停");
    return false;
  }
  await tx.query(
    `INSERT INTO room_job(tenant,room,id,revision,slot,events,device,agent_id,role_text,legacy)
     SELECT tenant,id,$3,revision,$4,$5,$6,$7,$8,$9 FROM room WHERE tenant=$1 AND id=$2`,
    [
      ...key,
      randomUUID(),
      slot,
      JSON.stringify(material),
      target.device,
      target.agent_id,
      target.role_text,
      target.legacy,
    ],
  );
  return true;
}

// Release room_busy while leaving the fixed failure receipt deliverable.
// The existing revision permits exact result retries until invalidation.
export async function failJob(
  tx: PoolClient,
  tenant: string,
  id: string,
  job: string,
) {
  await tx.query(
    "UPDATE room_job SET state='failed' WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, id, job],
  );
  await tx.query("UPDATE room SET state='paused' WHERE tenant=$1 AND id=$2", [
    tenant,
    id,
  ]);
}
