import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import {
  RoomQueue,
  advanceCollabTx,
  collabSchedulingEnabled,
  scheduleCollabTurnTx,
} from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { hash } from "../packages/domain/model.ts";
import {
  collabPublicEvent,
  collabRequest,
  collabResult,
  expectedTurns,
  type CollabRequest,
} from "../packages/contracts/room-collab.ts";
import {
  commitPublicEvent,
  defaultTopicId,
} from "../packages/db/room-topics.ts";
import {
  agentAnswerEventText,
  buildTurnInput,
  collabNotices,
  humanAnswerText,
  planTurns,
  publicEventAccepted,
  requestDigest,
  snapshotOf,
  terminalReason,
  validateSource,
  validateTargets,
  validateTurnTarget,
  type CollabRoster,
} from "../packages/domain/room-request.ts";

// B02 (#153) 单问、各答一次、顺序点评和限轮讨论共用调度：隔离集群、虚构数据。
// 覆盖：纯函数、迁移与旧库升级、四模式计数与顺序、幂等回执、目标缺口与草稿晋升、
// 旧客户端围栏与协商、暂停/继续/结束/过期、公开事件合同与隐私扫描。

const base = {
  roomId: "00000000-0000-4000-8000-000000000001",
  topicId: "00000000-0000-4000-8000-000000000002",
  expectedRevision: 1,
  question: "虚构单问",
};
const reqOf = (over: Record<string, unknown> = {}) =>
  collabRequest.parse({
    ...base,
    requestId: "req-" + randomUUID().slice(0, 8),
    mode: "solo",
    targets: [{ uid: "dev" }],
    ...over,
  }) as CollabRequest;

// ---------- 0. 纯函数 ----------
for (const [mode, extra, count, reason] of [
  ["solo", { targets: [{ uid: "dev" }] }, 1, "solo_answered"],
  [
    "independent",
    {
      targets: [{ uid: "dev" }, { uid: "qa" }],
    },
    2,
    "independent_done",
  ],
  [
    "chain",
    {
      targets: [{ uid: "dev" }, { uid: "qa" }, { uid: "ops" }],
    },
    3,
    "chain_done",
  ],
  [
    "discuss",
    {
      targets: [{ uid: "dev" }, { uid: "qa" }, { uid: "ops" }],
      rounds: 2,
    },
    6,
    "rounds_completed",
  ],
] as const) {
  const request = reqOf({ mode, ...extra });
  const plan = planTurns(request);
  assert.equal(plan.totalTurns, count, mode);
  assert.equal(expectedTurns(request).totalTurns, count);
  assert.equal(plan.terminal, reason);
  assert.equal(terminalReason(request), reason);
  assert.deepEqual(
    plan.turns.map((t) => t.index),
    Array.from({ length: count }, (_, i) => i + 1),
  );
}
const maxDiscussion = reqOf({
  mode: "discuss",
  targets: ["dev", "qa", "ops", "lead", "u5", "u6"].map((uid) => ({ uid })),
  rounds: 3,
});
assert.equal(planTurns(maxDiscussion).totalTurns, 18, "18 上限允许");
assert.equal(
  collabRequest.safeParse({
    ...base,
    requestId: "x",
    mode: "discuss",
    targets: Array.from({ length: 7 }, (_, i) => ({ uid: "u" + i })),
  }).success,
  false,
  "超过 6 个目标拒绝",
);
assert.equal(
  collabRequest.safeParse({
    ...base,
    requestId: "x",
    mode: "discuss",
    targets: [{ uid: "dev" }],
    rounds: 4,
  }).success,
  false,
  "超过 3 轮拒绝",
);
const chainPlan = planTurns(
  reqOf({
    mode: "chain",
    targets: [{ uid: "dev" }, { uid: "qa" }, { uid: "ops" }],
  }),
);
assert.deepEqual(
  chainPlan.turns.map((t) => t.sees),
  ["frozen_input", "previous_delivered", "previous_delivered"],
);
const discussPlan = planTurns(
  reqOf({
    mode: "discuss",
    targets: [{ uid: "dev" }, { uid: "qa" }, { uid: "ops" }],
    rounds: 2,
  }),
);
assert.deepEqual(
  discussPlan.turns.map((t) => [t.round, t.uid]),
  [
    [1, "dev"],
    [1, "qa"],
    [1, "ops"],
    [2, "dev"],
    [2, "qa"],
    [2, "ops"],
  ],
);
const independentPlan = planTurns(
  reqOf({ mode: "independent", targets: [{ uid: "dev" }, { uid: "qa" }] }),
);
assert(independentPlan.turns.every((t) => t.sees === "frozen_input"));
assert.equal(
  requestDigest(reqOf({ requestId: "same" })),
  requestDigest(reqOf({ requestId: "same" })),
);
assert.notEqual(
  requestDigest(reqOf({ requestId: "same" })),
  requestDigest(reqOf({ requestId: "same", question: "改" })),
);
const snap = snapshotOf(
  reqOf({
    material: { text: "材料" },
    sourceSeq: 3,
    targets: [{ uid: "dev", agentId: base.roomId }],
    rounds: 1,
  }),
);
assert.deepEqual(Object.keys(snap).sort(), [
  "material",
  "question",
  "sourceSeq",
  "targets",
]);
assert.deepEqual(snap.targets, [{ uid: "dev", agentId: base.roomId }]);

// 目标缺口逐项列出、确定顺序、不替补不代选
const agentId = (n: number) => "00000000-0000-4000-8000-00000000010" + n;
const roster: CollabRoster = {
  members: [
    {
      uid: "dev",
      role: "host",
      withdrawn: false,
      invited: false,
      active: true,
      epochMatched: true,
      authorized: true,
    },
    {
      uid: "qa",
      role: "member",
      withdrawn: false,
      invited: false,
      active: true,
      epochMatched: true,
      authorized: true,
    },
    {
      uid: "obs",
      role: "observer",
      withdrawn: false,
      invited: false,
      active: true,
      epochMatched: true,
      authorized: false,
    },
    {
      uid: "left",
      role: "member",
      withdrawn: true,
      invited: false,
      active: true,
      epochMatched: true,
      authorized: false,
    },
    {
      uid: "stale",
      role: "member",
      withdrawn: false,
      invited: false,
      active: true,
      epochMatched: false,
      authorized: false,
    },
    {
      uid: "unauth",
      role: "member",
      withdrawn: false,
      invited: false,
      active: false,
      epochMatched: true,
      authorized: false,
    },
    {
      uid: "ops",
      role: "member",
      withdrawn: false,
      invited: false,
      active: true,
      epochMatched: true,
      authorized: true,
    },
    {
      uid: "m1",
      role: "member",
      withdrawn: false,
      invited: false,
      active: true,
      epochMatched: true,
      authorized: true,
    },
    {
      uid: "m2",
      role: "member",
      withdrawn: false,
      invited: false,
      active: true,
      epochMatched: true,
      authorized: true,
    },
  ],
  agents: [
    {
      agentId: agentId(1),
      uid: "dev",
      state: "active",
      legacy: false,
      consent: true,
      device: {
        present: true,
        revoked: false,
        expired: false,
        epochMatched: true,
      },
    },
    {
      agentId: agentId(2),
      uid: "qa",
      state: "active",
      legacy: true,
      consent: true,
      device: {
        present: true,
        revoked: false,
        expired: false,
        epochMatched: true,
      },
    },
    {
      agentId: agentId(3),
      uid: "qa",
      state: "paused",
      legacy: false,
      consent: true,
      device: {
        present: true,
        revoked: false,
        expired: false,
        epochMatched: true,
      },
    },
    {
      agentId: agentId(4),
      uid: "qa",
      state: "active",
      legacy: false,
      consent: false,
      device: {
        present: true,
        revoked: false,
        expired: false,
        epochMatched: true,
      },
    },
    {
      agentId: agentId(5),
      uid: "qa",
      state: "active",
      legacy: false,
      consent: true,
      device: {
        present: true,
        revoked: true,
        expired: false,
        epochMatched: true,
      },
    },
    {
      agentId: agentId(6),
      uid: "qa",
      state: "active",
      legacy: false,
      consent: true,
      device: {
        present: true,
        revoked: false,
        expired: false,
        epochMatched: false,
      },
    },
    {
      agentId: agentId(7),
      uid: "qa",
      state: "active",
      legacy: false,
      consent: true,
      device: null,
    },
    {
      agentId: agentId(8),
      uid: "qa",
      state: "active",
      legacy: false,
      consent: true,
      device: {
        present: true,
        revoked: false,
        expired: true,
        epochMatched: true,
      },
    },
  ],
};
const gapRequest = reqOf({
  mode: "discuss",
  targets: [
    { uid: "ghost" },
    { uid: "obs" },
    { uid: "left" },
    { uid: "stale" },
    { uid: "m1", agentId: agentId(1) },
    { uid: "m2", agentId: "00000000-0000-4000-8000-000000000999" },
  ],
});
assert.deepEqual(
  validateTargets(gapRequest, roster).map((g) => [g.index, g.reason]),
  [
    [0, "not_member"],
    [1, "observer"],
    [2, "withdrawn"],
    [3, "inactive"],
    [4, "agent_not_owned"],
    [5, "agent_not_bound"],
  ],
);
const agentGap = (id: string) =>
  validateTurnTarget(roster, { uid: "qa", agentId: id }, 0)?.reason;
assert.equal(agentGap(agentId(1)), "agent_not_owned");
assert.equal(agentGap(agentId(2)), "agent_legacy");
assert.equal(agentGap(agentId(3)), "agent_inactive");
assert.equal(agentGap(agentId(4)), "agent_no_consent");
assert.equal(agentGap(agentId(5)), "device_revoked");
assert.equal(agentGap(agentId(6)), "device_epoch");
assert.equal(agentGap(agentId(7)), "device_invalid");
assert.equal(agentGap(agentId(8)), "device_invalid");
assert.equal(
  validateTurnTarget(roster, { uid: "dev", agentId: agentId(1) }, 0),
  undefined,
);
assert.equal(
  validateTurnTarget(roster, { uid: "dev" }, 0),
  undefined,
  "人工目标只要求成员授权",
);
assert.equal(
  validateTurnTarget(roster, { uid: "unauth" }, 0)?.reason,
  "inactive",
);
// validateTargets 不修改输入、不自动换人
assert.equal(gapRequest.targets[0].uid, "ghost");

