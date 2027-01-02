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
import { roomBridge } from "../apps/worker/room-bridge.ts";
import type { RoomOptions } from "../packages/adapters/room-feishu.ts";
import { roomCommand } from "../apps/server/room-rpc.ts";
import { hash } from "../packages/domain/model.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import { reportsEnabled } from "../packages/db/room-report.ts";
import {
  REPORT_MAX_ATTEMPTS,
  REPORT_MERGE_WINDOW_MS,
  REPORT_RETRY_WINDOW_MS,
  confirmedSnapshot,
  renderReportText,
  reportDeliveryEnabled,
  reportPhases,
  reportReceiptFields,
  reportSubmitFields,
  reportSubmitPayload,
  reportSummarySchema,
  reportTerminalBases,
} from "../packages/db/room-report-outbox.ts";

// C02 (#161) 汇报外发与回执：按 C01 唯一策略检查投递摘要、冻结最后公开进度、
// 核对不明回执。覆盖：协议正反 fixture、开关与门控、鉴权与按键查询、唯一键
// 幂等、终态键、假时钟合并、首条未发无假历史、发送前复核、停发竞态、关同步
// 后继续工作、重连复测、超时重启、未知回执隔离、终态/失败/未复现语义、手动
// 批准、live→off/final、旁观者只见已确认快照、迁移升级、隐私与边界。
// 全部使用虚构 uid（dev/qa/ops）、虚构材料与假飞书（RoomOptions.call）。

