import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { roomCommand } from "../apps/server/room-rpc.ts";
import { hash } from "../packages/domain/model.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import {
  bindingAvailability,
  displayNameFor,
  profileIdSchema,
  profileOwnership,
  publicStatus,
  TEMPORARY_AGENT_NAME,
  validateAgentTargets,
  validateAgentTurnTarget,
  type RoomRoster,
} from "../packages/domain/room-agents.ts";
import {
  validateTurnTarget,
  type CollabRoster,
} from "../packages/domain/room-request.ts";
import { collabRequest } from "../packages/contracts/room-collab.ts";

// B03 (#154) 将星环名片与房内绑定关联：隔离集群、虚构数据。
// 覆盖：纯离线规则与 fixture、旧库迁移与级联、名片归属与拒绝无副作用、
// 同人两 Agent / 同 Agent 三题 / 重名 / 无名片 / 设备撤销 / 重连待核对、
// 发起人只能选择候选、旧协议兼容与开关关闭、网页公开名单与本人绑定视图。

const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/room-profiles.json", import.meta.url),
    "utf8",
  ),
);
const ids = fixture.ids as Record<string, string>;

// ---------- 0. 纯函数与 fixture ----------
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

// 45 秒窗口边界与未来时间
const now = 1_000_000;
const base = {
  consent: true,
  device: "ok" as const,
  recheck: false,
  lastSeenMs: now,
  nowMs: now,
};
assert.equal(
  bindingAvailability({ ...base, lastSeenMs: now - 45000 }),
  "online",
);
assert.equal(
  bindingAvailability({ ...base, lastSeenMs: now - 45001 }),
  "offline",
  "早于 45 秒窗口即离线",
);
assert.equal(
  bindingAvailability({ ...base, lastSeenMs: now + 1 }),
  "offline",
  "未来时间离线",
);
assert.equal(bindingAvailability({ ...base, lastSeenMs: null }), "offline");
// 授权失败/过期/epoch/uid/人员 inactive 立即 revoked
for (const device of [
  "missing",
  "revoked",
  "expired",
  "epoch",
  "owner",
] as const)
  assert.equal(bindingAvailability({ ...base, device }), "revoked", device);
assert.equal(
  bindingAvailability({ ...base, consent: false, lastSeenMs: null }),
  "revoked",
  "未同意优先于离线",
);
// offline 优先于 rechecking
assert.equal(
  bindingAvailability({ ...base, recheck: true, lastSeenMs: now - 45001 }),
  "offline",
);
assert.equal(bindingAvailability({ ...base, recheck: true }), "rechecking");
assert.equal(
  bindingAvailability({ ...base, recheck: true, device: "revoked" }),
  "revoked",
);
// 粗粒度映射
const topic = "00000000-0000-4000-8000-000000000001";
const otherTopic = "00000000-0000-4000-8000-000000000002";
assert.equal(
  publicStatus({ availability: "online", state: "active", topics: [] }),
  "online",
  "旧绑定无话题关联仍对全房可见",
);
assert.equal(
  publicStatus({
    availability: "online",
    state: "active",
    topics: [topic],
    topicId: topic,
  }),
  "online",
);
assert.equal(
  publicStatus({
    availability: "online",
    state: "active",
    topics: [topic],
    topicId: otherTopic,
  }),
  "unavailable",
  "话题不关联不可用",
);
assert.equal(
  publicStatus({ availability: "online", state: "paused", topics: [] }),
  "unavailable",
);
assert.equal(
  publicStatus({ availability: "offline", state: "active", topics: [] }),
  "offline",
);
assert.equal(
  publicStatus({
    availability: "offline",
    state: "active",
    topics: [topic],
    topicId: otherTopic,
  }),
  "unavailable",
);
assert.equal(
  publicStatus({ availability: "rechecking", state: "active", topics: [] }),
  "unavailable",
);
assert.equal(
  publicStatus({ availability: "revoked", state: "active", topics: [] }),
  "unavailable",
);
// profileId 格式与临时名
const validProfile = "AG-" + randomUUID();
assert(profileIdSchema.safeParse(validProfile).success);
for (const bad of [
  "AG-demo-dev",
  randomUUID(),
  "ag-" + randomUUID().slice(3),
  "AG-12345678-1234-4123-a123-123456789ab",
])
  assert.equal(profileIdSchema.safeParse(bad).success, false, bad);
assert.equal(profileOwnership(null, "dev"), "none");
assert.equal(profileOwnership({ owner: "dev", active: true }, "dev"), "valid");
assert.equal(
  profileOwnership({ owner: "qa", active: true }, "dev"),
  "mismatch",
);
assert.equal(
  profileOwnership({ owner: "dev", active: false }, "dev"),
  "none",
  "已停用视为无名片且不阻止",
);
assert.equal(displayNameFor("valid", "虚构星火"), "虚构星火");
assert.equal(displayNameFor("none", "虚构星火"), TEMPORARY_AGENT_NAME);
assert.equal(displayNameFor("mismatch", "虚构星火"), TEMPORARY_AGENT_NAME);

// validateAgentTurnTarget：旧缺口与顺序保持，新增缺口仅在旧检查通过后出现
const member = (uid: string, over: Record<string, unknown> = {}) => ({
  uid,
  role: "member",
  withdrawn: false,
  invited: false,
  active: true,
  epochMatched: true,
  authorized: true,
  ...over,
});
const rosterAgent = (over: Record<string, unknown> = {}) => ({
  agentId: "a1",
  uid: "dev",
  state: "active",
  legacy: false,
  consent: true,
  device: { present: true, revoked: false, expired: false, epochMatched: true },
  ...over,
});
function roster(
  members: ReturnType<typeof member>[],
  agents: ReturnType<typeof rosterAgent>[],
): RoomRoster {
  return { members, agents } as RoomRoster;
}
const fullRoster = (over: Record<string, unknown> = {}) =>
  roster([member("dev", { role: "host" }), member("qa")], [rosterAgent(over)]);
