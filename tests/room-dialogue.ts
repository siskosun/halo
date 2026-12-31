import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { hash } from "../packages/domain/model.ts";
import { parseRoom, roomContext } from "../packages/domain/room.ts";
for (const text of ["讨论", "讨论 0轮 x", "讨论 4轮 x", "讨论 2轮", "补充"])
  assert.equal(parseRoom(text).kind, "invalid");
const long = roomContext(
  Array.from({ length: 10 }, (_, i) => ({
    seq: 10 - i,
    actor: "A",
    text: "😀".repeat(1200),
  })),
);
assert.equal(Array.from(long.map((e) => e.text).join("")).length, 4000);
assert.equal(long.length, 4);
const pg = await cluster("test-dialogue-" + randomUUID());
try {
  const tenant = "fixture",
    tenantKey = "sample",
    chatId = "group",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_rpc"), tenant);
  try {
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    const app = await application({ db, origin, demo: true });
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows;
    async function send(text: string, senderId = "dev") {
      const input = {
        tenantKey,
        chatId,
        text,
        senderId,
        messageId: randomUUID(),
        eventId: randomUUID(),
        createdAtMs: Date.now(),
      };
      await queue.enqueue(input);
      return queue.transaction((tx) =>
        queue.apply(
          tx,
          input,
          { tenant, uid: senderId, epoch: 1 },
          { tenantKey, chatId, uids: ["dev", "qa", "ops"] },
        ),
      );
    }
    async function device(uid: string) {
      const token = "xd_" + randomBytes(32).toString("base64url"),
        id = randomBytes(16).toString("hex");
      await sql(
        "INSERT INTO duet_device(tenant,id,token_hash,pub,uid,epoch,expires) VALUES($1,$2,$3,'fake',$4,1,now()+interval '1 hour')",
        tenant,
        id,
        hash(token),
        uid,
      );
      return { id, token };
    }
    type Device = Awaited<ReturnType<typeof device>>;
    const post = (d: Device, payload: object, server = app) =>
      server.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: "127.0.0.1", authorization: "Bearer " + d.token },
        payload,
      });
    async function rpc(d: Device, payload: object, status = 200) {
      const res = await post(d, payload);
      assert.equal(res.statusCode, status, res.body);
      return res.json();
    }
    try {
      const a = await device("dev"),
        b = await device("qa");
      const roomId = (await send("开房")).roomId!;
      assert.equal((await send("加入", "qa")).code, "joined");
      const bind = { op: "room_bind", roomId, consent: true, mode: "review" };
      process.env.WB_ROOM_ENABLED = "true";
      await rpc(a, { ...bind, slot: "A" });
      await rpc(b, { ...bind, slot: "B" });
      const ids = ["dev", "qa", "ops"];
      const bridge = () => new BridgeQueue(db, tenantKey);
      const info = async () => (await sql("SELECT * FROM room"))[0];
      const poll = async (slot: string) =>
        (await rpc(slot === "A" ? a : b, { op: "room_poll", roomId })).job;
      const submit = (job: any, text?: string) =>
        post(job.slot === "A" ? a : b, {
          op: "room_result",
          roomId,
          jobId: job.jobId,
          revision: job.revision,
          ...(text ? { status: "ok", text } : { status: "declined" }),
        });
      async function claim(job: any) {
        const ref = { id: job.jobId, room: roomId };
        const item = await bridge().transition(chatId, ref, ids, "claim");
        assert(item);
        assert(
          await bridge().transition(chatId, ref, ids, "check", item.attempts),
        );
        return () =>
          bridge().transition(
            chatId,
            ref,
            ids,
            "finish",
            item.attempts,
            "receipt",
          );
      }
      async function deliver(
        slot: string,
        text?: string,
        expected: string[] = [],
      ) {
        const job = await poll(slot);
        assert.equal(job.slot, slot);
        const events = job.events;
        assert(events.length <= 8);
        assert(
          events.every((e: any, i: number) => !i || events[i - 1].seq < e.seq),
        );
        for (const t of expected) assert(events.some((e: any) => e.text === t));
        assert.equal((await submit(job, text)).statusCode, 200);
        const finish = await claim(job);
        await finish();
        await finish();
        return job;
      }
      assert.equal((await send("补充 记录")).code, "recorded");
      assert.equal(await poll("A"), null);
      await send("B 单问");
      const single = await deliver("B", "单答");
      assert.deepEqual(
        single.events.map((e: any) => e.text),
        ["单问"],
      );
      assert.equal(await poll("A"), null);
      await send("讨论 2轮 主题");
      assert.equal((await send("讨论 重复")).code, "busy");
      const beforeMistake = await info();
      const original = await poll("A");
      assert.equal((await send("F 无此人")).code, "unbound");
      assert.deepEqual(await poll("A"), original);
      const afterMistake = await info();
      for (const key of [
        "state",
        "revision",
        "remaining",
        "next_slot",
        "instruction_seq",
        "topic_seq",
      ])
        assert.equal(afterMistake[key], beforeMistake[key]);
      await deliver("A", "A1", ["主题"]);
      await deliver("B", "B1", ["主题", "A1"]);
      await deliver("A", "A2", ["主题", "B1"]);
      await deliver("B", "结束", ["主题", "A2"]);
      assert.equal((await info()).remaining, 0);
      assert.equal(await poll("A"), null);
      await send("讨论 改向");
      await send("补充 排队", "qa");
      const stale = await poll("A");
      await send("补充 生成");
      assert.equal((await submit(stale, "草稿")).statusCode, 409);
      const draft = await poll("A");
      await submit(draft, "旧待发");
      await send("补充 待发");
      const sending = await poll("A");
      await submit(sending, "旧发送");
      const finish = await claim(sending);
      const input = {
        tenantKey,
        chatId,
        text: "补充 最新",
        senderId: "qa",
        messageId: randomUUID(),
        eventId: randomUUID(),
        createdAtMs: Date.now(),
      };
      await queue.enqueue(input);
      await finish();
      assert.equal((await info()).remaining, 2);
      assert.equal(await bridge().consume(input, ids), "queued");
      await finish();
      assert.deepEqual(
        await sql(
          "SELECT state,remote_id,needs_check FROM room_outbox WHERE id=$1",
          sending.jobId,
        ),
        [{ state: "cancelled", remote_id: "receipt", needs_check: true }],
      );
      assert.equal(
        (await sql("SELECT 1 FROM room_event WHERE text LIKE '旧%'")).length,
        0,
      );
      await deliver("A", "新A", ["改向", "最新"]);
      await deliver("B", "新B", ["最新", "新A"]);
      await send("讨论 限流");
      await send("B 转向");
      assert.equal((await info()).state, "paused");
      assert.equal((await sql("SELECT * FROM room_job")).length, 12);
      await sql("UPDATE room_job SET scheduled_at=now()-interval '2 minutes'");
      await send("补充 暂停期间", "qa");
      assert.equal(await poll("B"), null);
      assert.equal((await send("继续", "qa")).code, "denied");
      assert.equal((await send("继续")).code, "resumed");
      assert.equal((await send("继续")).code, "denied");
      await deliver("B", "改答", ["限流", "转向", "暂停期间"]);
      const swapped = await poll("A");
      assert.equal((await send("B 临时改向", "qa")).code, "queued");
      assert.equal(await poll("A"), null);
      assert.equal((await info()).remaining, 1);
      assert.equal((await send("A 回来")).code, "queued");
      const pending = await poll("A");
      assert.notEqual(swapped.jobId, pending.jobId);
      await Promise.all([submit(pending, "并发"), send("暂停", "qa")]);
      assert.equal((await info()).remaining, 1);
      await send("继续");
      assert.notEqual((await poll("A")).jobId, pending.jobId);
      await sql("UPDATE room_job SET scheduled_at=now()-interval '2 minutes'");
      for (const [status, notice] of [
        ["declined", "已拒绝答复"],
        ["blocked", "答复已拦截"],
        ["failed", "答复失败"],
        ["timeout", "领取超时，已暂停"],
        ["timeout-redirect", "领取超时，已暂停"],
      ]) {
        const job = await poll("A");
        if (status.startsWith("timeout")) {
          await sql("UPDATE room_job SET deadline=now() WHERE state='claimed'");
        } else {
          await rpc(a, {
            op: "room_result",
            roomId,
            jobId: job.jobId,
            revision: job.revision,
            status,
          });
          assert.equal((await info()).state, "paused");
        }
        if (status === "timeout-redirect" || status === "blocked")
          assert.equal((await send("B 先改向", "qa")).code, "paused");
        assert.equal((await send("补充 " + status, "qa")).code, "recorded");
        assert.equal((await send("B 改向", "qa")).code, "paused");
        assert.equal((await info()).state, "paused");
        assert.equal((await info()).remaining, 1);
        assert.equal((await info()).next_slot, "A");
        assert.equal(await poll("A"), null);
        assert.equal(await poll("B"), null);
        assert.equal((await send("继续", "qa")).code, "denied");
        const rows = await sql(
          "SELECT id FROM room_outbox WHERE text=$1 AND state='pending'",
          notice,
        );
        assert.equal(rows.length, 1);
        const finishNotice = await claim({ jobId: rows[0].id });
        if (status !== "blocked") await finishNotice();
        assert.equal((await send("继续")).code, "resumed");
        if (status === "blocked") await finishNotice();
        assert.equal((await info()).state, "active");
        const fresh = await poll("A");
        assert.notEqual(fresh.jobId, job.jobId);
        assert(fresh.events.some((e: any) => e.text === status));
        assert.equal((await info()).remaining, 1);
      }
      await sql(
        "UPDATE room_member SET seen=now()-interval '1 minute' WHERE slot='B'",
      );
      await queue.cleanup();
      assert.equal((await info()).state, "paused");
      assert.equal((await send("继续")).code, "paused");
      await poll("B");
      await send("继续");
      await sql("UPDATE duet_device SET revoked=true WHERE uid='qa'");
      await queue.cleanup();
      assert.equal((await send("继续")).code, "paused");
      await send("结束");
      assert.equal((await send("继续")).code, "closed");
      console.log("讨论接力与插话通过");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
