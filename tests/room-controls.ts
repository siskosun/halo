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
} from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { hash } from "../packages/domain/model.ts";
import {
  collabResult,
  controlMatrix,
  controlPhases,
  controlActions,
  controlRequest,
  failureNotices,
  negotiate,
  retryByCode,
  type ControlAction,
  type ControlPhase,
} from "../packages/contracts/room-collab.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import {
  canReplaceRequirement,
  controlCancelLabels,
  controlGapLabel,
  controlNotice,
  controlOutcomeOf,
  controlPhaseOf,
  controlReceipt,
  controlReceiptLabels,
  controlRetryOf,
  controlTargetLabel,
  effectiveRequirements,
  interceptOf,
  remainingTurnsOf,
  stagedUntilOf,
  type ControlNoticeVariant,
  type RequirementEvent,
} from "../packages/domain/room-controls.ts";

// CTRL (#149): 控制接口（补充/替换/打断/暂停/继续/结束）的隔离集群测试。
// 覆盖：纯函数与 fixture、旧库升级与迁移重跑、开关关闭、四时点 × 六动作、
// 幂等与冲突、四边界、权限、暂存到期、隐私扫描、HTTP 路由与旧客户端降级。
// 全部为虚构 uid、槽位、文本与设备。

// ---------- 0. 纯函数 ----------

// 四时点判定：delivered / submitted（显式或 claimed+deadline NULL+pending outbox）
// / previewing（awaiting_human）/ generating（其余）
assert.equal(controlPhaseOf({ state: "delivered" }, null, null), "delivered");
assert.equal(
  controlPhaseOf(
    { state: "scheduled" },
    { state: "claimed", deadline: null },
    { state: "pending" },
  ),
  "submitted",
);
assert.equal(
  controlPhaseOf(
    { state: "scheduled" },
    { state: "claimed", deadline: null },
    null,
  ),
  "generating",
  "缺 outbox 不算已提交",
);
assert.equal(
  controlPhaseOf(
    { state: "scheduled" },
    { state: "claimed", deadline: new Date() },
    { state: "pending" },
  ),
  "generating",
  "有期限的在途 job 仍属生成中",
);
assert.equal(
  controlPhaseOf(
    { state: "scheduled" },
    { state: "pending" },
    { state: "pending" },
  ),
  "generating",
);
assert.equal(
  controlPhaseOf({ state: "awaiting_human" }, null, null),
  "previewing",
);
assert.equal(controlPhaseOf(null, null, null), "generating");
assert.equal(controlPhaseOf(undefined, undefined, undefined), "generating");
assert.equal(
  controlPhaseOf(
    { state: "delivered" },
    { state: "claimed", deadline: null },
    null,
  ),
  "delivered",
  "已送达优先于已提交",
);

// 6 动作 × 4 时点矩阵去向与重试策略与冻结合同一致
for (const action of controlActions as readonly ControlAction[])
  for (const phase of controlPhases as readonly ControlPhase[]) {
    const cell = controlMatrix[action][phase];
    assert.equal(controlOutcomeOf(action, phase), cell.code);
    assert.equal(controlRetryOf(action, phase), cell.retry);
    assert.match(cell.code, /^[a-z][a-z0-9_]{0,63}$/);
  }
assert.equal(controlMatrix.interrupt.generating.code, "reissued");
assert.equal(controlMatrix.interrupt.previewing.code, "discarded");
assert.equal(controlMatrix.interrupt.submitted.code, "uncertain");
assert.equal(controlMatrix.interrupt.delivered.code, "preserved");
assert.equal(controlMatrix.end.submitted.code, "uncertain");
assert.equal(controlMatrix.pause.generating.code, "paused");
assert.equal(controlMatrix.resume.submitted.code, "preserved");
assert.equal(controlMatrix.append.generating.code, "continued");
assert.equal(controlMatrix.replace.delivered.code, "recorded");

// 剩余次数：含当前未送达轮次，已送达不再计入，永不为负
assert.equal(remainingTurnsOf(1, 1), 1);
assert.equal(remainingTurnsOf(2, 1), 2);
assert.equal(remainingTurnsOf(2, 2), 1);
assert.equal(remainingTurnsOf(2, 3), 0);
assert.equal(remainingTurnsOf(3, 9), 0);
assert.equal(remainingTurnsOf(0, 1), 0);
assert.equal(remainingTurnsOf(NaN, 1), 0);

// 暂存期限取最早值，缺失/非法边界忽略
assert.equal(
  stagedUntilOf({
    roomExpiresMs: 500,
    jobDeadlineMs: 300,
    deviceExpiresMs: 400,
    sessionExpiresMs: 200,
  }),
  200,
);
assert.equal(
  stagedUntilOf({ roomExpiresMs: 500, sessionExpiresMs: null }),
  500,
);
assert.equal(
  stagedUntilOf({
    roomExpiresMs: null,
    jobDeadlineMs: undefined,
    deviceExpiresMs: NaN,
  }),
  undefined,
);
assert.equal(stagedUntilOf({}), undefined);
assert.equal(
  stagedUntilOf({ roomExpiresMs: Infinity, deviceExpiresMs: 10 }),
  10,
);

// replace 只能改写调用者自己的要求：房主/主题所有者也不能代他人
assert.equal(canReplaceRequirement("dev", "dev"), true);
assert.equal(canReplaceRequirement("qa", "dev"), false);
assert.equal(canReplaceRequirement(undefined, "dev"), false);
assert.equal(canReplaceRequirement("", "dev"), false);
assert.equal(canReplaceRequirement(null, "dev"), false);

// 生效要求：只取已送达、未被已送达 replace 取代、达到下限的要求，按 seq 升序
const requirementRows: RequirementEvent[] = [
  { seq: 1, kind: "question", delivery: "delivered" },
  { seq: 2, kind: "append", delivery: "delivered" },
  { seq: 3, kind: "append", delivery: "pending" },
  { seq: 4, kind: "replace", delivery: "delivered", sourceSeq: 2 },
  { seq: 5, kind: "append", delivery: "uncertain" },
  { seq: 6, kind: "append", delivery: "delivered" },
  { seq: 7, kind: "replace", delivery: "pending", sourceSeq: 6 },
];
assert.deepEqual(
  effectiveRequirements(requirementRows, 1).map((e) => e.seq),
  [4, 6],
  "被取代的 append 不再注入，待送达的 replace 不生效",
);
assert.deepEqual(
  effectiveRequirements(requirementRows, 4).map((e) => e.seq),
  [4, 6],
  "低于成员可见下限的要求不注入",
);
assert.deepEqual(
  effectiveRequirements(requirementRows, 6).map((e) => e.seq),
  [6],
);
assert.deepEqual(effectiveRequirements([], 1), []);

// 目标槽位标签：仅有槽位字母显示字母，其他一律“成员”
assert.equal(controlTargetLabel("A"), "A");
assert.equal(controlTargetLabel("F"), "F");
assert.equal(controlTargetLabel("dev"), "成员");
assert.equal(controlTargetLabel(null), "成员");
assert.equal(controlTargetLabel(undefined), "成员");

// 真正拦截只认冻结失败文案；正常取消与拦截文案分开
assert.equal(interceptOf(failureNotices.blocked), "答复已拦截");
assert.equal(interceptOf(failureNotices.declined), "已拒绝答复");
assert.equal(interceptOf(failureNotices.failed), "答复失败");
assert.equal(interceptOf("虚构草稿正文"), null);
assert.equal(interceptOf(undefined), null);
assert.equal(interceptOf(""), null);

// 确定性提示：所有动作 × 时点 × 变体都不含自由文本、uid、设备或名片
const variants: (ControlNoticeVariant | undefined)[] = [
  undefined,
  "normal",
  "already_reissued",
  "no_request",
  "already_active",
  "already_paused",
  "paused_hold",
  "resume_invalid",
  "resume_expired",
];
const allNotices: string[] = [];
for (const action of controlActions as readonly ControlAction[])
  for (const phase of controlPhases as readonly ControlPhase[])
    for (const variant of variants)
      for (const intercept of [null, failureNotices.blocked])
        for (const cancelReason of [null, "paused", "interrupted"] as const) {
          const notice = controlNotice({
            action,
            phase,
            ...(variant ? { variant } : {}),
            invalidatedLabel: "A",
            nextLabel: null,
            remainingTurns: 2,
            stagedUntilMs: 1767225600000,
            receiptState: "pending",
            intercept,
            cancelReason,
          });
          allNotices.push(notice);
          assert(notice.length > 0);
          if (intercept) {
            assert(notice.includes("真正拦截"), action + "/" + phase);
            assert(notice.includes(intercept));
            assert(!notice.includes("正常取消（"), "拦截不写成正常取消");
          } else if (cancelReason) {
            assert(notice.includes("正常取消"), action + "/" + phase);
            assert(notice.includes("非拦截"));
            assert(!notice.includes("真正拦截"));
          }
          assert(
            !/(dev|qa|ops|lead|tid-secret|token-|drf-|draft-body)/.test(notice),
            "提示不得包含 uid 或私密标记：" + notice,
          );
        }
assert(
  allNotices.some((n) => n.includes("无后续轮次，不自动加轮")),
  "无后续轮次须明确提示且不自动加轮",
);
assert(
  allNotices.some((n) => n.includes("暂存至 2026-01-01T00:00:00.000Z")),
  "暂存期限须给出确定时间",
);
assert(controlCancelLabels.paused.includes("暂停"));
assert(controlReceiptLabels.uncertain.includes("回执不明"));
assert(controlGapLabel("observer").includes("旁听"));
assert(controlGapLabel("anything-else").length > 0);
assert(
  !JSON.stringify(
    Object.keys(controlCancelLabels).map((k) => controlGapLabel(k)),
  ).includes("secret"),
);

// 回执结构只含约定字段，槽位标签不带 uid
const sampleReceipt = controlReceipt({
  action: "pause",
  phase: "generating",
  resultCode: "ok",
  invalidated: {
    uid: "u-fixture-1",
    agentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1",
  },
  invalidatedLabel: "C",
  reissued: false,
  next: { uid: "u-fixture-2" },
  nextLabel: "B",
  remainingTurns: 2,
  stagedUntilMs: 1767225600000,
  cancelReason: "paused",
});
assert.deepEqual(Object.keys(sampleReceipt).sort(), [
  "action",
  "invalidated",
  "next",
  "notice",
  "outcome",
  "phase",
  "reissued",
  "remainingTurns",
  "resultCode",
  "stagedUntilMs",
]);
assert.equal(sampleReceipt.outcome, "paused");
assert(sampleReceipt.notice.includes("正常取消（暂停取消），非拦截"));
assert(sampleReceipt.notice.includes("暂存至 2026-01-01T00:00:00.000Z"));

// 开关矩阵：仅 WB_ROOM_COLLAB_V1 且房间/代理开启时可用
assert.equal(collabSchedulingEnabled({}), false);
assert.equal(collabSchedulingEnabled({ WB_ROOM_COLLAB_V1: "true" }), false);
assert.equal(
  collabSchedulingEnabled({
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "false",
  }),
  false,
);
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
// 协商：旧客户端（不带 collabV1）与开关关闭都拒绝 pushCollab
assert.equal(
  negotiate({ WB_ROOM_COLLAB_V1: "true" }, { agentsV2: true }).pushCollab,
  false,
);
assert.equal(
  negotiate({ WB_ROOM_COLLAB_V1: "true" }, { collabV1: true }).pushCollab,
  false,
  "仅有 collabV1 缺 agentsV2 视为非法",
);
assert.equal(
  negotiate({}, { agentsV2: true, collabV1: true }).pushCollab,
  false,
  "开关关闭不协商",
);
assert.equal(
  negotiate({ WB_ROOM_COLLAB_V1: "true" }, { agentsV2: true, collabV1: true })
    .pushCollab,
  true,
);

// 正反 fixture：虚构数据，正样例通过冻结 schema，反样例全部拒绝
const fixture = JSON.parse(
  readFileSync("tests/fixtures/room-controls.json", "utf8"),
);
for (const control of fixture.controls)
  assert.equal(
    controlRequest.safeParse(control).success,
    true,
    "fixture 正控制应通过：" + JSON.stringify(control),
  );
for (const item of fixture.invalidControls)
  assert.equal(
    controlRequest.safeParse(item.value).success,
    false,
    "fixture 反控制应拒绝：" + item.name,
  );
