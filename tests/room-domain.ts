import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { roomContext, parseRoom, roomHint } from "../packages/domain/room.ts";
import type { RoomInput, RoomResult } from "../packages/contracts/room.ts";

const question = "😀".repeat(800);
assert.equal(parseRoom("A " + question).kind, "question");
assert.equal(parseRoom("A " + question + "字").kind, "invalid");
// parseRoom 保持原语义：半角空格、全角空格、制表符都算分隔符。
for (const text of ["A 问题", "A　问题", "A\t问题"])
  assert.deepEqual(parseRoom(text), {
    kind: "question",
    slot: "A",
    question: "问题",
  });
assert.deepEqual(parseRoom("讨论　主题"), {
  kind: "discussion",
  question: "主题",
  rounds: 1,
});
assert.deepEqual(parseRoom("补充\t内容"), {
  kind: "supplement",
  question: "内容",
});
// 只有槽位/命令/轮数：parseRoom 仍为 invalid，提示指明缺少问题。
for (const text of ["A", "A　", "B   ", "B\t", "讨论", "补充", "讨论 2轮"]) {
  assert.deepEqual(parseRoom(text), { kind: "invalid" }, text);
  assert.deepEqual(
    roomHint(text),
    {
      kind: "empty_question",
      example: text.startsWith("讨论")
        ? "讨论 给虚构活动起名"
        : text.startsWith("补充")
          ? "补充 名称必须包含海字"
          : "A 请只回答蓝色",
    },
    text,
  );
}
// 普通英文、闲聊和无法识别的输入不误判为点名错误，回退通用帮助。
for (const text of [
  "hello",
  "Can you help",
  "About the plan",
  "just chatting",
]) {
  assert.deepEqual(parseRoom(text), { kind: "help" }, text);
  assert.equal(roomHint(text), undefined, text);
}
for (const [text, example] of [
  ["A问题", "A 请只回答蓝色"],
  ["A：问题", "A 请只回答蓝色"],
  ["A、问题", "A 请只回答蓝色"],
  ["A请只回答蓝色", "A 请只回答蓝色"],
  ["讨论主题", "讨论 给虚构活动起名"],
  ["补充内容", "补充 名称必须包含海字"],
] as const) {
  assert.deepEqual(parseRoom(text), { kind: "help" }, text);
  assert.deepEqual(
    roomHint(text),
    { kind: "missing_separator", example },
    text,
  );
}
for (const text of ["@_user_2 请只回答蓝色", "@A 请只回答蓝色", "@B 问题"])
  assert.deepEqual(
    roomHint(text),
    { kind: "wrong_mention", example: "A 请只回答蓝色" },
    text,
  );