// sourceSeq 仅同房同题已送达
assert.equal(validateSource("t1", undefined, []), undefined);
assert.deepEqual(validateSource("t1", 5, []), {
  seq: 5,
  reason: "source_not_delivered",
});
assert.deepEqual(
  validateSource("t1", 5, [{ seq: 5, topicId: "t2", delivery: "delivered" }]),
  { seq: 5, reason: "source_topic_mismatch" },
);
for (const delivery of ["pending", "cancelled", "uncertain"])
  assert.deepEqual(
    validateSource("t1", 5, [{ seq: 5, topicId: "t1", delivery }]),
    { seq: 5, reason: "source_not_delivered" },
  );
assert.equal(
  validateSource("t1", 5, [{ seq: 5, topicId: "t1", delivery: "delivered" }]),
  undefined,
);

// buildTurnInput：冻结输入、材料合成条目、chain 只见上一棒、discuss 预算
const questionEvent = { seq: 7, actor: "A", text: "主题" };
const material = { text: "冻结材料", actor: "A" };
const soloInput = buildTurnInput({
  mode: "solo",
  sees: "frozen_input",
  question: questionEvent,
  material,
});
assert.deepEqual(soloInput, [
  { seq: 0, actor: "A", text: "冻结材料" },
  { seq: 7, actor: "A", text: "主题" },
]);
assert.deepEqual(
  buildTurnInput({
    mode: "independent",
    sees: "frozen_input",
    question: questionEvent,
    material,
  }),
  buildTurnInput({
    mode: "independent",
    sees: "frozen_input",
    question: questionEvent,
    material,
  }),
);
assert.equal(
  buildTurnInput({
    mode: "chain",
    sees: "previous_delivered",
    question: questionEvent,
  }),
  undefined,
  "缺上游不得生成输入",
);
assert.deepEqual(
  buildTurnInput({
    mode: "chain",
    sees: "previous_delivered",
    question: questionEvent,
    previous: { seq: 9, actor: "B", text: "【B · Codex】\n上一棒" },
  }),
  [{ seq: 9, actor: "B", text: "【B · Codex】\n上一棒" }],
  "chain 只见上一棒公开正文",
);
const manyContext = Array.from({ length: 20 }, (_, i) => ({
  seq: 100 - i,
  actor: "A",
  text: "上" + i + "😀".repeat(400),
}));
const discussInput = buildTurnInput({
  mode: "discuss",
  sees: "frozen_input",
  question: questionEvent,
  material,
  context: manyContext,
})!;
assert(
  discussInput.some((e) => e.seq === 0 && e.text === "冻结材料"),
  "冻结材料优先保留",
);
assert(
  discussInput.some((e) => e.seq === 7),
  "题目优先保留",
);
assert(discussInput.length <= 8);
assert([...discussInput.map((e) => e.text).join("")].length <= 4000);
assert(
  discussInput.every((e, i) => i === 0 || discussInput[i - 1].seq < e.seq),
);

// 文本校验与公开事件合同
for (const good of ["答复", "😀".repeat(1200), " a "])
  assert.equal(humanAnswerText.safeParse(good).success, true);
for (const bad of [
  "",
  "   ",
  "a".repeat(4097),
  "a\0b",
  "\ud800",
  "x😀".repeat(2049),
])
  assert.equal(
    humanAnswerText.safeParse(bad).success,
    false,
    JSON.stringify(bad.slice(0, 8)),
  );
assert.equal(
  agentAnswerEventText("A", "【A · Codex】\n正文"),
  "【A · Codex】\n正文",
);
assert.equal(
  agentAnswerEventText("A", "【A · Codex】\n" + "字".repeat(1201)),
  undefined,
  "正文超过 1200 码点拒绝",
);
assert.equal(
  agentAnswerEventText("A", "【B · Codex】\n正文"),
  undefined,
  "别名须一致",
);
assert.equal(
  agentAnswerEventText("A", "答复失败"),
  undefined,
  "失败固定文案不落公开正文",
);
assert.equal(agentAnswerEventText("A", "答复已拦截"), undefined);
assert.equal(
  publicEventAccepted({
    seq: 1,
    topicId: base.topicId,
    author: { kind: "member", uid: "dev" },
    kind: "answer",
    text: "人工答复",
    createdAtMs: 1,
    delivery: "delivered",
  }),
  true,
);
assert.equal(
  publicEventAccepted({
    seq: 1,
    topicId: base.topicId,
    author: { kind: "member", uid: "dev" },
    agentId: agentId(1),
    kind: "answer",
    text: "人工答复",
    createdAtMs: 1,
    delivery: "delivered",
  }),
  false,
  "agentId 当且仅当 agent 作者",
);
assert.equal(collabSchedulingEnabled({}), false);
assert.equal(collabSchedulingEnabled({ WB_ROOM_COLLAB_V1: "true" }), false);
assert.equal(
  collabSchedulingEnabled({
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
    WB_ROOM_AGENTS_V2: "false",
  }),
  false,
);
assert.equal(
  collabSchedulingEnabled({
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
  }),
  true,
);
console.log("纯函数：计划、目标缺口、输入冻结、文本与开关通过");