for (const result of fixture.results) {
  const parsed = collabResult.safeParse(result);
  assert.equal(parsed.success, true, JSON.stringify(result));
  assert.equal(parsed.data.retry, retryByCode[parsed.data.code]);
}
for (const item of fixture.invalidResults)
  assert.equal(
    collabResult.safeParse(item.value).success,
    false,
    "fixture 反结果应拒绝：" + item.name,
  );
const receiptKeys = [
  "action",
  "invalidated",
  "next",
  "notice",
  "outcome",
  "phase",
  "reissued",
  "remainingTurns",
  "resultCode",
  "stagedUntilMs",
];
const validReceipt = (value: any): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (!Object.keys(value).every((key) => receiptKeys.includes(key)))
    return false;
  for (const key of [
    "action",
    "phase",
    "outcome",
    "resultCode",
    "reissued",
    "remainingTurns",
    "notice",
  ])
    if (!(key in value)) return false;
  if (!(controlActions as readonly string[]).includes(value.action))
    return false;
  if (!(controlPhases as readonly string[]).includes(value.phase)) return false;
  if (!(Object.keys(retryByCode) as string[]).includes(value.resultCode))
    return false;
  if (value.action !== value.action) return false;
  if (typeof value.notice !== "string" || !value.notice.length) return false;
  if (typeof value.reissued !== "boolean") return false;
  if (!Number.isInteger(value.remainingTurns) || value.remainingTurns < 0)
    return false;
  for (const ref of [value.invalidated, value.next]) {
    if (ref === null) continue;
    if (!ref || typeof ref !== "object" || Array.isArray(ref)) return false;
    if (!Object.keys(ref).every((key) => ["uid", "agentId"].includes(key)))
      return false;
    if (typeof ref.uid !== "string" || !ref.uid.length) return false;
  }
  if (
    value.stagedUntilMs !== undefined &&
    !Number.isFinite(value.stagedUntilMs)
  )
    return false;
  return true;
};
assert(
  fixture.receipts.some((r: any) => r.notice.includes("不中断在途生成")),
  "fixture 含 generating 补充提示样例",
);
for (const receipt of fixture.receipts) {
  assert.equal(validReceipt(receipt), true);
  assert.equal(receipt.notice.length > 0, true);
  assert(
    !/(u-host|u-dev|u-qa|tid-|secret|token-|profile-)/.test(receipt.notice),
    "fixture 回执提示不得含 uid/私密标记",
  );
}
for (const item of fixture.invalidReceipts)
  assert.equal(
    validReceipt(item.value),
    false,
    "fixture 反回执应拒绝：" + item.name,
  );
assert.equal(
  fixture.invalidReceipts[1].value.phase,
  "drafting",
  "反样例包含非法时点",
);
console.log("纯函数、矩阵、提示、开关与 fixture 通过");

