import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { failJob, pauseRoom, refreshRoom } from "../../packages/db/room.ts";
import { need } from "../../packages/domain/model.ts";
import type { Device } from "./duet.ts";

const roomId = z.uuid();
const result = {
  op: z.literal("room_result"),
  roomId,
  jobId: z.uuid(),
  revision: z.int().positive(),
};
export const roomCommand = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("room_list") }),
  z.strictObject({
    op: z.literal("room_bind"),
    roomId,
    slot: z.enum(["A", "B"]),
    consent: z.literal(true),
    mode: z.enum(["review", "auto"]),
  }),
  z.strictObject({ op: z.literal("room_unbind"), roomId }),
  z.strictObject({ op: z.literal("room_poll"), roomId }),
  z.discriminatedUnion("status", [
    z.strictObject({
      ...result,
      status: z.literal("ok"),
      text: z
        .string()
        .refine(
          (s) =>
            !!s.trim() &&
            !/[\u0000\ud800-\udfff]/u.test(s) &&
            [...s].length <= 1200,
        ),
    }),
    z.strictObject({
      ...result,
      status: z.enum(["blocked", "declined", "failed"]),
    }),
  ]),
]);
type Command = z.infer<typeof roomCommand>;
const ok = { ok: true };

// Serialize the discovery of a device's rooms with any new binding, including
// a binding in a room that wasn't visible when revocation began.
async function bindingLock(tx: PoolClient, t: string, id: string) {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify([t, id]),
  ]);
}

export async function revokeBindings(
  tx: PoolClient,
  t: string,
  uid: string,
  id: string,
) {
  await bindingLock(tx, t, id);
  const { rows } = await tx.query(
    `SELECT r.id FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
 WHERE r.tenant=$1 AND m.uid=$2 AND m.device=$3 AND r.state<>'ended' ORDER BY r.id FOR UPDATE OF r`,
    [t, uid, id],
  );
  for (const row of rows) {
    const removed = await tx.query(
      "UPDATE room_member SET device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3 AND device=$4",
      [t, row.id, uid, id],
    );
    if (removed.rowCount) await pauseRoom(tx, t, row.id, "授权失效，已暂停");
  }
}

