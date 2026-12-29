import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { roomContext, parseRoom } from "../packages/domain/room.ts";
import type { RoomInput, RoomResult } from "../packages/contracts/room.ts";

const question = "😀".repeat(800);
assert.equal(parseRoom("A " + question).kind, "question");
assert.equal(parseRoom("A " + question + "字").kind, "invalid");
const history = Array.from({ length: 10 }, (_, i) => ({
  seq: 10 - i,
  actor: "A",
  text: "短",
}));
assert.deepEqual(roomContext(history), history.slice(0, 8).reverse());
assert.deepEqual(
  roomContext(history.map((e) => ({ ...e, text: question }))).map((e) => e.seq),
  [6, 7, 8, 9, 10],
);

const pg = await cluster("test-room-" + randomUUID());
try {
  const db = new Store(await pg.database("wb_room_test"), "fixture");
  try {
    await db.migrate();
    const state = demoState();
    state.people.ops.name = state.people.qa.name;
    state.people.other.active = false;
    await db.init(state);
    const tenant = db.tenant,
      tenantKey = "sample",
      chatId = "group";
    const members = { tenantKey, chatId, uids: ["dev", "qa", "ops"] };
    const queue = new RoomQueue(db, tenantKey);
    const input = (
      text: string,
      senderId = "dev",
      chat = chatId,
    ): RoomInput => ({
      text,
      senderId,
      chatId: chat,
      tenantKey,
      messageId: randomUUID(),
      eventId: randomUUID(),
      createdAtMs: Date.now(),
    });
    const sender = (msg: RoomInput) => ({
      uid: msg.senderId,
      epoch: 1,
      tenant,
    });
    const apply = (msg: RoomInput, who = sender(msg), group = members) =>
      queue.transaction((tx) => queue.apply(tx, msg, who, group));
    async function send(text: string, uid = "dev", chat = chatId) {
      const msg = input(text, uid, chat);
      assert(await queue.enqueue(msg));
      return (await apply(msg, sender(msg), { ...members, chatId: chat })).code;
    }
    const rows = async (sql: string) => (await db.pool.query(sql)).rows;
    async function race(...msgs: RoomInput[]) {
      await Promise.all(msgs.map((msg) => queue.enqueue(msg)));
      return Promise.all(
        msgs.map(async (msg) => {
          let result: RoomResult = await apply(msg);
          if (result.code === "wait") result = await apply(msg);
          return result.code;
        }),
      );
    }
    const inactive = input("开房", "other");
    await queue.enqueue(inactive);
    assert.equal(
      (await apply(inactive, sender(inactive), { ...members, uids: ["other"] }))
        .code,
      "denied",
    );
    await assert.rejects(
      queue.enqueue({ ...inactive, tenantKey: "different" }),
    );
    for (const mode of ["chat", "tenant", "uid", "epoch", "member"]) {
      const msg = input("开房");
      await queue.enqueue(msg);
      const who = sender(msg),
        group = { ...members };
      if (mode === "chat") group.chatId = "elsewhere";
      if (mode === "tenant") who.tenant = "wrong";
      if (mode === "uid") who.uid = "qa";
      if (mode === "epoch") who.epoch = 2;
      if (mode === "member") group.uids = ["qa"];
      assert.equal((await apply(msg, who, group)).code, "denied");
    }
    assert.equal((await rows("SELECT * FROM room")).length, 0);
    assert.deepEqual((await race(input("开房"), input("开房"))).sort(), [
      "exists",
      "opened",
    ]);
    assert.equal((await rows("SELECT * FROM room")).length, 1);
    assert.equal(await send("A 单人"), "unbound");
    assert.equal(await send("A 跨群", "dev", "elsewhere"), "closed");
    const first = input("状态"),
      second = input("暂停后继续");
    assert.deepEqual(
      (await Promise.all([queue.enqueue(first), queue.enqueue(first)])).sort(),
      [false, true],
    );
    await queue.enqueue(second);
    assert.equal((await apply(second)).code, "wait");
    await assert.rejects(apply({ ...first, text: "结束" }), /mismatch/);
    const before = await rows("SELECT next_seq FROM room");
    await assert.rejects(
      queue.transaction(async (tx) => {
        await queue.apply(tx, first, sender(first), members);
        throw new Error("rollback");
      }),
      /rollback/,
    );
    assert.deepEqual(await rows("SELECT next_seq FROM room"), before);
    const [once, twice] = await Promise.all([apply(first), apply(first)]);
    assert.deepEqual(once, twice);
    assert.equal(once.seq, before[0].next_seq);
    assert.equal((await apply(second)).seq, once.seq! + 1);
    assert.equal((await apply(second)).code, "help");
    for (const cmd of [
      "@星环 结束",
      "【A · Codex】暂停",
      "结束\n暂停",
      "A问题",
    ])
      assert.equal(await send(cmd), "help");
    for (const cmd of ["A", "B   ", "A " + question + "a"])
      assert.equal(await send(cmd), "invalid");
    await db.pool
      .query(`INSERT INTO duet_device(tenant,id,uid,epoch,expires,token_hash,pub)
 VALUES('fixture','sample','dev',1,now()+interval '1 hour','fake','fake');
 UPDATE room_member SET consent=true,device='sample',seen=now()-interval '46 seconds'`);
    assert.equal(await send("A 离线"), "offline");
    await db.pool.query(
      "UPDATE room_member SET seen=now()-interval '44 seconds'",
    );
    assert.equal(await send("状态"), "status");
    assert.equal(
      (await rows("SELECT text FROM room_outbox ORDER BY seq DESC LIMIT 1"))[0]
        .text,
      (await rows("SELECT left(id,8) AS label FROM room"))[0].label +
        " A 就绪，B 未绑定",
    );
    await db.pool.query("UPDATE room_member SET seen=now()");
    assert.equal(await send("A " + question), "queued");
    await db.migrate();
    await db.migrate();
    const jobs = await rows("SELECT slot,events,state FROM room_job");
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].slot, "A");
    assert.equal(jobs[0].state, "pending");
    assert.deepEqual(
      jobs[0].events.map((e: { text: string }) => e.text),
      [question],
    );
    assert.equal(await send("A 再问"), "busy");
    assert.equal(await send("暂停"), "paused");
    assert.equal(
      (
        await rows(
          "SELECT * FROM room_outbox WHERE revision=1 AND state<>'cancelled'",
        )
      ).length,
      0,
    );
    assert.equal(await send("A 暂停中"), "paused");
    assert.equal(await send("继续"), "resumed");
    assert.deepEqual(await rows("SELECT state FROM room_job"), [
      { state: "cancelled" },
    ]);

    assert.deepEqual(
      (await race(input("加入", "qa"), input("加入", "ops"))).sort(),
      ["denied", "joined"],
    );
    const b = (await rows("SELECT uid FROM room_member WHERE slot='B'"))[0].uid;
    assert.equal(await send("结束", b === "qa" ? "ops" : "qa"), "denied");
    assert.equal(await send("结束", b), "denied");
    assert.equal(await send("B 请回答", b), "unbound");
    for (const update of [
      "revoked=true",
      "uid='qa'",
      "epoch=2",
      "expires=now()",
    ]) {
      await db.pool.query("UPDATE duet_device SET " + update);
      assert.equal(await send("A 不应派发", b), "unbound");
      await db.pool.query(
        "UPDATE duet_device SET uid='dev',epoch=1,revoked=false,expires=now()+interval '1 hour'",
      );
    }
    assert.equal(await send("A 换人问", b), "queued");
    assert.equal(await send("暂停", b), "paused");
    assert.equal(await send("继续", b), "denied");
    assert.equal(await send("继续"), "resumed");
    assert.equal(await send("退出", b), "paused");
    assert.equal(await send("继续"), "resumed");
    assert.equal(await send("A 再问", b), "denied");
    assert.equal(await send("结束"), "ended");
    assert.equal(await send("A 已结束"), "closed");
    assert.equal(await send("开房"), "opened");
    await db.pool.query(
      "UPDATE room_member SET consent=true,device='sample',seen=now() WHERE slot='A'",
    );
    assert.equal(await send("A 过期测试"), "queued");
    await queue.enqueue(input("还未处理"));
    await db.pool.query("UPDATE room SET expires=now()");
    await queue.cleanup();
    for (const table of [
      "room",
      "room_job",
      "room_member",
      "room_event",
      "room_outbox",
    ])
      assert.equal((await rows("SELECT * FROM " + table)).length, 0);
    assert.equal(
      (await rows("SELECT * FROM room_inbox WHERE input IS NOT NULL")).length,
      0,
    );
    assert.equal(await queue.enqueue(first), false);
    assert.deepEqual(await apply(first), once);
    await db.pool.query(
      "UPDATE room_inbox SET received=now()-interval '49 hours'",
    );
    await queue.cleanup();
    assert.equal((await rows("SELECT * FROM room_inbox")).length, 0);
    for (const cleanupFirst of [false, true]) {
      assert.equal(await send("开房"), "opened");
      const backlog = [input("开房"), input("暂停")];
      for (const msg of backlog) assert(await queue.enqueue(msg));
      await db.pool.query("UPDATE room SET expires=clock_timestamp()");
      const fresh = input("开房");
      assert(await queue.enqueue(fresh));
      if (cleanupFirst) await queue.cleanup();
      assert.deepEqual(await apply(backlog[0]), { code: "expired" });
      assert.deepEqual(
        await rows("SELECT message_id FROM room_inbox WHERE input IS NOT NULL"),
        [{ message_id: fresh.messageId }],
      );
      assert.equal((await rows("SELECT * FROM room")).length, 0);
      await queue.cleanup();
      const opened = await apply(fresh);
      assert.equal(opened.code, "opened");
      assert.equal(opened.seq, 1);
      for (const msg of backlog) {
        assert.equal(await queue.enqueue(msg), false);
        assert.deepEqual(await apply(msg), { code: "expired" });
      }
      assert.deepEqual(await rows("SELECT state,next_seq FROM room"), [
        { state: "active", next_seq: 2 },
      ]);
      await db.pool.query("UPDATE room SET expires=clock_timestamp()");
      await queue.cleanup();
    }
    console.log("房间并发、回滚、隔离、授权、停止与清理通过");
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
