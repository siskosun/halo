import {
  agentsEnabled,
  validateAgentTurnTarget,
  validateAgentTargets,
  type Availability,
  type ProfileOwnership,
  type RoomRoster,
  type RoomTargetGapReason,
} from "../domain/room-agents.ts";
import { loadBindingStates } from "./room-profiles.ts";
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { Store } from "./store.ts";
import {
  collabRequest,
  collabResult,
  controlRequest,
  retryFor,
  type CollabAlias,
  type CollabMode,
  type CollabRequest,
  type CollabResult,
  type ResultCode,
  type TurnSees,
} from "../contracts/room-collab.ts";
import {
  agentAnswerEventText,
  buildTurnInput,
  collabNotices,
  parseHumanAnswerText,
  planTurns,
  publicEventAccepted,
  requestDigest,
  snapshotOf,
  terminalReasonForMode,
  validateSource,
  type CollabSnapshot,
  type SourceGapReason,
  type TargetGap,
  type TargetGapReason,
  type TurnEvent,
} from "../domain/room-request.ts";
import { commitPublicEvent, topicsEnabled } from "./room-topics.ts";
import {
  effectiveRequirements,
  type RequirementEvent,
} from "../domain/room-controls.ts";
import {
  submitControlTx,
  type CollabControlInput,
  type CollabControlOutcome,
} from "./room-controls.ts";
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
        await syncCollabOnStop(tx, tenant, room.id, command.kind);
        return ended ? reply("ended", "已结束") : reply("paused", "已暂停");
      }
      case "继续": {
        if (!owner || room.state !== "paused") return denied;
        if (collabSchedulingEnabled()) {
          const resumed = await resumeCollabTx(tx, tenant, room.id);
          if (resumed.status === "resumed") return reply("resumed", "已继续");
          if (resumed.status === "paused")
            return { code: "paused", roomId: room.id };
        }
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
        // A collab request owns the room's dispatch slot while active: legacy
        // asks must not cancel its in-flight job. Rooms without collab rows
        // keep the old branch byte for byte.
        if (
          collabSchedulingEnabled() &&
          command.kind !== "supplement" &&
          (
            await tx.query(
              "SELECT 1 FROM room_request WHERE tenant=$1 AND room=$2 AND state IN ('active','paused') LIMIT 1",
              [tenant, room.id],
            )
          ).rowCount
        )
          return reply("busy", "正在回答，请稍后再问");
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
      `SELECT chat_id FROM room WHERE tenant=$1 AND chat_id IS NOT NULL AND expires<=statement_timestamp()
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
    // B11 (#159): expired web-origin rooms have no chat id, so they are
    // retired independently of the group bridge: serialize on the web room
    // key and delete the row; members, events, jobs, outbox, topics, requests,
    // invitations, controls and reports cascade. Ended rooms stay until their
    // expiry. A linked room (origin='feishu') is expired by its chat above.
    const web = await this.db.pool.query<{ id: string }>(
      `SELECT id FROM room WHERE tenant=$1 AND origin='web' AND expires<=statement_timestamp()`,
      [this.db.tenant],
    );
    for (const { id } of web.rows) {
      await this.transaction(async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
          [this.db.tenant, "web:" + id],
        );
        await tx.query(
          "DELETE FROM room WHERE tenant=$1 AND id=$2 AND origin='web' AND expires<=statement_timestamp()",
          [this.db.tenant, id],
        );
      });
    }
  }

  // ----- B02 (#153): transaction wrappers around the shared collab service.
  // The service functions themselves run inside a caller transaction that
  // already holds the chat advisory lock and the room row lock; these wrappers
  // only acquire the same locks in the same order for standalone callers.
  async submitCollab(input: {
    request: unknown;
    actorUid: string;
    actorEpoch: number;
    source: "web" | "feishu";
    roster?: string[];
  }): Promise<CollabSubmitOutcome> {
    if (!collabSchedulingEnabled()) return { code: "denied", result: null };
    const parsed = collabRequest.safeParse(input.request);
    if (!parsed.success) return { code: "invalid", result: null };
    return this.transaction(async (tx) => {
      const {
        rows: [found],
      } = await tx.query<{ chat_id: string }>(
        "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
        [this.db.tenant, parsed.data.roomId],
      );
      if (!found) return { code: "denied" as const, result: null };
      await this.lockChat(tx, found.chat_id);
      return submitCollabTx(tx, this.db.tenant, input);
    });
  }

  async deliverHumanAnswer(input: {
    roomId: string;
    uid: string;
    text: string;
    requestUid?: string;
    turnIndex?: number;
    source?: "web" | "feishu";
  }): Promise<CollabHumanOutcome> {
    if (!collabSchedulingEnabled()) return { code: "denied" };
    return this.transaction(async (tx) => {
      const {
        rows: [found],
      } = await tx.query<{ chat_id: string }>(
        "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
        [this.db.tenant, input.roomId],
      );
      if (!found) return { code: "denied" as const };
      await this.lockChat(tx, found.chat_id);
      return deliverHumanAnswerTx(tx, this.db.tenant, input.roomId, input);
    });
  }

  async declineHumanTurn(input: {
    roomId: string;
    uid: string;
    requestUid?: string;
    turnIndex?: number;
  }): Promise<CollabDeclineOutcome> {
    if (!collabSchedulingEnabled()) return { code: "denied" };
    return this.transaction(async (tx) => {
      const {
        rows: [found],
      } = await tx.query<{ chat_id: string }>(
        "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
        [this.db.tenant, input.roomId],
      );
      if (!found) return { code: "denied" as const };
      await this.lockChat(tx, found.chat_id);
      return declineHumanTurnTx(tx, this.db.tenant, input.roomId, input);
    });
  }

  // CTRL (#149): standalone control entry with the same chat-lock + room-lock
  // order as submitCollab. BridgeQueue.web calls submitControlTx inside its own
  // transaction and already holds those locks.
  async submitControl(
    input: CollabControlInput,
  ): Promise<CollabControlOutcome> {
    if (!collabSchedulingEnabled()) return { code: "denied", result: null };
    const parsed = controlRequest.safeParse(input.control);
    if (!parsed.success) return { code: "invalid", result: null };
    return this.transaction(async (tx) => {
      const {
        rows: [found],
      } = await tx.query<{ chat_id: string }>(
        "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
        [this.db.tenant, parsed.data.roomId],
      );
      if (!found) return { code: "denied" as const, result: null };
      await this.lockChat(tx, found.chat_id);
      return submitControlTx(tx, this.db.tenant, input);
    });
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
  // B11 (#159): a web-origin room never produces a group delivery. Its fixed
  // notice is confirmed for web delivery in this same transaction (channel
  // 'web', state 'delivered', remote_id NULL); no Feishu receipt is invented
  // and BridgeQueue.next(chat) only reads channel='feishu' rows of a chat. A
  // group room keeps its pending feishu row byte for byte.
  await tx.query(
    `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel,state,remote_id)
 SELECT tenant,id,$3,$4,$5,$6,$7,'status',
   CASE WHEN origin='web' THEN 'web' ELSE 'feishu' END,
   CASE WHEN origin='web' THEN 'delivered' ELSE 'pending' END,
   NULL
 FROM room WHERE tenant=$1 AND id=$2 AND expires>clock_timestamp()`,
    [...key, randomUUID(), r.revision, r.seq, notice, randomUUID()],
  );
  await pauseCollabOnRoomPause(tx, tenant, id);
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
  const failed = await tx.query<{
    request: string | null;
    turn: number | null;
  }>(
    "UPDATE room_job SET state='failed' WHERE tenant=$1 AND room=$2 AND id=$3 RETURNING request::text AS request,turn",
    [tenant, id, job],
  );
  await tx.query("UPDATE room SET state='paused' WHERE tenant=$1 AND id=$2", [
    tenant,
    id,
  ]);
  // Collab failure receipts keep the fixed notice, mark the turn failed, pause
  // the request and never advance the cursor or substitute another target.
  const row = failed.rows[0];
  if (row?.request && row.turn !== null && collabSchedulingEnabled()) {
    await tx.query(
      `UPDATE room_request_turn SET state='failed', updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4
         AND state IN ('pending','scheduled','submitted','awaiting_human')`,
      [tenant, id, row.request, row.turn],
    );
    await tx.query(
      `UPDATE room_request SET state='paused', pause_reason='agent_failed', updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND id=$3 AND state='active'`,
      [tenant, id, row.request],
    );
  }
}

// ===== B02 (#153): unified collab scheduling service =====

// Same switch intersection as B01 topics: WB_ROOM_COLLAB_V1 must be strictly
// "true", WB_ROOM_ENABLED strictly "true" and agentsV2 not disabled. When off,
// every entry returns before touching room_request* / room_job.request/turn /
// room_event.agent_id, so legacy behavior stays byte for byte.
export function collabSchedulingEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return topicsEnabled(env);
}

export type CollabRoom = {
  id: string;
  chat_id: string;
  owner: string;
  state: string;
  revision: number;
  managed: boolean;
  reopen_required: boolean;
  members_snapshot: string[];
  next_seq: number;
  remaining: number;
  next_slot: string | null;
  topic_seq: number | null;
  instruction_seq: number | null;
  expires: Date;
  live: boolean;
};

type CollabRequestRow = {
  id: string;
  tenant: string;
  room: string;
  topic_id: string;
  request_id: string;
  requester_uid: string;
  digest: string;
  mode: CollabMode;
  rounds: number;
  snapshot: CollabSnapshot;
  state: string;
  next_turn: number;
  total_turns: number;
  terminal: string | null;
  pause_reason: string | null;
  result: CollabResult | null;
};

type CollabTurnRow = {
  turn_index: number;
  round: number;
  uid: string;
  agent_id: string | null;
  sees: TurnSees;
  state: string;
  job_id: string | null;
  seq: number | null;
  previous_seq: number | null;
};

export type CollabGap = {
  index: number;
  uid: string;
  agentId?: string;
  reason: TargetGapReason | SourceGapReason | RoomTargetGapReason;
};

export type CollabSubmitOutcome = {
  code: ResultCode;
  result: CollabResult | null;
  gaps?: (TargetGap | CollabGap)[];
  occupant?: { topicId: string; requestId: string };
  paused?: boolean;
  notice?: string;
};

export type CollabHumanOutcome =
  | {
      code: "ok" | "replayed";
      seq: number;
      requestUid: string;
      turnIndex: number;
      revision: number;
    }
  | { code: "invalid" | "denied" | "closed" | "expired" | "conflict" };

export type CollabDeclineOutcome = {
  code: "ok" | "replayed" | "denied" | "closed" | "expired";
  notice?: string;
  revision?: number;
};

export type CollabResumeOutcome = {
  status: "none" | "resumed" | "paused";
  notice?: string;
};

export function collabPauseNotice(reason: string | null | undefined): string {
  switch (reason) {
    case "rate_limited":
      return "调度过快，已暂停";
    case "authorization_lost":
    case "requester_unavailable":
    case "profile_mismatch":
      return "授权失效，已暂停";
    case "agent_not_in_topic":
      return "已暂停";
    case "agent_rechecking":
    case "target_offline":
    case "target_unavailable":
    case "agent_not_bound":
    case "agent_legacy":
    case "agent_inactive":
    case "agent_no_consent":
    case "agent_not_owned":
    case "device_invalid":
    case "device_revoked":
    case "device_epoch":
      return "离线或未绑定，已暂停";
    case "previous_not_delivered":
    case "declined":
      return collabNotices.previous_not_delivered;
    case "submitted_pending":
      return collabNotices.submitted_pending;
    default:
      return "已暂停";
  }
}

export function collabResultOf(
  requestId: string,
  roomId: string,
  topicId: string,
  revision: number,
  code: ResultCode,
  extra: { seq?: number; outcome?: string } = {},
): CollabResult {
  const candidate: Record<string, unknown> = {
    requestId,
    roomId,
    topicId,
    code,
    revision,
    retry: retryFor(code),
  };
  if (extra.seq !== undefined) candidate.seq = extra.seq;
  if (extra.outcome !== undefined) candidate.outcome = extra.outcome;
  const parsed = collabResult.safeParse(candidate);
  if (!parsed.success)
    throw new Error(
      "invalid collab result: " + JSON.stringify(parsed.error.issues),
    );
  return parsed.data;
}

export async function collabRevision(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  fallback: number,
): Promise<number> {
  const {
    rows: [row],
  } = await tx.query<{ revision: number }>(
    "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
    [tenant, roomId],
  );
  return row?.revision ?? fallback;
}

export async function collabDirectoryFresh(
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

// Builds the pure roster snapshot (directory person state, membership, agent
// bindings, device state and the B03 profile / availability / topic facts)
// used by validateAgentTarget(s) and validateAgentTurnTarget.
export async function loadCollabRoster(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<RoomRoster> {
  const { rows: members } = await tx.query<{
    uid: string;
    epoch: number;
    role: string;
    withdrawn: boolean;
    invited: boolean;
    person_active: boolean | null;
    person_epoch: number | null;
  }>(
    `SELECT m.uid,m.epoch,m.role,m.withdrawn,m.invited,
            coalesce(p.body->>'active'='true',false) AS person_active,
            (p.body->>'epoch')::int AS person_epoch
     FROM room_member m
     LEFT JOIN record p ON p.tenant=m.tenant AND p.kind='people' AND p.id=m.uid
     WHERE m.tenant=$1 AND m.room=$2 ORDER BY m.uid`,
    [tenant, roomId],
  );
  const states = await loadBindingStates(tx, tenant, roomId, {
    scope: "all",
  });
  return {
    members: members.map((m) => {
      const active = m.person_active === true;
      const epochMatched =
        Number.isInteger(m.person_epoch) && m.person_epoch === m.epoch;
      const roleOk = m.role === "host" || m.role === "member";
      return {
        uid: m.uid,
        role: m.role,
        withdrawn: m.withdrawn,
        invited: m.invited,
        active,
        epochMatched,
        authorized:
          active && epochMatched && !m.withdrawn && !m.invited && roleOk,
      };
    }),
    agents: states.map((state) => ({
      agentId: state.agentId,
      uid: state.uid,
      state: state.state,
      legacy: state.legacy,
      consent: state.consent,
      device:
        state.device === null
          ? null
          : {
              present: state.devicePresent,
              revoked: state.deviceRevoked,
              expired: !state.deviceLive,
              epochMatched: state.deviceEpochOk,
            },
      availability: state.availability as Availability,
      topics: state.topics.map((item) => item.topicId),
      profile: state.profile as ProfileOwnership,
    })),
  };
}

// Roster consistency: the member snapshot must equal the directory roster
// when the caller supplied one, and every active member must have an active
// directory person with a matching epoch.
export async function collabRosterSynced(
  tx: PoolClient,
  tenant: string,
  room: CollabRoom,
  roster: string[] | undefined,
): Promise<boolean> {
  if (
    roster !== undefined &&
    JSON.stringify([...new Set(roster)].sort()) !==
      JSON.stringify([...room.members_snapshot].sort())
  )
    return false;
  const { rowCount } = await tx.query(
    `SELECT 1 FROM room_member m
     LEFT JOIN record p ON p.tenant=m.tenant AND p.kind='people' AND p.id=m.uid
     WHERE m.tenant=$1 AND m.room=$2 AND NOT m.withdrawn
       AND (p.id IS NULL OR p.body->>'active' IS DISTINCT FROM 'true'
            OR (p.body->>'epoch')::int IS DISTINCT FROM m.epoch)
     LIMIT 1`,
    [tenant, room.id],
  );
  return !rowCount;
}

export async function collabActor(
  tx: PoolClient,
  tenant: string,
  room: CollabRoom,
  uid: string,
  epoch: number,
): Promise<{ ok: boolean; slot: string | null; visibleFrom: number }> {
  const {
    rows: [me],
  } = await tx.query<{
    slot: string | null;
    role: string;
    epoch: number;
    withdrawn: boolean;
    invited: boolean;
    visible_from: number;
    person_active: boolean;
    person_epoch: number | null;
  }>(
    `SELECT m.slot,m.role,m.epoch,m.withdrawn,m.invited,m.visible_from,
            coalesce(p.body->>'active'='true',false) AS person_active,
            (p.body->>'epoch')::int AS person_epoch
     FROM room_member m
     LEFT JOIN record p ON p.tenant=m.tenant AND p.kind='people' AND p.id=m.uid
     WHERE m.tenant=$1 AND m.room=$2 AND m.uid=$3 FOR SHARE OF m`,
    [tenant, room.id, uid],
  );
  const ok =
    me !== undefined &&
    !me.withdrawn &&
    !me.invited &&
    (me.role === "host" || me.role === "member") &&
    me.epoch === epoch &&
    me.person_active === true &&
    me.person_epoch === me.epoch;
  return {
    ok,
    slot: me?.slot ?? null,
    visibleFrom: me?.visible_from ?? 1,
  };
}

async function pauseCollabRequestTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  req: CollabRequestRow,
  reason: string,
  notice?: string,
  publicNotice?: string,
): Promise<void> {
  await tx.query(
    `UPDATE room_request SET state='paused', pause_reason=$4, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND state='active'`,
    [tenant, roomId, req.id, reason],
  );
  if (notice) await pauseRoom(tx, tenant, roomId, notice);
  if (publicNotice) {
    const revision = await collabRevision(tx, tenant, roomId, 1);
    await commitPublicEvent(tx, {
      tenant,
      room: roomId,
      topicId: req.topic_id,
      actor: "system",
      kind: "notice",
      text: publicNotice,
      revision,
    });
  }
}

// Room pause hook: an active collab request follows the room into paused and
// its scheduled turn returns to pending so a later resume redispatches the
// same cursor turn with a new jobId (the cursor never moves here).
async function pauseCollabOnRoomPause(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<void> {
  if (!collabSchedulingEnabled()) return;
  const paused = await tx.query<{ id: string }>(
    `UPDATE room_request SET state='paused', pause_reason=coalesce(pause_reason,'room_paused'), updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND state='active' RETURNING id`,
    [tenant, roomId],
  );
  if (!paused.rowCount) return;
  await tx.query(
    `UPDATE room_request_turn SET state='pending', job_id=NULL, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND state='scheduled' AND request = ANY($3::uuid[])`,
    [tenant, roomId, paused.rows.map((row) => row.id)],
  );
}

// Legacy "暂停/结束/退出" receipts: pause keeps the cursor for resume, end and
// exit cancel unfinished turns without touching delivered public answers.
async function syncCollabOnStop(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  kind: "结束" | "退出" | "暂停",
): Promise<void> {
  if (!collabSchedulingEnabled()) return;
  if (kind === "暂停") {
    const paused = await tx.query<{ id: string }>(
      `UPDATE room_request SET state='paused', pause_reason=coalesce(pause_reason,'room_paused'), updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND state='active' RETURNING id`,
      [tenant, roomId],
    );
    if (!paused.rowCount) return;
    await tx.query(
      `UPDATE room_request_turn SET state='pending', job_id=NULL, updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND state='scheduled' AND request = ANY($3::uuid[])`,
      [tenant, roomId, paused.rows.map((row) => row.id)],
    );
    return;
  }
  await tx.query(
    `UPDATE room_request_turn SET state='cancelled', updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND state NOT IN ('delivered','declined','failed','submitted','cancelled')
       AND request IN (SELECT id FROM room_request WHERE tenant=$1 AND room=$2 AND state IN ('draft','active','paused'))`,
    [tenant, roomId],
  );
  await tx.query(
    `UPDATE room_request SET state='cancelled', pause_reason=$3, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND state IN ('draft','active','paused')`,
    [tenant, roomId, kind === "结束" ? "room_ended" : "room_exit"],
  );
}

// Promotes the earliest draft request once the room is free: writes its single
// public question event and records the seq on the original result.
export async function promoteDraftTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<boolean> {
  if (!collabSchedulingEnabled()) return false;
  for (let attempt = 0; attempt < 8; attempt++) {
    const {
      rows: [room],
    } = await tx.query<CollabRoom>(
      `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
      [tenant, roomId],
    );
    if (!room || room.state !== "active" || room.reopen_required || !room.live)
      return false;
    const busy = await tx.query(
      "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed') LIMIT 1",
      [tenant, roomId],
    );
    if (busy.rowCount) return false;
    const active = await tx.query(
      "SELECT 1 FROM room_request WHERE tenant=$1 AND room=$2 AND state='active' LIMIT 1",
      [tenant, roomId],
    );
    if (active.rowCount) return false;
    const {
      rows: [draft],
    } = await tx.query<CollabRequestRow>(
      `SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND state='draft' ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
      [tenant, roomId],
    );
    if (!draft) return false;
    const {
      rows: [me],
    } = await tx.query<{
      slot: string | null;
      role: string;
      withdrawn: boolean;
      invited: boolean;
      epoch: number;
      person_active: boolean;
      person_epoch: number | null;
    }>(
      `SELECT m.slot,m.role,m.withdrawn,m.invited,m.epoch,
              coalesce(p.body->>'active'='true',false) AS person_active,
              (p.body->>'epoch')::int AS person_epoch
       FROM room_member m
       LEFT JOIN record p ON p.tenant=m.tenant AND p.kind='people' AND p.id=m.uid
       WHERE m.tenant=$1 AND m.room=$2 AND m.uid=$3`,
      [tenant, roomId, draft.requester_uid],
    );
    const valid =
      me &&
      !me.withdrawn &&
      !me.invited &&
      (me.role === "host" || me.role === "member") &&
      me.person_active === true &&
      me.person_epoch === me.epoch;
    if (!valid) {
      await tx.query(
        `UPDATE room_request SET state='cancelled', pause_reason='requester_unavailable', updated_at=clock_timestamp()
         WHERE tenant=$1 AND room=$2 AND id=$3`,
        [tenant, roomId, draft.id],
      );
      continue;
    }
    const event = await commitPublicEvent(tx, {
      tenant,
      room: roomId,
      topicId: draft.topic_id,
      authorUid: draft.requester_uid,
      actor: me.slot ?? "member",
      kind: "question",
      text: draft.snapshot.question,
      revision: room.revision,
    });
    await tx.query(
      `UPDATE room_request SET state='active', pause_reason=NULL,
         result=coalesce(result,'{}'::jsonb)||jsonb_build_object('seq',$4::int,'revision',$5::int),
         updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND id=$3`,
      [tenant, roomId, draft.id, event.seq, room.revision],
    );
    // B06 (#155): a promoted draft backfills the todo's publicSeq.
    await tx.query(
      `UPDATE room_invitation SET public_seq=$4, updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND request=$3 AND public_seq IS NULL`,
      [tenant, roomId, draft.id, event.seq],
    );
    return true;
  }
  return false;
}

async function activeCollabRequest(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<CollabRequestRow | undefined> {
  const {
    rows: [row],
  } = await tx.query<CollabRequestRow>(
    `SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND state='active' ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
    [tenant, roomId],
  );
  return row;
}

