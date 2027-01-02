import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import { collabNotices } from "../packages/domain/room-request.ts";
import { defaultTopicId, topicsEnabled } from "../packages/db/room-topics.ts";
import {
  collabResult,
  privateTodo,
  resultCodes,
  todoActionNames,
  todoActionsByState,
  todoStates,
  type CollabResult,
  type PrivateTodo,
  type TodoState,
} from "../packages/contracts/room-collab.ts";
import {
  deriveTodoState,
  invitationAction,
  invitationCodeStatus,
  invitationsEnabled,
  receiptStateOf,
  todoDtoOf,
} from "../packages/db/room-invitations.ts";

// B06 (#155) 本人邀请和私有待办：隔离集群、虚构数据。
// 覆盖：离线纯函数与 fixture、旧库升级与幂等、建邀请/草稿回填、本人可见性与
// 网页鉴权、reply/useAgent/later/decline/withdraw、触发下一位、两端并发只生效
// 一次、设备 RPC、room_receipt 四态、开关回退与隐私扫描。

// ---------- 0. 纯函数与 fixture ----------
const fixture = JSON.parse(
  readFileSync("tests/fixtures/room-invitations.json", "utf8"),
);
assert.equal(fixture.version, 1);

function keysOf(value: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((item) => keysOf(item, out));
  else if (value && typeof value === "object")
    for (const [key, item] of Object.entries(value)) {
      out.add(key);
      keysOf(item, out);
    }
  return out;
}
function assertNoForbidden(value: unknown, forbidden: string[], label: string) {
  const keys = keysOf(value);
  for (const item of forbidden)
    assert(!keys.has(item), label + " 不应包含键 " + item);
}