const oldCases: [string, RoomRoster, string][] = [
  ["not_member", roster([], [rosterAgent()]), "not_member"],
  [
    "invited",
    roster([member("dev", { invited: true })], [rosterAgent()]),
    "invited",
  ],
  [
    "withdrawn",
    roster([member("dev", { withdrawn: true })], [rosterAgent()]),
    "withdrawn",
  ],
  [
    "observer",
    roster([member("dev", { role: "observer" })], [rosterAgent()]),
    "observer",
  ],
  [
    "inactive",
    roster([member("dev", { active: false })], [rosterAgent()]),
    "inactive",
  ],
  [
    "epoch",
    roster([member("dev", { epochMatched: false })], [rosterAgent()]),
    "inactive",
  ],
  [
    "unauthorized",
    roster([member("dev", { authorized: false })], [rosterAgent()]),
    "unauthorized",
  ],
  ["agent_not_bound", roster([member("dev")], []), "agent_not_bound"],
  [
    "agent_not_owned",
    roster([member("dev")], [rosterAgent({ uid: "qa" })]),
    "agent_not_owned",
  ],
  [
    "agent_legacy",
    roster([member("dev")], [rosterAgent({ legacy: true })]),
    "agent_legacy",
  ],
  [
    "agent_inactive",
    roster([member("dev")], [rosterAgent({ state: "paused" })]),
    "agent_inactive",
  ],
  [
    "agent_no_consent",
    roster([member("dev")], [rosterAgent({ consent: false })]),
    "agent_no_consent",
  ],
  [
    "device_invalid",
    roster([member("dev")], [rosterAgent({ device: null })]),
    "device_invalid",
  ],
  [
    "device_revoked",
    roster(
      [member("dev")],
      [
        rosterAgent({
          device: {
            present: true,
            revoked: true,
            expired: false,
            epochMatched: true,
          },
        }),
      ],
    ),
    "device_revoked",
  ],
  [
    "device_epoch",
    roster(
      [member("dev")],
      [
        rosterAgent({
          device: {
            present: true,
            revoked: false,
            expired: false,
            epochMatched: false,
          },
        }),
      ],
    ),
    "device_epoch",
  ],
];
for (const [label, r, reason] of oldCases) {
  const target = { uid: "dev", agentId: "a1" };
  assert.deepStrictEqual(
    validateAgentTurnTarget(r, target, 0),
    validateTurnTarget(r as unknown as CollabRoster, target, 0),
    "旧缺口一致: " + label,
  );
  assert.equal(
    validateAgentTurnTarget(r, target, 0)?.reason,
    reason,
    "旧缺口顺序: " + label,
  );
}
// 新增缺口
assert.equal(
  validateAgentTurnTarget(
    fullRoster({ availability: "rechecking" }),
    { uid: "dev", agentId: "a1" },
    0,
    topic,
  )?.reason,
  "agent_rechecking",
);
assert.equal(
  validateAgentTurnTarget(
    fullRoster({ topics: [topic] }),
    { uid: "dev", agentId: "a1" },
    0,
    otherTopic,
  )?.reason,
  "agent_not_in_topic",
);
assert.equal(
  validateAgentTurnTarget(
    fullRoster({ topics: [] }),
    { uid: "dev", agentId: "a1" },
    0,
    otherTopic,
  ),
  undefined,
  "零关联沿用全话题可选",
);
assert.equal(
  validateAgentTurnTarget(
    fullRoster({ topics: [topic] }),
    { uid: "dev", agentId: "a1" },
    0,
    topic,
  ),
  undefined,
);
assert.equal(
  validateAgentTurnTarget(
    fullRoster({
      availability: "online",
      profile: "mismatch",
      topics: [topic],
    }),
    { uid: "dev", agentId: "a1" },
    0,
    otherTopic,
  )?.reason,
  "agent_not_in_topic",
  "缺口顺序：话题先于名片归属",
);
assert.equal(
  validateAgentTurnTarget(
    fullRoster({ availability: "online", profile: "mismatch" }),
    { uid: "dev", agentId: "a1" },
    0,
    topic,
  )?.reason,
  "profile_mismatch",
);
// 旧缺口优先于新缺口
assert.equal(
  validateAgentTurnTarget(
    roster(
      [member("dev")],
      [
        rosterAgent({
          availability: "revoked",
          consent: false,
          profile: "mismatch",
        }),
      ],
    ),
    { uid: "dev", agentId: "a1" },
    0,
    topic,
  )?.reason,
  "agent_no_consent",
);
const gapAgentId = "11111111-1111-4111-8111-111111111111";
const gapRequest = collabRequest.parse({
  roomId: ids.roomId,
  topicId: otherTopic,
  requestId: "gaps",
  expectedRevision: 1,
  mode: "solo",
  question: "虚构问题",
  targets: [{ uid: "dev", agentId: gapAgentId }],
});
assert.deepEqual(
  validateAgentTargets(
    gapRequest,
    fullRoster({
      agentId: gapAgentId,
      availability: "rechecking",
      topics: [topic],
      profile: "mismatch",
    }),
  ),
  [{ index: 0, uid: "dev", agentId: gapAgentId, reason: "agent_rechecking" }],
);
assert.deepEqual(
  validateAgentTargets(
    gapRequest,
    fullRoster({ agentId: gapAgentId, topics: [topic], profile: "mismatch" }),
  ),
  [{ index: 0, uid: "dev", agentId: gapAgentId, reason: "agent_not_in_topic" }],
);

// fixture 正反解析
for (const item of fixture.requests) {
  const parsed = roomCommand.safeParse(item.request);
  assert.equal(parsed.success, item.accept, "fixture 请求: " + item.id);
}
const responses = fixture.responses as Record<string, any>;
const legacyBind = responses.legacyBind;
assert.deepEqual(Object.keys(legacyBind).sort(), ["agentId", "agentsV2", "ok"]);
assert.deepEqual(Object.keys(responses.legacyAgents.agents[0]).sort(), [
  "agentId",
  "alias",
  "boundHere",
  "legacy",
  "position",
  "roleText",
  "state",
]);
assert(!("collabV1" in responses.legacyPoll));
assert(!("collabV1" in responses.legacyResult));
assert.deepEqual(Object.keys(responses.bind).sort(), [
  "agentId",
  "agentsV2",
  "availability",
  "boundHere",
  "collabV1",
  "displayName",
  "lastSeenAt",
  "ok",
  "profileId",
  "topicId",
]);
assert(!("profileId" in responses.bindTemporary), "无名片响应不含 profileId");
assert.equal(responses.bindTemporary.displayName, TEMPORARY_AGENT_NAME);
assert.equal(responses.bindTemporary.topicId, null);
assert.equal(responses.poll.collabV1, true);
assert.deepEqual(responses.result, { ok: true });
// 公开名单与本人绑定正例不含禁止键
assert.deepEqual(
  Object.keys(responses.publicAgents.agents[0]).sort(),
  [...fixture.privacy.publicAgentKeys].sort(),
);
assertNoForbidden(
  responses.publicAgents,
  fixture.privacy.publicForbiddenKeys,
  "公开名单正例",
);
assertNoForbidden(
  responses.bindings,
  fixture.privacy.bindingForbiddenKeys,
  "本人绑定正例",
);
// 隐私反例必须被扫描器识别
for (const [
  index,
  negative,
] of fixture.privacy.negativePublicAgents.entries()) {
  const keys = keysOf(negative);
  assert(
    fixture.privacy.publicForbiddenKeys.some((key: string) => keys.has(key)),
    "反例 " + index + " 应含禁止键",
  );
}
for (const negative of fixture.privacy.negativeBindings) {
  const keys = keysOf(negative);
  assert(
    fixture.privacy.bindingForbiddenKeys.some((key: string) => keys.has(key)),
  );
}
// 旧 fixture 字节不变、无新字段（room-collab.json 为冻结 W05 合同，本就含 profileId）
for (const name of ["room-v1.json", "room-agents.json"]) {
  const raw = readFileSync(
    new URL("./fixtures/" + name, import.meta.url),
    "utf8",
  );
  assert(!raw.includes("profileId"), name + " 不应出现 profileId");
  if (name === "room-agents.json") assert(!raw.includes("collabV1"));
  JSON.parse(raw);
}
console.log("纯函数、窗口边界、缺口顺序、隐私扫描与 fixture 通过");

