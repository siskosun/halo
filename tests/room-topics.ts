import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { z } from "zod";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { hash } from "../packages/domain/model.ts";
import {
  collabPublicEvent,
  collabRequest,
  controlRequest,
} from "../packages/contracts/room-collab.ts";
import {
  commitPublicEvent,
  defaultTopicId,
  topicsEnabled,
} from "../packages/db/room-topics.ts";

// B01 (#152) 话题与公开事件唯一记录：隔离集群、全部虚构数据。
// 覆盖：开关隔离、旧库升级与重跑、同房多题交替、来源隔离与权限、
// 切题不结束旧任务、pending/uncertain 不当成功、到期与跨日。

// ---------- 0. 纯函数：开关交集与默认题映射 ----------
// 默认题 id 须是带 RFC 9562/4122 版本位（3）与变体位（10xx）的确定性 UUID，
// 才能通过冻结合同里的 z.uuid() 校验（此前原始 md5 只有约 21/200 通过）。
const rfcTopicId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
assert.match(defaultTopicId("fixture", "room1"), rfcTopicId);
const seeds = new Set<string>();
for (let i = 0; i < 200; i++) {
  const id = defaultTopicId("seed-tenant-" + (i % 5), "seed-room-" + i);
  assert.match(id, rfcTopicId, "默认题 id 须带版本 3 与 10xx 变体位: " + id);
  assert(z.uuid().safeParse(id).success, "z.uuid() 须接受默认题 id: " + id);
  seeds.add(id);
}
assert.equal(seeds.size, 200, "200 个房间的默认题映射须互不相同");
const defaultTopic = defaultTopicId("fixture", "room1");
const sampleRoom = "00000000-0000-4000-8000-000000000001";
const defaultEvent = collabPublicEvent.safeParse({
  seq: 1,
  topicId: defaultTopic,
  author: { kind: "member", uid: "dev" },
  kind: "question",
  text: "默认题提问",
  createdAtMs: 1,
  delivery: "delivered",
});
assert(
  defaultEvent.success,
  "默认题事件须通过 collabPublicEvent: " +
    JSON.stringify(defaultEvent.error?.issues),
);
const requestWithDefault = collabRequest.safeParse({
  roomId: sampleRoom,
  topicId: defaultTopic,
  requestId: "req-1",
  expectedRevision: 1,
  mode: "solo",
  question: "默认题提问",
  targets: [{ uid: "dev" }],
});
assert(
  requestWithDefault.success,
  "默认题须通过 collabRequest: " +
    JSON.stringify(requestWithDefault.error?.issues),
);
const controlWithDefault = controlRequest.safeParse({
  roomId: sampleRoom,
  topicId: defaultTopic,
  requestId: "ctl-1",
  expectedRevision: 1,
  action: "pause",
});
assert(
  controlWithDefault.success,
  "默认题须通过 controlRequest: " +
    JSON.stringify(controlWithDefault.error?.issues),
);
assert.equal(
  defaultTopicId("fixture", "room1"),
  defaultTopicId("fixture", "room1"),
);
assert.notEqual(
  defaultTopicId("fixture", "room1"),
  defaultTopicId("fixture", "room2"),
);
assert.notEqual(
  defaultTopicId("fixture", "room1"),
  defaultTopicId("another", "room1"),
);
for (const env of [
  {},
  { WB_ROOM_COLLAB_V1: "false" },
  { WB_ROOM_COLLAB_V1: "1" },
  { WB_ROOM_COLLAB_V1: "TRUE" },
  { WB_ROOM_COLLAB_V1: " true " },
  { WB_ROOM_COLLAB_V1: "true" },
  { WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "1" },
  { WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "TRUE" },
  {
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
    WB_ROOM_AGENTS_V2: "false",
  },
  { WB_ROOM_ENABLED: "true" },
]) {
  assert.equal(topicsEnabled(env), false, JSON.stringify(env));
}
assert.equal(
  topicsEnabled({ WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true" }),
  true,
);
assert.equal(
  topicsEnabled({
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
    WB_ROOM_AGENTS_V2: "true",
  }),
  true,
);
console.log("开关交集与默认题映射通过");

const pg = await cluster("test-topics-" + randomUUID());
try {
  // ---------- 1. 旧库升级：无 room_topic 的旧结构 + 旧行，再跑迁移两次 ----------
  const baseMigrations = [
    "001_community.sql",
    "002_index.sql",
    "003_oauth_broker.sql",
    "004_agent_profiles.sql",
    "005_commons_spaces.sql",
    "006_rate_limits.sql",
    "007_publish_spaces.sql",
    "008_security_hardening.sql",
    "009_notice_cursor_seq.sql",
    "010_session_absolute_until.sql",
    "011_usage_gate.sql",
    "012_write_budgets.sql",
    "013_projection_indexes.sql",
    "014_source_keys.sql",
    "duet_v1.sql",
    "room_v1.sql",
    "room_rpc.sql",
    "room_bridge.sql",
    "room_dialogue.sql",
    "room_web.sql",
    "room_agents.sql",
  ];
  const legacy = new Client({
    connectionString: await pg.database("wb_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of baseMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const hasTopic = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name='room_topic'",
    );
    assert.equal(hasTopic.rowCount, 0, "旧库不应已有 room_topic");
    await legacy.query("INSERT INTO workspace(tenant) VALUES('fixture')");
    await legacy.query(
      `INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,next_seq,revision,expires)
       VALUES('fixture','legacy-room','legacy-chat','dev','["dev","qa"]',4,2,now()+interval '10 hours')`,
    );
    await legacy.query(
      `INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from)
       VALUES('fixture','legacy-room','dev',1,'A','host',1),('fixture','legacy-room','qa',1,'B','member',1)`,
    );
    await legacy.query(
      `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision)
       VALUES('fixture','legacy-room',1,'A','opened','已开房',1),
             ('fixture','legacy-room',2,'B','joined','已加入 B',1),
             ('fixture','legacy-room',3,'A','question','旧问题',1)`,
    );
    const topicSql = readFileSync("migrations/room_topics.sql", "utf8");
    await legacy.query(topicSql);
    await legacy.query(topicSql);
    const defaultId = defaultTopicId("fixture", "legacy-room");
    assert.match(defaultId, rfcTopicId, "默认题映射须为 RFC 9562 v3 UUID");
    const sqlId = (
      await legacy.query<{ id: string }>(
        "SELECT room_default_topic_id('fixture','legacy-room')::text AS id",
      )
    ).rows[0].id;
    assert.equal(defaultId, sqlId, "TS 与 SQL 默认题映射须一致");
    const topics = await legacy.query(
      "SELECT id::text,title,owner,revision,state,created_at,expires=(SELECT expires FROM room WHERE tenant='fixture' AND id='legacy-room') AS same FROM room_topic WHERE tenant='fixture' AND room='legacy-room'",
    );
    assert.equal(topics.rowCount, 1, "重跑不得产生重复默认题");
    assert.equal(topics.rows[0].id, defaultId);
    assert.equal(topics.rows[0].title, "默认话题");
    assert.equal(topics.rows[0].owner, "dev");
    assert.equal(topics.rows[0].revision, 1);
    assert.equal(topics.rows[0].state, "active");
    assert.equal(topics.rows[0].created_at, null, "旧题 created_at 不得编造");
    assert.equal(topics.rows[0].same, true, "默认题 expires 等于 room.expires");
    const oldEvents = await legacy.query(
      "SELECT seq,topic_id::text,author_uid,created_at FROM room_event WHERE tenant='fixture' AND room='legacy-room' AND seq<=3 ORDER BY seq",
    );
    assert.equal(oldEvents.rowCount, 3);
    for (const row of oldEvents.rows) {
      assert.equal(row.topic_id, defaultId, "旧事件回填到默认题");
      assert.equal(row.author_uid, null, "旧事件 author_uid 保持 NULL");
      assert.equal(row.created_at, null, "旧事件 created_at 保持 NULL");
    }
    const notNull = await legacy.query(
      "SELECT attnotnull FROM pg_attribute WHERE attrelid='room_event'::regclass AND attname='topic_id'",
    );
    assert.equal(notNull.rows[0].attnotnull, true);
    const index = await legacy.query(
      "SELECT 1 FROM pg_indexes WHERE indexname='room_event_topic'",
    );
    assert.equal(index.rowCount, 1);
    // room_open / room_busy 语义不变
    await assert.rejects(
      legacy.query(
        "INSERT INTO room(tenant,id,chat_id,owner,members_snapshot) VALUES('fixture','legacy-room-2','legacy-chat','dev','[]')",
      ),
      /room_open/,
    );
    const agent = (
      await legacy.query<{ agent_id: string }>(
        "SELECT agent_id FROM room_agent WHERE tenant='fixture' AND room='legacy-room' AND alias='A'",
      )
    ).rows[0];
    const insertJob = (id: string) =>
      legacy.query(
        "INSERT INTO room_job(tenant,id,room,revision,slot,events,device,agent_id) VALUES('fixture',$1,'legacy-room',1,'A','[]','dev',$2)",
        [id, agent.agent_id],
      );
    await insertJob("legacy-job-1");
    await assert.rejects(insertJob("legacy-job-2"), /room_busy/);
    // 触发器：默认归属、created_at 只写新行、author_uid 仅在槽位唯一命中时写入
    const inserted = await legacy.query(
      `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision)
       VALUES('fixture','legacy-room',4,'B','answer','新答复',2),
             ('fixture','legacy-room',5,'system','paused','已暂停',2),
             ('fixture','legacy-room',6,'member','joined','已加入',2)
       RETURNING seq,topic_id::text,author_uid,created_at IS NOT NULL AS dated`,
    );
    const bySeq = new Map(inserted.rows.map((row) => [row.seq, row]));
    assert.equal(bySeq.get(4).topic_id, defaultId);
    assert.equal(bySeq.get(4).author_uid, "qa");
    assert.equal(bySeq.get(4).dated, true);
    assert.equal(bySeq.get(5).author_uid, null, "system 不猜测作者");
    assert.equal(bySeq.get(6).author_uid, null, "member 不猜测作者");
    // 新房：触发器惰性补默认题
    await legacy.query(
      "INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,expires) VALUES('fixture','fresh-room','fresh-chat','dev','[]',now()+interval '5 hours')",
    );
    const fresh = await legacy.query(
      "INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision) VALUES('fixture','fresh-room',1,'A','opened','已开房',1) RETURNING topic_id::text,author_uid",
    );
    assert.equal(
      fresh.rows[0].topic_id,
      defaultTopicId("fixture", "fresh-room"),
    );
    assert.equal(fresh.rows[0].author_uid, null, "无成员记录不编造作者");
    const freshTopic = await legacy.query(
      "SELECT created_at,expires=(SELECT expires FROM room WHERE tenant='fixture' AND id='fresh-room') AS same FROM room_topic WHERE tenant='fixture' AND room='fresh-room'",
    );
    assert.equal(freshTopic.rowCount, 1);
    assert.equal(freshTopic.rows[0].created_at, null);
    assert.equal(freshTopic.rows[0].same, true);
    // 跨房、跨租户的显式 topic_id 被拒
    await assert.rejects(
      legacy.query(
        "INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,topic_id) VALUES('fixture','legacy-room',7,'A','answer','跨房',2,$1)",
        [defaultTopicId("fixture", "fresh-room")],
      ),
      /room topic does not belong to this room/,
    );
    await legacy.query("INSERT INTO workspace(tenant) VALUES('another')");
    await legacy.query(
      "INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,expires) VALUES('another','other-room','other-chat','u','[]',now()+interval '5 hours')",
    );
    await legacy.query(
      "INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision) VALUES('another','other-room',1,'A','opened','已开房',1)",
    );
    await assert.rejects(
      legacy.query(
        "INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,topic_id) VALUES('fixture','legacy-room',7,'A','answer','跨租户',2,$1)",
        [defaultTopicId("another", "other-room")],
      ),
      /room topic does not belong to this room/,
    );
    // 重跑仍幂等
    const before = await legacy.query(
      "SELECT (SELECT count(*) FROM room_topic)::int AS topics,(SELECT count(*) FROM room_event)::int AS events",
    );
    await legacy.query(topicSql);
    const after = await legacy.query(
      "SELECT (SELECT count(*) FROM room_topic)::int AS topics,(SELECT count(*) FROM room_event)::int AS events",
    );
    assert.deepEqual(after.rows[0], before.rows[0]);
    assert.equal(before.rows[0].topics, 3);
    console.log("旧库升级与迁移重跑通过");
  } finally {
    await legacy.end();
  }

  // 已跑过旧版原始 md5 映射的库：默认题与事件须升级到同一个 RFC v3 id。
  const rawmap = new Client({
    connectionString: await pg.database("wb_rawmap"),
  });
  await rawmap.connect();
  try {
    await rawmap.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of baseMigrations)
      await rawmap.query(readFileSync("migrations/" + file, "utf8"));
    await rawmap.query("INSERT INTO workspace(tenant) VALUES('fixture')");
    await rawmap.query(
      "INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,next_seq,revision,expires) VALUES('fixture','raw-room','raw-chat','dev','[\"dev\"]',3,1,now()+interval '10 hours')",
    );
    await rawmap.query(
      `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision)
       VALUES('fixture','raw-room',1,'A','opened','已开房',1)`,
    );
    const rawOld = (
      await rawmap.query<{ id: string }>(
        "SELECT md5('room-default-topic:'||'fixture'||':'||'raw-room')::uuid::text AS id",
      )
    ).rows[0].id;
    const rawNew = defaultTopicId("fixture", "raw-room");
    assert.notEqual(rawOld, rawNew, "样例的原始 md5 与 RFC 映射应不同");
    // 旧候选迁移留下的形态：无版本位的原始 md5 id + 已存在的延迟外键。
    await rawmap.query(`
      CREATE TABLE room_topic (
        tenant text NOT NULL, room text NOT NULL, id uuid NOT NULL, title text NOT NULL,
        owner text NOT NULL, revision integer NOT NULL DEFAULT 1,
        state text NOT NULL DEFAULT 'active' CHECK(state IN ('active','ended')),
        created_at timestamptz, expires timestamptz NOT NULL,
        PRIMARY KEY(tenant,room,id),
        FOREIGN KEY(tenant,room) REFERENCES room(tenant,id) ON DELETE CASCADE
      );
      ALTER TABLE room_event
        ADD COLUMN topic_id uuid, ADD COLUMN author_uid text, ADD COLUMN created_at timestamptz;
      UPDATE room_event SET topic_id=md5('room-default-topic:'||tenant||':'||room)::uuid;
      ALTER TABLE room_event ALTER COLUMN topic_id SET NOT NULL;
      INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
      SELECT r.tenant,r.id,md5('room-default-topic:'||r.tenant||':'||r.id)::uuid,
             '默认话题',r.owner,1,'active',NULL,r.expires FROM room r;
      ALTER TABLE room_event ADD CONSTRAINT room_event_topic_fkey
        FOREIGN KEY(tenant,room,topic_id) REFERENCES room_topic(tenant,room,id)
        DEFERRABLE INITIALLY DEFERRED;
    `);
    const rawTopicSql = readFileSync("migrations/room_topics.sql", "utf8");
    await rawmap.query(rawTopicSql);
    const movedTopic = await rawmap.query(
      "SELECT id::text FROM room_topic WHERE tenant='fixture' AND room='raw-room'",
    );
    assert.equal(movedTopic.rowCount, 1, "旧映射默认题须升级成一条 RFC 默认题");
    assert.equal(movedTopic.rows[0].id, rawNew);
    const movedEvent = await rawmap.query(
      "SELECT topic_id::text,author_uid,created_at FROM room_event WHERE tenant='fixture' AND room='raw-room' AND seq=1",
    );
    assert.equal(movedEvent.rows[0].topic_id, rawNew, "旧事件须跟随默认题");
    assert.equal(movedEvent.rows[0].author_uid, null);
    assert.equal(movedEvent.rows[0].created_at, null);
    await rawmap.query(rawTopicSql);
    const stable = await rawmap.query(
      "SELECT (SELECT count(*)::int FROM room_topic WHERE tenant='fixture' AND room='raw-room') AS topics,(SELECT count(*)::int FROM room_event WHERE tenant='fixture' AND room='raw-room') AS events",
    );
    assert.deepEqual(stable.rows[0], { topics: 1, events: 1 });
    console.log("旧 md5 映射升级到 RFC 默认题通过");
  } finally {
    await rawmap.end();
  }

  // ---------- 2. 主库：空库迁移两次 ----------
  const tenant = "fixture",
    tenantKey = "sample",
    chatId = "group",
    origin = "http://127.0.0.1";
  const url = await pg.database("wb_room_topics");
  const db = new Store(url, tenant);
  try {
    await db.migrate();
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows;
    process.env.WB_ROOM_ENABLED = "true";
    delete process.env.WB_ROOM_COLLAB_V1;
    delete process.env.WB_ROOM_AGENTS_V2;
    let roster = ["dev", "qa", "ops", "lead"];
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: { tenantKey, listMembers: async () => roster },
    });
    const bridge = () => new BridgeQueue(db, tenantKey);
    async function send(text: string, senderId = "dev", chat = chatId) {
      const input = {
        tenantKey,
        chatId: chat,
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
          { tenantKey, chatId: chat, uids: [...roster] },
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
    const rpc = (d: Device, payload: object, server = app, status = 200) =>
      server
        .inject({
          method: "POST",
          url: "/duet/rpc",
          headers: { host: "127.0.0.1", authorization: "Bearer " + d.token },
          payload,
        })
        .then((res) => {
          assert.equal(res.statusCode, status, res.body);
          return res.json();
        });
    async function login(uid: string, server = app) {
      const res = await server.inject({
        method: "POST",
        url: "/auth/demo",
        headers: { host: "127.0.0.1", origin },
        payload: { uid },
      });
      assert.equal(res.statusCode, 200, res.body);
      return {
        host: "127.0.0.1",
        origin,
        cookie: res.cookies.map((c) => c.name + "=" + c.value).join("; "),
        "x-wb-csrf": res.json().csrf,
      };
    }
    async function flush(
      fail = false,
      chat = chatId,
      members: string[] = [...roster],
    ) {
      const q = bridge();
      const ref = await q.next(chat);
      assert(ref);
      const o = await q.transition(chat, ref, members, "claim");
      assert(o);
      assert(await q.transition(chat, ref, members, "check", o.attempts));
      await q.transition(
        chat,
        ref,
        members,
        "finish",
        o.attempts,
        fail ? undefined : "receipt",
      );
      return o.text;
    }
    const get = (url: string, h: Record<string, string>, server = app) =>
      server.inject({ method: "GET", url, headers: h });
    const post = (
      url: string,
      payload: object,
      h: Record<string, string>,
      server = app,
    ) => server.inject({ method: "POST", url, headers: h, payload });
    const empty404 = (
      res: { statusCode: number; body: string },
      label: string,
    ) => {
      assert.equal(res.statusCode, 404, label + ": " + res.body);
      assert.equal(res.body, "", label + " 响应体须为空");
    };
    const rev = async (roomId: string) =>
      (
        await sql(
          "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          roomId,
        )
      )[0]?.revision;
    async function commit(
      roomId: string,
      topicId: string | null,
      actor: string,
      kind: string,
      text: string,
      authorUid?: string | null,
    ) {
      return queue.transaction(async (tx) => {
        await tx.query(
          "SELECT 1 FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE",
          [tenant, roomId],
        );
        return commitPublicEvent(tx, {
          tenant,
          room: roomId,
          topicId,
          actor,
          kind,
          text,
          revision: 1,
          authorUid,
        });
      });
    }
    try {
      // ---------- 3. 主房间：开关隔离与旧响应不变 ----------
      const roomId = (await send("开房")).roomId!;
      assert.equal((await send("加入", "qa")).code, "joined");
      const a = await device("dev"),
        b = await device("qa");
      const bind = { op: "room_bind", roomId, consent: true, mode: "review" };
      await rpc(a, { ...bind, slot: "A" });
      await rpc(b, { ...bind, slot: "B" });
      const headers = await login("dev");
      const path = "/rooms/" + roomId;
      const room = async (id = roomId) =>
        (
          await sql("SELECT * FROM room WHERE tenant=$1 AND id=$2", tenant, id)
        )[0];
      const expiresAtMs = Math.floor(
        new Date((await room()).expires).getTime(),
      );

      const baseline = await get(path + "/events", headers);
      assert.equal(baseline.statusCode, 200, baseline.body);
      assert.deepEqual(Object.keys(baseline.json()).sort(), [
        "hasMore",
        "items",
        "nextAfter",
      ]);
      for (const item of baseline.json().items)
        assert.deepEqual(Object.keys(item).sort(), [
          "actor",
          "delivery",
          "kind",
          "seq",
          "source",
          "text",
        ]);
      const askTopic = {
        requestId: "topic-off",
        expectedRevision: 1,
        title: "开关关闭",
      };
      for (const value of [undefined, "false", "1", "TRUE", " true ", "yes"]) {
        if (value === undefined) delete process.env.WB_ROOM_COLLAB_V1;
        else process.env.WB_ROOM_COLLAB_V1 = value;
        empty404(await get(path + "/topics", headers), "关闭时列题 " + value);
        empty404(
          await post(path + "/topics", askTopic, headers),
          "关闭时建题 " + value,
        );
        assert.equal(
          (await get(path + "/events?topicId=" + randomUUID(), headers))
            .statusCode,
          400,
          "关闭时带 topicId 须 400: " + value,
        );
        const old = await get(path + "/events", headers);
        assert.equal(old.statusCode, 200);
        assert.equal(old.body, baseline.body, "旧响应不得变化: " + value);
      }
      process.env.WB_ROOM_COLLAB_V1 = "true";
      assert.equal(
        (await get(path + "/events", headers)).body,
        baseline.body,
        "打开开关后旧客户端响应逐字节不变",
      );
      assert.equal(
        (await get(path + "/events?topicId=", headers)).statusCode,
        400,
      );
      assert.equal(
        (await get(path + "/events?topicId=not-a-uuid", headers)).statusCode,
        400,
      );
      assert.equal(
        (await get(path + "/events?topicId=" + randomUUID(), headers))
          .statusCode,
        404,
      );
      assert.equal(
        (await get(path + "/topics?foo=1", headers)).statusCode,
        400,
      );
      const defaultId = defaultTopicId(tenant, roomId);
      const initial = await get(path + "/topics", headers);
      assert.equal(initial.statusCode, 200, initial.body);
      assert.deepEqual(initial.json(), {
        topics: [
          {
            topicId: defaultId,
            title: "默认话题",
            ownerUid: "dev",
            revision: 1,
            state: "active",
            createdAtMs: null,
            expiresAtMs,
          },
        ],
      });
      process.env.WB_ROOM_AGENTS_V2 = "false";
      empty404(await get(path + "/topics", headers), "agents 关闭时列题");
      empty404(
        await post(path + "/topics", askTopic, headers),
        "agents 关闭时建题",
      );
      assert.equal(
        (await get(path + "/events?topicId=" + defaultId, headers)).statusCode,
        400,
      );
      assert.equal((await get(path + "/events", headers)).body, baseline.body);
      process.env.WB_ROOM_AGENTS_V2 = "true";
      console.log("开关隔离与旧响应不变通过");

      // ---------- 4. 建题：幂等、冲突、版本、校验 ----------
      const createTopic = (
        body: object,
        h: Record<string, string> = headers,
        id = roomId,
      ) => post("/rooms/" + id + "/topics", body, h);
      const beforeCreate = await room();
      const createdA = await createTopic({
        requestId: "topic-a",
        expectedRevision: 1,
        title: " 话题甲 ",
      });
      assert.equal(createdA.statusCode, 200, createdA.body);
      const topicA = createdA.json();
      assert.deepEqual(Object.keys(topicA).sort(), [
        "code",
        "expiresAtMs",
        "revision",
        "topicId",
      ]);
      assert.equal(topicA.code, "ok");
      assert.equal(topicA.revision, 1);
      assert.equal(topicA.expiresAtMs, expiresAtMs);
      assert.notEqual(topicA.topicId, defaultId);
      assert.equal(
        (
          await sql("SELECT title FROM room_topic WHERE id=$1", topicA.topicId)
        )[0].title,
        "话题甲",
        "标题须 trim 后入库",
      );
      // 同载荷重放：原结果，不新增行
      const replayA = await createTopic({
        requestId: "topic-a",
        expectedRevision: 1,
        title: "话题甲",
      });
      assert.equal(replayA.statusCode, 200);
      assert.equal(replayA.body, createdA.body, "重放须返回原结果");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE room=$1",
            roomId,
          )
        )[0].n,
        2,
      );
      // 异载荷同 requestId：conflict 不执行
      const conflictA = await createTopic({
        requestId: "topic-a",
        expectedRevision: 1,
        title: "话题甲改",
      });
      assert.equal(conflictA.statusCode, 409);
      assert.deepEqual(conflictA.json(), { code: "conflict" });
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE title=$1",
            "话题甲改",
          )
        )[0].n,
        0,
      );
      // 并发建题：两个不同 requestId 都成功且互不覆盖
      const [par1, par2] = await Promise.all([
        createTopic({
          requestId: "topic-par-1",
          expectedRevision: 1,
          title: "并发一",
        }),
        createTopic({
          requestId: "topic-par-2",
          expectedRevision: 1,
          title: "并发二",
        }),
      ]);
      assert.equal(par1.statusCode, 200, par1.body);
      assert.equal(par2.statusCode, 200, par2.body);
      assert.notEqual(par1.json().topicId, par2.json().topicId);
      const createdB = await createTopic({
        requestId: "topic-b",
        expectedRevision: 1,
        title: "话题乙",
      });
      assert.equal(createdB.statusCode, 200, createdB.body);
      const topicB = createdB.json().topicId;
      // stale expectedRevision：409 且无副作用
      const stale = await createTopic({
        requestId: "topic-stale",
        expectedRevision: 99,
        title: "过期版本",
      });
      assert.equal(stale.statusCode, 409);
      assert.deepEqual(stale.json(), { code: "stale_revision" });
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE title=$1",
            "过期版本",
          )
        )[0].n,
        0,
      );
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_web_request WHERE room=$1 AND client_id=$2",
            roomId,
            "topic-stale",
          )
        )[0].n,
        0,
      );
      // 严格校验：400
      const invalidBodies: object[] = [
        { expectedRevision: 1, title: "缺 requestId" },
        { requestId: "bad id", expectedRevision: 1, title: "非法 requestId" },
        {
          requestId: "x".repeat(129),
          expectedRevision: 1,
          title: "过长 requestId",
        },
        { requestId: "topic-0", expectedRevision: 0, title: "版本 0" },
        { requestId: "topic-f", expectedRevision: 1.5, title: "小数版本" },
        { requestId: "topic-str", expectedRevision: "1", title: "字符串版本" },
        { requestId: "topic-empty", expectedRevision: 1, title: "" },
        { requestId: "topic-space", expectedRevision: 1, title: "   " },
        { requestId: "topic-nul", expectedRevision: 1, title: "a\u0000b" },
        { requestId: "topic-sur", expectedRevision: 1, title: "a\ud800" },
        {
          requestId: "topic-long",
          expectedRevision: 1,
          title: "长".repeat(201),
        },
        {
          requestId: "topic-extra",
          expectedRevision: 1,
          title: "多余键",
          extra: 1,
        },
        {},
      ];
      for (const body of invalidBodies) {
        const res = await createTopic(body);
        assert.equal(
          res.statusCode,
          400,
          JSON.stringify(body) + " => " + res.body,
        );
        assert.equal(res.body, "");
      }
      // 200 个码点（含代理对）允许，201 拒绝
      const emoji = await createTopic({
        requestId: "topic-emoji",
        expectedRevision: 1,
        title: "😀".repeat(200),
      });
      assert.equal(emoji.statusCode, 200, emoji.body);
      assert.equal(
        (
          await sql(
            "SELECT length(title)::int AS n FROM room_topic WHERE id=$1",
            emoji.json().topicId,
          )
        )[0].n,
        200,
        "按 Unicode 码点计数",
      );
      // 建题不改房间状态、版本、成员与任务
      const afterCreate = await room();
      assert.equal(afterCreate.state, beforeCreate.state);
      assert.equal(afterCreate.revision, beforeCreate.revision);
      assert.equal(
        afterCreate.expires.getTime(),
        beforeCreate.expires.getTime(),
      );
      // 列题
      const listed = await get(path + "/topics", headers);
      assert.equal(listed.statusCode, 200);
      const list = listed.json().topics;
      assert.equal(list.length, 6);
      assert.equal(list[0].topicId, defaultId);
      assert.equal(list[0].createdAtMs, null);
      const byId = new Map(list.map((t: any) => [t.topicId, t]));
      for (const id of [topicA.topicId, topicB]) {
        const t: any = byId.get(id);
        assert.equal(t.ownerUid, "dev");
        assert.equal(t.revision, 1);
        assert.equal(t.state, "active");
        assert.equal(t.expiresAtMs, expiresAtMs);
        assert.equal(typeof t.createdAtMs, "number");
        assert(t.createdAtMs > 0 && t.createdAtMs <= Date.now() + 1000);
      }
      assert.equal(
        (
          await sql(
            "SELECT bool_and(t.expires<=r.expires) AS ok FROM room_topic t JOIN room r ON r.tenant=t.tenant AND r.id=t.room WHERE r.id=$1",
            roomId,
          )
        )[0].ok,
        true,
        "topic.expires 不得超过 room.expires",
      );
      console.log("建题、幂等、版本与校验通过");

      // ---------- 5. 同房两题交替与按题分页 ----------
      const e1 = await commit(
        roomId,
        topicA.topicId,
        "A",
        "question",
        "甲题提问",
        "dev",
      );
      const e2 = await commit(roomId, topicB, "B", "question", "乙题提问");
      const e3 = await commit(
        roomId,
        topicA.topicId,
        "A",
        "answer",
        "甲题答复",
      );
      const e4 = await commit(roomId, topicB, "B", "answer", "乙题答复", "qa");
      const e5 = await commit(roomId, null, "A", "question", "默认提问", "dev");
      assert.equal(e1.topicId, topicA.topicId);
      assert.equal(e2.topicId, topicB);
      assert.equal(e3.topicId, topicA.topicId);
      assert.equal(e4.topicId, topicB);
      assert.equal(e5.topicId, defaultId);
      const seqs = [e1.seq, e2.seq, e3.seq, e4.seq, e5.seq];
      assert.deepEqual(
        seqs,
        [...seqs].sort((x, y) => x - y),
      );
      assert.equal(new Set(seqs).size, seqs.length);
      assert.equal(
        (await sql("SELECT author_uid FROM room_event WHERE seq=$1", e1.seq))[0]
          .author_uid,
        "dev",
      );
      assert.equal(
        (await sql("SELECT author_uid FROM room_event WHERE seq=$1", e4.seq))[0]
          .author_uid,
        "qa",
      );
      const topicPage = async (topicId: string, query = "") => {
        const res = await get(
          path + "/events?topicId=" + topicId + query,
          headers,
        );
        assert.equal(res.statusCode, 200, res.body);
        return res.json();
      };
      const pageA = await topicPage(topicA.topicId);
      assert.deepEqual(
        pageA.items.map((x: any) => x.text),
        ["甲题提问", "甲题答复"],
      );
      assert.deepEqual(
        pageA.items.map((x: any) => x.seq),
        [e1.seq, e3.seq],
      );
      assert.deepEqual(Object.keys(pageA).sort(), [
        "hasMore",
        "items",
        "nextAfter",
      ]);
      for (const item of pageA.items)
        assert.deepEqual(Object.keys(item).sort(), [
          "actor",
          "delivery",
          "kind",
          "seq",
          "source",
          "text",
        ]);
      const pageB = await topicPage(topicB);
      assert.deepEqual(
        pageB.items.map((x: any) => x.text),
        ["乙题提问", "乙题答复"],
      );
      const pageDefault = await topicPage(defaultId);
      const defaultTexts = pageDefault.items.map((x: any) => x.text);
      assert(defaultTexts.includes("默认提问"));
      assert(!defaultTexts.includes("甲题提问"));
      assert(!defaultTexts.includes("乙题答复"));
      // 大写 topicId 归一化
      const upper = await topicPage(topicA.topicId.toUpperCase());
      assert.deepEqual(upper, pageA);
      // 按题分页：nextAfter / hasMore / 不串题
      const first = await topicPage(topicA.topicId, "&limit=1");
      assert.equal(first.items.length, 1);
      assert.equal(first.items[0].seq, e1.seq);
      assert.equal(first.nextAfter, e1.seq);
      assert.equal(first.hasMore, true);
      const second = await topicPage(
        topicA.topicId,
        "&limit=1&after=" + first.nextAfter,
      );
      assert.equal(second.items.length, 1);
      assert.equal(second.items[0].seq, e3.seq);
      assert.equal(second.nextAfter, e3.seq);
      assert.equal(second.hasMore, false);
      const end = await topicPage(topicA.topicId, "&after=" + e3.seq);
      assert.deepEqual(end, { items: [], nextAfter: e3.seq, hasMore: false });
      // 旧接口同时可见全部题，seq 严格递增
      const all = await get(path + "/events?limit=100", headers);
      assert.equal(all.statusCode, 200);
      const allItems = all.json().items;
      const allSeqs = allItems.map((x: any) => x.seq);
      assert.deepEqual(
        allSeqs,
        [...allSeqs].sort((x: number, y: number) => x - y),
      );
      for (const text of [
        "甲题提问",
        "乙题提问",
        "甲题答复",
        "乙题答复",
        "默认提问",
      ])
        assert(
          allItems.some((x: any) => x.text === text),
          text,
        );
      // 并发：读题 + 建题 + 发言不串序
      const [r1, r2, r3] = await Promise.all([
        get(path + "/events?topicId=" + topicA.topicId, headers),
        createTopic({
          requestId: "topic-par-3",
          expectedRevision: 1,
          title: "并发三",
        }),
        post(
          path + "/messages",
          { clientMessageId: "web-say-1", kind: "say", text: "网页补充" },
          headers,
        ),
      ]);
      assert.equal(r1.statusCode, 200);
      assert.equal(r2.statusCode, 200, r2.body);
      assert.equal(r3.statusCode, 200, r3.body);
      const say = r3.json();
      assert.equal(say.code, "recorded");
      const afterSay = await topicPage(defaultId, "&limit=100");
      assert(afterSay.items.some((x: any) => x.text === "补充 网页补充"));
      assert(
        afterSay.items.every(
          (x: any, i: number, arr: any[]) => i === 0 || arr[i - 1].seq < x.seq,
        ),
      );
      console.log("同房多题交替与按题分页通过");

      // ---------- 6. 来源隔离：跨房、跨租户、非成员、会话、状态 ----------
      const otherRoomId = (await send("开房", "dev", "group-other")).roomId!;
      const otherDefault = defaultTopicId(tenant, otherRoomId);
      empty404(
        await get(
          "/rooms/" + otherRoomId + "/events?topicId=" + topicA.topicId,
          headers,
        ),
        "跨房 topicId 读取",
      );
      empty404(
        await get(path + "/events?topicId=" + otherDefault, headers),
        "把别房 topicId 用在本房",
      );
      assert.equal(
        (
          await get(
            "/rooms/" + otherRoomId + "/events?topicId=" + otherDefault,
            headers,
          )
        ).statusCode,
        200,
      );
      const foreign = new Store(url, "another");
      try {
        await foreign.migrate();
        await foreign.init(state);
        const foreignApp = await application({
          db: foreign,
          origin,
          demo: true,
          roomSource: { tenantKey, listMembers: async () => roster },
        });
        try {
          const foreignHeaders = await login("dev", foreignApp);
          empty404(
            await get(path + "/topics", foreignHeaders, foreignApp),
            "跨租户列题",
          );
          empty404(
            await post(
              path + "/topics",
              { requestId: "foreign", expectedRevision: 1, title: "跨租户" },
              foreignHeaders,
              foreignApp,
            ),
            "跨租户建题",
          );
          empty404(
            await get(
              path + "/events?topicId=" + topicA.topicId,
              foreignHeaders,
              foreignApp,
            ),
            "跨租户读题",
          );
        } finally {
          await foreignApp.close();
        }
      } finally {
        await foreign.close();
      }
      const outsider = await login("other");
      const outsiderGet = await get(path + "/topics", outsider);
      empty404(outsiderGet, "非成员列题");
      empty404(
        await createTopic(
          { requestId: "outsider", expectedRevision: 1, title: "非成员" },
          outsider,
        ),
        "非成员建题",
      );
      const outsiderEvents = await get(
        path + "/events?topicId=" + topicA.topicId,
        outsider,
      );
      empty404(outsiderEvents, "非成员读题");
      assert(!outsiderEvents.body.includes("话题甲"));
      assert(!outsiderEvents.body.includes("甲题提问"));
      // 会话与 CSRF（沿用既有链：失败一律 404 空体）
      empty404(
        await get(path + "/topics", { ...headers, cookie: "" }),
        "缺登录",
      );
      empty404(
        await createTopic(
          { requestId: "no-csrf", expectedRevision: 1, title: "无令牌" },
          { ...headers, "x-wb-csrf": "" },
        ),
        "缺 CSRF",
      );
      empty404(
        await get(path + "/topics", {
          ...headers,
          authorization: "Bearer " + a.token,
        }),
        "Bearer 不可用",
      );
      const staleSession = await login("dev");
      await db.logout(staleSession.cookie.split("=")[1]);
      empty404(await get(path + "/topics", staleSession), "已退出会话");
      // 错误 Origin 403
      assert.equal(
        (
          await createTopic(
            { requestId: "bad-origin", expectedRevision: 1, title: "坏来源" },
            { ...headers, origin: "https://bad.test" },
          )
        ).statusCode,
        403,
      );
      assert.equal(
        (
          await get(path + "/topics", {
            ...headers,
            origin: "https://bad.test",
          })
        ).statusCode,
        403,
      );
      // 成员退出、epoch 变化、roster 变化、目录过期
      await sql(
        "UPDATE room_member SET withdrawn=true WHERE tenant=$1 AND room=$2 AND uid='dev'",
        tenant,
        roomId,
      );
      empty404(await get(path + "/topics", headers), "退出后列题");
      empty404(
        await createTopic({
          requestId: "withdrawn",
          expectedRevision: 1,
          title: "已退出",
        }),
        "退出后建题",
      );
      empty404(
        await get(path + "/events?topicId=" + topicA.topicId, headers),
        "退出后读题",
      );
      await sql(
        "UPDATE room_member SET withdrawn=false WHERE tenant=$1 AND room=$2 AND uid='dev'",
        tenant,
        roomId,
      );
      assert.equal((await get(path + "/topics", headers)).statusCode, 200);
      await sql(
        "UPDATE room_member SET epoch=2 WHERE tenant=$1 AND room=$2 AND uid='dev'",
        tenant,
        roomId,
      );
      empty404(await get(path + "/topics", headers), "epoch 变化");
      await sql(
        "UPDATE room_member SET epoch=1 WHERE tenant=$1 AND room=$2 AND uid='dev'",
        tenant,
        roomId,
      );
      assert.equal((await get(path + "/topics", headers)).statusCode, 200);
      roster = ["dev", "qa", "ops"];
      empty404(await get(path + "/topics", headers), "roster 变化");
      empty404(
        await get(path + "/events?topicId=" + topicA.topicId, headers),
        "roster 变化读题",
      );
      roster = ["dev", "qa", "ops", "lead"];
      assert.equal((await get(path + "/topics", headers)).statusCode, 200);
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}','0') WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
      );
      empty404(await get(path + "/topics", headers), "目录 lastSync 过期");
      empty404(
        await createTopic({
          requestId: "stale-dir",
          expectedRevision: 1,
          title: "目录过期",
        }),
        "目录过期建题",
      );
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
        Date.now(),
      );
      assert.equal((await get(path + "/topics", headers)).statusCode, 200);
      console.log("来源隔离与权限通过");

      // ---------- 7. 切题不结束旧任务；pending/uncertain 不当成功 ----------
      while (await bridge().next(chatId)) await flush();
      const ask = await post(
        path + "/messages",
        {
          clientMessageId: "job-ask",
          kind: "ask",
          target: "A",
          text: "任务问题",
        },
        headers,
      );
      assert.equal(ask.statusCode, 200, ask.body);
      assert.equal(ask.json().code, "queued");
      assert.match(await flush(), /网页用户】\nA 任务问题/);
      const poll = { op: "room_poll", roomId };
      const job = (await rpc(a, poll)).job;
      assert(job, "任务须已派发");
      const jobRow = async () =>
        (
          await sql(
            "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3",
            tenant,
            roomId,
            job.jobId,
          )
        )[0];
      const claimed = await jobRow();
      assert.equal(claimed.state, "claimed");
      const beforeSwitch = await room();
      const topicC = await createTopic({
        requestId: "topic-c",
        expectedRevision: 1,
        title: "切题新题",
      });
      assert.equal(topicC.statusCode, 200, topicC.body);
      assert.equal(topicC.json().revision, 1);
      assert.deepEqual(await jobRow(), claimed, "切题不得改变旧任务");
      const afterSwitch = await room();
      assert.equal(afterSwitch.state, "active");
      assert.equal(afterSwitch.revision, beforeSwitch.revision);
      assert.equal(afterSwitch.next_seq, beforeSwitch.next_seq);
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_outbox WHERE tenant=$1 AND room=$2 AND state='pending'",
            tenant,
            roomId,
          )
        )[0].n,
        0,
        "切题不新增待发",
      );
      // room_busy 仍生效：不能再塞入第二个在途任务
      const agent = (
        await sql(
          "SELECT agent_id FROM room_agent WHERE tenant=$1 AND room=$2 AND alias='A'",
          tenant,
          roomId,
        )
      )[0];
      await assert.rejects(
        db.pool.query(
          "INSERT INTO room_job(tenant,id,room,revision,slot,events,device,agent_id) VALUES($1,$2,$3,1,'A','[]',$4,$5)",
          [tenant, randomUUID(), roomId, a.id, agent.agent_id],
        ),
        /room_busy/,
      );
      const cBefore = await commit(
        roomId,
        topicC.json().topicId,
        "A",
        "question",
        "切题提问",
        "dev",
      );
      // 提交答复：预留 seq 形成空洞，正文不公开
      const submitted = await rpc(a, {
        op: "room_result",
        roomId,
        jobId: job.jobId,
        revision: job.revision,
        status: "ok",
        text: "任务答复",
      });
      assert.equal(submitted.ok, true);
      const hole = (
        await sql(
          "SELECT seq,state FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          roomId,
          job.jobId,
        )
      )[0];
      assert.equal(hole.state, "pending");
      assert(hole.seq > cBefore.seq);
      const cAfter = await commit(
        roomId,
        topicC.json().topicId,
        "A",
        "question",
        "空洞之后",
        "dev",
      );
      assert(cAfter.seq > hole.seq);
      const pendingC = await topicPage(topicC.json().topicId);
      assert.deepEqual(
        pendingC.items.map((x: any) => x.text),
        ["切题提问"],
        "不得越过预留空洞",
      );
      assert.equal(pendingC.nextAfter, cBefore.seq);
      assert.equal(pendingC.hasMore, true);
      const stuckC = await topicPage(
        topicC.json().topicId,
        "&after=" + cBefore.seq,
      );
      assert.deepEqual(stuckC, {
        items: [],
        nextAfter: cBefore.seq,
        hasMore: true,
      });
      const pendingAll = await get(path + "/events?limit=100", headers);
      assert.equal(pendingAll.statusCode, 200);
      assert(
        pendingAll.json().items.every((x: any) => x.seq < hole.seq),
        "旧接口也不得越过待送达空洞",
      );
      assert(!pendingAll.body.includes("任务答复"), "待送达正文不得公开");
      assert(!JSON.stringify(pendingC).includes("任务答复"));
      // 送达后写回原题（默认题，触发器归属）并落 author_uid
      assert.match(await flush(), /任务答复/);
      const answerRow = (
        await sql(
          "SELECT seq,topic_id::text,author_uid,kind,created_at IS NOT NULL AS dated FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
          tenant,
          roomId,
          hole.seq,
        )
      )[0];
      assert.equal(answerRow.kind, "answer");
      assert.equal(answerRow.topic_id, defaultId, "旧写入路径默认归属默认题");
      assert.equal(answerRow.author_uid, "dev", "槽位 A 唯一命中 dev");
      assert.equal(answerRow.dated, true);
      const defaultAfterAnswer = await topicPage(defaultId, "&limit=100");
      assert(
        defaultAfterAnswer.items.some(
          (x: any) => x.seq === hole.seq && x.text === "任务答复",
        ),
      );
      const resolvedC = await topicPage(topicC.json().topicId);
      assert.deepEqual(
        resolvedC.items.map((x: any) => x.text),
        ["切题提问", "空洞之后"],
        "空洞补齐后按题继续，不串入他题答复",
      );
      assert.equal(resolvedC.hasMore, false);
      // 显式 topic 与 authorUid 的写入路径
      const explicit = await commit(
        roomId,
        topicC.json().topicId,
        "B",
        "answer",
        "显式答复",
        "qa",
      );
      assert.equal(explicit.topicId, topicC.json().topicId);
      assert(explicit.createdAtMs > 0);
      const explicitRow = (
        await sql(
          "SELECT topic_id::text,author_uid,created_at FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
          tenant,
          roomId,
          explicit.seq,
        )
      )[0];
      assert.equal(explicitRow.topic_id, topicC.json().topicId);
      assert.equal(explicitRow.author_uid, "qa");
      assert.equal(
        Math.floor(new Date(explicitRow.created_at).getTime()),
        explicit.createdAtMs,
      );
      // 幂等重放不要求 expectedRevision 仍为当前值（此处 revision 仍为 1，重放同载荷）
      const replayC = await createTopic({
        requestId: "topic-c",
        expectedRevision: 1,
        title: "切题新题",
      });
      assert.equal(replayC.statusCode, 200);
      assert.equal(replayC.body, topicC.body);

      // cancelled + needs_check（终态）：同样不阻塞按题分页，正文不公开
      const ask3 = await post(
        path + "/messages",
        {
          clientMessageId: "cancelled-ask",
          kind: "ask",
          target: "A",
          text: "待取消问题",
        },
        headers,
      );
      assert.equal(ask3.statusCode, 200, ask3.body);
      assert.equal(ask3.json().code, "queued");
      assert.match(await flush(), /网页用户】\nA 待取消问题/);
      const job3 = (await rpc(a, poll)).job;
      assert(job3);
      const submitted3 = await rpc(a, {
        op: "room_result",
        roomId,
        jobId: job3.jobId,
        revision: job3.revision,
        status: "ok",
        text: "取消未达内容",
      });
      assert.equal(submitted3.ok, true);
      const hole3 = (
        await sql(
          "SELECT seq FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          roomId,
          job3.jobId,
        )
      )[0].seq;
      // 模拟暂停/取消路径：已尝试发送（attempts>0）的待发答复被取消并标记 needs_check。
      await sql(
        "UPDATE room_outbox SET state='cancelled',needs_check=true,attempts=1 WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        job3.jobId,
      );
      await sql(
        "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        job3.jobId,
      );
      const cancelledAfter = await commit(
        roomId,
        null,
        "A",
        "question",
        "取消空洞之后",
        "dev",
      );
      assert(cancelledAfter.seq > hole3);
      const legacyCancelled = await get(path + "/events?limit=100", headers);
      assert.equal(legacyCancelled.statusCode, 200, legacyCancelled.body);
      assert.deepEqual(
        legacyCancelled.json().items.find((x: any) => x.seq === hole3),
        {
          seq: hole3,
          actor: "system",
          source: "system",
          kind: "delivery_check",
          text: "答复投递待核对",
          delivery: "uncertain",
        },
        "旧时间线仍在原 seq 给出固定核对占位",
      );
      assert(!legacyCancelled.body.includes("取消未达内容"));
      const cancelledDefault = await topicPage(defaultId, "&limit=100");
      assert(
        cancelledDefault.items.some((x: any) => x.text === "取消空洞之后"),
        "终态 cancelled+needs_check 空洞不得阻塞同题分页",
      );
      assert.equal(
        cancelledDefault.items.some((x: any) => x.seq === hole3),
        false,
        "无 topic 的核对占位不得塞进任何题",
      );
      assert.equal(cancelledDefault.hasMore, false);
      assert.equal(
        cancelledDefault.nextAfter,
        cancelledDefault.items.at(-1).seq,
      );
      assert(cancelledDefault.nextAfter > hole3);
      const afterCancelled = await topicPage(
        defaultId,
        "&after=" + (hole3 - 1) + "&limit=100",
      );
      assert(afterCancelled.items.some((x: any) => x.text === "取消空洞之后"));
      assert.equal(
        afterCancelled.items.every((x: any) => x.seq > hole3),
        true,
      );
      assert.equal(afterCancelled.hasMore, false);
      assert(!JSON.stringify(cancelledDefault).includes("取消未达内容"));
      assert(!JSON.stringify(cancelledDefault).includes("答复投递待核对"));

      // uncertain：回执不明不当作成功、不公开正文、占位不塞进任何题
      const ask2 = await post(
        path + "/messages",
        {
          clientMessageId: "uncertain-ask",
          kind: "ask",
          target: "A",
          text: "待核对问题",
        },
        headers,
      );
      assert.equal(ask2.statusCode, 200, ask2.body);
      assert.equal(ask2.json().code, "queued");
      assert.match(await flush(), /网页用户】\nA 待核对问题/);
      const job2 = (await rpc(a, poll)).job;
      assert(job2);
      const submitted2 = await rpc(a, {
        op: "room_result",
        roomId,
        jobId: job2.jobId,
        revision: job2.revision,
        status: "ok",
        text: "未确认内容",
      });
      assert.equal(submitted2.ok, true);
      const hole2 = (
        await sql(
          "SELECT seq FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          roomId,
          job2.jobId,
        )
      )[0].seq;
      await flush(true);
      const uncertainOutbox = (
        await sql(
          "SELECT state,needs_check FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          roomId,
          job2.jobId,
        )
      )[0];
      assert.equal(uncertainOutbox.state, "uncertain");
      assert.equal(uncertainOutbox.needs_check, true);
      assert.equal(
        (
          await sql(
            "SELECT 1 FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
            tenant,
            roomId,
            hole2,
          )
        ).length,
        0,
        "uncertain 不得产生已送达事件",
      );
      await send("状态");
      const legacyTimeline = await get(path + "/events?limit=100", headers);
      assert.equal(legacyTimeline.statusCode, 200);
      const legacyItems = legacyTimeline.json().items;
      const placeholder = legacyItems.find((x: any) => x.seq === hole2);
      assert.deepEqual(placeholder, {
        seq: hole2,
        actor: "system",
        source: "system",
        kind: "delivery_check",
        text: "答复投递待核对",
        delivery: "uncertain",
      });
      assert(!legacyTimeline.body.includes("未确认内容"));
      const uncertainDefault = await topicPage(defaultId, "&limit=100");
      assert.equal(
        uncertainDefault.items.some((x: any) => x.seq === hole2),
        false,
        "uncertain 空洞 seq 不得出现事件",
      );
      assert.equal(
        uncertainDefault.items.every((x: any) => x.delivery !== "uncertain"),
        true,
        "uncertain 不得伪装成题内事件",
      );
      assert(
        uncertainDefault.items.some(
          (x: any) => x.seq > hole2 && x.text === "状态",
        ),
        "带 topicId 的分页须越过终态 uncertain 空洞",
      );
      assert.equal(
        uncertainDefault.hasMore,
        false,
        "终态空洞不得让 hasMore 永久为 true",
      );
      assert.equal(
        uncertainDefault.nextAfter,
        uncertainDefault.items.at(-1).seq,
      );
      assert(uncertainDefault.nextAfter > hole2);
      assert(!JSON.stringify(uncertainDefault).includes("答复投递待核对"));
      assert(!JSON.stringify(uncertainDefault).includes("未确认内容"));
      const stuckDefault = await topicPage(defaultId, "&after=" + (hole2 - 1));
      assert.deepEqual(
        stuckDefault.items.map((x: any) => x.text),
        ["状态"],
        "越过终态 uncertain 空洞后从原 seq 之后继续读取",
      );
      assert(stuckDefault.items[0].seq > hole2);
      assert.equal(stuckDefault.nextAfter, stuckDefault.items[0].seq);
      assert.equal(stuckDefault.hasMore, false);
      // 另一题不受同一房间里的终态 uncertain 空洞影响（空洞查询不再房级阻塞）
      const topicCAfterUncertain = await topicPage(
        topicC.json().topicId,
        "&limit=100",
      );
      assert.deepEqual(
        topicCAfterUncertain.items.map((x: any) => x.text),
        ["切题提问", "空洞之后", "显式答复"],
      );
      assert(topicCAfterUncertain.items.every((x: any) => x.seq !== hole2));
      assert.equal(
        topicCAfterUncertain.hasMore,
        false,
        "终态空洞不得阻塞其他话题",
      );
      // 暂停（reopen_required）后：不可建新题，但仍可读
      const pausedRoom = await room();
      assert.equal(pausedRoom.state, "paused");
      const closedCreate = await createTopic({
        requestId: "after-pause",
        expectedRevision: pausedRoom.revision,
        title: "暂停后建题",
      });
      assert.equal(closedCreate.statusCode, 409);
      assert.deepEqual(closedCreate.json(), { code: "closed" });
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE title=$1",
            "暂停后建题",
          )
        )[0].n,
        0,
      );
      assert.equal((await get(path + "/topics", headers)).statusCode, 200);
      console.log("切题不结束旧任务与 pending/uncertain 通过");

      // ---------- 8. 成员、旁听与可见下限（独立房间，邀请后房间为 managed） ----------
      const membersChat = "group-members";
      const membersRoom = (await send("开房", "dev", membersChat)).roomId!;
      const membersPath = "/rooms/" + membersRoom;
      const oldTopicRes = await createTopic(
        { requestId: "m-old", expectedRevision: 1, title: "入群前旧题" },
        headers,
        membersRoom,
      );
      assert.equal(oldTopicRes.statusCode, 200, oldTopicRes.body);
      const oldTopic = oldTopicRes.json().topicId;
      await commit(membersRoom, oldTopic, "A", "question", "入群前内容", "dev");
      await commit(
        membersRoom,
        null,
        "A",
        "question",
        "入群前默认题内容",
        "dev",
      );
      // 房主邀请旁听 lead
      const inviteLead = await post(
        membersPath + "/members",
        { action: "invite", uid: "lead", role: "observer" },
        headers,
      );
      assert.equal(inviteLead.statusCode, 200, inviteLead.body);
      const leadHeaders = await login("lead");
      assert.equal(
        (
          await post(
            membersPath + "/members",
            { action: "accept" },
            leadHeaders,
          )
        ).statusCode,
        200,
      );
      const leadTopics = await get(membersPath + "/topics", leadHeaders);
      assert.equal(leadTopics.statusCode, 200, leadTopics.body);
      assert(leadTopics.json().topics.some((t: any) => t.topicId === oldTopic));
      const leadOld = await get(
        membersPath + "/events?topicId=" + oldTopic,
        leadHeaders,
      );
      assert.equal(leadOld.statusCode, 200, leadOld.body);
      assert.deepEqual(leadOld.json().items, [], "旁听不得读取入群前历史");
      assert.equal(leadOld.json().hasMore, false);
      const leadCreate = await post(
        membersPath + "/topics",
        {
          requestId: "lead-topic",
          expectedRevision: await rev(membersRoom),
          title: "旁听建题",
        },
        leadHeaders,
      );
      assert.equal(leadCreate.statusCode, 409);
      assert.deepEqual(leadCreate.json(), { code: "denied" });
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE title=$1",
            "旁听建题",
          )
        )[0].n,
        0,
      );
      // 房主邀请成员 ops；成员可建题，但只能看到加入后的内容
      const inviteOps = await post(
        membersPath + "/members",
        { action: "invite", uid: "ops", role: "member" },
        headers,
      );
      assert.equal(inviteOps.statusCode, 200, inviteOps.body);
      const opsHeaders = await login("ops");
      assert.equal(
        (await post(membersPath + "/members", { action: "accept" }, opsHeaders))
          .statusCode,
        200,
      );
      await commit(membersRoom, oldTopic, "A", "question", "入群后内容", "dev");
      const opsOld = await get(
        membersPath + "/events?topicId=" + oldTopic,
        opsHeaders,
      );
      assert.equal(opsOld.statusCode, 200, opsOld.body);
      assert.deepEqual(
        opsOld.json().items.map((x: any) => x.text),
        ["入群后内容"],
        "visible_from 下限对按题读取同样生效",
      );
      const opsCreate = await post(
        membersPath + "/topics",
        {
          requestId: "ops-topic",
          expectedRevision: await rev(membersRoom),
          title: "成员建题",
        },
        opsHeaders,
      );
      assert.equal(opsCreate.statusCode, 200, opsCreate.body);
      const opsTopic = opsCreate.json().topicId;
      const opsList = await get(membersPath + "/topics", opsHeaders);
      assert.equal(
        opsList.json().topics.find((t: any) => t.topicId === opsTopic).ownerUid,
        "ops",
      );
      console.log("旁听、成员与可见下限通过");

      // ---------- 9. 到期与跨日 ----------
      const expiryChat = "group-expiry";
      const expiryRoom = (await send("开房", "dev", expiryChat)).roomId!;
      const expiryPath = "/rooms/" + expiryRoom;
      const expTopicRes = await createTopic(
        { requestId: "exp-topic", expectedRevision: 1, title: "跨日话题" },
        headers,
        expiryRoom,
      );
      assert.equal(expTopicRes.statusCode, 200, expTopicRes.body);
      const expTopic = expTopicRes.json().topicId;
      const expEvent = await commit(
        expiryRoom,
        expTopic,
        "A",
        "question",
        "跨日内容",
        "dev",
      );
      // 房间有效期内（把时间戳拨到 20 小时前后）仍可回到原题读历史
      await sql(
        "UPDATE room SET expires=now()+interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        expiryRoom,
      );
      await sql(
        "UPDATE room_topic t SET expires=r.expires FROM room r WHERE t.tenant=r.tenant AND t.room=r.id AND r.tenant=$1 AND r.id=$2",
        tenant,
        expiryRoom,
      );
      await sql(
        "UPDATE room_topic SET created_at=now()-interval '20 hours' WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        expiryRoom,
        expTopic,
      );
      await sql(
        "UPDATE room_event SET created_at=now()-interval '20 hours' WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        expiryRoom,
        expEvent.seq,
      );
      const crossDay = await get(
        expiryPath + "/events?topicId=" + expTopic,
        headers,
      );
      assert.equal(crossDay.statusCode, 200, crossDay.body);
      assert.deepEqual(
        crossDay.json().items.map((x: any) => x.text),
        ["跨日内容"],
      );
      assert.equal(
        (
          await sql(
            "SELECT bool_and(t.expires<=r.expires) AS ok FROM room_topic t JOIN room r ON r.tenant=t.tenant AND r.id=t.room WHERE r.id=$1",
            expiryRoom,
          )
        )[0].ok,
        true,
      );
      // 到期：已认证成员得到 expired / 404，无副作用、不续期
      await sql(
        "UPDATE room SET expires=now()-interval '1 second' WHERE tenant=$1 AND id=$2",
        tenant,
        expiryRoom,
      );
      const beforeExpiry = {
        room: (await room(expiryRoom)).expires.getTime(),
        state: (await room(expiryRoom)).state,
        topics: (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        events: (
          await sql(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        members: (
          await sql(
            "SELECT count(*)::int AS n FROM room_member WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        rooms: (
          await sql(
            "SELECT count(*)::int AS n FROM room WHERE tenant=$1",
            tenant,
          )
        )[0].n,
      };
      empty404(await get(expiryPath + "/topics", headers), "到期列题");
      empty404(
        await get(expiryPath + "/events?topicId=" + expTopic, headers),
        "到期读题",
      );
      const expiredCreate = await createTopic(
        { requestId: "expired-topic", expectedRevision: 1, title: "到期建题" },
        headers,
        expiryRoom,
      );
      assert.equal(expiredCreate.statusCode, 409, expiredCreate.body);
      assert.deepEqual(expiredCreate.json(), { code: "expired" });
      const afterExpiry = {
        room: (await room(expiryRoom)).expires.getTime(),
        state: (await room(expiryRoom)).state,
        topics: (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        events: (
          await sql(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        members: (
          await sql(
            "SELECT count(*)::int AS n FROM room_member WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        rooms: (
          await sql(
            "SELECT count(*)::int AS n FROM room WHERE tenant=$1",
            tenant,
          )
        )[0].n,
      };
      assert.deepEqual(afterExpiry, beforeExpiry, "到期请求不得续期或写入");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE title=$1",
            "到期建题",
          )
        )[0].n,
        0,
      );
      // 清理后物理删除：只剩 404，无历史复制、无自动重绑
      await queue.cleanup();
      assert.equal(
        (
          await sql(
            "SELECT 1 FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            expiryRoom,
          )
        ).length,
        0,
        "到期房间须被物理删除",
      );
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        0,
        "room_topic 随房间级联删除",
      );
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2",
            tenant,
            expiryRoom,
          )
        )[0].n,
        0,
      );
      empty404(await get(expiryPath + "/topics", headers), "清理后列题");
      empty404(
        await createTopic(
          { requestId: "gone-topic", expectedRevision: 1, title: "已清理" },
          headers,
          expiryRoom,
        ),
        "清理后建题",
      );
      empty404(
        await get(expiryPath + "/events?topicId=" + expTopic, headers),
        "清理后读题",
      );
      // 重开新房：新 room、新默认题，旧题不可访问、不复制历史、不重绑
      const reopened = (await send("开房", "dev", expiryChat)).roomId!;
      assert.notEqual(reopened, expiryRoom);
      const reopenedDefault = defaultTopicId(tenant, reopened);
      assert.notEqual(reopenedDefault, expTopic);
      empty404(
        await get(
          "/rooms/" + reopened + "/events?topicId=" + expTopic,
          headers,
        ),
        "旧题不得在新房可读",
      );
      const reopenedTopics = await get(
        "/rooms/" + reopened + "/topics",
        headers,
      );
      assert.equal(reopenedTopics.statusCode, 200, reopenedTopics.body);
      assert.deepEqual(
        reopenedTopics.json().topics.map((t: any) => t.topicId),
        [reopenedDefault],
      );
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_member WHERE tenant=$1 AND room=$2",
            tenant,
            reopened,
          )
        )[0].n,
        1,
        "新房仅房主，无自动重绑",
      );
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_agent WHERE tenant=$1 AND room=$2 AND (device IS NOT NULL OR consent OR seen IS NOT NULL)",
            tenant,
            reopened,
          )
        )[0].n,
        0,
        "无自动重绑设备/代理",
      );
      console.log("到期与跨日通过");

      // ---------- 10. 已结束房间：建题 closed，读取仍可 ----------
      const endedChat = "group-ended";
      const endedRoom = (await send("开房", "dev", endedChat)).roomId!;
      const endedTopic = await createTopic(
        { requestId: "ended-ok", expectedRevision: 1, title: "结束前话题" },
        headers,
        endedRoom,
      );
      assert.equal(endedTopic.statusCode, 200, endedTopic.body);
      assert.equal((await send("结束", "dev", endedChat)).code, "ended");
      const endedCreate = await createTopic(
        { requestId: "ended-create", expectedRevision: 2, title: "结束后建题" },
        headers,
        endedRoom,
      );
      assert.equal(endedCreate.statusCode, 409, endedCreate.body);
      assert.deepEqual(endedCreate.json(), { code: "closed" });
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_topic WHERE title=$1",
            "结束后建题",
          )
        )[0].n,
        0,
      );
      assert.equal(
        (await get("/rooms/" + endedRoom + "/topics", headers)).statusCode,
        200,
      );
      console.log("已结束房间通过");

      console.log("room-topics OK");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