// ---------- 0. 纯协议：正反 fixture、常量、模板、开关 ----------
const fixture = JSON.parse(
  readFileSync("tests/fixtures/room-report-delivery.json", "utf8"),
) as {
  version: number;
  constants: Record<string, number>;
  schemas: { submit: string[]; summary: string[]; receipt: string[] };
  phases: string[];
  terminalBases: string[];
  submit: Record<string, unknown>[];
  invalid: { label: string; payload: Record<string, unknown> }[];
  receipt: {
    valid: Record<string, unknown>[];
    invalid: { label: string; payload: Record<string, unknown> }[];
  };
  business: string[];
};
assert.equal(fixture.version, 1);
const envelope = {
  roomId: "55555555-5555-4555-8555-555555555555",
  agentsV2: true,
  collabV1: true,
};
// schema 与 fixture 双向一致：改字段必改 fixture。
assert.deepEqual(
  Object.keys(reportSubmitFields.shape).sort(),
  [...fixture.schemas.submit].sort(),
);
assert.deepEqual(
  Object.keys(reportSummarySchema.shape).sort(),
  [...fixture.schemas.summary].sort(),
);
assert.deepEqual(
  Object.keys(reportReceiptFields.shape).sort(),
  [...fixture.schemas.receipt].sort(),
);
assert.deepEqual([...reportPhases], fixture.phases);
assert.deepEqual([...reportTerminalBases], fixture.terminalBases);
assert.equal(REPORT_MERGE_WINDOW_MS, fixture.constants.mergeWindowMs);
assert.equal(REPORT_MAX_ATTEMPTS, fixture.constants.maxAttempts);
assert.equal(REPORT_RETRY_WINDOW_MS, fixture.constants.retryWindowMs);
const usedSubmit = new Set<string>();
const usedSummary = new Set<string>();
const seenPhases = new Set<string>();
const seenBases = new Set<string>();
for (const sample of fixture.submit) {
  const parsed = reportSubmitPayload.safeParse(sample);
  assert(
    parsed.success,
    "正样例须通过 submit schema: " +
      JSON.stringify(sample) +
      " " +
      JSON.stringify(parsed.error?.issues),
  );
  for (const key of Object.keys(sample)) usedSubmit.add(key);
  for (const key of Object.keys(sample.summary as object)) usedSummary.add(key);
  seenPhases.add(String(sample.phase));
  if (sample.terminalBasis !== undefined)
    seenBases.add(String(sample.terminalBasis));
  const envelopeParsed = roomCommand.safeParse({
    ...envelope,
    op: "room_report_submit",
    ...sample,
  });
  assert(
    envelopeParsed.success,
    "正样例须通过 roomCommand: " + JSON.stringify(envelopeParsed.error?.issues),
  );
}
assert.deepEqual([...usedSubmit].sort(), [...fixture.schemas.submit].sort());
assert.deepEqual([...usedSummary].sort(), [...fixture.schemas.summary].sort());
assert.deepEqual([...seenPhases].sort(), fixture.phases.slice().sort());
assert.deepEqual([...seenBases].sort(), fixture.terminalBases.slice().sort());
// 语义反例只在 payload 层被拒（op 层由 handler 重校验）；其余反例在两层都被拒。
const semanticOnly = new Set([
  "终态缺少 terminalBasis",
  "非终态携带 terminalBasis",
  "manualApproval 版本与摘要版本不一致",
]);
for (const bad of fixture.invalid) {
  const parsed = reportSubmitPayload.safeParse(bad.payload);
  assert.equal(
    parsed.success,
    false,
    "反样例须被 payload schema 拒绝: " + bad.label,
  );
  const opParsed = roomCommand.safeParse({
    ...envelope,
    op: "room_report_submit",
    ...bad.payload,
  });
  if (semanticOnly.has(bad.label))
    assert.equal(
      opParsed.success,
      true,
      "语义反例由 handler 拒绝: " + bad.label,
    );
  else
    assert.equal(
      opParsed.success,
      false,
      "反样例须被 op 严格 schema 拒绝: " + bad.label,
    );
}
for (const sample of fixture.receipt.valid) {
  assert(reportReceiptFields.safeParse(sample).success);
  assert(
    roomCommand.safeParse({
      ...envelope,
      op: "room_report_receipt",
      ...sample,
    }).success,
  );
}
for (const bad of fixture.receipt.invalid) {
  assert.equal(
    reportReceiptFields.safeParse(bad.payload).success,
    false,
    "receipt 反样例须被拒: " + bad.label,
  );
  assert.equal(
    roomCommand.safeParse({
      ...envelope,
      op: "room_report_receipt",
      ...bad.payload,
    }).success,
    false,
    "receipt 反样例须被 op 严格 schema 拒绝: " + bad.label,
  );
}
assert(fixture.business.length >= 7);
// 固定模板：三种终态标签互不相同，阶段标签固定，不含私有元数据。
const labels = reportTerminalBases.map((basis) =>
  renderReportText(
    { heading: "标题", bullets: ["要点一", "要点二"] },
    "terminal",
    basis,
  ),
);
assert.equal(new Set(labels).size, 3);
assert(labels[0].includes("【结果】"));
assert(labels[1].includes("【未复现】"));
assert(labels[2].includes("【失败】"));
assert(
  renderReportText({ heading: "标题" }, "blocked").includes(
    "【阶段变化：已阻塞】",
  ),
);
assert(renderReportText({ heading: "标题" }, "progress").includes("【进度】"));
assert(
  renderReportText({ heading: "标题" }, "started").includes("【进度：已开始】"),
);
const rendered = renderReportText(
  { heading: " 标题 ", bullets: [" 要点 "] },
  "progress",
);
assert.equal(rendered, "【进度】\n标题\n· 要点");
assert(!rendered.includes("/rooms/") && !rendered.includes("http"));
// 开关交集：reportDeliveryEnabled 完全沿用 reportsEnabled（不新增 WB_*）。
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
  assert.equal(reportDeliveryEnabled(env), false, JSON.stringify(env));
  assert.equal(reportDeliveryEnabled(env), reportsEnabled(env));
}
assert.equal(
  reportDeliveryEnabled({ WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true" }),
  true,
);
console.log("协议正反 fixture、固定模板与开关真值表通过");

// ---------- 1. 隔离 PostgreSQL 集群与旧库升级 ----------
const pg = await cluster("test-report-delivery-" + randomUUID());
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
    "room_controls.sql",
    "room_reports.sql",
    "room_invitations.sql",
    "room_group_entry.sql",
  ];
  // 1.1 旧库升级：已跑到 room_group_entry.sql（本单前末项），再跑 room_report_delivery.sql 两次。
  const legacy = new Client({
    connectionString: await pg.database("wb_delivery_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of legacyMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const before = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name IN ('room_report_outbox','room_report_public')",
    );
    assert.equal(before.rowCount, 0, "旧库不应已有投递表");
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
    const topicId = defaultTopicId("fixture", "legacy-room");
    const reportIds = (
      await legacy.query<{ id: string }>(
        `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires)
         VALUES('fixture','legacy-room',$1,'dev','group',now()+interval '5 hours') RETURNING id`,
        [topicId],
      )
    ).rows;
    const legacyReport = reportIds[0].id;
    const sqlText = readFileSync("migrations/room_report_delivery.sql", "utf8");
    await legacy.query(sqlText);
    await legacy.query(sqlText);
    for (const table of ["room_report_outbox", "room_report_public"]) {
      const exists = await legacy.query(
        "SELECT 1 FROM information_schema.tables WHERE table_name=$1",
        [table],
      );
      assert.equal(exists.rowCount, 1, "重跑后须存在表 " + table);
    }
    const indexRows = await legacy.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename IN ('room_report_outbox','room_report_public')",
    );
    const indexNames = new Set(indexRows.rows.map((r) => r.indexname));
    for (const index of [
      "room_report_outbox_event",
      "room_report_outbox_terminal",
      "room_report_outbox_entry",
      "room_report_outbox_manual",
      "room_report_outbox_due",
      "room_report_outbox_quarantine",
    ])
      assert(indexNames.has(index), "须存在唯一/索引 " + index);
    assert.equal(
      (
        await legacy.query(
          "SELECT count(*)::int AS n FROM room_report_outbox UNION ALL SELECT count(*)::int FROM room_report_public",
        )
      ).rows
        .map((r) => r.n)
        .join(","),
      "0,0",
      "迁移零回填",
    );
    // 约束反例：非法 audience/kind/phase/terminal_basis/state/channel/source。
    const insertOutbox = (
      overrides: Record<string, unknown>,
      reportId = legacyReport,
    ) => {
      const row: Record<string, unknown> = {
        audience: "group",
        kind: "progress",
        phase: "progress",
        terminal_basis: null,
        artifact_version: 1,
        policy_version: 1,
        source_event_id: "ev-1",
        summary: JSON.stringify({ heading: "虚构摘要" }),
        text: "【进度】\n虚构摘要",
        channel: "web",
        state: "pending",
        uuid: randomUUID(),
        digest: "d",
        ...overrides,
      };
      return legacy.query(
        `INSERT INTO room_report_outbox
           (tenant,room,report,audience,kind,phase,terminal_basis,artifact_version,policy_version,source_event_id,occurred_at,summary,text,channel,uuid,digest,state)
         VALUES('fixture','legacy-room',$1,$2,$3,$4,$5,$6,$7,$8,now(),$9::jsonb,$10,$11,$12,$13,$14)`,
        [
          reportId,
          row.audience,
          row.kind,
          row.phase,
          row.terminal_basis,
          row.artifact_version,
          row.policy_version,
          row.source_event_id,
          row.summary,
          row.text,
          row.channel,
          row.uuid,
          row.digest,
          row.state,
        ],
      );
    };
    await assert.rejects(
      insertOutbox({ audience: "self" }),
      /room_report_outbox_audience_check/,
    );
    await assert.rejects(
      insertOutbox({ kind: "notice" }),
      /room_report_outbox_kind_check|room_report_outbox_terminal_shape_check/,
    );
    await assert.rejects(
      insertOutbox({ phase: "bogus" }),
      /room_report_outbox_phase_check/,
    );
    await assert.rejects(
      insertOutbox({ state: "bogus" }),
      /room_report_outbox_state_check/,
    );
    await assert.rejects(
      insertOutbox({ channel: "direct" }),
      /room_report_outbox_channel_check/,
    );
    await assert.rejects(
      insertOutbox({
        kind: "terminal",
        phase: "terminal",
        terminal_basis: "bogus",
      }),
      /room_report_outbox_terminal_basis_check/,
    );
    await assert.rejects(
      insertOutbox({ kind: "terminal", phase: "terminal" }),
      /room_report_outbox_terminal_shape_check/,
    );
    await assert.rejects(
      insertOutbox({
        kind: "progress",
        phase: "terminal",
        terminal_basis: "result",
      }),
      /room_report_outbox_terminal_shape_check/,
    );
    await assert.rejects(
      insertOutbox({ source_event_id: "bad id" }),
      /room_report_outbox_source_check/,
    );
    // 唯一键：reportId + 事件 + 受众；终态键；入口键。
    await insertOutbox({ source_event_id: "ev-dup" });
    await assert.rejects(
      insertOutbox({ source_event_id: "ev-dup" }),
      /room_report_outbox_event/,
    );
    await insertOutbox({ source_event_id: "ev-dup" }).catch(() => {});
    await legacy.query(
      `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires)
       VALUES('fixture','legacy-room',$1,'dev','group',now()+interval '5 hours') RETURNING id`,
      [topicId],
    );
    const r2 = (
      await legacy.query<{ id: string }>(
        "SELECT id FROM room_report WHERE tenant='fixture' AND room='legacy-room' AND id<>$1",
        [legacyReport],
      )
    ).rows[0].id;
    await insertOutbox(
      {
        kind: "terminal",
        phase: "terminal",
        terminal_basis: "result",
        source_event_id: "t-1",
      },
      r2,
    );
    await assert.rejects(
      insertOutbox(
        {
          kind: "terminal",
          phase: "terminal",
          terminal_basis: "failed",
          source_event_id: "t-2",
        },
        r2,
      ),
      /room_report_outbox_terminal/,
    );
    const r3 = (
      await legacy.query<{ id: string }>(
        `INSERT INTO room_report(tenant,room,topic_id,owner_uid,audience,expires)
         VALUES('fixture','legacy-room',$1,'dev','group',now()+interval '5 hours') RETURNING id`,
        [topicId],
      )
    ).rows[0].id;
    await insertOutbox({ channel: "feishu", source_event_id: "e-1" }, r3);
    await assert.rejects(
      insertOutbox({ channel: "feishu", source_event_id: "e-2" }, r3),
      /room_report_outbox_entry/,
    );
    // room_report_public 约束与首轮默认。
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report_public(tenant,room,report,audience,phase,round,artifact_version,policy_version,source_event_id,occurred_at)
         VALUES('fixture','legacy-room',$1,'self','progress',1,1,1,'e',now())`,
        [legacyReport],
      ),
      /room_report_public_audience_check/,
    );
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report_public(tenant,room,report,audience,phase,round,artifact_version,policy_version,source_event_id,occurred_at)
         VALUES('fixture','legacy-room',$1,'group','terminal',1,1,1,'e',now())`,
        [legacyReport],
      ),
      /room_report_public_shape_check/,
    );
    await assert.rejects(
      legacy.query(
        `INSERT INTO room_report_public(tenant,room,report,audience,phase,round,artifact_version,policy_version,source_event_id,occurred_at)
         VALUES('fixture','legacy-room',$1,'group','progress',0,1,1,'e',now())`,
        [legacyReport],
      ),
      /room_report_public_round_check/,
    );
    await legacy.query(
      `INSERT INTO room_report_public(tenant,room,report,audience,phase,round,artifact_version,policy_version,source_event_id,occurred_at)
       VALUES('fixture','legacy-room',$1,'group','progress',1,1,1,'e',now())`,
      [legacyReport],
    );
    // 删除 room 级联清空 room_report / outbox / public。
    await legacy.query(
      "DELETE FROM room WHERE tenant='fixture' AND id='legacy-room'",
    );
    for (const table of [
      "room_report",
      "room_report_outbox",
      "room_report_public",
    ]) {
      const left = await legacy.query(
        "SELECT count(*)::int AS n FROM " + table,
      );
      assert.equal(left.rows[0].n, 0, "删除 room 须级联清理 " + table);
    }
    await legacy.query(sqlText);
    console.log("旧库升级、约束反例、唯一键、级联与重跑通过");
  } finally {
    await legacy.end();
  }

  // ---------- 2. 主库：空库迁移两次 + 隔离房间/设备/假飞书 ----------
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const CHAT = "oc_group",
    CHAT_AUX = "oc_aux",
    CHAT_PAUSE = "oc_pause",
    CHAT_RECLAIM = "oc_reclaim",
    CHATS = [CHAT, CHAT_AUX, CHAT_PAUSE, CHAT_RECLAIM];
  const db = new Store(await pg.database("wb_report_delivery"), tenant);
  try {
    await db.migrate();
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    const bridgeQueue = new BridgeQueue(db, tenantKey);
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows;
    const one = async (q: string, ...args: unknown[]) =>
      (await sql(q, ...args))[0];
    const chatRosters: Record<string, string[]> = {
      [CHAT]: ["dev", "qa"],
      [CHAT_AUX]: ["dev", "qa"],
      [CHAT_PAUSE]: ["dev", "qa"],
      [CHAT_RECLAIM]: ["dev", "qa"],
    };
    process.env.WB_ROOM_ENABLED = "true";
    process.env.WB_ROOM_COLLAB_V1 = "true";
    delete process.env.WB_ROOM_AGENTS_V2;
    const env = {
      FEISHU_APP_ID: "cli_1111111111111111",
      FEISHU_APP_SECRET: "fake",
      FEISHU_ID_FIELD: "user_id",
      WB_ROOM_TENANT_KEY: tenantKey,
      WB_ROOM_CHAT_IDS: CHATS.join(","),
      WB_ROOM_BOT_OPEN_ID: "ou_bot",
      WB_ROOM_ENABLED: "true",
      WB_ROOM_EXCLUSIVE: "true",
      WB_ROOM_COLLAB_V1: "true",
      WB_ROOM_AGENTS_V2: "true",
    };
    let failure = "";
    const messages: { uuid: string; chat: string; text: string }[] = [];
    const attempts: string[] = [];
    const options: RoomOptions = {
      env,
      makeWS(params) {
        return {
          async start({ eventDispatcher }) {
            void eventDispatcher;
            params.onReady?.();
          },
          close() {},
        };
      },
      async call(path, body) {
        const ok = (data: object) => Response.json({ code: 0, data });
        if (path.includes("is_in_chat")) return ok({ is_in_chat: true });
        if (!body) {
          const chat = /\/chats\/([^/]+)\/members/.exec(path)?.[1] ?? "";
          const members = chatRosters[chat] ?? [];
          return ok({
            items: members.map((member_id) => ({
              member_id,
              member_id_type: "user_id",
            })),
            has_more: false,
          });
        }
        const { uuid, receive_id, content } = body as Record<string, string>;
        attempts.push(uuid);
        if (failure === "429")
          return new Response(null, {
            status: 429,
            headers: { "Retry-After": "12" },
          });
        if (failure === "230049") return Response.json({ code: 230049 });
        if (failure === "denied") return Response.json({ code: 230002 });
        if (failure === "offline") throw Error("offline");
        messages.push({
          uuid,
          chat: receive_id,
          text: JSON.parse(content).text,
        });
        return ok({ message_id: "om_" + uuid.slice(0, 8) });
      },
    };
    const makeBridge = () =>
      roomBridge(db, "https://example.test", "feishu", { ...options, env });
    let bridge = makeBridge()!;
    const touchDirectory = () =>
      sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($1::bigint)) WHERE tenant=$2 AND kind='policies' AND id='system'",
        Date.now(),
        tenant,
      );
    const tick = async () => {
      await touchDirectory();
      await bridge.tick();
    };
    const reportMessages = (tag: string) =>
      messages.filter((item) => item.text.includes(tag));
    async function send(text: string, senderId = "dev", chat = CHAT) {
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
          { tenantKey, chatId: chat, uids: [...(chatRosters[chat] ?? [])] },
        ),
      );
    }
    await touchDirectory();
    const roomId = (await send("开房")).roomId!;
    assert.equal((await send("加入", "qa")).code, "joined");
    const auxRoom = (await send("开房", "dev", CHAT_AUX)).roomId!;
    assert.equal((await send("加入", "qa", CHAT_AUX)).code, "joined");
    const pauseRoomId = (await send("开房", "dev", CHAT_PAUSE)).roomId!;
    assert.equal((await send("加入", "qa", CHAT_PAUSE)).code, "joined");
    const revisionOf = async (id = roomId) =>
      (
        await one(
          "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          id,
        )
      ).revision as number;
    const r0 = await revisionOf();
    assert.equal(r0, 1);

    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: {
        tenantKey,
        listMembers: async (chat) => chatRosters[chat] ?? [],
      },
    });
    async function device(
      uid: string,
      token = "xd_" + randomBytes(32).toString("base64url"),
      id = randomBytes(16).toString("hex"),
    ) {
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
    const postRpc = (d: Device, payload: object) =>
      app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: "127.0.0.1", authorization: "Bearer " + d.token },
        payload,
      });
    async function rpc(d: Device, payload: object, status = 200): Promise<any> {
      await touchDirectory();
      const res = await postRpc(d, payload);
      assert.equal(
        res.statusCode,
        status,
        JSON.stringify(payload).slice(0, 120) +
          " => " +
          res.statusCode +
          " " +
          res.body,
      );
      return res.json();
    }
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
    const headers = await login("dev");
    const qaHeaders = await login("qa");
    const postWeb = (url: string, payload: object, h = headers) =>
      app.inject({ method: "POST", url, headers: h, payload });
    const devDevice = await device("dev");
    const qaDevice = await device("qa");
    const opsDevice = await device("ops");

    let reqSeq = 0;
    async function createReport(opts: {
      room?: string;
      audience?: "room" | "group";
      mode: string;
      trigger?: string;
      authors?: string[];
      expiresAtMs?: number;
      by?: typeof headers;
    }) {
      await touchDirectory();
      const room = opts.room ?? roomId;
      const rv = await revisionOf(room);
      const res = await postWeb(
        "/rooms/" + room + "/reports",
        {
          requestId: "cr-" + ++reqSeq,
          expectedVersion: rv,
          topicId: defaultTopicId(tenant, room),
          audience: opts.audience ?? "group",
          mode: opts.mode,
          ...(opts.trigger ? { trigger: opts.trigger } : {}),
          ...(opts.authors ? { authors: opts.authors } : {}),
          expiresAtMs: opts.expiresAtMs ?? Date.now() + 3600000,
          consent: true,
        },
        opts.by ?? headers,
      );
      assert.equal(res.statusCode, 200, res.body);
      const body = res.json();
      assert.equal(body.code, "ok", res.body);
      return body.reportId as string;
    }
    let actSeq = 0;
    async function actReport(
      id: string,
      action: string,
      extra: object = {},
      h = headers,
      room = roomId,
    ) {
      await touchDirectory();
      const row = await one(
        "SELECT policy_version FROM room_report WHERE tenant=$1 AND id=$2",
        tenant,
        id,
      );
      return postWeb(
        "/rooms/" + room + "/reports/" + id,
        {
          requestId: "act-" + ++actSeq,
          action,
          expectedVersion: row.policy_version,
          ...extra,
        },
        h,
      );
    }
    const policyOf = async (id: string) =>
      (
        await one(
          "SELECT policy_version FROM room_report WHERE tenant=$1 AND id=$2",
          tenant,
          id,
        )
      ).policy_version as number;
    const outboxRows = (id: string) =>
      sql(
        "SELECT * FROM room_report_outbox WHERE tenant=$1 AND report=$2 ORDER BY created_at, id",
        tenant,
        id,
      );
    const publicRows = (id: string) =>
      sql(
        "SELECT * FROM room_report_public WHERE tenant=$1 AND report=$2 ORDER BY audience",
        tenant,
        id,
      );
    const snapshotViaTx = async (id: string, audience?: "room" | "group") => {
      const meta = await one(
        "SELECT room FROM room_report WHERE tenant=$1 AND id=$2",
        tenant,
        id,
      );
      return queue.transaction((tx) =>
        confirmedSnapshot(tx, tenant, meta.room, id, audience),
      );
    };
    const t0 = Date.now();
    let evSeq = 0;
    const baseOp = (reportId: string, reportRoom = roomId) => ({
      roomId: reportRoom,
      agentsV2: true,
      collabV1: true,
      op: "room_report_submit",
      reportId,
    });
    type SubmitExtra = Record<string, unknown>;
    const submitPayload = (
      reportId: string,
      extra: SubmitExtra = {},
      reportRoom = roomId,
    ) => ({
      ...baseOp(reportId, reportRoom),
      sourceEventId: "ev-" + ++evSeq,
      policyVersion: 1,
      phase: "progress",
      artifactVersion: 1,
      occurredAt: t0,
      summary: { heading: "虚构摘要" },
      ...extra,
    });
    const submit = (
      d: Device,
      reportId: string,
      extra: SubmitExtra = {},
      status = 200,
      reportRoom = roomId,
    ) => rpc(d, submitPayload(reportId, extra, reportRoom), status);
    const receiptQuery = (
      d: Device,
      reportId: string,
      sourceEventId: string,
      reportRoom = roomId,
      status = 200,
    ) =>
      rpc(
        d,
        {
          roomId: reportRoom,
          agentsV2: true,
          collabV1: true,
          op: "room_report_receipt",
          reportId,
          sourceEventId,
        },
        status,
      );
    async function withEnv(
      overrides: Record<string, string | undefined>,
      fn: () => Promise<void>,
    ) {
      const saved: Record<string, string | undefined> = {};
      for (const key of Object.keys(overrides)) {
        saved[key] = process.env[key];
        if (overrides[key] === undefined) delete process.env[key];
        else process.env[key] = overrides[key];
      }
      try {
        await fn();
      } finally {
        for (const key of Object.keys(overrides)) {
          if (saved[key] === undefined) delete process.env[key];
          else process.env[key] = saved[key];
        }
      }
    }
    try {
      // ---------- 3. 开关与门控（默认关闭，拒绝零行） ----------
      const gateProbe = submitPayload(randomUUID(), {
        sourceEventId: "ev-gate",
        summary: { heading: "门控探测" },
      });
      const gateReceipt = {
        roomId,
        agentsV2: true,
        collabV1: true,
        op: "room_report_receipt",
        reportId: randomUUID(),
        sourceEventId: "ev-gate",
      };
      const reject = async (payload: object, label: string) => {
        const res = await postRpc(devDevice, payload);
        assert(
          res.statusCode === 400 || res.statusCode === 404,
          label + " 须被拒绝: " + res.statusCode + " " + res.body,
        );
        assert.notEqual(res.json().code, "ok", label + " 不得成功");
      };
      await withEnv({ WB_ROOM_COLLAB_V1: undefined }, async () => {
        await reject(gateProbe, "collabV1 关闭提交");
        await reject(gateReceipt, "collabV1 关闭回执");
      });
      await withEnv({ WB_ROOM_COLLAB_V1: "1" }, async () => {
        await reject(gateProbe, "collabV1 非严格 true");
      });
      await withEnv({ WB_ROOM_ENABLED: "false" }, async () => {
        await reject(gateProbe, "WB_ROOM_ENABLED 关闭");
        await reject(gateReceipt, "WB_ROOM_ENABLED 关闭回执");
      });
      await withEnv({ WB_ROOM_AGENTS_V2: "false" }, async () => {
        await reject(gateProbe, "agentsV2 关闭");
      });
      const noCollab = { ...gateProbe };
      delete (noCollab as Record<string, unknown>).collabV1;
      await reject(noCollab, "缺 collabV1");
      const noAgents = { ...gateProbe };
      delete (noAgents as Record<string, unknown>).agentsV2;
      await reject(noAgents, "缺 agentsV2");
      await reject({ ...gateProbe, draft: "私稿不得进入" }, "未知键 draft");
      assert.equal((await outboxRows(gateProbe.reportId)).length, 0);
      assert.equal(
        (
          await one(
            "SELECT count(*)::int AS n FROM room_report_outbox WHERE tenant=$1",
            tenant,
          )
        ).n,
        0,
        "门控拒绝后零行写入",
      );
      assert.equal(
        (
          await one(
            "SELECT count(*)::int AS n FROM room_report_public WHERE tenant=$1",
            tenant,
          )
        ).n,
        0,
      );
      console.log("开关、门控与默认关闭零行通过");

      // ---------- 4. 鉴权、按键查询与首条确认（RC） ----------
      const RC = await createReport({ mode: "live", trigger: "on_progress" });
      const rc1 = await submit(devDevice, RC, {
        sourceEventId: "rc-1",
        summary: { heading: "RC 首条进度" },
      });
      assert.equal(rc1.code, "ok");
      assert.equal(rc1.outcome, "accepted");
      assert.equal(rc1.receipt.state, "pending");
      assert.equal(rc1.receipt.audience, "group");
      assert.equal(rc1.receipt.kind, "progress");
      assert.equal(rc1.receipt.remoteId, null);
      assert.equal(rc1.receipt.snapshot, undefined);
      const rcQuery = await receiptQuery(devDevice, RC, "rc-1");
      assert.equal(rcQuery.roomId, roomId);
      assert.equal(rcQuery.reportId, RC);
      assert.equal(rcQuery.state, "pending");
      assert.equal(rcQuery.uuid, rc1.receipt.uuid);
      assert.equal(rcQuery.needsCheck, false);
      // 非 owner 成员设备（qa）提交 → 404；查无关报告回执 → 404。
      await submit(qaDevice, RC, { sourceEventId: "rc-qa" }, 404);
      await receiptQuery(qaDevice, RC, "rc-1", roomId, 404);
      // 不存在 / 跨房 reportId → 404，不泄露存在性。
      await submit(devDevice, randomUUID(), { sourceEventId: "rc-none" }, 404);
      await submit(devDevice, RC, { sourceEventId: "rc-cross" }, 404, auxRoom);
      await receiptQuery(devDevice, RC, "rc-1", auxRoom, 404);
      // 非成员设备（ops）→ 404。
      await submit(opsDevice, RC, { sourceEventId: "rc-ops" }, 404);
      // 作者设备可读回执、不可提交。
      const RAuth = await createReport({
        mode: "live",
        trigger: "on_progress",
        authors: ["qa"],
      });
      await submit(qaDevice, RAuth, { sourceEventId: "auth-qa" }, 404);
      const authView = await receiptQuery(qaDevice, RAuth, "auth-qa");
      assert.equal(authView.state, "none");
      assert.equal((await outboxRows(RAuth)).length, 0);
      // 无效令牌 → 401。
      const invalid = await app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: "127.0.0.1", authorization: "Bearer xd_invalid" },
        payload: submitPayload(RC, { sourceEventId: "rc-invalid" }),
      });
      assert.equal(invalid.statusCode, 401);
      // 撤销设备后提交被拒且不建行。
      const devTmp = await device("dev");
      await sql(
        "UPDATE duet_device SET revoked=true WHERE tenant=$1 AND id=$2",
        tenant,
        devTmp.id,
      );
      const revokedRes = await postRpc(
        devTmp,
        submitPayload(RC, { sourceEventId: "rc-revoked" }),
      );
      // 撤销设备：既有 identify 门控使撤销/过期设备一律 404 unavailable（不泄露存在性）。
      assert.equal(revokedRes.statusCode, 404, revokedRes.body);
      assert.equal(revokedRes.json().error, "unavailable");
      assert.equal((await outboxRows(RC)).length, 1);
      // 首条送达：飞书恰一条、快照 round=1、旁观者只见已确认快照。
      await tick();
      const rcRows = await outboxRows(RC);
      assert.equal(rcRows.length, 1);
      assert.equal(rcRows[0].state, "delivered");
      assert.equal(rcRows[0].attempts, 1);
      assert.ok(rcRows[0].remote_id);
      assert.equal(reportMessages("RC ").length, 1);
      const rcSnap = await snapshotViaTx(RC);
      assert.deepEqual(Object.keys(rcSnap!).sort(), [
        "artifactVersion",
        "audience",
        "occurredAtMs",
        "phase",
        "policyVersion",
        "round",
      ]);
      assert.equal(rcSnap!.phase, "progress");
      assert.equal(rcSnap!.round, 1);
      assert.equal(rcSnap!.audience, "group");
      const rcSnapText = JSON.stringify(rcSnap);
      assert(
        !rcSnapText.includes("dev") && !rcSnapText.includes(devDevice.token),
      );
      const rcDelivered = await receiptQuery(devDevice, RC, "rc-1");
      assert.equal(rcDelivered.state, "delivered");
      assert.equal(rcDelivered.remoteId, rcRows[0].remote_id);
      assert.equal(rcDelivered.snapshot.round, 1);
      assert.equal(await revisionOf(), r0, "投递路径不改写 room.revision");
      console.log("鉴权、404/401、按键查询与首条确认通过");

      // ---------- 5. 唯一键幂等与冲突（RA） ----------
      const RA = await createReport({ mode: "live", trigger: "on_progress" });
      const ra1 = await submit(devDevice, RA, {
        sourceEventId: "ra-e1",
        summary: { heading: "RA 进度一", bullets: ["步骤一"] },
      });
      assert.equal(ra1.code, "ok");
      assert.equal(ra1.receipt.state, "pending");
      const raReplay = await submit(devDevice, RA, {
        sourceEventId: "ra-e1",
        summary: { heading: "RA 进度一", bullets: ["步骤一"] },
      });
      assert.equal(raReplay.code, "replayed");
      assert.equal(raReplay.outcome, "replayed");
      assert.equal(raReplay.receipt.uuid, ra1.receipt.uuid);
      assert.equal((await outboxRows(RA)).length, 1);
      const raConflict = await submit(
        devDevice,
        RA,
        {
          sourceEventId: "ra-e1",
          phase: "blocked",
          summary: { heading: "RA 进度一", bullets: ["步骤一"] },
        },
        409,
      );
      assert.equal(raConflict.error, "conflict");
      const raConflict2 = await submit(
        devDevice,
        RA,
        {
          sourceEventId: "ra-e1",
          artifactVersion: 2,
          summary: { heading: "RA 进度一", bullets: ["步骤一"] },
        },
        409,
      );
      assert.equal(raConflict2.error, "conflict");
      let raRows = await outboxRows(RA);
      assert.equal(raRows.length, 1);
      assert.equal(raRows[0].uuid, ra1.receipt.uuid);
      await tick();
      assert.equal(reportMessages("RA ").length, 1, "飞书恰一条");
      raRows = await outboxRows(RA);
      assert.equal(raRows[0].state, "delivered");
      const raSnap = await snapshotViaTx(RA);
      assert.equal(raSnap!.round, 1);
      assert.equal(raSnap!.phase, "progress");
      assert.equal(raSnap!.occurredAtMs, t0);
      console.log("唯一键幂等与冲突通过");

      // ---------- 6. 假时钟合并（RB 组；无 pending 阶段变化替换未发入口） ----------
      const RB = await createReport({ mode: "live", trigger: "on_progress" });
      const rb1 = await submit(devDevice, RB, {
        sourceEventId: "rb-1",
        occurredAt: t0,
        summary: { heading: "RB 进度一" },
      });
      const rb2 = await submit(devDevice, RB, {
        sourceEventId: "rb-2",
        occurredAt: t0,
        summary: { heading: "RB 进度二" },
      });
      const rb3 = await submit(devDevice, RB, {
        sourceEventId: "rb-3",
        occurredAt: t0,
        summary: { heading: "RB 进度三" },
      });
      assert.equal(rb1.code, "ok");
      assert.equal(rb2.code, "ok");
      assert.equal(rb3.code, "ok");
      assert.equal(rb3.receipt.state, "pending");
      assert.equal(rb3.outcome, "accepted");
      let rbRows = await outboxRows(RB);
      assert.equal(rbRows.length, 3);
      const rbPending = rbRows.filter((row) => row.state === "pending");
      const rbMerged = rbRows.filter((row) => row.state === "merged");
      assert.equal(rbPending.length, 1, "同一秒同阶段多次更新只留一条待发");
      assert.equal(rbMerged.length, 2);
      for (const row of rbMerged) {
        assert.equal(
          row.merged_into,
          rbPending[0].id,
          "旧行 merged 指向存活行",
        );
        assert.equal(row.channel, "web", "已合并历史行不计入口");
      }
      assert.equal(rbPending[0].channel, "feishu");
      assert.equal(rbPending[0].uuid, rb3.receipt.uuid);
      // 同 key 重放与按键查询沿 merged_into 解析最终行。
      const rb1Replay = await submit(devDevice, RB, {
        sourceEventId: "rb-1",
        occurredAt: t0,
        summary: { heading: "RB 进度一" },
      });
      assert.equal(rb1Replay.code, "replayed");
      assert.equal(rb1Replay.receipt.merged, true);
      assert.equal(rb1Replay.receipt.uuid, rbPending[0].uuid);
      assert.equal(rb1Replay.receipt.state, "pending");
      // #184：重放回执的身份字段=该提交（progress/artifactVersion 1），不取目标行。
      assert.equal(rb1Replay.receipt.kind, "progress");
      assert.equal(rb1Replay.receipt.phase, "progress");
      assert.equal(rb1Replay.receipt.artifactVersion, 1);
      assert.equal(rb1Replay.receipt.policyVersion, 1);
      assert.equal(rb1Replay.receipt.terminalBasis, undefined);
      const rb1Query = await receiptQuery(devDevice, RB, "rb-1");
      assert.equal(rb1Query.merged, true);
      assert.equal(rb1Query.mergedInto, rbPending[0].id);
      assert.equal(rb1Query.uuid, rbPending[0].uuid);
      assert.equal(rb1Query.artifactVersion, 1);
      assert.equal(rb1Query.phase, "progress");
      assert.equal(rb1Query.terminalBasis, undefined);
      await tick();
      assert.equal(reportMessages("RB ").length, 1, "飞书恰一条");
      assert(reportMessages("RB ")[0].text.includes("RB 进度三"));
      assert.equal(reportMessages("RB 进度一").length, 0);
      assert.equal(reportMessages("RB 进度二").length, 0);
      rbRows = await outboxRows(RB);
      assert.equal(rbRows.filter((row) => row.state === "delivered").length, 1);
      assert.equal(
        rbRows.find((row) => row.state === "delivered").id,
        rbPending[0].id,
      );
      let rbSnap = await snapshotViaTx(RB);
      assert.equal(rbSnap!.round, 1);
      assert.equal(rbSnap!.phase, "progress");
      assert.equal(rbSnap!.occurredAtMs, t0);
      // 阶段变化在 t0+10000 立即生效，不等 60 秒窗口；入口已用，走网页快照不再发新消息。
      const rbBlocked = await submit(devDevice, RB, {
        sourceEventId: "rb-4",
        phase: "blocked",
        occurredAt: t0 + 10000,
        summary: { heading: "RB 阶段变化" },
      });
      assert.equal(rbBlocked.code, "ok");
      assert.equal(rbBlocked.outcome, "delivered");
      assert.equal(rbBlocked.receipt.state, "delivered");
      assert.equal(rbBlocked.receipt.audience, "group");
      rbSnap = await snapshotViaTx(RB);
      assert.equal(rbSnap!.round, 2);
      assert.equal(rbSnap!.phase, "blocked");
      assert.equal(rbSnap!.occurredAtMs, t0 + 10000);
      assert.equal(reportMessages("RB ").length, 1, "不回退循环发新消息");
      // pending 入口尚未发送时阶段变化：旧 pending 置 merged，先发新阶段内容，旧阶段永不发出。
      const RB2 = await createReport({ mode: "live", trigger: "on_progress" });
      const rb2a = await submit(devDevice, RB2, {
        sourceEventId: "rb2-1",
        occurredAt: t0,
        summary: { heading: "RB2 旧阶段" },
      });
      assert.equal(rb2a.code, "ok");
      const rb2b = await submit(devDevice, RB2, {
        sourceEventId: "rb2-2",
        phase: "blocked",
        occurredAt: t0 + 1000,
        summary: { heading: "RB2 新阶段" },
      });
      assert.equal(rb2b.code, "ok");
      assert.equal(rb2b.outcome, "accepted");
      assert.equal(rb2b.receipt.state, "pending");
      const rb2Rows = await outboxRows(RB2);
      assert.equal(rb2Rows.length, 2);
      const rb2Old = rb2Rows.find((row) => row.source_event_id === "rb2-1");
      const rb2New = rb2Rows.find((row) => row.source_event_id === "rb2-2");
      assert.equal(rb2Old!.state, "merged");
      assert.equal(rb2Old!.merged_into, rb2New!.id);
      assert.equal(rb2Old!.channel, "web");
      assert.equal(rb2New!.state, "pending");
      assert.equal(rb2New!.channel, "feishu");
      assert.equal(rb2New!.phase, "blocked");
      await tick();
      assert.equal(reportMessages("RB2 ").length, 1);
      assert(reportMessages("RB2 ")[0].text.includes("RB2 新阶段"));
      assert(reportMessages("RB2 ")[0].text.includes("【阶段变化：已阻塞】"));
      assert.equal(reportMessages("RB2 旧阶段").length, 0);
      const rb2Snap = await snapshotViaTx(RB2);
      assert.equal(rb2Snap!.round, 1);
      assert.equal(rb2Snap!.phase, "blocked");
      console.log("假时钟合并、阶段变化即时生效与未发替换通过");

      // ---------- 7. audience=room（web 渠道）：同一秒只留一行 confirmed ----------
      const RE = await createReport({
        audience: "room",
        mode: "live",
        trigger: "on_progress",
      });
      const re1 = await submit(devDevice, RE, {
        sourceEventId: "re-1",
        occurredAt: t0,
        summary: { heading: "RE 进度一" },
      });
      assert.equal(re1.code, "ok");
      assert.equal(re1.outcome, "delivered");
      assert.equal(re1.receipt.state, "delivered");
      assert.equal(re1.receipt.audience, "room");
      assert.equal(re1.receipt.remoteId, null);
      const re2 = await submit(devDevice, RE, {
        sourceEventId: "re-2",
        artifactVersion: 2,
        occurredAt: t0,
        summary: { heading: "RE 进度二" },
      });
      assert.equal(re2.code, "ok");
      assert.equal(re2.receipt.state, "delivered");
      assert.equal(re2.receipt.merged, true);
      assert.equal(re2.receipt.uuid, re1.receipt.uuid);
      // #184：合并回执的版本/阶段字段描述本次提交，投递事实与快照仍属目标旧行。
      assert.equal(re2.receipt.artifactVersion, 2);
      assert.equal(re2.receipt.policyVersion, 1);
      assert.equal(re2.receipt.phase, "progress");
      assert.equal(re2.receipt.terminalBasis, undefined);
      assert.equal(re2.receipt.snapshot.round, 1);
      assert.equal(re2.receipt.snapshot.artifactVersion, 1);
      const re3 = await submit(devDevice, RE, {
        sourceEventId: "re-3",
        artifactVersion: 3,
        occurredAt: t0,
        summary: { heading: "RE 进度三" },
      });
      assert.equal(re3.code, "ok");
      assert.equal(re3.receipt.uuid, re1.receipt.uuid);
      assert.equal(re3.receipt.artifactVersion, 3);
      assert.equal(re3.receipt.state, "delivered");
      assert.equal(re3.receipt.snapshot.round, 1);
      assert.equal(re3.receipt.snapshot.artifactVersion, 1);
      let reRows = await outboxRows(RE);
      assert.equal(
        reRows.filter((row) => row.state === "delivered").length,
        1,
        "同一秒多次普通进度只留一行 delivered",
      );
      assert.equal(reRows.length, 3);
      let reSnap = await snapshotViaTx(RE);
      assert.equal(reSnap!.round, 1);
      assert.equal(reSnap!.phase, "progress");
      const reBlocked = await submit(devDevice, RE, {
        sourceEventId: "re-4",
        phase: "blocked",
        occurredAt: t0 + 10000,
        summary: { heading: "RE 阶段变化" },
      });
      assert.equal(reBlocked.outcome, "delivered");
      reRows = await outboxRows(RE);
      assert.equal(reRows.filter((row) => row.state === "delivered").length, 2);
      reSnap = await snapshotViaTx(RE);
      assert.equal(reSnap!.round, 2);
      assert.equal(reSnap!.phase, "blocked");
      assert.equal(reSnap!.occurredAtMs, t0 + 10000);
      assert.equal(reportMessages("RE ").length, 0, "room 受众不产生外发");
      console.log("room 受众合并与阶段变化即时生效通过");

      // ---------- 7b. 合并窗口回执字段归属（#184：身份字段=本次提交，投递事实=最终目标行） ----------
      const RMG = await createReport({ mode: "live", trigger: "on_progress" });
      const rmg1 = await submit(devDevice, RMG, {
        sourceEventId: "rmg-1",
        occurredAt: t0,
        summary: { heading: "RMG 进度一" },
      });
      assert.equal(rmg1.code, "ok");
      assert.equal(rmg1.outcome, "accepted");
      assert.equal(rmg1.receipt.state, "pending");
      await tick();
      const rmgRowsFirst = await outboxRows(RMG);
      assert.equal(rmgRowsFirst.length, 1);
      assert.equal(rmgRowsFirst[0].state, "delivered");
      const rmgTarget = rmgRowsFirst[0];
      const rmgMsgs = reportMessages("RMG ").length;
      assert.equal(rmgMsgs, 1);
      const rmgPublicFirst = await publicRows(RMG);
      assert.equal(rmgPublicFirst.length, 1);
      assert.equal(Number(rmgPublicFirst[0].round), 1);
      // 1) 窗口内（t0+1000 < 60000）同阶段新版本：accepted + merged 回执，身份字段=本次提交。
      const rmg2 = await submit(devDevice, RMG, {
        sourceEventId: "rmg-2",
        artifactVersion: 2,
        occurredAt: t0 + 1000,
        summary: { heading: "RMG 进度二" },
      });
      assert.equal(rmg2.code, "ok");
      assert.equal(rmg2.outcome, "accepted");
      const rmg2Receipt = rmg2.receipt;
      assert.equal(rmg2Receipt.merged, true);
      assert.equal(rmg2Receipt.state, "delivered");
      assert.equal(rmg2Receipt.kind, "progress");
      assert.equal(rmg2Receipt.phase, "progress");
      assert.equal(rmg2Receipt.artifactVersion, 2, "回执版本=本次提交版本");
      assert.equal(rmg2Receipt.policyVersion, 1);
      assert.equal(rmg2Receipt.terminalBasis, undefined);
      assert.equal("terminalBasis" in rmg2Receipt, false);
      assert.equal(rmg2Receipt.uuid, rmgTarget.uuid);
      assert.equal(rmg2Receipt.sourceEventId, "rmg-2");
      assert.equal(rmg2Receipt.attempts, rmgTarget.attempts);
      assert.equal(rmg2Receipt.remoteId, rmgTarget.remote_id);
      assert.equal(rmg2Receipt.snapshot.round, 1, "公开快照仍为目标旧行");
      assert.equal(rmg2Receipt.snapshot.artifactVersion, 1);
      assert.equal(rmg2Receipt.snapshot.phase, "progress");
      // 2) 按同 sourceEventId 查回执：身份字段仍=本次提交，mergedInto=最终目标行。
      const rmg2Query = await receiptQuery(devDevice, RMG, "rmg-2");
      assert.equal(rmg2Query.merged, true);
      assert.equal(rmg2Query.mergedInto, rmgTarget.id);
      assert.equal(rmg2Query.state, "delivered");
      assert.equal(rmg2Query.kind, "progress");
      assert.equal(rmg2Query.phase, "progress");
      assert.equal(rmg2Query.artifactVersion, 2);
      assert.equal(rmg2Query.policyVersion, 1);
      assert.equal(rmg2Query.terminalBasis, undefined);
      assert.equal(rmg2Query.uuid, rmgTarget.uuid);
      assert.equal(rmg2Query.attempts, rmgTarget.attempts);
      assert.equal(rmg2Query.remoteId, rmgTarget.remote_id);
      assert.equal(rmg2Query.snapshot.round, 1);
      assert.equal(rmg2Query.snapshot.artifactVersion, 1);
      // 3) 目标行、公开快照与飞书消息均不变；outbox 只多一条 merged 行。
      const rmgRowsMerged = await outboxRows(RMG);
      assert.equal(rmgRowsMerged.length, rmgRowsFirst.length + 1);
      assert.deepEqual(
        rmgRowsMerged.find((row) => row.id === rmgTarget.id),
        rmgTarget,
        "已送达目标行逐字段不变",
      );
      const rmgMergedRow = rmgRowsMerged.find(
        (row) => row.id !== rmgTarget.id,
      )!;
      assert.equal(rmgMergedRow.state, "merged");
      assert.equal(rmgMergedRow.merged_into, rmgTarget.id);
      assert.equal(rmgMergedRow.artifact_version, 2);
      assert.equal(rmgMergedRow.source_event_id, "rmg-2");
      assert.equal(rmgMergedRow.channel, "web");
      assert.deepEqual(
        await publicRows(RMG),
        rmgPublicFirst,
        "合并路径不写公开快照、不推进 round",
      );
      assert.equal(
        reportMessages("RMG ").length,
        rmgMsgs,
        "合并路径不新增外发",
      );
      // 4) 同 key 重放该 merged 提交：replayed，仍 merged:true，身份=该提交、投递事实=目标行。
      const rmg2Replay = await submit(devDevice, RMG, {
        sourceEventId: "rmg-2",
        artifactVersion: 2,
        occurredAt: t0 + 1000,
        summary: { heading: "RMG 进度二" },
      });
      assert.equal(rmg2Replay.code, "replayed");
      assert.equal(rmg2Replay.outcome, "replayed");
      assert.equal(rmg2Replay.receipt.merged, true);
      assert.equal(rmg2Replay.receipt.artifactVersion, 2);
      assert.equal(rmg2Replay.receipt.policyVersion, 1);
      assert.equal(rmg2Replay.receipt.phase, "progress");
      assert.equal(rmg2Replay.receipt.kind, "progress");
      assert.equal(rmg2Replay.receipt.terminalBasis, undefined);
      assert.equal(rmg2Replay.receipt.state, "delivered");
      assert.equal(rmg2Replay.receipt.uuid, rmgTarget.uuid);
      assert.equal(rmg2Replay.receipt.snapshot.round, 1);
      assert.equal(rmg2Replay.receipt.snapshot.artifactVersion, 1);
      assert.equal((await outboxRows(RMG)).length, rmgRowsMerged.length);
      // 5) 窗口外（≥60000ms）同阶段提交不合并：回执描述本次新行并推进公开快照。
      const rmg3 = await submit(devDevice, RMG, {
        sourceEventId: "rmg-3",
        artifactVersion: 3,
        occurredAt: t0 + REPORT_MERGE_WINDOW_MS + 1000,
        summary: { heading: "RMG 窗口外" },
      });
      assert.equal(rmg3.code, "ok");
      assert.equal(rmg3.outcome, "delivered");
      assert.equal(rmg3.receipt.merged, undefined);
      assert.equal(rmg3.receipt.state, "delivered");
      assert.equal(rmg3.receipt.kind, "progress");
      assert.equal(rmg3.receipt.phase, "progress");
      assert.equal(rmg3.receipt.artifactVersion, 3);
      assert.notEqual(rmg3.receipt.uuid, rmgTarget.uuid);
      assert.equal(rmg3.receipt.snapshot.round, 2);
      assert.equal(rmg3.receipt.snapshot.artifactVersion, 3);
      // 跨阶段（progress→blocked）不合并：回执描述本次提交本身，不回退目标行。
      const rmg4 = await submit(devDevice, RMG, {
        sourceEventId: "rmg-4",
        artifactVersion: 4,
        phase: "blocked",
        occurredAt: t0 + REPORT_MERGE_WINDOW_MS + 2000,
        summary: { heading: "RMG 跨阶段" },
      });
      assert.equal(rmg4.code, "ok");
      assert.equal(rmg4.outcome, "delivered");
      assert.equal(rmg4.receipt.merged, undefined);
      assert.equal(rmg4.receipt.kind, "progress");
      assert.equal(rmg4.receipt.phase, "blocked");
      assert.equal(rmg4.receipt.artifactVersion, 4);
      assert.equal(rmg4.receipt.snapshot.round, 3);
      assert.equal(rmg4.receipt.snapshot.phase, "blocked");
      assert.equal(rmg4.receipt.snapshot.artifactVersion, 4);
      console.log(
        "窗口内合并回执：身份=本次提交、投递事实=目标行，窗口外/跨阶段不合并通过",
      );

      // ---------- 7c. 合并回执指向尚未送达的 pending 目标（#184） ----------
      const RMP = await createReport({ mode: "live", trigger: "on_progress" });
      const rmp1 = await submit(devDevice, RMP, {
        sourceEventId: "rmp-1",
        artifactVersion: 1,
        occurredAt: t0,
        summary: { heading: "RMP 目标进度" },
      });
      assert.equal(rmp1.code, "ok");
      assert.equal(rmp1.receipt.state, "pending");
      // 更早 occurredAt 的提交折叠进未送达 pending 目标：回执 state=pending、身份=本次提交。
      const rmp0 = await submit(devDevice, RMP, {
        sourceEventId: "rmp-0",
        artifactVersion: 2,
        occurredAt: t0 - 5000,
        summary: { heading: "RMP 更早进度" },
      });
      assert.equal(rmp0.code, "ok");
      assert.equal(rmp0.outcome, "accepted");
      assert.equal(rmp0.receipt.merged, true);
      assert.equal(rmp0.receipt.state, "pending");
      assert.equal(rmp0.receipt.kind, "progress");
      assert.equal(rmp0.receipt.phase, "progress");
      assert.equal(rmp0.receipt.artifactVersion, 2);
      assert.equal(rmp0.receipt.policyVersion, 1);
      assert.equal(rmp0.receipt.terminalBasis, undefined);
      assert.equal(rmp0.receipt.uuid, rmp1.receipt.uuid);
      assert.equal(rmp0.receipt.snapshot, undefined);
      const rmpRows = await outboxRows(RMP);
      assert.equal(rmpRows.length, 2);
      const rmpTarget = rmpRows.find((row) => row.source_event_id === "rmp-1")!;
      const rmpMerged = rmpRows.find((row) => row.source_event_id === "rmp-0")!;
      assert.equal(rmpTarget.state, "pending");
      assert.equal(rmpMerged.state, "merged");
      assert.equal(rmpMerged.merged_into, rmpTarget.id);
      const rmp0PendingQuery = await receiptQuery(devDevice, RMP, "rmp-0");
      assert.equal(rmp0PendingQuery.merged, true);
      assert.equal(rmp0PendingQuery.mergedInto, rmpTarget.id);
      assert.equal(rmp0PendingQuery.state, "pending");
      assert.equal(rmp0PendingQuery.artifactVersion, 2);
      assert.equal(rmp0PendingQuery.phase, "progress");
      assert.equal(rmp0PendingQuery.snapshot, undefined);
      // 假飞书 worker 送达目标行后：GET 回执收敛 delivered，身份字段仍是本次提交。
      await tick();
      assert.equal(reportMessages("RMP ").length, 1);
      assert(reportMessages("RMP ")[0].text.includes("RMP 目标进度"));
      assert.equal(reportMessages("RMP 更早进度").length, 0);
      const rmp0DoneQuery = await receiptQuery(devDevice, RMP, "rmp-0");
      assert.equal(rmp0DoneQuery.state, "delivered");
      assert.equal(rmp0DoneQuery.merged, true);
      assert.equal(rmp0DoneQuery.mergedInto, rmpTarget.id);
      assert.equal(rmp0DoneQuery.kind, "progress");
      assert.equal(rmp0DoneQuery.phase, "progress");
      assert.equal(rmp0DoneQuery.artifactVersion, 2);
      assert.equal(rmp0DoneQuery.policyVersion, 1);
      assert.equal(rmp0DoneQuery.terminalBasis, undefined);
      assert.equal(rmp0DoneQuery.uuid, rmp1.receipt.uuid);
      assert.equal(rmp0DoneQuery.snapshot.round, 1);
      assert.equal(rmp0DoneQuery.snapshot.artifactVersion, 1);
      assert.equal(rmp0DoneQuery.snapshot.phase, "progress");
      console.log(
        "pending 目标合并回执：state 随目标行收敛，身份字段保持本次提交通过",
      );

      // ---------- 7d. 被新提交取代的旧 pending 行按自身 sourceEventId 查回执（#184 附带修复） ----------
      const RMS = await createReport({ mode: "live", trigger: "on_progress" });
      const rms1 = await submit(devDevice, RMS, {
        sourceEventId: "rms-1",
        artifactVersion: 1,
        occurredAt: t0,
        summary: { heading: "RMS 旧进度" },
      });
      assert.equal(rms1.code, "ok");
      assert.equal(rms1.receipt.state, "pending");
      // 窗口内同阶段新版本：旧 pending 行降级 merged 指向新行，新行独自待发（自身回执不合并）。
      const rms2 = await submit(devDevice, RMS, {
        sourceEventId: "rms-2",
        artifactVersion: 2,
        occurredAt: t0 + 1000,
        summary: { heading: "RMS 新进度" },
      });
      assert.equal(rms2.code, "ok");
      assert.equal(rms2.outcome, "accepted");
      assert.equal(rms2.receipt.merged, undefined);
      assert.equal(rms2.receipt.state, "pending");
      assert.equal(rms2.receipt.artifactVersion, 2);
      assert.equal(rms2.receipt.phase, "progress");
      const rmsRows = await outboxRows(RMS);
      assert.equal(rmsRows.length, 2);
      const rmsOld = rmsRows.find((row) => row.source_event_id === "rms-1")!;
      const rmsNew = rmsRows.find((row) => row.source_event_id === "rms-2")!;
      assert.equal(rmsOld.state, "merged");
      assert.equal(rmsOld.merged_into, rmsNew.id);
      assert.equal(rmsOld.channel, "web");
      assert.equal(rmsNew.state, "pending");
      // 旧行按自身 sourceEventId：身份字段=旧提交（artifactVersion 1，不再是新行版本），投递事实=新行。
      const rmsOldPending = await receiptQuery(devDevice, RMS, "rms-1");
      assert.equal(rmsOldPending.merged, true);
      assert.equal(rmsOldPending.mergedInto, rmsNew.id);
      assert.equal(rmsOldPending.state, "pending");
      assert.equal(
        rmsOldPending.artifactVersion,
        1,
        "旧行回执不得返回新行版本",
      );
      assert.equal(rmsOldPending.policyVersion, 1);
      assert.equal(rmsOldPending.kind, "progress");
      assert.equal(rmsOldPending.phase, "progress");
      assert.equal(rmsOldPending.terminalBasis, undefined);
      assert.equal(rmsOldPending.uuid, rms2.receipt.uuid);
      await tick();
      assert.equal(reportMessages("RMS ").length, 1);
      assert(reportMessages("RMS ")[0].text.includes("RMS 新进度"));
      assert.equal(reportMessages("RMS 旧进度").length, 0);
      const rmsOldDone = await receiptQuery(devDevice, RMS, "rms-1");
      assert.equal(rmsOldDone.state, "delivered");
      assert.equal(rmsOldDone.merged, true);
      assert.equal(rmsOldDone.mergedInto, rmsNew.id);
      assert.equal(rmsOldDone.kind, "progress");
      assert.equal(rmsOldDone.phase, "progress");
      assert.equal(rmsOldDone.artifactVersion, 1);
      assert.equal(rmsOldDone.terminalBasis, undefined);
      assert.equal(rmsOldDone.uuid, rms2.receipt.uuid);
      assert.equal(rmsOldDone.snapshot.round, 1);
      assert.equal(rmsOldDone.snapshot.artifactVersion, 2);
      assert.equal(rmsOldDone.snapshot.phase, "progress");
      // 新行按自身 sourceEventId 查回执：非合并回执，逐字段与新提交一致。
      const rmsNewDone = await receiptQuery(devDevice, RMS, "rms-2");
      assert.equal(rmsNewDone.merged, undefined);
      assert.equal(rmsNewDone.mergedInto, undefined);
      assert.equal(rmsNewDone.state, "delivered");
      assert.equal(rmsNewDone.kind, "progress");
      assert.equal(rmsNewDone.phase, "progress");
      assert.equal(rmsNewDone.artifactVersion, 2);
      assert.equal(rmsNewDone.snapshot.round, 1);
      assert.equal(rmsNewDone.snapshot.artifactVersion, 2);
      console.log(
        "被取代的旧 pending 行按自身 sourceEventId 返回自身身份字段、投递事实随最终行通过",
      );

      // ---------- 8. 首条未发无假历史（RF） ----------
      const RF = await createReport({ mode: "live", trigger: "on_progress" });
      failure = "offline";
      const rf1 = await submit(devDevice, RF, {
        sourceEventId: "rf-1",
        occurredAt: t0,
        summary: { heading: "RF 首条进度" },
      });
      assert.equal(rf1.code, "ok");
      assert.equal(rf1.receipt.state, "pending");
      assert.equal(rf1.receipt.snapshot, undefined);
      await tick();
      let rfRows = await outboxRows(RF);
      assert.equal(rfRows.length, 1);
      assert.equal(rfRows[0].state, "pending");
      assert.equal(rfRows[0].attempts, 1);
      assert.ok(rfRows[0].retry_at);
      assert.equal(await snapshotViaTx(RF), undefined);
      assert.equal((await publicRows(RF)).length, 0);
      const rfQuery = await receiptQuery(devDevice, RF, "rf-1");
      assert.equal(rfQuery.state, "pending");
      assert.equal(rfQuery.attempts, 1);
      assert.equal(rfQuery.snapshot, undefined);
      assert.equal(rfQuery.needsCheck, false);
      const rfUuid = rfRows[0].uuid;
      failure = "";
      await sql(
        "UPDATE room_report_outbox SET retry_at=NULL WHERE tenant=$1 AND report=$2",
        tenant,
        RF,
      );
      await tick();
      rfRows = await outboxRows(RF);
      assert.equal(rfRows.length, 1);
      assert.equal(rfRows[0].state, "delivered");
      assert.equal(rfRows[0].attempts, 2);
      assert.equal(rfRows[0].uuid, rfUuid);
      assert.equal(reportMessages("RF ").length, 1);
      assert.equal(reportMessages("RF ")[0].uuid, rfUuid);
      const rfSnap = await snapshotViaTx(RF);
      assert.equal(
        rfSnap!.round,
        1,
        "首条送达后才有 round 1，无 round 0 或占位",
      );
      assert.equal(rfSnap!.phase, "progress");
      assert.equal((await publicRows(RF)).length, 1);
      console.log("首条未发无假历史、同 uuid 重试送达通过");

      // ---------- 9. 重连复测（RG） ----------
      const RG = await createReport({ mode: "live", trigger: "on_progress" });
      const rg1 = await submit(devDevice, RG, {
        sourceEventId: "rg-1",
        occurredAt: t0,
        summary: { heading: "RG 重连进度" },
      });
      const rgUuid = rg1.receipt.uuid;
      const rgQ1 = await receiptQuery(devDevice, RG, "rg-1");
      assert.equal(rgQ1.state, "pending");
      assert.equal(rgQ1.uuid, rgUuid);
      const rgReplay = await submit(devDevice, RG, {
        sourceEventId: "rg-1",
        occurredAt: t0,
        summary: { heading: "RG 重连进度" },
      });
      assert.equal(rgReplay.code, "replayed");
      assert.equal(rgReplay.receipt.uuid, rgUuid);
      assert.equal(rgReplay.receipt.attempts, 0);
      assert.equal((await outboxRows(RG)).length, 1);
      await tick();
      assert.equal(reportMessages("RG ").length, 1);
      assert.equal(reportMessages("RG ")[0].uuid, rgUuid);
      const rgQ2 = await receiptQuery(devDevice, RG, "rg-1");
      assert.equal(rgQ2.state, "delivered");
      assert.equal(rgQ2.uuid, rgUuid);
      assert.ok(rgQ2.remoteId);
      const rgReplay2 = await submit(devDevice, RG, {
        sourceEventId: "rg-1",
        occurredAt: t0,
        summary: { heading: "RG 重连进度" },
      });
      assert.equal(rgReplay2.code, "replayed");
      assert.equal(rgReplay2.receipt.state, "delivered");
      assert.equal(rgReplay2.receipt.uuid, rgUuid);
      assert.equal((await outboxRows(RG)).length, 1);
      assert.equal(reportMessages("RG ").length, 1, "重放不增消息");
      console.log("重连复测通过");

      // ---------- 10. 超时重启（RH / RH2） ----------
      const RH = await createReport({ mode: "live", trigger: "on_progress" });
      const rh1 = await submit(devDevice, RH, {
        sourceEventId: "rh-1",
        occurredAt: t0,
        summary: { heading: "RH 重启进度" },
      });
      const rhUuid = rh1.receipt.uuid;
      const rhRow = (await outboxRows(RH))[0];
      await touchDirectory();
      const rhClaim = await bridgeQueue.reportTransition(
        CHAT,
        { id: rhRow.id, room: roomId },
        chatRosters[CHAT],
        "claim",
      );
      assert.ok(rhClaim);
      assert.equal(rhClaim.attempts, 1);
      assert.equal(rhClaim.uuid, rhUuid);
      // 丢弃当前 roomBridge 实例（模拟进程退出，claim 后未 finish），重启后按原 uuid 重发。
      await bridge.stop();
      bridge = makeBridge()!;
      await sql(
        "UPDATE room_report_outbox SET retry_at=NULL WHERE tenant=$1 AND id=$2",
        tenant,
        rhRow.id,
      );
      await tick();
      const rhRows = await outboxRows(RH);
      assert.equal(rhRows.length, 1, "重启不新增行");
      assert.equal(rhRows[0].state, "delivered");
      assert.equal(rhRows[0].attempts, 2);
      assert.equal(rhRows[0].uuid, rhUuid);
      assert.equal(
        attempts.filter((uuid) => uuid === rhUuid).length,
        1,
        "首次 claim 未发送；重启后以原 uuid 发送恰一次",
      );
      assert.equal(
        reportMessages("RH ").length,
        1,
        "成功消息只按同 uuid 计一次",
      );
      assert.equal(reportMessages("RH ")[0].uuid, rhUuid);
      // 超时（59 分钟）转 uncertain，期间从未 delivered、快照未动。
      const RH2 = await createReport({ mode: "live", trigger: "on_progress" });
      const rh2 = await submit(devDevice, RH2, {
        sourceEventId: "rh2-1",
        occurredAt: t0,
        summary: { heading: "RH2 超时进度" },
      });
      const rh2Uuid = rh2.receipt.uuid;
      failure = "429";
      await tick();
      failure = "";
      let rh2Rows = await outboxRows(RH2);
      assert.equal(rh2Rows.length, 1);
      assert.equal(rh2Rows[0].state, "pending");
      assert.equal(rh2Rows[0].attempts, 1);
      assert.equal(rh2Rows[0].uuid, rh2Uuid);
      assert.ok(
        new Date(rh2Rows[0].retry_at).getTime() > Date.now() + 9_000,
        "429 Retry-After 退避生效",
      );
      assert.equal(await snapshotViaTx(RH2), undefined);
      await sql(
        "UPDATE room_report_outbox SET first_attempt=now()-interval '60 minutes', retry_at=NULL WHERE tenant=$1 AND id=$2",
        tenant,
        rh2Rows[0].id,
      );
      await tick();
      rh2Rows = await outboxRows(RH2);
      assert.equal(rh2Rows[0].state, "uncertain");
      assert.equal(rh2Rows[0].needs_check, true);
      assert.equal(rh2Rows[0].attempts, 1, "超时不发送、不换号");
      assert.equal(rh2Rows[0].uuid, rh2Uuid);
      assert.equal(await snapshotViaTx(RH2), undefined);
      assert.equal(attempts.filter((uuid) => uuid === rh2Uuid).length, 1);
      console.log("超时重启、同 uuid 重发与 59 分钟转不确定通过");

      // ---------- 11. 未知回执隔离（RI 组，旁路报告与另一受众不受影响） ----------
      const RI = await createReport({ mode: "live", trigger: "on_progress" });
      const ri1 = await submit(devDevice, RI, {
        sourceEventId: "ri-1",
        occurredAt: t0,
        summary: { heading: "RI 未知回执" },
      });
      const riUuid = ri1.receipt.uuid;
      failure = "denied";
      await tick();
      failure = "";
      let riRows = await outboxRows(RI);
      assert.equal(riRows.length, 1);
      assert.equal(riRows[0].state, "uncertain");
      assert.equal(riRows[0].needs_check, true);
      assert.equal(riRows[0].remote_id, null);
      assert.equal(riRows[0].attempts, 1);
      assert.equal(riRows[0].uuid, riUuid);
      const riQ = await receiptQuery(devDevice, RI, "ri-1");
      assert.equal(riQ.state, "uncertain");
      assert.equal(riQ.needsCheck, true);
      assert.equal(riQ.remoteId, null);
      assert.equal(riQ.uuid, riUuid, "uuid 可按原号核对");
      assert.equal(riQ.snapshot, undefined);
      const riBlocked = await submit(
        devDevice,
        RI,
        {
          sourceEventId: "ri-2",
          phase: "blocked",
          occurredAt: t0 + 1000,
          summary: { heading: "RI 隔离后新事件" },
        },
        409,
      );
      assert.equal(riBlocked.error, "uncertain");
      const riReplay = await submit(
        devDevice,
        RI,
        {
          sourceEventId: "ri-1",
          occurredAt: t0,
          summary: { heading: "RI 未知回执" },
        },
        409,
      );
      assert.equal(riReplay.error, "uncertain", "隔离优先于幂等回放");
      assert.equal((await outboxRows(RI)).length, 1, "隔离零新行零发送");
      assert.equal(reportMessages("RI ").length, 0);
      assert.equal(await snapshotViaTx(RI, "group"), undefined);
      // 房间未被暂停，普通桥状态未被投递路径改写。
      const roomAfterIsolation = await one(
        "SELECT state,revision,reopen_required FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      assert.deepEqual(roomAfterIsolation, {
        state: "active",
        revision: r0,
        reopen_required: false,
      });
      // 其它 report 仍可正常投递。
      const RJ = await createReport({ mode: "live", trigger: "on_progress" });
      const rj1 = await submit(devDevice, RJ, {
        sourceEventId: "rj-1",
        occurredAt: t0,
        summary: { heading: "RJ 旁路进度" },
      });
      assert.equal(rj1.code, "ok");
      await tick();
      assert.equal(reportMessages("RJ ").length, 1);
      const rjRows = await outboxRows(RJ);
      assert.equal(rjRows[0].state, "delivered");
      // 同一 report 的另一受众（收窄到 room）仍可正常投递。
      const riUpdate = await actReport(RI, "update", { audience: "room" });
      assert.equal(riUpdate.statusCode, 200, riUpdate.body);
      const riPolicy = riUpdate.json().policyVersion;
      assert.equal(riPolicy, 2);
      const riRoom = await submit(devDevice, RI, {
        sourceEventId: "ri-3",
        phase: "blocked",
        occurredAt: t0 + 2000,
        policyVersion: riPolicy,
        summary: { heading: "RI 收窄到房间" },
      });
      assert.equal(riRoom.code, "ok");
      assert.equal(riRoom.outcome, "delivered");
      assert.equal(riRoom.receipt.audience, "room");
      const riRoomSnap = await snapshotViaTx(RI, "room");
      assert.equal(riRoomSnap!.round, 1);
      assert.equal(riRoomSnap!.phase, "blocked");
      assert.equal(await snapshotViaTx(RI, "group"), undefined);
      assert.equal(await revisionOf(), r0);
      console.log("未知回执隔离、旁路报告与另一受众继续投递通过");

      // ---------- 12. 终态/失败/未复现语义与触发×模式（RT1–RT3 / RTL / RTM / RTMan） ----------
      // live + on_result：仅终态；progress 忽略。
      const RT1 = await createReport({ mode: "live", trigger: "on_result" });
      const rt1Progress = await submit(devDevice, RT1, {
        sourceEventId: "rt1-p",
        occurredAt: t0,
        summary: { heading: "RT1 普通进度" },
      });
      assert.equal(rt1Progress.code, "ok");
      assert.equal(rt1Progress.outcome, "not_selected");
      assert.equal(rt1Progress.receipt, null);
      assert.equal((await outboxRows(RT1)).length, 0, "未选中零副作用");
      assert.equal(await snapshotViaTx(RT1), undefined);
      const rt1Term = await submit(devDevice, RT1, {
        sourceEventId: "rt1-t",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 1000,
        summary: { heading: "RT1 结果摘要" },
      });
      assert.equal(rt1Term.code, "ok");
      assert.equal(rt1Term.outcome, "accepted");
      assert.equal(rt1Term.receipt.kind, "terminal");
      assert.equal(rt1Term.receipt.phase, "terminal");
      assert.equal(rt1Term.receipt.terminalBasis, "result");
      const rt1Uuid = rt1Term.receipt.uuid;
      await tick();
      assert.equal(reportMessages("RT1 ").length, 1);
      assert(reportMessages("RT1 ")[0].text.includes("【结果】"));
      assert.equal(reportMessages("RT1 ")[0].uuid, rt1Uuid);
      let rt1Snap = await snapshotViaTx(RT1);
      assert.equal(rt1Snap!.round, 1);
      assert.equal(rt1Snap!.phase, "terminal");
      assert.equal(rt1Snap!.terminalBasis, "result");
      // 终态重复：换新 sourceEventId / 更晚时间 / 不同依据 → 原终态回执，不新增不重发。
      const rt1Dup = await submit(devDevice, RT1, {
        sourceEventId: "rt1-dup",
        phase: "terminal",
        terminalBasis: "failed",
        occurredAt: t0 + 2000,
        summary: { heading: "RT1 另一个终态" },
      });
      assert.equal(rt1Dup.code, "replayed");
      assert.equal(rt1Dup.outcome, "terminal_exists");
      assert.equal(rt1Dup.receipt.terminalBasis, "result");
      assert.equal(rt1Dup.receipt.uuid, rt1Uuid);
      const rt1Same = await submit(devDevice, RT1, {
        sourceEventId: "rt1-t",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 1000,
        summary: { heading: "RT1 结果摘要" },
      });
      assert.equal(rt1Same.code, "replayed");
      assert.equal(rt1Same.outcome, "replayed");
      assert.equal(rt1Same.receipt.uuid, rt1Uuid);
      // 终态已封后 progress / 更早的终态 → stale_event。
      const rt1Late = await submit(
        devDevice,
        RT1,
        {
          sourceEventId: "rt1-late",
          occurredAt: t0 + 3000,
          summary: { heading: "RT1 封后进度" },
        },
        409,
      );
      assert.equal(rt1Late.error, "stale_event");
      const rt1Early = await submit(
        devDevice,
        RT1,
        {
          sourceEventId: "rt1-early",
          phase: "terminal",
          terminalBasis: "failed",
          occurredAt: t0,
          summary: { heading: "RT1 更早终态" },
        },
        409,
      );
      assert.equal(rt1Early.error, "stale_event");
      assert.equal((await outboxRows(RT1)).length, 1);
      assert.equal(reportMessages("RT1 ").length, 1);
      // final + on_result：忽略 progress，只发终态；标签「未复现」。
      const RT2 = await createReport({ mode: "final", trigger: "on_result" });
      const rt2Progress = await submit(devDevice, RT2, {
        sourceEventId: "rt2-p",
        occurredAt: t0,
        summary: { heading: "RT2 普通进度" },
      });
      assert.equal(rt2Progress.outcome, "not_selected");
      const rt2Term = await submit(devDevice, RT2, {
        sourceEventId: "rt2-t",
        phase: "terminal",
        terminalBasis: "not_reproduced",
        occurredAt: t0 + 100,
        summary: { heading: "RT2 未复现摘要" },
      });
      assert.equal(rt2Term.code, "ok");
      await tick();
      assert.equal(reportMessages("RT2 ").length, 1);
      assert(reportMessages("RT2 ")[0].text.includes("【未复现】"));
      assert.equal((await snapshotViaTx(RT2))!.terminalBasis, "not_reproduced");
      // 失败终态：固定标签「失败」。
      const RT3 = await createReport({ mode: "live", trigger: "on_result" });
      const rt3Term = await submit(devDevice, RT3, {
        sourceEventId: "rt3-t",
        phase: "terminal",
        terminalBasis: "failed",
        occurredAt: t0 + 100,
        summary: { heading: "RT3 失败摘要" },
      });
      assert.equal(rt3Term.code, "ok");
      await tick();
      assert.equal(reportMessages("RT3 ").length, 1);
      assert(reportMessages("RT3 ")[0].text.includes("【失败】"));
      assert.equal((await snapshotViaTx(RT3))!.terminalBasis, "failed");
      // milestone × on_milestone：仅阶段变化与终态。
      const RTL = await createReport({
        mode: "milestone",
        trigger: "on_milestone",
      });
      const rtl1 = await submit(devDevice, RTL, {
        sourceEventId: "rtl-1",
        occurredAt: t0,
        summary: { heading: "RTL 首个阶段" },
      });
      assert.equal(rtl1.code, "ok");
      await tick();
      assert.equal(reportMessages("RTL ").length, 1);
      assert.equal((await snapshotViaTx(RTL))!.round, 1);
      const rtlRepeat = await submit(devDevice, RTL, {
        sourceEventId: "rtl-2",
        occurredAt: t0 + 5000,
        summary: { heading: "RTL 同阶段重复" },
      });
      assert.equal(rtlRepeat.outcome, "not_selected");
      assert.equal((await outboxRows(RTL)).length, 1);
      const rtlBlocked = await submit(devDevice, RTL, {
        sourceEventId: "rtl-3",
        phase: "blocked",
        occurredAt: t0 + 10000,
        summary: { heading: "RTL 进入阻塞" },
      });
      assert.equal(rtlBlocked.outcome, "delivered");
      assert.equal((await snapshotViaTx(RTL))!.round, 2);
      assert.equal((await snapshotViaTx(RTL))!.phase, "blocked");
      const rtlTerm = await submit(devDevice, RTL, {
        sourceEventId: "rtl-4",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 20000,
        summary: { heading: "RTL 终态摘要" },
      });
      assert.equal(rtlTerm.code, "ok");
      await tick();
      assert.equal(reportMessages("RTL ").length, 2);
      assert.equal(reportMessages("RTL 同阶段重复").length, 0);
      assert.equal(reportMessages("RTL 进入阻塞").length, 0);
      assert.equal((await snapshotViaTx(RTL))!.round, 3);
      assert.equal((await snapshotViaTx(RTL))!.phase, "terminal");
      // live × on_milestone：同阶段重复进度忽略，阶段变化发送。
      const RTM = await createReport({
        mode: "live",
        trigger: "on_milestone",
      });
      const rtm1 = await submit(devDevice, RTM, {
        sourceEventId: "rtm-1",
        occurredAt: t0,
        summary: { heading: "RTM 进度一" },
      });
      assert.equal(rtm1.code, "ok");
      await tick();
      assert.equal(reportMessages("RTM ").length, 1);
      assert.equal((await snapshotViaTx(RTM))!.round, 1);
      const rtmRepeat = await submit(devDevice, RTM, {
        sourceEventId: "rtm-2",
        occurredAt: t0 + 5000,
        summary: { heading: "RTM 重复" },
      });
      assert.equal(rtmRepeat.outcome, "not_selected");
      const rtmBlocked = await submit(devDevice, RTM, {
        sourceEventId: "rtm-3",
        phase: "blocked",
        occurredAt: t0 + 6000,
        summary: { heading: "RTM 阻塞" },
      });
      assert.equal(rtmBlocked.outcome, "delivered");
      assert.equal((await snapshotViaTx(RTM))!.round, 2);
      assert.equal(reportMessages("RTM ").length, 1);
      // manual × live：无批准（且非 review）什么也不发；带批准是 400（非 review 模式）。
      const RTMan = await createReport({ mode: "live", trigger: "manual" });
      const rtman1 = await submit(devDevice, RTMan, {
        sourceEventId: "rtman-1",
        occurredAt: t0,
        summary: { heading: "RTMan 普通进度" },
      });
      assert.equal(rtman1.outcome, "not_selected");
      const rtmanTerm = await submit(devDevice, RTMan, {
        sourceEventId: "rtman-2",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 100,
        summary: { heading: "RTMan 终态" },
      });
      assert.equal(rtmanTerm.outcome, "not_selected");
      const rtmanApproved = await submit(
        devDevice,
        RTMan,
        {
          sourceEventId: "rtman-3",
          occurredAt: t0,
          summary: { heading: "RTMan 带批准" },
          manualApproval: { artifactVersion: 1, consent: true },
        },
        400,
      );
      assert.equal((await outboxRows(RTMan)).length, 0);
      console.log("终态/失败/未复现、触发×模式与固定标签通过");

      // ---------- 13. 手动批准（review，RM1 组 / RM2 房间） ----------
      const RM1 = await createReport({
        mode: "review",
        trigger: "on_result",
        audience: "group",
      });
      const rm1Review = await submit(devDevice, RM1, {
        sourceEventId: "rm1-1",
        occurredAt: t0,
        summary: { heading: "RM1 待审摘要", bullets: ["待审要点"] },
      });
      assert.equal(rm1Review.code, "review");
      assert.equal(rm1Review.outcome, "review");
      assert.equal(rm1Review.receipt, null);
      assert.equal(
        (await outboxRows(RM1)).length,
        0,
        "review 不写 outbox 不存摘要",
      );
      assert.equal(await snapshotViaTx(RM1), undefined);
      assert.equal(
        (
          await one(
            "SELECT count(*)::int AS n FROM room_report_outbox WHERE tenant=$1 AND text LIKE '%RM1%'",
            tenant,
          )
        ).n,
        0,
      );
      const rm1Approved = await submit(devDevice, RM1, {
        sourceEventId: "rm1-2",
        occurredAt: t0,
        summary: { heading: "RM1 待审摘要", bullets: ["待审要点"] },
        manualApproval: { artifactVersion: 1, consent: true },
      });
      assert.equal(rm1Approved.code, "ok");
      assert.equal(rm1Approved.outcome, "accepted");
      assert.equal(rm1Approved.receipt.manualApproval, undefined);
      const rm1Uuid = rm1Approved.receipt.uuid;
      await tick();
      assert.equal(reportMessages("RM1 ").length, 1);
      assert.equal(reportMessages("RM1 ")[0].uuid, rm1Uuid);
      let rm1Snap = await snapshotViaTx(RM1);
      assert.equal(rm1Snap!.round, 1);
      assert.equal(rm1Snap!.phase, "progress");
      assert.equal(rm1Snap!.artifactVersion, 1);
      // 同版本再次批准（新事件）→ replayed，不重发；同 key 重放同结果。
      const rm1Again = await submit(devDevice, RM1, {
        sourceEventId: "rm1-3",
        occurredAt: t0 + 500,
        summary: { heading: "RM1 待审摘要", bullets: ["待审要点"] },
        manualApproval: { artifactVersion: 1, consent: true },
      });
      assert.equal(rm1Again.code, "replayed");
      assert.equal(rm1Again.receipt.uuid, rm1Uuid);
      const rm1Replay = await submit(devDevice, RM1, {
        sourceEventId: "rm1-2",
        occurredAt: t0,
        summary: { heading: "RM1 待审摘要", bullets: ["待审要点"] },
        manualApproval: { artifactVersion: 1, consent: true },
      });
      assert.equal(rm1Replay.code, "replayed");
      assert.equal(rm1Replay.receipt.uuid, rm1Uuid);
      assert.equal((await outboxRows(RM1)).length, 1);
      assert.equal(reportMessages("RM1 ").length, 1);
      // 旧版本批准不能发送新版本（版本不等 → 400）。
      const rm1Mismatch = await submit(
        devDevice,
        RM1,
        {
          sourceEventId: "rm1-4",
          artifactVersion: 2,
          occurredAt: t0 + 1000,
          summary: { heading: "RM1 新版本" },
          manualApproval: { artifactVersion: 1, consent: true },
        },
        400,
      );
      assert.equal((await outboxRows(RM1)).length, 1);
      const rm1V2 = await submit(devDevice, RM1, {
        sourceEventId: "rm1-5",
        artifactVersion: 2,
        occurredAt: t0 + 1500,
        summary: { heading: "RM1 新版本" },
        manualApproval: { artifactVersion: 2, consent: true },
      });
      assert.equal(rm1V2.code, "ok");
      assert.equal(rm1V2.receipt.state, "delivered");
      assert.equal(rm1V2.receipt.audience, "group");
      rm1Snap = await snapshotViaTx(RM1);
      assert.equal(rm1Snap!.round, 2);
      assert.equal(rm1Snap!.artifactVersion, 2);
      const rm1V2Again = await submit(devDevice, RM1, {
        sourceEventId: "rm1-6",
        artifactVersion: 2,
        occurredAt: t0 + 2000,
        summary: { heading: "RM1 新版本" },
        manualApproval: { artifactVersion: 2, consent: true },
      });
      assert.equal(rm1V2Again.code, "replayed");
      assert.equal(rm1V2Again.receipt.uuid, rm1V2.receipt.uuid);
      // review 模式下未批准始终只回 review（同一行不落库）。
      assert.equal(
        (
          await one(
            "SELECT count(*)::int AS n FROM room_report_outbox WHERE tenant=$1 AND report=$2 AND source_event_id='rm1-never'",
            tenant,
            RM1,
          )
        ).n,
        0,
      );
      // review × manual × room：批准后即时确认（web 快照），同版本只一次。
      const RM2 = await createReport({
        mode: "review",
        trigger: "manual",
        audience: "room",
      });
      const rm2Review = await submit(devDevice, RM2, {
        sourceEventId: "rm2-1",
        occurredAt: t0,
        summary: { heading: "RM2 待批房间摘要" },
      });
      assert.equal(rm2Review.code, "review");
      const rm2Approved = await submit(devDevice, RM2, {
        sourceEventId: "rm2-2",
        occurredAt: t0,
        summary: { heading: "RM2 待批房间摘要" },
        manualApproval: { artifactVersion: 1, consent: true },
      });
      assert.equal(rm2Approved.code, "ok");
      assert.equal(rm2Approved.outcome, "delivered");
      assert.equal(rm2Approved.receipt.audience, "room");
      const rm2Snap = await snapshotViaTx(RM2);
      assert.equal(rm2Snap!.round, 1);
      assert.equal(rm2Snap!.phase, "progress");
      const rm2Again = await submit(devDevice, RM2, {
        sourceEventId: "rm2-3",
        occurredAt: t0 + 100,
        summary: { heading: "RM2 待批房间摘要" },
        manualApproval: { artifactVersion: 1, consent: true },
      });
      assert.equal(rm2Again.code, "replayed");
      assert.equal((await outboxRows(RM2)).length, 1);
      console.log("手动批准（review）按版本一次、旧批准不发新版本通过");

      // ---------- 14. 事务内复核（stopped/frozen/expired/stale_policy/stale_event/invalid） ----------
      // 停发：decide stop 后旧版本 pending 作废、新提交 deprecated。
      const RS1 = await createReport({ mode: "live", trigger: "on_progress" });
      const rs1 = await submit(devDevice, RS1, {
        sourceEventId: "rs1-1",
        occurredAt: t0,
        summary: { heading: "RS1 停发前进度" },
      });
      assert.equal(rs1.code, "ok");
      const rs1Stop = await actReport(RS1, "stop");
      assert.equal(rs1Stop.statusCode, 200, rs1Stop.body);
      assert.equal(rs1Stop.json().code, "stopped");
      assert.equal(rs1Stop.json().policyVersion, 2);
      const rs1Stopped = await submit(
        devDevice,
        RS1,
        {
          sourceEventId: "rs1-2",
          occurredAt: t0 + 1000,
          policyVersion: 2,
          summary: { heading: "RS1 停发后提交" },
        },
        409,
      );
      assert.equal(rs1Stopped.error, "stopped");
      const rs1Stale = await submit(
        devDevice,
        RS1,
        {
          sourceEventId: "rs1-3",
          occurredAt: t0 + 1000,
          summary: { heading: "RS1 旧版本提交" },
        },
        409,
      );
      assert.equal(rs1Stale.error, "stale_policy");
      assert.equal((await outboxRows(RS1)).length, 1);
      await tick();
      let rs1Rows = await outboxRows(RS1);
      assert.equal(rs1Rows[0].state, "cancelled");
      assert.equal(rs1Rows[0].attempts, 0);
      assert.equal(rs1Rows[0].needs_check, false);
      assert.equal(reportMessages("RS1 ").length, 0);
      assert.equal(await snapshotViaTx(RS1), undefined);
      // 冻结（群变更基线被破坏）：旧 pending 取消、新提交 frozen。
      const RS2 = await createReport({ mode: "live", trigger: "on_progress" });
      const rs2 = await submit(devDevice, RS2, {
        sourceEventId: "rs2-1",
        occurredAt: t0,
        summary: { heading: "RS2 冻结前进度" },
      });
      assert.equal(rs2.code, "ok");
      await sql(
        `UPDATE room_report SET members_snapshot='["dev","qa","ghost"]'::jsonb WHERE tenant=$1 AND id=$2`,
        tenant,
        RS2,
      );
      await tick();
      const rs2Rows = await outboxRows(RS2);
      assert.equal(rs2Rows[0].state, "cancelled");
      assert.equal(reportMessages("RS2 ").length, 0);
      assert.equal(await snapshotViaTx(RS2), undefined);
      const rs2Policy = await policyOf(RS2);
      const rs2Frozen = await submit(
        devDevice,
        RS2,
        {
          sourceEventId: "rs2-2",
          occurredAt: t0 + 1000,
          policyVersion: rs2Policy,
          summary: { heading: "RS2 冻结后提交" },
        },
        409,
      );
      assert.equal(rs2Frozen.error, "frozen");
      const rs2Old = await submit(
        devDevice,
        RS2,
        {
          sourceEventId: "rs2-3",
          occurredAt: t0 + 1000,
          summary: { heading: "RS2 旧版本" },
        },
        409,
      );
      assert.equal(rs2Old.error, "stale_policy");
      assert.equal((await outboxRows(RS2)).length, 1);
      // 到期：旧 pending 取消、新提交 expired。
      const RS3 = await createReport({ mode: "live", trigger: "on_progress" });
      const rs3 = await submit(devDevice, RS3, {
        sourceEventId: "rs3-1",
        occurredAt: t0,
        summary: { heading: "RS3 过期前进度" },
      });
      assert.equal(rs3.code, "ok");
      await sql(
        "UPDATE room_report SET expires=now()-interval '1 minute' WHERE tenant=$1 AND id=$2",
        tenant,
        RS3,
      );
      await tick();
      const rs3Rows = await outboxRows(RS3);
      assert.equal(rs3Rows[0].state, "cancelled");
      assert.equal(reportMessages("RS3 ").length, 0);
      assert.equal(await snapshotViaTx(RS3), undefined);
      const rs3Policy = await policyOf(RS3);
      const rs3Expired = await submit(
        devDevice,
        RS3,
        {
          sourceEventId: "rs3-2",
          occurredAt: t0 + 1000,
          policyVersion: rs3Policy,
          summary: { heading: "RS3 过期后提交" },
        },
        409,
      );
      assert.equal(rs3Expired.error, "expired");
      // 时间戳与乱序校验。
      const RST = await createReport({ mode: "live", trigger: "on_progress" });
      const rstZero = await submit(
        devDevice,
        RST,
        {
          sourceEventId: "rst-0",
          occurredAt: 0,
          summary: { heading: "RST 零时间" },
        },
        400,
      );
      assert.equal(rstZero.error, "invalid");
      await submit(
        devDevice,
        RST,
        {
          sourceEventId: "rst-future",
          occurredAt: Date.now() + 6 * 60000,
          summary: { heading: "RST 未来漂移" },
        },
        400,
      );
      assert.equal((await outboxRows(RST)).length, 0);
      const rst1 = await submit(devDevice, RST, {
        sourceEventId: "rst-1",
        occurredAt: t0,
        summary: { heading: "RST 基线进度" },
      });
      assert.equal(rst1.code, "ok");
      await tick();
      assert.equal((await snapshotViaTx(RST))!.round, 1);
      const rstEarly = await submit(
        devDevice,
        RST,
        {
          sourceEventId: "rst-2",
          occurredAt: t0 - 1000,
          summary: { heading: "RST 早于快照" },
        },
        409,
      );
      assert.equal(rstEarly.error, "stale_event");
      assert.equal((await outboxRows(RST)).length, 1);
      console.log("事务内复核：stopped/frozen/expired/stale/invalid 通过");

      // ---------- 15. live→final 与旧策略 pending 作废（RP / RP2） ----------
      const RP = await createReport({ mode: "live", trigger: "on_progress" });
      const rp1 = await submit(devDevice, RP, {
        sourceEventId: "rp-1",
        occurredAt: t0,
        summary: { heading: "RP 入口进度" },
      });
      assert.equal(rp1.code, "ok");
      assert.equal(rp1.receipt.state, "pending");
      const rpFinal = await actReport(RP, "update", {
        mode: "final",
        trigger: "on_result",
      });
      assert.equal(rpFinal.statusCode, 200, rpFinal.body);
      assert.equal(rpFinal.json().code, "ok");
      const rpPolicy = rpFinal.json().policyVersion;
      assert.equal(rpPolicy, 2);
      await tick();
      let rpRows = await outboxRows(RP);
      assert.equal(
        rpRows[0].state,
        "cancelled",
        "旧 policy_version 的 pending 作废",
      );
      assert.equal(rpRows[0].attempts, 0);
      assert.equal(reportMessages("RP ").length, 0);
      assert.equal(await snapshotViaTx(RP), undefined);
      const rpProgressIgnored = await submit(devDevice, RP, {
        sourceEventId: "rp-2",
        occurredAt: t0 + 1000,
        policyVersion: rpPolicy,
        summary: { heading: "RP 新策略进度" },
      });
      assert.equal(rpProgressIgnored.outcome, "not_selected");
      const rpTerm = await submit(devDevice, RP, {
        sourceEventId: "rp-3",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 2000,
        policyVersion: rpPolicy,
        summary: { heading: "RP 新策略终态" },
      });
      assert.equal(rpTerm.code, "ok");
      await tick();
      assert.equal(reportMessages("RP ").length, 1);
      assert.equal(reportMessages("RP ")[0].text.includes("【结果】"), true);
      const rpSnap = await snapshotViaTx(RP);
      assert.equal(rpSnap!.round, 1);
      assert.equal(rpSnap!.phase, "terminal");
      assert.equal(
        (await outboxRows(RP)).filter((r) => r.kind === "terminal").length,
        1,
      );
      // live 已确认快照后改 final：旧快照保留、不合成终态；新策略终态恰一条。
      const RP2 = await createReport({ mode: "live", trigger: "on_progress" });
      const rp2a = await submit(devDevice, RP2, {
        sourceEventId: "rp2-1",
        occurredAt: t0,
        summary: { heading: "RP2 已确认进度" },
      });
      assert.equal(rp2a.code, "ok");
      await tick();
      let rp2Snap = await snapshotViaTx(RP2);
      assert.equal(rp2Snap!.round, 1);
      assert.equal(rp2Snap!.phase, "progress");
      const rp2Final = await actReport(RP2, "update", {
        mode: "final",
        trigger: "on_result",
      });
      assert.equal(rp2Final.statusCode, 200, rp2Final.body);
      const rp2Policy = rp2Final.json().policyVersion;
      rp2Snap = await snapshotViaTx(RP2);
      assert.equal(rp2Snap!.round, 1, "不把旧 live 快照重算为终态");
      assert.equal(rp2Snap!.phase, "progress");
      assert.equal((await publicRows(RP2)).length, 1);
      await tick();
      assert.equal(reportMessages("RP2 ").length, 1, "不合成新终态消息");
      const rp2Progress = await submit(devDevice, RP2, {
        sourceEventId: "rp2-2",
        occurredAt: t0 + 1000,
        policyVersion: rp2Policy,
        summary: { heading: "RP2 新策略进度" },
      });
      assert.equal(rp2Progress.outcome, "not_selected");
      const rp2Term = await submit(devDevice, RP2, {
        sourceEventId: "rp2-3",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 5000,
        policyVersion: rp2Policy,
        summary: { heading: "RP2 终态" },
      });
      assert.equal(rp2Term.code, "ok");
      await tick();
      assert.equal(reportMessages("RP2 ").length, 2);
      assert.equal(reportMessages("RP2 终态").length, 1);
      rp2Snap = await snapshotViaTx(RP2);
      assert.equal(rp2Snap!.round, 2);
      assert.equal(rp2Snap!.phase, "terminal");
      assert.equal(
        (await outboxRows(RP2)).filter((r) => r.kind === "terminal").length,
        1,
      );
      console.log("live→final：旧 pending 作废、旧快照保留、新终态恰一条通过");

      // ---------- 15b. 未发送即被取消的终态释放终态键（RW1–RW3 / RWP） ----------
      // 未发终态在 attempts=0 时被取消（update 改 final、设备撤销、pause/stopChat）
      // 从未发出、从未确认，不得永久占用 (report, audience) 终态键：新策略/新设备
      // 重新提交终态必须送达并冻结 room_report_public；已送达终态仍唯一不可夺走。
      // RW1：live 提交终态 → 未发前 update 改 final → worker claim 取消旧终态
      // → 新 policyVersion 的终态送达恰 1 条并冻结终态快照。
      const RW1 = await createReport({ mode: "live", trigger: "on_progress" });
      const rw1Old = await submit(devDevice, RW1, {
        sourceEventId: "rw1-t1",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 1000,
        summary: { heading: "RW1-旧终态" },
      });
      assert.equal(rw1Old.code, "ok");
      assert.equal(rw1Old.outcome, "accepted");
      assert.equal(rw1Old.receipt.state, "pending");
      assert.equal(rw1Old.receipt.kind, "terminal");
      assert.equal(rw1Old.receipt.attempts, 0);
      const rw1OldUuid = rw1Old.receipt.uuid;
      const rw1Final = await actReport(RW1, "update", {
        mode: "final",
        trigger: "on_result",
      });
      assert.equal(rw1Final.statusCode, 200, rw1Final.body);
      const rw1Policy = rw1Final.json().policyVersion;
      assert.equal(rw1Policy, 2);
      await tick();
      let rw1Rows = await outboxRows(RW1);
      assert.equal(rw1Rows.length, 1);
      assert.equal(rw1Rows[0].state, "cancelled", "未发旧终态被取消");
      assert.equal(rw1Rows[0].attempts, 0);
      assert.equal(reportMessages("RW1-").length, 0, "取消的终态零发送");
      assert.equal(await snapshotViaTx(RW1), undefined);
      // 新策略下重新提交终态：不得 terminal_exists，而是新建待发终态行。
      const rw1Term = await submit(devDevice, RW1, {
        sourceEventId: "rw1-t2",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 2000,
        policyVersion: rw1Policy,
        summary: { heading: "RW1-新终态" },
      });
      assert.equal(rw1Term.code, "ok");
      assert.equal(rw1Term.outcome, "accepted");
      assert.equal(rw1Term.receipt.kind, "terminal");
      assert.equal(rw1Term.receipt.state, "pending");
      assert.equal(rw1Term.receipt.policyVersion, rw1Policy);
      assert.notEqual(rw1Term.receipt.uuid, rw1OldUuid);
      const rw1TermUuid = rw1Term.receipt.uuid;
      assert.ok(
        await bridgeQueue.reportNext(CHAT),
        "新终态入队可被 worker 取到",
      );
      await tick();
      assert.equal(reportMessages("RW1-").length, 1, "新策略终态恰 1 条");
      assert.equal(reportMessages("RW1-")[0].text.includes("【结果】"), true);
      assert.equal(reportMessages("RW1-")[0].uuid, rw1TermUuid);
      rw1Rows = await outboxRows(RW1);
      assert.deepEqual(
        rw1Rows
          .filter((r) => r.kind === "terminal")
          .map((r) => r.state)
          .sort(),
        ["cancelled", "delivered"],
        "旧行保持 cancelled 不复活，新终态已送达",
      );
      let rw1Snap = await snapshotViaTx(RW1);
      assert.equal(rw1Snap!.round, 1);
      assert.equal(rw1Snap!.phase, "terminal");
      assert.equal(rw1Snap!.terminalBasis, "result");
      assert.equal(rw1Snap!.policyVersion, rw1Policy);
      assert.equal(
        await bridgeQueue.reportNext(CHAT),
        undefined,
        "终态送达后无待发行",
      );
      // 已送达终态仍不可被夺走：新 sourceEventId / 更晚时间 / 不同依据 → 原终态回执。
      const rw1Dup = await submit(devDevice, RW1, {
        sourceEventId: "rw1-t3",
        phase: "terminal",
        terminalBasis: "failed",
        occurredAt: t0 + 3000,
        policyVersion: rw1Policy,
        summary: { heading: "RW1-再终态" },
      });
      assert.equal(rw1Dup.code, "replayed");
      assert.equal(rw1Dup.outcome, "terminal_exists");
      assert.equal(rw1Dup.receipt.state, "delivered");
      assert.equal(rw1Dup.receipt.sourceEventId, "rw1-t2");
      assert.equal(rw1Dup.receipt.terminalBasis, "result");
      assert.equal(rw1Dup.receipt.uuid, rw1TermUuid);
      // 幂等重放语义不变：同 key 同载荷 → replayed，同 uuid，不新增不重发。
      const rw1Replay = await submit(devDevice, RW1, {
        sourceEventId: "rw1-t2",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 2000,
        policyVersion: rw1Policy,
        summary: { heading: "RW1-新终态" },
      });
      assert.equal(rw1Replay.code, "replayed");
      assert.equal(rw1Replay.outcome, "replayed");
      assert.equal(rw1Replay.receipt.uuid, rw1TermUuid);
      assert.equal(rw1Replay.receipt.state, "delivered");
      // 同 key 异载荷仍 conflict（零新增）。
      const rw1Conflict = await submit(
        devDevice,
        RW1,
        {
          sourceEventId: "rw1-t2",
          phase: "terminal",
          terminalBasis: "result",
          occurredAt: t0 + 2000,
          policyVersion: rw1Policy,
          summary: { heading: "RW1-篡改终态" },
        },
        409,
      );
      assert.equal(rw1Conflict.error, "conflict");
      assert.equal((await outboxRows(RW1)).length, 2);
      await tick();
      assert.equal(reportMessages("RW1-").length, 1);
      // 回执可对账：旧未发终态 cancelled，新终态 delivered。
      const rw1OldReceipt = await receiptQuery(devDevice, RW1, "rw1-t1");
      assert.equal(rw1OldReceipt.state, "cancelled");
      assert.equal(rw1OldReceipt.kind, "terminal");
      assert.equal(rw1OldReceipt.uuid, rw1OldUuid);
      assert.equal(rw1OldReceipt.attempts, 0);
      const rw1NewReceipt = await receiptQuery(devDevice, RW1, "rw1-t2");
      assert.equal(rw1NewReceipt.state, "delivered");
      assert.equal(rw1NewReceipt.uuid, rw1TermUuid);
      assert.equal(rw1NewReceipt.snapshot.phase, "terminal");
      assert.equal(rw1NewReceipt.snapshot.round, 1);

      // RW2：update 改 final 后不经过 worker tick 直接重新提交终态（新提交先按
      // 新策略作废旧 pending 终态，再重读终态键）→ 新终态送达恰 1 条。
      const RW2 = await createReport({ mode: "live", trigger: "on_progress" });
      const rw2Old = await submit(devDevice, RW2, {
        sourceEventId: "rw2-t1",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 1000,
        summary: { heading: "RW2-旧终态" },
      });
      assert.equal(rw2Old.code, "ok");
      assert.equal(rw2Old.receipt.state, "pending");
      const rw2Final = await actReport(RW2, "update", {
        mode: "final",
        trigger: "on_result",
      });
      assert.equal(rw2Final.statusCode, 200, rw2Final.body);
      const rw2Policy = rw2Final.json().policyVersion;
      assert.equal(rw2Policy, 2);
      const rw2Term = await submit(devDevice, RW2, {
        sourceEventId: "rw2-t2",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 2000,
        policyVersion: rw2Policy,
        summary: { heading: "RW2-新终态" },
      });
      assert.equal(rw2Term.code, "ok");
      assert.equal(rw2Term.outcome, "accepted");
      assert.equal(rw2Term.receipt.state, "pending");
      let rw2Rows = await outboxRows(RW2);
      assert.equal(rw2Rows.length, 2);
      const rw2OldRow = rw2Rows.find((r) => r.source_event_id === "rw2-t1")!;
      const rw2NewRow = rw2Rows.find((r) => r.source_event_id === "rw2-t2")!;
      assert.equal(rw2OldRow.state, "cancelled", "旧 pending 终态按新策略作废");
      assert.equal(rw2OldRow.attempts, 0);
      assert.equal(rw2NewRow.state, "pending");
      await tick();
      assert.equal(reportMessages("RW2-").length, 1, "新终态恰 1 条");
      assert.equal(reportMessages("RW2-")[0].text.includes("【结果】"), true);
      const rw2Snap = await snapshotViaTx(RW2);
      assert.equal(rw2Snap!.round, 1);
      assert.equal(rw2Snap!.phase, "terminal");
      rw2Rows = await outboxRows(RW2);
      assert.equal(rw2Rows.filter((r) => r.kind === "terminal").length, 2);
      assert.equal(rw2Rows.filter((r) => r.state === "delivered").length, 1);
      const rw2Dup = await submit(devDevice, RW2, {
        sourceEventId: "rw2-t3",
        phase: "terminal",
        terminalBasis: "failed",
        occurredAt: t0 + 3000,
        policyVersion: rw2Policy,
        summary: { heading: "RW2-再终态" },
      });
      assert.equal(rw2Dup.outcome, "terminal_exists");
      assert.equal(rw2Dup.receipt.uuid, rw2Term.receipt.uuid);
      await tick();
      assert.equal(reportMessages("RW2-").length, 1);

      // RW3：设备撤销在未发时取消终态（attempts=0）→ 同策略下换回有效设备重新
      // 提交终态成功送达并冻结快照；已送达终态不可被不同依据的终态替换。
      const RW3 = await createReport({ mode: "live", trigger: "on_progress" });
      const devRW3 = await device("dev");
      const rw3Old = await submit(devRW3, RW3, {
        sourceEventId: "rw3-t1",
        phase: "terminal",
        terminalBasis: "not_reproduced",
        occurredAt: t0 + 1000,
        summary: { heading: "RW3-旧终态" },
      });
      assert.equal(rw3Old.code, "ok");
      assert.equal(rw3Old.receipt.state, "pending");
      await sql(
        "UPDATE duet_device SET revoked=true WHERE tenant=$1 AND id=$2",
        tenant,
        devRW3.id,
      );
      await tick();
      let rw3Rows = await outboxRows(RW3);
      assert.equal(rw3Rows.length, 1);
      assert.equal(rw3Rows[0].state, "cancelled", "设备撤销取消未发终态");
      assert.equal(rw3Rows[0].attempts, 0);
      assert.equal(reportMessages("RW3-").length, 0);
      assert.equal(await snapshotViaTx(RW3), undefined);
      assert.equal(await policyOf(RW3), 1, "设备撤销不改报告策略版本");
      const rw3Term = await submit(devDevice, RW3, {
        sourceEventId: "rw3-t2",
        phase: "terminal",
        terminalBasis: "failed",
        occurredAt: t0 + 2000,
        summary: { heading: "RW3-新终态" },
      });
      assert.equal(rw3Term.code, "ok");
      assert.equal(rw3Term.outcome, "accepted");
      assert.equal(rw3Term.receipt.state, "pending");
      await tick();
      assert.equal(reportMessages("RW3-").length, 1, "新终态恰 1 条");
      assert.equal(reportMessages("RW3-")[0].text.includes("【失败】"), true);
      rw3Rows = await outboxRows(RW3);
      assert.deepEqual(
        rw3Rows
          .filter((r) => r.kind === "terminal")
          .map((r) => r.state)
          .sort(),
        ["cancelled", "delivered"],
      );
      const rw3Snap = await snapshotViaTx(RW3);
      assert.equal(rw3Snap!.round, 1);
      assert.equal(rw3Snap!.phase, "terminal");
      assert.equal(rw3Snap!.terminalBasis, "failed");
      const rw3Dup = await submit(devDevice, RW3, {
        sourceEventId: "rw3-t3",
        phase: "terminal",
        terminalBasis: "result",
        occurredAt: t0 + 3000,
        summary: { heading: "RW3-再终态" },
      });
      assert.equal(rw3Dup.outcome, "terminal_exists");
      assert.equal(rw3Dup.receipt.terminalBasis, "failed");
      assert.equal(rw3Dup.receipt.uuid, rw3Term.receipt.uuid);
      assert.equal(reportMessages("RW3-").length, 1);

      // RW4（RWP）：stopChat/pause 在未发时取消终态（attempts=0）→ 零发送零快照，
      // 终态键在数据库层释放；暂停后的新提交被房间门控拒绝（404 unavailable），
      // 不再返回 terminal_exists。
      await touchDirectory();
      const reclaimRoom = (await send("开房", "dev", CHAT_RECLAIM)).roomId!;
      assert.equal((await send("加入", "qa", CHAT_RECLAIM)).code, "joined");
      const RWP = await createReport({
        room: reclaimRoom,
        mode: "live",
        trigger: "on_progress",
      });
      const rwpOld = await submit(
        devDevice,
        RWP,
        {
          sourceEventId: "rwp-t1",
          phase: "terminal",
          terminalBasis: "result",
          occurredAt: t0 + 1000,
          summary: { heading: "RWP-暂停前终态" },
        },
        200,
        reclaimRoom,
      );
      assert.equal(rwpOld.code, "ok");
      assert.equal(rwpOld.outcome, "accepted");
      assert.equal(rwpOld.receipt.state, "pending");
      await touchDirectory();
      await bridgeQueue.stopChat(CHAT_RECLAIM);
      let rwpRows = await outboxRows(RWP);
      assert.equal(rwpRows.length, 1);
      assert.equal(
        rwpRows[0].state,
        "cancelled",
        "stopChat/pause 取消未发终态",
      );
      assert.equal(rwpRows[0].attempts, 0);
      assert.equal(rwpRows[0].needs_check, false);
      await tick();
      assert.equal(reportMessages("RWP-").length, 0, "取消的终态零发送");
      assert.equal(await snapshotViaTx(RWP), undefined);
      assert.equal(await bridgeQueue.reportNext(CHAT_RECLAIM), undefined);
      const rwpStale = await submit(
        devDevice,
        RWP,
        {
          sourceEventId: "rwp-t2",
          phase: "terminal",
          terminalBasis: "result",
          occurredAt: t0 + 2000,
          summary: { heading: "RWP-暂停后终态" },
        },
        404,
        reclaimRoom,
      );
      assert.equal(rwpStale.error, "unavailable");
      // 暂停房间的门控在写任何行之前拒绝（404 不泄露存在性、零新增、绝非 terminal_exists）。
      const rwpPolicy = await policyOf(RWP);
      assert.equal(rwpPolicy, 1, "暂停不改写报告策略版本");
      const rwpFrozen = await submit(
        devDevice,
        RWP,
        {
          sourceEventId: "rwp-t3",
          phase: "terminal",
          terminalBasis: "result",
          occurredAt: t0 + 2000,
          policyVersion: rwpPolicy,
          summary: { heading: "RWP-暂停后终态" },
        },
        404,
        reclaimRoom,
      );
      assert.equal(
        rwpFrozen.error,
        "unavailable",
        "暂停房间的新提交被门控拒绝而非 terminal_exists",
      );
      rwpRows = await outboxRows(RWP);
      assert.equal(rwpRows.length, 1, "暂停后零新增行");
      // 终态键已释放：未发送即取消的终态行不再占用唯一索引（探针回滚不留行）。
      const reclaimProbe = await db.pool.connect();
      try {
        await reclaimProbe.query("BEGIN");
        await reclaimProbe.query(
          `INSERT INTO room_report_outbox
             (tenant,room,report,audience,kind,phase,terminal_basis,artifact_version,policy_version,source_event_id,occurred_at,summary,text,channel,uuid,digest,state)
           VALUES($1,$2,$3,'group','terminal','terminal','result',1,$4,'rwp-probe',now(),'{"heading":"终态键探测"}'::jsonb,'【结果】终态键探测','feishu',gen_random_uuid(),'probe','pending')`,
          [tenant, reclaimRoom, RWP, rwpPolicy],
        );
      } finally {
        await reclaimProbe.query("ROLLBACK").catch(() => {});
        reclaimProbe.release();
      }
      assert.equal((await outboxRows(RWP)).length, 1, "探针回滚不留行");
      console.log(
        "未发送即取消的终态键回收（update/pause/设备撤销）与已送达终态唯一通过",
      );

      // ---------- 16. 设备撤销与发送前复核（RD / RP3 check 竞态） ----------
      const RD = await createReport({ mode: "live", trigger: "on_progress" });
      const devSecond = await device("dev");
      const rd1 = await submit(devSecond, RD, {
        sourceEventId: "rd-1",
        occurredAt: t0,
        summary: { heading: "RD 设备撤销进度" },
      });
      assert.equal(rd1.code, "ok");
      await sql(
        "UPDATE duet_device SET revoked=true WHERE tenant=$1 AND id=$2",
        tenant,
        devSecond.id,
      );
      await tick();
      const rdRows = await outboxRows(RD);
      assert.equal(rdRows[0].state, "cancelled");
      assert.equal(rdRows[0].attempts, 0);
      assert.equal(reportMessages("RD ").length, 0);
      assert.equal(await snapshotViaTx(RD), undefined);
      // check 竞态：claim 后、发送前的 guard 内 stop 生效 → 零发送、已尝试转 uncertain。
      const RP3 = await createReport({ mode: "live", trigger: "on_progress" });
      const rp3 = await submit(devDevice, RP3, {
        sourceEventId: "rp3-1",
        occurredAt: t0,
        summary: { heading: "RP3 竞态进度" },
      });
      assert.equal(rp3.code, "ok");
      const rp3Uuid = rp3.receipt.uuid;
      // check 复核零发送：直接按 worker 次序（claim → 停发 → check）触发。
      await touchDirectory();
      const rp3Row = (await outboxRows(RP3))[0];
      const rp3Claim = await bridgeQueue.reportTransition(
        CHAT,
        { id: rp3Row.id, room: roomId },
        chatRosters[CHAT],
        "claim",
      );
      assert.ok(rp3Claim);
      const rp3Stop = await actReport(RP3, "stop");
      assert.equal(rp3Stop.statusCode, 200, rp3Stop.body);
      const rp3Check = await bridgeQueue.reportTransition(
        CHAT,
        { id: rp3Row.id, room: roomId },
        chatRosters[CHAT],
        "check",
        rp3Claim.attempts,
      );
      assert.equal(rp3Check, undefined, "check 复核不通过，worker 不发送");
      const rp3Rows = await outboxRows(RP3);
      assert.equal(rp3Rows[0].state, "uncertain");
      assert.equal(rp3Rows[0].needs_check, true);
      assert.equal(rp3Rows[0].remote_id, null);
      assert.equal(rp3Rows[0].attempts, 1);
      assert.equal(rp3Rows[0].uuid, rp3Uuid);
      assert.equal(reportMessages("RP3 ").length, 0);
      assert.equal(await snapshotViaTx(RP3), undefined);
      console.log("设备撤销与发送前 check 复核零发送通过");

      // ---------- 17. 停发竞态（两连接并发：只可能已确认或零发送） ----------
      const RR = await createReport({ mode: "live", trigger: "on_progress" });
      const raceSubmit = app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: {
          host: "127.0.0.1",
          authorization: "Bearer " + devDevice.token,
        },
        payload: submitPayload(RR, {
          sourceEventId: "rr-1",
          occurredAt: t0 + 3000,
          summary: { heading: "RR 竞态进度" },
        }),
      });
      const raceStop = postWeb(
        "/rooms/" + roomId + "/reports/" + RR,
        { requestId: "race-stop-" + randomUUID(), action: "stop" },
        headers,
      );
      const [raceSubmitRes, raceStopRes] = await Promise.all([
        raceSubmit,
        raceStop,
      ]);
      assert.equal(raceStopRes.statusCode, 200, raceStopRes.body);
      assert.equal(raceStopRes.json().code, "stopped");
      assert(
        [200, 409].includes(raceSubmitRes.statusCode),
        "并发提交只可能成功或业务拒绝: " + raceSubmitRes.body,
      );
      if (raceSubmitRes.statusCode === 409)
        assert.equal(raceSubmitRes.json().code, "stale_policy");
      await tick();
      await tick();
      const rrRows = await outboxRows(RR);
      assert.equal(reportMessages("RR ").length, 0, "停发后绝不发出消息");
      for (const row of rrRows) {
        assert.notEqual(row.state, "delivered");
        assert.notEqual(row.state, "pending");
        assert(
          row.state === "cancelled" || row.state === "uncertain",
          "竞态后旧行只能取消或待核对: " + row.state,
        );
      }
      assert.equal(await snapshotViaTx(RR), undefined);
      assert.equal(await revisionOf(), r0, "投递路径不改写 room.revision");
      console.log("停发竞态只产生零发送取消/拒绝通过");

      // ---------- 18. 关同步后继续工作（关 collab 开关） ----------
      const RK = await createReport({ mode: "live", trigger: "on_progress" });
      const rk1 = await submit(devDevice, RK, {
        sourceEventId: "rk-1",
        occurredAt: t0,
        summary: { heading: "RK 关窗进度" },
      });
      assert.equal(rk1.code, "ok");
      const rkUuid = rk1.receipt.uuid;
      const pendingBefore = (
        await one(
          "SELECT count(*)::int AS n FROM room_report_outbox WHERE tenant=$1 AND state='pending'",
          tenant,
        )
      ).n;
      assert.equal(pendingBefore, 1);
      const roomRequestBefore = await sql(
        "SELECT id,state FROM room_request WHERE tenant=$1 AND room=$2 ORDER BY id",
        tenant,
        roomId,
      );
      const roomJobBefore = await sql(
        "SELECT id,state FROM room_job WHERE tenant=$1 AND room=$2 ORDER BY id",
        tenant,
        roomId,
      );
      await withEnv({ WB_ROOM_COLLAB_V1: "false" }, async () => {
        const offSubmit = await postRpc(
          devDevice,
          submitPayload(RK, {
            sourceEventId: "rk-off",
            occurredAt: t0 + 1000,
            summary: { heading: "RK 关窗后提交" },
          }),
        );
        assert.equal(offSubmit.statusCode, 400, offSubmit.body);
        await rpc(
          devDevice,
          {
            roomId,
            agentsV2: true,
            collabV1: true,
            op: "room_report_receipt",
            reportId: RK,
            sourceEventId: "rk-1",
          },
          400,
        );
        // 关闭后普通讨论桥继续消费群消息（room_inbox 仍被处理）。
        const inboxInput = {
          tenantKey,
          chatId: CHAT,
          text: "状态",
          senderId: "dev",
          messageId: randomUUID(),
          eventId: randomUUID(),
          createdAtMs: Date.now(),
        };
        await queue.enqueue(inboxInput);
        await tick();
        await tick();
        const inboxRow = await one(
          "SELECT state FROM room_inbox WHERE tenant=$1 AND chat_id=$2 AND message_id=$3",
          tenant,
          CHAT,
          inboxInput.messageId,
        );
        assert.equal(inboxRow.state, "done", "关同步后普通讨论桥继续工作");
        const rkRowsOff = await outboxRows(RK);
        assert.equal(rkRowsOff.length, 1);
        assert.equal(rkRowsOff[0].state, "pending", "关闭时汇报消费者暂停");
        assert.equal(rkRowsOff[0].attempts, 0);
        assert.equal(reportMessages("RK ").length, 0);
        assert.equal(
          (
            await one(
              "SELECT state,revision FROM room WHERE tenant=$1 AND id=$2",
              tenant,
              roomId,
            )
          ).state,
          "active",
        );
        assert.deepEqual(
          await sql(
            "SELECT id,state FROM room_request WHERE tenant=$1 AND room=$2 ORDER BY id",
            tenant,
            roomId,
          ),
          roomRequestBefore,
          "room_request 未被本模块取消",
        );
        assert.deepEqual(
          await sql(
            "SELECT id,state FROM room_job WHERE tenant=$1 AND room=$2 ORDER BY id",
            tenant,
            roomId,
          ),
          roomJobBefore,
          "room_job 未被本模块取消",
        );
      });
      // 重新开启：原 pending 行仍按原 uuid 处理，不重复行。
      await tick();
      const rkRows = await outboxRows(RK);
      assert.equal(rkRows.length, 1, "重开不重复行");
      assert.equal(rkRows[0].uuid, rkUuid);
      assert.equal(rkRows[0].state, "delivered");
      assert.equal(reportMessages("RK ").length, 1);
      assert.equal(reportMessages("RK ")[0].uuid, rkUuid);
      console.log("关同步后继续工作、重开按原 uuid 处理通过");

      // ---------- 19. aux 房间：成员名单变更与显式 pause 取消 pending ----------
      const RAUX = await createReport({
        room: auxRoom,
        mode: "live",
        trigger: "on_progress",
      });
      const raux = await submit(
        devDevice,
        RAUX,
        {
          sourceEventId: "aux-1",
          occurredAt: t0,
          summary: { heading: "AUX 成员变更进度" },
        },
        200,
        auxRoom,
      );
      assert.equal(raux.code, "ok");
      chatRosters[CHAT_AUX] = ["dev", "qa", "ops"];
      await tick();
      const rauxRows = await outboxRows(RAUX);
      assert.equal(rauxRows[0].state, "cancelled");
      assert.equal(rauxRows[0].attempts, 0);
      assert.equal(rauxRows[0].needs_check, false);
      assert.equal(reportMessages("AUX ").length, 0);
      assert.equal(await snapshotViaTx(RAUX), undefined);
      const auxState = await one(
        "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        auxRoom,
      );
      assert.deepEqual(auxState, { state: "paused", reopen_required: true });
      chatRosters[CHAT_AUX] = ["dev", "qa"];
      // 显式 pause：stopChat 取消未尝试的 pending 汇报行。
      const RPAUSE = await createReport({
        room: pauseRoomId,
        mode: "live",
        trigger: "on_progress",
      });
      const rpause = await submit(
        devDevice,
        RPAUSE,
        {
          sourceEventId: "pause-1",
          occurredAt: t0,
          summary: { heading: "PAUSE 进度" },
        },
        200,
        pauseRoomId,
      );
      assert.equal(rpause.code, "ok");
      await touchDirectory();
      await bridgeQueue.stopChat(CHAT_PAUSE);
      const rpauseRows = await outboxRows(RPAUSE);
      assert.equal(rpauseRows[0].state, "cancelled");
      assert.equal(rpauseRows[0].attempts, 0);
      await tick();
      assert.equal(reportMessages("PAUSE ").length, 0);
      assert.equal(await snapshotViaTx(RPAUSE), undefined);
      const pauseState = await one(
        "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        pauseRoomId,
      );
      assert.deepEqual(pauseState, { state: "paused", reopen_required: true });
      console.log("成员名单变更与显式 pause 取消 pending 汇报行通过");

      // ---------- 20. 隐私、边界与日志（RQ / RQ2） ----------
      const RQ = await createReport({ mode: "live", trigger: "on_progress" });
      for (const [key, value] of [
        ["draft", "私稿正文不得接收"],
        ["tid", "thread-private"],
        ["answerText", "自由正文"],
        ["threadId", "t-1"],
        ["workRef", "work:private"],
      ] as const) {
        const res = await postRpc(devDevice, {
          ...submitPayload(RQ, {
            sourceEventId: "rq-" + key,
            summary: { heading: "RQ 越界提交" },
          }),
          [key]: value,
        });
        assert.equal(res.statusCode, 400, key + " 须 400: " + res.body);
      }
      // summary 内未知键也被拒。
      const summaryUnknown = await postRpc(devDevice, {
        ...submitPayload(RQ, { sourceEventId: "rq-summary" }),
        summary: { heading: "RQ 越界提交", draft: "私稿" },
      });
      assert.equal(summaryUnknown.statusCode, 400);
      assert.equal((await outboxRows(RQ)).length, 0, "被拒提交零落库");
      assert.equal((await publicRows(RQ)).length, 0);
      // 服务端从不接收草稿正文：所有 outbox/public 行不含被拒私稿文本。
      assert.equal(
        (
          await one(
            "SELECT count(*)::int AS n FROM room_report_outbox WHERE tenant=$1 AND (text LIKE '%私稿%' OR summary::text LIKE '%私稿%')",
            tenant,
          )
        ).n,
        0,
      );
      // 日志不打印摘要正文。
      const RQ2 = await createReport({ mode: "live", trigger: "on_progress" });
      const rq2 = await submit(devDevice, RQ2, {
        sourceEventId: "rq2-1",
        occurredAt: t0,
        summary: {
          heading: "机密虚构标题不入日志",
          bullets: ["机密要点不入日志"],
        },
      });
      assert.equal(rq2.code, "ok");
      failure = "offline";
      const logs: string[] = [];
      const originalWarn = console.warn;
      const originalError = console.error;
      console.warn = (...args: unknown[]) =>
        logs.push(args.map((a) => String(a)).join(" "));
      console.error = (...args: unknown[]) =>
        logs.push(args.map((a) => String(a)).join(" "));
      try {
        await tick();
      } finally {
        console.warn = originalWarn;
        console.error = originalError;
      }
      failure = "";
      const joined = logs.join("\n");
      assert(
        !joined.includes("机密虚构标题不入日志") &&
          !joined.includes("机密要点不入日志"),
        "日志不得打印摘要正文: " + joined,
      );
      await sql(
        "UPDATE room_report_outbox SET retry_at=NULL WHERE tenant=$1 AND report=$2",
        tenant,
        RQ2,
      );
      await tick();
      assert.equal((await outboxRows(RQ2))[0].state, "delivered");
      console.log("隐私边界：未知键 400、零落库、日志不含摘要正文通过");

      // ---------- 21. 全局不变量 + 主房间末段（已尝试行在 pause 下转 uncertain） ----------
      // 已确认快照行数 == 有已确认送达行的 (report, audience) 组；无占位或假历史。
      const deliveredGroups = (
        await sql(
          "SELECT DISTINCT report, audience FROM room_report_outbox WHERE tenant=$1 AND state='delivered'",
          tenant,
        )
      )
        .map(
          (row: { report: string; audience: string }) =>
            row.report + "/" + row.audience,
        )
        .sort();
      const publicGroups = (
        await sql(
          "SELECT report, audience FROM room_report_public WHERE tenant=$1",
          tenant,
        )
      )
        .map(
          (row: { report: string; audience: string }) =>
            row.report + "/" + row.audience,
        )
        .sort();
      assert.deepEqual(publicGroups, deliveredGroups);
      // 主房间最后一个场景：已尝试行在 pause 下不得虚报为取消，必须 uncertain+needs_check。
      const RZ = await createReport({ mode: "live", trigger: "on_progress" });
      const rz1 = await submit(devDevice, RZ, {
        sourceEventId: "rz-1",
        occurredAt: t0,
        summary: { heading: "RZ 尝试后暂停" },
      });
      assert.equal(rz1.code, "ok");
      const rzRow = (await outboxRows(RZ))[0];
      await touchDirectory();
      const rzClaim = await bridgeQueue.reportTransition(
        CHAT,
        { id: rzRow.id, room: roomId },
        chatRosters[CHAT],
        "claim",
      );
      assert.ok(rzClaim);
      assert.equal(rzClaim.attempts, 1);
      await touchDirectory();
      await bridgeQueue.stopChat(CHAT);
      const rzRows = await outboxRows(RZ);
      assert.equal(rzRows[0].state, "uncertain", "已尝试行不得虚报未发");
      assert.equal(rzRows[0].needs_check, true);
      assert.equal(rzRows[0].remote_id, null);
      await tick();
      assert.equal(reportMessages("RZ ").length, 0);
      assert.equal(await snapshotViaTx(RZ), undefined);
      console.log("全局快照不变量与已尝试行隔离通过");
    } finally {
      await bridge.stop();
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
console.log("C02 汇报投递与回执（room-report-delivery）全部通过");