// 开关：与 topicsEnabled 同一交集，不新增环境变量
const onEnv = { WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true" };
assert.equal(invitationsEnabled(onEnv), true);
assert.equal(invitationsEnabled(onEnv), topicsEnabled(onEnv));
assert.equal(invitationsEnabled({ ...onEnv, WB_ROOM_AGENTS_V2: "true" }), true);
for (const off of [
  { WB_ROOM_ENABLED: "true" },
  { WB_ROOM_COLLAB_V1: "true" },
  { WB_ROOM_COLLAB_V1: "1", WB_ROOM_ENABLED: "true" },
  { WB_ROOM_COLLAB_V1: "TRUE", WB_ROOM_ENABLED: "true" },
  {
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
    WB_ROOM_AGENTS_V2: "false",
  },
  { WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: " true" },
  { WB_ROOM_COLLAB_V1: "true ", WB_ROOM_ENABLED: "true" },
] as Record<string, string | undefined>[])
  assert.equal(invitationsEnabled(off), false, JSON.stringify(off));
console.log("开关矩阵通过");

// 动作请求 schema 正反
for (const valid of fixture.actions.valid) {
  const parsed = invitationAction.safeParse(valid);
  assert.equal(
    parsed.success,
    true,
    "动作正例应通过: " + valid.action + "/" + valid.requestId,
  );
}
for (const item of fixture.actions.invalid) {
  const payload = structuredClone(item.payload) as Record<string, unknown>;
  if (item.expand?.text)
    payload.text = String(item.expand.text.repeat).repeat(
      Number(item.expand.text.count),
    );
  assert.equal(
    invitationAction.safeParse(payload).success,
    false,
    "动作反例应拒绝: " + item.label,
  );
}
assert.equal(
  invitationAction.safeParse({
    requestId: "a",
    expectedRevision: 1,
    action: "reply",
    text: "字".repeat(4096),
  }).success,
  true,
  "4096 码点允许",
);
assert.equal(
  invitationAction.safeParse({
    requestId: "a",
    expectedRevision: 1,
    action: "reply",
    text: "字".repeat(4097),
  }).success,
  false,
  "4097 码点拒绝",
);
const useAgent = invitationAction.safeParse({
  requestId: "a",
  expectedRevision: 1,
  action: "useAgent",
  agentId: fixture.ids.agent,
});
assert(useAgent.success && useAgent.data.action === "useAgent");
for (const key of ["draft", "tid", "threadId", "reason"]) {
  assert.equal(
    invitationAction.safeParse({
      requestId: "a",
      expectedRevision: 1,
      action: "decline",
      [key]: "x",
    }).success,
    false,
    "多余键 " + key + " 拒绝",
  );
}
console.log("动作 schema 正反通过");

// 7 状态 × 5 动作矩阵与顺序
assert.deepEqual(Object.keys(fixture.matrix).sort(), [...todoStates].sort());
for (const state of todoStates) {
  assert.deepEqual(
    [...todoActionsByState[state]],
    fixture.matrix[state],
    state + " 允许动作与顺序",
  );
  assert.deepEqual(todoActionsByState[state], fixture.matrix[state]);
  for (const action of todoActionNames) {
    const allowed = fixture.matrix[state].includes(action);
    assert.equal(
      todoActionsByState[state].includes(action),
      allowed,
      state + " 对 " + action + " 的允许性",
    );
  }
}
console.log("状态动作矩阵通过");

// 状态推导（#185：邀请自身 expires 参与推导）
for (const item of fixture.derive) {
  assert.equal(
    typeof item.expired,
    "boolean",
    "状态推导 fixture 须显式给出 expired: " + item.label,
  );
  const got = deriveTodoState(
    item.stored as TodoState,
    item.request as string,
    item.room,
    item.expired,
  );
  assert.equal(got, item.expect, "状态推导: " + item.label);
}
console.log("状态推导通过");

// DTO 投影、键白名单与 D-1
for (const item of fixture.todos) {
  const dto = todoDtoOf(
    item.input as never,
    item.state as TodoState,
    item.revision,
  );
  assert.deepEqual(dto, item.expect, "DTO 投影: " + item.label);
  assert.equal(
    privateTodo.safeParse(dto).success,
    true,
    "合同自检: " + item.label,
  );
  assert.equal(
    JSON.stringify(Object.keys(dto)) ===
      JSON.stringify(Object.keys(item.expect)),
    true,
    "DTO 键集合固定: " + item.label,
  );
  assertNoForbidden(dto, fixture.forbiddenKeys, "DTO " + item.label);
  assert(!("profileId" in dto), "D-1: 不下发 profileId");
}
const sampleDto = todoDtoOf(
  fixture.todos[0].input as never,
  "pending",
  fixture.todos[0].revision,
);
assert.equal(
  privateTodo.safeParse(sampleDto).success,
  true,
  "D-1: 省略可选 profileId 通过冻结 schema",
);
assert.equal(
  privateTodo.safeParse({
    ...sampleDto,
    profileId: fixture.profileIdDecision.rejectedProfileId,
  }).success,
  false,
  "D-1 证据: AG-<uuid> 形式的 profileId 被冻结 schema 拒绝",
);
assert.equal(
  privateTodo.safeParse({ ...sampleDto, profileId: fixture.ids.agent }).success,
  true,
  "冻结 schema 允许可选 UUID（但 B06 不伪造、不下发）",
);
assert.equal(
  privateTodo.safeParse({ ...sampleDto, actions: ["reply"] }).success,
  false,
  "actions 与状态不符须拒绝",
);
assert.throws(() =>
  todoDtoOf(
    {
      ...(fixture.todos[0].input as Record<string, unknown>),
      id: "not-uuid",
    } as never,
    "pending",
    1,
  ),
);
console.log("DTO 投影与 D-1 通过");

// room_receipt 四态
for (const item of fixture.receipts) {
  const got = receiptStateOf({
    job: item.job,
    outbox: item.outbox,
    room: item.room,
  });
  assert.deepEqual(got, item.expect, "回执四态: " + item.label);
}
const receiptStates = new Set(fixture.receipts.map((r: any) => r.expect.state));
assert.deepEqual([...receiptStates].sort(), [
  "checking",
  "delivered",
  "invalid",
  "unsubmitted",
]);
console.log("回执四态通过");

// HTTP 状态码映射
for (const code of resultCodes) {
  const expected =
    code === "ok" || code === "replayed" ? 200 : code === "invalid" ? 400 : 409;
  assert.equal(invitationCodeStatus(code), expected, code);
}
console.log("结果码状态映射通过");

// ---------- 数据库 ----------
const pg = await cluster("test-invitations-" + randomUUID());
try {
  // ---------- 1. 旧库升级与幂等 ----------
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
    "room_topics.sql",
    "room_requests.sql",
    "room_sync.sql",
    "room_profiles.sql",
    "room_controls.sql",
    "room_reports.sql",
  ];
  const legacy = new Client({
    connectionString: await pg.database("wb_invitations_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of baseMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const before = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name='room_invitation'",
    );
    assert.equal(before.rowCount, 0, "旧库不应已有 room_invitation");
    await legacy.query("INSERT INTO workspace(tenant) VALUES('fixture')");
    await legacy.query(
      `INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,next_seq,revision,expires)
       VALUES('fixture','legacy-room','legacy-chat','dev','["dev","qa","ops"]',9,5,now()+interval '10 hours'),
             ('fixture','legacy-expired','legacy-chat-2','dev','["dev"]',3,2,now()-interval '1 hour')`,
    );
    await legacy.query(
      `INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from)
       VALUES('fixture','legacy-room','dev',1,'A','host',1),
             ('fixture','legacy-room','qa',1,'B','member',1),
             ('fixture','legacy-room','ops',1,NULL,'member',1),
             ('fixture','legacy-expired','dev',1,'A','host',1)`,
    );
    const topicA = defaultTopicId("fixture", "legacy-room");
    const topicB = defaultTopicId("fixture", "legacy-expired");
    await legacy.query(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       SELECT tenant,id,$1,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant='fixture' AND id='legacy-room'`,
      [topicA],
    );
    await legacy.query(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       SELECT tenant,id,$1,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant='fixture' AND id='legacy-expired'`,
      [topicB],
    );
    await legacy.query(
      "INSERT INTO room_inbox(tenant,chat_id,message_id,state) VALUES('fixture','legacy-chat','m-1','done')",
    );
    const inboxBefore = (
      await legacy.query<{ column_name: string }>(
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='room_inbox' ORDER BY ordinal_position",
      )
    ).rows.map((r) => r.column_name);
    const agentUuid = randomUUID();
    async function legacyRequest(
      room: string,
      topic: string,
      requestId: string,
      state: string,
      snapshot: string,
      result: string | null,
      turns: [number, string, string | null][],
    ) {
      const inserted = await legacy.query<{ id: string }>(
        `INSERT INTO room_request(tenant,room,topic_id,request_id,requester_uid,digest,mode,rounds,snapshot,state,next_turn,total_turns,result,expires)
         VALUES('fixture',$1,$2,$3,'dev','d','discuss',1,$4::jsonb,$5,1,$6,$7::jsonb,now()+interval '10 hours') RETURNING id`,
        [room, topic, requestId, snapshot, state, turns.length, result],
      );
      const id = inserted.rows[0].id;
      for (const [index, uid, agent] of turns)
        await legacy.query(
          `INSERT INTO room_request_turn(tenant,room,request,turn_index,round,uid,agent_id,sees,state)
           VALUES('fixture',$1,$2,$3,1,$4,$5,'frozen_input','pending')`,
          [room, id, index, uid, agent],
        );
      return id;
    }
    await legacyRequest(
      "legacy-room",
      topicA,
      "legacy-r1",
      "completed",
      '{"question":"q","sourceSeq":2}',
      '{"seq":4,"revision":5}',
      [[1, "dev", null]],
    );
    await legacyRequest(
      "legacy-room",
      topicA,
      "legacy-r2",
      "active",
      '{"question":"q"}',
      null,
      [
        [1, "qa", null],
        [2, "qa", null],
        [3, "dev", agentUuid],
      ],
    );
    await legacyRequest(
      "legacy-room",
      topicA,
      "legacy-r3",
      "cancelled",
      '{"question":"q"}',
      null,
      [[1, "ops", null]],
    );
    await legacyRequest(
      "legacy-room",
      topicA,
      "legacy-r4",
      "draft",
      '{"question":"q"}',
      null,
      [[1, "qa", null]],
    );
    await legacyRequest(
      "legacy-expired",
      topicB,
      "legacy-r5",
      "active",
      '{"question":"q"}',
      null,
      [[1, "dev", null]],
    );
    const invitationSql = readFileSync(
      "migrations/room_invitations.sql",
      "utf8",
    );
    await legacy.query(invitationSql);
    await legacy.query(invitationSql);
    const tableColumns = async (table: string) =>
      (
        await legacy.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY column_name",
          [table],
        )
      ).rows.map((r) => r.column_name);
    assert.deepEqual(await tableColumns("room_invitation"), [
      "created_at",
      "expires",
      "id",
      "material_seq",
      "owner_uid",
      "public_seq",
      "request",
      "request_id",
      "revision",
      "room",
      "state",
      "tenant",
      "topic_id",
      "updated_at",
    ]);
    assert.deepEqual(await tableColumns("room_invitation_action"), [
      "action",
      "actor_uid",
      "created_at",
      "digest",
      "invitation",
      "request_id",
      "result",
      "room",
      "tenant",
    ]);
    for (const table of ["room_invitation", "room_invitation_action"]) {
      for (const forbidden of [
        "text",
        "body",
        "draft",
        "reason",
        "tid",
        "thread_id",
        "profile",
        "profile_id",
        "device",
      ])
        assert(
          !(await tableColumns(table)).includes(forbidden),
          table + " 不应有列 " + forbidden,
        );
    }
    const indexes = (
      await legacy.query<{ indexname: string }>(
        "SELECT indexname FROM pg_indexes WHERE tablename IN ('room_invitation','room_invitation_action') ORDER BY indexname",
      )
    ).rows.map((r) => r.indexname);
    for (const index of [
      "room_invitation_owner",
      "room_invitation_request",
      "room_invitation_pkey",
      "room_invitation_action_pkey",
    ])
      assert(indexes.includes(index), "缺少索引 " + index);
    const backfilled = await legacy.query(
      `SELECT i.room,i.request_id,i.owner_uid,i.state,i.public_seq,i.material_seq,i.revision
       FROM room_invitation i ORDER BY i.room,i.request_id,i.owner_uid`,
    );
    assert.deepEqual(backfilled.rows, [
      {
        room: "legacy-expired",
        request_id: "legacy-r5",
        owner_uid: "dev",
        state: "expired",
        public_seq: null,
        material_seq: null,
        revision: 2,
      },
      {
        room: "legacy-room",
        request_id: "legacy-r1",
        owner_uid: "dev",
        state: "done",
        public_seq: 4,
        material_seq: 2,
        revision: 5,
      },
      {
        room: "legacy-room",
        request_id: "legacy-r2",
        owner_uid: "qa",
        state: "pending",
        public_seq: null,
        material_seq: null,
        revision: 5,
      },
      {
        room: "legacy-room",
        request_id: "legacy-r3",
        owner_uid: "ops",
        state: "expired",
        public_seq: null,
        material_seq: null,
        revision: 5,
      },
      {
        room: "legacy-room",
        request_id: "legacy-r4",
        owner_uid: "qa",
        state: "pending",
        public_seq: null,
        material_seq: null,
        revision: 5,
      },
    ]);
    assert.equal(
      (
        await legacy.query(
          "SELECT count(*)::int AS n FROM room_invitation_action",
        )
      ).rows[0].n,
      0,
      "回填不伪造动作历史",
    );
    assert.deepEqual(
      (
        await legacy.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='room_inbox' ORDER BY ordinal_position",
        )
      ).rows.map((r) => r.column_name),
      inboxBefore,
      "既有 room_inbox 结构不动",
    );
    assert.equal(
      (await legacy.query("SELECT count(*)::int AS n FROM room_inbox")).rows[0]
        .n,
      1,
      "既有 room_inbox 数据不动",
    );
    // 约束生效
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_invitation(tenant,room,request,topic_id,owner_uid,request_id,state,expires)
         SELECT 'fixture','legacy-room',id,topic_id,'qa','bad-state','bogus',expires FROM room_request WHERE request_id='legacy-r2'`,
      ),
      /room_invitation_state_check/,
    );
    const firstInvitation = (
      await legacy.query<{ id: string }>(
        "SELECT id::text AS id FROM room_invitation WHERE tenant='fixture' AND room='legacy-room' AND request_id='legacy-r1'",
      )
    ).rows[0].id;
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_invitation(tenant,room,request,topic_id,owner_uid,request_id,expires)
         SELECT 'fixture','legacy-room',id,topic_id,'dev','legacy-r1',expires FROM room_request WHERE request_id='legacy-r1'`,
      ),
      /room_invitation_tenant_room_request_owner_uid_key|duplicate key/,
    );
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_invitation(tenant,room,request,topic_id,owner_uid,request_id,expires)
         SELECT 'fixture','legacy-room',id,topic_id,'dev','bad id!',expires FROM room_request WHERE request_id='legacy-r1'`,
      ),
      /room_invitation_request_id_check/,
    );
    // 动作表：只存摘要与结果，随邀请级联删除
    await legacy.query(
      `INSERT INTO room_invitation_action(tenant,room,actor_uid,request_id,invitation,action,digest,result)
       VALUES('fixture','legacy-room','dev','act-legacy',$1,'later',$2,'{"code":"ok"}')`,
      [firstInvitation, hash("canonical")],
    );
    await legacy.query(invitationSql);
    assert.equal(
      (
        await legacy.query(
          "SELECT count(*)::int AS n FROM room_invitation_action",
        )
      ).rows[0].n,
      1,
      "重建/重放不删除已有动作回执",
    );
    await legacy.query(
      "DELETE FROM room WHERE tenant='fixture' AND id IN ('legacy-room','legacy-expired')",
    );
    assert.equal(
      (await legacy.query("SELECT count(*)::int AS n FROM room_invitation"))
        .rows[0].n,
      0,
      "删除房间级联清理 room_invitation",
    );
    assert.equal(
      (
        await legacy.query(
          "SELECT count(*)::int AS n FROM room_invitation_action",
        )
      ).rows[0].n,
      0,
      "删除房间级联清理 room_invitation_action",
    );
    console.log("旧库升级、约束与级联删除通过");
  } finally {
    await legacy.end();
  }

  // ---------- 主库 ----------
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_invitations"), tenant);
  try {
    await db.migrate();
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    const bridge = () => new BridgeQueue(db, tenantKey);
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows as any[];
    process.env.WB_ROOM_ENABLED = "true";
    process.env.WB_ROOM_COLLAB_V1 = "true";
    delete process.env.WB_ROOM_AGENTS_V2;
    let listed = ["dev", "qa", "ops", "lead"];
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: { tenantKey, listMembers: async () => listed },
    });
    const jsonBodies: unknown[] = [];
    try {
      async function send(text: string, senderId = "dev", chat = "g") {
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
            { tenantKey, chatId: chat, uids: listed },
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
      const rpc = async (
        d: Device,
        payload: object,
        status = 200,
      ): Promise<any> => {
        const res = await app.inject({
          method: "POST",
          url: "/duet/rpc",
          headers: { host: "127.0.0.1", authorization: "Bearer " + d.token },
          payload,
        });
        assert.equal(res.statusCode, status, res.body);
        return res.json();
      };
      async function login(uid: string) {
        const res = await app.inject({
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
      async function manage(roomId: string, payload: object, h: any) {
        const r = await app.inject({
          method: "POST",
          url: "/rooms/" + roomId + "/members",
          headers: h,
          payload,
        });
        assert.equal(r.statusCode, 200, r.body);
      }
      const freshDirectory = () =>
        sql(
          "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
          tenant,
          Date.now(),
        );
      const freshAgents = () =>
        sql(
          "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1",
          tenant,
        );
      // 刷新目录 lastSync 与 Agent 心跳（模拟真实在线），避免测试耗时导致的假离线
      async function fresh() {
        await freshDirectory();
        await freshAgents();
      }
      const a = await device("dev"),
        b = await device("qa"),
        o = await device("ops");
      const devH = await login("dev");
      const qaH = await login("qa");
      const opsH = await login("ops");
      const leadH = await login("lead");
      const rev = async (roomId: string) =>
        (
          await sql(
            "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].revision as number;
      async function bindAgent(
        d: Device,
        roomId: string,
        alias: string,
        roleText: string,
      ) {
        const out = await rpc(d, {
          op: "room_agent_bind",
          roomId,
          agentsV2: true,
          alias,
          roleText,
          consent: true,
          mode: "review",
        });
        assert.equal(out.agentsV2, true);
        return out.agentId as string;
      }
      async function drain(chat: string) {
        for (let i = 0; i < 100; i++) {
          await fresh();
          const q = bridge();
          const ref = await q.next(chat);
          if (!ref) return;
          const claimed = await q.transition(chat, ref, listed, "claim");
          assert(claimed);
          assert(
            await q.transition(chat, ref, listed, "check", claimed.attempts),
          );
          await q.transition(
            chat,
            ref,
            listed,
            "finish",
            claimed.attempts,
            "receipt",
          );
        }
      }
      async function openRoom(
        chat: string,
        options: { inviteLead?: boolean; bindAgents?: boolean } = {},
      ) {
        const opened = await send("开房", "dev", chat);
        const roomId = opened.roomId!;
        assert.equal((await send("加入", "qa", chat)).code, "joined");
        await manage(
          roomId,
          { action: "invite", uid: "ops", role: "member" },
          devH,
        );
        await manage(roomId, { action: "accept" }, opsH);
        if (options.inviteLead) {
          await manage(
            roomId,
            { action: "invite", uid: "lead", role: "member" },
            devH,
          );
          await manage(roomId, { action: "accept" }, leadH);
        }
        const topicId = defaultTopicId(tenant, roomId);
        await sql(
          `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
           SELECT tenant,id,$3,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2
           ON CONFLICT DO NOTHING`,
          tenant,
          roomId,
          topicId,
        );
        // 旧 A/B 槽位由 room_member 触发器生成 legacy 镜像，v2 绑定使用 C/D/E。
        let agentA: string | undefined;
        let agentB: string | undefined;
        let agentC: string | undefined;
        if (options.bindAgents !== false) {
          agentA = await bindAgent(a, roomId, "C", "主持");
          agentB = await bindAgent(b, roomId, "D", "复核");
          agentC = await bindAgent(o, roomId, "E", "补充");
        }
        await fresh();
        for (const [d, slot] of [
          [a, "A"],
          [b, "B"],
        ] as const)
          await rpc(d, {
            op: "room_bind",
            roomId,
            slot,
            consent: true,
            mode: "review",
          });
        await drain(chat);
        await fresh();
        return {
          roomId,
          topicId,
          agentA: agentA as string,
          agentB: agentB as string,
          agentC: agentC as string,
        };
      }
      async function submit(
        roomId: string,
        actor: string,
        body: Record<string, unknown>,
      ) {
        await fresh();
        const { expectedRevision, ...rest } = body as any;
        return queue.submitCollab({
          request: {
            roomId,
            expectedRevision: expectedRevision ?? (await rev(roomId)),
            ...rest,
          },
          actorUid: actor,
          actorEpoch: 1,
          source: "feishu",
          roster: listed,
        });
      }
      async function pollAgent(roomId: string, d: Device, agentId: string) {
        await fresh();
        return rpc(d, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId,
          collabV1: true,
        });
      }
      const resultRpc = (
        roomId: string,
        d: Device,
        agentId: string,
        job: any,
        body: Record<string, unknown>,
        status = 200,
      ) =>
        rpc(
          d,
          {
            op: "room_result",
            roomId,
            agentsV2: true,
            agentId,
            collabV1: true,
            jobId: job.jobId,
            revision: job.revision,
            ...body,
          },
          status,
        );
      async function finishOutbox(roomId: string, id: string, chat: string) {
        await fresh();
        const q = bridge();
        const ref = { id, room: roomId };
        const claimed = await q.transition(chat, ref, listed, "claim");
        assert(claimed, "应可领取 outbox");
        assert(
          await q.transition(chat, ref, listed, "check", claimed.attempts),
        );
        await q.transition(
          chat,
          ref,
          listed,
          "finish",
          claimed.attempts,
          "receipt",
        );
        return claimed.text as string;
      }
      const invitationRows = (roomId: string, owner?: string) =>
        sql(
          `SELECT *,floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms
           FROM room_invitation WHERE tenant=$1 AND room=$2 ${
             owner ? "AND owner_uid=$3" : ""
           } ORDER BY created_at,id`,
          tenant,
          roomId,
          ...(owner ? [owner] : []),
        );
      async function inviteOf(
        roomId: string,
        owner: string,
        requestId: string,
      ) {
        const row = (
          await sql(
            "SELECT id::text AS id FROM room_invitation WHERE tenant=$1 AND room=$2 AND owner_uid=$3 AND request_id=$4",
            tenant,
            roomId,
            owner,
            requestId,
          )
        )[0];
        return row?.id as string | undefined;
      }
      const eventsOf = (roomId: string) =>
        sql(
          "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 ORDER BY seq",
          tenant,
          roomId,
        );
      const jobsOf = (roomId: string) =>
        sql(
          "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 ORDER BY scheduled_at,id",
          tenant,
          roomId,
        );
      const actionRows = (roomId: string, actorUid?: string) =>
        sql(
          `SELECT * FROM room_invitation_action WHERE tenant=$1 AND room=$2 ${
            actorUid ? "AND actor_uid=$3" : ""
          } ORDER BY created_at`,
          tenant,
          roomId,
          ...(actorUid ? [actorUid] : []),
        );
      // 网页入口
      const invUrl = (roomId: string) => "/rooms/" + roomId + "/invitations";
      const getInv = async (
        roomId: string,
        h: Record<string, string> = devH,
        query = "",
      ) => {
        await freshDirectory();
        const res = await app.inject({
          method: "GET",
          url: invUrl(roomId) + query,
          headers: h,
        });
        if (res.statusCode === 200) jsonBodies.push(res.json());
        return res;
      };
      const postAct = async (
        roomId: string,
        inviteId: string,
        body: object,
        h: Record<string, string> = devH,
        options: { directory?: boolean } = {},
      ) => {
        if (options.directory !== false) await freshDirectory();
        const res = await app.inject({
          method: "POST",
          url: invUrl(roomId) + "/" + inviteId + "/actions",
          headers: h,
          payload: body,
        });
        if (res.headers["content-type"]?.includes("json"))
          jsonBodies.push(res.json());
        return res;
      };
      const empty404 = (
        res: { statusCode: number; body: string },
        label: string,
      ) => {
        assert.equal(res.statusCode, 404, label + ": " + res.body);
        assert.equal(res.body, "", label + " 响应体须为空");
      };
      // 设备入口
      const inboxRpc = async (d: Device, roomId: string, status = 200) => {
        await freshDirectory();
        const out = await rpc(
          d,
          { op: "room_inbox", roomId, agentsV2: true, collabV1: true },
          status,
        );
        if (status === 200) jsonBodies.push(out);
        return out;
      };
      const decideRpc = async (
        d: Device,
        roomId: string,
        body: Record<string, unknown>,
        status = 200,
        options: { directory?: boolean } = {},
      ) => {
        if (options.directory !== false) await freshDirectory();
        const out = await rpc(
          d,
          {
            op: "room_decide",
            roomId,
            agentsV2: true,
            collabV1: true,
            ...body,
          },
          status,
        );
        if (status === 200) jsonBodies.push(out);
        return out;
      };
      const receiptRpc = (
        d: Device,
        roomId: string,
        jobId: string,
        status = 200,
      ) =>
        rpc(
          d,
          { op: "room_receipt", roomId, agentsV2: true, collabV1: true, jobId },
          status,
        ).then((out) => {
          if (status === 200) jsonBodies.push(out);
          return out;
        });
      const actId = () => "act-" + randomUUID().slice(0, 8);

      // ========== 2/3. 建邀请、草稿回填、显式 Agent 目标无邀请 ==========
      const r1 = await openRoom("r1", { inviteLead: true });
      const jobs0 = (await jobsOf(r1.roomId)).length;
      const subA = await submit(r1.roomId, "dev", {
        topicId: r1.topicId,
        requestId: "req-solo-qa",
        mode: "solo",
        question: "请 qa 本人回答",
        targets: [{ uid: "qa" }],
        sourceSeq: 1,
      });
      assert.equal(subA.code, "ok", JSON.stringify(subA));
      assert.equal(subA.result!.code, "ok", JSON.stringify(subA));
      const firstSeq = subA.result!.seq as number;
      const qaInv = (await inviteOf(r1.roomId, "qa", "req-solo-qa"))!;
      assert(qaInv, "人工目标应得一条邀请");
      const qaRow = (await invitationRows(r1.roomId, "qa")).find(
        (row) => row.id === qaInv,
      );
      assert.equal(qaRow.state, "pending");
      assert.equal(qaRow.public_seq, firstSeq, "publicSeq 为公开提问 seq");
      assert.equal(qaRow.material_seq, 1, "material_seq 记录 sourceSeq");
      assert.equal(qaRow.request_id, "req-solo-qa");
      assert.equal(qaRow.revision, 1);
      assert.equal((await jobsOf(r1.roomId)).length, jobs0, "建邀请不创建 job");

      const subB = await submit(r1.roomId, "dev", {
        topicId: r1.topicId,
        requestId: "req-draft-dev",
        mode: "solo",
        question: "草稿问题",
        targets: [{ uid: "dev" }],
      });
      assert.equal(subB.result!.code, "ok", JSON.stringify(subB));
      assert.equal(subB.result!.seq, undefined, "草稿请求不分配 public seq");
      const devInv = (await inviteOf(r1.roomId, "dev", "req-draft-dev"))!;
      const devDraftRow = (await invitationRows(r1.roomId, "dev")).find(
        (row) => row.id === devInv,
      );
      assert.equal(devDraftRow.state, "pending");
      assert.equal(devDraftRow.public_seq, null, "草稿期 publicSeq 省略");
      const draftReq = (
        await sql(
          "SELECT state FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-draft-dev'",
          tenant,
          r1.roomId,
        )
      )[0];
      assert.equal(draftReq.state, "draft");

      const subC = await submit(r1.roomId, "dev", {
        topicId: r1.topicId,
        requestId: "req-agents-only",
        mode: "chain",
        question: "两位 Agent 点评",
        targets: [
          { uid: "dev", agentId: r1.agentA },
          { uid: "qa", agentId: r1.agentB },
        ],
      });
      assert.equal(subC.result!.code, "ok", JSON.stringify(subC));
      const agentOnlyInvites = await sql(
        `SELECT i.owner_uid FROM room_invitation i
         JOIN room_request r ON r.tenant=i.tenant AND r.room=i.room AND r.id=i.request
         WHERE i.tenant=$1 AND i.room=$2 AND r.request_id=$3`,
        tenant,
        r1.roomId,
        "req-agents-only",
      );
      assert.deepEqual(agentOnlyInvites, [], "显式 agentId 目标无邀请");
      assert.equal(
        (await jobsOf(r1.roomId)).length,
        jobs0,
        "仅建邀请不创建任何 job",
      );

      // 列表只含本人条目
      const qaListRes = await getInv(r1.roomId, qaH);
      assert.equal(qaListRes.statusCode, 200, qaListRes.body);
      const qaList = qaListRes.json();
      assert.equal(qaList.invitations.length, 1, "列表只含本人条目");
      assert.equal(qaList.invitations[0].todoId, qaInv);
      assert.equal(qaList.invitations[0].ownerUid, "qa");
      assert.equal(qaList.invitations[0].publicSeq, firstSeq);
      assert.deepEqual(qaList.invitations[0].actions, [
        "reply",
        "useAgent",
        "later",
        "decline",
        "withdraw",
      ]);
      assert.deepEqual(qaList.waiting, {
        uid: "qa",
        expiresAtMs: Math.floor(qaRow.expires_ms),
      });
      assertNoForbidden(
        qaList,
        [
          "profileId",
          "material_seq",
          "materialSeq",
          "tid",
          "threadId",
          "draft",
          "token",
          "device",
          "reason",
          "text",
        ],
        "qa 列表",
      );
      const devList = (await getInv(r1.roomId, devH)).json();
      assert.equal(devList.invitations.length, 1);
      assert.equal(devList.invitations[0].ownerUid, "dev");
      assert.equal(devList.invitations[0].publicSeq, undefined);
      assert(!("profileId" in devList.invitations[0]));
      const opsList = (await getInv(r1.roomId, opsH)).json();
      assert.deepEqual(opsList.invitations, []);
      assert.deepEqual(opsList.waiting, {
        uid: "qa",
        expiresAtMs: Math.floor(qaRow.expires_ms),
      });

      // 草稿期动作 → closed，无副作用
      const revBeforeReply = await rev(r1.roomId);
      const draftAction = await postAct(
        r1.roomId,
        devInv,
        {
          requestId: actId(),
          expectedRevision: revBeforeReply,
          action: "reply",
          text: "草稿期不能答",
        },
        devH,
      );
      assert.equal(draftAction.statusCode, 409, draftAction.body);
      assert.equal(draftAction.json().result.code, "closed");
      assert.equal(draftAction.json().invitation.state, "pending");

      // ========== 5. reply：不需要设备绑定、一份公开事件 ==========
      const eventsBefore = (await eventsOf(r1.roomId)).length;
      await fresh();
      const staleRev = await postAct(
        r1.roomId,
        qaInv,
        {
          requestId: actId(),
          expectedRevision: revBeforeReply + 1,
          action: "reply",
          text: "过期版本",
        },
        qaH,
      );
      assert.equal(staleRev.statusCode, 409, staleRev.body);
      assert.equal(staleRev.json().result.code, "stale_revision");
      assert.equal(staleRev.json().result.retry, "new_request_after_change");
      assert.equal(staleRev.json().invitation.state, "pending");
      assert.equal((await eventsOf(r1.roomId)).length, eventsBefore);
      assert.equal(
        (await actionRows(r1.roomId, "qa")).length,
        0,
        "被拒绝的动作不写表",
      );

      const replyReqId = actId();
      const replyText = "机密答复正文·甲";
      const okRes = await postAct(
        r1.roomId,
        qaInv,
        {
          requestId: replyReqId,
          expectedRevision: revBeforeReply,
          action: "reply",
          text: replyText,
        },
        qaH,
      );
      assert.equal(okRes.statusCode, 200, okRes.body);
      const okBody = okRes.json();
      assert.equal(okBody.result.code, "ok");
      assert.equal(okBody.result.outcome, "replied");
      assert.equal(okBody.result.requestId, replyReqId);
      assert.equal(okBody.result.roomId, r1.roomId);
      assert.equal(okBody.result.topicId, r1.topicId);
      assert.equal(okBody.result.retry, "none");
      assert.equal(okBody.invitation.state, "done");
      assert.equal(okBody.invitation.revision, await rev(r1.roomId));
      assert.equal(okBody.invitation.publicSeq, firstSeq);
      const eventsAfter = await eventsOf(r1.roomId);
      // reply 完成 solo 请求后，调度器自动提升草稿（写出一条公开 question），
      // 因此新增 2 条事件：1 份 answer + 1 份被提升草稿的 question。
      assert.equal(
        eventsAfter.length,
        eventsBefore + 2,
        "reply 只写一份 answer，随后提升草稿写一份 question",
      );
      const answer = eventsAfter.find((e) => e.seq === okBody.result.seq);
      assert(answer, "结果 seq 对应 answer 事件");
      assert.equal(answer.kind, "answer");
      assert.equal(answer.author_uid, "qa");
      assert.equal(answer.actor, "B");
      assert.equal(answer.source, "web");
      assert.equal(answer.topic_id, r1.topicId);
      assert.match(answer.text, /机密答复正文·甲$/);
      const promotedQuestion = eventsAfter.at(-1);
      assert.equal(promotedQuestion.kind, "question");
      assert.equal(promotedQuestion.author_uid, "dev");
      assert.match(promotedQuestion.text, /草稿问题/);
      const reqRow = (
        await sql(
          "SELECT state,next_turn FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-solo-qa'",
          tenant,
          r1.roomId,
        )
      )[0];
      assert.equal(reqRow.state, "completed");
      assert.equal(reqRow.next_turn, 2);
      assert.equal(
        (await invitationRows(r1.roomId, "qa")).find((row) => row.id === qaInv)
          .state,
        "done",
      );
      const ledger = await actionRows(r1.roomId, "qa");
      assert.equal(ledger.length, 1);
      assert.equal(ledger[0].action, "reply");
      assert.equal(ledger[0].invitation, qaInv);
      assert.match(ledger[0].digest, /^[a-f0-9]{64}$/, "摘要为哈希规范串");
      assert(!String(ledger[0].digest).includes(replyText), "摘要不含正文明文");
      assert(
        !JSON.stringify(ledger[0].result).includes(replyText),
        "回执不存正文",
      );

      // 同载荷重放：原结果原文，无第二份事件，不要求 expectedRevision 仍为当前
      const replay = await postAct(
        r1.roomId,
        qaInv,
        {
          requestId: replyReqId,
          expectedRevision: revBeforeReply,
          action: "reply",
          text: replyText,
        },
        qaH,
      );
      assert.equal(replay.statusCode, 200, replay.body);
      assert.deepEqual(replay.json().result, okBody.result, "重放返回原结果");
      assert.equal(
        (await eventsOf(r1.roomId)).length,
        eventsBefore + 2,
        "重放不新增事件",
      );
      // 同 requestId 异载荷 → conflict 不写表
      const conflict = await postAct(
        r1.roomId,
        qaInv,
        {
          requestId: replyReqId,
          expectedRevision: revBeforeReply,
          action: "reply",
          text: "另一份正文",
        },
        qaH,
      );
      assert.equal(conflict.statusCode, 409, conflict.body);
      assert.equal(conflict.json().result.code, "conflict");
      assert.equal(conflict.json().result.retry, "new_request_after_change");
      assert.equal((await actionRows(r1.roomId, "qa")).length, 1);
      assert.equal((await eventsOf(r1.roomId)).length, eventsBefore + 2);
      // 已完成请求再动作 → closed
      const closedRes = await postAct(
        r1.roomId,
        qaInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r1.roomId),
          action: "reply",
          text: "再答一次",
        },
        qaH,
      );
      assert.equal(closedRes.statusCode, 409, closedRes.body);
      assert.equal(closedRes.json().result.code, "closed");

      // 草稿提升后回填 publicSeq
      await fresh();
      const draftAfter = (
        await sql(
          "SELECT state,result FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-draft-dev'",
          tenant,
          r1.roomId,
        )
      )[0];
      assert.equal(draftAfter.state, "active", "草稿请求提升为 active");
      const promotedSeq = (draftAfter.result as { seq?: number })?.seq;
      assert.equal(typeof promotedSeq, "number");
      const devRowAfter = (await invitationRows(r1.roomId, "dev")).find(
        (row) => row.id === devInv,
      );
      assert.equal(devRowAfter.public_seq, promotedSeq, "提升后回填 publicSeq");
      const devList2 = (await getInv(r1.roomId, devH)).json();
      assert.equal(devList2.invitations[0].publicSeq, promotedSeq);
      assert.deepEqual(devList2.waiting, {
        uid: "dev",
        expiresAtMs: Math.floor(devRowAfter.expires_ms),
      });
      const devReply = await postAct(
        r1.roomId,
        devInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r1.roomId),
          action: "reply",
          text: "起草人的最终答复",
        },
        devH,
      );
      assert.equal(devReply.statusCode, 200, devReply.body);
      assert.equal(devReply.json().result.code, "ok");
      assert.equal(devReply.json().invitation.state, "done");

      // ========== 6. useAgent：本人合格 Agent 接管，人工作次保留 ==========
      const r2 = await openRoom("r2", { inviteLead: true });
      const subUse = await submit(r2.roomId, "dev", {
        topicId: r2.topicId,
        requestId: "req-use",
        mode: "independent",
        question: "请 qa 与 ops 各答一次",
        targets: [{ uid: "qa" }, { uid: "ops" }],
      });
      assert.equal(subUse.result!.code, "ok", JSON.stringify(subUse));
      const useTurnsSql = `SELECT t.turn_index,t.uid,t.agent_id::text AS agent_id,t.state
        FROM room_request_turn t
        JOIN room_request r ON r.tenant=t.tenant AND r.room=t.room AND r.id=t.request
        WHERE r.tenant=$1 AND r.room=$2 AND r.request_id=$3 ORDER BY t.turn_index`;
      const useTurns = await sql(useTurnsSql, tenant, r2.roomId, "req-use");
      assert.deepEqual(
        useTurns.map((t: any) => [t.turn_index, t.uid, t.agent_id, t.state]),
        [
          [1, "qa", null, "awaiting_human"],
          [2, "ops", null, "pending"],
        ],
        "independent 人工作次依次等待",
      );
      const qaInv2 = (await inviteOf(r2.roomId, "qa", "req-use"))!;
      const opsInv2 = (await inviteOf(r2.roomId, "ops", "req-use"))!;
      assert(qaInv2 && opsInv2);
      // 他人邀请：空 404，不泄露存在性
      const foreignInv = await postAct(
        r2.roomId,
        qaInv2,
        {
          requestId: actId(),
          expectedRevision: await rev(r2.roomId),
          action: "later",
        },
        opsH,
      );
      empty404(foreignInv, "他人邀请不可见");
      // 指定非本人 Agent → denied
      await fresh();
      const wrongAgent = await postAct(
        r2.roomId,
        qaInv2,
        {
          requestId: actId(),
          expectedRevision: await rev(r2.roomId),
          action: "useAgent",
          agentId: r2.agentA,
        },
        qaH,
      );
      assert.equal(wrongAgent.statusCode, 409, wrongAgent.body);
      assert.equal(wrongAgent.json().result.code, "denied");
      assert.equal(wrongAgent.json().invitation.state, "pending");
      // 离线绑定不合格 → denied
      await sql(
        "UPDATE room_agent SET seen=clock_timestamp()-interval '5 minutes' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
        tenant,
        r2.roomId,
        r2.agentB,
      );
      const offlineAgent = await postAct(
        r2.roomId,
        qaInv2,
        {
          requestId: actId(),
          expectedRevision: await rev(r2.roomId),
          action: "useAgent",
        },
        qaH,
      );
      assert.equal(offlineAgent.statusCode, 409, offlineAgent.body);
      assert.equal(offlineAgent.json().result.code, "denied");
      await fresh();
      assert.equal(
        (await actionRows(r2.roomId, "qa")).length,
        0,
        "被拒的 useAgent 不写表",
      );
      const r2EventsBefore = (await eventsOf(r2.roomId)).length;
      const r2JobsBefore = (await jobsOf(r2.roomId)).length;
      const useReqId = actId();
      const useRes = await postAct(
        r2.roomId,
        qaInv2,
        {
          requestId: useReqId,
          expectedRevision: await rev(r2.roomId),
          action: "useAgent",
        },
        qaH,
      );
      assert.equal(useRes.statusCode, 200, useRes.body);
      const useBody = useRes.json();
      assert.equal(useBody.result.code, "ok");
      assert.equal(useBody.result.outcome, "use_agent");
      assert.equal(useBody.result.seq, undefined, "useAgent 无公开事件 seq");
      assert.equal(useBody.result.retry, "none");
      assert.equal(useBody.invitation.state, "accepted");
      assert.deepEqual(useBody.invitation.actions, [
        "reply",
        "useAgent",
        "withdraw",
      ]);
      assert.equal(useBody.invitation.todoId, qaInv2);
      assert.equal(
        (await eventsOf(r2.roomId)).length,
        r2EventsBefore,
        "useAgent 不直接写公开事件",
      );
      const r2Jobs = await jobsOf(r2.roomId);
      assert.equal(r2Jobs.length, r2JobsBefore + 1, "useAgent 只建一个 job");
      const useJob = r2Jobs.at(-1);
      assert.equal(useJob.agent_id, r2.agentB);
      assert.equal(useJob.turn, 1);
      assert.equal(useJob.state, "pending");
      const useTurns2 = await sql(useTurnsSql, tenant, r2.roomId, "req-use");
      assert.equal(useTurns2[0].agent_id, r2.agentB);
      assert.equal(useTurns2[0].state, "scheduled");
      assert.equal(useTurns2[1].agent_id, null, "后续人工作次保留");
      assert.equal(useTurns2[1].state, "pending");
      const useLedger = await actionRows(r2.roomId, "qa");
      assert.equal(useLedger.length, 1);
      assert.equal(useLedger[0].action, "useAgent");
      assert.match(useLedger[0].digest, /^[a-f0-9]{64}$/);
      const opsInbox2 = (await getInv(r2.roomId, opsH)).json();
      assert.equal(opsInbox2.invitations.length, 1);
      assert.equal(opsInbox2.invitations[0].todoId, opsInv2);
      assert.equal(opsInbox2.invitations[0].state, "pending");
      assert.equal(opsInbox2.waiting, null, "游标已交 Agent，无等待人工");
      const qaInbox2 = (await getInv(r2.roomId, qaH)).json();
      assert.equal(qaInbox2.invitations[0].state, "accepted");
      assert.equal(qaInbox2.waiting, null);
      // 接管后的 Agent 答复公开送达 → 人工作次轮到 ops
      const r2Poll = await pollAgent(r2.roomId, b, r2.agentB);
      assert(r2Poll.job, "接管后可领取 job");
      assert.equal(r2Poll.job.jobId, useJob.id);
      assert.equal(r2Poll.job.agentId, r2.agentB);
      assert(
        r2Poll.job.events.some((e: any) =>
          String(e.text).includes("请 qa 与 ops 各答一次"),
        ),
        "job 事件含公开原题",
      );
      assert.deepEqual(
        await resultRpc(r2.roomId, b, r2.agentB, r2Poll.job, {
          status: "ok",
          text: "机器替 qa 代答",
        }),
        { ok: true },
      );
      const r2Delivered = await finishOutbox(r2.roomId, r2Poll.job.jobId, "r2");
      assert.match(r2Delivered, /机器替 qa 代答/);
      const afterUseReq = (
        await sql(
          "SELECT state,next_turn FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-use'",
          tenant,
          r2.roomId,
        )
      )[0];
      assert.equal(afterUseReq.state, "active");
      assert.equal(afterUseReq.next_turn, 2);
      const useTurns3 = await sql(useTurnsSql, tenant, r2.roomId, "req-use");
      assert.equal(useTurns3[0].state, "delivered");
      assert.equal(useTurns3[1].state, "awaiting_human", "轮到下一位人工");
      assert.equal(useTurns3[1].agent_id, null);
      const qaInbox2b = (await getInv(r2.roomId, qaH)).json();
      assert.equal(qaInbox2b.invitations[0].state, "done");
      assert.deepEqual(qaInbox2b.invitations[0].actions, []);
      const opsInbox2b = (await getInv(r2.roomId, opsH)).json();
      assert.equal(opsInbox2b.invitations[0].state, "pending");
      assert.equal(opsInbox2b.waiting.uid, "ops");
      assert.equal(typeof opsInbox2b.waiting.expiresAtMs, "number");
      const opsReply2 = await postAct(
        r2.roomId,
        opsInv2,
        {
          requestId: actId(),
          expectedRevision: await rev(r2.roomId),
          action: "reply",
          text: "ops 自己回答",
        },
        opsH,
      );
      assert.equal(opsReply2.statusCode, 200, opsReply2.body);
      assert.equal(opsReply2.json().result.outcome, "replied");
      assert.equal(opsReply2.json().invitation.state, "done");
      assert.equal(
        (
          await sql(
            "SELECT state FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-use'",
            tenant,
            r2.roomId,
          )
        )[0].state,
        "completed",
      );
      console.log("useAgent 与人工轮次保留通过");

      // ========== 7. later：不改房间/请求/轮次，之后仍可回复 ==========
      const r3 = await openRoom("r3", { inviteLead: true });
      const subLater = await submit(r3.roomId, "dev", {
        topicId: r3.topicId,
        requestId: "req-later",
        mode: "solo",
        question: "稍后再答的题",
        targets: [{ uid: "qa" }],
      });
      assert.equal(subLater.result!.code, "ok", JSON.stringify(subLater));
      const laterInv = (await inviteOf(r3.roomId, "qa", "req-later"))!;
      const r3Rev = await rev(r3.roomId);
      const r3Events = (await eventsOf(r3.roomId)).length;
      const r3Jobs = (await jobsOf(r3.roomId)).length;
      const laterReqId = actId();
      await fresh();
      const laterRes = await postAct(
        r3.roomId,
        laterInv,
        { requestId: laterReqId, expectedRevision: r3Rev, action: "later" },
        qaH,
      );
      assert.equal(laterRes.statusCode, 200, laterRes.body);
      const laterBody = laterRes.json();
      assert.equal(laterBody.result.code, "ok");
      assert.equal(laterBody.result.outcome, "later");
      assert.equal(laterBody.invitation.state, "later");
      assert.deepEqual(laterBody.invitation.actions, [
        "reply",
        "useAgent",
        "decline",
        "withdraw",
      ]);
      assert.equal(await rev(r3.roomId), r3Rev, "later 不推进 revision");
      assert.equal(
        (await eventsOf(r3.roomId)).length,
        r3Events,
        "later 不写事件",
      );
      assert.equal((await jobsOf(r3.roomId)).length, r3Jobs, "later 不建 job");
      const laterTurn = (
        await sql(useTurnsSql, tenant, r3.roomId, "req-later")
      )[0];
      assert.equal(laterTurn.state, "awaiting_human", "later 不动轮次");
      assert.equal((await actionRows(r3.roomId, "qa")).length, 1);
      // later 状态下再 later：矩阵不含 later → denied，不写表
      const laterAgain = await postAct(
        r3.roomId,
        laterInv,
        { requestId: actId(), expectedRevision: r3Rev, action: "later" },
        qaH,
      );
      assert.equal(laterAgain.statusCode, 409, laterAgain.body);
      assert.equal(laterAgain.json().result.code, "denied");
      assert.equal(laterAgain.json().invitation.state, "later");
      assert.equal((await actionRows(r3.roomId, "qa")).length, 1);
      // 同请求号同载荷重放原结果
      const laterReplay = await postAct(
        r3.roomId,
        laterInv,
        { requestId: laterReqId, expectedRevision: r3Rev, action: "later" },
        qaH,
      );
      assert.equal(laterReplay.statusCode, 200, laterReplay.body);
      assert.deepEqual(laterReplay.json().result, laterBody.result);
      // later 后 reply 成功
      const laterReply = await postAct(
        r3.roomId,
        laterInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r3.roomId),
          action: "reply",
          text: "稍后还是答了",
        },
        qaH,
      );
      assert.equal(laterReply.statusCode, 200, laterReply.body);
      assert.equal(laterReply.json().result.outcome, "replied");
      assert.equal(laterReply.json().invitation.state, "done");
      assert.equal((await invitationRows(r3.roomId, "qa"))[0].state, "done");
      console.log("later 与重放通过");

      // ========== 7b. 邀请过期（#185）：读时派生 expired、动作拒绝且零副作用 ==========
      // 邀请期限可早于房间期限（房间续期或单独缩短邀请期限）：房间仍 live、
      // 请求仍 active 时，服务端必须自行判定邀请过期，不依赖客户端本地时间。
      const rExp = await openRoom("r-exp", { inviteLead: true });
      const subExp = await submit(rExp.roomId, "dev", {
        topicId: rExp.topicId,
        requestId: "req-invite-expiry",
        mode: "chain",
        question: "邀请期限与动作边界",
        targets: [{ uid: "qa" }, { uid: "lead" }],
      });
      assert.equal(subExp.result!.code, "ok", JSON.stringify(subExp));
      const qaExpInv = (await inviteOf(
        rExp.roomId,
        "qa",
        "req-invite-expiry",
      ))!;
      const leadExpInv = (await inviteOf(
        rExp.roomId,
        "lead",
        "req-invite-expiry",
      ))!;
      assert(qaExpInv && leadExpInv, "链式两个目标各得一条邀请");
      const expRev = await rev(rExp.roomId);
      const expEvents = (await eventsOf(rExp.roomId)).length;
      const expJobs = (await jobsOf(rExp.roomId)).length;
      const expTurns = await sql(
        useTurnsSql,
        tenant,
        rExp.roomId,
        "req-invite-expiry",
      );
      // 仅提前邀请自身 expires：房间仍 live、请求仍 active
      await sql(
        "UPDATE room_invitation SET expires=clock_timestamp()-interval '1 minute' WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        rExp.roomId,
        qaExpInv,
      );
      // 网页列表：过期邀请派生 expired（actions 为空），未过期邀请保持 pending
      const expListRes = await getInv(rExp.roomId, qaH);
      assert.equal(expListRes.statusCode, 200, expListRes.body);
      const expList = expListRes.json().invitations as PrivateTodo[];
      assert.equal(expList.length, 1, "只返回本人邀请");
      assert.equal(expList[0].todoId, qaExpInv);
      assert.equal(expList[0].state, "expired", "过期邀请派生为 expired");
      assert.deepEqual(expList[0].actions, [], "expired 无允许动作");
      assert(expList[0].expiresAtMs <= Date.now(), "expiresAtMs 已过期");
      const leadListRes = await getInv(rExp.roomId, leadH);
      assert.equal(leadListRes.statusCode, 200, leadListRes.body);
      const leadTodo = (leadListRes.json().invitations as PrivateTodo[]).find(
        (todo) => todo.todoId === leadExpInv,
      )!;
      assert.equal(leadTodo.state, "pending", "未过期邀请行为不变");
      assert.deepEqual(leadTodo.actions, [...todoActionsByState.pending]);
      // 设备 room_inbox 与网页同一派生
      const expInbox = await inboxRpc(b, rExp.roomId);
      assert.equal(expInbox.invitations[0].state, "expired");
      assert.deepEqual(expInbox.invitations[0].actions, []);
      // 派生只在读时发生，不回写存储态
      assert.equal(
        (await invitationRows(rExp.roomId, "qa"))[0].state,
        "pending",
      );
      // 网页动作：五类动作一律 409 expired，响应邀请态为 expired、无允许动作
      for (const denied of [
        {
          requestId: actId(),
          expectedRevision: expRev,
          action: "reply",
          text: "过期邀请不回答",
        },
        { requestId: actId(), expectedRevision: expRev, action: "useAgent" },
        { requestId: actId(), expectedRevision: expRev, action: "later" },
        { requestId: actId(), expectedRevision: expRev, action: "decline" },
        { requestId: actId(), expectedRevision: expRev, action: "withdraw" },
      ]) {
        const res = await postAct(rExp.roomId, qaExpInv, denied, qaH);
        assert.equal(res.statusCode, 409, denied.action + ": " + res.body);
        assert.equal(res.json().result.code, "expired", denied.action);
        assert.equal(res.json().invitation.state, "expired", denied.action);
        assert.deepEqual(res.json().invitation.actions, [], denied.action);
      }
      // 边界顺序：邀请过期优先于 stale_revision，旧版本同样回 expired
      const expStale = await postAct(
        rExp.roomId,
        qaExpInv,
        { requestId: actId(), expectedRevision: expRev + 99, action: "later" },
        qaH,
      );
      assert.equal(expStale.statusCode, 409, expStale.body);
      assert.equal(expStale.json().result.code, "expired");
      // 设备 room_decide：HTTP 200，业务结果码 expired
      const expDecide = await decideRpc(b, rExp.roomId, {
        inviteId: qaExpInv,
        requestId: actId(),
        expectedRevision: expRev,
        action: "reply",
        text: "设备过期邀请不回答",
      });
      assert.equal(expDecide.result.code, "expired");
      assert.equal(expDecide.invitation.state, "expired");
      assert.deepEqual(expDecide.invitation.actions, []);
      // 零副作用：无新事件/job/账本行/修订变化/轮次变化，存储态仍 pending
      assert.equal(await rev(rExp.roomId), expRev, "过期拒绝不改房间版本");
      assert.equal(
        (await eventsOf(rExp.roomId)).length,
        expEvents,
        "过期拒绝不写事件",
      );
      assert.equal(
        (await jobsOf(rExp.roomId)).length,
        expJobs,
        "过期拒绝不建 job",
      );
      assert.equal(
        (await actionRows(rExp.roomId)).length,
        0,
        "过期拒绝不写动作账本",
      );
      assert.equal(
        (await invitationRows(rExp.roomId, "qa"))[0].state,
        "pending",
        "过期拒绝不改存储态",
      );
      assert.deepEqual(
        await sql(useTurnsSql, tenant, rExp.roomId, "req-invite-expiry"),
        expTurns,
        "过期拒绝不改轮次",
      );
      // 正例：同房未过期邀请动作不变（lead 稍后处理仍成功并写账本）
      const leadLater = await postAct(
        rExp.roomId,
        leadExpInv,
        { requestId: actId(), expectedRevision: expRev, action: "later" },
        leadH,
      );
      assert.equal(leadLater.statusCode, 200, leadLater.body);
      assert.equal(leadLater.json().result.code, "ok");
      assert.equal(leadLater.json().invitation.state, "later");
      assert.equal((await actionRows(rExp.roomId, "lead")).length, 1);
      console.log("邀请过期派生与动作拒绝通过");

      // ========== 8. decline（游标内，chain）：暂停 + 固定文案 ==========
      const r4 = await openRoom("r4", { inviteLead: true });
      const subChainH = await submit(r4.roomId, "dev", {
        topicId: r4.topicId,
        requestId: "req-decline",
        mode: "chain",
        question: "两人链式人答",
        targets: [{ uid: "qa" }, { uid: "ops" }],
      });
      assert.equal(subChainH.result!.code, "ok", JSON.stringify(subChainH));
      const chainTurns = await sql(
        useTurnsSql,
        tenant,
        r4.roomId,
        "req-decline",
      );
      assert.deepEqual(
        chainTurns.map((t: any) => [t.turn_index, t.uid, t.state]),
        [
          [1, "qa", "awaiting_human"],
          [2, "ops", "pending"],
        ],
      );
      const decInv = (await inviteOf(r4.roomId, "qa", "req-decline"))!;
      const opsDecInv = (await inviteOf(r4.roomId, "ops", "req-decline"))!;
      const r4Rev = await rev(r4.roomId);
      const r4Events = (await eventsOf(r4.roomId)).length;
      const r4Jobs = (await jobsOf(r4.roomId)).length;
      await fresh();
      const decRes = await postAct(
        r4.roomId,
        decInv,
        { requestId: actId(), expectedRevision: r4Rev, action: "decline" },
        qaH,
      );
      assert.equal(decRes.statusCode, 200, decRes.body);
      const decBody = decRes.json();
      assert.equal(decBody.result.code, "ok");
      assert.equal(decBody.result.outcome, "declined");
      assert.equal(decBody.invitation.state, "declined");
      assert.deepEqual(decBody.invitation.actions, []);
      const r4After = (
        await sql(
          "SELECT state,revision,reopen_required FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          r4.roomId,
        )
      )[0];
      assert.equal(r4After.state, "paused");
      assert.equal(
        r4After.reopen_required,
        false,
        "拒答暂停不是 reopen_required",
      );
      assert.equal(r4After.revision, r4Rev + 1, "暂停使房间 revision+1");
      assert.equal(decBody.invitation.revision, r4After.revision);
      assert.equal(decBody.result.revision, r4After.revision);
      const r4Req = (
        await sql(
          "SELECT state,pause_reason,next_turn FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-decline'",
          tenant,
          r4.roomId,
        )
      )[0];
      assert.equal(r4Req.state, "paused");
      assert.equal(r4Req.pause_reason, "previous_not_delivered");
      assert.equal(r4Req.next_turn, 1, "游标不移动、不补位");
      const r4Turn1 = (
        await sql(useTurnsSql, tenant, r4.roomId, "req-decline")
      )[0];
      assert.equal(r4Turn1.state, "declined");
      const r4EventsAfter = await eventsOf(r4.roomId);
      assert.equal(
        r4EventsAfter.length,
        r4Events + 2,
        "paused + 固定文案 notice",
      );
      assert.deepEqual(
        r4EventsAfter.slice(r4Events).map((e: any) => e.kind),
        ["paused", "notice"],
      );
      assert.equal(
        r4EventsAfter.at(-1).text,
        collabNotices.previous_not_delivered,
      );
      assert.equal(
        (await jobsOf(r4.roomId)).length,
        r4Jobs,
        "decline 不建 job",
      );
      const opsInbox4 = (await getInv(r4.roomId, opsH)).json();
      assert.equal(opsInbox4.invitations[0].todoId, opsDecInv);
      assert.equal(opsInbox4.invitations[0].state, "pending");
      assert.equal(opsInbox4.invitations[0].actions.length, 5);
      assert.equal(opsInbox4.waiting, null, "暂停房间无等待人工");
      const opsClosed = await postAct(
        r4.roomId,
        opsDecInv,
        {
          requestId: actId(),
          expectedRevision: r4After.revision,
          action: "reply",
          text: "暂停里答复",
        },
        opsH,
      );
      assert.equal(opsClosed.statusCode, 409, opsClosed.body);
      assert.equal(opsClosed.json().result.code, "closed");
      assert.equal(opsClosed.json().invitation.state, "pending");
      assert.equal((await actionRows(r4.roomId)).length, 1, "被拒动作不写表");
      const qaClosed = await postAct(
        r4.roomId,
        decInv,
        {
          requestId: actId(),
          expectedRevision: r4After.revision,
          action: "reply",
          text: "拒绝后再答",
        },
        qaH,
      );
      assert.equal(qaClosed.statusCode, 409, qaClosed.body);
      assert.equal(qaClosed.json().result.code, "closed");
      assert.equal(qaClosed.json().invitation.state, "declined");
      // 设备口吻一致：room_inbox 与网页列表相同
      assert.deepEqual(
        await inboxRpc(b, r4.roomId),
        (await getInv(r4.roomId, qaH)).json(),
        "暂停房间设备与网页读同一状态",
      );
      console.log("decline 游标内（chain 固定文案）通过");

      // ========== 9. 未开始前 decline：游标到达时调度器暂停，不派发不跳人 ==========
      const r5 = await openRoom("r5", { inviteLead: true });
      const subPre = await submit(r5.roomId, "dev", {
        topicId: r5.topicId,
        requestId: "req-pre",
        mode: "independent",
        question: "先到的回答",
        targets: [{ uid: "ops" }, { uid: "qa" }],
      });
      assert.equal(subPre.result!.code, "ok", JSON.stringify(subPre));
      const preTurns = await sql(useTurnsSql, tenant, r5.roomId, "req-pre");
      assert.deepEqual(
        preTurns.map((t: any) => [t.turn_index, t.uid, t.state]),
        [
          [1, "ops", "awaiting_human"],
          [2, "qa", "pending"],
        ],
      );
      const preQaInv = (await inviteOf(r5.roomId, "qa", "req-pre"))!;
      const preOpsInv = (await inviteOf(r5.roomId, "ops", "req-pre"))!;
      const r5Rev = await rev(r5.roomId);
      const r5Events = (await eventsOf(r5.roomId)).length;
      const r5Jobs = (await jobsOf(r5.roomId)).length;
      await fresh();
      const preDec = await postAct(
        r5.roomId,
        preQaInv,
        { requestId: actId(), expectedRevision: r5Rev, action: "decline" },
        qaH,
      );
      assert.equal(preDec.statusCode, 200, preDec.body);
      assert.equal(preDec.json().result.code, "ok");
      assert.equal(preDec.json().result.outcome, "declined");
      assert.equal(preDec.json().invitation.state, "declined");
      assert.equal(await rev(r5.roomId), r5Rev, "未到游标时拒绝不暂停房间");
      assert.equal((await eventsOf(r5.roomId)).length, r5Events);
      assert.equal((await jobsOf(r5.roomId)).length, r5Jobs);
      const preTurns2 = await sql(useTurnsSql, tenant, r5.roomId, "req-pre");
      assert.equal(preTurns2[0].state, "awaiting_human", "他人轮次不受影响");
      assert.equal(preTurns2[1].state, "declined", "本人未派发轮次置 declined");
      const preReq = (
        await sql(
          "SELECT state,next_turn FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-pre'",
          tenant,
          r5.roomId,
        )
      )[0];
      assert.equal(preReq.state, "active");
      assert.equal(preReq.next_turn, 1);
      const preOpsReply = await postAct(
        r5.roomId,
        preOpsInv,
        {
          requestId: actId(),
          expectedRevision: r5Rev,
          action: "reply",
          text: "ops 先答",
        },
        opsH,
      );
      assert.equal(preOpsReply.statusCode, 200, preOpsReply.body);
      assert.equal(preOpsReply.json().result.outcome, "replied");
      assert.equal(preOpsReply.json().invitation.state, "done");
      const r5After = (
        await sql(
          "SELECT state,revision FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          r5.roomId,
        )
      )[0];
      assert.equal(r5After.state, "paused");
      assert.equal(r5After.revision, r5Rev + 1);
      const preReqAfter = (
        await sql(
          "SELECT state,pause_reason,next_turn FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-pre'",
          tenant,
          r5.roomId,
        )
      )[0];
      assert.equal(preReqAfter.state, "paused");
      assert.equal(preReqAfter.pause_reason, "declined");
      assert.equal(preReqAfter.next_turn, 2, "游标停在已拒绝轮，不跳人");
      const r5EventsAfter = await eventsOf(r5.roomId);
      assert.equal(
        r5EventsAfter.length,
        r5Events + 2,
        "answer + paused（非 chain 无 notice）",
      );
      assert.deepEqual(
        r5EventsAfter.slice(r5Events).map((e: any) => e.kind),
        ["answer", "paused"],
      );
      assert.equal(r5EventsAfter.at(-1).text, "已暂停");
      assert.equal((await jobsOf(r5.roomId)).length, r5Jobs, "不派发新 job");
      assert.equal(
        (await invitationRows(r5.roomId, "qa"))[0].state,
        "declined",
        "被拒邀请保持 declined",
      );
      console.log("未开始前 decline 与游标暂停通过");

      // ========== 10. withdraw：已释放给 Agent 的任务不被取消 ==========
      const r6 = await openRoom("r6", { inviteLead: true });
      const subWA = await submit(r6.roomId, "dev", {
        topicId: r6.topicId,
        requestId: "req-with-agent",
        mode: "solo",
        question: "交给 Agent 后再撤回",
        targets: [{ uid: "qa" }],
      });
      assert.equal(subWA.result!.code, "ok", JSON.stringify(subWA));
      const waInv = (await inviteOf(r6.roomId, "qa", "req-with-agent"))!;
      await fresh();
      const waUse = await postAct(
        r6.roomId,
        waInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r6.roomId),
          action: "useAgent",
        },
        qaH,
      );
      assert.equal(waUse.statusCode, 200, waUse.body);
      assert.equal(waUse.json().invitation.state, "accepted");
      const waJobs = await jobsOf(r6.roomId);
      assert.equal(waJobs.length, 1);
      const waJobId = waJobs[0].id;
      assert.equal(waJobs[0].state, "pending");
      await fresh();
      const waRes = await postAct(
        r6.roomId,
        waInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r6.roomId),
          action: "withdraw",
        },
        qaH,
      );
      assert.equal(waRes.statusCode, 200, waRes.body);
      assert.equal(waRes.json().result.code, "ok");
      assert.equal(waRes.json().result.outcome, "withdrawn");
      assert.equal(waRes.json().invitation.state, "withdrawn");
      assert.deepEqual(waRes.json().invitation.actions, []);
      assert.equal(
        (
          await sql(
            "SELECT state FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3",
            tenant,
            r6.roomId,
            waJobId,
          )
        )[0].state,
        "pending",
        "撤回不取消已释放给 Agent 的任务",
      );
      const waPoll = await pollAgent(r6.roomId, b, r6.agentB);
      assert.equal(waPoll.job?.jobId, waJobId);
      assert.deepEqual(
        await resultRpc(r6.roomId, b, r6.agentB, waPoll.job, {
          status: "ok",
          text: "撤回后 Agent 仍完成",
        }),
        { ok: true },
      );
      await finishOutbox(r6.roomId, waJobId, "r6");
      assert.equal(
        (
          await sql(
            "SELECT state FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='req-with-agent'",
            tenant,
            r6.roomId,
          )
        )[0].state,
        "completed",
      );
      assert.equal(
        (await invitationRows(r6.roomId, "qa"))[0].state,
        "withdrawn",
        "完成不覆盖 withdrawn",
      );
      console.log("withdraw 与已释放 Agent 任务通过");

      // ========== 11. 两端并发：只生效一次，同请求号只落一次 ==========
      const rawWebAct = async (
        roomId: string,
        inviteId: string,
        body: object,
        h: Record<string, string>,
      ) => {
        await freshDirectory();
        return app.inject({
          method: "POST",
          url: invUrl(roomId) + "/" + inviteId + "/actions",
          headers: h,
          payload: body,
        });
      };
      const rawDecide = async (roomId: string, d: Device, body: object) => {
        await freshDirectory();
        return app.inject({
          method: "POST",
          url: "/duet/rpc",
          headers: {
            host: "127.0.0.1",
            authorization: "Bearer " + d.token,
          },
          payload: {
            op: "room_decide",
            roomId,
            agentsV2: true,
            collabV1: true,
            ...body,
          },
        });
      };
      const r7 = await openRoom("r7", { inviteLead: true });
      await submit(r7.roomId, "dev", {
        topicId: r7.topicId,
        requestId: "req-race",
        mode: "solo",
        question: "两端竞争",
        targets: [{ uid: "qa" }],
      });
      const raceInv = (await inviteOf(r7.roomId, "qa", "req-race"))!;
      const raceRev = await rev(r7.roomId);
      const raceEvents = (await eventsOf(r7.roomId)).length;
      await fresh();
      const [raceWeb, raceDev] = await Promise.all([
        rawWebAct(
          r7.roomId,
          raceInv,
          {
            requestId: actId(),
            expectedRevision: raceRev,
            action: "reply",
            text: "网页端回答",
          },
          qaH,
        ),
        rawDecide(r7.roomId, b, {
          inviteId: raceInv,
          requestId: actId(),
          expectedRevision: raceRev,
          action: "reply",
          text: "设备端回答",
        }),
      ]);
      const raceBodies = [raceWeb.json(), raceDev.json()];
      // 设备 RPC 的业务结果一律 200；网页把非 ok/replayed 映射为 409。
      assert.equal(
        raceWeb.statusCode,
        raceWeb.json().result.code === "ok" ? 200 : 409,
        raceWeb.body,
      );
      assert.equal(raceDev.statusCode, 200, raceDev.body);
      const raceWinner = raceBodies.find((x: any) => x.result.code === "ok");
      const raceLoser = raceBodies.find((x: any) => x.result.code !== "ok");
      assert(raceWinner && raceLoser, JSON.stringify(raceBodies));
      assert.equal(raceWinner.result.outcome, "replied");
      assert.equal(raceLoser.result.code, "closed");
      assert.equal(
        (await eventsOf(r7.roomId)).length,
        raceEvents + 1,
        "并发只公开一份 answer",
      );
      const r7Answers = await sql(
        "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 AND kind='answer'",
        tenant,
        r7.roomId,
      );
      assert.equal(r7Answers.length, 1);
      assert.equal((await actionRows(r7.roomId, "qa")).length, 1);
      assert.equal(raceWinner.invitation.state, "done");

      const r8 = await openRoom("r8", { inviteLead: true });
      await submit(r8.roomId, "dev", {
        topicId: r8.topicId,
        requestId: "req-race-same",
        mode: "solo",
        question: "同请求号竞争",
        targets: [{ uid: "qa" }],
      });
      const sameInv = (await inviteOf(r8.roomId, "qa", "req-race-same"))!;
      const sameRev = await rev(r8.roomId);
      const sameReqId = actId();
      await fresh();
      const [sameWeb, sameDev] = await Promise.all([
        rawWebAct(
          r8.roomId,
          sameInv,
          { requestId: sameReqId, expectedRevision: sameRev, action: "later" },
          qaH,
        ),
        rawDecide(r8.roomId, b, {
          inviteId: sameInv,
          requestId: sameReqId,
          expectedRevision: sameRev,
          action: "later",
        }),
      ]);
      assert.equal(sameWeb.statusCode, 200, sameWeb.body);
      assert.equal(sameDev.statusCode, 200, sameDev.body);
      assert.deepEqual(
        sameWeb.json(),
        sameDev.json(),
        "同请求号同载荷返回同一原结果",
      );
      assert.equal(sameWeb.json().result.code, "ok");
      assert.equal(sameWeb.json().result.outcome, "later");
      assert.equal(sameWeb.json().invitation.state, "later");
      assert.equal(
        (await actionRows(r8.roomId, "qa")).length,
        1,
        "同请求号只落一次",
      );
      assert.equal((await invitationRows(r8.roomId, "qa"))[0].state, "later");
      console.log("两端并发只生效一次通过");

      // ========== 12. 设备 RPC：room_inbox / room_decide 的校验与访问 ==========
      const r9 = await openRoom("r9", { inviteLead: true });
      await submit(r9.roomId, "dev", {
        topicId: r9.topicId,
        requestId: "req-rpc",
        mode: "solo",
        question: "设备端我的待办",
        targets: [{ uid: "qa" }],
      });
      const rpcInv = (await inviteOf(r9.roomId, "qa", "req-rpc"))!;
      const rpcRev = await rev(r9.roomId);
      const qaWebList = (await getInv(r9.roomId, qaH)).json();
      const qaDevInbox = await inboxRpc(b, r9.roomId);
      assert.deepEqual(qaDevInbox, qaWebList, "设备 room_inbox 与网页列表一致");
      assert.equal(qaDevInbox.invitations.length, 1);
      assert.equal(qaDevInbox.invitations[0].todoId, rpcInv);
      assert.equal(qaDevInbox.waiting.uid, "qa");
      const devWebList = (await getInv(r9.roomId, devH)).json();
      assert.deepEqual(await inboxRpc(a, r9.roomId), devWebList);
      const proto = {
        op: "room_decide",
        roomId: r9.roomId,
        agentsV2: true,
        collabV1: true,
        inviteId: rpcInv,
        requestId: actId(),
        expectedRevision: rpcRev,
        action: "later",
      };
      await fresh();
      await rpc(b, { ...proto, inviteId: "not-a-uuid" }, 400);
      await rpc(b, { ...proto, tid: "secret" }, 400);
      await rpc(b, { ...proto, action: "reply" }, 400);
      await rpc(b, { ...proto, action: "later", text: "多余" }, 400);
      await rpc(b, { ...proto, action: "reply", text: "字".repeat(4097) }, 400);
      await rpc(b, { ...proto, requestId: "bad id!" }, 400);
      await rpc(b, { ...proto, expectedRevision: 0 }, 400);
      await rpc(b, { ...proto, action: "unknown" }, 400);
      await rpc(
        b,
        {
          op: "room_inbox",
          roomId: r9.roomId,
          agentsV2: true,
          collabV1: true,
          tid: "x",
        },
        400,
      );
      await rpc(
        b,
        { op: "room_inbox", roomId: r9.roomId, agentsV2: true, tid: "x" },
        400,
      );
      await rpc(
        b,
        { op: "room_inbox", roomId: r9.roomId, collabV1: true },
        400,
      );
      await rpc(
        b,
        {
          op: "room_receipt",
          roomId: r9.roomId,
          agentsV2: true,
          collabV1: true,
          jobId: "nope",
        },
        400,
      );
      await rpc(
        b,
        {
          op: "room_receipt",
          roomId: r9.roomId,
          agentsV2: true,
          collabV1: true,
          jobId: randomUUID(),
          tid: "x",
        },
        400,
      );
      await rpc(
        { ...b, token: "xd_bogus" },
        {
          op: "room_inbox",
          roomId: r9.roomId,
          agentsV2: true,
          collabV1: true,
        },
        401,
      );
      await sql(
        "INSERT INTO record(tenant,kind,id,body) SELECT tenant,kind,$1,jsonb_set(body,'{id}',to_jsonb($1::text)) FROM record WHERE tenant=$2 AND kind='people' AND id='dev'",
        "ghost",
        tenant,
      );
      const ghost = await device("ghost");
      await inboxRpc(ghost, r9.roomId, 404);
      await decideRpc(
        ghost,
        r9.roomId,
        {
          inviteId: rpcInv,
          requestId: actId(),
          expectedRevision: rpcRev,
          action: "later",
        },
        404,
      );
      await inboxRpc(b, randomUUID(), 404);
      await decideRpc(
        a,
        r9.roomId,
        {
          inviteId: rpcInv,
          requestId: actId(),
          expectedRevision: rpcRev,
          action: "later",
        },
        404,
      );
      await decideRpc(
        b,
        r9.roomId,
        {
          inviteId: randomUUID(),
          requestId: actId(),
          expectedRevision: rpcRev,
          action: "later",
        },
        404,
      );
      await decideRpc(
        b,
        r8.roomId,
        {
          inviteId: rpcInv,
          requestId: actId(),
          expectedRevision: await rev(r8.roomId),
          action: "later",
        },
        404,
      );
      await fresh();
      const staleDev = await decideRpc(b, r9.roomId, {
        inviteId: rpcInv,
        requestId: actId(),
        expectedRevision: rpcRev + 1,
        action: "later",
      });
      assert.equal(staleDev.result.code, "stale_revision");
      assert.equal(staleDev.invitation.state, "pending");
      const devLaterReqId = actId();
      const devLater = await decideRpc(b, r9.roomId, {
        inviteId: rpcInv,
        requestId: devLaterReqId,
        expectedRevision: rpcRev,
        action: "later",
      });
      assert.equal(devLater.result.code, "ok");
      assert.equal(devLater.result.outcome, "later");
      assert.equal(devLater.invitation.state, "later");
      assert.deepEqual(devLater.invitation.actions, [
        "reply",
        "useAgent",
        "decline",
        "withdraw",
      ]);
      const qaAfterDev = (await getInv(r9.roomId, qaH)).json();
      assert.deepEqual(
        await inboxRpc(b, r9.roomId),
        qaAfterDev,
        "设备与网页读同一状态",
      );
      console.log("设备 RPC 鉴权、校验与 inbox/decide 通过");

      // ========== 13. room_receipt 四态（真实 DB 场景） ==========
      const r10 = await openRoom("r10", { inviteLead: true });
      const subR10 = await submit(r10.roomId, "dev", {
        topicId: r10.topicId,
        requestId: "req-receipt",
        mode: "solo",
        question: "回执题",
        targets: [{ uid: "dev", agentId: r10.agentA }],
      });
      assert.equal(subR10.result!.code, "ok", JSON.stringify(subR10));
      const job10 = (await jobsOf(r10.roomId))[0];
      assert(job10, "Agent 目标建 job");
      assert.equal(job10.agent_id, r10.agentA);
      assert.deepEqual(await receiptRpc(a, r10.roomId, job10.id), {
        jobId: job10.id,
        state: "unsubmitted",
      });
      // 他人设备 / 不存在 job / 不存在房间：404
      await receiptRpc(b, r10.roomId, job10.id, 404);
      await receiptRpc(a, r10.roomId, randomUUID(), 404);
      await receiptRpc(a, randomUUID(), job10.id, 404);
      const poll10 = await pollAgent(r10.roomId, a, r10.agentA);
      assert(poll10.job && poll10.job.jobId === job10.id);
      const claimed10 = (
        await sql(
          "SELECT state,(deadline IS NOT NULL) AS deadline_set FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          r10.roomId,
          job10.id,
        )
      )[0];
      assert.equal(claimed10.state, "claimed");
      assert.equal(claimed10.deadline_set, true);
      assert.deepEqual(
        await receiptRpc(a, r10.roomId, job10.id),
        { jobId: job10.id, state: "unsubmitted" },
        "已领取未提交仍为 unsubmitted",
      );
      assert.deepEqual(
        await resultRpc(r10.roomId, a, r10.agentA, poll10.job, {
          status: "ok",
          text: "回执答复",
        }),
        { ok: true },
      );
      assert.deepEqual(
        await receiptRpc(a, r10.roomId, job10.id),
        { jobId: job10.id, state: "checking" },
        "已提交待送达为 checking 且无 seq",
      );
      await sql(
        "UPDATE room_outbox SET needs_check=true WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        r10.roomId,
        job10.id,
      );
      assert.deepEqual(
        await receiptRpc(a, r10.roomId, job10.id),
        { jobId: job10.id, state: "checking" },
        "回执不明仍为 checking",
      );
      await sql(
        "UPDATE room_outbox SET needs_check=false WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        r10.roomId,
        job10.id,
      );
      const ob10 = (
        await sql(
          "SELECT seq FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          r10.roomId,
          job10.id,
        )
      )[0];
      await finishOutbox(r10.roomId, job10.id, "r10");
      assert.deepEqual(
        await receiptRpc(a, r10.roomId, job10.id),
        { jobId: job10.id, state: "delivered", seq: ob10.seq },
        "送达后为 delivered 与原 outbox seq",
      );
      const ev10 = (
        await sql(
          "SELECT kind,agent_id::text AS agent_id FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
          tenant,
          r10.roomId,
          ob10.seq,
        )
      )[0];
      assert.equal(ev10.kind, "answer");
      assert.equal(ev10.agent_id, r10.agentA);

      // CTRL 暂停保留已提交回执：checking → 暂停下送达 delivered
      const r11 = await openRoom("r11", { inviteLead: true });
      const subR11 = await submit(r11.roomId, "dev", {
        topicId: r11.topicId,
        requestId: "req-hold",
        mode: "solo",
        question: "暂停保留回执",
        targets: [{ uid: "dev", agentId: r11.agentA }],
      });
      assert.equal(subR11.result!.code, "ok", JSON.stringify(subR11));
      const job11 = (await jobsOf(r11.roomId))[0];
      const poll11 = await pollAgent(r11.roomId, a, r11.agentA);
      assert(poll11.job && poll11.job.jobId === job11.id);
      assert.deepEqual(
        await resultRpc(r11.roomId, a, r11.agentA, poll11.job, {
          status: "ok",
          text: "待确认送达",
        }),
        { ok: true },
      );
      assert.deepEqual(await receiptRpc(a, r11.roomId, job11.id), {
        jobId: job11.id,
        state: "checking",
      });
      await fresh();
      const rev11 = await rev(r11.roomId);
      const pauseCtl = await queue.submitControl({
        control: {
          roomId: r11.roomId,
          topicId: r11.topicId,
          requestId: "ctl-pause",
          expectedRevision: rev11,
          action: "pause",
        },
        actorUid: "dev",
        actorEpoch: 1,
        source: "feishu",
        roster: listed,
      });
      assert.equal(pauseCtl.result?.code, "ok", JSON.stringify(pauseCtl));
      const r11Paused = (
        await sql(
          "SELECT state,revision FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          r11.roomId,
        )
      )[0];
      assert.equal(r11Paused.state, "paused");
      assert.equal(r11Paused.revision, rev11 + 1);
      assert.deepEqual(
        await receiptRpc(a, r11.roomId, job11.id),
        { jobId: job11.id, state: "checking" },
        "协作暂停保留待核对回执",
      );
      const ob11 = (
        await sql(
          "SELECT seq FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          r11.roomId,
          job11.id,
        )
      )[0];
      await finishOutbox(r11.roomId, job11.id, "r11");
      assert.deepEqual(
        await receiptRpc(a, r11.roomId, job11.id),
        { jobId: job11.id, state: "delivered", seq: ob11.seq },
        "暂停中送达仍按原 jobId 核对",
      );

      // 取消/版本前进 → invalid（旧式暂停）
      const r12 = await openRoom("r12", { inviteLead: true });
      const subR12 = await submit(r12.roomId, "dev", {
        topicId: r12.topicId,
        requestId: "req-cancel",
        mode: "solo",
        question: "取消后回执失效",
        targets: [{ uid: "dev", agentId: r12.agentA }],
      });
      assert.equal(subR12.result!.code, "ok", JSON.stringify(subR12));
      const job12 = (await jobsOf(r12.roomId))[0];
      const poll12 = await pollAgent(r12.roomId, a, r12.agentA);
      assert(poll12.job && poll12.job.jobId === job12.id);
      assert.deepEqual(
        await resultRpc(r12.roomId, a, r12.agentA, poll12.job, {
          status: "ok",
          text: "将随暂停失效",
        }),
        { ok: true },
      );
      assert.deepEqual(await receiptRpc(a, r12.roomId, job12.id), {
        jobId: job12.id,
        state: "checking",
      });
      await fresh();
      const legacyPause = await send("暂停", "dev", "r12");
      assert.equal(legacyPause.code, "paused");
      const r12After = (
        await sql(
          "SELECT state,revision FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          r12.roomId,
        )
      )[0];
      assert.equal(r12After.state, "paused");
      assert.deepEqual(
        await receiptRpc(a, r12.roomId, job12.id),
        { jobId: job12.id, state: "invalid" },
        "任务取消/房间版本前进后回执 invalid",
      );
      console.log("room_receipt 四态（DB）通过");

      // ========== 14. 网页访问链失败统一空 404 / 400 / 403 ==========
      const anon = await app.inject({
        method: "GET",
        url: invUrl(r9.roomId),
        headers: { host: "127.0.0.1" },
      });
      empty404(anon, "未登录");
      await fresh();
      const badOrigin = await postAct(
        r9.roomId,
        rpcInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r9.roomId),
          action: "later",
        },
        { ...qaH, origin: "https://evil.example" },
      );
      assert.equal(badOrigin.statusCode, 403, badOrigin.body);
      const noCsrf = await postAct(
        r9.roomId,
        rpcInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r9.roomId),
          action: "later",
        },
        { ...qaH, "x-wb-csrf": "" },
      );
      empty404(noCsrf, "缺 CSRF");
      empty404(await getInv(randomUUID(), qaH), "不存在的房间");
      const badQuery = await getInv(r9.roomId, qaH, "?next=1");
      assert.equal(badQuery.statusCode, 400);
      const badId = await postAct(
        r9.roomId,
        "not-a-uuid",
        {
          requestId: actId(),
          expectedRevision: await rev(r9.roomId),
          action: "later",
        },
        qaH,
      );
      empty404(badId, "非法 inviteId");
      await fresh();
      const badBody = await postAct(
        r9.roomId,
        rpcInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r9.roomId),
          action: "later",
          tid: "x",
        },
        qaH,
      );
      assert.equal(badBody.statusCode, 400, badBody.body);
      const missingText = await postAct(
        r9.roomId,
        rpcInv,
        {
          requestId: actId(),
          expectedRevision: await rev(r9.roomId),
          action: "reply",
        },
        qaH,
      );
      assert.equal(missingText.statusCode, 400, missingText.body);
      assert.equal(
        (await actionRows(r9.roomId, "qa")).length,
        1,
        "被拒网页动作均不写表",
      );
      console.log("网页访问链失败语义通过");

      // ========== 15. 隐私扫描与冻结合同自检 ==========
      const allBodies = JSON.stringify(jsonBodies);
      for (const forbidden of [
        "profileId",
        "material_seq",
        "materialSeq",
        "threadId",
        '"tid"',
        '"draft"',
        "AG-6666",
      ])
        assert(!allBodies.includes(forbidden), "下发体不应出现 " + forbidden);
      for (const text of [
        "机密答复正文·甲",
        "草稿期不能答",
        "过期版本",
        "另一份正文",
        "机器替 qa 代答",
        "ops 自己回答",
        "稍后还是答了",
        "ops 先答",
        "网页端回答",
        "设备端回答",
        "回执答复",
        "待确认送达",
        "暂停里答复",
        "拒绝后再答",
      ])
        assert(!allBodies.includes(text), "下发体不应含正文/拒答内容: " + text);
      let seenInbox = 0,
        seenOutcome = 0,
        seenReceipt = 0;
      for (const body of jsonBodies as any[]) {
        if (body && Array.isArray(body.invitations)) {
          seenInbox++;
          for (const item of body.invitations) {
            assert.equal(
              privateTodo.safeParse(item).success,
              true,
              "列表 DTO 须过冻结合同",
            );
            assert(!("profileId" in item), "D-1: 不下发 profileId");
          }
        } else if (body && body.result && body.invitation) {
          seenOutcome++;
          assert.equal(
            collabResult.safeParse(body.result).success,
            true,
            "结果须过冻结合同",
          );
          assert.equal(
            privateTodo.safeParse(body.invitation).success,
            true,
            "动作返回邀请须过冻结合同",
          );
          assert(!("profileId" in body.invitation));
        } else if (
          body &&
          typeof body.jobId === "string" &&
          typeof body.state === "string"
        ) {
          seenReceipt++;
        } else if (
          body &&
          typeof body.error === "string" &&
          typeof body.message === "string"
        ) {
          // 错误信封（如来源不允许 403）不含任何待办字段，仅由白名单扫描覆盖。
        } else {
          assert.fail("未识别的下发体: " + JSON.stringify(body));
        }
      }
      assert(seenInbox > 0, "列表响应被扫描");
      assert(seenOutcome > 0, "动作响应被扫描");
      assert(seenReceipt > 0, "回执响应被扫描");
      const allLedger = await sql(
        "SELECT * FROM room_invitation_action WHERE tenant=$1 ORDER BY created_at",
        tenant,
      );
      assert(allLedger.length > 0);
      const ledgerText = JSON.stringify(allLedger);
      for (const text of [
        "机密答复正文·甲",
        "ops 先答",
        "机器替 qa 代答",
        "回执答复",
      ])
        assert(!ledgerText.includes(text), "动作账本不应存正文: " + text);
      for (const key of ["profileId", "threadId", '"tid"', "draft"])
        assert(!ledgerText.includes(key), "动作账本不应含键 " + key);
      for (const row of allLedger) {
        assert(todoActionNames.includes(row.action), row.action);
        assert.equal(collabResult.safeParse(row.result).success, true);
        assert.match(row.digest, /^[a-f0-9]{64}$/);
      }
      console.log("隐私扫描与合同自检通过");

      // ========== 16. 开关关闭回退与重开重放 ==========
      delete process.env.WB_ROOM_COLLAB_V1;
      empty404(await getInv(r9.roomId, qaH), "关闭后列表");
      empty404(
        await postAct(
          r9.roomId,
          rpcInv,
          {
            requestId: actId(),
            expectedRevision: await rev(r9.roomId),
            action: "later",
          },
          qaH,
        ),
        "关闭后动作",
      );
      await inboxRpc(b, r9.roomId, 404);
      await decideRpc(
        b,
        r9.roomId,
        {
          inviteId: rpcInv,
          requestId: actId(),
          expectedRevision: await rev(r9.roomId),
          action: "later",
        },
        404,
      );
      await receiptRpc(a, r10.roomId, job10.id, 404);
      await fresh();
      const offSubmit = await submit(r9.roomId, "dev", {
        topicId: r9.topicId,
        requestId: "req-off",
        mode: "solo",
        question: "关闭时提交",
        targets: [{ uid: "qa" }],
      });
      assert.equal(offSubmit.code, "denied");
      assert.equal(offSubmit.result, null);
      assert.equal(
        (await actionRows(r9.roomId, "qa")).length,
        1,
        "关闭期间不新增动作记录",
      );
      process.env.WB_ROOM_COLLAB_V1 = "true";
      await fresh();
      const replayAfterOn = await postAct(
        r9.roomId,
        rpcInv,
        {
          requestId: devLaterReqId,
          expectedRevision: rpcRev,
          action: "later",
        },
        qaH,
      );
      assert.equal(replayAfterOn.statusCode, 200, replayAfterOn.body);
      assert.deepEqual(
        replayAfterOn.json().result,
        devLater.result,
        "重开同载荷重放原结果",
      );
      assert.equal(replayAfterOn.json().invitation.state, "later");
      console.log("开关关闭回退与重开重放通过");

      console.log("room-invitations OK");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
