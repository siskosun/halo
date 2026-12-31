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
import { hash } from "../packages/domain/model.ts";
import { defaultTopicId, topicsEnabled } from "../packages/db/room-topics.ts";
import { reportsEnabled } from "../packages/db/room-report.ts";
import {
  classifyReportInstruction,
  decideReport,
  reportAct,
  reportCodeStatus,
  reportCreate,
  type ReportStart,
} from "../packages/domain/room-report.ts";

// C01 (#160) 汇报约定：本人/话题/工作/受众 + 统一策略检查 decideReport。
// 覆盖：确定性转移矩阵（tests/fixtures/room-report.json 为唯一事实源）、
// 默认与缺省、收紧/停发、扩大需确认、指令来源隔离、共同成果与撤权、
// 群变更冻结、到期取最早、网页路由与设备 RPC 共用同一决策与幂等域、
// 旧库升级与重跑、工作隔离（不改房间/任务/outbox/请求）。

// ---------- 0. 纯函数：指令分类、转移矩阵、协议正反样例 ----------
const fixture = JSON.parse(
  readFileSync("tests/fixtures/room-report.json", "utf8"),
) as {
  version: number;
  instructions: { text: string; source: string; expect: { kind: string } }[];
  matrix: {
    id: string;
    note: string;
    start: Record<string, unknown>;
    directive: Record<string, unknown>;
    expect: {
      outcome: string;
      code: string;
      versionDelta: number;
      effectiveAudience: string;
      outbound: string;
      autoOutboundAllowed: boolean;
      nextState?: string;
      nextMode?: string;
      nextAudience?: string;
      pendingKind?: string | null;
      pendingClosed?: string;
    };
  }[];
  samples: {
    topicId: string;
    create: unknown[];
    act: unknown[];
    invalid: { schema: string; payload: unknown }[];
  };
};
assert.equal(fixture.version, 1);

for (const item of fixture.instructions) {
  const got = classifyReportInstruction(item.text, item.source as never);
  assert.equal(got.kind, item.expect.kind, "指令分类: " + item.text);
}
console.log("指令分类通过");

const baseStart = {
  ownerUid: "owner",
  agentId: null,
  taskId: null,
  state: "active",
  mode: "live",
  audience: "group",
  trigger: "on_result",
  expiresAtMs: 900000,
  taskDeadlineAtMs: null,
  policyVersion: 3,
  consent: true,
  authors: [
    { uid: "owner", maxAudience: "group", state: "active", consent: true },
  ],
  agents: [],
  taskAuthorized: true,
  roomPolicy: "full",
  groupUnchanged: true,
  roomState: "active",
  roomLive: true,
  roomExpiresAtMs: 2000000,
  reopenRequired: false,
  ownerAuthorized: true,
  pending: null,
  nowMs: 100000,
};

const authorSchema = z.strictObject({
  uid: z.string().min(1),
  maxAudience: z.enum(["self", "room", "group"]),
  state: z.enum(["active", "revoked"]),
  consent: z.boolean(),
});
const pendingSchema = z.strictObject({
  planId: z.uuid(),
  kind: z.enum(["widen_auto", "ambiguous_text"]),
  baseVersion: z.int().min(1),
  expiresAtMs: z.int().min(1),
  plan: z.unknown().nullable(),
  originalText: z.string().nullable().optional(),
});
const startSchema = z.strictObject({
  ownerUid: z.string().min(1).optional(),
  agentId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  state: z.enum(["active", "frozen", "expired"]).optional(),
  mode: z.enum(["off", "review", "final", "milestone", "live"]).optional(),
  audience: z.enum(["self", "room", "group"]).optional(),
  trigger: z
    .enum(["manual", "on_result", "on_milestone", "on_progress"])
    .optional(),
  expiresAtMs: z.int().min(1).optional(),
  taskDeadlineAtMs: z.int().min(1).nullable().optional(),
  policyVersion: z.int().min(1).optional(),
  consent: z.boolean().optional(),
  authors: z.array(authorSchema).optional(),
  agents: z
    .array(
      z.strictObject({
        agentId: z.string().nullable().optional(),
        authorized: z.boolean(),
        deviceExpiresAtMs: z.int().min(0),
      }),
    )
    .optional(),
  taskAuthorized: z.boolean().optional(),
  roomPolicy: z.string().optional(),
  groupUnchanged: z.boolean().optional(),
  roomState: z.string().optional(),
  roomLive: z.boolean().optional(),
  roomExpiresAtMs: z.int().min(1).optional(),
  reopenRequired: z.boolean().optional(),
  ownerAuthorized: z.boolean().optional(),
  pending: pendingSchema.nullable().optional(),
  nowMs: z.int().min(1),
});
// Schema 反例：坏 mode / audience / trigger / expires / 未知键必须被拒。
for (const bad of [
  { ...baseStart, mode: "auto" },
  { ...baseStart, audience: "world" },
  { ...baseStart, trigger: "on_everything" },
  { ...baseStart, expiresAtMs: 0 },
  { ...baseStart, unknownKey: true },
]) {
  assert.equal(
    startSchema.safeParse(bad).success,
    false,
    "matrix start 反例须被拒: " + JSON.stringify(bad),
  );
}

const seenIds = new Set<string>();
for (const entry of fixture.matrix) {
  assert(!seenIds.has(entry.id), "matrix id 重复: " + entry.id);
  seenIds.add(entry.id);
  const parsedStart = startSchema.safeParse(entry.start);
  assert(
    parsedStart.success,
    "matrix start 解析失败 " +
      entry.id +
      ": " +
      JSON.stringify(parsedStart.error?.issues),
  );
  const start = { ...baseStart, ...parsedStart.data } as unknown as ReportStart;
  const directive = entry.directive as never;
  const decision = decideReport(start, directive);
  const replay = decideReport(start, directive);
  assert.equal(
    JSON.stringify(decision),
    JSON.stringify(replay),
    "同输入须得同输出（确定性）: " + entry.id,
  );
  const e = entry.expect;
  const versionDelta = decision.next.policyVersion - start.policyVersion;
  const label = entry.id + " (" + entry.note + ")";
  assert.equal(decision.outcome, e.outcome, label + " outcome");
  assert.equal(decision.code, e.code, label + " code");
  assert.equal(versionDelta, e.versionDelta, label + " versionDelta");
  assert.equal(
    decision.publication.effectiveAudience,
    e.effectiveAudience,
    label + " effectiveAudience",
  );
  assert.equal(decision.publication.outbound, e.outbound, label + " outbound");
  if (e.nextState !== undefined)
    assert.equal(decision.next.state, e.nextState, label + " nextState");
  if (e.nextMode !== undefined)
    assert.equal(decision.next.mode, e.nextMode, label + " nextMode");
  if (e.nextAudience !== undefined)
    assert.equal(
      decision.next.audience,
      e.nextAudience,
      label + " nextAudience",
    );
  const pendingKind = decision.pendingOpen?.kind ?? null;
  if (e.pendingKind !== undefined)
    assert.equal(pendingKind, e.pendingKind, label + " pendingKind");
  if (e.pendingClosed !== undefined)
    assert.equal(
      decision.pendingClose?.state ?? null,
      e.pendingClosed,
      label + " pendingClosed",
    );
  if (e.pendingClosed === undefined && decision.pendingClose !== undefined)
    assert.fail(label + " 意外的方案关闭: " + decision.pendingClose.state);
  assert.equal(e.autoOutboundAllowed, false);
}
console.log("转移矩阵 " + fixture.matrix.length + " 条通过");

// 验收六组：起始 live 与 final × 三指令，全部非 allow、无自动生效。
const acceptance = [
  ["live", "live-review-instruction"],
  ["live", "live-negate-instruction"],
  ["live", "live-replace-instruction"],
  ["final", "final-review-instruction"],
  ["final", "final-negate-instruction"],
  ["final", "final-replace-instruction"],
];
for (const [mode, id] of acceptance) {
  const entry = fixture.matrix.find((item) => item.id === id);
  assert(entry, "缺少验收矩阵 " + id);
  const start = { ...baseStart, ...entry!.start } as unknown as ReportStart;
  assert.equal(start.mode, mode);
  const decision = decideReport(start, entry!.directive as never);
  assert.notEqual(decision.outcome, "allow", id + " 不得直接放行");
  assert.ok(
    decision.next.policyVersion > start.policyVersion,
    id + " 须留下收紧记录",
  );
  assert.equal(decision.pendingOpen, undefined, id + " 不得生成自动外发方案");
  assert.notEqual(entry!.expect.autoOutboundAllowed, true);
}
console.log("验收六组通过");

