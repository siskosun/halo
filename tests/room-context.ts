import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { hash } from "../packages/domain/model.ts";
import { roomMaterial } from "../packages/domain/room.ts";

type Event = { seq: number; actor: string; kind: string; text: string };
const fixture = JSON.parse(
  await readFile(
    new URL("./fixtures/room-context.json", import.meta.url),
    "utf8",
  ),
);
const events: Event[] = fixture.scenario.events;
const hiddenTexts = new Set([
  "无关历史：午饭吃什么",
  "无关历史：面条",
  "加入前的问题",
  "已暂停说明",
]);

// 1. 合成样例逐步校验：单问只含本次问题；接力保留主题、补充与对方已公开回答。
for (const step of fixture.steps) {
  const result = roomMaterial(
    events.filter((e) => e.seq <= step.upToSeq),
    step.entry,
    {
      slot: step.slot,
      topicSeq: step.topicSeq,
      instructionSeq: step.instructionSeq,
      floorSeq: step.floorSeq,
    },
  );
  assert.deepEqual(result, step.expected, step.name);
  assert(
    result.every((e) => e.seq >= step.floorSeq),
    step.name + " floor",
  );
  assert(
    result.every((e) => !hiddenTexts.has(e.text)),
    step.name + " hidden",
  );
}
// 单问绝不混入早先已公开回答，换角色换词后仍只含最新问题。
const singleB = fixture.steps.find(
  (s: { name: string }) => s.name === "single-b-green",
);
assert.equal(singleB.entry, "single");
assert.deepEqual(
  singleB.expected.map((e: { text: string }) => e.text),
  ["B 问绿色"],
);
assert(!singleB.expected.some((e: { text: string }) => e.text === "B 答蓝色"));
// 8 条预算下仍优先保留主题、改向、补充与对方最近公开回答。
const redirect = fixture.steps.find(
  (s: { name: string }) => s.name === "relay-redirect-a-budget-eight",
);
assert.equal(redirect.expected.length, 8);
for (const text of [
  "讨论：配色方案",
  "B 改问户外",
  "补充：只谈室内",
  "B 针对户外回答",
])
  assert(redirect.expected.some((e: { text: string }) => e.text === text));
// 旧设备 DTO 仍是原五键。
assert.deepEqual(Object.keys(fixture.legacyJob).sort(), [
  "events",
  "jobId",
  "revision",
  "roomId",
  "slot",
]);
const singleFinal = fixture.steps.find(
  (s: { name: string }) => s.name === "single-a-after-discussion",
);
assert.deepEqual(fixture.legacyJob.events, singleFinal.expected);

// 2. 纯函数边界：未公开、已撤销、加入前与非公开种类不进入选材。
const publicOnly = roomMaterial(
  [
    { seq: 1, actor: "A", kind: "question", text: "主题" },
    { seq: 2, actor: "A", kind: "question", text: "补充" },
    { seq: 3, actor: "B", kind: "draft", text: "未公开草稿" },
    { seq: 4, actor: "B", kind: "withdrawn", text: "已撤销材料" },
    { seq: 5, actor: "B", kind: "paused", text: "已暂停" },
    { seq: 6, actor: "B", kind: "answer", text: "B 已公开" },
  ],
  "relay",
  { slot: "A", topicSeq: 1, instructionSeq: 2, floorSeq: 1 },
);
assert.deepEqual(
  publicOnly.map((e) => e.text),
  ["主题", "补充", "B 已公开"],
);
const belowFloor = roomMaterial(
  [
    { seq: 1, actor: "A", kind: "question", text: "加入前旧题" },
    { seq: 2, actor: "B", kind: "answer", text: "撤销共享旧答" },
    { seq: 3, actor: "A", kind: "question", text: "主题" },
    { seq: 4, actor: "A", kind: "question", text: "补充" },
    { seq: 5, actor: "B", kind: "answer", text: "公开回答" },
  ],
  "relay",
  { slot: "A", topicSeq: 3, instructionSeq: 4, floorSeq: 3 },
);
assert.deepEqual(
  belowFloor.map((e) => e.text),
  ["主题", "补充", "公开回答"],
);