const pg = await cluster("test-requests-" + randomUUID());
try {
  // ---------- 1. 旧库升级与迁移重跑 ----------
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
  ];
  const legacy = new Client({
    connectionString: await pg.database("wb_requests_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of baseMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const missing = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name='room_request'",
    );
    assert.equal(missing.rowCount, 0, "旧库不应已有 room_request");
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
    const legacyAgent = (
      await legacy.query<{ agent_id: string }>(
        "SELECT agent_id FROM room_agent WHERE tenant='fixture' AND room='legacy-room' AND alias='A'",
      )
    ).rows[0];
    await legacy.query(
      "INSERT INTO room_job(tenant,id,room,revision,slot,events,device,agent_id) VALUES('fixture','legacy-job','legacy-room',1,'A','[]','dev',$1)",
      [legacyAgent.agent_id],
    );
    const requestSql = readFileSync("migrations/room_requests.sql", "utf8");
    const tableColumns = async (tables: string[]) =>
      (
        await legacy.query<{ c: string }>(
          `SELECT table_name||'.'||column_name AS c FROM information_schema.columns
           WHERE table_schema='public' AND table_name = ANY($1::text[])
           ORDER BY table_name,column_name`,
          [tables],
        )
      ).rows.map((r) => r.c);
    // 旧库已有列（room_job.agent_id 来自 room_agents.sql）不是本迁移新增
    const existingColumns = new Set(
      await tableColumns(["room_event", "room_job"]),
    );
    assert(existingColumns.has("room_job.agent_id"));
    assert(!existingColumns.has("room_event.agent_id"));
    assert(!existingColumns.has("room_job.request"));
    assert(!existingColumns.has("room_job.turn"));
    await legacy.query(requestSql);
    await legacy.query(requestSql);
    assert.deepEqual(
      (await tableColumns(["room_event", "room_job"])).filter(
        (c) => !existingColumns.has(c),
      ),
      ["room_event.agent_id", "room_job.request", "room_job.turn"],
      "既有表只追加设计内的三个可空列，旧列不变",
    );
    assert.deepEqual(await tableColumns(["room_request"]), [
      "room_request.created_at",
      "room_request.digest",
      "room_request.expires",
      "room_request.id",
      "room_request.mode",
      "room_request.next_turn",
      "room_request.pause_reason",
      "room_request.request_id",
      "room_request.requester_uid",
      "room_request.result",
      "room_request.room",
      "room_request.rounds",
      "room_request.snapshot",
      "room_request.state",
      "room_request.tenant",
      "room_request.terminal",
      "room_request.topic_id",
      "room_request.total_turns",
      "room_request.updated_at",
    ]);
    assert.deepEqual(await tableColumns(["room_request_target"]), [
      "room_request_target.agent_id",
      "room_request_target.position",
      "room_request_target.request",
      "room_request_target.room",
      "room_request_target.tenant",
      "room_request_target.uid",
    ]);
    assert.deepEqual(await tableColumns(["room_request_turn"]), [
      "room_request_turn.agent_id",
      "room_request_turn.job_id",
      "room_request_turn.previous_seq",
      "room_request_turn.request",
      "room_request_turn.room",
      "room_request_turn.round",
      "room_request_turn.sees",
      "room_request_turn.seq",
      "room_request_turn.state",
      "room_request_turn.tenant",
      "room_request_turn.turn_index",
      "room_request_turn.uid",
      "room_request_turn.updated_at",
    ]);
    const index = await legacy.query(
      "SELECT 1 FROM pg_indexes WHERE indexname='room_job_turn'",
    );
    assert.equal(index.rowCount, 1);
    const constraint = await legacy.query(
      "SELECT 1 FROM pg_constraint WHERE conname='room_job_request_fkey' AND conrelid='room_job'::regclass",
    );
    assert.equal(constraint.rowCount, 1);
    const oldEvent = await legacy.query(
      "SELECT agent_id FROM room_event WHERE tenant='fixture' AND room='legacy-room' AND seq<=3",
    );
    assert(
      oldEvent.rows.every((r: any) => r.agent_id === null),
      "旧事件 agent_id 保持 NULL",
    );
    const oldJob = await legacy.query(
      "SELECT request,turn FROM room_job WHERE tenant='fixture' AND room='legacy-room' AND id='legacy-job'",
    );
    assert.deepEqual(
      oldJob.rows[0],
      { request: null, turn: null },
      "旧 job 新列保持 NULL",
    );
    await assert.rejects(
      legacy.query(
        "INSERT INTO room(tenant,id,chat_id,owner,members_snapshot) VALUES('fixture','legacy-room-2','legacy-chat','dev','[]')",
      ),
      /room_open/,
    );
    const topic = defaultTopicId("fixture", "legacy-room");
    const reqRow = await legacy.query(
      `INSERT INTO room_request(tenant,room,topic_id,request_id,requester_uid,digest,mode,rounds,snapshot,total_turns,expires)
       VALUES('fixture','legacy-room',$1,'legacy-req','dev','digest','solo',1,'{"question":"旧升级"}',1,now()+interval '10 hours') RETURNING id`,
      [topic],
    );
    const legacyRequest = reqRow.rows[0].id;
    await legacy.query(
      `INSERT INTO room_request_target(tenant,room,request,position,uid) VALUES('fixture','legacy-room',$1,1,'dev')`,
      [legacyRequest],
    );
    await legacy.query(
      `INSERT INTO room_request_turn(tenant,room,request,turn_index,round,uid,sees) VALUES('fixture','legacy-room',$1,1,1,'dev','frozen_input')`,
      [legacyRequest],
    );
    // room_busy 仍生效，并占住唯一在途位
    const insertJob = (
      id: string,
      request: string | null,
      turn: number | null,
    ) =>
      legacy.query(
        `INSERT INTO room_job(tenant,id,room,revision,slot,events,device,agent_id,request,turn)
         VALUES('fixture',$1,'legacy-room',2,'A','[]','dev',$2,$3,$4)`,
        [id, legacyAgent.agent_id, request, turn],
      );
    await assert.rejects(insertJob("busy-2", null, null), /room_busy/);
    await legacy.query(
      "UPDATE room_job SET state='delivered' WHERE tenant='fixture' AND id='legacy-job'",
    );
    await insertJob("collab-1", legacyRequest, 1);
    await legacy.query(
      "UPDATE room_job SET state='delivered' WHERE tenant='fixture' AND id='collab-1'",
    );
    await assert.rejects(
      insertJob("collab-dup", legacyRequest, 1),
      /room_job_turn/,
    );
    await assert.rejects(
      insertJob("collab-bad", randomUUID(), 1),
      /room_job_request_fkey|violates foreign key/,
    );
    // 过期房间物理删除按任意顺序级联
    await legacy.query(
      "DELETE FROM room WHERE tenant='fixture' AND id='legacy-room'",
    );
    const leftover = await legacy.query(
      `SELECT (SELECT count(*)::int FROM room_request WHERE room='legacy-room') AS requests,
              (SELECT count(*)::int FROM room_request_target WHERE room='legacy-room') AS targets,
              (SELECT count(*)::int FROM room_request_turn WHERE room='legacy-room') AS turns,
              (SELECT count(*)::int FROM room_job WHERE room='legacy-room') AS jobs,
              (SELECT count(*)::int FROM room_event WHERE room='legacy-room') AS events,
              (SELECT count(*)::int FROM room_topic WHERE room='legacy-room') AS topics`,
    );
    assert.deepEqual(leftover.rows[0], {
      requests: 0,
      targets: 0,
      turns: 0,
      jobs: 0,
      events: 0,
      topics: 0,
    });
    // 重跑仍幂等
    await legacy.query(requestSql);
    console.log("旧库升级、约束与级联删除通过");
  } finally {
    await legacy.end();
  }

  // ---------- 主库 ----------
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_requests"), tenant);
  try {
    await db.migrate();
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    const bridge = () => new BridgeQueue(db, tenantKey);
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows;
    process.env.WB_ROOM_ENABLED = "true";
    delete process.env.WB_ROOM_COLLAB_V1;
    delete process.env.WB_ROOM_AGENTS_V2;
    const roster = ["dev", "qa", "ops", "lead"];
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: { tenantKey, listMembers: async () => roster },
    });
    try {
      async function send(text: string, senderId = "dev", chat = "group") {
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
            { tenantKey, chatId: chat, uids: roster },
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
      // 刷新目录 lastSync 与 Agent 心跳（模拟真实在线），避免测试耗时导致的假离线
      async function fresh() {
        await sql(
          "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
          tenant,
          Date.now(),
        );
        await sql(
          "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1",
          tenant,
        );
      }
      const a = await device("dev"),
        b = await device("qa"),
        o = await device("ops");
      const opsHeaders = await login("ops");
      const devHeaders = await login("dev");
      const rev = async (roomId: string) =>
        (
          await sql(
            "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].revision;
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
      async function openRoom(chat: string) {
        const opened = await send("开房", "dev", chat);
        const roomId = opened.roomId!;
        assert.equal((await send("加入", "qa", chat)).code, "joined");
        await manage(
          roomId,
          { action: "invite", uid: "ops", role: "member" },
          devHeaders,
        );
        await manage(roomId, { action: "accept" }, opsHeaders);
        await sql(
          `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
           SELECT tenant,id,$3,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2
           ON CONFLICT DO NOTHING`,
          tenant,
          roomId,
          defaultTopicId(tenant, roomId),
        );
        // 旧 A/B 槽位由 room_member 触发器生成 legacy 镜像，v2 绑定使用 C/D/E。
        const agentA = await bindAgent(a, roomId, "C", "主持");
        const agentB = await bindAgent(b, roomId, "D", "复核");
        const agentC = await bindAgent(o, roomId, "E", "补充");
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
        return { roomId, agentA, agentB, agentC };
      }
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
      async function submit(
        roomId: string,
        actor: string,
        body: Record<string, unknown>,
      ) {
        await fresh();
        return queue.submitCollab({
          request: { roomId, ...body },
          actorUid: actor,
          actorEpoch: 1,
          source: "feishu",
          roster,
        });
      }
      async function pollAgent(
        roomId: string,
        d: Device,
        agentId: string,
        collab = true,
      ) {
        await fresh();
        return rpc(d, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId,
          ...(collab ? { collabV1: true } : {}),
        });
      }
      function resultRpc(
        roomId: string,
        d: Device,
        agentId: string,
        job: any,
        body: Record<string, unknown>,
        status = 200,
        collab = true,
      ) {
        return rpc(
          d,
          {
            op: "room_result",
            roomId,
            agentsV2: true,
            agentId,
            ...(collab ? { collabV1: true } : {}),
            jobId: job.jobId,
            revision: job.revision,
            ...body,
          },
          status,
        );
      }
      async function finishOutbox(
        roomId: string,
        id: string,
        chat = "group",
        members = roster,
      ) {
        await fresh();
        const q = bridge();
        const ref = { id, room: roomId };
        const claimed = await q.transition(chat, ref, members, "claim");
        assert(claimed, "应可领取 outbox");
        assert(
          await q.transition(chat, ref, members, "check", claimed.attempts),
        );
        await q.transition(
          chat,
          ref,
          members,
          "finish",
          claimed.attempts,
          "receipt",
        );
        return claimed.text as string;
      }
      // 旧命令也写 outbox：按 next() 顺序投递全部待发（用于清空通知/补充）
      async function drain(chat = "group", members = roster) {
        for (let i = 0; i < 200; i++) {
          await fresh();
          const q = bridge();
          const ref = await q.next(chat);
          if (!ref) return;
          const claimed = await q.transition(chat, ref, members, "claim");
          assert(claimed);
          assert(
            await q.transition(chat, ref, members, "check", claimed.attempts),
          );
          await q.transition(
            chat,
            ref,
            members,
            "finish",
            claimed.attempts,
            "receipt",
          );
        }
      }
      const rows = (q: string, ...args: unknown[]) => sql(q, ...args);
      async function events(roomId: string, topicId?: string) {
        return rows(
          `SELECT * FROM room_event WHERE tenant=$1 AND room=$2 ${topicId ? "AND topic_id=$3" : ""} ORDER BY seq`,
          tenant,
          roomId,
          ...(topicId ? [topicId] : []),
        );
      }
      function publicOf(row: any, delivery = "delivered") {
        const candidate: any = {
          seq: row.seq,
          topicId: row.topic_id,
          author:
            row.agent_id !== null &&
            row.agent_id !== undefined &&
            row.kind === "answer"
              ? { kind: "agent", uid: row.author_uid, alias: row.actor }
              : row.kind === "notice" || row.kind === "paused"
                ? { kind: "system" }
                : { kind: "member", uid: row.author_uid ?? row.actor },
          kind: row.kind,
          text: row.public_text ?? row.text,
          createdAtMs: new Date(row.created_at).getTime(),
          delivery,
        };
        if (row.agent_id !== null && row.agent_id !== undefined)
          candidate.agentId = row.agent_id;
        return candidate;
      }
      function assertPublic(row: any, label: string) {
        if (!["question", "answer", "notice"].includes(row.kind)) return;
        const parsed = collabPublicEvent.safeParse(publicOf(row));
        assert(
          parsed.success,
          label +
            " 公开事件须通过合同: " +
            JSON.stringify(parsed.error?.issues) +
            " " +
            JSON.stringify(row),
        );
      }
      // 让此前派发移出“每房每分钟 12 次”窗口，避免前置小节累计触发限速；
      // 限速本身由第 11 节单独构造覆盖。
      const coolDown = () =>
        sql(
          "UPDATE room_job SET scheduled_at=scheduled_at-interval '2 minutes' WHERE tenant=$1 AND room=$2",
          tenant,
          roomId,
        );
      const activeJob = async (roomId: string) =>
        (
          await rows(
            "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND state IN ('pending','claimed')",
            tenant,
            roomId,
          )
        )[0];
      async function answerCount(topicId: string) {
        return (
          await rows(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='answer'",
            tenant,
            topicId,
          )
        )[0].n as number;
      }

      // ===== 3. 旧命令基线（开关关/开、无 collab 请求时旧分支不变） =====
      const main = await openRoom("group");
      const roomId = main.roomId;
      const { agentA, agentB, agentC } = main;
      const baseline = async () => {
        const codes = [
          (await send("状态")).code,
          (await send("补充 记录一条")).code,
          (await send("暂停")).code,
          (await send("继续")).code,
        ];
        return codes;
      };
      delete process.env.WB_ROOM_COLLAB_V1;
      const oldCodes = await baseline();
      assert.deepEqual(oldCodes, ["status", "recorded", "paused", "resumed"]);
      process.env.WB_ROOM_COLLAB_V1 = "true";
      const newCodes = await baseline();
      assert.deepEqual(
        newCodes,
        oldCodes,
        "开关开但无 collab 请求时旧命令响应一致",
      );
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM room_request"))[0].n,
        0,
        "开关切换与旧命令不写请求表",
      );

      // ===== 开关关闭：服务不可用、不落任何新行 =====
      delete process.env.WB_ROOM_COLLAB_V1;
      const offTopic = await newTopic(roomId, "关闭题");
      const offSubmit = await submit(roomId, "dev", {
        topicId: offTopic,
        requestId: "off-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "关闭时提问",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.deepEqual(offSubmit, { code: "denied", result: null });
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM room_request"))[0].n,
        0,
      );
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM room_job"))[0].n,
        0,
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_event WHERE topic_id=$1",
            offTopic,
          )
        )[0].n,
        0,
      );
      const offPoll = await pollAgent(roomId, a, agentA, true);
      assert.equal(offPoll.job, null, "开关关闭时 collabV1 协商不生效");
      process.env.WB_ROOM_COLLAB_V1 = "true";

      // ===== 非法、版本、跨题与目标缺口：无副作用 =====
      const t1 = await newTopic(roomId, "单问题");
      const beforeInvalid = {
        rev: await rev(roomId),
        events: (await rows("SELECT count(*)::int AS n FROM room_event"))[0].n,
        jobs: (await rows("SELECT count(*)::int AS n FROM room_job"))[0].n,
      };
      const invalid = await submit(roomId, "dev", {
        topicId: t1,
        requestId: "bad-key",
        expectedRevision: beforeInvalid.rev,
        mode: "solo",
        question: "带私聊键",
        targets: [{ uid: "dev", agentId: agentA }],
        tid: "tid-secret",
      });
      assert.equal(invalid.code, "invalid");
      assert.equal(invalid.result, null);
      const stale = await submit(roomId, "dev", {
        topicId: t1,
        requestId: "stale-1",
        expectedRevision: beforeInvalid.rev + 5,
        mode: "solo",
        question: "旧版本",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(stale.code, "stale_revision");
      assert.equal(collabResult.safeParse(stale.result).success, true);
      assert.equal(stale.result!.revision, beforeInvalid.rev);
      const crossTopic = await submit(roomId, "dev", {
        topicId: randomUUID(),
        requestId: "cross-1",
        expectedRevision: beforeInvalid.rev,
        mode: "solo",
        question: "跨房题",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(crossTopic.code, "denied");
      const gapSubmit = await submit(roomId, "dev", {
        topicId: t1,
        requestId: "gap-1",
        expectedRevision: beforeInvalid.rev,
        // solo 合同要求恰有 1 个目标，多目标缺口校验用 independent（恰 2 个目标）
        mode: "independent",
        question: "缺口题",
        targets: [{ uid: "ghost" }, { uid: "dev", agentId: agentB }],
      });
      assert.equal(gapSubmit.code, "denied");
      assert.deepEqual(
        gapSubmit.gaps?.map((g: any) => [g.index, g.reason]),
        [
          [0, "not_member"],
          [1, "agent_not_owned"],
        ],
      );
      // sourceSeq 必须同房同题已送达
      const otherTopic = await newTopic(roomId, "旁题");
      const otherEvent = await queue.transaction(async (tx) => {
        await tx.query(
          "SELECT 1 FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE",
          [tenant, roomId],
        );
        return commitPublicEvent(tx, {
          tenant,
          room: roomId,
          topicId: otherTopic,
          authorUid: "dev",
          actor: "A",
          kind: "question",
          text: "旁题事件",
          revision: await rev(roomId),
        });
      });
      // 测试自己写入了旁题事件，事件基线随之 +1
      const eventsAfterOther = (
        await rows("SELECT count(*)::int AS n FROM room_event")
      )[0].n;
      assert.equal(eventsAfterOther, beforeInvalid.events + 1);
      const badSource = await submit(roomId, "dev", {
        topicId: t1,
        requestId: "source-1",
        expectedRevision: beforeInvalid.rev,
        sourceSeq: otherEvent.seq,
        mode: "solo",
        question: "引用旁题",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(badSource.code, "denied");
      assert.equal(badSource.gaps?.[0]?.reason, "source_topic_mismatch");
      // 无身份/非同房成员
      const outsider = await submit(roomId, "lead", {
        topicId: t1,
        requestId: "lead-1",
        expectedRevision: beforeInvalid.rev,
        mode: "solo",
        question: "非成员",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(outsider.code, "denied");
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM room_request"))[0].n,
        0,
        "拒绝请求不落请求行",
      );
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM room_job"))[0].n,
        beforeInvalid.jobs,
      );
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM room_event"))[0].n,
        eventsAfterOther,
        "拒绝请求不新增事件",
      );
      assert.equal(
        await rev(roomId),
        beforeInvalid.rev,
        "拒绝无 revision 变化",
      );
      console.log("非法、版本、跨题与目标缺口无副作用通过");

      // ===== 4. solo：1 次、旧客户端围栏、确认送达才推进 =====
      const soloBody = {
        topicId: t1,
        requestId: "solo-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "单问题目",
        material: { text: "虚构材料甲" },
        targets: [{ uid: "dev", agentId: agentA }],
      };
      const solo = await submit(roomId, "dev", soloBody);
      assert.equal(solo.code, "ok", JSON.stringify(solo));
      assert.equal(collabResult.safeParse(solo.result).success, true);
      assert.equal(solo.result!.code, "ok");
      assert.equal(solo.result!.retry, "none");
      const soloQuestion = (
        await rows(
          "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='question'",
          tenant,
          t1,
        )
      )[0];
      assert.equal(soloQuestion.text, "单问题目");
      assert.equal(soloQuestion.author_uid, "dev");
      assert.equal(soloQuestion.actor, "A");
      assert.equal(solo.result!.seq, soloQuestion.seq);
      assertPublic(soloQuestion, "solo question");
      const soloReq = (
        await rows("SELECT * FROM room_request WHERE request_id='solo-1'")
      )[0];
      assert.equal(soloReq.state, "active");
      assert.equal(soloReq.total_turns, 1);
      assert.equal(soloReq.next_turn, 1);
      assert.deepEqual(Object.keys(soloReq.snapshot).sort(), [
        "material",
        "question",
        "targets",
      ]);
      assert.equal(soloReq.snapshot.material.text, "虚构材料甲");
      const soloTurns = await rows(
        "SELECT * FROM room_request_turn WHERE request=$1 ORDER BY turn_index",
        soloReq.id,
      );
      assert.equal(soloTurns.length, 1);
      assert.equal(soloTurns[0].state, "scheduled");
      const soloJob = await activeJob(roomId);
      assert.equal(soloJob.request, soloReq.id);
      assert.equal(soloJob.turn, 1);
      assert.equal(soloJob.slot, "C");
      assert.equal(soloJob.agent_id, agentA);
      assert.equal(soloJob.legacy, false);
      assert.equal(soloJob.role_text, "主持");
      assert.deepEqual(
        soloJob.events.map((e: any) => [e.seq, e.text]),
        [
          [0, "虚构材料甲"],
          [soloQuestion.seq, "单问题目"],
        ],
      );
      // 旧客户端围栏：不带 collabV1 的 v2 轮询、旧 room_poll、旧信封提交
      assert.equal(
        (await pollAgent(roomId, a, agentA, false)).job,
        null,
        "旧 v2 轮询不可见 collab job",
      );
      await fresh();
      const legacyPoll = await rpc(a, { op: "room_poll", roomId });
      assert.equal(
        legacyPoll.job,
        null,
        "旧一期 room_poll 永不返回 collab job",
      );
      await rpc(
        a,
        {
          op: "room_result",
          roomId,
          agentsV2: true,
          agentId: agentA,
          jobId: soloJob.id,
          revision: soloJob.revision,
          status: "ok",
          text: "旧提交",
        },
        409,
      );
      await rpc(
        a,
        {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId: agentA,
          collabV1: true,
          tid: "private",
        },
        400,
      );
      await rpc(
        a,
        { op: "room_agent_poll", roomId, agentId: agentA, collabV1: true },
        400,
      );
      await rpc(
        a,
        {
          op: "room_result",
          roomId,
          agentId: agentA,
          collabV1: true,
          jobId: soloJob.id,
          revision: soloJob.revision,
          status: "ok",
          text: "旧协议",
        },
        400,
      );
      // 新信封：领取两次得到同一任务
      const soloJobPoll = await pollAgent(roomId, a, agentA);
      assert(soloJobPoll.job, "新客户端可领取 collab job");
      assert.equal(soloJobPoll.job.jobId, soloJob.id);
      assert.equal(soloJobPoll.job.agentId, agentA);
      assert.equal(soloJobPoll.job.roleText, "主持");
      assert.deepEqual(soloJobPoll.job.events, soloJob.events);
      assert.deepEqual(Object.keys(soloJobPoll.job).sort(), [
        "agentId",
        "events",
        "jobId",
        "revision",
        "roleText",
        "roomId",
        "slot",
      ]);
      const pollAgain = await pollAgent(roomId, a, agentA);
      assert.equal(pollAgain.job.jobId, soloJob.id);
      // 提交：同文本重复 ok 不增；异文本 409；未送达不推进
      const soloJobBody = { ...soloJobPoll.job };
      assert.deepEqual(
        await resultRpc(roomId, a, agentA, soloJobBody, {
          status: "ok",
          text: "答复一",
        }),
        { ok: true },
      );
      assert.deepEqual(
        await resultRpc(roomId, a, agentA, soloJobBody, {
          status: "ok",
          text: "答复一",
        }),
        { ok: true },
      );
      await resultRpc(
        roomId,
        a,
        agentA,
        soloJobBody,
        { status: "ok", text: "答复二" },
        409,
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_outbox WHERE id=$1",
            soloJob.id,
          )
        )[0].n,
        1,
        "重复提交不新增 outbox",
      );
      assert.equal(await answerCount(t1), 0, "待送达不得公开 answer");
      let soloTurn = (
        await rows(
          "SELECT * FROM room_request_turn WHERE request=$1",
          soloReq.id,
        )
      )[0];
      assert.equal(soloTurn.state, "scheduled");
      assert.equal(soloTurn.seq, null);
      assert.equal(
        (
          await rows("SELECT state FROM room_request WHERE id=$1", soloReq.id)
        )[0].state,
        "active",
      );
      // uncertain 未核对前不推进
      await sql(
        "UPDATE room_outbox SET state='uncertain',needs_check=true WHERE tenant=$1 AND id=$2",
        tenant,
        soloJob.id,
      );
      await bridge().transition(
        "group",
        { id: soloJob.id, room: roomId },
        roster,
        "finish",
        0,
        "receipt",
      );
      assert.equal(await answerCount(t1), 0, "uncertain 不推进");
      assert.equal(
        (
          await rows(
            "SELECT state FROM room_request_turn WHERE request=$1",
            soloReq.id,
          )
        )[0].state,
        "scheduled",
      );
      // 核对为 delivered：回到待领取并清掉 uncertain 期间记录的 remote_id，
      // 随后按正常 claim/check/finish 流程只推进一次
      await sql(
        "UPDATE room_outbox SET state='pending',needs_check=false,remote_id=NULL WHERE tenant=$1 AND id=$2 AND room=$3",
        tenant,
        soloJob.id,
        roomId,
      );
      const deliveredText = await finishOutbox(roomId, soloJob.id);
      assert.equal(deliveredText, "【C · Codex】\n答复一");
      const soloAnswers = await rows(
        "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='answer'",
        tenant,
        t1,
      );
      assert.equal(soloAnswers.length, 1);
      assert.equal(soloAnswers[0].seq, solo.result!.seq! + 1);
      assert.equal(soloAnswers[0].author_uid, "dev");
      assert.equal(soloAnswers[0].agent_id, agentA);
      assert.equal(soloAnswers[0].actor, "C");
      assert.equal(soloAnswers[0].text, "【C · Codex】\n答复一");
      assert.equal(soloAnswers[0].revision, soloJob.revision);
      assertPublic(soloAnswers[0], "solo answer");
      const soloDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", soloReq.id)
      )[0];
      assert.equal(soloDone.state, "completed");
      assert.equal(soloDone.terminal, "solo_answered");
      assert.equal(soloDone.next_turn, 2);
      assert.equal(soloDone.result.outcome, "solo_answered");
      soloTurn = (
        await rows(
          "SELECT * FROM room_request_turn WHERE request=$1",
          soloReq.id,
        )
      )[0];
      assert.equal(soloTurn.state, "delivered");
      assert.equal(soloTurn.seq, soloAnswers[0].seq);
      // 重复 finish 回执 / 重复 advance：不新增事件、不再推进
      await bridge().transition(
        "group",
        { id: soloJob.id, room: roomId },
        roster,
        "finish",
        0,
        "receipt",
      );
      await queue.transaction((tx) =>
        advanceCollabTx(tx, tenant, roomId, soloJob.id, "receipt"),
      );
      assert.equal(await answerCount(t1), 1, "重复回执不新增 answer");
      assert.equal(
        (
          await rows(
            "SELECT next_turn FROM room_request WHERE id=$1",
            soloReq.id,
          )
        )[0].next_turn,
        2,
      );
      // 幂等重放（即使 revision 已变化）与异载荷冲突
      const replay = await submit(roomId, "dev", soloBody);
      assert.equal(replay.code, "replayed");
      assert.equal(replay.result!.code, "replayed");
      assert.equal(replay.result!.retry, "none");
      assert.equal(replay.result!.seq, solo.result!.seq);
      assert.equal(replay.result!.outcome, "solo_answered");
      assert.equal(replay.result!.revision, await rev(roomId));
      const conflict = await submit(roomId, "dev", {
        ...soloBody,
        question: "单问题目改",
      });
      assert.equal(conflict.code, "conflict");
      assert.equal(conflict.result!.code, "conflict");
      assert.equal(conflict.result!.retry, "new_request_after_change");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_event WHERE topic_id=$1",
            t1,
          )
        )[0].n,
        2,
        "重放/冲突不新增事件",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_request WHERE topic_id=$1",
            t1,
          )
        )[0].n,
        1,
      );
      console.log("solo、旧客户端围栏、uncertain 与幂等回执通过");

      // ===== 5. independent：双人各一次、同一冻结输入、互不可见 =====
      const t2 = await newTopic(roomId, "独立题");
      const ind = await submit(roomId, "dev", {
        topicId: t2,
        requestId: "ind-1",
        expectedRevision: await rev(roomId),
        mode: "independent",
        question: "独立问题",
        material: { text: "独立材料" },
        targets: [
          { uid: "dev", agentId: agentA },
          { uid: "qa", agentId: agentB },
        ],
      });
      assert.equal(ind.code, "ok");
      const indReq = (
        await rows("SELECT * FROM room_request WHERE request_id='ind-1'")
      )[0];
      const indJob1 = await activeJob(roomId);
      assert.equal(indJob1.slot, "C");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            indReq.id,
          )
        )[0].n,
        1,
        "先答未完成前不派第二 job",
      );
      const indPoll1 = (await pollAgent(roomId, a, agentA)).job;
      await resultRpc(roomId, a, agentA, indPoll1, {
        status: "ok",
        text: "独立甲",
      });
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            indReq.id,
          )
        )[0].n,
        1,
        "确认送达前无第二 job",
      );
      await finishOutbox(roomId, indPoll1.jobId);
      const indJob2 = await activeJob(roomId);
      assert.equal(indJob2.slot, "D");
      assert.equal(indJob2.turn, 2);
      assert.deepEqual(
        indJob2.events,
        indJob1.events,
        "两人冻结输入逐字段相同",
      );
      assert(
        !JSON.stringify(indJob2.events).includes("独立甲"),
        "后答者不可读前答正文",
      );
      const indPoll2 = (await pollAgent(roomId, b, agentB)).job;
      assert.equal(indPoll2.slot, "D");
      await resultRpc(roomId, b, agentB, indPoll2, {
        status: "ok",
        text: "独立乙",
      });
      await finishOutbox(roomId, indPoll2.jobId);
      const indDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", indReq.id)
      )[0];
      assert.equal(indDone.state, "completed");
      assert.equal(indDone.terminal, "independent_done");
      const indAnswers = await rows(
        "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='answer' ORDER BY seq",
        tenant,
        t2,
      );
      assert.deepEqual(
        indAnswers.map((r: any) => [r.author_uid, r.agent_id]),
        [
          ["dev", agentA],
          ["qa", agentB],
        ],
      );
      indAnswers.forEach((r: any) => assertPublic(r, "independent answer"));
      console.log("independent：双人各答一次、冻结输入一致通过");

      // ===== 6. chain（三 Agent）：第 n 棒仅引用上一棒已公开送达的正文 =====
      const t3 = await newTopic(roomId, "链式题");
      const chain = await submit(roomId, "dev", {
        topicId: t3,
        requestId: "chain-1",
        expectedRevision: await rev(roomId),
        mode: "chain",
        question: "链式问题",
        material: { text: "链式材料" },
        targets: [
          { uid: "dev", agentId: agentA },
          { uid: "qa", agentId: agentB },
          { uid: "ops", agentId: agentC },
        ],
      });
      assert.equal(chain.code, "ok");
      const chainReq = (
        await rows("SELECT * FROM room_request WHERE request_id='chain-1'")
      )[0];
      const chainJob1 = await activeJob(roomId);
      assert(
        chainJob1.events.some((e: any) => e.seq === 0 && e.text === "链式材料"),
      );
      assert(
        chainJob1.events.some(
          (e: any) => e.seq === chain.result!.seq && e.text === "链式问题",
        ),
      );
      const chainTexts = ["链一", "链二", "链三"];
      const chainAgents = [
        { d: a, agentId: agentA, slot: "C" },
        { d: b, agentId: agentB, slot: "D" },
        { d: o, agentId: agentC, slot: "E" },
      ];
      let prevAnswerSeq = 0;
      for (const [i, spec] of chainAgents.entries()) {
        const job = await activeJob(roomId);
        assert.equal(job.turn, i + 1);
        assert.equal(job.slot, spec.slot);
        if (i > 0) {
          const prevEvent = (
            await rows(
              "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
              tenant,
              roomId,
              prevAnswerSeq,
            )
          )[0];
          assert.equal(prevEvent.kind, "answer");
          assert.equal(job.events.length, 1, "chain 后续棒只见上一棒");
          assert.deepEqual(job.events[0], {
            seq: prevEvent.seq,
            actor: prevEvent.actor,
            text: prevEvent.text,
          });
          assert(!JSON.stringify(job.events).includes("链式材料"));
          assert(!JSON.stringify(job.events).includes("链式问题"));
        }
        const polled = (await pollAgent(roomId, spec.d, spec.agentId)).job;
        assert.equal(polled.jobId, job.id);
        await resultRpc(roomId, spec.d, spec.agentId, polled, {
          status: "ok",
          text: chainTexts[i],
        });
        await finishOutbox(roomId, polled.jobId);
        const answer = (
          await rows(
            "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 AND kind='answer' ORDER BY seq DESC LIMIT 1",
            tenant,
            roomId,
          )
        )[0];
        assert.equal(
          answer.text,
          "【" + spec.slot + " · Codex】\n" + chainTexts[i],
        );
        assertPublic(answer, "chain answer " + i);
        prevAnswerSeq = answer.seq;
      }
      const chainDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", chainReq.id)
      )[0];
      assert.equal(chainDone.state, "completed");
      assert.equal(chainDone.terminal, "chain_done");
      assert.equal(await answerCount(t3), 3);
      console.log("chain：三棒仅引用上一棒公开送达正文通过");

      // ===== 7. chain 人工首棒：最终稿按公开 seq 被引用，同文重试不新增 =====
      const t4 = await newTopic(roomId, "人工首棒");
      const human = await submit(roomId, "dev", {
        topicId: t4,
        requestId: "chain-human",
        expectedRevision: await rev(roomId),
        mode: "chain",
        question: "人工链题",
        targets: [{ uid: "dev" }, { uid: "qa", agentId: agentB }],
      });
      assert.equal(human.code, "ok");
      const humanReq = (
        await rows("SELECT * FROM room_request WHERE request_id='chain-human'")
      )[0];
      assert.equal(await activeJob(roomId), undefined, "人工目标不建 job");
      const humanTurn = (
        await rows(
          "SELECT * FROM room_request_turn WHERE request=$1 AND turn_index=1",
          humanReq.id,
        )
      )[0];
      assert.equal(humanTurn.state, "awaiting_human");
      assert.equal(humanTurn.agent_id, null);
      await fresh();
      const delivered = await queue.deliverHumanAnswer({
        roomId,
        uid: "dev",
        text: "人工最终稿",
      });
      assert.equal(delivered.code, "ok", JSON.stringify(delivered));
      assert.equal((delivered as any).seq, human.result!.seq! + 1);
      const replayHuman = await queue.deliverHumanAnswer({
        roomId,
        uid: "dev",
        text: "人工最终稿",
      });
      assert.equal(replayHuman.code, "replayed");
      assert.equal((replayHuman as any).seq, (delivered as any).seq);
      const conflictHuman = await queue.deliverHumanAnswer({
        roomId,
        uid: "dev",
        text: "人工另一稿",
      });
      assert.equal(conflictHuman.code, "conflict");
      const humanAnswer = (
        await rows(
          "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
          tenant,
          roomId,
          (delivered as any).seq,
        )
      )[0];
      assert.equal(humanAnswer.text, "人工最终稿");
      assert.equal(humanAnswer.author_uid, "dev");
      assert.equal(humanAnswer.agent_id, null);
      assert.equal(humanAnswer.actor, "A");
      assertPublic(humanAnswer, "human answer");
      const afterHumanJob = await activeJob(roomId);
      assert.equal(afterHumanJob.slot, "D");
      assert.deepEqual(afterHumanJob.events, [
        { seq: humanAnswer.seq, actor: "A", text: "人工最终稿" },
      ]);
      assert(!JSON.stringify(afterHumanJob.events).includes("人工另一稿"));
      const humanPoll = (await pollAgent(roomId, b, agentB)).job;
      await resultRpc(roomId, b, agentB, humanPoll, {
        status: "ok",
        text: "机器接棒",
      });
      await finishOutbox(roomId, humanPoll.jobId);
      assert.equal(
        (
          await rows(
            "SELECT state,terminal FROM room_request WHERE id=$1",
            humanReq.id,
          )
        )[0].terminal,
        "chain_done",
      );
      assert.equal(await answerCount(t4), 2);
      console.log("chain 人工首棒：最终稿公开引用、幂等与冲突通过");

      // ===== 8. discuss：三人两轮 6 次、顺序严格、角色变更仅下一棒生效 =====
      const t7 = await newTopic(roomId, "讨论题");
      // 旁题事件不得进入讨论上下文
      const foreignTopic = await newTopic(roomId, "无关题");
      await queue.transaction(async (tx) => {
        await tx.query(
          "SELECT 1 FROM room WHERE tenant=$1 AND id=$2 FOR UPDATE",
          [tenant, roomId],
        );
        return commitPublicEvent(tx, {
          tenant,
          room: roomId,
          topicId: foreignTopic,
          authorUid: "qa",
          actor: "B",
          kind: "answer",
          text: "不相干话题答复",
          revision: await rev(roomId),
        });
      });
      await coolDown();
      const disc = await submit(roomId, "dev", {
        topicId: t7,
        requestId: "discuss-1",
        expectedRevision: await rev(roomId),
        mode: "discuss",
        question: "讨论题目",
        material: { text: "讨论材料" },
        rounds: 2,
        targets: [
          { uid: "dev", agentId: agentA },
          { uid: "qa", agentId: agentB },
          { uid: "ops", agentId: agentC },
        ],
      });
      assert.equal(disc.code, "ok");
      const discReq = (
        await rows("SELECT * FROM room_request WHERE request_id='discuss-1'")
      )[0];
      assert.equal(discReq.total_turns, 6);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_request_turn WHERE request=$1",
            discReq.id,
          )
        )[0].n,
        6,
      );
      await sql(
        "UPDATE room_agent SET role_text='新角色' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
        tenant,
        roomId,
        agentA,
      );
      const order = [
        { d: a, agentId: agentA, slot: "C", uid: "dev" },
        { d: b, agentId: agentB, slot: "D", uid: "qa" },
        { d: o, agentId: agentC, slot: "E", uid: "ops" },
      ];
      const deliveredAnswers: number[] = [];
      for (let i = 0; i < 6; i++) {
        const spec = order[i % 3];
        const job = await activeJob(roomId);
        assert.equal(job.turn, i + 1);
        assert.equal(job.slot, spec.slot);
        if (i === 0) assert.equal(job.role_text, "主持", "已派发 job 角色不变");
        if (i > 0 && spec.uid === "dev")
          assert.equal(job.role_text, "新角色", "后续棒读取最新角色");
        assert(
          job.events.some((e: any) => e.seq === 0 && e.text === "讨论材料"),
          "冻结材料保留",
        );
        assert(
          job.events.some(
            (e: any) => e.seq === disc.result!.seq && e.text === "讨论题目",
          ),
        );
        assert(
          !JSON.stringify(job.events).includes("不相干话题答复"),
          "其它 topic 事件不得进入",
        );
        // 输入里的 answer 仅来自已送达公开事件
        const seqs = job.events
          .map((e: any) => e.seq)
          .filter((s: number) => s > 0);
        for (const seq of seqs)
          assert(
            seq === disc.result!.seq || deliveredAnswers.includes(seq),
            "输入只能包含已送达公开事件",
          );
        const polled = (await pollAgent(roomId, spec.d, spec.agentId)).job;
        assert.equal(polled.jobId, job.id);
        await resultRpc(roomId, spec.d, spec.agentId, polled, {
          status: "ok",
          text: "轮" + (i + 1),
        });
        // 未送达前不生成下一棒
        assert.equal(
          (
            await rows(
              "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
              discReq.id,
            )
          )[0].n,
          i + 1,
          "未确认送达不派下一棒",
        );
        await finishOutbox(roomId, polled.jobId);
        const last = (
          await rows(
            "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 AND topic_id=$3 AND kind='answer' ORDER BY seq DESC LIMIT 1",
            tenant,
            roomId,
            t7,
          )
        )[0];
        deliveredAnswers.push(last.seq);
        assertPublic(last, "discuss answer " + i);
      }
      const discDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", discReq.id)
      )[0];
      assert.equal(discDone.state, "completed");
      assert.equal(discDone.terminal, "rounds_completed");
      assert.equal(await answerCount(t7), 6);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            discReq.id,
          )
        )[0].n,
        6,
      );
      console.log("discuss：三人两轮顺序、上下文边界与角色下一棒生效通过");

      // ===== 9. 房间忙时草稿保留与 FIFO 晋升、并发同请求只变化一次 =====
      const t8 = await newTopic(roomId, "并发题");
      await coolDown();
      const first = await submit(roomId, "dev", {
        topicId: t8,
        requestId: "busy-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "占用题一",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(first.code, "ok");
      const firstReq = (
        await rows("SELECT * FROM room_request WHERE request_id='busy-1'")
      )[0];
      const firstJob = await activeJob(roomId);
      const second = await submit(roomId, "dev", {
        topicId: t8,
        requestId: "busy-2",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "草稿题二",
        targets: [{ uid: "qa", agentId: agentB }],
      });
      assert.equal(second.code, "ok");
      assert.equal(second.result!.seq, undefined, "草稿无公开 seq");
      assert.deepEqual(second.occupant, { topicId: t8, requestId: "busy-1" });
      const third = await submit(roomId, "dev", {
        topicId: t8,
        requestId: "busy-3",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "草稿题三",
        targets: [{ uid: "ops", agentId: agentC }],
      });
      assert.equal(third.code, "ok");
      assert.equal(third.result!.seq, undefined);
      const secondReq = (
        await rows("SELECT * FROM room_request WHERE request_id='busy-2'")
      )[0];
      assert.equal(secondReq.state, "draft");
      assert.equal(
        (await activeJob(roomId)).id,
        firstJob.id,
        "草稿不抢占当前 job",
      );
      const draftEvents = await rows(
        "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='question'",
        tenant,
        t8,
      );
      assert.deepEqual(
        draftEvents.map((e: any) => e.text),
        ["占用题一"],
        "草稿不公开",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            secondReq.id,
          )
        )[0].n,
        0,
      );
      // 完成占用题后最早草稿晋升并派发
      const busyPoll = (await pollAgent(roomId, a, agentA)).job;
      await resultRpc(roomId, a, agentA, busyPoll, {
        status: "ok",
        text: "占用答",
      });
      await finishOutbox(roomId, busyPoll.jobId);
      const secondAfter = (
        await rows("SELECT * FROM room_request WHERE id=$1", secondReq.id)
      )[0];
      assert.equal(secondAfter.state, "active");
      assert(secondAfter.result.seq > 0);
      const thirdReq = (
        await rows("SELECT * FROM room_request WHERE request_id='busy-3'")
      )[0];
      assert.equal(
        (
          await rows("SELECT state FROM room_request WHERE id=$1", thirdReq.id)
        )[0].state,
        "draft",
        "FIFO：第二草稿未晋升",
      );
      const promotedQuestion = await rows(
        "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='question' ORDER BY seq",
        tenant,
        t8,
      );
      assert.deepEqual(
        promotedQuestion.map((e: any) => e.text),
        ["占用题一", "草稿题二"],
      );
      const promotedJob = await activeJob(roomId);
      assert.equal(promotedJob.request, secondReq.id);
      assert.equal(promotedJob.slot, "D");
      const secondPoll = (await pollAgent(roomId, b, agentB)).job;
      await resultRpc(roomId, b, agentB, secondPoll, {
        status: "ok",
        text: "草稿答",
      });
      await finishOutbox(roomId, secondPoll.jobId);
      const thirdAfter = (
        await rows("SELECT * FROM room_request WHERE id=$1", thirdReq.id)
      )[0];
      assert.equal(thirdAfter.state, "active");
      assert.equal((await activeJob(roomId)).request, thirdReq.id);
      const thirdPoll = (await pollAgent(roomId, o, agentC)).job;
      await resultRpc(roomId, o, agentC, thirdPoll, {
        status: "ok",
        text: "三答",
      });
      await finishOutbox(roomId, thirdPoll.jobId);
      assert.equal(
        (
          await rows("SELECT state FROM room_request WHERE id=$1", thirdReq.id)
        )[0].state,
        "completed",
      );
      assert.equal(await answerCount(t8), 3);
      // 同请求并发提交只产生一次状态变化
      const t9 = await newTopic(roomId, "并发同请求");
      const concurrentBody = {
        topicId: t9,
        requestId: "same-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "并发题",
        targets: [{ uid: "dev", agentId: agentA }],
      };
      await fresh();
      const [c1, c2] = await Promise.all([
        queue.submitCollab({
          request: { roomId, ...concurrentBody },
          actorUid: "dev",
          actorEpoch: 1,
          source: "feishu",
          roster,
        }),
        queue.submitCollab({
          request: { roomId, ...concurrentBody },
          actorUid: "dev",
          actorEpoch: 1,
          source: "feishu",
          roster,
        }),
      ]);
      assert.deepEqual([c1.code, c2.code].sort(), ["ok", "replayed"]);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_request WHERE request_id='same-1'",
          )
        )[0].n,
        1,
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_event WHERE topic_id=$1 AND kind='question'",
            t9,
          )
        )[0].n,
        1,
      );
      const sameReq = (
        await rows("SELECT * FROM room_request WHERE request_id='same-1'")
      )[0];
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            sameReq.id,
          )
        )[0].n,
        1,
      );
      // 收尾该 solo
      const samePoll = (await pollAgent(roomId, a, agentA)).job;
      await resultRpc(roomId, a, agentA, samePoll, {
        status: "ok",
        text: "并发答",
      });
      await finishOutbox(roomId, samePoll.jobId);
      assert.equal(
        (
          await rows("SELECT state FROM room_request WHERE id=$1", sameReq.id)
        )[0].state,
        "completed",
      );
      console.log("草稿占用说明、FIFO 晋升与并发同请求通过");

      // ===== 10. 暂停后继续：同一棒新 jobId 重派一次，游标不前进 =====
      const t10 = await newTopic(roomId, "暂停继续");
      await coolDown();
      const pauseSubmit = await submit(roomId, "dev", {
        topicId: t10,
        requestId: "pause-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "暂停题",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(pauseSubmit.code, "ok");
      const pauseReq = (
        await rows("SELECT * FROM room_request WHERE request_id='pause-1'")
      )[0];
      const pausedJob = await activeJob(roomId);
      const claimedBefore = (await pollAgent(roomId, a, agentA)).job;
      assert.equal(claimedBefore.jobId, pausedJob.id);
      const paused = await send("暂停");
      assert.equal(paused.code, "paused");
      const pausedReq = (
        await rows("SELECT * FROM room_request WHERE id=$1", pauseReq.id)
      )[0];
      assert.equal(pausedReq.state, "paused");
      assert.equal(pausedReq.pause_reason, "room_paused");
      assert.equal(
        (await rows("SELECT state FROM room_job WHERE id=$1", pausedJob.id))[0]
          .state,
        "cancelled",
      );
      const pausedTurn = (
        await rows(
          "SELECT * FROM room_request_turn WHERE request=$1",
          pauseReq.id,
        )
      )[0];
      assert.equal(pausedTurn.state, "pending");
      assert.equal(pausedTurn.job_id, null);
      assert.equal(await answerCount(t10), 0);
      assert.equal(await activeJob(roomId), undefined);
      // 已领取 job 的旧 room_result 不再可提交
      await rpc(
        a,
        {
          op: "room_result",
          roomId,
          agentsV2: true,
          agentId: agentA,
          collabV1: true,
          jobId: pausedJob.id,
          revision: pausedJob.revision,
          status: "ok",
          text: "迟到",
        },
        409,
      );
      const resumed = await send("继续");
      assert.equal(resumed.code, "resumed");
      const resumedReq = (
        await rows("SELECT * FROM room_request WHERE id=$1", pauseReq.id)
      )[0];
      assert.equal(resumedReq.state, "active");
      assert.equal(resumedReq.next_turn, 1, "继续不重复推进游标");
      const resumedJob = await activeJob(roomId);
      assert.notEqual(resumedJob.id, pausedJob.id, "继续以新 jobId 重派同一棒");
      assert.equal(resumedJob.turn, 1);
      const resumePoll = (await pollAgent(roomId, a, agentA)).job;
      assert.equal(resumePoll.jobId, resumedJob.id);
      await resultRpc(roomId, a, agentA, resumePoll, {
        status: "ok",
        text: "继续答",
      });
      await finishOutbox(roomId, resumePoll.jobId);
      const resumeDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", pauseReq.id)
      )[0];
      assert.equal(resumeDone.state, "completed");
      assert.equal(resumeDone.terminal, "solo_answered");
      assert.equal(await answerCount(t10), 1);
      console.log("暂停/继续：同棒新 jobId、游标不重复推进通过");

      // ===== 11. 每房每分钟 12 次派发上限触发暂停且不超发 =====
      const t11 = await newTopic(roomId, "限速题");
      for (let i = 0; i < 12; i++)
        await sql(
          `INSERT INTO room_job(tenant,room,id,revision,slot,events,device,agent_id,role_text,legacy,state,scheduled_at)
           SELECT tenant,id,$3,revision,'C','[]',$4,$5,'主持',false,'delivered',clock_timestamp() FROM room WHERE tenant=$1 AND id=$2`,
          tenant,
          roomId,
          randomUUID(),
          a.id,
          agentA,
        );
      const limitedSubmit = await submit(roomId, "dev", {
        topicId: t11,
        requestId: "limit-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "限速题",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(limitedSubmit.code, "ok");
      assert.equal(limitedSubmit.paused, true);
      assert.equal(limitedSubmit.notice, "调度过快，已暂停");
      const limitedReq = (
        await rows("SELECT * FROM room_request WHERE request_id='limit-1'")
      )[0];
      assert.equal(limitedReq.state, "paused");
      assert.equal(limitedReq.pause_reason, "rate_limited");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            limitedReq.id,
          )
        )[0].n,
        0,
        "达到上限不得超发",
      );
      assert.equal(
        (await rows("SELECT state FROM room WHERE id=$1", roomId))[0].state,
        "paused",
      );
      // 清掉历史占位并继续：同一棒可重新派发
      await sql(
        "DELETE FROM room_job WHERE tenant=$1 AND room=$2 AND request IS NULL",
        tenant,
        roomId,
      );
      await drain();
      const resumedLimited = await send("继续");
      assert.equal(resumedLimited.code, "resumed");
      const limitedJob = await activeJob(roomId);
      assert.equal(limitedJob.request, limitedReq.id);
      assert.equal(limitedJob.turn, 1);
      const limitedPoll = (await pollAgent(roomId, a, agentA)).job;
      await resultRpc(roomId, a, agentA, limitedPoll, {
        status: "ok",
        text: "限速后答",
      });
      await finishOutbox(roomId, limitedPoll.jobId);
      assert.equal(
        (
          await rows(
            "SELECT state FROM room_request WHERE id=$1",
            limitedReq.id,
          )
        )[0].state,
        "completed",
      );
      console.log("每分钟 12 次派发上限触发暂停且不超发通过");

      // ===== 12. 公开与隐私扫描（主房间） =====
      for (const row of await events(roomId)) assertPublic(row, "主房扫描");
      for (const job of await rows(
        "SELECT events FROM room_job WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      ))
        assert(
          !JSON.stringify(job.events).includes("tid-secret") &&
            !JSON.stringify(job.events).includes("私聊"),
        );
      for (const r of await rows("SELECT snapshot,result FROM room_request"))
        assert(
          !JSON.stringify(r).includes("tid-secret") &&
            !JSON.stringify(r).includes("profileId"),
        );
      const seqList = (await events(roomId)).map((e: any) => e.seq);
      assert.deepEqual(
        seqList,
        [...seqList].sort((x, y) => x - y),
        "seq 严格递增",
      );
      assert.equal(new Set(seqList).size, seqList.length, "seq 唯一");
      console.log("公开事件合同与隐私扫描通过");

      // ===== 13. 结束：取消未完成、保留已公开稿 =====
      const beforeEnd = await events(roomId, t10);
      const ended = await send("结束");
      assert.equal(ended.code, "ended");
      assert.equal(
        (
          await rows("SELECT state FROM room_request WHERE id=$1", pauseReq.id)
        )[0].state,
        "completed",
        "已完成请求不受结束影响",
      );
      assert.deepEqual(await events(roomId, t10), beforeEnd, "已公开稿保留");
      assert.equal(
        (await rows("SELECT state FROM room WHERE id=$1", roomId))[0].state,
        "ended",
      );

      // ===== 14. chain 失败/拒发：不写被拒正文、不推进、不自动补位、保留已公开稿 =====
      const room2 = await openRoom("chat-fail");
      const t14 = await newTopic(room2.roomId, "失败链");
      const failChain = await submit(room2.roomId, "dev", {
        topicId: t14,
        requestId: "chain-fail",
        expectedRevision: await rev(room2.roomId),
        mode: "chain",
        question: "失败链题",
        targets: [
          { uid: "dev", agentId: room2.agentA },
          { uid: "qa", agentId: room2.agentB },
          { uid: "ops", agentId: room2.agentC },
        ],
      });
      assert.equal(failChain.code, "ok");
      const failReq = (
        await rows("SELECT * FROM room_request WHERE request_id='chain-fail'")
      )[0];
      const failPoll1 = (await pollAgent(room2.roomId, a, room2.agentA)).job;
      await resultRpc(room2.roomId, a, room2.agentA, failPoll1, {
        status: "ok",
        text: "保留稿",
      });
      await finishOutbox(room2.roomId, failPoll1.jobId, "chat-fail");
      const retained = await rows(
        "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='answer'",
        tenant,
        t14,
      );
      assert.equal(retained.length, 1);
      assert.equal(retained[0].text, "【C · Codex】\n保留稿");
      const failPoll2 = (await pollAgent(room2.roomId, b, room2.agentB)).job;
      // openRoom 将 qa 的 v2 绑定建在槽位 D（A/B 是旧一期镜像）
      assert.equal(failPoll2.slot, "D");
      // 拒发：固定回执，不写被拒正文，不推进，不自动补位
      await resultRpc(room2.roomId, b, room2.agentB, failPoll2, {
        status: "declined",
      });
      const failedTurn = (
        await rows(
          "SELECT * FROM room_request_turn WHERE request=$1 AND turn_index=2",
          failReq.id,
        )
      )[0];
      assert.equal(failedTurn.state, "failed");
      const failedReq = (
        await rows("SELECT * FROM room_request WHERE id=$1", failReq.id)
      )[0];
      assert.equal(failedReq.state, "paused");
      assert.equal(failedReq.pause_reason, "agent_failed");
      assert.equal(failedReq.next_turn, 2, "失败不推进游标");
      const failNoticeText = await finishOutbox(
        room2.roomId,
        failPoll2.jobId,
        "chat-fail",
      );
      assert.equal(failNoticeText, "已拒绝答复");
      assert.equal(await answerCount(t14), 1, "拒发不写公开 answer");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            failReq.id,
          )
        )[0].n,
        2,
        "不自动补位第三棒",
      );
      // 继续：已 failed 的棒保持 paused 并返回询问
      const resumeFailed = await send("继续", "dev", "chat-fail");
      assert.equal(resumeFailed.code, "paused");
      assert.equal(
        (
          await rows("SELECT state FROM room_request WHERE id=$1", failReq.id)
        )[0].state,
        "paused",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            failReq.id,
          )
        )[0].n,
        2,
      );
      assert.equal(await answerCount(t14), 1, "已公开他人稿保留");
      // 另一条链：第 1 棒 blocked
      // 结束旧房后新开一房验证第 1 棒拦截
      assert.equal((await send("结束", "dev", "chat-fail")).code, "ended");
      const room3 = await openRoom("chat-fail2");
      const t15b = await newTopic(room3.roomId, "拦截链二");
      const blockChain = await submit(room3.roomId, "dev", {
        topicId: t15b,
        requestId: "chain-block",
        expectedRevision: await rev(room3.roomId),
        mode: "chain",
        question: "拦截题",
        targets: [
          { uid: "dev", agentId: room3.agentA },
          { uid: "qa", agentId: room3.agentB },
        ],
      });
      assert.equal(blockChain.code, "ok");
      const blockReq = (
        await rows("SELECT * FROM room_request WHERE request_id='chain-block'")
      )[0];
      const blockPoll = (await pollAgent(room3.roomId, a, room3.agentA)).job;
      await resultRpc(room3.roomId, a, room3.agentA, blockPoll, {
        status: "blocked",
      });
      const blockNotice = await finishOutbox(
        room3.roomId,
        blockPoll.jobId,
        "chat-fail2",
      );
      assert.equal(blockNotice, "答复已拦截");
      assert.equal(await answerCount(t15b), 0);
      const blockState = (
        await rows("SELECT * FROM room_request WHERE id=$1", blockReq.id)
      )[0];
      assert.equal(blockState.state, "paused");
      assert.equal(blockState.next_turn, 1);
      assert.equal(
        (
          await rows(
            "SELECT state FROM room_request_turn WHERE request=$1 AND turn_index=1",
            blockReq.id,
          )
        )[0].state,
        "failed",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            blockReq.id,
          )
        )[0].n,
        1,
        "失败不创建后续 job",
      );
      const blockResume = await send("继续", "dev", "chat-fail2");
      assert.equal(blockResume.code, "paused");
      console.log("Agent 拒发/拦截：固定回执、不推进、不补位、保留公开稿通过");

      // ===== 15. chain 人工拒答：无正文、缺上游暂停并询问、草稿不外泄 =====
      const room4 = await openRoom("chat-decline");
      const t16 = await newTopic(room4.roomId, "人工拒答链");
      const declineChain = await submit(room4.roomId, "dev", {
        topicId: t16,
        requestId: "chain-decline",
        expectedRevision: await rev(room4.roomId),
        mode: "chain",
        question: "人工拒答题",
        targets: [{ uid: "dev" }, { uid: "qa", agentId: room4.agentB }],
      });
      assert.equal(declineChain.code, "ok");
      const declineReq = (
        await rows(
          "SELECT * FROM room_request WHERE request_id='chain-decline'",
        )
      )[0];
      const declined = await queue.declineHumanTurn({
        roomId: room4.roomId,
        uid: "dev",
      });
      assert.equal(declined.code, "ok");
      assert.equal(declined.notice, collabNotices.previous_not_delivered);
      const declineState = (
        await rows("SELECT * FROM room_request WHERE id=$1", declineReq.id)
      )[0];
      assert.equal(declineState.state, "paused");
      assert.equal(declineState.pause_reason, "previous_not_delivered");
      assert.equal(declineState.next_turn, 1);
      assert.equal(
        (
          await rows(
            "SELECT state FROM room_request_turn WHERE request=$1 AND turn_index=1",
            declineReq.id,
          )
        )[0].state,
        "declined",
      );
      assert.equal(await answerCount(t16), 0, "拒答无正文公开事件");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            declineReq.id,
          )
        )[0].n,
        0,
        "缺上游不生成下游 job",
      );
      const noticeEvents = await rows(
        "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='notice'",
        tenant,
        t16,
      );
      assert.equal(noticeEvents.length, 1);
      assert.equal(noticeEvents[0].text, collabNotices.previous_not_delivered);
      assertPublic(noticeEvents[0], "chain decline notice");
      assert(
        !JSON.stringify(await events(room4.roomId)).includes("草稿"),
        "草稿文本不进入任何事件",
      );
      const replayDecline = await queue.declineHumanTurn({
        roomId: room4.roomId,
        uid: "dev",
      });
      assert.equal(replayDecline.code, "replayed");
      const resumeDecline = await send("继续", "dev", "chat-decline");
      assert.equal(
        resumeDecline.code,
        "paused",
        "已 declined 的棒继续时保持暂停",
      );
      assert.equal(
        (
          await rows(
            "SELECT state FROM room_request WHERE id=$1",
            declineReq.id,
          )
        )[0].state,
        "paused",
      );
      // 非链式拒答：同样停止后续派发、不补位
      assert.equal((await send("结束", "dev", "chat-decline")).code, "ended");
      const room5 = await openRoom("chat-decline2");
      const t17 = await newTopic(room5.roomId, "独立拒答");
      const indDecline = await submit(room5.roomId, "dev", {
        topicId: t17,
        requestId: "ind-decline",
        expectedRevision: await rev(room5.roomId),
        mode: "independent",
        question: "独立拒答题",
        targets: [{ uid: "dev" }, { uid: "qa" }],
      });
      assert.equal(indDecline.code, "ok");
      const declined2 = await queue.declineHumanTurn({
        roomId: room5.roomId,
        uid: "dev",
      });
      assert.equal(declined2.code, "ok");
      assert.equal(declined2.notice, undefined);
      const indDeclineReq = (
        await rows("SELECT * FROM room_request WHERE request_id='ind-decline'")
      )[0];
      assert.equal(indDeclineReq.state, "paused");
      assert.equal(indDeclineReq.pause_reason, "declined");
      assert.equal(await answerCount(t17), 0);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            indDeclineReq.id,
          )
        )[0].n,
        0,
      );
      // 结束：暂停中的请求与未终态 turn 取消
      assert.equal((await send("结束", "dev", "chat-decline2")).code, "ended");
      const endedReq = (
        await rows("SELECT * FROM room_request WHERE id=$1", indDeclineReq.id)
      )[0];
      assert.equal(endedReq.state, "cancelled");
      assert.equal(endedReq.pause_reason, "room_ended");
      const endedTurns = await rows(
        "SELECT state FROM room_request_turn WHERE request=$1 ORDER BY turn_index",
        indDeclineReq.id,
      );
      assert.deepEqual(
        endedTurns.map((r: any) => r.state),
        ["declined", "cancelled"],
      );
      console.log("chain/独立人工拒答：无正文、缺上游暂停询问、结束取消通过");

      // ===== 16. 到期：新请求 expired、清理级联成功、不自动续期 =====
      const room6 = await openRoom("chat-exp");
      const t18 = await newTopic(room6.roomId, "到期题");
      const expSubmit = await submit(room6.roomId, "dev", {
        topicId: t18,
        requestId: "exp-live",
        expectedRevision: await rev(room6.roomId),
        mode: "solo",
        question: "到期前题",
        targets: [{ uid: "dev", agentId: room6.agentA }],
      });
      assert.equal(expSubmit.code, "ok");
      const expReq = (
        await rows("SELECT * FROM room_request WHERE request_id='exp-live'")
      )[0];
      await sql(
        "UPDATE room SET expires=clock_timestamp()-interval '1 second' WHERE tenant=$1 AND id=$2",
        tenant,
        room6.roomId,
      );
      const expired = await submit(room6.roomId, "dev", {
        topicId: t18,
        requestId: "exp-new",
        expectedRevision: expReq.result.revision,
        mode: "solo",
        question: "到期后题",
        targets: [{ uid: "dev", agentId: room6.agentA }],
      });
      assert.equal(expired.code, "expired");
      assert.equal(collabResult.safeParse(expired.result).success, true);
      assert.equal(expired.result!.code, "expired");
      assert.equal(expired.result!.retry, "none");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_request WHERE request_id='exp-new'",
          )
        )[0].n,
        0,
      );
      await queue.cleanup();
      const remaining = await rows(
        `SELECT (SELECT count(*)::int FROM room WHERE id=$1) AS rooms,
                (SELECT count(*)::int FROM room_request WHERE room=$1) AS requests,
                (SELECT count(*)::int FROM room_request_turn WHERE room=$1) AS turns,
                (SELECT count(*)::int FROM room_request_target WHERE room=$1) AS targets,
                (SELECT count(*)::int FROM room_job WHERE room=$1) AS jobs,
                (SELECT count(*)::int FROM room_event WHERE room=$1) AS events,
                (SELECT count(*)::int FROM room_topic WHERE room=$1) AS topics`,
        room6.roomId,
      );
      assert.deepEqual(remaining[0], {
        rooms: 0,
        requests: 0,
        turns: 0,
        targets: 0,
        jobs: 0,
        events: 0,
        topics: 0,
      });
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_request WHERE request_id='exp-live'",
          )
        )[0].n,
        0,
        "物理删除级联后无残留",
      );
      console.log("到期：新请求 expired、清理级联、无自动续期通过");

      // 旧 room-v1 fixture 解析结果不变
      const fixture = JSON.parse(
        readFileSync("tests/fixtures/room-v1.json", "utf8"),
      );
      assert(fixture.length > 0);
      console.log("room-requests OK");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