// 缺省与非法：reportCreate 缺省 mode=review / trigger=on_result；非法 mode 被拒。
const createdDefault = reportCreate.safeParse({
  requestId: "defaults",
  expectedVersion: 1,
  topicId: fixture.samples.topicId,
  audience: "room",
  expiresAtMs: 900000,
  consent: true,
});
assert(createdDefault.success);
assert.equal(createdDefault.data.mode, "review", "缺省模式必须是 review");
assert.equal(createdDefault.data.trigger, "on_result");
for (const sample of fixture.samples.create) {
  const parsed = reportCreate.safeParse(sample);
  assert(
    parsed.success,
    "create 正样例须通过: " + JSON.stringify(parsed.error?.issues),
  );
}
for (const sample of fixture.samples.act) {
  const parsed = reportAct.safeParse(sample);
  assert(
    parsed.success,
    "act 正样例须通过: " + JSON.stringify(parsed.error?.issues),
  );
}
for (const bad of fixture.samples.invalid) {
  const parsed =
    bad.schema === "create"
      ? reportCreate.safeParse(bad.payload)
      : reportAct.safeParse(bad.payload);
  assert.equal(
    parsed.success,
    false,
    "反样例须被拒: " + bad.schema + " " + JSON.stringify(bad.payload),
  );
}
assert.equal(reportCodeStatus("ok"), 200);
assert.equal(reportCodeStatus("confirm_required"), 200);
assert.equal(reportCodeStatus("revoked"), 200);
assert.equal(reportCodeStatus("invalid"), 400);
assert.equal(reportCodeStatus("stale_revision"), 409);
assert.equal(reportCodeStatus("conflict"), 409);
assert.equal(reportCodeStatus("denied"), 409);