// The single dispatcher shared by web, group and worker paths. Caller holds
// the chat advisory lock and the room row lock in the same transaction.
export async function scheduleCollabTurnTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<boolean> {
  if (!collabSchedulingEnabled()) return false;
  const {
    rows: [initial],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  if (
    !initial ||
    initial.state !== "active" ||
    initial.reopen_required ||
    !initial.live
  )
    return false;
  let req = await activeCollabRequest(tx, tenant, roomId);
  if (!req) {
    if (!(await promoteDraftTx(tx, tenant, roomId))) return false;
    req = await activeCollabRequest(tx, tenant, roomId);
    if (!req) return false;
  }
  const {
    rows: [room],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  if (!room || room.state !== "active" || !room.live) return false;
  const busy = await tx.query(
    "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed') LIMIT 1",
    [tenant, roomId],
  );
  if (busy.rowCount) return false;
  const {
    rows: [turn],
  } = await tx.query<CollabTurnRow>(
    `SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 FOR UPDATE`,
    [tenant, roomId, req.id, req.next_turn],
  );
  if (!turn) return false;
  // B06 (#155): a cursor turn declined or withdrawn by its owner before it was
  // dispatched pauses the request deterministically (same fixed notice as an
  // in-place decline) instead of stalling silently; nobody is substituted and
  // the cursor does not move.
  if (turn.state === "declined" || turn.state === "cancelled") {
    if (req.state !== "active") return false;
    const chain = req.mode === "chain";
    await pauseCollabRequestTx(
      tx,
      tenant,
      roomId,
      req,
      chain ? "previous_not_delivered" : "declined",
      "已暂停",
      chain ? collabNotices.previous_not_delivered : undefined,
    );
    return false;
  }
  if (turn.state !== "pending") return false;
  const {
    rows: [rate],
  } = await tx.query<{ count: number }>(
    `SELECT count(*)::int AS count FROM room_job WHERE tenant=$1 AND room=$2 AND scheduled_at>statement_timestamp()-interval '1 minute'`,
    [tenant, roomId],
  );
  if (rate.count >= 12) {
    await pauseCollabRequestTx(
      tx,
      tenant,
      roomId,
      req,
      "rate_limited",
      "调度过快，已暂停",
    );
    return false;
  }
  const roster = await loadCollabRoster(tx, tenant, roomId);
  const gap = validateAgentTurnTarget(
    roster,
    turn.agent_id === null
      ? { uid: turn.uid }
      : { uid: turn.uid, agentId: turn.agent_id },
    req.next_turn,
    req.topic_id,
  );
  if (gap) {
    const memberReasons: string[] = [
      "not_member",
      "invited",
      "withdrawn",
      "observer",
      "inactive",
      "unauthorized",
    ];
    const memberGap = memberReasons.includes(gap.reason);
    await pauseCollabRequestTx(
      tx,
      tenant,
      roomId,
      req,
      gap.reason,
      memberGap || gap.reason === "profile_mismatch"
        ? "授权失效，已暂停"
        : gap.reason === "agent_not_in_topic"
          ? "已暂停"
          : "离线或未绑定，已暂停",
    );
    return false;
  }
  let agent:
    | {
        agent_id: string;
        alias: string;
        device: string;
        role_text: string;
        online: boolean;
      }
    | undefined;
  if (turn.agent_id !== null) {
    const {
      rows: [found],
    } = await tx.query<{
      agent_id: string;
      alias: string;
      device: string | null;
      role_text: string;
      online: boolean;
    }>(
      `SELECT a.agent_id::text AS agent_id,a.alias,a.device,a.role_text,
              (a.seen BETWEEN clock_timestamp()-interval '45 seconds' AND clock_timestamp()) AS online
       FROM room_agent a WHERE a.tenant=$1 AND a.room=$2 AND a.agent_id=$3 FOR SHARE`,
      [tenant, roomId, turn.agent_id],
    );
    if (!found || !found.device) {
      await pauseCollabRequestTx(
        tx,
        tenant,
        roomId,
        req,
        "target_unavailable",
        "离线或未绑定，已暂停",
      );
      return false;
    }
    if (!found.online) {
      await pauseCollabRequestTx(
        tx,
        tenant,
        roomId,
        req,
        "target_offline",
        "离线或未绑定，已暂停",
      );
      return false;
    }
    agent = {
      agent_id: found.agent_id,
      alias: found.alias,
      device: found.device,
      role_text: found.role_text,
      online: found.online,
    };
  } else {
    // Human target: no job, the turn waits for the member's own final answer.
    const updated = await tx.query(
      `UPDATE room_request_turn SET state='awaiting_human', updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 AND state='pending'`,
      [tenant, roomId, req.id, turn.turn_index],
    );
    return updated.rowCount === 1;
  }
  const questionSeq = Number((req.result as { seq?: number } | null)?.seq ?? 0);
  let questionEvent: TurnEvent | undefined;
  if (questionSeq >= 1) {
    const {
      rows: [question],
    } = await tx.query<TurnEvent>(
      `SELECT seq,actor,coalesce(public_text,text) AS text FROM room_event
       WHERE tenant=$1 AND room=$2 AND seq=$3 AND topic_id=$4 AND kind='question'`,
      [tenant, roomId, questionSeq, req.topic_id],
    );
    if (question) questionEvent = question;
  }
  if (!questionEvent) {
    await pauseCollabRequestTx(
      tx,
      tenant,
      roomId,
      req,
      "missing_question",
      "已暂停",
    );
    return false;
  }
  let previous: TurnEvent | undefined;
  if (turn.sees === "previous_delivered") {
    const {
      rows: [prev],
    } = await tx.query<CollabTurnRow>(
      `SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4`,
      [tenant, roomId, req.id, turn.turn_index - 1],
    );
    if (prev && prev.state === "delivered" && prev.seq !== null) {
      const {
        rows: [event],
      } = await tx.query<TurnEvent>(
        `SELECT e.seq,e.actor,coalesce(e.public_text,e.text) AS text
         FROM room_event e
         LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
         WHERE e.tenant=$1 AND e.room=$2 AND e.seq=$3 AND e.topic_id=$4
           AND coalesce(o.state,'delivered')='delivered'
           AND NOT coalesce(o.needs_check,false)`,
        [tenant, roomId, prev.seq, req.topic_id],
      );
      if (event) previous = event;
    }
    if (!previous) {
      await pauseCollabRequestTx(
        tx,
        tenant,
        roomId,
        req,
        "previous_not_delivered",
        "已暂停",
        collabNotices.previous_not_delivered,
      );
      return false;
    }
  }
  let context: TurnEvent[] | undefined;
  if (req.mode === "discuss") {
    const {
      rows: [targetMember],
    } = await tx.query<{ visible_from: number }>(
      "SELECT visible_from FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3",
      [tenant, roomId, turn.uid],
    );
    const floor = targetMember?.visible_from ?? 1;
    const { rows } = await tx.query<TurnEvent>(
      `SELECT e.seq,e.actor,coalesce(e.public_text,e.text) AS text
       FROM room_event e
       LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
       WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 AND e.seq>=$4
         AND e.kind IN ('question','answer')
         AND coalesce(o.state,'delivered')='delivered'
         AND NOT coalesce(o.needs_check,false)
       ORDER BY e.seq DESC LIMIT 40`,
      [tenant, roomId, req.topic_id, floor],
    );
    context = rows;
  }
  // CTRL (#149): delivered append/replace requirements of this topic take
  // effect from the next generation. Only requirements the target member can
  // see (seq >= own visible_from) that are publicly delivered (no pending or
  // uncertain outbox) are handed over, oldest first; a requirement superseded
  // by a delivered replace is kept in the timeline but not re-injected.
  const {
    rows: [targetFloor],
  } = await tx.query<{ visible_from: number }>(
    "SELECT visible_from FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3",
    [tenant, roomId, turn.uid],
  );
  const requirementFloor = targetFloor?.visible_from ?? 1;
  const { rows: requirementRows } = await tx.query<
    RequirementEvent & { seq: number; actor: string; text: string }
  >(
    `SELECT e.seq,e.actor,e.kind,coalesce(e.public_text,e.text) AS text,
            CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery,
            c.source_seq AS "sourceSeq"
     FROM room_event e
     LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
     LEFT JOIN room_control c ON c.tenant=e.tenant AND c.room=e.room AND c.topic_id=e.topic_id
       AND c.action='replace' AND (c.result->>'seq') IS NOT NULL AND (c.result->>'seq')::int=e.seq
     WHERE e.tenant=$1 AND e.room=$2 AND e.topic_id=$3 AND e.kind IN ('append','replace')
       AND e.seq >= $4
     ORDER BY e.seq ASC LIMIT 40`,
    [tenant, roomId, req.topic_id, requirementFloor],
  );
  const requirements: TurnEvent[] = effectiveRequirements(
    requirementRows,
    requirementFloor,
  )
    .slice(0, 8)
    .map((row) => ({ seq: row.seq, actor: row.actor, text: row.text }));
  const {
    rows: [requester],
  } = await tx.query<{ slot: string | null }>(
    "SELECT slot FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3",
    [tenant, roomId, req.requester_uid],
  );
  const material = req.snapshot.material
    ? {
        text: req.snapshot.material.text,
        actor: requester?.slot ?? "member",
      }
    : undefined;
  const events = buildTurnInput({
    mode: req.mode,
    sees: turn.sees,
    question: questionEvent,
    ...(material ? { material } : {}),
    ...(previous ? { previous } : {}),
    ...(context ? { context } : {}),
    ...(requirements.length ? { requirements } : {}),
  });
  if (!events) {
    await pauseCollabRequestTx(
      tx,
      tenant,
      roomId,
      req,
      "previous_not_delivered",
      "已暂停",
      collabNotices.previous_not_delivered,
    );
    return false;
  }
  const jobId = randomUUID();
  const inserted = await tx.query(
    `INSERT INTO room_job(tenant,room,id,revision,slot,events,device,agent_id,role_text,legacy,request,turn)
     SELECT tenant,id,$3,revision,$4,$5,$6,$7,$8,$9,$10,$11 FROM room WHERE tenant=$1 AND id=$2
     ON CONFLICT DO NOTHING`,
    [
      tenant,
      roomId,
      jobId,
      agent.alias,
      JSON.stringify(events),
      agent.device,
      agent.agent_id,
      agent.role_text,
      false,
      req.id,
      turn.turn_index,
    ],
  );
  if (inserted.rowCount !== 1) return false;
  await tx.query(
    `UPDATE room_request_turn SET state='scheduled', job_id=$5::uuid, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 AND state='pending'`,
    [tenant, roomId, req.id, turn.turn_index, jobId],
  );
  return true;
}

// Marks the turn delivered exactly once, moves next_turn once, and either
// dispatches the next turn or completes the request (then promotes a draft).
async function finishCollabTurnTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  room: CollabRoom,
  req: CollabRequestRow,
  turn: CollabTurnRow,
  seq: number,
): Promise<void> {
  const {
    rows: [prev],
  } = await tx.query<{ seq: number | null }>(
    "SELECT seq FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4",
    [tenant, roomId, req.id, turn.turn_index - 1],
  );
  const updated = await tx.query(
    `UPDATE room_request_turn SET state='delivered', seq=$5, previous_seq=$6, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4
       AND state IN ('scheduled','submitted','awaiting_human')`,
    [tenant, roomId, req.id, turn.turn_index, seq, prev?.seq ?? null],
  );
  if (updated.rowCount !== 1)
    throw new Error("collab turn already finalized or not deliverable");
  const next = turn.turn_index + 1;
  // CTRL (#149): a submitted answer may be confirmed while a collab control
  // keeps the request paused. The cursor still moves exactly once; the next
  // turn is only dispatched when the room is active again (schedule returns
  // false while paused).
  const cursor = await tx.query(
    `UPDATE room_request SET next_turn=$4, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND next_turn=$5 AND state IN ('active','paused')`,
    [tenant, roomId, req.id, next, turn.turn_index],
  );
  if (cursor.rowCount !== 1)
    throw new Error("collab cursor moved concurrently");
  if (next > req.total_turns) {
    const terminal = terminalReasonForMode(req.mode);
    await tx.query(
      `UPDATE room_request SET state='completed', terminal=$4, pause_reason=NULL,
         result=coalesce(result,'{}'::jsonb)||jsonb_build_object('outcome',$4::text,'revision',$5::int),
         updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND id=$3`,
      [tenant, roomId, req.id, terminal, room.revision],
    );
  }
  // B06 (#155): settle this turn owner's private invitation once no open turn
  // of theirs remains on this request. Delivery is the single finish point for
  // human answers, agent answers and bridge receipts alike.
  await tx.query(
    `UPDATE room_invitation i SET state='done', revision=$5, updated_at=clock_timestamp()
     WHERE i.tenant=$1 AND i.room=$2 AND i.request=$3 AND i.owner_uid=$4
       AND i.state IN ('pending','later','accepted')
       AND NOT EXISTS (SELECT 1 FROM room_request_turn t
         WHERE t.tenant=i.tenant AND t.room=i.room AND t.request=i.request AND t.uid=i.owner_uid
           AND t.state NOT IN ('delivered','declined','failed','cancelled'))`,
    [
      tenant,
      roomId,
      req.id,
      turn.uid,
      await collabRevision(tx, tenant, roomId, room.revision),
    ],
  );
  // Next turn dispatch, or (after completion) promotion of the earliest draft.
  await scheduleCollabTurnTx(tx, tenant, roomId);
}

// Advances a collab request only after the bridge confirmed public delivery.
// Duplicate or late receipts find a finalized turn and change nothing.
export async function advanceCollabTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  jobId: string,
  _outcome: string,
): Promise<boolean> {
  if (!collabSchedulingEnabled()) return false;
  const {
    rows: [room],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  if (!room || !room.live) return false;
  const {
    rows: [job],
  } = await tx.query<{
    id: string;
    revision: number;
    slot: string;
    agent_id: string | null;
    request: string | null;
    turn: number | null;
    state: string;
  }>(
    `SELECT id,revision,slot,agent_id::text AS agent_id,request::text AS request,turn,state
     FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, roomId, jobId],
  );
  if (!job || !job.request || job.turn === null || job.turn === undefined)
    return false;
  const {
    rows: [req],
  } = await tx.query<CollabRequestRow>(
    "SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE",
    [tenant, roomId, job.request],
  );
  if (!req) return false;
  const {
    rows: [turn],
  } = await tx.query<CollabTurnRow>(
    `SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 FOR UPDATE`,
    [tenant, roomId, job.request, job.turn],
  );
  if (!turn) return false;
  // Only a still-open scheduled/submitted turn can be advanced, once.
  if (turn.state !== "scheduled" && turn.state !== "submitted") return false;
  if (job.revision !== room.revision) return false;
  // CTRL (#149): a collab control pause keeps an already submitted answer's
  // delivery alive (its job/outbox revision is kept aligned with the room).
  // The receipt is still reconciled exactly once here; the next turn is not
  // dispatched until the host resumes.
  const pausedConfirm = room.state === "paused" && !room.reopen_required;
  if (req.state !== "active" && !(pausedConfirm && req.state === "paused"))
    return false;
  if (!job.agent_id) return false;
  const {
    rows: [outbox],
  } = await tx.query<{ text: string; seq: number }>(
    "SELECT text,seq FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, roomId, jobId],
  );
  if (!outbox) return false;
  const eventText = agentAnswerEventText(job.slot as CollabAlias, outbox.text);
  if (eventText === undefined) {
    // Delivered text cannot become a public agent answer: never publish it,
    // never advance the cursor, pause the request for an explicit new intent.
    await tx.query(
      `UPDATE room_request_turn SET state='failed', updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4`,
      [tenant, roomId, job.request, turn.turn_index],
    );
    await tx.query(
      `UPDATE room_request SET state='paused', pause_reason='invalid_answer_text', updated_at=clock_timestamp()
       WHERE tenant=$1 AND room=$2 AND id=$3 AND state='active'`,
      [tenant, roomId, req.id],
    );
    return false;
  }
  if (
    !publicEventAccepted({
      seq: 1,
      topicId: req.topic_id,
      author: {
        kind: "agent",
        uid: turn.uid,
        alias: job.slot as CollabAlias,
      },
      agentId: job.agent_id,
      kind: "answer",
      text: eventText,
      createdAtMs: Date.now(),
      delivery: "delivered",
    })
  )
    return false;
  // The public answer fills the seq room_result already reserved on the
  // outbox row, so the timeline has no unfilled hole and the answer keeps the
  // same public seq legacy delivery would give it.
  const committed = await commitPublicEvent(tx, {
    tenant,
    room: roomId,
    topicId: req.topic_id,
    authorUid: turn.uid,
    actor: job.slot,
    kind: "answer",
    text: eventText,
    revision: room.revision,
    agentId: job.agent_id,
    seq: outbox.seq,
  });
  await finishCollabTurnTx(tx, tenant, roomId, room, req, turn, committed.seq);
  return true;
}

// Explicit human final answer for an awaiting_human turn. Only the final
// submitted text is stored; drafts never reach the server.
export async function deliverHumanAnswerTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  input: {
    uid: string;
    text: string;
    requestUid?: string;
    turnIndex?: number;
    source?: "web" | "feishu";
  },
): Promise<CollabHumanOutcome> {
  if (!collabSchedulingEnabled()) return { code: "denied" };
  const text = parseHumanAnswerText(input.text);
  if (text === undefined) return { code: "invalid" };
  const {
    rows: [room],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  if (!room) return { code: "closed" };
  if (!room.live) return { code: "expired" };
  if (room.reopen_required) return { code: "closed" };
  let req: CollabRequestRow | undefined;
  if (input.requestUid) {
    const {
      rows: [found],
    } = await tx.query<CollabRequestRow>(
      "SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE",
      [tenant, roomId, input.requestUid],
    );
    if (!found) return { code: "denied" };
    req = found;
  } else {
    const {
      rows: [found],
    } = await tx.query<CollabRequestRow>(
      `SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND state IN ('active','paused') ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
      [tenant, roomId],
    );
    req = found;
  }
  if (!req) {
    // Same final text retry after the request completed returns the recorded
    // seq without writing a second event.
    const {
      rows: [latest],
    } = await tx.query<CollabRequestRow>(
      "SELECT * FROM room_request WHERE tenant=$1 AND room=$2 ORDER BY created_at DESC,id DESC LIMIT 1",
      [tenant, roomId],
    );
    if (!latest) return { code: "closed" };
    const { rows } = await tx.query<CollabTurnRow>(
      `SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND uid=$4
       AND state='delivered' AND seq IS NOT NULL ORDER BY turn_index DESC LIMIT 5`,
      [tenant, roomId, latest.id, input.uid],
    );
    for (const candidate of rows) {
      const {
        rows: [event],
      } = await tx.query<{ text: string }>(
        "SELECT coalesce(public_text,text) AS text FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
        [tenant, roomId, candidate.seq],
      );
      if (event?.text === text)
        return {
          code: "replayed",
          seq: candidate.seq!,
          requestUid: latest.id,
          turnIndex: candidate.turn_index,
          revision: room.revision,
        };
    }
    return { code: "closed" };
  }
  const turnIndex = input.turnIndex ?? req.next_turn;
  const {
    rows: [turn],
  } = await tx.query<CollabTurnRow>(
    "SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 FOR UPDATE",
    [tenant, roomId, req.id, turnIndex],
  );
  if (!turn) return { code: "denied" };
  const delivered = async (
    deliveredIndex: number,
    seq: number,
  ): Promise<CollabHumanOutcome> => {
    const {
      rows: [event],
    } = await tx.query<{ text: string }>(
      "SELECT coalesce(public_text,text) AS text FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
      [tenant, roomId, seq],
    );
    return event?.text === text
      ? {
          code: "replayed",
          seq,
          requestUid: req.id,
          turnIndex: deliveredIndex,
          revision: room.revision,
        }
      : { code: "conflict" };
  };
  if (turn.uid !== input.uid || turn.agent_id !== null) {
    // The cursor may already sit on a later turn (another person or an
    // agent). A retry of the caller's own delivered final answer is still a
    // replay (or conflict on different text); anything else stays denied.
    if (input.turnIndex !== undefined) return { code: "denied" };
    const {
      rows: [mine],
    } = await tx.query<CollabTurnRow>(
      `SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3
       AND uid=$4 AND agent_id IS NULL AND state='delivered' AND seq IS NOT NULL
       ORDER BY turn_index DESC LIMIT 1`,
      [tenant, roomId, req.id, input.uid],
    );
    if (!mine) return { code: "denied" };
    return delivered(mine.turn_index, mine.seq!);
  }
  if (turn.state === "delivered" && turn.seq !== null)
    return delivered(turnIndex, turn.seq);
  if (turn.state !== "awaiting_human") return { code: "denied" };
  if (
    room.state !== "active" ||
    req.state !== "active" ||
    turnIndex !== req.next_turn
  )
    return { code: "closed" };
  const {
    rows: [me],
  } = await tx.query<{
    slot: string | null;
    role: string;
    withdrawn: boolean;
    invited: boolean;
  }>(
    "SELECT slot,role,withdrawn,invited FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3",
    [tenant, roomId, input.uid],
  );
  if (
    !me ||
    me.withdrawn ||
    me.invited ||
    (me.role !== "host" && me.role !== "member")
  )
    return { code: "denied" };
  if (
    !publicEventAccepted({
      seq: 1,
      topicId: req.topic_id,
      author: { kind: "member", uid: input.uid },
      kind: "answer",
      text,
      createdAtMs: Date.now(),
      delivery: "delivered",
    })
  )
    return { code: "invalid" };
  const committed = await commitPublicEvent(tx, {
    tenant,
    room: roomId,
    topicId: req.topic_id,
    authorUid: input.uid,
    actor: me.slot ?? "member",
    kind: "answer",
    text,
    revision: room.revision,
    source: input.source ?? "feishu",
  });
  await finishCollabTurnTx(tx, tenant, roomId, room, req, turn, committed.seq);
  return {
    code: "ok",
    seq: committed.seq,
    requestUid: req.id,
    turnIndex,
    revision: await collabRevision(tx, tenant, roomId, room.revision),
  };
}