// 3. 缺原题或下限越权时返回空，由派发层暂停且不建任务。
const core = [
  { seq: 1, actor: "A", kind: "question", text: "主题" },
  { seq: 2, actor: "A", kind: "question", text: "补充" },
  { seq: 3, actor: "B", kind: "answer", text: "答" },
];
const pick = (
  entry: "single" | "relay",
  slot: string,
  topicSeq: number | null,
  instructionSeq: number | null,
  floorSeq: number,
  list = core,
) => roomMaterial(list, entry, { slot, topicSeq, instructionSeq, floorSeq });
assert.deepEqual(
  pick("single", "A", 1, 2, 1).map((e) => e.seq),
  [2],
);
for (const bad of [
  pick("single", "A", 1, 99, 1),
  pick("single", "A", 1, 3, 1),
  pick("single", "A", 1, 2, 3),
  pick("single", "A", 1, null, 1),
  pick("relay", "A", 99, 2, 1),
  pick("relay", "A", 1, 99, 1),
  pick("relay", "A", null, 2, 1),
  pick("relay", "A", 1, null, 1),
  pick("relay", "A", 3, 2, 1),
  pick("relay", "A", 1, 3, 1),
  pick("relay", "A", 1, 2, 3),
  pick("relay", "A", 1, 2, 3, core.slice(0, 2)),
])
  assert.deepEqual(bad, []);

// 4. 4000 码点预算沿用 roomContext：优先级填充、超限截取前缀、去重升序。
const budget = roomMaterial(
  [
    { seq: 1, actor: "A", kind: "question", text: "主".repeat(800) },
    { seq: 2, actor: "A", kind: "question", text: "题".repeat(800) },
    { seq: 3, actor: "A", kind: "question", text: "补".repeat(800) },
    { seq: 4, actor: "B", kind: "answer", text: "答".repeat(1200) },
    { seq: 5, actor: "A", kind: "question", text: "旧".repeat(800) },
  ],
  "relay",
  { slot: "A", topicSeq: 1, instructionSeq: 2, floorSeq: 1 },
);
assert.deepEqual(
  budget.map((e) => e.seq),
  [1, 2, 3, 4, 5],
);
assert.equal(Array.from(budget.map((e) => e.text).join("")).length, 4000);
assert.equal(budget[0].text, "主".repeat(800));
assert.equal(budget[1].text, "题".repeat(800));
assert.equal(budget[2].text, "补".repeat(400));
assert.equal(budget[3].text, "答".repeat(1200));
assert.equal(budget[4].text, "旧".repeat(800));