// ---------- 1. 旧库升级与 room_controls.sql 幂等重跑 ----------
const pg = await cluster("test-controls-" + randomUUID());
try {
  const legacyMigrations = [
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
  ];
  const legacy = new Client({
    connectionString: await pg.database("wb_controls_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of legacyMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const missing = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name='room_control'",
    );
    assert.equal(missing.rowCount, 0, "旧库不应已有 room_control");
    const columns = async (tables: string[]) =>
      (
        await legacy.query<{ c: string }>(
          `SELECT table_name||'.'||column_name AS c FROM information_schema.columns
           WHERE table_schema='public' AND table_name = ANY($1::text[])
           ORDER BY table_name,column_name`,
          [tables],
        )
      ).rows.map((r) => r.c);
    const turnBefore = await columns(["room_request_turn"]);
    assert(!turnBefore.includes("room_request_turn.reissue_count"));
    assert(!turnBefore.includes("room_request_turn.cancel_reason"));
    // 旧库里先放一间旧房、一条旧请求与旧轮次，升级后旧行保持可读
    await legacy.query("INSERT INTO workspace(tenant) VALUES('fixture')");
    await legacy.query(
      `INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,next_seq,revision,expires)
       VALUES('fixture','legacy-room','legacy-chat','dev','["dev"]',4,2,now()+interval '10 hours')`,
    );
    await legacy.query(
      `INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from)
       VALUES('fixture','legacy-room','dev',1,'A','host',1)`,
    );
    const legacyTopic = defaultTopicId("fixture", "legacy-room");
    await legacy.query(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       SELECT tenant,id,$1,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant='fixture' AND id='legacy-room'
       ON CONFLICT DO NOTHING`,
      [legacyTopic],
    );
    const legacyReq = (
      await legacy.query<{ id: string }>(
        `INSERT INTO room_request(tenant,room,topic_id,request_id,requester_uid,digest,mode,rounds,snapshot,total_turns,expires)
         VALUES('fixture','legacy-room',$1,'legacy-ctrl','dev','digest','solo',1,'{"question":"旧升级"}',1,now()+interval '10 hours') RETURNING id`,
        [legacyTopic],
      )
    ).rows[0].id;
    await legacy.query(
      `INSERT INTO room_request_turn(tenant,room,request,turn_index,round,uid,sees,state)
       VALUES('fixture','legacy-room',$1,1,1,'dev','frozen_input','delivered')`,
      [legacyReq],
    );
    const sqlText = readFileSync("migrations/room_controls.sql", "utf8");
    await legacy.query(sqlText);
    await legacy.query(sqlText);
    assert.deepEqual(await columns(["room_control"]), [
      "room_control.action",
      "room_control.actor_uid",
      "room_control.created_at",
      "room_control.digest",
      "room_control.receipt",
      "room_control.request_id",
      "room_control.result",
      "room_control.room",
      "room_control.source_seq",
      "room_control.tenant",
      "room_control.topic_id",
    ]);
    assert.deepEqual(
      (await columns(["room_request_turn"])).filter(
        (c) => !turnBefore.includes(c),
      ),
      ["room_request_turn.cancel_reason", "room_request_turn.reissue_count"],
      "既有表只追加设计内的两个列",
    );
    const oldTurn = (
      await legacy.query(
        "SELECT reissue_count,cancel_reason,state FROM room_request_turn WHERE request=$1",
        [legacyReq],
      )
    ).rows[0];
    assert.deepEqual(
      oldTurn,
      { reissue_count: 0, cancel_reason: null, state: "delivered" },
      "旧轮次保持原状态且新列取默认值",
    );
    // 约束：动作枚举、requestId 格式、sourceSeq 下限
    const insertControl = (
      requestId: string,
      action: string,
      sourceSeq: number | null = null,
    ) =>
      legacy.query(
        `INSERT INTO room_control(tenant,room,topic_id,actor_uid,request_id,digest,action,source_seq,result,receipt)
         VALUES('fixture','legacy-room',$1,'dev',$2,'digest',$3,$4,'{"code":"ok"}'::jsonb,NULL)`,
        [legacyTopic, requestId, action, sourceSeq],
      );
    await assert.rejects(
      insertControl("ok-1", "rewrite"),
      /room_control_action/,
    );
    await assert.rejects(
      insertControl("带空格 的 id", "pause"),
      /room_control_request_id|check constraint/,
    );
    await assert.rejects(
      insertControl("ok-2", "append", 0),
      /room_control_source_seq|check constraint/,
    );
    await insertControl("legacy-1", "append", 3);
    await insertControl("legacy-1", "append", 3).catch((error: any) => {
      assert.match(String(error.message), /duplicate key|room_control_pkey/);
    });
    const beforeCascade = (
      await legacy.query(
        "SELECT count(*)::int AS n FROM room_control WHERE room='legacy-room'",
      )
    ).rows[0].n;
    assert.equal(beforeCascade, 1);
    await legacy.query(
      "DELETE FROM room WHERE tenant='fixture' AND id='legacy-room'",
    );
    const leftover = (
      await legacy.query(
        `SELECT (SELECT count(*)::int FROM room_control WHERE room='legacy-room') AS controls,
                (SELECT count(*)::int FROM room_request WHERE room='legacy-room') AS requests,
                (SELECT count(*)::int FROM room_request_turn WHERE room='legacy-room') AS turns`,
      )
    ).rows[0];
    assert.deepEqual(leftover, { controls: 0, requests: 0, turns: 0 });
    await legacy.query(sqlText);
    console.log("旧库升级、约束与级联删除通过");
  } finally {
    await legacy.end();
  }

  // ---------- 2. 主库与共享夹具 ----------
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_controls"), tenant);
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
    process.env.WB_ROOM_COLLAB_V1 = "true";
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
      const devHeaders = await login("dev");
      const qaHeaders = await login("qa");
      const opsHeaders = await login("ops");
      const leadHeaders = await login("lead");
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
        await manage(
          roomId,
          { action: "invite", uid: "lead", role: "observer" },
          devHeaders,
        );
        await manage(roomId, { action: "accept" }, leadHeaders);
        await sql(
          `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
           SELECT tenant,id,$3,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2
           ON CONFLICT DO NOTHING`,
          tenant,
          roomId,
          defaultTopicId(tenant, roomId),
        );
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
      async function ctl(
        roomId: string,
        actor: string,
        body: Record<string, unknown>,
        epoch = 1,
      ) {
        await fresh();
        const control = {
          roomId,
          expectedRevision: await rev(roomId),
          ...body,
        };
        return queue.submitControl({
          control,
          actorUid: actor,
          actorEpoch: epoch,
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
      ) {
        return rpc(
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
        if (!claimed) return undefined;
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
      const rows = (q: string, ...args: unknown[]) => sql(q, ...args);
      async function claimOutbox(roomId: string, id: string, chat = "group") {
        await fresh();
        const q = bridge();
        const ref = { id, room: roomId };
        const claimed = await q.transition(chat, ref, roster, "claim");
        assert(claimed, "应可领取 outbox");
        assert(
          await q.transition(chat, ref, roster, "check", claimed.attempts),
        );
        return claimed;
      }
      async function answerCount(topicId: string) {
        return (
          await rows(
            "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND topic_id=$2 AND kind='answer'",
            tenant,
            topicId,
          )
        )[0].n as number;
      }
      const eventRows = async (topicId: string) =>
        rows(
          "SELECT * FROM room_event WHERE tenant=$1 AND topic_id=$2 ORDER BY seq",
          tenant,
          topicId,
        );
      const controlRows = async () =>
        rows(
          "SELECT * FROM room_control WHERE tenant=$1 AND room=$2 ORDER BY created_at",
          tenant,
          main.roomId,
        );
      const receiptOf = (outcome: any) => {
        assert(outcome && outcome.result, "应有结果");
        assert.equal(
          collabResult.safeParse(outcome.result).success,
          true,
          "结果须通过冻结合同：" + JSON.stringify(outcome.result),
        );
        return outcome.receipt;
      };
      // 隐私扫描：回执/提示/公开事件不得包含废稿正文、被拒正文、tid、设备或名片
      const forbidden = [
        "废稿正文-secret",
        "被拒正文-secret",
        "tid-secret",
        "profile-secret",
        "token-secret",
        a.id,
        b.id,
        o.id,
      ];
      const scan = (value: unknown, label: string, allow = [] as string[]) => {
        const text =
          typeof value === "string" ? value : JSON.stringify(value ?? null);
        for (const needle of forbidden)
          if (!allow.includes(needle))
            assert(
              !text.includes(needle),
              label + " 不得包含私密标记 " + needle.slice(0, 6),
            );
      };
      const scanNotice = (receipt: any, label: string) => {
        if (!receipt) return;
        scan(receipt.notice, label + " notice");
        assert(
          !/(dev|qa|ops|lead)(\b|")/.test(receipt.notice),
          label + " 提示不得含 uid：" + receipt.notice,
        );
      };

      const main = await openRoom("group");
      const roomId = main.roomId;
      const { agentA, agentB } = main;

      // ---------- 3. 开关关闭：服务在写入前拒绝，无任何新行 ----------
      delete process.env.WB_ROOM_COLLAB_V1;
      const offTopic = await newTopic(roomId, "关闭题");
      const offBefore = {
        rev: await rev(roomId),
        controls: (await rows("SELECT count(*)::int AS n FROM room_control"))[0]
          .n,
        events: (await eventRows(offTopic)).length,
        jobs: (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE room=$1",
            roomId,
          )
        )[0].n,
      };
      const off = await ctl(roomId, "dev", {
        topicId: offTopic,
        requestId: "off-ctrl-1",
        action: "pause",
      });
      assert.deepEqual(off, { code: "denied", result: null });
      assert.equal(await rev(roomId), offBefore.rev);
      assert.equal(
        (await rows("SELECT count(*)::int AS n FROM room_control"))[0].n,
        offBefore.controls,
      );
      assert.equal((await eventRows(offTopic)).length, offBefore.events);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE room=$1",
            roomId,
          )
        )[0].n,
        offBefore.jobs,
      );
      // 关闭时旧命令（暂停/继续）语义不受影响
      assert.equal((await send("暂停")).code, "paused");
      assert.equal((await send("继续")).code, "resumed");
      process.env.WB_ROOM_COLLAB_V1 = "true";

      // ---------- 4. 非法、未授权、四边界与权限：全部无越权副作用 ----------
      const tBound = await newTopic(roomId, "边界题");
      const boundRev = await rev(roomId);
      const boundJobs = (
        await rows(
          "SELECT count(*)::int AS n FROM room_job WHERE room=$1",
          roomId,
        )
      )[0].n;
      const boundEvents = (await eventRows(tBound)).length;
      // 4.1 非法载荷：服务层也拒绝并返回 invalid/null
      const invalid = await queue.submitControl({
        control: {
          roomId,
          topicId: tBound,
          requestId: "bad-1",
          expectedRevision: boundRev,
          action: "append",
        },
        actorUid: "dev",
        actorEpoch: 1,
        source: "feishu",
        roster,
      });
      assert.deepEqual(invalid, { code: "invalid", result: null });
      // 4.2 非成员、代际不符、旁听者
      for (const [actor, epoch] of [
        ["ghost", 1],
        ["qa", 9],
        ["lead", 1],
      ] as const) {
        const denied = await ctl(
          roomId,
          actor,
          { topicId: tBound, requestId: "deny-" + actor, action: "pause" },
          epoch,
        );
        assert.equal(denied.code, "denied", actor);
        assert.equal(denied.result!.code, "denied");
        assert.equal(denied.result!.retry, "none");
        assert.equal(denied.receipt, undefined);
      }
      // 4.3 权限：append/replace 仅房主/主题所有者；旁听与非房主成员不可
      const notHostAppend = await ctl(roomId, "qa", {
        topicId: tBound,
        requestId: "qa-append",
        action: "append",
        text: "成员不能补充",
      });
      assert.equal(notHostAppend.code, "denied");
      const notHostReplace = await ctl(roomId, "ops", {
        topicId: tBound,
        requestId: "ops-replace",
        action: "replace",
        text: "成员不能替换",
      });
      assert.equal(notHostReplace.code, "denied");
      // 4.4 stale_revision：无副作用，返回当前 revision
      const stale = await ctl(roomId, "dev", {
        topicId: tBound,
        requestId: "stale-1",
        action: "append",
        text: "旧版本补充",
        expectedRevision: boundRev + 7,
      });
      assert.equal(stale.code, "stale_revision");
      assert.equal(stale.result!.code, "stale_revision");
      assert.equal(stale.result!.retry, "new_request_after_change");
      assert.equal(stale.result!.revision, boundRev);
      assert.equal(await rev(roomId), boundRev);
      assert.equal((await eventRows(tBound)).length, boundEvents);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE room=$1",
            roomId,
          )
        )[0].n,
        boundJobs,
      );
      // 4.5 未授权/非成员拒绝均未写入 room_control
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_control WHERE room=$1",
            roomId,
          )
        )[0].n,
        0,
        "被拒绝的控制不写回执表",
      );
      // 4.6 旁听/非成员不能暂停、继续、结束、打断
      for (const action of ["pause", "resume", "end", "interrupt"] as const) {
        const byLead = await ctl(roomId, "lead", {
          topicId: tBound,
          requestId: "lead-" + action,
          action,
        });
        assert.equal(byLead.code, "denied", "旁听者不可 " + action);
        const byGhost = await ctl(roomId, "ghost", {
          topicId: tBound,
          requestId: "ghost-" + action,
          action,
        });
        assert.equal(byGhost.code, "denied", "非成员不可 " + action);
      }
      // 4.7 resume/end 仅房主：成员 qa/ops 被拒绝
      for (const actor of ["qa", "ops"] as const)
        for (const action of ["resume", "end"] as const) {
          const denied = await ctl(roomId, actor, {
            topicId: tBound,
            requestId: actor + "-" + action,
            action,
          });
          assert.equal(denied.code, "denied", actor + " 不可 " + action);
        }
      assert.equal(await rev(roomId), boundRev);
      // 4.8 expired：房间过期后一切控制 expired 且不写入
      const expRoom = await openRoom("expired-chat");
      const expTopic = await newTopic(expRoom.roomId, "过期题");
      await sql(
        "UPDATE room SET expires=clock_timestamp()-interval '1 second' WHERE tenant=$1 AND id=$2",
        tenant,
        expRoom.roomId,
      );
      const expired = await queue.submitControl({
        control: {
          roomId: expRoom.roomId,
          topicId: expTopic,
          requestId: "expired-1",
          expectedRevision: await rev(expRoom.roomId),
          action: "pause",
        },
        actorUid: "dev",
        actorEpoch: 1,
        source: "feishu",
        roster,
      });
      assert.equal(expired.code, "expired");
      assert.equal(expired.result!.code, "expired");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_control WHERE room=$1",
            expRoom.roomId,
          )
        )[0].n,
        0,
      );
      assert.equal(await rev(expRoom.roomId), 1, "过期控制不递增 revision");
      // 4.9 locked（roster_changed）：目录变动后房间锁定，控制 denied 且无副作用
      const lockRoom = await openRoom("locked-chat");
      const lockTopic = await newTopic(lockRoom.roomId, "锁题");
      await sql(
        "UPDATE room SET reopen_required=true WHERE tenant=$1 AND id=$2",
        tenant,
        lockRoom.roomId,
      );
      const lockRev = await rev(lockRoom.roomId);
      const locked = await queue.submitControl({
        control: {
          roomId: lockRoom.roomId,
          topicId: lockTopic,
          requestId: "locked-1",
          expectedRevision: lockRev,
          action: "append",
          text: "锁定后补充",
        },
        actorUid: "dev",
        actorEpoch: 1,
        source: "feishu",
        roster,
      });
      assert.equal(locked.code, "denied");
      assert.equal(await rev(lockRoom.roomId), lockRev);
      assert.equal((await eventRows(lockTopic)).length, 0);
      console.log("开关关闭、非法、权限与 expired/locked/stale 边界通过");

      // ---------- 5. generating × 六动作 ----------
      const tGen = await newTopic(roomId, "生成题");
      const genQ = await submit(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-req-1",
        expectedRevision: await rev(roomId),
        mode: "independent",
        question: "生成中的题目",
        targets: [
          { uid: "dev", agentId: agentA },
          { uid: "qa", agentId: agentB },
        ],
      });
      assert.equal(genQ.code, "ok");
      const genReq = (
        await rows("SELECT * FROM room_request WHERE request_id='gen-req-1'")
      )[0];
      const genJob1 = (
        await rows(
          "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3 LIMIT 1",
          tenant,
          roomId,
          genReq.id,
        )
      )[0];
      assert.equal(genJob1.state, "pending");
      // 领取后进入 claimed + 5 分钟期限（generating）
      const genPoll1 = await pollAgent(roomId, a, agentA);
      assert.equal(genPoll1.job.jobId, genJob1.id);
      const genRev0 = await rev(roomId);
      // append：不中断在途生成，不递增 revision，job 原样
      const appendGen = await ctl(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-append-1",
        action: "append",
        text: "虚构补充甲",
      });
      assert.equal(appendGen.code, "ok");
      assert.equal(appendGen.result!.code, "ok");
      assert.equal(appendGen.result!.outcome, "continued");
      assert.equal(appendGen.result!.revision, genRev0);
      assert.equal(await rev(roomId), genRev0);
      const appendReceipt = appendGen.receipt!;
      assert.equal(appendReceipt.action, "append");
      assert.equal(appendReceipt.phase, "generating");
      assert.equal(appendReceipt.outcome, "continued");
      assert.equal(appendReceipt.invalidated, null);
      assert.equal(appendReceipt.reissued, false);
      assert.deepEqual(appendReceipt.next, { uid: "qa", agentId: agentB });
      assert.equal(appendReceipt.remainingTurns, 2);
      assert(appendReceipt.notice.includes("不中断在途生成"));
      assert(appendReceipt.notice.includes("下一位：D"));
      assert(appendReceipt.notice.includes("剩余次数：2"));
      scanNotice(appendReceipt, "append generating");
      const appendEvent = (await eventRows(tGen)).find(
        (e: any) => e.kind === "append",
      );
      assert(appendEvent);
      assert.equal(appendEvent.text, "虚构补充甲");
      assert.equal(appendEvent.author_uid, "dev");
      assert.equal(appendEvent.actor, "A");
      assert.equal(appendEvent.source, "feishu");
      const jobAfterAppend = (
        await rows("SELECT * FROM room_job WHERE id=$1", genJob1.id)
      )[0];
      assert.deepEqual(
        jobAfterAppend.events,
        genJob1.events,
        "在途 job 输入不重写",
      );
      assert.equal(jobAfterAppend.state, "claimed");
      // replace：仅原作者可替换（最新生效要求作者为 dev，房主可改自己的）
      const replaceGen = await ctl(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-replace-1",
        action: "replace",
        text: "虚构替换乙",
      });
      assert.equal(replaceGen.code, "ok");
      assert.equal(replaceGen.result!.outcome, "continued");
      assert.equal(replaceGen.result!.revision, genRev0);
      const replaceEvent = (await eventRows(tGen)).find(
        (e: any) => e.kind === "replace",
      );
      assert.equal(replaceEvent.text, "虚构替换乙");
      // 另一间房：qa 的提问（原作者 qa），房主不能代其替换
      const other = await openRoom("other-chat");
      const tOther = await newTopic(other.roomId, "他人题");
      await fresh();
      const qaAsk = await submit(other.roomId, "qa", {
        topicId: tOther,
        requestId: "qa-ask-1",
        expectedRevision: await rev(other.roomId),
        mode: "solo",
        question: "成员 qa 的提问",
        targets: [{ uid: "qa", agentId: other.agentB }],
      });
      assert.equal(qaAsk.code, "ok");
      const qaQuestion = (await eventRows(tOther)).find(
        (e: any) => e.kind === "question",
      );
      assert(qaQuestion);
      assert.equal(qaQuestion.author_uid, "qa");
      const hostCannotReplaceOther = await ctl(other.roomId, "dev", {
        topicId: tOther,
        requestId: "gen-replace-other-1",
        action: "replace",
        sourceSeq: qaQuestion.seq,
        text: "房主代改他人提问",
      });
      assert.equal(hostCannotReplaceOther.code, "denied");
      const hostCannotReplaceDefaultOther = await ctl(other.roomId, "dev", {
        topicId: tOther,
        requestId: "gen-replace-other-2",
        action: "replace",
        text: "房主默认代改他人提问",
      });
      assert.equal(hostCannotReplaceDefaultOther.code, "denied");
      assert.equal(
        (await eventRows(tOther)).filter((e: any) => e.kind === "replace")
          .length,
        0,
      );
      // 成员 qa 不是房主/主题所有者，连自己的提问也不能替换
      const qaCannotReplace = await ctl(other.roomId, "qa", {
        topicId: tOther,
        requestId: "qa-replace-own",
        action: "replace",
        sourceSeq: qaQuestion.seq,
        text: "成员替换自己的提问",
      });
      assert.equal(qaCannotReplace.code, "denied");
      // 不存在的 sourceSeq：denied（不能凭空替换）
      const missingSource = await ctl(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-replace-missing",
        action: "replace",
        sourceSeq: 9999,
        text: "替换不存在来源",
      });
      assert.equal(missingSource.code, "denied");
      // interrupt（生成中）：取消旧 job，同一 turn 新 jobId 仅重答一次
      const interruptGen = await ctl(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-interrupt-1",
        action: "interrupt",
      });
      assert.equal(interruptGen.code, "ok");
      assert.equal(interruptGen.result!.outcome, "reissued");
      const interruptReceipt = interruptGen.receipt!;
      assert.equal(interruptReceipt.phase, "generating");
      assert.equal(interruptReceipt.outcome, "reissued");
      assert.equal(interruptReceipt.reissued, true);
      assert.deepEqual(interruptReceipt.invalidated, {
        uid: "dev",
        agentId: agentA,
      });
      assert.equal(interruptReceipt.remainingTurns, 2);
      assert(interruptReceipt.notice.includes("正常取消（打断作废），非拦截"));
      assert(interruptReceipt.notice.includes("C 的未提交生成已作废"));
      assert(interruptReceipt.notice.includes("本轮只重答一次"));
      scanNotice(interruptReceipt, "interrupt generating");
      const genRev1 = await rev(roomId);
      assert.equal(genRev1, genRev0 + 1, "打断递增 revision");
      const oldJob = (
        await rows("SELECT * FROM room_job WHERE id=$1", genJob1.id)
      )[0];
      assert.equal(oldJob.state, "cancelled");
      const genJobs = await rows(
        "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3 ORDER BY scheduled_at,id",
        tenant,
        roomId,
        genReq.id,
      );
      assert.equal(genJobs.length, 2, "同一 turn 以新 jobId 重派一次");
      const genJob2 = genJobs.find((j: any) => j.id !== genJob1.id);
      assert(genJob2);
      assert.equal(genJob2.turn, 1);
      assert.equal(genJob2.revision, genRev1);
      assert.equal(genJob2.state, "pending");
      // 下一次生成的输入包含最新替换要求，不再包含被取代的补充
      assert.deepEqual(
        genJob2.events.map((e: any) => e.text),
        ["生成中的题目", "虚构替换乙"],
        "替换生效于下一次生成且旧补充被取代",
      );
      const genTurn = (
        await rows(
          "SELECT * FROM room_request_turn WHERE request=$1 AND turn_index=1",
          genReq.id,
        )
      )[0];
      assert.equal(genTurn.reissue_count, 1);
      assert.equal(genTurn.cancel_reason, "interrupted");
      assert.equal(genTurn.job_id, genJob2.id);
      assert.equal(genTurn.state, "scheduled");
      const interruptEvent = (await eventRows(tGen)).find(
        (e: any) => e.kind === "interrupt",
      );
      assert(interruptEvent);
      assert.equal(interruptEvent.author_uid, "dev");
      scan(interruptEvent.text, "interrupt 事件");
      // 第二轮打断：每轮只重答一次，不再新建 job、不再递增 revision
      const genPoll2 = await pollAgent(roomId, a, agentA);
      assert.equal(genPoll2.job.jobId, genJob2.id);
      const interruptAgain = await ctl(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-interrupt-2",
        action: "interrupt",
      });
      assert.equal(interruptAgain.code, "ok");
      assert.equal(interruptAgain.result!.outcome, "reissued");
      assert.equal(interruptAgain.receipt!.reissued, false);
      assert(interruptAgain.receipt!.notice.includes("本轮已重答一次"));
      assert.equal(await rev(roomId), genRev1, "不重复消耗/不追加轮次");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            genReq.id,
          )
        )[0].n,
        2,
      );
      assert.equal(
        (await rows("SELECT state FROM room_job WHERE id=$1", genJob2.id))[0]
          .state,
        "claimed",
        "重复打断不取消已派发的新 job",
      );
      // 打断后重新领取同一新 job 提交一次
      const genPoll3 = await pollAgent(roomId, a, agentA);
      assert.equal(genPoll3.job.jobId, genJob2.id);
      assert.equal(genPoll3.job.revision, genRev1);
      assert.deepEqual(
        await resultRpc(roomId, a, agentA, genPoll3.job, {
          status: "ok",
          text: "生成题答复一",
        }),
        { ok: true },
      );
      console.log("generating：补充/替换生效下一次生成、打断仅重答一次通过");

      // ---------- 6. 请求幂等：重放不要求当前 revision，异载荷冲突 ----------
      const replay = await ctl(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-append-1",
        action: "append",
        text: "虚构补充甲",
        expectedRevision: genRev0,
      });
      assert.equal(replay.code, "replayed");
      assert.equal(replay.result!.code, "ok");
      assert.equal(replay.result!.retry, "none");
      assert.equal(replay.result!.revision, genRev0, "重放返回原存 revision");
      assert.equal(replay.result!.outcome, "continued");
      assert.deepEqual(
        replay.result,
        appendGen.result,
        "重放返回完全一致的已存结果，不要求 revision 仍当前",
      );
      assert.deepEqual(replay.receipt, appendReceipt, "重放返回原回执");
      const conflict = await ctl(roomId, "dev", {
        topicId: tGen,
        requestId: "gen-append-1",
        action: "append",
        text: "异载荷",
      });
      assert.equal(conflict.code, "conflict");
      assert.equal(conflict.result!.code, "conflict");
      assert.equal(conflict.result!.retry, "new_request_after_change");
      assert.equal(conflict.receipt, undefined);
      assert.equal(
        (await eventRows(tGen)).filter((e: any) => e.kind === "append").length,
        1,
        "重放/冲突不新增事件",
      );

      // 先把生成题的两轮投递完成，释放房间唯一在途位；同时覆盖多轮推进
      await finishOutbox(roomId, genPoll3.job.jobId);
      assert.equal(await answerCount(tGen), 1);
      const genNextJob = await rows(
        "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3 AND turn=2",
        tenant,
        roomId,
        genReq.id,
      );
      assert.equal(genNextJob.length, 1, "送达后预定第二棒派发一次");
      const genPollB = await pollAgent(roomId, b, agentB);
      assert.equal(genPollB.job.jobId, genNextJob[0].id);
      assert.deepEqual(
        await resultRpc(roomId, b, agentB, genPollB.job, {
          status: "ok",
          text: "生成题答复二",
        }),
        { ok: true },
      );
      await finishOutbox(roomId, genNextJob[0].id);
      const genDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", genReq.id)
      )[0];
      assert.equal(genDone.state, "completed");
      assert.equal(genDone.terminal, "independent_done");
      assert.equal(genDone.next_turn, 3);
      assert.equal(await answerCount(tGen), 2);
      console.log("多轮生成题：第二棒按新 jobId 派发并 completed 通过");

      // ---------- 7. submitted × 六动作：不改写、不取消、只核原回执 ----------
      const tSub = await newTopic(roomId, "已提交题");
      const subQ = await submit(roomId, "dev", {
        topicId: tSub,
        requestId: "sub-req-1",
        expectedRevision: await rev(roomId),
        mode: "independent",
        question: "已提交的题目",
        targets: [
          { uid: "dev", agentId: agentA },
          { uid: "qa", agentId: agentB },
        ],
      });
      assert.equal(subQ.code, "ok");
      const subReq = (
        await rows("SELECT * FROM room_request WHERE request_id='sub-req-1'")
      )[0];
      const subPoll = await pollAgent(roomId, a, agentA);
      assert(subPoll.job);
      assert.deepEqual(
        await resultRpc(roomId, a, agentA, subPoll.job, {
          status: "ok",
          text: "已提交甲",
        }),
        { ok: true },
      );
      // 现场确认为 submitted 的等价形态：claimed + deadline NULL + pending outbox
      const outboxSub = async () =>
        (
          await rows(
            "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
            tenant,
            roomId,
            subPoll.job.jobId,
          )
        )[0];
      const jobSub = async () =>
        (
          await rows("SELECT * FROM room_job WHERE id=$1", subPoll.job.jobId)
        )[0];
      const turnOf = async (requestId: string, index = 1) =>
        (
          await rows(
            `SELECT t.* FROM room_request_turn t JOIN room_request r
               ON r.tenant=t.tenant AND r.room=t.room AND r.id=t.request
             WHERE r.request_id=$1 AND t.turn_index=$2`,
            requestId,
            index,
          )
        )[0];
      assert.equal((await jobSub()).state, "claimed");
      assert.equal((await jobSub()).deadline, null);
      assert.equal((await outboxSub()).state, "pending");
      assert.equal((await outboxSub()).attempts, 0);
      assert.equal(await outboxSub().then((o: any) => o.channel), "feishu");
      assert.equal((await turnOf("sub-req-1")).state, "scheduled");
      const revSub0 = await rev(roomId);
      // append：recorded，不改写/不撤回，revision 不变，outbox/job/turn 原样
      const appendSub = await ctl(roomId, "dev", {
        topicId: tSub,
        requestId: "sub-append-1",
        action: "append",
        text: "已提交补充",
      });
      assert.equal(appendSub.code, "ok");
      assert.equal(appendSub.result!.outcome, "recorded");
      assert.equal(appendSub.result!.revision, revSub0);
      assert.equal(appendSub.receipt!.phase, "submitted");
      assert.equal(appendSub.receipt!.outcome, "recorded");
      assert.equal(appendSub.receipt!.invalidated, null);
      assert.equal(appendSub.receipt!.reissued, false);
      assert.equal(appendSub.receipt!.remainingTurns, 2);
      assert(appendSub.receipt!.notice.includes("已提交内容不回滚、不改写"));
      assert(appendSub.receipt!.notice.includes("待送达回执不变"));
      scanNotice(appendSub.receipt, "append submitted");
      // replace：recorded，旧记录保留，revision 不变
      const replaceSub = await ctl(roomId, "dev", {
        topicId: tSub,
        requestId: "sub-replace-1",
        action: "replace",
        text: "已提交替换",
      });
      assert.equal(replaceSub.code, "ok");
      assert.equal(replaceSub.result!.outcome, "recorded");
      assert.equal(replaceSub.result!.revision, revSub0);
      assert.equal(replaceSub.receipt!.phase, "submitted");
      assert(replaceSub.receipt!.notice.includes("已提交内容不撤回、不改写"));
      assert.equal(await rev(roomId), revSub0);
      assert.equal((await outboxSub()).state, "pending");
      assert.equal((await outboxSub()).attempts, 0);
      assert.equal((await outboxSub()).revision, revSub0);
      assert.equal((await jobSub()).state, "claimed");
      assert.equal((await jobSub()).deadline, null);
      // interrupt：uncertain，只核原回执；不取消、不重发、不新建 job
      const interruptSub = await ctl(roomId, "dev", {
        topicId: tSub,
        requestId: "sub-interrupt-1",
        action: "interrupt",
      });
      assert.equal(interruptSub.code, "uncertain");
      assert.equal(interruptSub.result!.code, "uncertain");
      assert.equal(interruptSub.result!.retry, "reconcile_receipt");
      assert.equal(interruptSub.result!.outcome, "uncertain");
      assert.equal(interruptSub.result!.revision, revSub0);
      const intSubReceipt = interruptSub.receipt!;
      assert.equal(intSubReceipt.phase, "submitted");
      assert.equal(intSubReceipt.outcome, "uncertain");
      assert.equal(intSubReceipt.resultCode, "uncertain");
      assert.equal(intSubReceipt.invalidated, null);
      assert.equal(intSubReceipt.reissued, false);
      assert(intSubReceipt.notice.includes("已提交内容不可撤回"));
      assert(intSubReceipt.notice.includes("当前回执：待送达"));
      assert(intSubReceipt.notice.includes("回执不明前不自动重发"));
      scanNotice(intSubReceipt, "interrupt submitted");
      assert.equal(await rev(roomId), revSub0, "submitted 打断不递增 revision");
      assert.equal((await outboxSub()).state, "pending");
      assert.equal((await jobSub()).state, "claimed");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            subReq.id,
          )
        )[0].n,
        1,
        "submitted 打断不新建 job",
      );
      // pause（成员 qa 也可暂停）：不取消已入队，revision 同步到 job/outbox
      const pauseSub = await ctl(roomId, "qa", {
        topicId: tSub,
        requestId: "sub-pause-1",
        action: "pause",
      });
      assert.equal(pauseSub.code, "ok");
      assert.equal(pauseSub.result!.outcome, "paused");
      const revSub1 = revSub0 + 1;
      assert.equal(pauseSub.result!.revision, revSub1);
      assert.equal(await rev(roomId), revSub1);
      const pauseSubReceipt = pauseSub.receipt!;
      assert.equal(pauseSubReceipt.phase, "submitted");
      assert.equal(pauseSubReceipt.outcome, "paused");
      assert.equal(pauseSubReceipt.invalidated, null);
      assert.equal(pauseSubReceipt.stagedUntilMs, undefined);
      assert(pauseSubReceipt.notice.includes("已提交内容不撤回"));
      assert(pauseSubReceipt.notice.includes("不自动取消已入队发送"));
      assert(pauseSubReceipt.notice.includes("当前回执：待送达"));
      scanNotice(pauseSubReceipt, "pause submitted");
      const roomSubRow = (
        await rows(
          "SELECT * FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          roomId,
        )
      )[0];
      assert.equal(roomSubRow.state, "paused");
      assert.equal(roomSubRow.reopen_required, false, "协作暂停不锁定房间");
      const reqSubPaused = (
        await rows("SELECT * FROM room_request WHERE id=$1", subReq.id)
      )[0];
      assert.equal(reqSubPaused.state, "paused");
      assert.equal(reqSubPaused.pause_reason, "member_paused");
      assert.equal((await outboxSub()).state, "pending", "pause 不取消已入队");
      assert.equal((await outboxSub()).revision, revSub1);
      assert.equal((await jobSub()).state, "claimed");
      assert.equal((await jobSub()).revision, revSub1);
      assert.equal((await turnOf("sub-req-1")).state, "scheduled");
      // 暂停期间 bridge 确认送达：只推进一次，不派发下一棒
      const deliveredText = await finishOutbox(roomId, subPoll.job.jobId);
      assert.equal(deliveredText, "【C · Codex】\n已提交甲");
      assert.equal((await outboxSub()).state, "delivered");
      assert.equal((await jobSub()).state, "delivered");
      const subTurn1 = await turnOf("sub-req-1", 1);
      assert.equal(subTurn1.state, "delivered");
      assert.equal(typeof subTurn1.seq, "number");
      assert.equal(await answerCount(tSub), 1);
      const reqSubAfter = (
        await rows("SELECT * FROM room_request WHERE id=$1", subReq.id)
      )[0];
      assert.equal(reqSubAfter.next_turn, 2, "游标只前进一次");
      assert.equal(reqSubAfter.state, "paused", "保持暂停，不自动完成/继续");
      assert.equal(
        (
          await rows(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].state,
        "paused",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            subReq.id,
          )
        )[0].n,
        1,
        "暂停期间不派发第二棒",
      );
      // 重复/迟到回执：不再推进、不重复扣次数、不重复公开
      await finishOutbox(roomId, subPoll.job.jobId);
      assert.equal(await answerCount(tSub), 1);
      const dupAdvance = await queue.transaction((tx) =>
        advanceCollabTx(tx, tenant, roomId, subPoll.job.jobId, "receipt"),
      );
      assert.equal(dupAdvance, false);
      assert.equal((await turnOf("sub-req-1", 1)).state, "delivered");
      assert.equal(
        (
          await rows(
            "SELECT next_turn FROM room_request WHERE id=$1",
            subReq.id,
          )
        )[0].next_turn,
        2,
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            subReq.id,
          )
        )[0].n,
        1,
      );
      // resume（房主）：不重发已提交/已送达，只派发待发的第二棒一次
      const resumeSub = await ctl(roomId, "dev", {
        topicId: tSub,
        requestId: "sub-resume-1",
        action: "resume",
      });
      assert.equal(resumeSub.code, "ok");
      assert.equal(resumeSub.result!.outcome, "reissued");
      assert.equal(resumeSub.result!.revision, revSub1 + 1);
      const resumeSubReceipt = resumeSub.receipt!;
      assert.equal(resumeSubReceipt.phase, "generating");
      assert.equal(resumeSubReceipt.outcome, "reissued");
      assert.equal(resumeSubReceipt.reissued, true);
      assert.equal(resumeSubReceipt.remainingTurns, 1);
      assert(resumeSubReceipt.notice.includes("按最新要求重新派发同一轮一次"));
      scanNotice(resumeSubReceipt, "resume generating");
      const subJobs2 = await rows(
        "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3 ORDER BY scheduled_at,id",
        tenant,
        roomId,
        subReq.id,
      );
      assert.equal(subJobs2.length, 2, "只重发待发的第二棒一次");
      const subJob2 = subJobs2.find((j: any) => j.id !== subPoll.job.jobId);
      assert.equal(subJob2.turn, 2);
      assert.equal(subJob2.state, "pending");
      assert.equal(subJob2.revision, revSub1 + 1);
      assert.equal(
        subJob2.agent_id,
        agentB,
        "第二棒由 B 的 Agent 以新 jobId 派发",
      );
      assert.deepEqual(
        subJob2.events.map((e: any) => e.text),
        ["已提交的题目", "已提交替换"],
        "第二棒使用最新替换要求且旧补充被取代",
      );
      assert.equal(
        (
          await rows(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].state,
        "active",
      );
      assert.equal(
        (
          await rows(
            "SELECT state,pause_reason FROM room_request WHERE id=$1",
            subReq.id,
          )
        )[0].pause_reason,
        null,
      );
      // 完成第二棒：送达后 completed，回复数仍只 2 条（每轮一条）
      const subPoll2 = await pollAgent(roomId, b, agentB);
      assert.equal(subPoll2.job.jobId, subJob2.id);
      assert.deepEqual(
        await resultRpc(roomId, b, agentB, subPoll2.job, {
          status: "ok",
          text: "已提交乙",
        }),
        { ok: true },
      );
      await finishOutbox(roomId, subJob2.id);
      const subDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", subReq.id)
      )[0];
      assert.equal(subDone.state, "completed");
      assert.equal(subDone.terminal, "independent_done");
      assert.equal(subDone.next_turn, 3);
      assert.equal(await answerCount(tSub), 2);
      const subTurns = await rows(
        "SELECT * FROM room_request_turn WHERE request=$1 ORDER BY turn_index",
        subReq.id,
      );
      assert.deepEqual(
        subTurns.map((t: any) => t.state),
        ["delivered", "delivered"],
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            subReq.id,
          )
        )[0].n,
        2,
        "已提交/已送达不重复扣次数：每轮仅各一个 job",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_event WHERE topic_id=$1 AND kind='answer'",
            tSub,
          )
        )[0].n,
        2,
      );
      console.log("submitted：记录不改写、暂停不取消已入队、送达确认一次通过");

      // ---------- 8. submitted + resume 不重发，待送达仍只确认一次 ----------
      const tSub2 = await newTopic(roomId, "已提交继续题");
      const sub2Q = await submit(roomId, "dev", {
        topicId: tSub2,
        requestId: "sub2-req-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "已提交继续题",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(sub2Q.code, "ok");
      const sub2Poll = await pollAgent(roomId, a, agentA);
      assert.deepEqual(
        await resultRpc(roomId, a, agentA, sub2Poll.job, {
          status: "ok",
          text: "已提交待继续",
        }),
        { ok: true },
      );
      const sub2Pause = await ctl(roomId, "dev", {
        topicId: tSub2,
        requestId: "sub2-pause-1",
        action: "pause",
      });
      assert.equal(sub2Pause.code, "ok");
      const revSub2Paused = await rev(roomId);
      const sub2Resume = await ctl(roomId, "dev", {
        topicId: tSub2,
        requestId: "sub2-resume-1",
        action: "resume",
      });
      assert.equal(sub2Resume.code, "ok");
      assert.equal(sub2Resume.result!.outcome, "preserved");
      assert.equal(sub2Resume.result!.revision, revSub2Paused + 1);
      assert.equal(sub2Resume.receipt!.phase, "submitted");
      assert.equal(sub2Resume.receipt!.reissued, false);
      assert(sub2Resume.receipt!.notice.includes("已提交内容不重发"));
      assert(sub2Resume.receipt!.notice.includes("核对原回执"));
      assert.equal(await rev(roomId), revSub2Paused + 1);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=(SELECT id FROM room_request WHERE request_id='sub2-req-1')",
          )
        )[0].n,
        1,
        "resume 不重发已提交 job",
      );
      const sub2Outbox = (
        await rows(
          "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          roomId,
          sub2Poll.job.jobId,
        )
      )[0];
      assert.equal(sub2Outbox.state, "pending");
      assert.equal(
        sub2Outbox.revision,
        revSub2Paused + 1,
        "resume 同步 revision",
      );
      await finishOutbox(roomId, sub2Poll.job.jobId);
      assert.equal(await answerCount(tSub2), 1);
      assert.equal(
        (
          await rows(
            "SELECT state FROM room_request WHERE request_id='sub2-req-1'",
          )
        )[0].state,
        "completed",
      );
      // 重复回执不重复公开
      await finishOutbox(roomId, sub2Poll.job.jobId);
      assert.equal(await answerCount(tSub2), 1);
      console.log("submitted + resume：沿用原 job，不重发且只确认一次通过");

      // ---------- 9. previewing（人工草稿） × 六动作 ----------
      const tPrev = await newTopic(roomId, "草稿题");
      const prevQ = await submit(roomId, "dev", {
        topicId: tPrev,
        requestId: "prev-req-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "人工草稿题",
        targets: [{ uid: "qa" }],
      });
      assert.equal(prevQ.code, "ok");
      const prevReq = (
        await rows("SELECT * FROM room_request WHERE request_id='prev-req-1'")
      )[0];
      assert.equal((await turnOf("prev-req-1")).state, "awaiting_human");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            prevReq.id,
          )
        )[0].n,
        0,
        "人工目标不派 Agent job",
      );
      const revPrev0 = await rev(roomId);
      const appendPrev = await ctl(roomId, "dev", {
        topicId: tPrev,
        requestId: "prev-append-1",
        action: "append",
        text: "草稿补充",
      });
      assert.equal(appendPrev.code, "ok");
      assert.equal(appendPrev.result!.outcome, "kept");
      assert.equal(appendPrev.result!.revision, revPrev0);
      assert.equal(appendPrev.receipt!.phase, "previewing");
      assert(appendPrev.receipt!.notice.includes("当前草稿保留但不含最新补充"));
      const replacePrev = await ctl(roomId, "dev", {
        topicId: tPrev,
        requestId: "prev-replace-1",
        action: "replace",
        text: "草稿替换",
      });
      assert.equal(replacePrev.code, "ok");
      assert.equal(replacePrev.result!.outcome, "kept");
      assert.equal(replacePrev.result!.revision, revPrev0);
      assert(
        replacePrev.receipt!.notice.includes(
          "当前草稿保留并标明依据被替换的旧要求",
        ),
      );
      assert.equal((await turnOf("prev-req-1")).state, "awaiting_human");
      assert.equal(
        await rev(roomId),
        revPrev0,
        "append/replace 不递增 revision",
      );
      // 旁听与非当前目标成员不可打断；当前草稿所有者 qa 可打断自己的草稿
      const opsInterrupt = await ctl(roomId, "ops", {
        topicId: tPrev,
        requestId: "prev-interrupt-ops",
        action: "interrupt",
      });
      assert.equal(
        opsInterrupt.code,
        "denied",
        "非当前轮次目标/非房主不可打断",
      );
      const interruptPrev = await ctl(roomId, "qa", {
        topicId: tPrev,
        requestId: "prev-interrupt-1",
        action: "interrupt",
      });
      assert.equal(interruptPrev.code, "ok");
      assert.equal(interruptPrev.result!.outcome, "discarded");
      assert.equal(interruptPrev.result!.revision, revPrev0 + 1);
      const intPrevReceipt = interruptPrev.receipt!;
      assert.equal(intPrevReceipt.phase, "previewing");
      assert.equal(intPrevReceipt.outcome, "discarded");
      assert.equal(intPrevReceipt.reissued, false);
      assert.deepEqual(intPrevReceipt.invalidated, { uid: "qa" });
      assert(intPrevReceipt.notice.includes("正常取消（打断作废），非拦截"));
      assert(intPrevReceipt.notice.includes("草稿已作废"));
      assert(intPrevReceipt.notice.includes("请丢弃后按最新要求重答一次"));
      scanNotice(intPrevReceipt, "interrupt previewing");
      assert.equal(
        (await turnOf("prev-req-1")).state,
        "awaiting_human",
        "服务端不存储/不删除本机草稿，轮次保持待人工",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            prevReq.id,
          )
        )[0].n,
        0,
        "previewing 打断不新建 job",
      );
      const revPrev1 = await rev(roomId);
      // pause（任意 active 成员 ops）：草稿暂存，给出最早暂存期限
      const pausePrev = await ctl(roomId, "ops", {
        topicId: tPrev,
        requestId: "prev-pause-1",
        action: "pause",
      });
      assert.equal(pausePrev.code, "ok");
      assert.equal(pausePrev.result!.outcome, "paused");
      assert.equal(pausePrev.result!.revision, revPrev1 + 1);
      const pausePrevReceipt = pausePrev.receipt!;
      assert.equal(pausePrevReceipt.phase, "previewing");
      assert.equal(pausePrevReceipt.outcome, "paused");
      assert.equal(typeof pausePrevReceipt.stagedUntilMs, "number");
      assert(pausePrevReceipt.notice.includes("暂存至"));
      assert(pausePrevReceipt.notice.includes("不自动提交"));
      assert(pausePrevReceipt.notice.includes("零新提交"));
      scanNotice(pausePrevReceipt, "pause previewing");
      const roomExpiresMs = Number(
        (
          await rows(
            "SELECT extract(epoch from expires)*1000 AS ms FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].ms,
      );
      const deviceBExpiresMs = Number(
        (
          await rows(
            "SELECT extract(epoch from expires)*1000 AS ms FROM duet_device WHERE tenant=$1 AND id=$2",
            tenant,
            b.id,
          )
        )[0].ms,
      );
      assert(
        pausePrevReceipt.stagedUntilMs! <=
          Math.min(roomExpiresMs, deviceBExpiresMs) + 5,
        "暂存期限取房间/设备/个人授权期限的最早值",
      );
      assert(pausePrevReceipt.stagedUntilMs! > Date.now() - 1000);
      // 暂停期间零提交：直接提交被 closed 拒绝，且不落任何草稿正文
      const blockedAnswer = await queue.deliverHumanAnswer({
        roomId,
        uid: "qa",
        text: "废稿正文-secret",
        requestUid: prevReq.id,
        turnIndex: 1,
      });
      assert.equal(blockedAnswer.code, "closed", "暂停期间零提交");
      assert.equal(await answerCount(tPrev), 0, "暂停期间零提交且不公开正文");
      assert.equal(
        (await eventRows(tPrev)).filter((e: any) => e.kind === "answer").length,
        0,
        "被拒提交不公开正文",
      );
      const leaked = (
        await rows(
          `SELECT (SELECT count(*)::int FROM room_event WHERE text LIKE '%废稿正文-secret%' OR coalesce(public_text,'') LIKE '%废稿正文-secret%') AS events,
                  (SELECT count(*)::int FROM room_control WHERE result::text LIKE '%废稿正文-secret%' OR receipt::text LIKE '%废稿正文-secret%') AS controls,
                  (SELECT count(*)::int FROM room_outbox WHERE text LIKE '%废稿正文-secret%') AS outbox,
                  (SELECT count(*)::int FROM room_request WHERE snapshot::text LIKE '%废稿正文-secret%') AS requests`,
        )
      )[0];
      assert.deepEqual(leaked, {
        events: 0,
        controls: 0,
        outbox: 0,
        requests: 0,
      });
      // resume（房主）：重核有效，草稿 kept 可提交一次，不自动补发
      const resumePrev = await ctl(roomId, "dev", {
        topicId: tPrev,
        requestId: "prev-resume-1",
        action: "resume",
      });
      assert.equal(resumePrev.code, "ok");
      assert.equal(resumePrev.result!.outcome, "kept");
      assert.equal(resumePrev.result!.revision, revPrev1 + 2);
      const resumePrevReceipt = resumePrev.receipt!;
      assert.equal(resumePrevReceipt.phase, "previewing");
      assert.equal(resumePrevReceipt.outcome, "kept");
      assert.equal(resumePrevReceipt.reissued, false);
      assert.equal(typeof resumePrevReceipt.stagedUntilMs, "number");
      assert(resumePrevReceipt.notice.includes("暂存草稿复核有效，可提交一次"));
      assert(resumePrevReceipt.notice.includes("不自动补发"));
      scanNotice(resumePrevReceipt, "resume previewing");
      assert.equal((await turnOf("prev-req-1")).state, "awaiting_human");
      // 恢复后人工可提交一次；重复同文本为 replayed，不新增公开答复
      const humanAnswer = await queue.deliverHumanAnswer({
        roomId,
        uid: "qa",
        text: "人工最终答复",
        requestUid: prevReq.id,
        turnIndex: 1,
      });
      assert.equal(humanAnswer.code, "ok");
      assert.equal(typeof humanAnswer.seq, "number");
      const humanReplay = await queue.deliverHumanAnswer({
        roomId,
        uid: "qa",
        text: "人工最终答复",
        requestUid: prevReq.id,
        turnIndex: 1,
      });
      assert.equal(humanReplay.code, "replayed");
      assert.equal(humanReplay.seq, humanAnswer.seq);
      assert.equal(
        (await eventRows(tPrev)).filter((e: any) => e.kind === "answer").length,
        1,
      );
      assert.equal((await turnOf("prev-req-1")).state, "delivered");
      const prevDone = (
        await rows("SELECT * FROM room_request WHERE id=$1", prevReq.id)
      )[0];
      assert.equal(prevDone.state, "completed");
      console.log("previewing：不改稿不泄稿、暂停零提交、继续可提交一次通过");

      // ---------- 10. delivered（已送达）不改写、不重复扣次数 ----------
      const revPrevDone = await rev(roomId);
      const answerSeqPrev = (await eventRows(tPrev)).filter(
        (e: any) => e.kind === "answer",
      ).length;
      const interruptDone = await ctl(roomId, "dev", {
        topicId: tPrev,
        requestId: "done-interrupt-1",
        action: "interrupt",
      });
      assert.equal(interruptDone.code, "ok");
      assert.equal(interruptDone.result!.outcome, "preserved");
      assert.equal(interruptDone.result!.revision, revPrevDone);
      assert.equal(interruptDone.receipt!.reissued, false);
      assert.equal(interruptDone.receipt!.invalidated, null);
      assert(interruptDone.receipt!.notice.includes("无在途草稿"));
      assert(interruptDone.receipt!.notice.includes("不新建轮次"));
      assert.equal(await rev(roomId), revPrevDone);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            prevReq.id,
          )
        )[0].n,
        0,
        "delivered 打断不新建 job/轮次",
      );
      const appendDone = await ctl(roomId, "dev", {
        topicId: tPrev,
        requestId: "done-append-1",
        action: "append",
        text: "送达后补充",
      });
      assert.equal(appendDone.code, "ok");
      assert.equal(appendDone.result!.outcome, "recorded");
      assert(appendDone.receipt!.notice.includes("无在途草稿"));
      assert(appendDone.receipt!.notice.includes("从下一次生成生效"));
      assert.equal(await rev(roomId), revPrevDone);
      assert.equal(
        (await eventRows(tPrev)).filter((e: any) => e.kind === "answer").length,
        answerSeqPrev,
        "已送达原文不改写、不撤回",
      );
      // 构造当前游标停在已送达轮次的状态，验证 delivered 分支：不新建轮次
      const prevSaved = (
        await rows(
          "SELECT state,next_turn FROM room_request WHERE id=$1",
          prevReq.id,
        )
      )[0];
      await sql(
        "UPDATE room_request SET state='active',next_turn=1 WHERE tenant=$1 AND id=$2",
        tenant,
        prevReq.id,
      );
      const deliveredBefore = {
        rev: await rev(roomId),
        events: (await eventRows(tPrev)).length,
        jobs: (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            prevReq.id,
          )
        )[0].n,
      };
      const interruptOnDelivered = await ctl(roomId, "dev", {
        topicId: tPrev,
        requestId: "done-interrupt-2",
        action: "interrupt",
      });
      assert.equal(interruptOnDelivered.code, "ok");
      assert.equal(interruptOnDelivered.result!.outcome, "preserved");
      assert.equal(interruptOnDelivered.receipt!.phase, "delivered");
      assert.equal(interruptOnDelivered.result!.revision, deliveredBefore.rev);
      assert(
        interruptOnDelivered.receipt!.notice.includes(
          "已送达内容保持不变，不新建轮次",
        ),
      );
      assert.equal(await rev(roomId), deliveredBefore.rev);
      assert.equal((await eventRows(tPrev)).length, deliveredBefore.events);
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            prevReq.id,
          )
        )[0].n,
        deliveredBefore.jobs,
      );
      const appendOnDelivered = await ctl(roomId, "dev", {
        topicId: tPrev,
        requestId: "done-append-2",
        action: "append",
        text: "已送达补充",
      });
      assert.equal(appendOnDelivered.code, "ok");
      assert.equal(appendOnDelivered.result!.outcome, "recorded");
      assert.equal(appendOnDelivered.receipt!.phase, "delivered");
      assert(appendOnDelivered.receipt!.notice.includes("已送达原文不改写"));
      assert.equal(
        (
          await rows(
            "SELECT next_turn FROM room_request WHERE id=$1",
            prevReq.id,
          )
        )[0].next_turn,
        1,
        "delivered 控制不移动游标",
      );
      await sql(
        "UPDATE room_request SET state=$3,next_turn=$4 WHERE tenant=$1 AND id=$2",
        tenant,
        prevReq.id,
        prevSaved.state,
        prevSaved.next_turn,
      );
      console.log("delivered：不改写不重复扣次数、不自动加轮通过");

      // ---------- 11. generating 暂停/继续：暂存期限、过期拒绝、复核失效 ----------
      const tExp = await newTopic(roomId, "暂存到期题");
      const expQ = await submit(roomId, "dev", {
        topicId: tExp,
        requestId: "exp-req-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "暂存到期题",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(expQ.code, "ok");
      const expReq = (
        await rows("SELECT * FROM room_request WHERE request_id='exp-req-1'")
      )[0];
      const expPoll = await pollAgent(roomId, a, agentA);
      assert(expPoll.job);
      const revExp0 = await rev(roomId);
      // 把目标设备授权期限缩到 1.2 秒，暂存期限应取该最早值
      await sql(
        "UPDATE duet_device SET expires=clock_timestamp()+interval '1200 ms' WHERE tenant=$1 AND id=$2",
        tenant,
        a.id,
      );
      const shortExpiry = Number(
        (
          await rows(
            "SELECT extract(epoch from expires)*1000 AS ms FROM duet_device WHERE tenant=$1 AND id=$2",
            tenant,
            a.id,
          )
        )[0].ms,
      );
      const pauseExp = await ctl(roomId, "dev", {
        topicId: tExp,
        requestId: "exp-pause-1",
        action: "pause",
      });
      assert.equal(pauseExp.code, "ok");
      assert.equal(pauseExp.result!.outcome, "paused");
      assert.equal(pauseExp.result!.revision, revExp0 + 1);
      const pauseExpReceipt = pauseExp.receipt!;
      assert.equal(pauseExpReceipt.phase, "generating");
      assert.equal(typeof pauseExpReceipt.stagedUntilMs, "number");
      assert(
        pauseExpReceipt.stagedUntilMs! <= shortExpiry + 5,
        "暂存期限取 job/房间/设备/个人授权期限最早值",
      );
      assert(pauseExpReceipt.notice.includes("暂存至"));
      assert(pauseExpReceipt.notice.includes("正常取消（暂停取消），非拦截"));
      assert(pauseExpReceipt.notice.includes("已停止派发"));
      scanNotice(pauseExpReceipt, "pause generating");
      const expJobPaused = (
        await rows(
          "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3",
          tenant,
          roomId,
          expReq.id,
        )
      )[0];
      assert.equal(expJobPaused.state, "cancelled");
      const expTurnPaused = await turnOf("exp-req-1");
      assert.equal(expTurnPaused.state, "pending");
      assert.equal(expTurnPaused.job_id, null);
      assert.equal(expTurnPaused.cancel_reason, "paused");
      assert.equal(expTurnPaused.reissue_count, 0, "暂停不消耗重答次数");
      const revExpPaused = await rev(roomId);
      // 等暂存期限过去；继续前复核失效则保持暂停、不自动补发、不递增 revision
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const resumeExpired = await ctl(roomId, "dev", {
        topicId: tExp,
        requestId: "exp-resume-1",
        action: "resume",
      });
      assert.equal(resumeExpired.code, "ok");
      assert.equal(resumeExpired.result!.outcome, "preserved");
      assert.equal(resumeExpired.result!.revision, revExpPaused);
      assert.equal(resumeExpired.receipt!.reissued, false);
      assert(
        resumeExpired.receipt!.notice.includes("暂存已过期") ||
          resumeExpired.receipt!.notice.includes("复核未通过"),
        "暂存过期后继续被拒：" + resumeExpired.receipt!.notice,
      );
      assert(resumeExpired.receipt!.notice.includes("不自动补发"));
      scanNotice(resumeExpired.receipt, "resume expired");
      assert.equal(await rev(roomId), revExpPaused, "失效继续不递增 revision");
      assert.equal(
        (
          await rows(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].state,
        "paused",
      );
      assert.equal(
        (await rows("SELECT state FROM room_request WHERE id=$1", expReq.id))[0]
          .state,
        "paused",
        "失效后仍保持暂停",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            expReq.id,
          )
        )[0].n,
        1,
        "失效继续不新建 job",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_event WHERE topic_id=$1",
            tExp,
          )
        )[0].n,
        2,
        "失效继续不写新公开事件（仅 question + pause）",
      );
      // 恢复设备授权后，暂存过期也禁止直接提交旧任务：旧 job 已 cancelled，结果被 409 拒绝
      await sql(
        "UPDATE duet_device SET expires=clock_timestamp()+interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        a.id,
      );
      await resultRpc(
        roomId,
        a,
        agentA,
        expPoll.job,
        { status: "ok", text: "过期直接提交" },
        409,
      );
      assert.equal(await answerCount(tExp), 0, "过期后不得公开正文");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_outbox WHERE room=$1 AND id=$2",
            roomId,
            expPoll.job.jobId,
          )
        )[0].n,
        0,
        "过期后不产生新 outbox",
      );
      // 房主重新继续：以新 jobId 只派发同一轮一次
      const resumeExpOk = await ctl(roomId, "dev", {
        topicId: tExp,
        requestId: "exp-resume-2",
        action: "resume",
      });
      assert.equal(resumeExpOk.code, "ok");
      assert.equal(resumeExpOk.result!.outcome, "reissued");
      assert.equal(resumeExpOk.result!.revision, revExpPaused + 1);
      const resumeExpReceipt = resumeExpOk.receipt!;
      assert.equal(resumeExpReceipt.phase, "generating");
      assert.equal(resumeExpReceipt.reissued, true);
      assert(resumeExpReceipt.notice.includes("重新派发同一轮一次"));
      assert(resumeExpReceipt.notice.includes("不重复已扣次数"));
      const expJobs = await rows(
        "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3 ORDER BY scheduled_at,id",
        tenant,
        roomId,
        expReq.id,
      );
      assert.equal(expJobs.length, 2, "继续只重发同一轮一次");
      const expJob2 = expJobs.find((j: any) => j.id !== expPoll.job.jobId);
      assert.equal(expJob2.turn, 1);
      assert.equal(expJob2.state, "pending");
      assert.equal(expJob2.revision, revExpPaused + 1);
      assert.equal(
        (await turnOf("exp-req-1")).job_id,
        expJob2.id,
        "同一 turn 换新 jobId",
      );
      const expPoll2 = await pollAgent(roomId, a, agentA);
      assert.equal(expPoll2.job.jobId, expJob2.id);
      assert.deepEqual(
        await resultRpc(roomId, a, agentA, expPoll2.job, {
          status: "ok",
          text: "继续后的答复",
        }),
        { ok: true },
      );
      await finishOutbox(roomId, expJob2.id);
      assert.equal(await answerCount(tExp), 1);
      assert.equal(
        (await rows("SELECT state FROM room_request WHERE id=$1", expReq.id))[0]
          .state,
        "completed",
      );
      // 目标复核失效（Agent 暂停）：继续返回固定失效说明，保持暂停不补发
      const tInv = await newTopic(roomId, "复核失效题");
      const invQ = await submit(roomId, "dev", {
        topicId: tInv,
        requestId: "inv-req-1",
        expectedRevision: await rev(roomId),
        mode: "solo",
        question: "复核失效题",
        targets: [{ uid: "dev", agentId: agentA }],
      });
      assert.equal(invQ.code, "ok");
      const invReq = (
        await rows("SELECT * FROM room_request WHERE request_id='inv-req-1'")
      )[0];
      const invPoll = await pollAgent(roomId, a, agentA);
      const invPause = await ctl(roomId, "dev", {
        topicId: tInv,
        requestId: "inv-pause-1",
        action: "pause",
      });
      assert.equal(invPause.code, "ok");
      const revInvPaused = await rev(roomId);
      await sql(
        "UPDATE room_agent SET state='paused' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
        tenant,
        roomId,
        agentA,
      );
      const resumeInvalid = await ctl(roomId, "dev", {
        topicId: tInv,
        requestId: "inv-resume-1",
        action: "resume",
      });
      assert.equal(resumeInvalid.code, "ok");
      assert.equal(resumeInvalid.result!.outcome, "preserved");
      assert(resumeInvalid.result!.revision, revInvPaused);
      assert.equal(resumeInvalid.receipt!.reissued, false, "失效不重发");
      assert(resumeInvalid.receipt!.notice.includes("复核未通过"));
      assert(resumeInvalid.receipt!.notice.includes("暂存已失效"));
      assert(resumeInvalid.receipt!.notice.includes("不自动补发"));
      scanNotice(resumeInvalid.receipt, "resume invalid");
      assert.equal(await rev(roomId), revInvPaused);
      assert.equal(
        (
          await rows(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].state,
        "paused",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE request=$1",
            invReq.id,
          )
        )[0].n,
        1,
      );
      await sql(
        "UPDATE room_agent SET state='active' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
        tenant,
        roomId,
        agentA,
      );
      const resumeInvOk = await ctl(roomId, "dev", {
        topicId: tInv,
        requestId: "inv-resume-2",
        action: "resume",
      });
      assert.equal(resumeInvOk.code, "ok");
      assert.equal(resumeInvOk.result!.outcome, "reissued");
      assert.equal(resumeInvOk.receipt!.reissued, true);
      const invJobs = await rows(
        "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 AND request=$3",
        tenant,
        roomId,
        invReq.id,
      );
      assert.equal(invJobs.length, 2);
      const invJob2 = invJobs.find((j: any) => j.id !== invPoll.job.jobId);
      const invPoll2 = await pollAgent(roomId, a, agentA);
      assert.equal(invPoll2.job.jobId, invJob2.id);
      assert.deepEqual(
        await resultRpc(roomId, a, agentA, invPoll2.job, {
          status: "ok",
          text: "复核恢复后的答复",
        }),
        { ok: true },
      );
      await finishOutbox(roomId, invJob2.id);
      assert.equal(await answerCount(tInv), 1);
      console.log(
        "generating 暂停/继续：暂存最早值、过期/失效拒绝、恢复仅重发一次通过",
      );

      // ---------- 12. 无在途请求 / 已 active：仅固定提示，不建轮次 ----------
      const tIdle = await newTopic(roomId, "空闲题");
      const revIdle0 = await rev(roomId);
      const idleAppend = await ctl(roomId, "dev", {
        topicId: tIdle,
        requestId: "idle-append-1",
        action: "append",
        text: "空闲补充",
      });
      assert.equal(idleAppend.code, "ok");
      assert.equal(idleAppend.result!.outcome, "recorded");
      assert.equal(idleAppend.result!.revision, revIdle0);
      assert(idleAppend.receipt!.notice.includes("无在途草稿：补充已记录"));
      assert.equal(idleAppend.receipt!.next, null);
      assert.equal(idleAppend.receipt!.remainingTurns, 0);
      const idleInterrupt = await ctl(roomId, "dev", {
        topicId: tIdle,
        requestId: "idle-interrupt-1",
        action: "interrupt",
      });
      assert.equal(idleInterrupt.code, "ok");
      assert.equal(idleInterrupt.result!.outcome, "preserved");
      assert(idleInterrupt.receipt!.notice.includes("无在途草稿"));
      assert(idleInterrupt.receipt!.notice.includes("不新建轮次"));
      assert.equal(await rev(roomId), revIdle0);
      assert.equal(
        (await eventRows(tIdle)).filter((e: any) => e.kind === "interrupt")
          .length,
        0,
        "无请求打断不写公开事件",
      );
      const idleResumeActive = await ctl(roomId, "dev", {
        topicId: tIdle,
        requestId: "idle-resume-active",
        action: "resume",
      });
      assert.equal(idleResumeActive.code, "ok");
      assert.equal(idleResumeActive.result!.outcome, "preserved");
      assert.equal(idleResumeActive.result!.revision, revIdle0);
      assert(idleResumeActive.receipt!.notice.includes("房间未暂停，无需继续"));
      assert(idleResumeActive.receipt!.notice.includes("不重复派发"));
      // 无请求时 pause 仍作用于房间；resume 重新开房且不建轮次
      const idlePause = await ctl(roomId, "ops", {
        topicId: tIdle,
        requestId: "idle-pause-1",
        action: "pause",
      });
      assert.equal(idlePause.code, "ok");
      assert.equal(idlePause.result!.outcome, "paused");
      assert.equal(idlePause.result!.revision, revIdle0 + 1);
      assert.equal(
        (
          await rows(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].state,
        "paused",
      );
      const idleResume = await ctl(roomId, "dev", {
        topicId: tIdle,
        requestId: "idle-resume-1",
        action: "resume",
      });
      assert.equal(idleResume.code, "ok");
      assert.equal(idleResume.result!.outcome, "continued");
      assert.equal(idleResume.result!.revision, revIdle0 + 2);
      assert.equal(idleResume.receipt!.next, null);
      assert.equal(idleResume.receipt!.reissued, false, "继续无请求不重发");
      assert(idleResume.receipt!.notice.includes("无需继续：当前没有在途请求"));
      assert.equal(
        (
          await rows(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].state,
        "active",
      );
      const idleResumeEvent = (await eventRows(tIdle)).find(
        (e: any) => e.kind === "resume",
      );
      assert(idleResumeEvent);
      assert.equal(idleResumeEvent.author_uid, "dev");
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_request WHERE room=$1 AND state IN ('active','paused','draft')",
            roomId,
          )
        )[0].n,
        0,
        "无请求继续不新建请求/轮次",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_job WHERE room=$1 AND state IN ('pending','claimed')",
            roomId,
          )
        )[0].n,
        0,
        "无请求继续不新建 job",
      );
      console.log("无在途请求与已 active：固定提示且不新建轮次通过");

      // ---------- 13. HTTP 路由、旧客户端降级与旧命令不变 ----------
      const tHttp = await newTopic(roomId, "接口题");
      const httpRev = await rev(roomId);
      const postControl = (headers: any, payload: any) =>
        app.inject({
          method: "POST",
          url: "/rooms/" + roomId + "/controls",
          headers,
          payload,
        });
      const httpBody = {
        agentsV2: true,
        collabV1: true,
        control: {
          roomId,
          topicId: tHttp,
          requestId: "http-append-1",
          expectedRevision: httpRev,
          action: "append",
          text: "HTTP 补充",
        },
      };
      const httpOk = await postControl(devHeaders, httpBody);
      assert.equal(httpOk.statusCode, 200, httpOk.body);
      const httpJson = httpOk.json();
      assert.equal(httpJson.result.code, "ok");
      assert.equal(httpJson.result.outcome, "recorded");
      assert.equal(httpJson.result.revision, httpRev);
      assert.equal(httpJson.receipt.action, "append");
      assert(httpJson.receipt.notice.includes("无在途草稿"));
      assert.equal(
        (await eventRows(tHttp)).filter((e: any) => e.kind === "append").length,
        1,
      );
      // HTTP 重放同样返回原结果与原回执，不新增事件
      const httpReplay = await postControl(devHeaders, httpBody);
      assert.equal(httpReplay.statusCode, 200, httpReplay.body);
      assert.deepEqual(httpReplay.json().result, httpJson.result);
      assert.deepEqual(httpReplay.json().receipt, httpJson.receipt);
      assert.equal(
        (await eventRows(tHttp)).filter((e: any) => e.kind === "append").length,
        1,
      );
      // stale_revision / conflict 映射 409 且无副作用
      const httpStale = await postControl(devHeaders, {
        ...httpBody,
        control: {
          ...httpBody.control,
          requestId: "http-stale-1",
          expectedRevision: httpRev + 9,
        },
      });
      assert.equal(httpStale.statusCode, 409, httpStale.body);
      assert.equal(httpStale.json().result.code, "stale_revision");
      assert.equal(httpStale.json().receipt, undefined);
      const httpConflict = await postControl(devHeaders, {
        ...httpBody,
        control: { ...httpBody.control, text: "HTTP 异载荷" },
      });
      assert.equal(httpConflict.statusCode, 409, httpConflict.body);
      assert.equal(httpConflict.json().result.code, "conflict");
      assert.equal(await rev(roomId), httpRev);
      assert.equal(
        (await eventRows(tHttp)).filter((e: any) => e.kind === "append").length,
        1,
      );
      // 严格 body：缺 collabV1、非 true、额外字段、非法控制一律 400
      for (const bad of [
        { agentsV2: true, control: httpBody.control },
        { agentsV2: true, collabV1: false, control: httpBody.control },
        { ...httpBody, collabV1: true, tid: "tid-secret" },
        { ...httpBody, control: { ...httpBody.control, action: "rewrite" } },
        { ...httpBody, control: { ...httpBody.control, action: "pause" } },
      ]) {
        const res = await postControl(devHeaders, bad);
        assert.equal(res.statusCode, 400, JSON.stringify(bad) + " " + res.body);
      }
      // 未授权/无房：404 空体；无 cookie、伪造房间
      const httpAnon = await postControl(
        { host: "127.0.0.1", origin, "x-wb-csrf": "x" },
        httpBody,
      );
      assert.equal(httpAnon.statusCode, 404, httpAnon.body);
      assert.equal(httpAnon.body, "");
      const ghostRoom = randomUUID();
      const httpGhost = await postControl(devHeaders, {
        ...httpBody,
        control: {
          ...httpBody.control,
          roomId: ghostRoom,
          requestId: "http-ghost-1",
        },
      });
      assert.equal(httpGhost.statusCode, 404, httpGhost.body);
      assert.equal(httpGhost.body, "");
      // 成员 qa 不能 end：409 denied，房间仍 active 且无副作用
      const httpDenied = await postControl(qaHeaders, {
        agentsV2: true,
        collabV1: true,
        control: {
          roomId,
          topicId: tHttp,
          requestId: "http-end-qa",
          expectedRevision: httpRev,
          action: "end",
        },
      });
      assert.equal(httpDenied.statusCode, 409, httpDenied.body);
      assert.equal(httpDenied.json().result.code, "denied");
      assert.equal(await rev(roomId), httpRev);
      assert.equal(
        (
          await rows(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].state,
        "active",
      );
      // 旧客户端降级：开关关闭时路由 404 空体，不写任何事件
      delete process.env.WB_ROOM_COLLAB_V1;
      const httpOff = await postControl(devHeaders, {
        ...httpBody,
        control: {
          ...httpBody.control,
          requestId: "http-off-1",
          text: "关闭补充",
        },
      });
      assert.equal(httpOff.statusCode, 404, httpOff.body);
      assert.equal(httpOff.body, "");
      assert.equal(
        (await eventRows(tHttp)).filter((e: any) => e.kind === "append").length,
        1,
      );
      assert.equal(await rev(roomId), httpRev);
      process.env.WB_ROOM_COLLAB_V1 = "true";
      // 旧 /messages 与 /events 路由完全不变：旧“暂停/继续”仍按旧合同
      const legacyPause = await app.inject({
        method: "POST",
        url: "/rooms/" + roomId + "/messages",
        headers: devHeaders,
        payload: { clientMessageId: "legacy-pause-1", kind: "pause" },
      });
      assert.equal(legacyPause.statusCode, 200, legacyPause.body);
      assert.equal(legacyPause.json().code, "paused");
      // 旧暂停会暂停房间且不写 room_control
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_control WHERE room=$1 AND action='pause' AND actor_uid='dev' AND source_seq IS NULL AND result->>'code'='ok' AND request_id LIKE 'legacy%'",
            roomId,
          )
        )[0].n,
        0,
        "旧命令不写控制回执表",
      );
      const legacyResume = await app.inject({
        method: "POST",
        url: "/rooms/" + roomId + "/messages",
        headers: devHeaders,
        payload: { clientMessageId: "legacy-resume-1", kind: "resume" },
      });
      assert.equal(legacyResume.statusCode, 200, legacyResume.body);
      assert.equal(legacyResume.json().code, "resumed");
      const legacyEvents = await app.inject({
        method: "GET",
        url: "/rooms/" + roomId + "/events?after=0&limit=5",
        headers: devHeaders,
      });
      assert.equal(legacyEvents.statusCode, 200, legacyEvents.body);
      assert(Array.isArray(legacyEvents.json().items));
      // 清空旧命令产生的群通知，避免遗留 pending outbox
      for (let i = 0; i < 20; i++) {
        await fresh();
        const q = bridge();
        const ref = await q.next("group");
        if (!ref) break;
        const claimed = await q.transition("group", ref, roster, "claim");
        if (!claimed) break;
        await q.transition("group", ref, roster, "check", claimed.attempts);
        await q.transition(
          "group",
          ref,
          roster,
          "finish",
          claimed.attempts,
          "receipt",
        );
      }
      console.log("HTTP 路由、严格校验、降级 404 与旧命令不变通过");

      // ---------- 14. end：submitted 待核对、ended 后 closed、generating 取消 ----------
      const endRoom = await openRoom("end-chat");
      const eRoom = endRoom.roomId;
      const tEnd = await newTopic(eRoom, "结束已提交题");
      const endQ = await submit(eRoom, "dev", {
        topicId: tEnd,
        requestId: "end-req-1",
        expectedRevision: await rev(eRoom),
        mode: "independent",
        question: "结束题",
        targets: [
          { uid: "dev", agentId: endRoom.agentA },
          { uid: "qa", agentId: endRoom.agentB },
        ],
      });
      assert.equal(endQ.code, "ok");
      const endReq = (
        await rows("SELECT * FROM room_request WHERE request_id='end-req-1'")
      )[0];
      const endPoll = await pollAgent(eRoom, a, endRoom.agentA);
      assert(endPoll.job);
      assert.deepEqual(
        await resultRpc(eRoom, a, endRoom.agentA, endPoll.job, {
          status: "ok",
          text: "结束前已提交",
        }),
        { ok: true },
      );
      // 模拟已尝试发送一次但仍待送达：attempts=1, pending
      await claimOutbox(eRoom, endPoll.job.jobId, "end-chat");
      const endOutboxBefore = (
        await rows(
          "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          eRoom,
          endPoll.job.jobId,
        )
      )[0];
      assert.equal(endOutboxBefore.state, "pending");
      assert.equal(endOutboxBefore.attempts, 1);
      const revEnd0 = await rev(eRoom);
      const endRes = await ctl(eRoom, "dev", {
        topicId: tEnd,
        requestId: "end-1",
        action: "end",
      });
      assert.equal(endRes.code, "uncertain");
      assert.equal(endRes.result!.code, "uncertain");
      assert.equal(endRes.result!.retry, "reconcile_receipt");
      assert.equal(endRes.result!.outcome, "uncertain");
      assert.equal(endRes.result!.revision, revEnd0 + 1);
      const endReceipt = endRes.receipt!;
      assert.equal(endReceipt.phase, "submitted");
      assert.equal(endReceipt.resultCode, "uncertain");
      assert.equal(endReceipt.outcome, "uncertain");
      assert(endReceipt.notice.includes("已结束"));
      assert(endReceipt.notice.includes("待人工核对"));
      assert(endReceipt.notice.includes("不可恢复"));
      scanNotice(endReceipt, "end submitted");
      scan(endReceipt, "end submitted receipt");
      assert.equal(await rev(eRoom), revEnd0 + 1);
      const endRoomRow = (
        await rows(
          "SELECT * FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          eRoom,
        )
      )[0];
      assert.equal(endRoomRow.state, "ended");
      const endReqRow = (
        await rows("SELECT * FROM room_request WHERE id=$1", endReq.id)
      )[0];
      assert.equal(endReqRow.state, "cancelled");
      assert.equal(endReqRow.pause_reason, "room_ended");
      const endTurnRow = (
        await rows(
          "SELECT * FROM room_request_turn WHERE request=$1 ORDER BY turn_index LIMIT 1",
          endReq.id,
        )
      )[0];
      assert.equal(endTurnRow.state, "cancelled");
      assert.equal(endTurnRow.cancel_reason, "ended");
      const endJobRow = (
        await rows("SELECT * FROM room_job WHERE id=$1", endPoll.job.jobId)
      )[0];
      assert.equal(endJobRow.state, "cancelled");
      const endOutboxAfter = (
        await rows(
          "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
          tenant,
          eRoom,
          endPoll.job.jobId,
        )
      )[0];
      assert.equal(endOutboxAfter.state, "cancelled");
      assert.equal(
        endOutboxAfter.needs_check,
        true,
        "已尝试未确认转不确定待核对",
      );
      assert.equal(await answerCount(tEnd), 0, "未确认正文不公开");
      const endEvent = (await eventRows(tEnd)).find(
        (e: any) => e.kind === "end",
      );
      assert(endEvent);
      assert.equal(endEvent.author_uid, "dev");
      assert.equal(endEvent.text, endReceipt.notice);
      assert(!JSON.stringify(await eventRows(tEnd)).includes("结束前已提交"));
      // 结束的幂等重放返回原 uncertain 结果与回执；结束后的控制一律 closed
      const endReplay = await ctl(eRoom, "dev", {
        topicId: tEnd,
        requestId: "end-1",
        action: "end",
        expectedRevision: revEnd0,
      });
      assert.equal(endReplay.code, "replayed");
      assert.equal(endReplay.result!.code, "uncertain");
      assert.deepEqual(endReplay.receipt, endReceipt);
      for (const action of ["append", "interrupt", "resume"] as const) {
        const closed = await ctl(eRoom, "dev", {
          topicId: tEnd,
          requestId: "end-closed-" + action,
          action,
          ...(action === "append" ? { text: "结束后补充" } : {}),
        });
        assert.equal(
          closed.code,
          "closed",
          "结束后 " + action + " 返回 closed",
        );
        assert.equal(closed.result!.code, "closed");
        assert.equal(closed.result!.retry, "none");
      }
      assert.equal(await rev(eRoom), revEnd0 + 1, "closed 无副作用");
      assert.equal(
        (await eventRows(tEnd)).filter((e: any) => e.kind === "end").length,
        1,
        "不重复写 end 事件",
      );
      const endSubmit = await submit(eRoom, "dev", {
        topicId: tEnd,
        requestId: "end-new-req",
        expectedRevision: await rev(eRoom),
        mode: "solo",
        question: "结束后新问",
        targets: [{ uid: "dev", agentId: endRoom.agentA }],
      });
      assert.equal(endSubmit.code, "closed", "结束后不可新发起");
      // generating × end：取消在途 job 与未投递答复，不公开正文
      const end2Room = await openRoom("end2-chat");
      const e2Room = end2Room.roomId;
      const tEnd2 = await newTopic(e2Room, "结束生成题");
      const end2Q = await submit(e2Room, "dev", {
        topicId: tEnd2,
        requestId: "end2-req-1",
        expectedRevision: await rev(e2Room),
        mode: "solo",
        question: "结束生成题",
        targets: [{ uid: "dev", agentId: end2Room.agentA }],
      });
      assert.equal(end2Q.code, "ok");
      const end2Req = (
        await rows("SELECT * FROM room_request WHERE request_id='end2-req-1'")
      )[0];
      const end2Poll = await pollAgent(e2Room, a, end2Room.agentA);
      assert(end2Poll.job);
      const end2Res = await ctl(e2Room, "dev", {
        topicId: tEnd2,
        requestId: "end2-1",
        action: "end",
      });
      assert.equal(end2Res.code, "ok");
      assert.equal(end2Res.result!.outcome, "cancelled");
      assert.equal(end2Res.result!.code, "ok");
      const end2Receipt = end2Res.receipt!;
      assert.equal(end2Receipt.phase, "generating");
      assert(
        end2Receipt.notice.includes("已结束：未完成的生成与未投递答复已取消"),
      );
      assert(end2Receipt.notice.includes("不公开正文"));
      scanNotice(end2Receipt, "end generating");
      assert.equal(
        (
          await rows(
            "SELECT state FROM room_job WHERE id=$1",
            end2Poll.job.jobId,
          )
        )[0].state,
        "cancelled",
      );
      assert.equal(
        (
          await rows("SELECT state FROM room_request WHERE id=$1", end2Req.id)
        )[0].state,
        "cancelled",
      );
      assert.equal(
        (
          await rows(
            "SELECT state,cancel_reason FROM room_request_turn WHERE request=$1",
            end2Req.id,
          )
        )[0].cancel_reason,
        "ended",
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM room_outbox WHERE room=$1 AND id=$2",
            e2Room,
            end2Poll.job.jobId,
          )
        )[0].n,
        0,
      );
      assert.equal(await answerCount(tEnd2), 0);
      // 全局隐私扫描：全部控制回执/结果与提示不含草稿正文、被拒正文、tid、设备或名片
      for (const row of await rows(
        "SELECT result::text AS r,receipt::text AS c FROM room_control WHERE tenant=$1",
        tenant,
      )) {
        scan(row.r, "room_control.result");
        scan(row.c, "room_control.receipt");
        const parsedNotice = JSON.parse(row.c).notice as string;
        assert(
          !/(dev|qa|ops|lead)(\b|")/.test(parsedNotice),
          "提示只含槽位/成员/数字：" + parsedNotice,
        );
      }
      console.log("end：待核对 uncertain、结束后 closed、生成中取消通过");
      console.log("全部控制接口场景通过");
    } finally {
      await app.close();
    }
  } finally {
    await db.pool.end();
  }
} finally {
  await pg.stop();
}