export async function roomRpc(
  tx: PoolClient,
  t: string,
  digest: string,
  b: Command,
  authenticate: () => Promise<Device>,
) {
  if (b.op === "room_list") {
    const me = await authenticate();
    const { rows } = await tx.query(
      `SELECT r.id AS "roomId",m.slot,left(r.id,8) AS label,r.state,r.revision,
 floor(extract(epoch FROM r.expires)*1000)::float8 AS "expiresAtMs",coalesce(m.device=$4 AND m.consent,false) AS "boundHere"
 FROM room r JOIN room_member m ON m.tenant=r.tenant AND m.room=r.id
 WHERE r.tenant=$1 AND m.uid=$2 AND m.epoch=$3 AND NOT m.withdrawn AND r.state<>'ended' AND r.expires>clock_timestamp()
 ORDER BY r.expires,r.id`,
      [t, me.uid, me.epoch, me.id],
    );
    return { rooms: rows };
  }
  const key = [t, b.roomId];
  const {
    rows: [device],
  } = await tx.query(
    "SELECT id,uid FROM duet_device WHERE tenant=$1 AND token_hash=$2 AND uid IS NOT NULL",
    [t, digest],
  );
  need(device, "设备未授权", 401);
  if (b.op === "room_bind") await bindingLock(tx, t, device.id);
  const member = await tx.query(
    "SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn",
    [...key, device.uid],
  );
  const room = member.rowCount ? await refreshRoom(tx, t, b.roomId) : undefined;
  const me = await authenticate();
  need(room);
  const {
    rows: [m],
  } = await tx.query(
    `SELECT slot,device,consent FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND epoch=$4 AND NOT withdrawn`,
    [...key, me.uid, me.epoch],
  );
  need(m);
  if (b.op === "room_bind") {
    need(m.slot === b.slot, "只能绑定本人槽位", 403);
    need(!m.device || m.device === me.id, "槽位已绑定", 409);
    await tx.query(
      "UPDATE room_member SET device=$4,mode=$5,consent=true,seen=clock_timestamp() WHERE tenant=$1 AND room=$2 AND uid=$3",
      [...key, me.uid, me.id, b.mode],
    );
    return ok;
  }
  need(m.device === me.id && m.consent, "设备未绑定", 403);
  if (b.op === "room_unbind") {
    await tx.query(
      "UPDATE room_member SET device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid=$3",
      [...key, me.uid],
    );
    await pauseRoom(tx, t, b.roomId, "已暂停");
    return ok;
  }
  const { state, revision } = room;
  if (b.op === "room_poll") {
    await tx.query(
      "UPDATE room_member SET seen=clock_timestamp() WHERE tenant=$1 AND room=$2 AND uid=$3",
      [...key, me.uid],
    );
    const {
      rows: [job],
    } = await tx.query(
      `UPDATE room_job SET state='claimed',deadline=CASE WHEN state='pending' THEN clock_timestamp()+interval '5 minutes' ELSE deadline END
 WHERE tenant=$1 AND room=$2 AND revision=$3 AND slot=$4 AND device=$5
 AND (state='pending' OR (state='claimed' AND deadline>clock_timestamp()))
 AND NOT EXISTS(SELECT 1 FROM room_outbox o JOIN room_event e USING(tenant,room,seq)
 WHERE o.tenant=$1 AND o.room=$2 AND e.source='web' AND o.state<>'delivered')
 AND EXISTS(SELECT 1 FROM room WHERE tenant=$1 AND id=$2 AND state='active' AND expires>clock_timestamp())
 RETURNING room AS "roomId",id AS "jobId",revision,slot,events`,
      [...key, revision, m.slot, me.id],
    );
    return { state, revision, job: job ?? null };
  }
  const conflict = "任务已失效或结果不一致";
  // A failure pauses in the submission transaction. Allow only an
  // identical retry while paused, fenced by the original revision.
  need(revision === b.revision, conflict, 409);
  const text =
    b.status === "ok"
      ? "【" + m.slot + " · Codex】\n" + b.text
      : { blocked: "答复已拦截", declined: "已拒绝答复", failed: "答复失败" }[
          b.status
        ];
  const args = [...key, b.jobId, revision, m.slot, me.id];
  const {
    rows: [job],
  } = await tx.query(
    `SELECT j.deadline,o.text FROM room_job j LEFT JOIN room_outbox o
 ON j.tenant=o.tenant AND j.room=o.room AND j.id=o.id AND j.revision=o.revision
 WHERE j.tenant=$1 AND j.room=$2 AND j.id=$3 AND j.revision=$4 AND j.slot=$5 AND j.device=$6 AND j.state IN ('claimed','delivered','failed')`,
    args,
  );
  need(
    job && (state === "active" || (b.status !== "ok" && !job.deadline)),
    conflict,
    409,
  );
  if (!job.deadline) {
    need(job.text === text, conflict, 409);
    return ok;
  }
  const {
    rows: [allocated],
  } = await tx.query(
    `WITH allocated AS (
       UPDATE room SET next_seq=next_seq+1 WHERE tenant=$1 AND id=$2 AND expires>statement_timestamp()
       AND EXISTS(SELECT 1 FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3 AND state='claimed' AND deadline>statement_timestamp())
       RETURNING next_seq-1 AS seq
     ) UPDATE room_job SET deadline=NULL FROM allocated
       WHERE tenant=$1 AND room=$2 AND id=$3 RETURNING allocated.seq`,
    args.slice(0, 3),
  );
  need(allocated, conflict, 409);
  if (b.status !== "ok") await failJob(tx, t, b.roomId, b.jobId);
  await tx.query(
    "INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [...key, b.jobId, revision, allocated.seq, text, randomUUID()],
  );
  return ok;
}