// 开关交集：reportsEnabled 完全沿用 topicsEnabled（WB_ROOM_COLLAB_V1 严格 true，
// WB_ROOM_ENABLED 严格 true，WB_ROOM_AGENTS_V2 非 false）。
for (const env of [
  {},
  { WB_ROOM_COLLAB_V1: "false", WB_ROOM_ENABLED: "true" },
  { WB_ROOM_COLLAB_V1: "1", WB_ROOM_ENABLED: "true" },
  { WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "TRUE" },
  {
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
    WB_ROOM_AGENTS_V2: "false",
  },
  { WB_ROOM_ENABLED: "true" },
]) {
  assert.equal(reportsEnabled(env), false, JSON.stringify(env));
  assert.equal(reportsEnabled(env), topicsEnabled(env), JSON.stringify(env));
}
assert.equal(
  reportsEnabled({ WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true" }),
  true,
);
console.log("缺省、协议正反样例与开关交集通过");

// ---------- 1. 隔离 PostgreSQL 集群 ----------
const pg = await cluster("test-report-" + randomUUID());
try {
  // 1.1 旧库升级：已跑到 room_controls.sql（3344ae0 基线），再跑 room_reports.sql 两次。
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
    "room_controls.sql",
  ];
  const legacy = new Client({
    connectionString: await pg.database("wb_report_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of legacyMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const beforeReport = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name='room_report'",
    );
    assert.equal(beforeReport.rowCount, 0, "旧库不应已有 room_report");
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
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       SELECT 'fixture','legacy-room',room_default_topic_id('fixture','legacy-room'),'默认话题','dev',1,'active',NULL,expires
       FROM room WHERE tenant='fixture' AND id='legacy-room'`,
    );
    const sqlText = readFileSync("migrations/room_reports.sql", "utf8");
    await legacy.query(sqlText);
    await legacy.query(sqlText);
    for (const table of [
      "room_report",
      "room_report_author",
      "room_report_pending",
      "room_report_change",
      "room_report_request",
    ]) {
      const exists = await legacy.query(
        "SELECT 1 FROM information_schema.tables WHERE table_name=$1",
        [table],
      );
      assert.equal(exists.rowCount, 1, "重跑后须存在表 " + table);
    }
    const topicId = defaultTopicId("fixture", "legacy-room");
    // 默认值：mode=review / trigger=on_result / state=active / policy_version=1 / consent=false
    const inserted = await legacy.query<{ id: string }>(
      `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires)
       VALUES('fixture','legacy-room',$1,'dev','room',now()+interval '5 hours') RETURNING id`,
      [topicId],
    );
    const legacyId = inserted.rows[0].id;
    const defaults = (
      await legacy.query(
        "SELECT mode,trigger,state,policy_version,consent,policy_version FROM room_report WHERE id=$1",
        [legacyId],
      )
    ).rows[0];
    assert.deepEqual(defaults, {
      mode: "review",
      trigger: "on_result",
      state: "active",
      policy_version: 1,
      consent: false,
    });
    // 约束：非法枚举/工作引用/跨房话题被拒
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires)
         VALUES('fixture','legacy-room',$1,'dev','world',now()+interval '1 hour')`,
        [topicId],
      ),
      /room_report_audience_check/,
    );
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires,mode)
         VALUES('fixture','legacy-room',$1,'dev','room',now()+interval '1 hour','auto')`,
        [topicId],
      ),
      /room_report_mode_check/,
    );
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires,work_ref)
         VALUES('fixture','legacy-room',$1,'dev','room',now()+interval '1 hour','bad ref!')`,
        [topicId],
      ),
      /room_report_work_ref_check/,
    );
    await legacy.query(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       VALUES('fixture','legacy-room',gen_random_uuid(),'另一题','dev',1,'active',now(),now()+interval '1 hour')`,
    );
    const otherTopic = (
      await legacy.query<{ id: string }>(
        "SELECT id FROM room_topic WHERE tenant='fixture' AND room='legacy-room' AND id<>$1",
        [topicId],
      )
    ).rows[0].id;
    const otherRoom = (
      await legacy.query<{ id: string }>(
        `INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,expires)
         VALUES('fixture','legacy-room-2','legacy-chat-2','dev','["dev"]',now()+interval '5 hours') RETURNING id`,
      )
    ).rows[0].id;
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires)
         VALUES('fixture',$1,$2,'dev','room',now()+interval '1 hour')`,
        [otherRoom, topicId],
      ),
      /room_report_topic_fkey|foreign key/,
    );
    // 待确认：同一 report 同时最多一条 pending；状态集合受约束
    const pendingInsert = (kind: string, state = "pending") =>
      legacy.query(
        `INSERT INTO room_report_pending(tenant,room,report,kind,base_version,created_by,expires,state)
         VALUES('fixture','legacy-room',$1,$2,1,'dev',now()+interval '15 minutes',$3) RETURNING id`,
        [legacyId, kind, state],
      );
    const pendingId = (await pendingInsert("widen_auto")).rows[0].id;
    await assert.rejects(
      pendingInsert("ambiguous_text"),
      /room_report_pending_one/,
    );
    await assert.rejects(
      legacy.query(`UPDATE room_report_pending SET state='bogus' WHERE id=$1`, [
        pendingId,
      ]),
      /room_report_pending_state_check/,
    );
    await assert.rejects(
      pendingInsert("bogus", "pending"),
      /room_report_pending_kind_check/,
    );
    // 变更日志：版本唯一，只追加
    const insertChange = (version: number) =>
      legacy.query(
        `INSERT INTO room_report_change(tenant,room,report,version,actor_uid,source,decision)
         VALUES('fixture','legacy-room',$1,$2,'dev','web','created')`,
        [legacyId, version],
      );
    await insertChange(1);
    await assert.rejects(insertChange(1), /room_report_change_pkey/);
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report_change(tenant,room,report,version,actor_uid,source,decision)
         VALUES('fixture','legacy-room',$1,2,'dev','bogus','created')`,
        [legacyId],
      ),
      /room_report_change_source_check/,
    );
    // 幂等表：同 (tenant,room,uid,client_id) 唯一
    await legacy.query(
      `INSERT INTO room_report_request(tenant,room,uid,client_id,command,result)
       VALUES('fixture','legacy-room','dev','req-1','report:x','{}')`,
    );
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report_request(tenant,room,uid,client_id,command,result)
         VALUES('fixture','legacy-room','dev','req-1','report:y','{}')`,
      ),
      /room_report_request_pkey/,
    );
    // 删除 room 级联清空 5 张表；room_topic 不做级联删报告（先删报告再删题）。
    await legacy.query(
      "INSERT INTO room_report_author(tenant,room,report,uid) VALUES('fixture','legacy-room',$1,'dev')",
      [legacyId],
    );
    await legacy.query(
      "DELETE FROM room WHERE tenant='fixture' AND id='legacy-room'",
    );
    for (const table of [
      "room_report",
      "room_report_author",
      "room_report_pending",
      "room_report_change",
      "room_report_request",
    ]) {
      const left = await legacy.query(
        `SELECT 1 FROM ${table} WHERE room='legacy-room'`,
      );
      assert.equal(left.rowCount, 0, "删除 room 须级联清理 " + table);
    }
    // 重复执行迁移仍幂等
    const tablesBefore = await legacy.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name LIKE 'room_report%'",
    );
    await legacy.query(sqlText);
    const tablesAfter = await legacy.query(
      "SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name LIKE 'room_report%'",
    );
    assert.deepEqual(tablesAfter.rows[0], tablesBefore.rows[0]);
    assert.equal(tablesBefore.rows[0].n, 5);
    console.log("旧库升级、默认值约束、级联与重跑通过");
  } finally {
    await legacy.end();
  }

  // 1.2 主库：空库迁移两次
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const url = await pg.database("wb_room_reports");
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
    const rosters: Record<string, string[]> = {
      group: ["dev", "qa"],
      group2: ["ops", "lead"],
    };
    process.env.WB_ROOM_ENABLED = "true";
    process.env.WB_ROOM_COLLAB_V1 = "true";
    delete process.env.WB_ROOM_AGENTS_V2;
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: {
        tenantKey,
        listMembers: async (chat) => rosters[chat] ?? [],
      },
    });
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
          { tenantKey, chatId: chat, uids: [...(rosters[chat] ?? [])] },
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
    const rpc = (d: Device, payload: object, status = 200, server = app) =>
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
    const get = (url: string, h: Record<string, string>) =>
      app.inject({ method: "GET", url, headers: h });
    const post = (url: string, payload: object, h: Record<string, string>) =>
      app.inject({ method: "POST", url, headers: h, payload });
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
    try {
      // ---------- 2. 房间与成员 ----------
      const roomId = (await send("开房")).roomId!;
      assert.equal((await send("加入", "qa")).code, "joined");
      const room2 = (await send("开房", "ops", "group2")).roomId!;
      // lead 以旁听身份进入第二房间（队列只允许两人，旁听行直接补录）。
      await sql(
        "INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from) VALUES($1,$2,'lead',1,NULL,'observer',1)",
        tenant,
        room2,
      );
      const headers = await login("dev");
      const qaHeaders = await login("qa");
      const opsHeaders = await login("ops");
      const leadHeaders = await login("lead");
      const topicId = defaultTopicId(tenant, roomId);
      const path = "/rooms/" + roomId;
      const reportPath = path + "/reports";
      const actPath = (reportId: string) => reportPath + "/" + reportId;
      const now = Date.now();
      const hour = 3600000;
      const roomRow = async (id = roomId) =>
        (
          await sql("SELECT * FROM room WHERE tenant=$1 AND id=$2", tenant, id)
        )[0];
      const reportRow = async (id: string) =>
        (
          await sql(
            "SELECT *,floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms FROM room_report WHERE tenant=$1 AND room=$2 AND id=$3",
            tenant,
            roomId,
            id,
          )
        )[0];
      const authorRows = async (id: string) =>
        sql(
          "SELECT uid,max_audience,state,consent FROM room_report_author WHERE tenant=$1 AND room=$2 AND report=$3 ORDER BY uid",
          tenant,
          roomId,
          id,
        );
      const pendingRows = async (id: string) =>
        sql(
          "SELECT id,kind,state,base_version,original_text,plan FROM room_report_pending WHERE tenant=$1 AND room=$2 AND report=$3 ORDER BY created_at",
          tenant,
          roomId,
          id,
        );
      const changeRows = async (id: string) =>
        sql(
          "SELECT version,actor_uid,source,decision,state,effective_audience FROM room_report_change WHERE tenant=$1 AND room=$2 AND report=$3 ORDER BY version",
          tenant,
          roomId,
          id,
        );
      const createReport = (
        body: object,
        h: Record<string, string> = headers,
      ) => post(reportPath, body, h);
      const actReport = (
        reportId: string,
        body: object,
        h: Record<string, string> = headers,
      ) => post(actPath(reportId), body, h);
      const listReports = (
        query = "",
        h: Record<string, string> = headers,
        id = roomId,
      ) => get("/rooms/" + id + "/reports" + query, h);

      // 工作隔离基线（房间、任务、outbox、请求、控制、审计）
      const isolationTables = [
        "room_job",
        "room_outbox",
        "room_request",
        "room_control",
        "room_audit",
      ];
      const roomStateSnapshot = async (id = roomId) => ({
        room: (
          await sql(
            "SELECT state,revision,sync_policy,sync_proposal,next_seq,remaining,managed,topic_seq,instruction_seq,chat_id,members_snapshot,owner FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            id,
          )
        )[0],
        jobs: await sql(
          "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 ORDER BY id",
          tenant,
          id,
        ),
        outbox: await sql(
          "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 ORDER BY seq,id",
          tenant,
          id,
        ),
        requests: await sql(
          "SELECT * FROM room_request WHERE tenant=$1 AND room=$2 ORDER BY id",
          tenant,
          id,
        ),
        controls: await sql(
          "SELECT * FROM room_control WHERE tenant=$1 AND room=$2 ORDER BY created_at",
          tenant,
          id,
        ),
        audits: await sql(
          "SELECT actor,action,target FROM room_audit WHERE tenant=$1 AND room=$2 ORDER BY actor,action,target",
          tenant,
          id,
        ),
      });
      const baseline = await roomStateSnapshot();
      for (const table of isolationTables)
        assert(table.length > 0, "isolation tables referenced");
      const r0 = await rev(roomId);
      assert.equal(r0, 1, "开房与加入不改变 revision");

      // ---------- 3. 开关与鉴权隔离 ----------
      const probe = {
        requestId: "probe-1",
        expectedVersion: r0,
        topicId,
        audience: "room",
        expiresAtMs: now + hour,
        consent: true,
      };
      for (const value of [undefined, "false", "1", "TRUE", " true ", "yes"]) {
        if (value === undefined) delete process.env.WB_ROOM_COLLAB_V1;
        else process.env.WB_ROOM_COLLAB_V1 = value;
        empty404(await listReports(), "关闭时列表 " + value);
        empty404(await createReport(probe), "关闭时创建 " + value);
        empty404(
          await actReport(randomUUID(), { action: "stop", requestId: "x" }),
          "关闭时停发 " + value,
        );
      }
      process.env.WB_ROOM_COLLAB_V1 = "true";
      process.env.WB_ROOM_AGENTS_V2 = "false";
      empty404(await listReports(), "agentsV2 关闭时列表");
      empty404(await createReport(probe), "agentsV2 关闭时创建");
      delete process.env.WB_ROOM_AGENTS_V2;
      empty404(await get(reportPath, { host: "127.0.0.1" }), "未登录列表");
      empty404(
        await post(reportPath, probe, {
          host: "127.0.0.1",
          origin,
          cookie: headers.cookie,
        }),
        "缺 CSRF 创建",
      );
      const crossOrigin = await post(reportPath, probe, {
        host: "127.0.0.1",
        origin: "http://evil.example",
        cookie: headers.cookie,
        "x-wb-csrf": headers["x-wb-csrf"],
      });
      assert.equal(
        crossOrigin.statusCode,
        403,
        "跨源创建: " + crossOrigin.body,
      );
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_report WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0]?.n,
        0,
        "跨源创建不得产生副作用",
      );
      assert.equal(
        (await get("/rooms/not-a-uuid/reports", headers)).statusCode,
        404,
      );
      assert.equal(
        (await get("/rooms/" + randomUUID() + "/reports", headers)).statusCode,
        404,
      );
      // 非成员 ops 一律 404 空体
      empty404(await listReports("", opsHeaders), "非成员列表");
      empty404(await createReport(probe, opsHeaders), "非成员创建");
      console.log("开关、鉴权与 404 隔离通过");

      // ---------- 4. 创建：默认 review、幂等、版本、校验 ----------
      const createA = await createReport({
        requestId: "cr-a",
        expectedVersion: r0,
        topicId,
        audience: "room",
        workRef: "work:item_1",
        taskId: "task-1",
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(createA.statusCode, 200, createA.body);
      const reportA = createA.json();
      assert.equal(reportA.code, "ok");
      assert.equal(reportA.policyVersion, 1);
      assert.equal(reportA.mode, "review", "缺省 mode 必须是 review");
      assert.equal(reportA.trigger, "on_result");
      assert.equal(reportA.state, "active");
      assert.deepEqual(reportA.publication, {
        effectiveAudience: "room",
        outbound: "review",
      });
      const rowA = await reportRow(reportA.reportId);
      assert.equal(rowA.mode, "review");
      assert.equal(rowA.trigger, "on_result");
      assert.equal(rowA.state, "active");
      assert.equal(rowA.consent, true);
      assert.equal(rowA.policy_version, 1);
      assert.equal(rowA.work_ref, "work:item_1");
      assert.equal(rowA.task_id, "task-1");
      assert.equal(rowA.group_chat_id, "group");
      assert.deepEqual(rowA.members_snapshot, ["dev", "qa"]);
      assert.deepEqual(
        (await authorRows(reportA.reportId)).map((r) => ({
          uid: r.uid,
          max_audience: r.max_audience,
          state: r.state,
          consent: r.consent,
        })),
        [{ uid: "dev", max_audience: "room", state: "active", consent: true }],
      );
      assert.equal((await changeRows(reportA.reportId)).length, 1);
      assert.equal(await rev(roomId), r0, "创建汇报不得改变 room.revision");
      // 同 requestId 同载荷重放原结果
      const replayA = await createReport({
        requestId: "cr-a",
        expectedVersion: r0,
        topicId,
        audience: "room",
        workRef: "work:item_1",
        taskId: "task-1",
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(replayA.statusCode, 200);
      assert.deepEqual(replayA.json(), createA.json(), "重放须返回原结果");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_report WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
        1,
      );
      // 同 requestId 异载荷 → conflict 无副作用
      const conflictA = await createReport({
        requestId: "cr-a",
        expectedVersion: r0,
        topicId,
        audience: "group",
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(conflictA.statusCode, 409);
      assert.deepEqual(conflictA.json(), { code: "conflict" });
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_report WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
        1,
      );
      // stale expectedVersion、非法参数
      const stale = await createReport({
        requestId: "cr-stale",
        expectedVersion: r0 + 5,
        topicId,
        audience: "room",
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(stale.statusCode, 409);
      assert.equal(stale.json().code, "stale_revision");
      for (const [label, body] of [
        [
          "缺 consent",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
          },
        ],
        [
          "consent=false",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: false,
          },
        ],
        [
          "多余字段",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
            extra: 1,
          },
        ],
        [
          "坏 mode",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
            mode: "auto",
          },
        ],
        [
          "坏 workRef",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
            workRef: "bad ref!",
          },
        ],
        [
          "过期时间已过",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now - 1000,
            consent: true,
          },
        ],
        [
          "任务期限已过",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            taskExpiresAtMs: now - 1000,
            consent: true,
          },
        ],
        [
          "坏 topicId",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId: "not-a-uuid",
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
          },
        ],
        [
          "非本房话题",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId: randomUUID(),
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
          },
        ],
        [
          "非本人 Agent",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
            agentId: randomUUID(),
          },
        ],
        [
          "含 owner 为作者",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
            authors: ["dev"],
          },
        ],
        [
          "非成员作者",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
            authors: ["other"],
          },
        ],
        [
          "非法触发组合",
          {
            requestId: "b1",
            expectedVersion: r0,
            topicId,
            audience: "room",
            expiresAtMs: now + hour,
            consent: true,
            mode: "final",
            trigger: "on_progress",
          },
        ],
      ] as [string, object][]) {
        const res = await createReport(body);
        assert.ok([400, 409].includes(res.statusCode), label + ": " + res.body);
        if (res.statusCode === 409)
          assert.equal(res.json().code, "invalid", label + ": " + res.body);
      }
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_report WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
        1,
        "非法创建不得落库",
      );
      console.log("创建：默认 review、幂等与校验通过");

      // ---------- 5. GET 列表 DTO：本人视图与严格白名单 ----------
      const listA = await listReports();
      assert.equal(listA.statusCode, 200, listA.body);
      const viewA = listA.json();
      assert.deepEqual(Object.keys(viewA).sort(), ["authored", "reports"]);
      assert.equal(viewA.reports.length, 1);
      assert.equal(viewA.authored.length, 0);
      assert.deepEqual(Object.keys(viewA.reports[0]).sort(), [
        "audience",
        "authors",
        "consent",
        "createdAtMs",
        "effectiveExpiresAtMs",
        "expiresAtMs",
        "mode",
        "policyVersion",
        "publication",
        "reportId",
        "state",
        "taskId",
        "topicId",
        "trigger",
        "updatedAtMs",
        "workRef",
      ]);
      assert.equal(viewA.reports[0].workRef, "work:item_1");
      assert.equal(viewA.reports[0].taskId, "task-1");
      assert.equal(viewA.reports[0].authors[0].self, true);
      assert.equal(
        (await listReports("?topicId=" + topicId)).json().reports.length,
        1,
      );
      assert.deepEqual((await listReports("?topicId=" + randomUUID())).json(), {
        reports: [],
        authored: [],
      });
      assert.equal((await listReports("?foo=1")).statusCode, 400);
      // qa 尚未是作者：看不到 dev 的 report
      assert.deepEqual((await listReports("", qaHeaders)).json(), {
        reports: [],
        authored: [],
      });
      empty404(
        await actReport(
          reportA.reportId,
          { action: "stop", requestId: "x" },
          qaHeaders,
        ),
        "非本人且非作者操作 reportId",
      );
      empty404(
        await actReport(randomUUID(), { action: "stop", requestId: "x" }),
        "不存在 reportId",
      );
      console.log("列表 DTO 与越权 404 通过");

      // ---------- 6. 停发、收紧与指令 ----------
      const stopA = await actReport(reportA.reportId, {
        action: "stop",
        requestId: "st-a",
        expectedVersion: 99,
      });
      assert.equal(stopA.statusCode, 200, stopA.body);
      const stoppedA = stopA.json();
      assert.equal(stoppedA.code, "stopped");
      assert.equal(stoppedA.outcome, "stop");
      assert.equal(
        stoppedA.policyVersion,
        2,
        "stop 不受旧 expectedVersion 阻挡",
      );
      assert.deepEqual(stoppedA.publication, {
        effectiveAudience: "room",
        outbound: "stopped",
      });
      const replayStop = await actReport(reportA.reportId, {
        action: "stop",
        requestId: "st-a",
        expectedVersion: 99,
      });
      assert.deepEqual(replayStop.json(), stoppedA, "stop 重放原结果");
      assert.equal((await reportRow(reportA.reportId)).policy_version, 2);
      // 停发后普通材料保持停发；迟到扩大指令 stale 不重启
      const plainAfterStop = await actReport(reportA.reportId, {
        action: "instruction",
        requestId: "in-a1",
        expectedVersion: 2,
        text: "补充：今天下午先把排期定下来",
      });
      assert.equal(plainAfterStop.statusCode, 200, plainAfterStop.body);
      assert.equal(plainAfterStop.json().code, "ok");
      assert.equal(plainAfterStop.json().outcome, "allow");
      assert.equal(plainAfterStop.json().policyVersion, 2, "普通材料不改版本");
      const lateWiden = await actReport(reportA.reportId, {
        action: "instruction",
        requestId: "in-a2",
        expectedVersion: 1,
        text: "可以直接发群",
      });
      assert.equal(lateWiden.statusCode, 409, lateWiden.body);
      assert.equal(lateWiden.json().code, "stale_revision");
      assert.equal((await reportRow(reportA.reportId)).mode, "off");
      assert.equal((await reportRow(reportA.reportId)).policy_version, 2);
      // 无待确认方案：confirm → no_pending
      const noPending = await actReport(reportA.reportId, {
        action: "confirm",
        requestId: "cf-none",
        expectedVersion: 2,
        planId: randomUUID(),
        consent: true,
      });
      assert.equal(noPending.statusCode, 409);
      assert.equal(noPending.json().code, "no_pending");
      // 停发后再次尝试扩大：先出方案，撤回后保持静默，旧 planId 不能确认
      const reopenTry = await actReport(reportA.reportId, {
        action: "update",
        requestId: "up-a2",
        expectedVersion: 2,
        mode: "live",
      });
      assert.equal(reopenTry.statusCode, 200, reopenTry.body);
      assert.equal(reopenTry.json().code, "confirm_required");
      assert.equal(reopenTry.json().policyVersion, 2, "扩大不立即生效");
      const planA = reopenTry.json().pending;
      assert.equal(planA.kind, "widen_auto");
      assert.equal(planA.plan.checklist.group, true);
      assert.equal((await reportRow(reportA.reportId)).mode, "off");
      const withdrawA = await actReport(reportA.reportId, {
        action: "withdraw",
        requestId: "wd-a",
        planId: planA.planId,
      });
      assert.equal(withdrawA.statusCode, 200, withdrawA.body);
      assert.equal(withdrawA.json().code, "withdrawn");
      assert.equal(withdrawA.json().policyVersion, 2, "撤回不改版本");
      const confirmWithdrawn = await actReport(reportA.reportId, {
        action: "confirm",
        requestId: "cf-wd-a",
        expectedVersion: 2,
        planId: planA.planId,
        consent: true,
      });
      assert.equal(confirmWithdrawn.statusCode, 409);
      assert.equal(confirmWithdrawn.json().code, "no_pending");
      assert.equal((await reportRow(reportA.reportId)).mode, "off");
      console.log("停发、即时收紧、撤回后保持静默通过");

      // ---------- 7. 共同成果：作者行、扩大确认、并发只成功一次 ----------
      const createB = await createReport({
        requestId: "cr-b",
        expectedVersion: r0,
        topicId,
        audience: "group",
        mode: "review",
        trigger: "on_result",
        workRef: "work:item_2",
        authors: ["qa"],
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(createB.statusCode, 200, createB.body);
      const reportB = createB.json();
      assert.deepEqual(reportB.publication, {
        effectiveAudience: "self",
        outbound: "review",
      });
      assert.deepEqual(
        (await authorRows(reportB.reportId)).map((r) => ({
          uid: r.uid,
          max_audience: r.max_audience,
          state: r.state,
          consent: r.consent,
        })),
        [
          { uid: "dev", max_audience: "group", state: "active", consent: true },
          { uid: "qa", max_audience: "self", state: "active", consent: false },
        ],
        "新作者以 self / consent=false 起步",
      );
      const qaList = (await listReports("", qaHeaders)).json();
      assert.equal(qaList.reports.length, 0);
      assert.equal(qaList.authored.length, 1);
      const authoredB = qaList.authored[0];
      assert.deepEqual(Object.keys(authoredB).sort(), [
        "audience",
        "author",
        "mode",
        "ownerUid",
        "policyVersion",
        "publication",
        "reportId",
        "state",
        "topicId",
        "trigger",
      ]);
      assert.equal(authoredB.ownerUid, "dev");
      assert.deepEqual(authoredB.author, {
        maxAudience: "self",
        state: "active",
        consent: false,
      });
      assert.equal("workRef" in authoredB, false, "作者视图不得含 workRef");
      assert.equal("taskId" in authoredB, false, "作者视图不得含 taskId");
      assert.deepEqual(
        Object.keys(qaList.authored[0]).sort(),
        Object.keys(authoredB).sort(),
      );
      assert.equal((authoredB as any).pending, undefined);
      // 作者本人同意使其 maxAudience 变宽：先待 owner 确认
      const qaConsent = await actReport(
        reportB.reportId,
        {
          action: "author_consent",
          requestId: "ac-b1",
          expectedVersion: 1,
          maxAudience: "room",
        },
        qaHeaders,
      );
      assert.equal(qaConsent.statusCode, 200, qaConsent.body);
      assert.equal(qaConsent.json().code, "confirm_required");
      assert.equal(qaConsent.json().policyVersion, 1);
      assert.equal(qaConsent.json().pending.kind, "widen_auto");
      assert.equal(
        "plan" in qaConsent.json().pending,
        false,
        "非 owner 不得看到待确认方案明细",
      );
      // owner 看到方案与核对清单（全部通过）
      const devListB = (await listReports())
        .json()
        .reports.find((r: any) => r.reportId === reportB.reportId);
      assert.ok(devListB.pending.plan);
      assert.equal(devListB.pending.plan.author.uid, "qa");
      assert.equal(devListB.pending.plan.author.maxAudience, "room");
      assert.deepEqual(devListB.pending.plan.checklist, {
        task: true,
        group: true,
        trigger: true,
        expiry: true,
        authors: true,
        policy: true,
      });
      assert.equal(devListB.authors.length, 2);
      const planB1 = qaConsent.json().pending.planId;
      // owner 确认：作者行生效、版本+1
      const confirmB1 = await actReport(reportB.reportId, {
        action: "confirm",
        requestId: "cf-b1",
        expectedVersion: 1,
        planId: planB1,
        consent: true,
      });
      assert.equal(confirmB1.statusCode, 200, confirmB1.body);
      assert.equal(confirmB1.json().code, "confirmed");
      assert.equal(confirmB1.json().outcome, "allow");
      assert.equal(confirmB1.json().policyVersion, 2);
      assert.deepEqual(confirmB1.json().publication, {
        effectiveAudience: "room",
        outbound: "review",
      });
      assert.deepEqual(
        (await authorRows(reportB.reportId)).map((r) => ({
          uid: r.uid,
          max_audience: r.max_audience,
          state: r.state,
          consent: r.consent,
        })),
        [
          { uid: "dev", max_audience: "group", state: "active", consent: true },
          { uid: "qa", max_audience: "room", state: "active", consent: true },
        ],
      );
      assert.equal((await pendingRows(reportB.reportId))[0].state, "confirmed");
      const replayConfirm = await actReport(reportB.reportId, {
        action: "confirm",
        requestId: "cf-b1",
        expectedVersion: 1,
        planId: planB1,
        consent: true,
      });
      assert.deepEqual(
        replayConfirm.json(),
        confirmB1.json(),
        "确认重放原结果",
      );
      assert.equal((await reportRow(reportB.reportId)).policy_version, 2);
      // 同 requestId 异载荷 conflict
      const conflictConfirm = await actReport(reportB.reportId, {
        action: "withdraw",
        requestId: "cf-b1",
        planId: planB1,
      });
      assert.equal(conflictConfirm.statusCode, 409);
      assert.equal(conflictConfirm.json().code, "conflict");
      // mode 扩大：doc review→final 需确认；旧 expectedVersion 的确认 stale
      const upB2 = await actReport(reportB.reportId, {
        action: "update",
        requestId: "up-b2",
        expectedVersion: 2,
        mode: "final",
      });
      assert.equal(upB2.statusCode, 200, upB2.body);
      assert.equal(upB2.json().code, "confirm_required");
      const planB2 = upB2.json().pending.planId;
      const staleConfirm = await actReport(reportB.reportId, {
        action: "confirm",
        requestId: "cf-b2",
        expectedVersion: 1,
        planId: planB2,
        consent: true,
      });
      assert.equal(staleConfirm.statusCode, 409);
      assert.equal(staleConfirm.json().code, "stale_revision");
      const confirmB2 = await actReport(reportB.reportId, {
        action: "confirm",
        requestId: "cf-b3",
        expectedVersion: 2,
        planId: planB2,
        consent: true,
      });
      assert.equal(confirmB2.statusCode, 200, confirmB2.body);
      assert.equal(confirmB2.json().policyVersion, 3);
      assert.deepEqual(confirmB2.json().publication, {
        effectiveAudience: "room",
        outbound: "allowed",
      });
      // 并发两确认：只成功一次，版本只增一
      const upB3 = await actReport(reportB.reportId, {
        action: "update",
        requestId: "up-b3",
        expectedVersion: 3,
        mode: "milestone",
      });
      assert.equal(upB3.json().code, "confirm_required");
      const planB3 = upB3.json().pending.planId;
      const [race1, race2] = await Promise.all([
        actReport(reportB.reportId, {
          action: "confirm",
          requestId: "cf-race-1",
          expectedVersion: 3,
          planId: planB3,
          consent: true,
        }),
        actReport(reportB.reportId, {
          action: "confirm",
          requestId: "cf-race-2",
          expectedVersion: 3,
          planId: planB3,
          consent: true,
        }),
      ]);
      const raceStatuses = [race1.statusCode, race2.statusCode].sort();
      assert.deepEqual(
        raceStatuses,
        [200, 409],
        race1.body + " | " + race2.body,
      );
      assert.equal((await reportRow(reportB.reportId)).policy_version, 4);
      assert.equal((await reportRow(reportB.reportId)).mode, "milestone");
      // 指令：先审 / 替换为先审且不发群 / 严禁发群
      const reviewB = await actReport(reportB.reportId, {
        action: "instruction",
        requestId: "in-b1",
        expectedVersion: 4,
        text: "补充：发群前让我审核",
      });
      assert.equal(reviewB.statusCode, 200, reviewB.body);
      assert.equal(reviewB.json().code, "review_required");
      assert.equal(reviewB.json().outcome, "require_review");
      assert.equal(reviewB.json().policyVersion, 5);
      assert.equal((await reportRow(reportB.reportId)).mode, "review");
      const replaceB = await actReport(reportB.reportId, {
        action: "instruction",
        requestId: "in-b2",
        expectedVersion: 5,
        text: "替换为：结果先给我确认，群里先不发",
      });
      assert.equal(replaceB.statusCode, 200, replaceB.body);
      assert.equal(replaceB.json().code, "replace_review");
      assert.equal(replaceB.json().policyVersion, 6);
      assert.equal((await reportRow(reportB.reportId)).audience, "room");
      assert.equal(
        (await reportRow(reportB.reportId)).mode,
        "review",
        "替换为：先审且不发群",
      );
      const negateB = await actReport(reportB.reportId, {
        action: "instruction",
        requestId: "in-b3",
        expectedVersion: 6,
        text: "补充：严禁发群",
      });
      assert.equal(negateB.statusCode, 200, negateB.body);
      assert.equal(negateB.json().code, "stopped");
      assert.equal(negateB.json().policyVersion, 7);
      assert.equal((await reportRow(reportB.reportId)).mode, "off");
      console.log("共同成果、扩大确认、并发与指令通过");

      // ---------- 8. 含混冻结、原文仅本人可见、不改工作状态 ----------
      const createC = await createReport({
        requestId: "cr-c",
        expectedVersion: r0,
        topicId,
        audience: "group",
        mode: "live",
        trigger: "on_result",
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(createC.statusCode, 200, createC.body);
      const reportC = createC.json();
      assert.deepEqual(reportC.publication, {
        effectiveAudience: "group",
        outbound: "allowed",
      });
      const isolatedBefore = await roomStateSnapshot();
      const ambiguousText = "群里先不发";
      const amb = await actReport(reportC.reportId, {
        action: "instruction",
        requestId: "in-c1",
        expectedVersion: 1,
        text: ambiguousText,
      });
      assert.equal(amb.statusCode, 200, amb.body);
      assert.equal(amb.json().code, "frozen");
      assert.equal(amb.json().outcome, "freeze");
      assert.equal(amb.json().policyVersion, 2);
      assert.equal(amb.json().pending.kind, "ambiguous_text");
      assert.equal(amb.json().pending.originalText, ambiguousText);
      assert.deepEqual(amb.json().publication, {
        effectiveAudience: "group",
        outbound: "frozen",
      });
      const rowC = await reportRow(reportC.reportId);
      assert.equal(rowC.state, "frozen");
      const pendingC = await pendingRows(reportC.reportId);
      assert.equal(pendingC.length, 1);
      assert.equal(pendingC[0].state, "pending");
      assert.equal(pendingC[0].original_text, ambiguousText);
      // 原文仅入 pending.original_text：不出现在公开事件、outbox、审计、请求表
      for (const table of ["room_event", "room_outbox", "room_audit"]) {
        const hit = await sql(
          `SELECT 1 FROM ${table} WHERE tenant=$1 AND room=$2 AND row_to_json(${table})::text LIKE $3`,
          tenant,
          roomId,
          "%" + ambiguousText + "%",
        );
        assert.equal(hit.length, 0, "含混原文不得进入 " + table);
      }
      // 含混冻结后：owner 视图带原文；非相关人看不到；不能 confirm/withdraw 掩盖
      const devC = (await listReports())
        .json()
        .reports.find((r: any) => r.reportId === reportC.reportId);
      assert.equal(devC.state, "frozen");
      assert.equal(devC.pending.kind, "ambiguous_text");
      assert.equal(devC.pending.originalText, ambiguousText);
      const qaListC = (await listReports("", qaHeaders)).json();
      assert.deepEqual(qaListC.reports, [], "非 owner 列表为空");
      assert.equal(
        qaListC.authored.some((r: any) => r.reportId === reportC.reportId),
        false,
        "非作者看不到含混报告",
      );
      for (const r of qaListC.authored) {
        assert.equal("pending" in r, false, "作者视图不得携带待确认原文");
        assert.equal("originalText" in r, false);
        assert.equal("workRef" in r, false, "作者视图不得泄露工作引用");
        assert.equal("taskId" in r, false, "作者视图不得泄露任务信息");
      }
      const confirmAmbig = await actReport(reportC.reportId, {
        action: "confirm",
        requestId: "cf-c1",
        expectedVersion: 2,
        planId: pendingC[0].id,
        consent: true,
      });
      assert.equal(confirmAmbig.statusCode, 409);
      assert.equal(confirmAmbig.json().code, "conflict");
      const withdrawAmbig = await actReport(reportC.reportId, {
        action: "withdraw",
        requestId: "wd-c1",
        planId: pendingC[0].id,
      });
      assert.equal(withdrawAmbig.statusCode, 409);
      assert.equal(withdrawAmbig.json().code, "conflict");
      // owner 先审指令解冻
      const resolveC = await actReport(reportC.reportId, {
        action: "instruction",
        requestId: "in-c2",
        expectedVersion: 2,
        text: "补充：发群前让我审核",
      });
      assert.equal(resolveC.statusCode, 200, resolveC.body);
      assert.equal(resolveC.json().code, "review_required");
      assert.equal(resolveC.json().policyVersion, 3);
      assert.equal((await reportRow(reportC.reportId)).state, "active");
      assert.equal(
        (await pendingRows(reportC.reportId))[0].state,
        "superseded",
      );
      // 工作隔离：以上所有动作前后工作状态不变
      const isolatedAfter = await roomStateSnapshot();
      assert.deepEqual(
        isolatedAfter,
        isolatedBefore,
        "汇报动作不得改动工作状态",
      );
      // 显式扩大指令 → 待确认 → 确认生效
      const widenC = await actReport(reportC.reportId, {
        action: "instruction",
        requestId: "in-c3",
        expectedVersion: 3,
        text: "可以直接发群",
      });
      assert.equal(widenC.statusCode, 200, widenC.body);
      assert.equal(widenC.json().code, "confirm_required");
      assert.equal((await reportRow(reportC.reportId)).policy_version, 3);
      const confirmC = await actReport(reportC.reportId, {
        action: "confirm",
        requestId: "cf-c2",
        expectedVersion: 3,
        planId: widenC.json().pending.planId,
        consent: true,
      });
      assert.equal(confirmC.statusCode, 200, confirmC.body);
      assert.equal(confirmC.json().code, "confirmed");
      assert.equal(confirmC.json().policyVersion, 4);
      assert.equal((await reportRow(reportC.reportId)).mode, "live");
      assert.deepEqual(confirmC.json().publication, {
        effectiveAudience: "group",
        outbound: "allowed",
      });
      console.log("含混冻结、原文隔离与工作隔离通过");

      // ---------- 9. 到期：最早期限、过期拒绝、记录保留 ----------
      const createD = await createReport({
        requestId: "cr-d",
        expectedVersion: r0,
        topicId,
        audience: "room",
        mode: "review",
        expiresAtMs: now + hour,
        consent: true,
      });
      const reportD = createD.json();
      const upD = await actReport(reportD.reportId, {
        action: "update",
        requestId: "up-d1",
        expectedVersion: 1,
        mode: "live",
      });
      assert.equal(upD.json().code, "confirm_required");
      const planD = upD.json().pending.planId;
      // 把本人约定到期改到过去（不等待、不 sleep）
      await sql(
        "UPDATE room_report SET expires=clock_timestamp()-interval '1 second' WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        reportD.reportId,
      );
      const confirmD = await actReport(reportD.reportId, {
        action: "confirm",
        requestId: "cf-d1",
        expectedVersion: 1,
        planId: planD,
        consent: true,
      });
      assert.equal(confirmD.statusCode, 409, confirmD.body);
      assert.equal(confirmD.json().code, "expired");
      assert.equal(confirmD.json().policyVersion, 2, "到期标记落库且版本+1");
      const rowD = await reportRow(reportD.reportId);
      assert.equal(rowD.state, "expired");
      assert.equal(rowD.policy_version, 2);
      assert.equal((await pendingRows(reportD.reportId))[0].state, "expired");
      const lateD = await actReport(reportD.reportId, {
        action: "instruction",
        requestId: "in-d1",
        expectedVersion: 2,
        text: "可以直接发群",
      });
      assert.equal(lateD.statusCode, 409);
      assert.equal(lateD.json().code, "expired");
      assert.equal((await reportRow(reportD.reportId)).policy_version, 2);
      assert.equal((await reportRow(reportD.reportId)).state, "expired");
      assert.equal(
        (await sql("SELECT 1 FROM room_report WHERE id=$1", reportD.reportId))
          .length,
        1,
        "到期只标记不删行",
      );
      // 任务期限最早
      const createE = await createReport({
        requestId: "cr-e",
        expectedVersion: r0,
        topicId,
        audience: "room",
        mode: "review",
        expiresAtMs: now + 2 * hour,
        taskExpiresAtMs: now + hour,
        consent: true,
      });
      const reportE = createE.json();
      const beforeTaskDeadline = (await listReports())
        .json()
        .reports.find((r: any) => r.reportId === reportE.reportId);
      assert.equal(
        beforeTaskDeadline.effectiveExpiresAtMs,
        beforeTaskDeadline.expiresAtMs - hour,
        "有效到期取本人约定/任务期限中最早者",
      );
      await sql(
        "UPDATE room_report SET task_deadline=clock_timestamp()-interval '1 second' WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        reportE.reportId,
      );
      const afterTask = (await listReports())
        .json()
        .reports.find((r: any) => r.reportId === reportE.reportId);
      assert.equal(afterTask.state, "expired");
      assert.equal(afterTask.publication.outbound, "expired");
      console.log("到期取最早、过期拒绝与记录保留通过");

      // ---------- 10. 作者撤权、owner 不可代管、作者本人恢复 ----------
      const createG = await createReport({
        requestId: "cr-g",
        expectedVersion: r0,
        topicId,
        audience: "group",
        mode: "review",
        authors: ["qa"],
        expiresAtMs: now + hour,
        consent: true,
      });
      const reportG = createG.json();
      assert.equal(createG.json().publication.effectiveAudience, "self");
      const qaConsentG = await actReport(
        reportG.reportId,
        {
          action: "author_consent",
          requestId: "ac-g1",
          expectedVersion: 1,
          maxAudience: "group",
        },
        qaHeaders,
      );
      assert.equal(qaConsentG.json().code, "confirm_required");
      const confirmG1 = await actReport(reportG.reportId, {
        action: "confirm",
        requestId: "cf-g1",
        expectedVersion: 1,
        planId: qaConsentG.json().pending.planId,
        consent: true,
      });
      assert.equal(confirmG1.statusCode, 200, confirmG1.body);
      assert.equal(confirmG1.json().code, "confirmed");
      assert.deepEqual(confirmG1.json().publication, {
        effectiveAudience: "group",
        outbound: "review",
      });
      // 作者本人撤权 → 冻结、有效受众 self
      const qaRevoke = await actReport(
        reportG.reportId,
        {
          action: "author_revoke",
          requestId: "ar-g1",
          expectedVersion: 2,
        },
        qaHeaders,
      );
      assert.equal(qaRevoke.statusCode, 200, qaRevoke.body);
      assert.equal(qaRevoke.json().code, "revoked");
      assert.equal(qaRevoke.json().outcome, "freeze");
      assert.equal(qaRevoke.json().policyVersion, 3);
      assert.deepEqual(qaRevoke.json().publication, {
        effectiveAudience: "self",
        outbound: "frozen",
      });
      assert.equal((await reportRow(reportG.reportId)).state, "frozen");
      // owner 不能单方面恢复：先出方案但确认被拒 author_denied
      const ownerWidenG = await actReport(reportG.reportId, {
        action: "instruction",
        requestId: "in-g1",
        expectedVersion: 3,
        text: "可以直接发群",
      });
      assert.equal(ownerWidenG.statusCode, 200, ownerWidenG.body);
      assert.equal(ownerWidenG.json().code, "confirm_required");
      assert.equal(
        ownerWidenG.json().pending.plan.checklist.authors,
        false,
        "作者撤权后清单 authors=false，缺项不可确认",
      );
      const ownerConfirmG = await actReport(reportG.reportId, {
        action: "confirm",
        requestId: "cf-g2",
        expectedVersion: 3,
        planId: ownerWidenG.json().pending.planId,
        consent: true,
      });
      assert.equal(ownerConfirmG.statusCode, 409, ownerConfirmG.body);
      assert.equal(ownerConfirmG.json().code, "author_denied");
      assert.equal((await reportRow(reportG.reportId)).state, "frozen");
      assert.equal((await reportRow(reportG.reportId)).policy_version, 3);
      // owner 不能代签或改他人作者行
      const ownerForge = await actReport(reportG.reportId, {
        action: "author_consent",
        requestId: "ac-forge",
        expectedVersion: 3,
        maxAudience: "group",
      });
      assert.equal(ownerForge.statusCode, 409);
      assert.equal(ownerForge.json().code, "denied");
      const ownerRevokeOther = await actReport(reportG.reportId, {
        action: "author_revoke",
        requestId: "ar-forge",
        expectedVersion: 3,
      });
      assert.equal(ownerRevokeOther.statusCode, 409);
      assert.equal(ownerRevokeOther.json().code, "denied");
      // 只有作者本人 author_consent 才能恢复；恢复需 owner 确认才生效
      const qaRestore = await actReport(
        reportG.reportId,
        {
          action: "author_consent",
          requestId: "ac-g2",
          expectedVersion: 3,
          maxAudience: "group",
        },
        qaHeaders,
      );
      assert.equal(qaRestore.statusCode, 200, qaRestore.body);
      assert.equal(qaRestore.json().code, "confirm_required");
      const confirmG3 = await actReport(reportG.reportId, {
        action: "confirm",
        requestId: "cf-g3",
        expectedVersion: 3,
        planId: qaRestore.json().pending.planId,
        consent: true,
      });
      assert.equal(confirmG3.statusCode, 200, confirmG3.body);
      assert.equal(confirmG3.json().code, "confirmed");
      assert.equal(confirmG3.json().policyVersion, 4);
      assert.equal((await reportRow(reportG.reportId)).state, "active");
      assert.deepEqual(
        (await authorRows(reportG.reportId)).map((r) => ({
          uid: r.uid,
          state: r.state,
          consent: r.consent,
          max_audience: r.max_audience,
        })),
        [
          { uid: "dev", state: "active", consent: true, max_audience: "group" },
          { uid: "qa", state: "active", consent: true, max_audience: "group" },
        ],
      );
      console.log("作者撤权、owner 不可代管与作者本人恢复通过");

      // ---------- 11. 设备 RPC：与网页共用同一决策与幂等域 ----------
      const devDev = await device("dev");
      const devQa = await device("qa");
      const devOps = await device("ops");
      const baseOp = {
        roomId,
        agentsV2: true,
        collabV1: true,
      };
      const getOp = (extra: object = {}) => ({
        op: "room_report_get",
        ...baseOp,
        ...extra,
      });
      // 开关关闭 → 400
      delete process.env.WB_ROOM_COLLAB_V1;
      await rpc(devDev, getOp(), 400);
      await rpc(
        devDev,
        {
          op: "room_report_decide",
          ...baseOp,
          reportId: reportA.reportId,
          requestId: "d-off",
          expectedVersion: 2,
          decision: "stop",
        },
        400,
      );
      process.env.WB_ROOM_COLLAB_V1 = "true";
      // 未协商 collabV1 / 缺失能力位 → 400
      await rpc(devDev, { op: "room_report_get", roomId, agentsV2: true }, 400);
      await rpc(
        devDev,
        {
          op: "room_report_decide",
          roomId,
          agentsV2: true,
          collabV1: true,
          reportId: reportA.reportId,
          requestId: "d-noconsent",
          expectedVersion: 2,
          decision: "confirm",
          planId: randomUUID(),
        },
        400,
      );
      // 未授权/失效设备 → 401
      await app
        .inject({
          method: "POST",
          url: "/duet/rpc",
          headers: { host: "127.0.0.1", authorization: "Bearer xd_invalid" },
          payload: getOp(),
        })
        .then((res) => assert.equal(res.statusCode, 401));
      // 非成员设备 → 404
      await rpc(devOps, getOp(), 404);
      // 本人 get：只返回与 device.uid 相关，且不含令牌/会话/目录
      const devView = await rpc(devDev, getOp());
      assert.deepEqual(Object.keys(devView).sort(), ["authored", "reports"]);
      assert.ok(
        devView.reports.some((r: any) => r.reportId === reportA.reportId),
        "dev 设备应看到本人 report",
      );
      assert.equal(
        devView.authored.some((r: any) => r.ownerUid === "dev"),
        false,
      );
      const qaView = await rpc(devQa, getOp());
      assert.equal(
        qaView.reports.some((r: any) => r.reportId === reportA.reportId),
        false,
        "qa 设备不得看到 dev 的 report",
      );
      assert.ok(
        qaView.authored.some((r: any) => r.reportId === reportB.reportId),
        "qa 设备应看到被授权的 authored",
      );
      const forbidden = [
        "token",
        "session",
        "cookie",
        "csrf",
        "directory",
        "device",
      ];
      const scan = (value: unknown, path: string) => {
        if (typeof value === "string") {
          assert.ok(
            !value.includes(devDev.token) && !value.includes(devQa.token),
            "响应不得包含设备令牌 @" + path,
          );
          return;
        }
        if (Array.isArray(value)) {
          value.forEach((item, i) => scan(item, path + "[" + i + "]"));
          return;
        }
        if (value && typeof value === "object") {
          for (const [key, item] of Object.entries(value)) {
            assert.ok(
              !forbidden.includes(key.toLowerCase()),
              "响应不得包含字段 " + key + " @" + path,
            );
            scan(item, path + "." + key);
          }
        }
      };
      scan(devView, "get.dev");
      scan(qaView, "get.qa");
      await rpc(devQa, getOp({ reportId: reportA.reportId }), 404);
      await rpc(devQa, getOp({ reportId: randomUUID() }), 404);
      await rpc(devDev, getOp({ reportId: reportB.reportId }), 200);
      // 设备 decide 与网页一致：创建 H 后设备停发，重放原结果，跨入口同 requestId 冲突
      const createH = await createReport({
        requestId: "cr-h",
        expectedVersion: r0,
        topicId,
        audience: "group",
        mode: "live",
        trigger: "on_result",
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(createH.statusCode, 200, createH.body);
      const reportH = createH.json();
      const devStop = await rpc(devDev, {
        op: "room_report_decide",
        ...baseOp,
        reportId: reportH.reportId,
        requestId: "d-stop-1",
        expectedVersion: 1,
        decision: "stop",
      });
      assert.equal(devStop.code, "stopped");
      assert.equal(devStop.policyVersion, 2);
      assert.deepEqual(devStop.publication, {
        effectiveAudience: "group",
        outbound: "stopped",
      });
      const devStopReplay = await rpc(devDev, {
        op: "room_report_decide",
        ...baseOp,
        reportId: reportH.reportId,
        requestId: "d-stop-1",
        expectedVersion: 1,
        decision: "stop",
      });
      assert.deepEqual(devStopReplay, devStop, "设备端幂等重放原结果");
      assert.equal((await reportRow(reportH.reportId)).policy_version, 2);
      const crossEntry = await actReport(reportH.reportId, {
        action: "stop",
        requestId: "d-stop-1",
        expectedVersion: 2,
      });
      assert.equal(crossEntry.statusCode, 409);
      assert.equal(
        crossEntry.json().code,
        "conflict",
        "同 requestId 跨入口异载荷冲突",
      );
      assert.equal((await reportRow(reportH.reportId)).policy_version, 2);
      // 设备扩大 → confirm_required → 设备确认
      const createI = await createReport({
        requestId: "cr-i",
        expectedVersion: r0,
        topicId,
        audience: "room",
        mode: "review",
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(createI.statusCode, 200, createI.body);
      const reportI = createI.json();
      const devUp = await rpc(devDev, {
        op: "room_report_decide",
        ...baseOp,
        reportId: reportI.reportId,
        requestId: "d-up-1",
        expectedVersion: 1,
        decision: "update",
        mode: "live",
      });
      assert.equal(devUp.code, "confirm_required");
      assert.equal(devUp.policyVersion, 1);
      assert.equal(devUp.pending.kind, "widen_auto");
      assert.ok(devUp.pending.plan, "owner 设备可见待确认方案");
      const devConfirm = await rpc(devDev, {
        op: "room_report_decide",
        ...baseOp,
        reportId: reportI.reportId,
        requestId: "d-cf-1",
        expectedVersion: 1,
        decision: "confirm",
        planId: devUp.pending.planId,
        consent: true,
      });
      assert.equal(devConfirm.code, "confirmed");
      assert.equal(devConfirm.policyVersion, 2);
      assert.equal((await reportRow(reportI.reportId)).mode, "live");
      // 非 owner 且非作者设备操作 dev 的 report → 404；作者设备可做作者动作
      await rpc(
        devQa,
        {
          op: "room_report_decide",
          ...baseOp,
          reportId: reportI.reportId,
          requestId: "d-qa-stop",
          decision: "stop",
        },
        404,
      );
      const qaDevRevoke = await rpc(devQa, {
        op: "room_report_decide",
        ...baseOp,
        reportId: reportG.reportId,
        requestId: "d-qa-revoke",
        decision: "author_revoke",
      });
      // qa 已在上一节 restore 且 active；设备撤权再次冻结
      assert.equal(qaDevRevoke.code, "revoked");
      assert.equal((await reportRow(reportG.reportId)).state, "frozen");
      assert.equal(
        (await reportRow(reportG.reportId)).policy_version,
        5,
        "设备撤权与网页共用同一版本链",
      );
      console.log("设备 RPC：能力位、401/404、DTO 白名单与共享决策通过");

      // ---------- 12. 版本连续、change 只追加、迁移幂等 ----------
      const allReports = await sql(
        "SELECT id,policy_version FROM room_report WHERE tenant=$1 AND room=$2 ORDER BY created_at,id",
        tenant,
        roomId,
      );
      for (const report of allReports) {
        const changes = await changeRows(report.id);
        assert.equal(
          changes.length,
          report.policy_version,
          "change 行数须等于版本号 " + report.id,
        );
        assert.deepEqual(
          changes.map((c) => c.version),
          changes.map((_, i) => i + 1),
          "version 连续无跳号 " + report.id,
        );
        assert.equal(changes[0].source, "web", "首个版本来自创建 " + report.id);
        assert.equal(changes[0].decision, "created");
      }
      await db.migrate();
      console.log("版本连续、change 只追加与迁移重跑通过");

      // ---------- 13. 过期房间/旁听/暂停房间的前置门 ----------
      // 旁听：可读本人列表，不可创建
      const leadList = await listReports("", leadHeaders, room2);
      assert.equal(leadList.statusCode, 200, leadList.body);
      assert.deepEqual(leadList.json(), { reports: [], authored: [] });
      const r2 = await rev(room2);
      const opsCreate = await post(
        "/rooms/" + room2 + "/reports",
        {
          requestId: "cr-room2",
          expectedVersion: r2,
          topicId: defaultTopicId(tenant, room2),
          audience: "room",
          mode: "review",
          expiresAtMs: now + hour,
          consent: true,
        },
        opsHeaders,
      );
      assert.equal(opsCreate.statusCode, 200, opsCreate.body);
      const report2 = opsCreate.json();
      const leadCreate = await post(
        "/rooms/" + room2 + "/reports",
        {
          requestId: "cr-lead",
          expectedVersion: r2,
          topicId: defaultTopicId(tenant, room2),
          audience: "room",
          expiresAtMs: now + hour,
          consent: true,
        },
        leadHeaders,
      );
      assert.equal(leadCreate.statusCode, 409, leadCreate.body);
      assert.equal(leadCreate.json().code, "denied", "旁听不可写");
      // 暂停房间：只允许 stop、author_revoke、读取
      assert.equal((await send("暂停", "ops", "group2")).code, "paused");
      const pausedWiden = await post(
        "/rooms/" + room2 + "/reports/" + report2.reportId,
        {
          action: "update",
          requestId: "p-up",
          expectedVersion: 1,
          mode: "live",
        },
        opsHeaders,
      );
      assert.equal(pausedWiden.statusCode, 409, pausedWiden.body);
      assert.equal(pausedWiden.json().code, "denied");
      const pausedInstruction = await post(
        "/rooms/" + room2 + "/reports/" + report2.reportId,
        {
          action: "instruction",
          requestId: "p-in",
          expectedVersion: 1,
          text: "严禁发群",
        },
        opsHeaders,
      );
      assert.equal(pausedInstruction.statusCode, 409, pausedInstruction.body);
      const pausedList = await listReports("", opsHeaders, room2);
      assert.equal(pausedList.statusCode, 200, pausedList.body);
      const pausedStop = await post(
        "/rooms/" + room2 + "/reports/" + report2.reportId,
        { action: "stop", requestId: "p-stop", expectedVersion: 1 },
        opsHeaders,
      );
      assert.equal(pausedStop.statusCode, 200, pausedStop.body);
      assert.equal(pausedStop.json().code, "stopped");
      assert.equal(pausedStop.json().policyVersion, 2);
      console.log("旁听与暂停房间前置门通过");

      // ---------- 14. 作者离房（system 撤权）与群变更冻结 ----------
      const createJ = await createReport({
        requestId: "cr-j",
        expectedVersion: r0,
        topicId,
        audience: "room",
        mode: "review",
        authors: ["qa"],
        expiresAtMs: now + hour,
        consent: true,
      });
      assert.equal(createJ.statusCode, 200, createJ.body);
      const reportJ = createJ.json();
      const ambJ = await actReport(reportJ.reportId, {
        action: "instruction",
        requestId: "in-j1",
        expectedVersion: 1,
        text: "发到群里时大家看一下",
      });
      assert.equal(ambJ.json().code, "frozen");
      const devJ = (await listReports())
        .json()
        .reports.find((r: any) => r.reportId === reportJ.reportId);
      assert.equal(devJ.pending.originalText, "发到群里时大家看一下");
      const qaJ = (await listReports("", qaHeaders))
        .json()
        .authored.find((r: any) => r.reportId === reportJ.reportId);
      assert.ok(qaJ, "作者视图仍列出该报告");
      assert.equal("pending" in qaJ, false, "作者视图不得含 pending 原文");
      // qa 离开：withdrawn + 名册收缩（保持目录/名册快照一致）
      await sql(
        "UPDATE room_member SET withdrawn=true,device=NULL,mode=NULL,consent=false,seen=NULL WHERE tenant=$1 AND room=$2 AND uid='qa'",
        tenant,
        roomId,
      );
      await sql(
        `UPDATE room SET members_snapshot='["dev"]'::jsonb WHERE tenant=$1 AND id=$2`,
        tenant,
        roomId,
      );
      rosters.group = ["dev"];
      const afterLeave = (await listReports()).json().reports as any[];
      const rowJ = await reportRow(reportJ.reportId);
      assert.equal(rowJ.state, "frozen");
      const authorsJ = await authorRows(reportJ.reportId);
      assert.equal(
        authorsJ.find((a) => a.uid === "qa").state,
        "revoked",
        "作者离房须被置 revoked",
      );
      assert.equal(authorsJ.find((a) => a.uid === "qa").consent, false);
      assert.equal(
        authorsJ.find((a) => a.uid === "dev").state,
        "active",
        "owner 作者行不受影响",
      );
      const changesJ = await changeRows(reportJ.reportId);
      assert.equal(
        changesJ.some((c) => c.source === "system" && c.decision === "revoked"),
        true,
        "离房撤权以 system 来源留痕",
      );
      assert.ok(
        afterLeave.some(
          (r) => r.reportId === reportJ.reportId && r.state === "frozen",
        ),
      );
      // 群变更（chat_id 改变）→ 判定冻结；owner 不能单方面恢复
      await sql(
        "UPDATE room SET chat_id='group-renamed' WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      rosters["group-renamed"] = ["dev"];
      const afterRename = (await listReports()).json().reports as any[];
      const rowC2 = await reportRow(reportC.reportId);
      assert.ok(
        ["active", "frozen"].includes(rowC2.state),
        "群变更后报告仍存在",
      );
      assert.equal(rowC2.state, "frozen", "群基线变化须冻结");
      const devC2 = afterRename.find((r) => r.reportId === reportC.reportId);
      assert.equal(devC2.publication.outbound, "frozen");
      const widenAfterDrift = await actReport(reportC.reportId, {
        action: "instruction",
        requestId: "in-c4",
        expectedVersion: rowC2.policy_version,
        text: "可以直接发群",
      });
      assert.equal(widenAfterDrift.statusCode, 200, widenAfterDrift.body);
      assert.equal(widenAfterDrift.json().code, "confirm_required");
      assert.equal(
        widenAfterDrift.json().pending.plan.checklist.group,
        false,
        "群变更后清单 group=false",
      );
      const confirmAfterDrift = await actReport(reportC.reportId, {
        action: "confirm",
        requestId: "cf-c4",
        expectedVersion: rowC2.policy_version,
        planId: widenAfterDrift.json().pending.planId,
        consent: true,
      });
      assert.equal(confirmAfterDrift.statusCode, 409, confirmAfterDrift.body);
      assert.equal(confirmAfterDrift.json().code, "group_changed");
      assert.equal((await reportRow(reportC.reportId)).state, "frozen");
      assert.equal(
        (await reportRow(reportC.reportId)).policy_version,
        rowC2.policy_version,
        "群变更冻结后 owner 不能单方面恢复或推进版本",
      );
      console.log("作者离房撤权与群变更冻结通过");

      // ---------- 15. 回归：旧接口未被报告能力改变 ----------
      // （旧接口由 tests/room-web / room-topics / room-rpc 等回归覆盖；此处核对
      //  关闭新开关后报告路由消失且房间仍保持原状态。）
      process.env.WB_ROOM_COLLAB_V1 = "false";
      empty404(await listReports(), "关闭后列表");
      process.env.WB_ROOM_COLLAB_V1 = "true";
      assert.equal(
        (
          await sql(
            "SELECT 1 FROM room_report_request WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        ).length > 0,
        true,
      );
      console.log("room-report OK");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