// Explicit decline of the caller's own awaiting_human turn: no public body,
// no draft stored, other people's delivered answers stay untouched, and no
// later turn is dispatched. Chain pauses with a deterministic question.
export async function declineHumanTurnTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
  input: { uid: string; requestUid?: string; turnIndex?: number },
): Promise<CollabDeclineOutcome> {
  if (!collabSchedulingEnabled()) return { code: "denied" };
  const {
    rows: [room],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  if (!room) return { code: "closed" };
  if (!room.live) return { code: "expired" };
  if (room.reopen_required) return { code: "closed" };
  let req: CollabRequestRow | undefined;
  if (input.requestUid) {
    const {
      rows: [found],
    } = await tx.query<CollabRequestRow>(
      "SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND id=$3 FOR UPDATE",
      [tenant, roomId, input.requestUid],
    );
    if (!found) return { code: "denied" };
    req = found;
  } else {
    const {
      rows: [found],
    } = await tx.query<CollabRequestRow>(
      `SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND state IN ('active','paused') ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
      [tenant, roomId],
    );
    req = found;
  }
  if (!req) return { code: "closed" };
  const turnIndex = input.turnIndex ?? req.next_turn;
  const {
    rows: [turn],
  } = await tx.query<CollabTurnRow>(
    "SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 FOR UPDATE",
    [tenant, roomId, req.id, turnIndex],
  );
  if (!turn) return { code: "denied" };
  if (turn.uid !== input.uid || turn.agent_id !== null)
    return { code: "denied" };
  if (turn.state === "declined")
    return {
      code: "replayed",
      notice: collabPauseNotice(req.pause_reason),
      revision: room.revision,
    };
  if (turn.state !== "awaiting_human") return { code: "denied" };
  if (
    room.state !== "active" ||
    req.state !== "active" ||
    turnIndex !== req.next_turn
  )
    return { code: "closed" };
  await tx.query(
    `UPDATE room_request_turn SET state='declined', updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 AND state='awaiting_human'`,
    [tenant, roomId, req.id, turn.turn_index],
  );
  const chain = req.mode === "chain";
  await tx.query(
    `UPDATE room_request SET state='paused', pause_reason=$4, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3 AND state='active'`,
    [tenant, roomId, req.id, chain ? "previous_not_delivered" : "declined"],
  );
  await pauseRoom(tx, tenant, roomId, "已暂停");
  let notice: string | undefined;
  if (chain) {
    notice = collabNotices.previous_not_delivered;
    const revision = await collabRevision(tx, tenant, roomId, 1);
    await commitPublicEvent(tx, {
      tenant,
      room: roomId,
      topicId: req.topic_id,
      actor: "system",
      kind: "notice",
      text: notice,
      revision,
    });
  }
  return {
    code: "ok",
    ...(notice ? { notice } : {}),
    revision: await collabRevision(tx, tenant, roomId, room.revision),
  };
}

// Legacy host "继续": when a paused collab request is the occupant, re-verify
// the room, requester and target readiness and redispatch the same cursor turn
// with a new jobId (the cursor never moves). Declined/failed/submitted turns
// stay paused with a deterministic notice.
export async function resumeCollabTx(
  tx: PoolClient,
  tenant: string,
  roomId: string,
): Promise<CollabResumeOutcome> {
  if (!collabSchedulingEnabled()) return { status: "none" };
  const {
    rows: [room],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, roomId],
  );
  if (!room) return { status: "none" };
  const {
    rows: [req],
  } = await tx.query<CollabRequestRow>(
    `SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND state IN ('paused','active') ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
    [tenant, roomId],
  );
  if (!req) return { status: "none" };
  if (room.reopen_required || !room.live || room.state === "ended")
    return { status: "paused", notice: "已暂停" };
  const {
    rows: [me],
  } = await tx.query<{
    role: string;
    withdrawn: boolean;
    invited: boolean;
    epoch: number;
    person_active: boolean;
    person_epoch: number | null;
  }>(
    `SELECT m.role,m.withdrawn,m.invited,m.epoch,
            coalesce(p.body->>'active'='true',false) AS person_active,
            (p.body->>'epoch')::int AS person_epoch
     FROM room_member m
     LEFT JOIN record p ON p.tenant=m.tenant AND p.kind='people' AND p.id=m.uid
     WHERE m.tenant=$1 AND m.room=$2 AND m.uid=$3`,
    [tenant, roomId, req.requester_uid],
  );
  if (
    !me ||
    me.withdrawn ||
    me.invited ||
    (me.role !== "host" && me.role !== "member") ||
    me.person_active !== true ||
    me.person_epoch !== me.epoch
  )
    return { status: "paused", notice: "授权失效，已暂停" };
  const {
    rows: [turn],
  } = await tx.query<CollabTurnRow>(
    "SELECT * FROM room_request_turn WHERE tenant=$1 AND room=$2 AND request=$3 AND turn_index=$4 FOR UPDATE",
    [tenant, roomId, req.id, req.next_turn],
  );
  if (!turn) return { status: "paused", notice: "已暂停" };
  if (turn.state === "declined" || turn.state === "failed") {
    const notice = collabPauseNotice(
      turn.state === "declined"
        ? (req.pause_reason ?? "declined")
        : "agent_failed",
    );
    return { status: "paused", notice };
  }
  if (turn.state === "submitted")
    return { status: "paused", notice: collabNotices.submitted_pending };
  if (turn.state !== "pending" && turn.state !== "awaiting_human")
    return { status: "paused", notice: "已暂停" };
  await tx.query("UPDATE room SET state='active' WHERE tenant=$1 AND id=$2", [
    tenant,
    roomId,
  ]);
  await tx.query(
    `UPDATE room_request SET state='active', pause_reason=NULL, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, roomId, req.id],
  );
  if (turn.state === "pending") await scheduleCollabTurnTx(tx, tenant, roomId);
  const {
    rows: [after],
  } = await tx.query<{ state: string }>(
    "SELECT state FROM room WHERE tenant=$1 AND id=$2",
    [tenant, roomId],
  );
  if (after?.state === "active") return { status: "resumed" };
  return { status: "paused", notice: "已暂停" };
}

// Shared submit entry: called by RoomQueue.submitCollab (standalone) and by
// BridgeQueue.web (same transaction, already held locks).
export async function submitCollabTx(
  tx: PoolClient,
  tenant: string,
  input: {
    request: unknown;
    actorUid: string;
    actorEpoch: number;
    source: "web" | "feishu";
    roster?: string[];
  },
): Promise<CollabSubmitOutcome> {
  if (!collabSchedulingEnabled()) return { code: "denied", result: null };
  const parsed = collabRequest.safeParse(input.request);
  if (!parsed.success) return { code: "invalid", result: null };
  const request: CollabRequest = parsed.data;
  const {
    rows: [room],
  } = await tx.query<CollabRoom>(
    `SELECT *,expires>clock_timestamp() AS live FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE`,
    [tenant, request.roomId],
  );
  if (!room) return { code: "denied", result: null };
  const resultOf = async (
    code: ResultCode,
    extra: { seq?: number; outcome?: string } = {},
  ) =>
    collabResultOf(
      request.requestId,
      request.roomId,
      request.topicId,
      await collabRevision(tx, tenant, room.id, room.revision),
      code,
      extra,
    );
  // Idempotency scope: tenant + room + topic + requester + requestId.
  const {
    rows: [stored],
  } = await tx.query<CollabRequestRow>(
    `SELECT * FROM room_request WHERE tenant=$1 AND room=$2 AND topic_id=$3 AND requester_uid=$4 AND request_id=$5`,
    [tenant, room.id, request.topicId, input.actorUid, request.requestId],
  );
  if (stored) {
    if (stored.digest !== requestDigest(request))
      return { code: "conflict", result: await resultOf("conflict") };
    const prior = stored.result;
    return {
      code: "replayed",
      result: await resultOf("replayed", {
        ...(prior?.seq !== undefined ? { seq: prior.seq } : {}),
        ...(prior?.outcome !== undefined ? { outcome: prior.outcome } : {}),
      }),
    };
  }
  if (!(await collabDirectoryFresh(tx, tenant)))
    return { code: "denied", result: await resultOf("denied") };
  if (!(await collabRosterSynced(tx, tenant, room, input.roster)))
    return { code: "denied", result: await resultOf("denied") };
  const actor = await collabActor(
    tx,
    tenant,
    room,
    input.actorUid,
    input.actorEpoch,
  );
  if (!actor.ok) return { code: "denied", result: await resultOf("denied") };
  const {
    rows: [topic],
  } = await tx.query<{ state: string }>(
    "SELECT state FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, room.id, request.topicId],
  );
  if (!topic) return { code: "denied", result: await resultOf("denied") };
  if (!room.live) return { code: "expired", result: await resultOf("expired") };
  if (room.state === "ended")
    return { code: "closed", result: await resultOf("closed") };
  if (room.reopen_required)
    return { code: "denied", result: await resultOf("denied") };
  if (topic.state === "ended")
    return { code: "closed", result: await resultOf("closed") };
  if (request.expectedRevision !== room.revision)
    return {
      code: "stale_revision",
      result: await resultOf("stale_revision"),
    };
  const roster = await loadCollabRoster(tx, tenant, room.id);
  const gaps = validateAgentTargets(request, roster);
  if (gaps.length)
    return { code: "denied", result: await resultOf("denied"), gaps };
  if (request.sourceSeq !== undefined) {
    const {
      rows: [event],
    } = await tx.query<{ topic_id: string; delivery: string }>(
      `SELECT e.topic_id::text AS topic_id,
              CASE WHEN o.needs_check THEN 'uncertain' ELSE coalesce(o.state,'delivered') END AS delivery
       FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
       WHERE e.tenant=$1 AND e.room=$2 AND e.seq=$3`,
      [tenant, room.id, request.sourceSeq],
    );
    const visible =
      event !== undefined && request.sourceSeq >= actor.visibleFrom;
    const gap = validateSource(
      request.topicId,
      request.sourceSeq,
      visible
        ? [
            {
              seq: request.sourceSeq,
              topicId: event.topic_id,
              delivery: event.delivery,
            },
          ]
        : [],
    );
    if (gap)
      return {
        code: "denied",
        result: await resultOf("denied"),
        gaps: [
          {
            index: -1,
            uid: input.actorUid,
            reason: gap.reason,
          },
        ],
      };
  }
  const plan = planTurns(request);
  const snapshot = snapshotOf(request);
  const requestUuid = randomUUID();
  const busy = await tx.query(
    "SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed') LIMIT 1",
    [tenant, room.id],
  );
  const {
    rows: [earlier],
  } = await tx.query<{
    id: string;
    topic_id: string;
    request_id: string;
    state: string;
  }>(
    `SELECT id,topic_id::text AS topic_id,request_id,state FROM room_request
     WHERE tenant=$1 AND room=$2 AND state IN ('active','draft')
     ORDER BY created_at,id LIMIT 1`,
    [tenant, room.id],
  );
  const free = room.state === "active" && !busy.rowCount && !earlier;
  const occupant = earlier
    ? { topicId: earlier.topic_id, requestId: earlier.request_id }
    : undefined;
  await tx.query(
    `INSERT INTO room_request(tenant,room,id,topic_id,request_id,requester_uid,digest,mode,rounds,snapshot,state,next_turn,total_turns,expires)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,$12,$13)`,
    [
      tenant,
      room.id,
      requestUuid,
      request.topicId,
      request.requestId,
      input.actorUid,
      requestDigest(request),
      request.mode,
      request.rounds ?? 1,
      JSON.stringify(snapshot),
      free ? "active" : "draft",
      plan.totalTurns,
      room.expires,
    ],
  );
  for (const [index, target] of request.targets.entries())
    await tx.query(
      `INSERT INTO room_request_target(tenant,room,request,position,uid,agent_id) VALUES($1,$2,$3,$4,$5,$6)`,
      [
        tenant,
        room.id,
        requestUuid,
        index + 1,
        target.uid,
        target.agentId ?? null,
      ],
    );
  for (const turn of plan.turns)
    await tx.query(
      `INSERT INTO room_request_turn(tenant,room,request,turn_index,round,uid,agent_id,sees) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [
        tenant,
        room.id,
        requestUuid,
        turn.index,
        turn.round,
        turn.uid,
        turn.agentId ?? null,
        turn.sees,
      ],
    );
  // B06 (#155): one private invitation per human target (agentId absent).
  // Explicit Agent targets are claimed by the device directly and get none.
  // Only a todo is created: no job, no event, no public text.
  for (const target of request.targets) {
    if (target.agentId !== undefined) continue;
    await tx.query(
      `INSERT INTO room_invitation(tenant,room,id,request,topic_id,owner_uid,request_id,state,revision,expires,public_seq,material_seq)
       VALUES($1,$2,gen_random_uuid(),$3,$4,$5,$6,'pending',$7,$8,NULL,$9)
       ON CONFLICT (tenant,room,request,owner_uid) DO NOTHING`,
      [
        tenant,
        room.id,
        requestUuid,
        request.topicId,
        target.uid,
        request.requestId,
        room.revision,
        room.expires,
        request.sourceSeq ?? null,
      ],
    );
  }
  if (!free) {
    const result = await resultOf("ok");
    await tx.query(
      "UPDATE room_request SET result=$4, updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3",
      [tenant, room.id, requestUuid, JSON.stringify(result)],
    );
    return {
      code: "ok",
      result,
      ...(occupant ? { occupant } : {}),
    };
  }
  const event = await commitPublicEvent(tx, {
    tenant,
    room: room.id,
    topicId: request.topicId,
    authorUid: input.actorUid,
    actor: actor.slot ?? "member",
    kind: "question",
    text: request.question,
    revision: room.revision,
    source: input.source === "web" ? "web" : "feishu",
  });
  // B06 (#155): the public question seq becomes the todo's publicSeq.
  await tx.query(
    `UPDATE room_invitation SET public_seq=$4, updated_at=clock_timestamp()
     WHERE tenant=$1 AND room=$2 AND request=$3 AND public_seq IS NULL`,
    [tenant, room.id, requestUuid, event.seq],
  );
  let result = collabResultOf(
    request.requestId,
    request.roomId,
    request.topicId,
    room.revision,
    "ok",
    { seq: event.seq },
  );
  await tx.query(
    "UPDATE room_request SET result=$4, updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, room.id, requestUuid, JSON.stringify(result)],
  );
  await scheduleCollabTurnTx(tx, tenant, room.id);
  const finalRevision = await collabRevision(
    tx,
    tenant,
    room.id,
    room.revision,
  );
  if (finalRevision !== result.revision) {
    result = collabResultOf(
      request.requestId,
      request.roomId,
      request.topicId,
      finalRevision,
      "ok",
      { seq: event.seq },
    );
    await tx.query(
      "UPDATE room_request SET result=$4, updated_at=clock_timestamp() WHERE tenant=$1 AND room=$2 AND id=$3",
      [tenant, room.id, requestUuid, JSON.stringify(result)],
    );
  }
  const {
    rows: [state],
  } = await tx.query<{ state: string; pause_reason: string | null }>(
    "SELECT state,pause_reason FROM room_request WHERE tenant=$1 AND room=$2 AND id=$3",
    [tenant, room.id, requestUuid],
  );
  if (state?.state === "paused")
    return {
      code: "ok",
      result,
      paused: true,
      notice: collabPauseNotice(state.pause_reason),
    };
  return { code: "ok", result };
}
