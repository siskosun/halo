import type { RoomSource } from "./room-web.ts";
import { BridgeQueue } from "../../packages/db/room-bridge.ts";
import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import type { PoolClient } from "pg";
import { z } from "zod";
import { roomCommand, roomRpc, revokeBindings } from "./room-rpc.ts";
import { hash, need, Problem, type Auth } from "../../packages/domain/model.ts";
import type { Store } from "../../packages/db/store.ts";
import { devicePage, deviceScript } from "./duet-page.ts";

const id = z.string().regex(/^[0-9a-f]{32}$/);
const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const encrypted = z
  .string()
  .min(64)
  .max(16384)
  .regex(/^[a-zA-Z0-9_-]+$/);
const user = z.string().min(1).max(190);
const room = { id };
const command = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("me") }),
  z.strictObject({ op: z.literal("roster"), q: z.string().trim().max(80) }),
  z.strictObject({ op: z.literal("inbox") }),
  z.strictObject({ op: z.literal("disconnect") }),
  z.strictObject({
    op: z.literal("create"),
    ...room,
    recipient: user,
    limit: z.number().int().min(2).max(100).multipleOf(2),
    expires: z.number().int().positive().max(5000000000),
  }),
  z.strictObject({
    op: z.literal("offer"),
    ...room,
    to: id,
    cipher: encrypted,
  }),
  z.strictObject({ op: z.literal("accept"), ...room }),
  z.strictObject({ op: z.literal("decline"), ...room }),
  z.strictObject({ op: z.literal("stop"), ...room }),
  z.strictObject({
    op: z.literal("status"),
    ...room,
    after: z.number().int().min(0).max(100),
  }),
  z.strictObject({
    op: z.literal("put"),
    ...room,
    seq: z.number().int().min(1).max(100),
    cipher: encrypted,
  }),
  z.strictObject({ op: z.literal("finish"), ...room }),
]);
type Command = z.infer<typeof command>;
type Session = (
  r: FastifyRequest,
  csrf: boolean,
  reply: FastifyReply,
) => Promise<Auth>;
export type Device = {
  tenant: string;
  id: string;
  uid: string;
  pub: string;
  epoch: number;
  name: string;
  dept: string;
  expires: Date;
};
type Tx = PoolClient;
const live = "revoked=false AND expires>now()";
const current = "p.body->>'active'='true' AND (p.body->>'epoch')::int=d.epoch";
const wipe = "items='[]'::jsonb,offers='{}'::jsonb";
const empty = { ok: true };
function token(r: FastifyRequest) {
  const text = r.headers.authorization;
  need(
    text && /^Bearer xd_[a-zA-Z0-9_-]{43}$/.test(text),
    "请在茶室连接设备",
    401,
  );
  return hash(text.slice(7));
}
function validate<T>(schema: z.ZodType<T>, body: unknown): T {
  const x = schema.safeParse(body);
  need(x.success, "请求格式不符", 400);
  return x.data;
}
async function transaction<T>(db: Store, fn: (c: Tx) => Promise<T>) {
  const c = await db.pool.connect();
  try {
    await c.query("BEGIN");
    const ret = await fn(c);
    await c.query("COMMIT");
    return ret;
  } catch (e) {
    await c.query("ROLLBACK");
    throw e;
  } finally {
    c.release();
  }
}
async function quota(
  c: Tx,
  t: string,
  label: string,
  uid: string,
  cap: number,
  seconds: number,
) {
  const res = await c.query(
    `INSERT INTO duet_rate(tenant,bucket,until_at,hits)
 VALUES($1,$2,now()+$3*interval '1 second',1)
 ON CONFLICT(tenant,bucket) DO UPDATE SET
 hits=case when duet_rate.until_at<=now() then 1 else duet_rate.hits+1 end,
 until_at=case when duet_rate.until_at<=now() then excluded.until_at else duet_rate.until_at end RETURNING hits`,
    [t, label + ":" + hash(uid), seconds],
  );
  need(res.rows[0].hits <= cap, "星环对话独立额度已满，请稍后再试", 429);
}
async function revoke(c: Tx, t: string, uid: string, device: string) {
  const result = await c.query(
    "UPDATE duet_device SET revoked=true WHERE tenant=$1 AND uid=$2 AND id=$3 RETURNING id",
    [t, uid, device],
  );
  need(result.rowCount === 1);
  await c.query(
    `UPDATE duet_room SET state='stopped',${wipe} WHERE tenant=$1 AND (host=$2 OR guest=$2) AND state IN ('pending','active')`,
    [t, device],
  );
  return empty;
}
// Keep the device and employee locked until the caller's RPC transaction ends.
// An RPC can only act on this identity, never on a user supplied in the payload.
export async function identify(
  c: Tx,
  t: string,
  fingerprint: string,
  lock: "update" | "share" | "probe" = "update",
): Promise<Device> {
  const res = await c.query<Device>(
    `SELECT d.tenant,d.id,d.pub,d.uid,d.epoch,d.expires,p.body->>'name' AS name,p.body->>'dept' AS dept
 FROM duet_device d JOIN record p ON p.tenant=d.tenant AND p.kind='people' AND p.id=d.uid
 JOIN workspace w ON w.tenant=d.tenant AND w.ready
 WHERE d.tenant=$1 AND d.token_hash=$2 AND NOT d.revoked AND d.expires>clock_timestamp() AND ${current}
 ${lock === "update" ? "FOR UPDATE OF d FOR SHARE OF p" : lock === "share" ? "FOR SHARE OF d,p,w" : ""}`,
    [t, fingerprint],
  );
  need(res.rows[0], "设备未授权或已失效，请重新连接", 401);
  return res.rows[0];
}
// Respect the shared-space directory. Active employees who explicitly enabled this
// dedicated service can also find one another, without a public Agent card.
const eligible = `p.kind='people' AND p.body->>'active'='true' AND p.id<>me.id
 AND (e.online IS NOT NULL OR me.body->'products' ? '*' OR p.body->'products' ? '*'
 OR me.body->'products' ?| ARRAY(SELECT jsonb_array_elements_text(p.body->'products')))`;