// ---------- 1. 旧库迁移与级联 ----------
const pg = await cluster("test-profiles-" + randomUUID());
try {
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
  ];
  const profileSql = readFileSync("migrations/room_profiles.sql", "utf8");
  const legacy = new Client({
    connectionString: await pg.database("wb_profiles_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of baseMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const before = await legacy.query(
      "SELECT 1 FROM information_schema.columns WHERE table_name='room_agent' AND column_name='profile_id'",
    );
    assert.equal(before.rowCount, 0, "旧库不应已有 profile_id");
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
      `INSERT INTO room_agent(tenant,room,uid,device,alias,position,role_text,state,consent,mode,seen)
       VALUES('fixture','legacy-room','dev','dev0','C',3,'旧评审','active',true,'auto',now())`,
    );
    const legacyCount = (
      await legacy.query(
        "SELECT count(*)::int AS n FROM room_agent WHERE room='legacy-room'",
      )
    ).rows[0].n;
    await legacy.query(profileSql);
    await legacy.query(profileSql);
    const columns = async (table: string) =>
      (
        await legacy.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
          [table],
        )
      ).rows.map((r) => r.column_name);
    const agentColumns = await columns("room_agent");
    assert(agentColumns.includes("profile_id"));
    assert(agentColumns.includes("recheck"));
    assert.deepEqual(await columns("room_agent_topic"), [
      "tenant",
      "room",
      "agent_id",
      "topic_id",
      "created_at",
    ]);
    const viewColumns = await columns("room_binding");
    assert(
      viewColumns.includes("profile_id") && viewColumns.includes("recheck"),
    );
    assert.equal(viewColumns.at(-1), "visible_from");
    const constraint = await legacy.query(
      "SELECT count(*)::int AS n FROM pg_constraint WHERE conname='room_agent_profile_format' AND conrelid='room_agent'::regclass",
    );
    assert.equal(constraint.rows[0].n, 1, "格式约束只登记一次");
    const indexes = await legacy.query(
      "SELECT indexname FROM pg_indexes WHERE indexname IN ('room_agent_profile','room_agent_device','room_agent_topic_topic') ORDER BY indexname",
    );
    assert.deepEqual(
      indexes.rows.map((r: any) => r.indexname),
      ["room_agent_device", "room_agent_profile", "room_agent_topic_topic"],
    );
    const trigger = await legacy.query(
      "SELECT count(*)::int AS n FROM pg_trigger WHERE tgname='room_agent_topic_cleanup' AND NOT tgisinternal",
    );
    assert.equal(trigger.rows[0].n, 1);
    // 旧行不变：profile_id NULL、recheck=false、无话题关联
    const oldRows = await legacy.query(
      "SELECT alias,profile_id,recheck FROM room_binding WHERE room='legacy-room' ORDER BY alias",
    );
    assert.equal(oldRows.rows.length, legacyCount);
    assert(
      oldRows.rows.every(
        (r: any) => r.profile_id === null && r.recheck === false,
      ),
      "旧绑定不自动获得名片或恢复标记",
    );
    assert.equal(
      (await legacy.query("SELECT count(*)::int AS n FROM room_agent_topic"))
        .rows[0].n,
      0,
    );
    // 格式约束与唯一部分索引
    await assert.rejects(
      legacy.query(
        "INSERT INTO room_agent(tenant,room,uid,alias,position,profile_id) VALUES('fixture','legacy-room','dev','D',4,'AG-demo-dev')",
      ),
      /room_agent_profile_format/,
    );
    const profileId = "AG-" + randomUUID();
    await legacy.query(
      "INSERT INTO room_agent(tenant,room,uid,alias,position,profile_id) VALUES('fixture','legacy-room','dev','D',4,$1)",
      [profileId],
    );
    await assert.rejects(
      legacy.query(
        "INSERT INTO room_agent(tenant,room,uid,alias,position,profile_id) VALUES('fixture','legacy-room','dev','E',5,$1)",
        [profileId],
      ),
      /room_agent_profile/,
    );
    await legacy.query(
      "UPDATE room_agent SET state='removed' WHERE room='legacy-room' AND alias='D'",
    );
    await legacy.query(
      "INSERT INTO room_agent(tenant,room,uid,alias,position,profile_id) VALUES('fixture','legacy-room','dev','E',5,$1)",
      [profileId],
    );
    // 级联：删除话题、删除成员、删除房间
    const newTopic = async (room = "legacy-room") =>
      (
        await legacy.query(
          `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
           VALUES('fixture',$1,gen_random_uuid(),'虚构话题','dev',1,'active',now(),now()+interval '1 hour') RETURNING id`,
          [room],
        )
      ).rows[0].id;
    const agentId = async (alias: string, room = "legacy-room") =>
      (
        await legacy.query(
          "SELECT agent_id FROM room_agent WHERE room=$1 AND alias=$2",
          [room, alias],
        )
      ).rows[0].agent_id;
    const t1 = await newTopic();
    const cId = await agentId("C");
    await legacy.query(
      "INSERT INTO room_agent_topic(tenant,room,agent_id,topic_id) VALUES('fixture','legacy-room',$1,$2)",
      [cId, t1],
    );
    await legacy.query(
      "DELETE FROM room_topic WHERE tenant='fixture' AND id=$1",
      [t1],
    );
    assert.equal(
      (await legacy.query("SELECT count(*)::int AS n FROM room_agent_topic"))
        .rows[0].n,
      0,
      "删除话题级联关联",
    );
    const t2 = await newTopic();
    const bId = await agentId("B");
    await legacy.query(
      "INSERT INTO room_agent_topic(tenant,room,agent_id,topic_id) VALUES('fixture','legacy-room',$1,$2),('fixture','legacy-room',$3,$2)",
      [bId, t2, cId],
    );
    await legacy.query(
      "DELETE FROM room_member WHERE tenant='fixture' AND room='legacy-room' AND uid='qa'",
    );
    const afterMember = await legacy.query(
      "SELECT count(*)::int AS n FROM room_agent_topic WHERE agent_id=$1",
      [bId],
    );
    assert.equal(afterMember.rows[0].n, 0, "删除成员级联清理该成员绑定的关联");
    assert.equal(
      (
        await legacy.query(
          "SELECT count(*)::int AS n FROM room_agent WHERE agent_id=$1",
          [bId],
        )
      ).rows[0].n,
      0,
    );
    assert.equal(
      (await legacy.query("SELECT count(*)::int AS n FROM room_agent_topic"))
        .rows[0].n,
      1,
      "其他成员关联保留",
    );
    // 第二个房间整房删除
    await legacy.query(
      `INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,next_seq,revision,expires)
       VALUES('fixture','legacy-room-2','legacy-chat-2','dev','["dev"]',1,1,now()+interval '10 hours')`,
    );
    await legacy.query(
      "INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from) VALUES('fixture','legacy-room-2','dev',1,'A','host',1)",
    );
    const a2 = await agentId("A", "legacy-room-2");
    const t3 = await newTopic("legacy-room-2");
    await legacy.query(
      "INSERT INTO room_agent_topic(tenant,room,agent_id,topic_id) VALUES('fixture','legacy-room-2',$1,$2)",
      [a2, t3],
    );
    await legacy.query(
      "DELETE FROM room WHERE tenant='fixture' AND id='legacy-room-2'",
    );
    const leftover = await legacy.query(
      `SELECT (SELECT count(*)::int FROM room_agent WHERE room='legacy-room-2') AS agents,
              (SELECT count(*)::int FROM room_topic WHERE room='legacy-room-2') AS topics,
              (SELECT count(*)::int FROM room_agent_topic WHERE room='legacy-room-2') AS links`,
    );
    assert.deepEqual(leftover.rows[0], { agents: 0, topics: 0, links: 0 });
    await legacy.query(profileSql);
    assert.equal(
      (
        await legacy.query(
          "SELECT count(*)::int AS n FROM pg_constraint WHERE conname='room_agent_profile_format'",
        )
      ).rows[0].n,
      1,
      "重跑迁移不重复登记约束",
    );
    console.log("旧库升级、幂等迁移与话题/成员/房间级联通过");
  } finally {
    await legacy.end();
  }

  // ---------- 2. 主库场景 ----------
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_profiles"), tenant);
  const envBefore = {
    enabled: process.env.WB_ROOM_ENABLED,
    collab: process.env.WB_ROOM_COLLAB_V1,
    agents: process.env.WB_ROOM_AGENTS_V2,
  };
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
    process.env.WB_ROOM_COLLAB_V1 = "true";
    delete process.env.WB_ROOM_AGENTS_V2;
    const rosterIds = ["dev", "qa", "ops"];
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: { tenantKey, listMembers: async () => rosterIds },
    });
    try {
      const one = async (q: string, ...args: unknown[]) =>
        (await sql(q, ...args))[0];
      async function send(text: string, senderId = "dev", chat = "g1") {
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
            { tenantKey, chatId: chat, uids: rosterIds },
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
      async function fresh() {
        await sql(
          "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
          tenant,
          Date.now(),
        );
      }
      async function rev(roomId: string) {
        return (
          await one(
            "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        ).revision;
      }
      async function touch(roomId: string) {
        await sql(
          "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1 AND room=$2",
          tenant,
          roomId,
        );
      }
      async function addProfile(
        uid: string,
        id = "AG-" + randomUUID(),
        nickname = "虚构星火",
        active = true,
      ) {
        await sql(
          "INSERT INTO record(tenant,kind,id,body) VALUES($1,'agentProfiles',$2,$3::jsonb)",
          tenant,
          id,
          JSON.stringify({ id, owner: uid, nickname, active }),
        );
        return id;
      }
      const count = async (table: string, where = "1=1", ...args: unknown[]) =>
        (
          await one(
            `SELECT count(*)::int AS n FROM ${table} WHERE ${where}`,
            ...args,
          )
        ).n;
      const a = await device("dev"),
        b = await device("qa"),
        o = await device("ops");
      const devHeaders = await login("dev");
      const opsHeaders = await login("ops");
      const qaHeaders = await login("qa");
      const legacyBind = (
        d: Device,
        roomId: string,
        alias: string,
        roleText: string,
        extra: Record<string, unknown> = {},
      ) =>
        rpc(d, {
          op: "room_agent_bind",
          roomId,
          agentsV2: true,
          alias,
          roleText,
          consent: true,
          mode: "review",
          ...extra,
        });
      const bind = (
        d: Device,
        roomId: string,
        alias: string,
        roleText: string,
        extra: Record<string, unknown> = {},
      ) =>
        rpc(d, {
          op: "room_agent_bind",
          roomId,
          agentsV2: true,
          collabV1: true,
          alias,
          roleText,
          consent: true,
          mode: "review",
          ...extra,
        });
      const roomAgents = (d: Device, roomId: string) =>
        rpc(d, { op: "room_agents", roomId, agentsV2: true, collabV1: true });
      const legacyAgents = (d: Device, roomId: string) =>
        rpc(d, { op: "room_agents", roomId, agentsV2: true });
      async function newTopic(roomId: string, title: string) {
        const id = randomUUID();
        await sql(
          `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
           SELECT tenant,id,$3,$4,owner,1,'active',clock_timestamp(),expires FROM room WHERE tenant=$1 AND id=$2`,
          tenant,
          roomId,
          id,
          title,
        );
        return id;
      }
      async function openRoom(chat: string, legacySlot = false) {
        const opened = await send("开房", "dev", chat);
        assert(opened.roomId, JSON.stringify(opened));
        const roomId = opened.roomId as string;
        assert.equal((await send("加入", "qa", chat)).code, "joined");
        await manage(
          roomId,
          { action: "invite", uid: "ops", role: "member" },
          devHeaders,
        );
        await manage(roomId, { action: "accept" }, opsHeaders);
        const t0 = defaultTopicId(tenant, roomId);
        await sql(
          `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
           SELECT tenant,id,$3,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2
           ON CONFLICT DO NOTHING`,
          tenant,
          roomId,
          t0,
        );
        const agentA = (await legacyBind(a, roomId, "C", "主持"))
          .agentId as string;
        const agentB = (await legacyBind(b, roomId, "D", "复核"))
          .agentId as string;
        await fresh();
        // 房主 dev 与加入的 qa 自带 v1 槽位镜像（legacy 行），各只剩 1 个非
        // legacy 名额；被邀请的 ops 没有槽位，可绑定两个非 legacy Agent。
        if (legacySlot)
          await rpc(b, {
            op: "room_bind",
            roomId,
            slot: "B",
            consent: true,
            mode: "review",
          });
        await fresh();
        await sql(
          "UPDATE room SET sync_policy='notice' WHERE tenant=$1 AND id=$2",
          tenant,
          roomId,
        );
        return { roomId, t0, agentA, agentB };
      }
      async function submit(
        roomId: string,
        actor: string,
        body: Record<string, unknown>,
      ) {
        await fresh();
        return queue.submitCollab({
          request: {
            roomId,
            requestId: "req-" + randomUUID().slice(0, 8),
            expectedRevision: await rev(roomId),
            mode: "solo",
            question: "虚构单问",
            ...body,
          },
          actorUid: actor,
          actorEpoch: 1,
          source: "feishu",
          roster: rosterIds,
        });
      }
      const pollAgent = (d: Device, roomId: string, agentId: string) =>
        rpc(d, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId,
          collabV1: true,
        });
      const resultAgent = (
        d: Device,
        roomId: string,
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
      async function completeSolo(
        roomId: string,
        d: Device,
        agentId: string,
        topicId: string,
        text: string,
        actor = "dev",
        targetUid = actor,
      ) {
        const submitted = await submit(roomId, actor, {
          topicId,
          targets: [{ uid: targetUid, agentId }],
        });
        assert.equal(submitted.code, "ok", JSON.stringify(submitted));
        const polled = await pollAgent(d, roomId, agentId);
        assert(polled.job, "应派发任务");
        assert.equal(polled.collabV1, true);
        assert.deepEqual(
          await resultAgent(d, roomId, agentId, polled.job, {
            status: "ok",
            text,
          }),
          { ok: true },
        );
        return polled;
      }
      const visibleTo = async (h: any, url: string) =>
        app.inject({ method: "GET", url, headers: h });

      // ----- 2.1 名片归属、拒绝无副作用、无名片、更新与清除 -----
      const pDev = await addProfile("dev", "AG-" + randomUUID(), "虚构星火");
      const pDevOff = await addProfile(
        "dev",
        "AG-" + randomUUID(),
        "停用名片",
        false,
      );
      const pQa = await addProfile("qa", "AG-" + randomUUID(), "虚构明镜");
      const r1 = await openRoom("g1", true);
      const profilesBefore = await count("record", "kind='agentProfiles'");
      // 未协商旧响应
      assert.deepEqual(
        Object.keys(
          await legacyBind(a, r1.roomId, "C", "主持", { agentId: r1.agentA }),
        ).sort(),
        ["agentId", "agentsV2", "ok"],
      );
      const bound = await bind(a, r1.roomId, "C", "主持", {
        agentId: r1.agentA,
        profileId: pDev,
        topicId: r1.t0,
      });
      assert.deepEqual(bound, {
        ok: true,
        agentId: r1.agentA,
        agentsV2: true,
        collabV1: true,
        profileId: pDev,
        displayName: "虚构星火",
        topicId: r1.t0,
        boundHere: true,
        availability: "online",
        lastSeenAt: bound.lastSeenAt,
      });
      assert.equal(typeof bound.lastSeenAt, "number");
      assert(bound.lastSeenAt > 0);
      const agents1 = await roomAgents(a, r1.roomId);
      assert.equal(agents1.collabV1, true);
      assert.equal(agents1.agentsV2, true);
      const itemC = agents1.agents.find((x: any) => x.agentId === r1.agentA);
      assert.equal(itemC.profileId, pDev);
      assert.equal(itemC.displayName, "虚构星火");
      assert.equal(itemC.topicId, r1.t0);
      assert.equal(itemC.availability, "online");
      assert.equal(typeof itemC.lastSeenAt, "number");
      const legacyView = await roomAgents(b, r1.roomId);
      const legacyItem = legacyView.agents.find((x: any) => x.legacy === true);
      assert(legacyItem, "仍返回本人 legacy 行");
      assert(!("profileId" in legacyItem), "legacy 行不返回 profileId");
      assert.equal(legacyItem.displayName, TEMPORARY_AGENT_NAME);
      assert.equal(legacyItem.topicId, null);
      // 拒绝场景前后行数不变
      const snapshot = async () => ({
        agents: await count("room_agent"),
        links: await count("room_agent_topic"),
        records: await count("record", "kind='agentProfiles'"),
      });
      const before = await snapshot();
      const fresh1 = "AG-" + randomUUID();
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          collabV1: true,
          alias: "C",
          consent: true,
          mode: "review",
          agentId: r1.agentA,
          profileId: pQa,
        },
        403,
      );
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          collabV1: true,
          alias: "C",
          consent: true,
          mode: "review",
          agentId: r1.agentA,
          profileId: fresh1,
        },
        403,
      );
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          collabV1: true,
          alias: "C",
          consent: true,
          mode: "review",
          agentId: r1.agentA,
          profileId: pDevOff,
        },
        409,
      );
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          collabV1: true,
          alias: "C",
          consent: true,
          mode: "review",
          agentId: r1.agentA,
          profileId: "AG-demo-dev",
        },
        400,
      );
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          alias: "C",
          consent: true,
          mode: "review",
          agentId: r1.agentA,
          profileId: pDev,
        },
        400,
      );
      const missingTopic = randomUUID();
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          collabV1: true,
          alias: "C",
          consent: true,
          mode: "review",
          agentId: r1.agentA,
          topicId: missingTopic,
        },
        409,
      );
      const endedTopic = await newTopic(r1.roomId, "已结束话题");
      await sql(
        "UPDATE room_topic SET state='ended' WHERE tenant=$1 AND id=$2",
        tenant,
        endedTopic,
      );
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          collabV1: true,
          alias: "C",
          consent: true,
          mode: "review",
          agentId: r1.agentA,
          topicId: endedTopic,
        },
        409,
      );
      await rpc(
        a,
        {
          op: "room_agent_bind",
          roomId: r1.roomId,
          agentsV2: true,
          collabV1: true,
          alias: "F",
          consent: true,
          mode: "review",
          roleText: "越界",
          profileId: pDev,
        },
        409,
      );
      assert.deepEqual(await snapshot(), before, "拒绝后无任何副作用");
      const rowC = await one(
        "SELECT profile_id FROM room_agent WHERE tenant=$1 AND agent_id=$2",
        tenant,
        r1.agentA,
      );
      assert.equal(rowC.profile_id, pDev);
      // 无名片：临时名，不自动创建名片（ops 为被邀请成员，无 legacy 槽位）
      const tempBind = await bind(o, r1.roomId, "F", "临时", {});
      assert(!("profileId" in tempBind));
      assert.equal(tempBind.displayName, TEMPORARY_AGENT_NAME);
      assert.equal(tempBind.topicId, null);
      assert.equal(tempBind.availability, "online");
      assert.equal(tempBind.boundHere, true);
      assert.deepEqual(Object.keys(tempBind).sort(), [
        "agentId",
        "agentsV2",
        "availability",
        "boundHere",
        "collabV1",
        "displayName",
        "lastSeenAt",
        "ok",
        "topicId",
      ]);
      const tempAgent = tempBind.agentId as string;
      assert.equal(
        await count("record", "kind='agentProfiles'"),
        profilesBefore,
        "不自动建名片",
      );
      const rowF = await one(
        "SELECT profile_id FROM room_agent WHERE tenant=$1 AND agent_id=$2",
        tenant,
        tempAgent,
      );
      assert.equal(rowF.profile_id, null);
      // 更新省略 profileId 保留，null 清除，省略 topicId 不改关联
      const kept = await bind(a, r1.roomId, "C", "主持", {
        agentId: r1.agentA,
      });
      assert.equal(kept.profileId, pDev);
      assert.equal(kept.topicId, null);
      assert.equal(
        (
          await one(
            "SELECT profile_id FROM room_agent WHERE tenant=$1 AND agent_id=$2",
            tenant,
            r1.agentA,
          )
        ).profile_id,
        pDev,
      );
      assert.equal(
        await count(
          "room_agent_topic",
          "tenant=$1 AND agent_id=$2 AND topic_id=$3",
          tenant,
          r1.agentA,
          r1.t0,
        ),
        1,
        "省略 topicId 不改关联",
      );
      const cleared = await bind(a, r1.roomId, "C", "主持", {
        agentId: r1.agentA,
        profileId: null,
      });
      assert(
        !("profileId" in cleared),
        "profileId:null 清除后不返回 profileId",
      );
      assert.equal(cleared.displayName, TEMPORARY_AGENT_NAME);
      assert.equal(
        (
          await one(
            "SELECT profile_id FROM room_agent WHERE tenant=$1 AND agent_id=$2",
            tenant,
            r1.agentA,
          )
        ).profile_id,
        null,
      );
      const restored = await bind(a, r1.roomId, "C", "主持", {
        agentId: r1.agentA,
        profileId: pDev,
      });
      assert.equal(restored.profileId, pDev);
      // 名片停用 / owner 被改
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{active}','false') WHERE tenant=$1 AND kind='agentProfiles' AND id=$2",
        tenant,
        pDev,
      );
      await touch(r1.roomId);
      const disabled = await roomAgents(a, r1.roomId);
      const disabledItem = disabled.agents.find(
        (x: any) => x.agentId === r1.agentA,
      );
      assert(!("profileId" in disabledItem), "停用名片不返回 profileId");
      assert.equal(disabledItem.displayName, TEMPORARY_AGENT_NAME);
      assert.equal(disabledItem.availability, "online", "停用名片不阻止领取");
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{active}','true') WHERE tenant=$1 AND kind='agentProfiles' AND id=$2",
        tenant,
        pDev,
      );
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{owner}',to_jsonb('qa'::text)) WHERE tenant=$1 AND kind='agentProfiles' AND id=$2",
        tenant,
        pDev,
      );
      await touch(r1.roomId);
      const mismatched = await roomAgents(a, r1.roomId);
      const mismatchedItem = mismatched.agents.find(
        (x: any) => x.agentId === r1.agentA,
      );
      assert.equal(mismatchedItem.availability, "revoked");
      assert(!("profileId" in mismatchedItem));
      assert.equal(mismatchedItem.displayName, TEMPORARY_AGENT_NAME);
      const jobsBeforeMismatch = await count("room_job");
      const outboxBeforeMismatch = await count("room_outbox");
      const requestsBeforeMismatch = await count("room_request");
      const mismatchSubmit = await submit(r1.roomId, "dev", {
        topicId: r1.t0,
        targets: [{ uid: "dev", agentId: r1.agentA }],
      });
      assert.equal(mismatchSubmit.code, "denied");
      assert.deepEqual(mismatchSubmit.gaps, [
        {
          index: 0,
          uid: "dev",
          agentId: r1.agentA,
          reason: "profile_mismatch",
        },
      ]);
      assert.equal(await count("room_job"), jobsBeforeMismatch);
      assert.equal(await count("room_outbox"), outboxBeforeMismatch);
      assert.equal(await count("room_request"), requestsBeforeMismatch);
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{owner}',to_jsonb('dev'::text)) WHERE tenant=$1 AND kind='agentProfiles' AND id=$2",
        tenant,
        pDev,
      );
      console.log("名片归属、拒绝无副作用、无名片、更新清除与 owner 变更通过");

      // ----- 2.2 同 Agent 三题 + 无名片全话题兼容 + 第四题拒绝 -----
      const t1 = await newTopic(r1.roomId, "题一");
      const t2 = await newTopic(r1.roomId, "题二");
      const t3 = await newTopic(r1.roomId, "未关联题");
      await bind(a, r1.roomId, "C", "主持", {
        agentId: r1.agentA,
        topicId: t1,
      });
      await bind(a, r1.roomId, "C", "主持", {
        agentId: r1.agentA,
        topicId: t2,
      });
      await touch(r1.roomId);
      const three = await roomAgents(a, r1.roomId);
      const itemsC = three.agents.filter((x: any) => x.agentId === r1.agentA);
      assert.deepEqual(
        itemsC.map((x: any) => x.topicId).sort(),
        [r1.t0, t1, t2].sort(),
        "同 Agent 三题展开三项",
      );
      assert(
        itemsC.every(
          (x: any) => x.profileId === pDev && x.availability === "online",
        ),
      );
      for (const [index, topicId] of [r1.t0, t1, t2].entries())
        await completeSolo(r1.roomId, a, r1.agentA, topicId, "答复" + index);
      // 无名片、无话题关联的旧式绑定：任何话题可用
      await completeSolo(r1.roomId, o, tempAgent, t3, "临时答复", "dev", "ops");
      // 第四话题：关联收窄后拒绝且不落库
      const requestsBefore = await count("room_request");
      const jobsBefore = await count("room_job");
      const outboxBefore = await count("room_outbox");
      const fourth = await submit(r1.roomId, "dev", {
        topicId: t3,
        targets: [{ uid: "dev", agentId: r1.agentA }],
      });
      assert.equal(fourth.code, "denied");
      assert.deepEqual(fourth.gaps, [
        {
          index: 0,
          uid: "dev",
          agentId: r1.agentA,
          reason: "agent_not_in_topic",
        },
      ]);
      assert.equal(await count("room_request"), requestsBefore);
      assert.equal(await count("room_job"), jobsBefore);
      assert.equal(await count("room_outbox"), outboxBefore);
      console.log("同 Agent 三题、零关联全话题兼容与未关联话题拒绝通过");

      // ----- 2.3 同人两 Agent，只派发所选绑定 -----
      const pOps1 = await addProfile("ops", "AG-" + randomUUID(), "虚构青禾");
      const pOps2 = await addProfile("ops", "AG-" + randomUUID(), "虚构松风");
      const r2 = await openRoom("g2");
      await bind(a, r2.roomId, "C", "主持", {
        agentId: r2.agentA,
        profileId: pDev,
        topicId: r2.t0,
      });
      // ops 为被邀请成员，没有 legacy 槽位，可绑定两个非 legacy Agent：
      // 一个无名片且无话题关联（沿用全话题可用），一个带名片并关联话题。
      const first = await bind(o, r2.roomId, "F", "第一", {});
      assert(!("profileId" in first));
      assert.equal(first.displayName, TEMPORARY_AGENT_NAME);
      const firstAgent = first.agentId as string;
      const second = await bind(o, r2.roomId, "E", "第二", {
        profileId: pOps1,
        topicId: r2.t0,
      });
      assert.equal(second.profileId, pOps1);
      const secondAgent = second.agentId as string;
      await touch(r2.roomId);
      const two = await roomAgents(o, r2.roomId);
      const mine2 = two.agents.filter((x: any) => !x.legacy);
      assert.equal(mine2.length, 2);
      assert.deepEqual(
        mine2.filter((x: any) => x.profileId).map((x: any) => x.profileId),
        [pOps1],
      );
      assert.equal(
        mine2.find((x: any) => x.agentId === firstAgent).displayName,
        TEMPORARY_AGENT_NAME,
      );
      const submitted2 = await submit(r2.roomId, "dev", {
        topicId: r2.t0,
        targets: [{ uid: "ops", agentId: secondAgent }],
      });
      assert.equal(submitted2.code, "ok", JSON.stringify(submitted2));
      assert.equal(
        (await pollAgent(o, r2.roomId, firstAgent)).job,
        null,
        "另一个在线 Agent 轮询返回 null",
      );
      const job2 = (await pollAgent(o, r2.roomId, secondAgent)).job;
      assert(job2);
      assert.equal(
        (
          await one(
            "SELECT agent_id::text AS id FROM room_job WHERE tenant=$1 AND id=$2",
            tenant,
            job2.jobId,
          )
        ).id,
        secondAgent,
      );
      assert.equal(
        await count("room_request", "tenant=$1 AND room=$2", tenant, r2.roomId),
        1,
      );
      assert.deepEqual(
        await resultAgent(o, r2.roomId, secondAgent, job2, {
          status: "ok",
          text: "选定答复",
        }),
        { ok: true },
      );
      console.log("同人两 Agent 只派发所选绑定通过");

      // ----- 2.4 重名与公开名单隐私 -----
      await bind(b, r2.roomId, "D", "复核", {
        agentId: r2.agentB,
        profileId: await addProfile("qa", "AG-" + randomUUID(), "虚构青禾"),
        topicId: r2.t0,
      });
      await touch(r2.roomId);
      const pub = await visibleTo(
        devHeaders,
        "/rooms/" + r2.roomId + "/agents",
      );
      assert.equal(pub.statusCode, 200, pub.body);
      const publicBody = pub.json();
      const names = publicBody.agents.map((x: any) => x.displayName);
      assert.equal(
        names.filter((n: string) => n === "虚构青禾").length,
        2,
        "重名允许且不去重",
      );
      for (const item of publicBody.agents) {
        assert.deepEqual(Object.keys(item).sort(), [
          "agentId",
          "displayName",
          "status",
          "uid",
        ]);
        assert(["online", "offline", "unavailable"].includes(item.status));
      }
      assertNoForbidden(
        publicBody,
        fixture.privacy.publicForbiddenKeys,
        "公开名单",
      );
      assertNoForbidden(
        publicBody,
        [
          "profileId",
          "device",
          "lastSeenAt",
          "topicId",
          "tid",
          "threadId",
          "token",
        ],
        "公开名单",
      );
      assert(
        !pub.body.includes(pDev) && !pub.body.includes("AG-"),
        "响应不含 profileId 文本",
      );
      assert(
        !pub.body.includes(a.id) && !pub.body.includes(b.id),
        "响应不含设备号",
      );
      assert.match(String(pub.headers["cache-control"] ?? ""), /no-store/);
      // 按话题过滤：关联该题 online，未关联 unavailable；无关联旧绑定仍列出
      assert.equal(
        publicBody.agents.find((x: any) => x.agentId === firstAgent)
          .displayName,
        TEMPORARY_AGENT_NAME,
        "无名片显示临时名",
      );
      assert.equal(
        publicBody.agents.find((x: any) => x.agentId === firstAgent).status,
        "online",
      );
      assert.equal(
        publicBody.agents.find(
          (x: any) => x.uid === "ops" && x.agentId !== firstAgent,
        ).displayName,
        "虚构青禾",
      );
      const byTopic = await visibleTo(
        devHeaders,
        "/rooms/" + r2.roomId + "/agents?topicId=" + t3,
      );
      assert.equal(byTopic.statusCode, 200);
      const byTopicBody = byTopic.json();
      const qaItem = byTopicBody.agents.find((x: any) => x.uid === "qa");
      assert.equal(qaItem.status, "unavailable", "话题不关联不可用");
      assert.equal(
        byTopicBody.agents.find((x: any) => x.agentId === firstAgent).status,
        "online",
        "零话题关联的旧绑定仍对指定话题可用",
      );
      assert.equal(
        byTopicBody.agents.find((x: any) => x.agentId === secondAgent).status,
        "unavailable",
        "有关联但未包含该话题的 Agent 不可用",
      );
      // 让 qa 离线：授权有效但心跳过期 → offline（对关联话题）
      await sql(
        "UPDATE room_agent SET seen=now()-interval '2 minutes' WHERE tenant=$1 AND agent_id=$2",
        tenant,
        r2.agentB,
      );
      const offlineView = (
        await visibleTo(
          devHeaders,
          "/rooms/" + r2.roomId + "/agents?topicId=" + r2.t0,
        )
      ).json();
      assert.equal(
        offlineView.agents.find((x: any) => x.uid === "qa").status,
        "offline",
      );
      await touch(r2.roomId);
      // 未授权、坏 query、坏会话、Authorization 头
      const noAuth = await app.inject({
        method: "GET",
        url: "/rooms/" + r2.roomId + "/agents",
        headers: { host: "127.0.0.1" },
      });
      assert.equal(noAuth.statusCode, 404);
      assert.equal(noAuth.body, "");
      const bearer = await visibleTo(
        { ...devHeaders, authorization: "Bearer " + a.token },
        "/rooms/" + r2.roomId + "/agents",
      );
      assert.equal(bearer.statusCode, 404);
      assert.equal(bearer.body, "");
      assert.equal(
        (
          await visibleTo(
            devHeaders,
            "/rooms/" + r2.roomId + "/agents?topicId=bad",
          )
        ).statusCode,
        400,
      );
      assert.equal(
        (await visibleTo(devHeaders, "/rooms/" + r2.roomId + "/agents?x=1"))
          .statusCode,
        400,
      );
      assert.equal(
        (await visibleTo(devHeaders, "/rooms/not-a-room/agents")).statusCode,
        404,
      );
      const outsiderHeaders = await login("analyst");
      assert.equal(
        (await visibleTo(outsiderHeaders, "/rooms/" + r2.roomId + "/agents"))
          .statusCode,
        404,
        "非成员 404 空体",
      );
      console.log("重名、公开名单四键、话题状态、离线与隐私扫描通过");

      // ----- 2.5 本人绑定视图 -----
      const mineView = await visibleTo(devHeaders, "/rooms/profile-bindings");
      assert.equal(mineView.statusCode, 200, mineView.body);
      const bindings = mineView.json().bindings as any[];
      assert(bindings.length >= 3, "本人绑定跨房聚合");
      assert(
        bindings.every((x) => x.roomId === r1.roomId || x.roomId === r2.roomId),
      );
      assert(
        !bindings.some(
          (x) => x.uid === "qa" || x.uid === "ops" || x.agentId === r2.agentB,
        ),
        "只返回本人绑定",
      );
      const profiled = bindings.filter((x) => x.profileId);
      assert(profiled.length >= 3);
      assert(profiled.every((x) => x.displayName !== TEMPORARY_AGENT_NAME));
      assertNoForbidden(
        bindings,
        fixture.privacy.bindingForbiddenKeys,
        "本人绑定视图",
      );
      assert(
        !mineView.body.includes(a.id) && !mineView.body.includes("token"),
        "不含设备号与令牌",
      );
      const keys = new Set(bindings.flatMap((x) => Object.keys(x)));
      assert(
        !keys.has("device") &&
          !keys.has("deviceId") &&
          !keys.has("token") &&
          !keys.has("sessionHash"),
      );
      for (const item of bindings) {
        assert.equal(typeof item.label, "string");
        assert(item.topicId === null || item.topicTitle !== null);
        assert(
          ["online", "offline", "rechecking", "revoked"].includes(
            item.availability,
          ),
        );
      }
      // 坏房间跳过：成员快照与目录不一致的房间不出现
      await sql(
        `INSERT INTO room(tenant,chat_id,id,owner,members_snapshot,next_seq,revision,expires)
         VALUES($1,'ghost-chat',$2,'dev','["dev","ghost"]',1,1,now()+interval '5 hours')`,
        tenant,
        "11111111-1111-4111-a111-111111111111",
      );
      await sql(
        "INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from) VALUES($1,$2,'dev',1,'A','host',1)",
        tenant,
        "11111111-1111-4111-a111-111111111111",
      );
      await sql(
        "INSERT INTO room_agent(tenant,room,uid,device,alias,position,role_text,state,consent,mode,seen) VALUES($1,$2,'dev',$3,'C',3,'坏房','active',true,'review',now())",
        tenant,
        "11111111-1111-4111-a111-111111111111",
        a.id,
      );
      const skipped = await visibleTo(devHeaders, "/rooms/profile-bindings");
      assert.equal(skipped.statusCode, 200);
      assert(
        skipped
          .json()
          .bindings.every(
            (x: any) => x.roomId !== "11111111-1111-4111-a111-111111111111",
          ),
        "坏房间跳过",
      );
      // 未登录 / 仅 Authorization / 坏 query
      const anon = await app.inject({
        method: "GET",
        url: "/rooms/profile-bindings",
        headers: { host: "127.0.0.1" },
      });
      assert.equal(anon.statusCode, 404);
      assert.equal(anon.body, "");
      const anonBearer = await app.inject({
        method: "GET",
        url: "/rooms/profile-bindings",
        headers: { host: "127.0.0.1", authorization: "Bearer " + a.token },
      });
      assert.equal(anonBearer.statusCode, 404);
      assert.equal(
        (await visibleTo(qaHeaders, "/rooms/profile-bindings?x=1")).statusCode,
        400,
      );
      console.log("本人绑定视图、坏房跳过与未授权 404 空体通过");

      // ----- 2.6 设备撤销：立即 revoked、拒绝派发与领取 -----
      const r3 = await openRoom("g3");
      await bind(a, r3.roomId, "C", "主持", {
        agentId: r3.agentA,
        profileId: pDev,
        topicId: r3.t0,
      });
      await sql(
        "UPDATE duet_device SET revoked=true WHERE tenant=$1 AND id=$2",
        tenant,
        a.id,
      );
      await touch(r3.roomId);
      // 被撤销设备本身无法再调用 RPC（404 资料不可用），换同账号另一设备查看绑定状态
      const devOther = await device("dev");
      const revokedRpc = await app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: "127.0.0.1", authorization: "Bearer " + a.token },
        payload: {
          op: "room_agent_poll",
          roomId: r3.roomId,
          agentsV2: true,
          agentId: r3.agentA,
          collabV1: true,
        },
      });
      assert(
        [401, 403, 404].includes(revokedRpc.statusCode),
        String(revokedRpc.statusCode),
      );
      assert.equal(revokedRpc.json().job, undefined);
      const revokedView = await roomAgents(devOther, r3.roomId);
      assert.equal(
        revokedView.agents.find((x: any) => x.agentId === r3.agentA)
          .availability,
        "revoked",
      );
      const jobsBeforeRevoke = await count("room_job");
      const outboxBeforeRevoke = await count("room_outbox");
      const revokedSubmit = await submit(r3.roomId, "dev", {
        topicId: r3.t0,
        targets: [{ uid: "dev", agentId: r3.agentA }],
      });
      assert.equal(revokedSubmit.code, "denied");
      // 撤销后 refreshRoom 会清掉失效设备的绑定（device/consent 置空），
      // 因此缺口可能是 device_revoked（清理前）或 agent_no_consent（清理后）。
      assert(
        ["device_revoked", "agent_no_consent"].includes(
          revokedSubmit.gaps?.[0]?.reason ?? "",
        ),
      );
      assert.equal(await count("room_job"), jobsBeforeRevoke);
      assert.equal(await count("room_outbox"), outboxBeforeRevoke);
      // 恢复
      await sql(
        "UPDATE duet_device SET revoked=false WHERE tenant=$1 AND id=$2",
        tenant,
        a.id,
      );
      await bind(a, r3.roomId, "C", "主持", {
        agentId: r3.agentA,
        profileId: pDev,
        topicId: r3.t0,
      });
      console.log("设备撤销立即 revoked、拒绝派发与领取且无新任务/outbox 通过");

      // ----- 2.7 同设备心跳、重连待核对、继续不建 job、结果后恢复 online -----
      // 使用被邀请成员 ops 与同一设备 o 的两个 Agent（房主 dev 有 legacy 槽位，只剩一个非 legacy 名额）
      const r4 = await openRoom("g4");
      const r4first = await bind(o, r4.roomId, "F", "主持", {
        profileId: pOps1,
        topicId: r4.t0,
      });
      const r4firstId = r4first.agentId as string;
      const r4second = await bind(o, r4.roomId, "E", "第二", {
        profileId: pOps2,
        topicId: r4.t0,
      });
      const r4secondId = r4second.agentId as string;
      // 在线 → online
      await touch(r4.roomId);
      assert.equal(
        (await roomAgents(o, r4.roomId)).agents.find(
          (x: any) => x.agentId === r4firstId,
        ).availability,
        "online",
      );
      // 心跳过期 → offline
      await sql(
        "UPDATE room_agent SET seen=now()-interval '2 minutes' WHERE tenant=$1 AND room=$2 AND uid='ops'",
        tenant,
        r4.roomId,
      );
      assert.equal(
        (await roomAgents(o, r4.roomId)).agents.find(
          (x: any) => x.agentId === r4firstId,
        ).availability,
        "offline",
      );
      // 恢复在线后提交任务（离线提交会被调度器暂停而非建 job），再模拟已领取并离线，
      // 由同设备另一 Agent 轮询触发重连
      await sql(
        "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1 AND room=$2 AND uid='ops'",
        tenant,
        r4.roomId,
      );
      const s1 = await submit(r4.roomId, "dev", {
        topicId: r4.t0,
        targets: [{ uid: "ops", agentId: r4firstId }],
      });
      assert.equal(s1.code, "ok", JSON.stringify(s1));
      const job1 = await one(
        "SELECT id FROM room_job WHERE tenant=$1 AND room=$2 AND NOT legacy AND state='pending' ORDER BY scheduled_at DESC LIMIT 1",
        tenant,
        r4.roomId,
      );
      assert(job1, "应有待领取任务");
      await sql(
        "UPDATE room_job SET state='claimed',deadline=clock_timestamp()+interval '5 minutes' WHERE tenant=$1 AND id=$2",
        tenant,
        job1.id,
      );
      await sql(
        "UPDATE room_agent SET seen=now()-interval '2 minutes' WHERE tenant=$1 AND room=$2 AND uid='ops'",
        tenant,
        r4.roomId,
      );
      const reconnectOther = await pollAgent(o, r4.roomId, r4secondId);
      assert.equal(
        reconnectOther.job,
        null,
        "重连待核对时同设备另一 Agent 拿不到新任务",
      );
      assert.equal(reconnectOther.collabV1, true);
      await touch0();
      async function touch0() {
        // 保持心跳新鲜但保留 recheck 锁存
        await sql(
          "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1 AND room=$2",
          tenant,
          r4.roomId,
        );
      }
      const rechecking = await roomAgents(o, r4.roomId);
      for (const id of [r4firstId, r4secondId])
        assert.equal(
          rechecking.agents.find((x: any) => x.agentId === id).availability,
          "rechecking",
          "同设备所有绑定、所有话题待核对",
        );
      // 此时提交新请求被拒且不派发
      const requestsBeforeRecheck = await count("room_request");
      const jobsBeforeRecheck = await count("room_job");
      const deniedRecheck = await submit(r4.roomId, "dev", {
        topicId: r4.t0,
        targets: [{ uid: "ops", agentId: r4firstId }],
      });
      assert.equal(deniedRecheck.code, "denied");
      assert.deepEqual(deniedRecheck.gaps, [
        {
          index: 0,
          uid: "ops",
          agentId: r4firstId,
          reason: "agent_rechecking",
        },
      ]);
      assert.equal(await count("room_request"), requestsBeforeRecheck);
      assert.equal(await count("room_job"), jobsBeforeRecheck);
      // 原轮询可幂等取回已有 job
      const own1 = await pollAgent(o, r4.roomId, r4firstId);
      assert.equal(own1.job.jobId, job1.id);
      const own2 = await pollAgent(o, r4.roomId, r4firstId);
      assert.equal(own2.job.jobId, job1.id);
      // 暂停后继续：重连锁存 + 待派发回合 → 不建 job，请求暂停 agent_rechecking
      const activeTurn = await one(
        "SELECT request,turn_index FROM room_request_turn WHERE tenant=$1 AND room=$2 AND state='scheduled' LIMIT 1",
        tenant,
        r4.roomId,
      );
      assert(activeTurn);
      assert.equal((await send("暂停", "dev", "g4")).code, "paused");
      await sql(
        "UPDATE room_agent SET recheck=true WHERE tenant=$1 AND room=$2 AND uid='ops' AND NOT legacy",
        tenant,
        r4.roomId,
      );
      const jobsBeforeResume = await count("room_job");
      const resumed = await send("继续", "dev", "g4");
      assert.equal(resumed.code, "paused", JSON.stringify(resumed));
      assert.equal(
        await count("room_job"),
        jobsBeforeResume,
        "待核对继续不建新 job",
      );
      const pausedReq = await one(
        "SELECT state,pause_reason FROM room_request WHERE tenant=$1 AND room=$2 ORDER BY created_at DESC LIMIT 1",
        tenant,
        r4.roomId,
      );
      assert.equal(pausedReq.state, "paused");
      assert.equal(pausedReq.pause_reason, "agent_rechecking");
      // 原任务经 result 结清后锁存清除并恢复 online
      const settleJob = await one(
        "SELECT * FROM room_job WHERE tenant=$1 AND id=$2",
        tenant,
        job1.id,
      );
      assert.equal(
        settleJob.state,
        "cancelled",
        "暂停取消旧 job（新 job 未建）",
      );
      // 清除锁存：轮询（无未决 job）→ recheck=false，online
      await pollAgent(o, r4.roomId, r4firstId);
      await touch(r4.roomId);
      const recovered = await roomAgents(o, r4.roomId);
      for (const id of [r4firstId, r4secondId])
        assert.equal(
          recovered.agents.find((x: any) => x.agentId === id).availability,
          "online",
        );
      // 重新继续并完成本轮，验证结果后无未决 job → online
      process.env.WB_ROOM_COLLAB_V1 = "true";
      const resumed2 = await send("继续", "dev", "g4");
      assert.equal(resumed2.code, "resumed", JSON.stringify(resumed2));
      const jobAfterResume = await pollAgent(o, r4.roomId, r4firstId);
      assert(jobAfterResume.job, "恢复后重新派发同一棒");
      assert.notEqual(jobAfterResume.job.jobId, job1.id);
      await sql(
        "UPDATE room_agent SET recheck=true WHERE tenant=$1 AND room=$2 AND uid='ops' AND NOT legacy",
        tenant,
        r4.roomId,
      );
      await touch(r4.roomId);
      assert.equal(
        (await roomAgents(o, r4.roomId)).agents.find(
          (x: any) => x.agentId === r4firstId,
        ).availability,
        "rechecking",
      );
      assert.deepEqual(
        await resultAgent(o, r4.roomId, r4firstId, jobAfterResume.job, {
          status: "ok",
          text: "核对完成",
        }),
        { ok: true },
      );
      await touch(r4.roomId);
      const settled = await roomAgents(o, r4.roomId);
      assert.equal(
        settled.agents.find((x: any) => x.agentId === r4firstId).availability,
        "online",
        "无未决 job 后结果重算清除锁存",
      );
      assert.equal(
        (
          await one(
            "SELECT count(*)::int AS n FROM room_agent WHERE tenant=$1 AND room=$2 AND recheck",
            tenant,
            r4.roomId,
          )
        ).n,
        0,
      );
      // 离线优先于 recheck 显示
      await sql(
        "UPDATE room_agent SET seen=now()-interval '2 minutes',recheck=true WHERE tenant=$1 AND room=$2 AND uid='ops'",
        tenant,
        r4.roomId,
      );
      assert.equal(
        (await roomAgents(o, r4.roomId)).agents.find(
          (x: any) => x.agentId === r4firstId,
        ).availability,
        "offline",
        "offline 优先于 rechecking",
      );
      await touch(r4.roomId);
      await sql(
        "UPDATE room_agent SET recheck=false WHERE tenant=$1 AND room=$2",
        tenant,
        r4.roomId,
      );
      console.log(
        "同设备心跳、重连待核对、继续不建 job 与结果后恢复 online 通过",
      );

      // ----- 2.8 旧协议兼容与开关关闭 -----
      const oldBind = await legacyBind(b, r4.roomId, "D", "复核", {
        agentId: r4.agentB,
      });
      assert.deepEqual(oldBind, {
        ok: true,
        agentId: r4.agentB,
        agentsV2: true,
      });
      const oldAgents = await legacyAgents(b, r4.roomId);
      assert.equal(oldAgents.agentsV2, true);
      assert(!("collabV1" in oldAgents));
      for (const item of oldAgents.agents)
        assert.deepEqual(Object.keys(item).sort(), [
          "agentId",
          "alias",
          "boundHere",
          "legacy",
          "position",
          "roleText",
          "state",
        ]);
      const oldPoll = await rpc(b, {
        op: "room_agent_poll",
        roomId: r4.roomId,
        agentsV2: true,
        agentId: r4.agentB,
      });
      assert(!("collabV1" in oldPoll));
      assert.equal(oldPoll.job, null);
      const oldResult = await rpc(
        b,
        {
          op: "room_result",
          roomId: r4.roomId,
          agentsV2: true,
          agentId: r4.agentB,
          jobId: randomUUID(),
          revision: await rev(r4.roomId),
          status: "ok",
          text: "旧提交",
        },
        409,
      );
      assert.equal(oldResult.error, "unavailable");
      assert.equal(oldResult.ok, undefined);
      // 协议不匹配：带新字段但无 collabV1 → 400
      await rpc(
        b,
        {
          op: "room_agent_bind",
          roomId: r4.roomId,
          agentsV2: true,
          alias: "D",
          consent: true,
          mode: "review",
          agentId: r4.agentB,
          topicId: r4.t0,
        },
        400,
      );
      // 开关关闭：新字段被拒、新路由 404 空体、room_agents 即使带 collabV1 也只返回旧形状
      delete process.env.WB_ROOM_COLLAB_V1;
      try {
        await rpc(
          a,
          {
            op: "room_agent_bind",
            roomId: r4.roomId,
            agentsV2: true,
            collabV1: true,
            alias: "C",
            consent: true,
            mode: "review",
            agentId: r4.agentA,
            profileId: pDev,
          },
          400,
        );
        const offAgents = await roomAgents(a, r4.roomId);
        assert(!("collabV1" in offAgents));
        assert.equal(offAgents.agentsV2, true);
        for (const item of offAgents.agents)
          assert(!("profileId" in item) && !("availability" in item));
        for (const url of [
          "/rooms/profile-bindings",
          "/rooms/" + r4.roomId + "/agents",
        ]) {
          const res = await visibleTo(devHeaders, url);
          assert.equal(res.statusCode, 404, url);
          assert.equal(res.body, "", url);
        }
        const offSubmit = await queue.submitCollab({
          request: {
            roomId: r4.roomId,
            topicId: r4.t0,
            requestId: "off-" + randomUUID().slice(0, 8),
            expectedRevision: await rev(r4.roomId),
            mode: "solo",
            question: "关闭时提交",
            targets: [{ uid: "ops", agentId: r4firstId }],
          },
          actorUid: "dev",
          actorEpoch: 1,
          source: "feishu",
          roster: rosterIds,
        });
        assert.deepEqual(offSubmit, { code: "denied", result: null });
      } finally {
        process.env.WB_ROOM_COLLAB_V1 = "true";
      }
      console.log("旧协议形状、协议不匹配 400 与开关关闭行为通过");
      console.log("room-profiles OK");
    } finally {
      await app.close();
    }
  } finally {
    if (envBefore.enabled === undefined) delete process.env.WB_ROOM_ENABLED;
    else process.env.WB_ROOM_ENABLED = envBefore.enabled;
    if (envBefore.collab === undefined) delete process.env.WB_ROOM_COLLAB_V1;
    else process.env.WB_ROOM_COLLAB_V1 = envBefore.collab;
    if (envBefore.agents === undefined) delete process.env.WB_ROOM_AGENTS_V2;
    else process.env.WB_ROOM_AGENTS_V2 = envBefore.agents;
    await db.close();
  }
} finally {
  pg.stop();
}