// 5. 隔离库级验证：单问只装本次问题，接力保留公开上下文，旧 DTO 键不变。
const pg = await cluster("test-context-" + randomUUID());
try {
  const tenant = "fixture",
    tenantKey = "sample",
    chatId = "group",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_context"), tenant);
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
      // 只验证选材，不让一分钟 12 次调度上限干扰步骤。
      await sql(
        "UPDATE room_job SET scheduled_at=now()-interval '2 minutes' WHERE tenant=$1",
        tenant,
      );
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
    const post = (d: Device, payload: object) =>
      app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: {
          host: "127.0.0.1",
          authorization: "Bearer " + d.token,
        },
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
      assert.equal((await send("补充 加入前记录")).code, "recorded");
      assert.equal((await send("加入", "qa")).code, "joined");
      process.env.WB_ROOM_ENABLED = "true";
      const bind = { op: "room_bind", roomId, consent: true, mode: "review" };
      await rpc(a, { ...bind, slot: "A" });
      await rpc(b, { ...bind, slot: "B" });
      const ids = ["dev", "qa", "ops"];
      const bridge = () => new BridgeQueue(db, tenantKey);
      const info = async () =>
        (
          await sql(
            "SELECT * FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0];
      const poll = async (slot: "A" | "B") =>
        (await rpc(slot === "A" ? a : b, { op: "room_poll", roomId })).job;
      const submit = (job: any, text: string) =>
        post(job.slot === "A" ? a : b, {
          op: "room_result",
          roomId,
          jobId: job.jobId,
          revision: job.revision,
          status: "ok",
          text,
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
      async function complete(job: any, text: string) {
        assert.equal((await submit(job, text)).statusCode, 200);
        const finish = await claim(job);
        await finish();
        await finish();
      }
      async function deliver(slot: "A" | "B", text: string) {
        const job = await poll(slot);
        assert(job, "缺少 " + slot + " 的任务");
        assert.equal(job.slot, slot);
        assert(job.events.length <= 8);
        assert(
          job.events.every(
            (e: any, i: number) => !i || job.events[i - 1].seq < e.seq,
          ),
        );
        await complete(job, text);
        return job;
      }
      const texts = (job: any) =>
        job.events.map((e: { text: string }) => e.text);
      const seqOf = async (text: string) =>
        (
          await sql(
            "SELECT seq FROM room_event WHERE tenant=$1 AND room=$2 AND kind='question' AND text=$3",
            tenant,
            roomId,
            text,
          )
        )[0].seq;

      // 单问：A 蓝色。topic_seq=instruction_seq=本次问题，remaining=0，只含本题。
      assert.equal((await send("A 蓝色")).code, "queued");
      let room = await info();
      const blueSeq = await seqOf("蓝色");
      assert.equal(room.topic_seq, blueSeq);
      assert.equal(room.instruction_seq, blueSeq);
      assert.equal(room.remaining, 0);
      assert.equal(room.next_slot, "A");
      const blueJob = await poll("A");
      assert.deepEqual(Object.keys(blueJob).sort(), [
        "events",
        "jobId",
        "revision",
        "roomId",
        "slot",
      ]);
      assert.deepEqual(texts(blueJob), ["蓝色"]);
      await complete(blueJob, "蓝答");
      assert.deepEqual(
        await sql(
          "SELECT seq,actor,text FROM room_event WHERE tenant=$1 AND room=$2 AND kind='answer' ORDER BY seq",
          tenant,
          roomId,
        ),
        [{ seq: blueSeq + 1, actor: "A", text: "蓝答" }],
      );

      // 交换角色换词：B 绿色不混入已公开的蓝答与加入前记录。
      assert.equal((await send("B 绿色")).code, "queued");
      room = await info();
      const greenSeq = await seqOf("绿色");
      assert.equal(room.topic_seq, greenSeq);
      assert.equal(room.instruction_seq, greenSeq);
      assert.equal(room.remaining, 0);
      assert.equal(room.next_slot, "B");
      const greenJob = await deliver("B", "绿答");
      assert.deepEqual(texts(greenJob), ["绿色"]);
      assert(!texts(greenJob).includes("蓝答"));
      assert(!texts(greenJob).includes("加入前记录"));

      // A 换词再单问：仍只含最新问题。
      assert.equal((await send("A 只问蓝")).code, "queued");
      const changedJob = await deliver("A", "再答蓝");
      assert.deepEqual(texts(changedJob), ["只问蓝"]);

      // 补充替换空闲单问任务：忙时改向不更新 topic_seq，单问必须取 instruction_seq。
      assert.equal((await send("A 待修正原题")).code, "queued");
      const pendingSingle = await poll("A");
      assert.deepEqual(texts(pendingSingle), ["待修正原题"]);
      assert.equal((await send("补充 修正后的问题")).code, "queued");
      room = await info();
      const revisedSeq = await seqOf("修正后的问题");
      assert.equal(room.instruction_seq, revisedSeq);
      assert.equal(room.topic_seq, await seqOf("待修正原题"));
      assert.notEqual(room.topic_seq, room.instruction_seq);
      assert.equal(room.remaining, 0);
      const revisedJob = await deliver("A", "修正答复");
      assert.deepEqual(texts(revisedJob), ["修正后的问题"]);

      // 两轮接力：主题、有效补充、对方最近已公开回答；未公开投稿不进入材料。
      assert.equal((await send("讨论 2轮 主题选色")).code, "queued");
      room = await info();
      const topicSeq = await seqOf("主题选色");
      assert.equal(room.topic_seq, topicSeq);
      assert.equal(room.instruction_seq, topicSeq);
      assert.equal(room.remaining, 4);
      assert.equal(room.next_slot, "A");
      const aDraft = await poll("A");
      assert(texts(aDraft).includes("主题选色"));
      assert(!texts(aDraft).includes("加入前记录"));
      // 提交但未投递的回答仍在 outbox，未成为公开 answer。
      assert.equal((await submit(aDraft, "未公开第一轮")).statusCode, 200);
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2 AND text=$3",
            tenant,
            roomId,
            "未公开第一轮",
          )
        )[0].n,
        0,
      );
      assert.equal((await send("补充 只谈室内")).code, "queued");
      const aRevised = await poll("A");
      assert(texts(aRevised).includes("主题选色"));
      assert(texts(aRevised).includes("只谈室内"));
      assert(!texts(aRevised).includes("未公开第一轮"));
      await complete(aRevised, "A 第一轮");

      const bFirst = await poll("B");
      assert(texts(bFirst).includes("主题选色"));
      assert(texts(bFirst).includes("只谈室内"));
      assert(texts(bFirst).includes("A 第一轮"));
      assert(!texts(bFirst).includes("未公开第一轮"));
      await complete(bFirst, "B 第一轮");

      const aSecond = await poll("A");
      assert(texts(aSecond).includes("主题选色"));
      assert(texts(aSecond).includes("只谈室内"));
      assert(texts(aSecond).includes("A 第一轮"));
      assert(texts(aSecond).includes("B 第一轮"));
      await complete(aSecond, "A 第二轮");

      const bSecond = await poll("B");
      assert(texts(bSecond).includes("主题选色"));
      assert(texts(bSecond).includes("只谈室内"));
      assert(texts(bSecond).includes("A 第二轮"));
      assert(!texts(bSecond).includes("未公开第一轮"));
      await complete(bSecond, "B 第二轮");
      room = await info();
      assert.equal(room.remaining, 0);
      assert.equal(await poll("A"), null);
      assert.equal(await poll("B"), null);

      // 继承可见下限：撤销共享并前移 visible_from 后，旧事件不再进入单问或接力。
      const base = (
        await sql(
          "SELECT next_seq FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          roomId,
        )
      )[0].next_seq;
      await sql(
        "UPDATE room_member SET share_history=false,visible_from=$3 WHERE tenant=$1 AND room=$2 AND slot='B'",
        tenant,
        roomId,
        base + 1,
      );
      const floor = (
        await sql(
          "SELECT visible_from FROM room_member WHERE tenant=$1 AND room=$2 AND slot='B'",
          tenant,
          roomId,
        )
      )[0].visible_from;
      assert.equal(floor, base + 1);
      // 越权下限：单问原题落在下限之前，不派发任务并写入固定暂停说明。
      const deniedJobs = (
        await sql(
          "SELECT count(*)::int AS n FROM room_job WHERE tenant=$1 AND room=$2",
          tenant,
          roomId,
        )
      )[0].n;
      const denied = await send("A 越权单问");
      assert.equal(denied.code, "paused");
      assert.equal((await info()).state, "paused");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_job WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
        deniedJobs,
      );
      assert(
        (
          await sql(
            "SELECT 1 FROM room_event WHERE tenant=$1 AND room=$2 AND kind='paused' AND text=$3",
            tenant,
            roomId,
            "缺少公开原题，已暂停",
          )
        ).length === 1,
      );
      // 恢复下限后，新单问只含本题，且不含任何下限之前的旧材料。
      await sql(
        "UPDATE room_member SET visible_from=$3 WHERE tenant=$1 AND room=$2 AND slot='B'",
        tenant,
        roomId,
        base,
      );
      assert.equal((await send("继续")).code, "resumed");
      assert.equal((await send("A 新问生效")).code, "queued");
      const freshJob = await deliver("A", "新答");
      assert.deepEqual(texts(freshJob), ["新问生效"]);
      assert(freshJob.events.every((e: { seq: number }) => e.seq >= base));

      // 接力旧题缺失（题号落在下限前）或缺主题：继续时不派发并暂停。
      assert.equal((await send("讨论 接力缺题")).code, "queued");
      const relayJob = await poll("A");
      assert(texts(relayJob).includes("接力缺题"));
      const relaySeq = await seqOf("接力缺题");
      assert.equal((await send("暂停")).code, "paused");
      const jobsBeforeMissing = (
        await sql(
          "SELECT count(*)::int AS n FROM room_job WHERE tenant=$1 AND room=$2",
          tenant,
          roomId,
        )
      )[0].n;
      await sql(
        "UPDATE room SET instruction_seq=$3 WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
        blueSeq,
      );
      const refreshSeen = async () => {
        await poll("A");
        await poll("B");
      };
      await refreshSeen();
      const missingInstruction = await send("继续");
      assert.equal(missingInstruction.code, "paused");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_job WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
        jobsBeforeMissing,
      );
      assert.equal((await info()).state, "paused");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2 AND kind='paused' AND text=$3",
            tenant,
            roomId,
            "缺少公开原题，已暂停",
          )
        )[0].n,
        2,
      );
      // 补充说明：主题指向非提问事件（缺主题）同样不派发。
      const latestAnswer = (
        await sql(
          "SELECT seq FROM room_event WHERE tenant=$1 AND room=$2 AND kind='answer' ORDER BY seq DESC LIMIT 1",
          tenant,
          roomId,
        )
      )[0].seq;
      await sql(
        "UPDATE room SET topic_seq=$3,instruction_seq=$4 WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
        latestAnswer,
        relaySeq,
      );
      await refreshSeen();
      assert.equal((await send("继续")).code, "paused");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_job WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
        jobsBeforeMissing,
      );
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2 AND kind='paused' AND text=$3",
            tenant,
            roomId,
            "缺少公开原题，已暂停",
          )
        )[0].n,
        3,
      );
      console.log("单问选材、公开上下文接力、下限与缺题防护通过");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