async function roster(
  c: Tx,
  t: string,
  who: string,
  q: string,
  exact?: string,
) {
  const res = await c.query(
    `SELECT p.id,p.body->>'name' AS name,p.body->>'dept' AS dept,
 (p.body->>'epoch')::int AS epoch, e.online IS NOT NULL AS enrolled,COALESCE(e.online,false) AS online
 FROM record me JOIN record p ON p.tenant=me.tenant
 LEFT JOIN LATERAL (SELECT bool_or(COALESCE(d.seen>now()-interval '90 seconds',false)) AS online
 FROM duet_device d WHERE d.tenant=p.tenant AND d.uid=p.id AND ${live} AND ${current}) e ON true
 WHERE me.tenant=$1 AND me.kind='people' AND me.id=$2 AND ${eligible}
 AND ($4::text IS NULL OR p.id=$4) AND strpos(lower(concat_ws(' ',p.body->>'name',p.body->>'dept')),lower($3))>0
 ORDER BY online DESC,enrolled DESC,name,dept,p.id LIMIT 81`,
    [t, who, q, exact ?? null],
  );
  return res.rows;
}
async function run(c: Tx, me: Device, b: Command) {
  const { uid, tenant: t } = me;
  if (b.op === "me")
    return {
      id: me.id,
      user: uid,
      name: me.name,
      dept: me.dept,
      expires: me.expires,
      pub: me.pub,
    };
  if (b.op === "disconnect") return revoke(c, t, uid, me.id);
  if (b.op === "roster") {
    const rows = await roster(c, t, uid, b.q);
    return {
      more: rows.length > 80,
      people: rows.slice(0, 80).map(({ id, name, dept, enrolled, online }) => ({
        id,
        name,
        dept,
        enrolled,
        online,
      })),
    };
  }
  if (b.op === "inbox") {
    await c.query(
      "UPDATE duet_device SET seen=now() WHERE tenant=$1 AND id=$2 AND (seen IS NULL OR seen<now()-interval '30 seconds')",
      [t, me.id],
    );
    const result = await c.query(
      `SELECT r.id,r.host,r.a AS sender,d.pub,p.body->>'name' AS name,p.body->>'dept' AS dept,
   r.budget AS "limit",extract(epoch FROM r.expires)::bigint::int8::text AS expires,r.offers->>$3 AS cipher
   FROM duet_room r JOIN duet_device d ON d.tenant=r.tenant AND d.id=r.host AND d.uid=r.a AND d.expires>now() AND NOT d.revoked
   JOIN record p ON p.tenant=r.tenant AND p.kind='people' AND p.id=r.a AND ${current}
   WHERE r.tenant=$1 AND r.b=$2 AND r.b_epoch=$4 AND r.state='pending' AND r.expires>now() AND r.offers ? $3
   ORDER BY r.created_at DESC LIMIT 50`,
      [t, uid, me.id, me.epoch],
    );
    return {
      invitations: result.rows.map((r) => ({
        ...r,
        expires: Number(r.expires),
      })),
    };
  }
  if (b.op === "create") {
    // Same employee may use two machines. Serialize both ends' pending counts.
    for (const employee of [uid, b.recipient].sort())
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        "duet:" + t + ":" + employee,
      ]);
    const prior = (
      await c.query("SELECT * FROM duet_room WHERE tenant=$1 AND id=$2", [
        t,
        b.id,
      ])
    ).rows[0];
    if (prior) {
      need(
        prior.host === me.id &&
          prior.b === b.recipient &&
          prior.budget === b.limit &&
          prior.expires.getTime() === b.expires * 1000,
        "邀请标识冲突",
        409,
      );
      return empty;
    }
    const other = (await roster(c, t, uid, "", b.recipient))[0];
    need(other, "同事不可邀请", 403);
    need(
      b.expires * 1000 > Date.now() &&
        b.expires * 1000 <= Date.now() + 86460_000,
      "请检查电脑时间",
      422,
    );
    const counts = (
      await c.query(
        `SELECT count(*) filter(where a=$2) AS mine,count(*) filter(where b=$3 AND state='pending') AS pending
   FROM duet_room WHERE tenant=$1 AND (a=$2 OR b=$3) AND state IN ('active','pending') AND expires>now()`,
        [t, uid, b.recipient],
      )
    ).rows[0];
    need(
      +counts.mine < 12 && +counts.pending < 40,
      "进行中的邀请过多，请先处理已有对话",
      409,
    );
    await quota(c, t, "invite", uid, 12, 600);
    await c.query(
      `INSERT INTO duet_room(tenant,id,a,b,a_epoch,b_epoch,host,budget,expires)
   VALUES($1,$2,$3,$4,$5,$6,$7,$8,to_timestamp($9))`,
      [
        t,
        b.id,
        uid,
        b.recipient,
        me.epoch,
        other.epoch,
        me.id,
        b.limit,
        b.expires,
      ],
    );
    return empty;
  }
  const rid = b.id;
  // Only a participant can lock this row. Check both current employee identities
  // every time, including while the desktop is waiting on an existing model turn.
  const result = await c.query(
    `SELECT id,a,b,host,guest,state,budget,a_epoch,b_epoch,final_digest,
 expires<=now() AS expired,jsonb_array_length(items) AS n,offers ? $3 AS offered
 FROM duet_room WHERE tenant=$1 AND id=$2 AND (host=$3 OR guest=$3 OR b=$4) FOR UPDATE`,
    [t, rid, me.id, uid],
  );
  const r = result.rows[0];
  if (!r && b.op === "stop") return empty;
  need(r, "邀请不存在或已结束", 404);
  const isHost = me.id === r.host;
  if (!isHost && r.guest && r.guest !== me.id) return { state: "claimed" };
  need(
    isHost ||
      (uid === r.b &&
        (me.id === r.guest || r.offered || r.state !== "pending")),
    "邀请不可用",
    403,
  );
  if (["declined", "done", "stopped"].includes(r.state))
    return { state: r.state, receipt: r.final_digest };
  const end = async (state: string) => {
    await c.query(
      `UPDATE duet_room SET state=$3,${wipe} WHERE tenant=$1 AND id=$2`,
      [t, rid, state],
    );
    return { state };
  };
  const devices = (
    await c.query(
      `SELECT d.id,d.uid,d.pub FROM duet_device d
 JOIN record p ON p.tenant=d.tenant AND p.kind='people' AND p.id=d.uid
 WHERE d.tenant=$1 AND ${current} AND ${live} AND
 ((d.id=$2 AND d.uid=$3 AND d.epoch=$4) OR (d.uid=$5 AND d.epoch=$6 AND ($7::text IS NULL OR d.id=$7)))`,
      [t, r.host, r.a, r.a_epoch, r.b, r.b_epoch, r.guest],
    )
  ).rows;
  const host = devices.find((x) => x.id === r.host),
    guest = devices.find((x) => x.id === r.guest);
  if (r.expired || !host || (r.guest && !guest)) return end("stopped");
  if (r.state === "pending") {
    const valid = (
      await c.query(
        "SELECT 1 FROM record WHERE tenant=$1 AND kind='people' AND id=$2 AND (body->>'epoch')::int=$3 AND body->>'active'='true'",
        [t, r.b, r.b_epoch],
      )
    ).rowCount;
    if (!valid) return end("stopped");
  }
  if (b.op === "stop") {
    need(isHost || r.guest === me.id, "尚未认领", 409);
    return end("stopped");
  }
  if (b.op === "decline") {
    need(!isHost && !r.guest && r.offered, "该邀请已经处理", 409);
    return end("declined");
  }
  if (b.op === "offer") {
    need(isHost, "只允许发起设备送达邀请", 403);
    if (r.state !== "pending") return { state: r.state };
    need(
      devices.some((x) => x.id === b.to && x.uid === r.b),
      "对方设备已变更",
      409,
    );
    await c.query(
      `UPDATE duet_room SET offers=offers||jsonb_build_object($3::text,$4::text)
   WHERE tenant=$1 AND id=$2 AND NOT (offers ? $3)`,
      [t, rid, b.to, b.cipher],
    );
    return empty;
  }
  if (b.op === "accept") {
    need(
      !isHost && (r.guest === me.id || (r.offered && r.state === "pending")),
      "邀请不可接受",
      403,
    );
    if (!r.guest)
      await c.query(
        "UPDATE duet_room SET state='active',guest=$3,offers='{}' WHERE tenant=$1 AND id=$2",
        [t, rid, me.id],
      );
    return { state: "active", peer: host };
  }
  if (r.state === "pending") {
    if (!isHost && b.op === "status") return { state: "pending" };
    need(isHost && b.op === "status", "等待受邀人接受", 409);
    const sent = (
      await c.query(
        "SELECT jsonb_object_keys(offers) AS id FROM duet_room WHERE tenant=$1 AND id=$2",
        [t, rid],
      )
    ).rows.map((x) => x.id);
    return {
      state: "pending",
      sent: sent.length,
      devices: devices.filter((x) => x.uid === r.b && !sent.includes(x.id)),
    };
  }
  need(me.id === r.guest || isHost, "仅限已选设备", 403);
  if (b.op === "finish") {
    need(isHost && r.n === r.budget, "消息尚未齐全", 409);
    const cipher = (
      await c.query(
        "SELECT items->> (-1) AS body FROM duet_room WHERE tenant=$1 AND id=$2",
        [t, rid],
      )
    ).rows[0].body;
    await c.query(
      "UPDATE duet_room SET final_digest=$3 WHERE tenant=$1 AND id=$2",
      [t, rid, hash(cipher)],
    );
    return end("done");
  }
  if (b.op === "put") {
    need(
      (b.seq % 2 === 1) === isHost && b.seq <= r.budget && b.seq <= r.n + 1,
      "发言顺序不符",
      409,
    );
    if (b.seq === r.n + 1) {
      await quota(c, t, "message", uid, 120, 600);
      await quota(c, t, "daily", uid, 1200, 86400);
      await c.query(
        "UPDATE duet_room SET items=items||jsonb_build_array($3::text) WHERE tenant=$1 AND id=$2",
        [t, rid, b.cipher],
      );
    }
    // Lost acknowledgement: return the already accepted ciphertext so sender can verify.
    return {
      state: "active",
      cipher: (
        await c.query(
          "SELECT items->>$3::int AS body FROM duet_room WHERE tenant=$1 AND id=$2",
          [t, rid, b.seq - 1],
        )
      ).rows[0].body,
    };
  }
  need(b.op === "status" && b.after <= r.n, "本地和茶室进度不一致", 409);
  const next =
    r.n > b.after
      ? (
          await c.query(
            "SELECT items->>$3::int AS body FROM duet_room WHERE tenant=$1 AND id=$2",
            [t, rid, b.after],
          )
        ).rows[0].body
      : null;
  return { state: "active", peer: isHost ? guest : host, count: r.n, next };
}