for (const text of [
  "讨论 4轮 x",
  "讨论 0轮 x",
  "讨论 1.5轮 x",
  "讨论 +2轮 x",
]) {
  assert.deepEqual(parseRoom(text), { kind: "invalid" }, text);
  assert.deepEqual(
    roomHint(text),
    { kind: "invalid_rounds", example: "讨论 2轮 给虚构活动起名" },
    text,
  );
}
assert.deepEqual(roomHint("A 请" + "字".repeat(800)), {
  kind: "too_long",
  example: "请控制在 1–800 字",
});
// 合法命令与非点名类文本不产生针对性提示。
for (const text of [
  "@星环 结束",
  "【A · Codex】暂停",
  "结束\n暂停",
  "随便聊聊",
  "A 问题",
  "开房",
])
  assert.equal(roomHint(text), undefined, text);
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
    const jobCount = async () =>
      (await rows("SELECT count(*)::int AS n FROM room_job"))[0].n as number;
    const outboxCount = async () =>
      (await rows("SELECT count(*)::int AS n FROM room_outbox"))[0].n as number;
    const lastOutbox = async () =>
      (await rows("SELECT text FROM room_outbox ORDER BY seq DESC LIMIT 1"))[0]
        .text as string;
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
    assert.equal(
      await lastOutbox(),
      "A 未绑定，未派发。当前已选：A；例：A 请只回答蓝色",
    );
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
    // 无效命令与普通文本零派发，回执含示例、提及引导和按 position 的已选槽位。
    for (const [cmd, kind, code, example] of [
      ["A", "empty_question", "invalid", "A 请只回答蓝色"],
      ["A　", "empty_question", "invalid", "A 请只回答蓝色"],
      ["A问题", "missing_separator", "help", "A 请只回答蓝色"],
      ["@_user_2 问题", "wrong_mention", "help", "A 请只回答蓝色"],
      ["hello", undefined, "help", "A 请只回答蓝色"],
    ] as const) {
      assert.equal(roomHint(cmd)?.kind, kind, cmd);
      assert.equal(await send(cmd), code, cmd);
      const text = await lastOutbox();
      assert.ok(text.includes(example), cmd + ": " + text);
      assert.ok(text.includes("飞书提及菜单"), cmd + ": " + text);
      assert.ok(text.includes("A/B 是普通文本"), cmd + ": " + text);
      assert.ok(text.includes("当前已选：A"), cmd + ": " + text);
      assert.equal(await jobCount(), 0, cmd);
    }
    // 未授权发送者的指令保持静默：denied，不新增事件或回执。
    const silentOutbox = await outboxCount();
    const silentEvents = (
      await rows("SELECT count(*)::int AS n FROM room_event")
    )[0].n;
    for (const cmd of ["A问题", "A", "hello"])
      assert.equal(await send(cmd, "other"), "denied", cmd);
    assert.equal(await outboxCount(), silentOutbox);
    assert.equal(
      (await rows("SELECT count(*)::int AS n FROM room_event"))[0].n,
      silentEvents,
    );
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
    // 进行中的任务不受格式错误提示影响：不取消、不新增派发。
    for (const [cmd, code] of [
      ["A问题", "help"],
      ["@_user_2 问题", "help"],
      ["A　", "invalid"],
      ["hello", "help"],
    ] as const) {
      assert.equal(await send(cmd), code, cmd);
      assert.equal(await jobCount(), 1, cmd);
      assert.deepEqual(await rows("SELECT state FROM room_job"), [
        { state: "pending" },
      ]);
    }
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

    // 半角/全角空格与制表符都按合法点名处理：每次恰派发 1 个任务，只派一次。
    for (const [cmd, expected] of [
      ["A　问题", "问题"],
      ["A\t问题", "问题"],
    ] as const) {
      const beforeIds = new Set(
        (await rows("SELECT id FROM room_job")).map((r) => r.id),
      );
      const beforeCount = await jobCount();
      assert.equal(await send(cmd), "queued", cmd);
      assert.equal(await jobCount(), beforeCount + 1, cmd);
      const created = (
        await rows("SELECT id,slot,state,events FROM room_job")
      ).filter((r) => !beforeIds.has(r.id));
      assert.equal(created.length, 1, cmd);
      assert.equal(created[0].slot, "A", cmd);
      assert.equal(created[0].state, "pending", cmd);
      assert.deepEqual(
        created[0].events.map((e: { text: string }) => e.text),
        [expected],
        cmd,
      );
      assert.equal(await send("暂停"), "paused");
      assert.equal(await send("继续"), "resumed");
    }
    // 同一 messageId 重复事件：入队返回 false、apply 重放同一结果、job/outbox 不新增。
    {
      const dup = input("A　重复事件");
      const beforeIds = new Set(
        (await rows("SELECT id FROM room_job")).map((r) => r.id),
      );
      const beforeOutbox = await outboxCount();
      assert.equal(await queue.enqueue(dup), true);
      assert.equal(await queue.enqueue(dup), false);
      const onceReply = await apply(dup);
      assert.equal(onceReply.code, "queued");
      assert.equal(await jobCount(), beforeIds.size + 1);
      assert.equal(await outboxCount(), beforeOutbox + 1);
      assert.equal(await queue.enqueue(dup), false);
      assert.deepEqual(await apply(dup), onceReply);
      assert.equal(await jobCount(), beforeIds.size + 1);
      assert.equal(await outboxCount(), beforeOutbox + 1);
      const created = (await rows("SELECT id FROM room_job")).filter(
        (r) => !beforeIds.has(r.id),
      );
      assert.equal(created.length, 1);
      assert.equal(await send("暂停"), "paused");
      assert.equal(await send("继续"), "resumed");
    }

    assert.deepEqual(
      (await race(input("加入", "qa"), input("加入", "ops"))).sort(),
      ["denied", "joined"],
    );
    const b = (await rows("SELECT uid FROM room_member WHERE slot='B'"))[0].uid;
    assert.equal(await send("结束", b === "qa" ? "ops" : "qa"), "denied");
    assert.equal(await send("结束", b), "denied");
    assert.equal(await send("B 请回答", b), "unbound");
    assert.equal(
      await lastOutbox(),
      "B 未绑定，未派发。当前已选：A、B；例：A 请只回答蓝色",
    );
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