export function registerDuet(
  app: FastifyInstance,
  db: Store,
  sessionUser: Session,
  source?: RoomSource,
) {
  const t = db.tenant;
  const bridge = source && new BridgeQueue(db, source.tenantKey);
  const browser = async (
    r: FastifyRequest,
    out: FastifyReply,
    csrf: boolean,
  ) => {
    const a = await sessionUser(r, csrf, out);
    need(
      a.web && !a.agent && !r.headers.authorization,
      "请由员工本人确认",
      403,
    );
    return a;
  };
  app.get("/duet/link", async (_, out) =>
    out.type("text/html; charset=utf-8").send(devicePage),
  );
  app.get("/duet/link.js", async (_, out) =>
    out.type("application/javascript; charset=utf-8").send(deviceScript),
  );
  app.get("/duet/devices", async (r, out) => {
    const a = await browser(r, out, false);
    return (
      await db.pool.query(
        `SELECT id,expires FROM duet_device WHERE tenant=$1 AND uid=$2 AND epoch=$3 AND ${live} ORDER BY created_at DESC`,
        [t, a.uid, a.epoch],
      )
    ).rows;
  });
  app.post("/duet/start", async (r) => {
    const digest = token(r),
      { pub } = validate(z.strictObject({ pub: key }), r.body);
    need(
      await db.checkRateLimit("duet:link:" + r.ip, 40, 600000),
      "连接请求过多",
      429,
    );
    const device = randomBytes(16).toString("hex");
    const x = (
      await db.pool.query(
        `INSERT INTO duet_device(tenant,id,token_hash,pub,expires) VALUES($1,$2,$3,$4,now()+interval '5 minutes')
      ON CONFLICT(tenant,token_hash) DO UPDATE SET pub=duet_device.pub
      WHERE duet_device.pub=excluded.pub AND duet_device.uid IS NULL AND NOT duet_device.revoked AND duet_device.expires>now()
      RETURNING id`,
        [t, device, digest, pub],
      )
    ).rows[0];
    need(x, "请重新连接", 409);
    return { id: x.id };
  });
  app.post("/duet/approve", async (r, out) => {
    const a = await browser(r, out, true);
    const { id: device } = validate(z.strictObject({ id }), r.body);
    return transaction(db, async (c) => {
      await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
        "duet:" + t + ":" + a.uid,
      ]);
      const employee = await c.query(
        `SELECT 1 FROM record WHERE tenant=$1 AND kind='people' AND id=$2
         AND body->>'active'='true' AND (body->>'epoch')::int=$3 FOR SHARE`,
        [t, a.uid, a.epoch],
      );
      need(employee.rowCount === 1, "请重新登录", 401);
      const n = await c.query(
        `SELECT id FROM duet_device WHERE tenant=$1 AND uid=$2 AND epoch=$3 AND ${live}`,
        [t, a.uid, a.epoch],
      );
      need(n.rows.length < 5, "已连接五台设备，请先撤销旧设备", 409);
      const x = await c.query(
        `UPDATE duet_device SET uid=$3,epoch=$4,expires=now()+interval '30 days'
      WHERE tenant=$1 AND id=$2 AND uid IS NULL AND ${live}`,
        [t, device, a.uid, a.epoch],
      );
      need(x.rowCount === 1, "请求已过期或已使用", 409);
      return empty;
    });
  });
  app.post("/duet/revoke", async (r, out) => {
    const a = await browser(r, out, true);
    const device = validate(z.strictObject({ id }), r.body).id;
    return transaction(db, async (c) => {
      await revokeBindings(c, t, a.uid, device);
      return revoke(c, t, a.uid, device);
    });
  });
  app.post("/duet/rpc", async (r) => {
    const digest = token(r);
    const op = (r.body as { op?: unknown } | null)?.op;
    if (
      typeof op === "string" &&
      (op.startsWith("room_") || op === "task_offers" || op.startsWith("task_"))
    ) {
      need(process.env.WB_ROOM_ENABLED === "true");
      const b = validate(roomCommand, r.body);
      // Fetch a live roster outside the transaction. The room lock fences
      // the snapshot again before any managed operation can proceed.
      let roster: string[] | undefined;
      if (source && b.op !== "room_list") {
        const {
          rows: [candidate],
        } = await db.pool.query(
          `SELECT r.chat_id,r.origin FROM room r JOIN room_member m ON r.tenant=m.tenant AND r.id=m.room
       JOIN duet_device d ON d.tenant=m.tenant AND d.uid=m.uid AND d.epoch=m.epoch
       WHERE r.tenant=$1 AND r.id=$2 AND d.token_hash=$3 AND NOT d.revoked AND d.expires>now()
       AND NOT m.withdrawn AND NOT m.invited AND r.state<>'ended' AND r.expires>now() AND (r.managed OR $4)`,
          [t, b.roomId, digest, "agentsV2" in b],
        );
        // B11 (#159): a web-origin room has no group and its roster is never
        // fetched; the RPC path verifies it from the directory instead.
        if (
          candidate &&
          candidate.origin !== "web" &&
          candidate.chat_id !== null
        )
          roster = await source.listMembers(candidate.chat_id).catch(() => []);
      }
      const result = await transaction(db, async (c) => {
        try {
          return await roomRpc(
            c,
            t,
            digest,
            b,
            () => identify(c, t, digest, "share"),
            bridge,
            roster,
          );
        } catch (e) {
          // A rejected request must still commit timeout and revocation cleanup.
          if (e instanceof Problem) return e;
          throw e;
        }
      });
      if (result instanceof Problem) throw result;
      return result;
    }
    const b = validate(command, r.body);
    return transaction(db, async (c) => {
      if (b.op === "disconnect") {
        const me = await identify(c, t, digest, "probe");
        await revokeBindings(c, t, me.uid, me.id);
      }
      return run(c, await identify(c, t, digest), b);
    });
  });
  const sweep = setInterval(() => {
    void transaction(db, async (c) => {
      // Match the device-before-room lock order used for RPCs and revocations.
      await c.query(
        "DELETE FROM duet_device WHERE tenant=$1 AND (expires<=now() OR revoked)",
        [t],
      );
      await c.query(
        "DELETE FROM duet_room WHERE tenant=$1 AND expires<=now()",
        [t],
      );
      await c.query(
        "DELETE FROM duet_rate WHERE tenant=$1 AND until_at<=now()",
        [t],
      );
    }).catch(() => console.error("duet cleanup pending"));
  }, 60000);
  sweep.unref();
  app.addHook("onClose", async () => {
    clearInterval(sweep);
  });
}
