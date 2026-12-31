import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client, type PoolClient } from "pg";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { roomBridge } from "../apps/worker/room-bridge.ts";
import type { RoomOptions } from "../packages/adapters/room-feishu.ts";
import { collabSchedulingEnabled } from "../packages/db/room.ts";
import { defaultTopicId, topicsEnabled } from "../packages/db/room-topics.ts";
import { actInvitationTx } from "../packages/db/room-invitations.ts";
import {
  GROUP_ENTRY_PRIVATE_TEXT,
  GROUP_ENTRY_QUESTION,
  entryReply,
  entryTurns,
  entryRequestId,
  groupEntryPrompts,
  parseGroupEntry,
} from "../packages/db/room-entry.ts";
import { parseIntent } from "../packages/domain/room-intent.ts";
import { parseRoom } from "../packages/domain/room.ts";

// B08 (#157) 已有飞书群「一起看看」入口：隔离集群、虚构成员/材料。
// 覆盖：语法正反 fixture、开关默认关闭、空库与旧库迁移、已有群提案与固定回执、
// 未准入/无提及/机器人回声静默、引用可读与不可读（draft 续填）、重名与缺目标、
// 确认建唯一房间与确定性 requestId 幂等、无私有能力降级与有私有能力的同 uuid
// 重试、成员变化/机器人移除/群不可用停发、两人独立各答一次后停止、邀请过期
// 不代答、隐私扫描与零模型调用。

const fixture = JSON.parse(
  readFileSync("tests/fixtures/room-feishu-invite.json", "utf8"),
);

// ---------- 0. 纯函数、语法正反与提示词表 ----------
assert.equal(fixture.version, 1);
assert.equal(
  fixture.syntax.none.filter(
    (text: string) => parseGroupEntry(text).kind !== "none",
  ).length,
  0,
  "反例应全部不命中",
);
for (const text of [...fixture.syntax.confirm, ...fixture.syntax.cancel]) {
  const kind = parseGroupEntry(text).kind;
  assert(
    kind === "confirm" || kind === "cancel",
    "确认/取消命中: " + text + " → " + kind,
  );
}
for (const text of fixture.syntax.confirm)
  assert.equal(parseGroupEntry(text).kind, "confirm", text);
for (const text of fixture.syntax.cancel)
  assert.equal(parseGroupEntry(text).kind, "cancel", text);
for (const text of fixture.syntax.progress)
  assert.equal(parseGroupEntry(text).kind, "progress", text);
for (const item of fixture.syntax.propose) {
  const parsed = parseGroupEntry(item.text);
  assert.equal(parsed.kind, "propose", item.text);
  assert.equal(
    parsed.kind === "propose" ? parsed.instruction : "",
    item.instruction,
    "instruction 去掉入口前缀并保留换行: " + item.text,
  );
}
// 旧命令永远优先：parseRoom 不是 help 时入口必然 none
for (const text of ["A 问题", "讨论 给虚构活动起名", "开房", "暂停", "状态"])
  assert.notEqual(parseRoom(text).kind, "help", text);
// 均为同步纯函数
assert.equal(typeof parseGroupEntry("一起看看 确认"), "object");
assert.equal(
  parseIntent({
    source: "member_mention",
    actor: { uid: "dev", verified: true, authorized: true },
    utterance: "材料：虚构",
  }) instanceof Promise,
  false,
);
// 提示词表覆盖全部 IntentMissingItem；fixture 锁定关键固定文案
const missingItems = [
  "ambiguous_name",
  "unauthorized_target",
  "missing_target",
  "invalid_target_count",
  "ambiguous_mode",
  "rounds_exceeded",
  "paste_material",
  "empty_question",
  "ambiguous_topic",
  "empty_text",
  "text_too_long",
  "question_too_long",
  "invalid_question",
  "material_too_long",
  "material_invalid",
] as const;
assert.deepEqual(
  Object.keys(groupEntryPrompts).sort(),
  [...missingItems].sort(),
  "提示词表覆盖所有缺项",
);
for (const [item, text] of Object.entries(fixture.prompts))
  assert.equal(
    groupEntryPrompts[item as keyof typeof groupEntryPrompts],
    text,
    "固定文案: " + item,
  );
// ParseIntent 正反例（B07 行为固化在 fixture）
const candidates = fixture.members.map(
  (member: { uid: string; name: string }) => ({
    uid: member.uid,
    name: member.name,
    authorized: true,
  }),
);
const intentOf = (
  utterance: string,
  selection?: { messageId: string; readable: boolean },
) =>
  parseIntent({
    source: "member_mention",
    actor: { uid: "dev", verified: true, authorized: true },
    utterance,
    ...(selection ? { selection } : {}),
    candidates,
  });
for (const item of fixture.intents.valid) {
  const intent = intentOf(item.instruction);
  if (item.expect === "materials_only")
    assert.equal(intent.kind, "materials_only", item.label);
  else if (item.expect === "discuss:independent:2") {
    assert.equal(intent.kind, "request", item.label);
    assert(
      intent.kind === "request" &&
        intent.request.type === "discuss" &&
        intent.request.mode === "independent" &&
        intent.request.targets.length === 2,
      item.label,
    );
  } else assert.fail("未知期望 " + item.expect);
}
for (const item of fixture.intents.invalid) {
  const selection =
    item.selection === "unreadable"
      ? { messageId: "om_fixture_unreadable", readable: false }
      : undefined;
  const intent = intentOf(item.instruction, selection);
  const [kind, detail] = String(item.expect).split(":");
  assert.equal(intent.kind, kind, item.label);
  if (kind === "missing") {
    assert(
      intent.kind === "missing" &&
        intent.items.includes(detail as (typeof missingItems)[number]),
      item.label + " 缺项 " + detail,
    );
  } else if (detail === "legacy_command") {
    assert(
      intent.kind === "none" && intent.reason === "legacy_command",
      item.label,
    );
  }
}
// 确定性 requestId
assert.equal(entryRequestId("om_abc-1"), "ge_om_abc-1");
assert(entryRequestId("x".repeat(200)).length <= 128);
assert(/^[A-Za-z0-9_-]{1,128}$/.test(entryRequestId("om_" + "长".repeat(5))));
assert.equal(entryRequestId("m".repeat(200)), entryRequestId("m".repeat(200)));
// 开关：与 topicsEnabled 同一交集，无新增环境变量
assert.equal(
  collabSchedulingEnabled({
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
  }),
  topicsEnabled({ WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true" }),
);
assert.equal(collabSchedulingEnabled({ WB_ROOM_ENABLED: "true" }), false);
assert.equal(
  collabSchedulingEnabled({ WB_ROOM_COLLAB_V1: "true" }),
  false,
  "默认关闭",
);
// 固定文本最小且无私有内容
for (const text of [GROUP_ENTRY_PRIVATE_TEXT, GROUP_ENTRY_QUESTION])
  for (const word of ["http", "/rooms/", "token", "inviteId"])
    assert(!text.includes(word), "固定文本不得含 " + word);
console.log("入口语法、提示词与开关通过");

// ---------- 1. 数据库 ----------
const pg = await cluster("test-feishu-invite-" + randomUUID());
try {
  // ---- 1a. 旧库升级与空库/幂等 ----
  const legacyUrl = await pg.database("wb_entry_legacy");
  const legacy = new Client({ connectionString: legacyUrl });
  await legacy.connect();
  const legacyBase = [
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
  ];
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of legacyBase)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const before = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name='room_entry'",
    );
    assert.equal(before.rowCount, 0, "旧库不应已有 room_entry");
    await legacy.query("INSERT INTO workspace(tenant) VALUES('fixture')");
    await legacy.query(
      `INSERT INTO room(tenant,id,chat_id,owner,members_snapshot)
       VALUES('fixture','legacy-room','legacy-chat','dev','["dev","qa"]')`,
    );
    await legacy.query(
      `INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from)
       VALUES('fixture','legacy-room','dev',1,'A','host',1),
             ('fixture','legacy-room','qa',1,'B','member',1)`,
    );
    const columnsBefore = (
      await legacy.query(
        `SELECT table_name,column_name,data_type FROM information_schema.columns
         WHERE table_schema='public' AND table_name IN ('room','room_member','room_invitation','room_inbox','room_outbox')
         ORDER BY table_name,ordinal_position`,
      )
    ).rows;
    const countsBefore = (
      await legacy.query(
        `SELECT (SELECT count(*) FROM room)::int AS room,
                (SELECT count(*) FROM room_member)::int AS member,
                (SELECT count(*) FROM room_invitation)::int AS invitation,
                (SELECT count(*) FROM room_inbox)::int AS inbox,
                (SELECT count(*) FROM room_outbox)::int AS outbox`,
      )
    ).rows[0];
    // 新迁移在旧库上可重复执行
    for (let i = 0; i < 2; i++)
      await legacy.query(
        readFileSync("migrations/room_group_entry.sql", "utf8"),
      );
    const created = await legacy.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema='public' AND table_name IN ('room_entry','room_entry_outbox') ORDER BY 1`,
    );
    assert.deepEqual(
      created.rows.map((row) => row.table_name),
      ["room_entry", "room_entry_outbox"],
    );
    // 全量迁移两遍（旧库升级 + 重复执行幂等）
    await legacy.end();
    const legacyStore = new Store(legacyUrl, "fixture");
    await legacyStore.migrate();
    await legacyStore.migrate();
    const columnsAfter = (
      await legacyStore.pool.query(
        `SELECT table_name,column_name,data_type FROM information_schema.columns
         WHERE table_schema='public' AND table_name IN ('room','room_member','room_invitation','room_inbox','room_outbox')
         ORDER BY table_name,ordinal_position`,
      )
    ).rows;
    assert.deepEqual(columnsAfter, columnsBefore, "既有表结构不变");
    const countsAfter = (
      await legacyStore.pool.query(
        `SELECT (SELECT count(*) FROM room)::int AS room,
                (SELECT count(*) FROM room_member)::int AS member,
                (SELECT count(*) FROM room_invitation)::int AS invitation,
                (SELECT count(*) FROM room_inbox)::int AS inbox,
                (SELECT count(*) FROM room_outbox)::int AS outbox,
                (SELECT count(*) FROM room_entry)::int AS entry,
                (SELECT count(*) FROM room_entry_outbox)::int AS entry_outbox`,
      )
    ).rows[0];
    assert.deepEqual(
      {
        room: countsAfter.room,
        member: countsAfter.member,
        invitation: countsAfter.invitation,
        inbox: countsAfter.inbox,
        outbox: countsAfter.outbox,
      },
      countsBefore,
      "既有表行数不变",
    );
    assert.equal(countsAfter.entry, 0, "迁移不回填伪造历史");
    assert.equal(countsAfter.entry_outbox, 0);
    await legacyStore.close();
  } catch (error) {
    await legacy.end().catch(() => {});
    throw error;
  }
  console.log("旧库升级与迁移幂等通过");

  // ---- 1b. 主流程（空库迁移 + 桥接） ----
  const db = new Store(await pg.database("wb_room_test"), "fixture");
  try {
    await db.migrate();
    const empty = await db.pool.query(
      "SELECT count(*)::int AS n FROM room_entry",
    );
    assert.equal(empty.rows[0].n, 0);
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const sql = async (query: string, params?: unknown[]) =>
      (await db.pool.query(query, params)).rows as Record<string, any>[];
    const one = async (query: string, params?: unknown[]) =>
      (await sql(query, params))[0];
    const count = async (query: string, params?: unknown[]) =>
      Number((await one(query, params)).n);
    const withTx = async <T>(work: (tx: PoolClient) => Promise<T>) => {
      const client = await db.pool.connect();
      try {
        await client.query("BEGIN");
        const value = await work(client);
        await client.query("COMMIT");
        return value;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    };
    // 零模型/零外部调用：除注入 fake 外全局 fetch 必须保持 0
    let fetchCalls = 0;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (...args: unknown[]) => {
      fetchCalls++;
      return (realFetch as (...items: unknown[]) => Promise<Response>)(...args);
    }) as typeof fetch;
    // 日志只留类别与计数
    const logs: string[] = [];
    const realInfo = console.info,
      realWarn = console.warn;
    console.info = (...args: unknown[]) => {
      logs.push(args.map((item) => String(item)).join(" "));
    };
    console.warn = (...args: unknown[]) => {
      logs.push(args.map((item) => String(item)).join(" "));
    };

    const env = {
      FEISHU_APP_ID: "cli_1111111111111111",
      FEISHU_APP_SECRET: "fake",
      FEISHU_ID_FIELD: "user_id",
      WB_ROOM_TENANT_KEY: "test",
      WB_ROOM_CHAT_IDS: "oc_test,oc_two,oc_three,oc_four",
      WB_ROOM_BOT_OPEN_ID: "ou_bot",
      WB_ROOM_ENABLED: "true",
      WB_ROOM_EXCLUSIVE: "true",
    };
    const chats = ["oc_test", "oc_two", "oc_three", "oc_four"];
    const membersByChat: Record<string, string[]> = {
      oc_test: ["dev", "qa"],
      oc_two: ["dev", "qa"],
      oc_three: ["dev", "qa"],
      oc_four: ["dev", "qa"],
    };
    const inChatByChat: Record<string, boolean> = {};
    let inChatFailure = "";
    let groupFailure = "";
    let directMode: "ok" | "denied" | "offline" = "ok";
    let dispatcher!: EventDispatcher;
    type Wire = {
      direction: "group" | "direct";
      uid: string;
      uuid: string;
      text: string;
      delivered: boolean;
    };
    const wire: Wire[] = [];
    const ok = (data: object) => Response.json({ code: 0, data });
    const options: RoomOptions = {
      env,
      makeWS(params) {
        return {
          async start({ eventDispatcher }) {
            dispatcher = eventDispatcher;
            params.onReady?.();
          },
          close() {},
        };
      },
      async call(path, body) {
        const chat = /\/chats\/(oc_[\w-]+)\//.exec(path)?.[1];
        if (path.includes("/members/is_in_chat")) {
          if (inChatFailure === "unavailable")
            return new Response(null, { status: 503 });
          if (inChatFailure === "denied")
            return Response.json({ code: 230002, msg: "denied" });
          return ok({ is_in_chat: inChatByChat[chat!] ?? true });
        }
        if (!body)
          return ok({
            items: (membersByChat[chat!] ?? []).map((member_id) => ({
              member_id,
              member_id_type: "user_id",
            })),
            has_more: false,
          });
        const { uuid, receive_id, content } = body as Record<string, string>;
        const text = JSON.parse(content).text as string;
        const direct = path.includes("receive_id_type=chat_id")
          ? false
          : path.includes("receive_id_type=");
        assert(direct !== undefined, "只允许群/私聊两种发送端点");
        if (path.includes("receive_id_type=chat_id")) {
          const entry: Wire = {
            direction: "group",
            uid: receive_id,
            uuid,
            text,
            delivered: false,
          };
          wire.push(entry);
          if (groupFailure === "429")
            return new Response(null, {
              status: 429,
              headers: { "Retry-After": "12" },
            });
          if (groupFailure === "offline") throw Error("offline");
          entry.delivered = true;
          return ok({ message_id: "receipt-" + wire.length });
        }
        const entry: Wire = {
          direction: "direct",
          uid: receive_id,
          uuid,
          text,
          delivered: false,
        };
        wire.push(entry);
        if (directMode === "denied")
          return Response.json({ code: 230002, msg: "denied" });
        if (directMode === "offline") throw Error("offline");
        entry.delivered = true;
        return ok({ message_id: "direct-" + wire.length });
      },
    };
    const groupSends = () => wire.filter((item) => item.direction === "group");
    // Feishu 适配器发送前把 @ < > & 转成全角；断言展示内容时还原成原文。
    const decodeWire = (text: string) =>
      text
        .replaceAll("＠", "@")
        .replaceAll("＜", "<")
        .replaceAll("＞", ">")
        .replaceAll("＆", "&");
    const groupTexts = () =>
      wire
        .filter((item) => item.direction === "group" && item.delivered)
        .map((item) => decodeWire(item.text));
    const directSends = () =>
      wire.filter((item) => item.direction === "direct");

    type EmitOptions = {
      uid?: string;
      id?: string;
      chat?: string;
      time?: number;
      parent?: string;
      raw?: string;
      mentions?: { key: string; id?: { open_id?: string } }[];
      senderType?: string;
      openId?: string;
      chatType?: string;
    };
    const emit = (text: string, o: EmitOptions = {}) => {
      const uid = o.uid ?? "dev";
      const message: Record<string, unknown> = {
        chat_type: o.chatType ?? "group",
        chat_id: o.chat ?? "oc_test",
        message_type: "text",
        message_id: o.id ?? randomUUID(),
        create_time: String(o.time ?? Date.now()),
        content: JSON.stringify({ text: o.raw ?? "@_user_1 " + text }),
        mentions: o.mentions ?? [
          { key: "@_user_1", id: { open_id: "ou_bot" } },
        ],
      };
      if (o.parent) message.parent_id = o.parent;
      return dispatcher.invoke(
        {
          schema: "2.0",
          header: {
            event_type: "im.message.receive_v1",
            app_id: env.FEISHU_APP_ID,
            tenant_key: "test",
            event_id: randomUUID(),
          },
          event: {
            sender: {
              sender_type: o.senderType ?? "user",
              sender_id: {
                user_id: uid,
                ...(o.openId ? { open_id: o.openId } : {}),
              },
            },
            message,
          },
        },
        { needCheck: false },
      );
    };
    // 交接开关：collab 交集打开；不含任何新环境变量
    process.env.WB_ROOM_COLLAB_V1 = "true";
    process.env.WB_ROOM_ENABLED = "true";
    process.env.WB_ROOM_CHAT_IDS = env.WB_ROOM_CHAT_IDS;
    delete process.env.WB_ROOM_AGENTS_V2;
    assert.equal(collabSchedulingEnabled(), true);
    const bridge = roomBridge(db, "https://example.test", "feishu", options)!;
    assert(bridge);
    const flush = async (rounds = 5) => {
      for (let i = 0; i < rounds; i++) await bridge.tick();
    };
    const send = async (text: string, o: EmitOptions = {}) => {
      await emit(text, o);
      await flush(5);
    };
    try {
      await flush(2);
      // ---------- C. 模拟已有群：提案只展示、不派发 ----------
      const materialA = "虚构活动方案A：预算一万，目标新增一百人。";
      await send("一起看看 材料：" + materialA);
      assert.equal(groupTexts().length, 1, "只发 1 条群回执");
      const proposalText = groupTexts()[0];
      for (const word of fixture.texts.propose_contains)
        assert(proposalText.includes(word), "提案回执应含 " + word);
      assert(proposalText.includes(materialA), "展示将共享的材料预览");
      const turns = entryTurns({
        mode: "independent",
        rounds: 1,
        targets: ["dev", "qa"],
      });
      assert.equal(turns, 2);
      assert(
        proposalText.includes(`回答次数：${turns} 次`),
        "回答次数由 expectedTurns 计算",
      );
      assert.equal(
        await count("SELECT count(*)::int n FROM room"),
        0,
        "确认前不建房间",
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_request"), 0);
      assert.equal(
        await count("SELECT count(*)::int n FROM room_invitation"),
        0,
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_job"), 0);
      const openEntryRow = await one(
        "SELECT * FROM room_entry WHERE chat_id='oc_test'",
      );
      assert.deepEqual(
        {
          state: openEntryRow.state,
          mode: openEntryRow.mode,
          rounds: openEntryRow.rounds,
          question: openEntryRow.question,
          material: openEntryRow.material,
          targets: openEntryRow.targets,
          proposer: openEntryRow.proposer_uid,
        },
        {
          state: "proposed",
          mode: "independent",
          rounds: 1,
          question: GROUP_ENTRY_QUESTION,
          material: materialA,
          targets: ["dev", "qa"],
          proposer: "dev",
        },
      );
      assert.equal(fetchCalls, 0, "提案零模型/零外部调用");

      // ---------- D. 未准入群：继续静默 ----------
      const inboxBefore = await count("SELECT count(*)::int n FROM room_inbox");
      const wireBefore = wire.length;
      await emit("一起看看 材料：未准入群材料", { chat: "oc_other" });
      await flush(2);
      assert.equal(
        await count("SELECT count(*)::int n FROM room_inbox"),
        inboxBefore,
      );
      assert.equal(wire.length, wireBefore, "未准入群零外发");

      // ---------- E. 无提及 / 只提他人 / 机器人回声 / 单聊 / 空正文 ----------
      await emit("一起看看 材料：无提及", { mentions: [] });
      await emit("", {
        raw: "@_user_2 一起看看 材料：只提他人",
        mentions: [{ key: "@_user_2", id: { open_id: "ou_other" } }],
      });
      await emit("一起看看 材料：手打提及", {
        mentions: [],
        raw: "@星环 一起看看 材料：手打提及",
      });
      await emit("一起看看 材料：机器人回声", { senderType: "app" });
      await emit("一起看看 材料：机器人openid", {
        uid: "dev",
        openId: "ou_bot",
      });
      await emit("一起看看 材料：单聊", { chatType: "p2p" });
      await emit("", { raw: "@_user_1   " });
      await flush(2);
      assert.equal(
        await count("SELECT count(*)::int n FROM room_inbox"),
        inboxBefore,
      );
      assert.equal(wire.length, wireBefore, "过滤后零外发");

      // ---------- G. 重名与不在群成员：固定提示、不提案 ----------
      // 他人已有未决提案：只提示由发起人确认或取消
      await send("一起看看 材料：第二位成员的材料", { uid: "qa" });
      assert(
        groupTexts().at(-1)!.includes("本群已有待确认的发起"),
        "他人未决提案固定提示",
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_entry"), 1);
      // 相同内容重放（不同 messageId）：不重复写提案、不重复回执
      const textsBeforeReplay = groupTexts().length;
      await send("一起看看 材料：" + materialA, { uid: "dev" });
      assert.equal(await count("SELECT count(*)::int n FROM room_entry"), 1);
      assert.equal(groupTexts().length, textsBeforeReplay, "重放不重复回执");
      // 重名消歧（B07）：两位成员同名「陈屿」
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{name}','\"陈屿\"') WHERE tenant='fixture' AND kind='people' AND id='qa'",
      );
      await send("一起看看 陈屿 各自看看\n材料：虚构重名材料", { uid: "dev" });
      assert(
        groupTexts().at(-1)!.includes(groupEntryPrompts.ambiguous_name),
        "重名固定消歧提示",
      );
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{name}','\"林澄\"') WHERE tenant='fixture' AND kind='people' AND id='qa'",
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_entry"), 1);
      // 点名一位在群 + 一位不在群：固定缺目标提示
      await send("一起看看 各答一次：陈屿、无名\n材料：虚构缺目标材料", {
        uid: "dev",
      });
      assert(
        groupTexts().at(-1)!.includes(groupEntryPrompts.missing_target),
        "缺目标固定提示",
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_entry"), 1);

      // ---------- 取消与无待确认 ----------
      await send("一起看看 取消", { uid: "qa" });
      assert(groupTexts().at(-1)!.includes("没有待确认的发起"));
      await send("一起看看 取消", { uid: "dev" });
      assert(groupTexts().at(-1)!.includes("已取消本次发起"));
      assert.equal(
        (await one("SELECT state FROM room_entry WHERE chat_id='oc_test'"))
          .state,
        "cancelled",
      );
      await send("一起看看 确认", { uid: "dev" });
      assert(groupTexts().at(-1)!.includes("没有待确认的发起"));

      // ---------- F1. 引用不可读：保持问题并留 draft ----------
      const draftQuestion = "陈屿、林澄 各自看看 这条";
      await send("一起看看 " + draftQuestion, {
        parent: "om_missing_public",
        id: "fid1",
      });
      assert(
        groupTexts()
          .at(-1)!
          .includes("无法核验你引用的来源，请把原文粘贴成本条"),
        "不可读引用固定提示",
      );
      const draft = await one(
        "SELECT * FROM room_entry WHERE chat_id='oc_test' AND message_id='fid1'",
      );
      assert.equal(draft.state, "draft", "保持问题为草稿");
      assert.equal(draft.question, draftQuestion, "保留原问题");
      assert.equal(draft.parts, undefined);
      assert.equal(draft.material, null);
      assert.deepEqual(draft.targets, ["dev", "qa"]);
      assert.equal(draft.mode, "independent");
      assert.equal(await count("SELECT count(*)::int n FROM room"), 0);
      // 同 proposer 下一条只含粘贴材料：续填 material 并转入 proposed
      const materialB = "虚构活动方案B：预算两万，分两期执行。";
      await send("一起看看 材料：" + materialB, { id: "fid2" });
      const resumed = await one(
        "SELECT * FROM room_entry WHERE chat_id='oc_test' AND message_id='fid2'",
      );
      assert.equal(resumed.state, "proposed");
      assert.equal(resumed.question, draftQuestion, "问题保持原问题");
      assert.equal(resumed.material, materialB);
      assert.deepEqual(resumed.targets, ["dev", "qa"]);
      assert.equal(
        (
          await one(
            "SELECT state FROM room_entry WHERE chat_id='oc_test' AND message_id='fid1'",
          )
        ).state,
        "cancelled",
        "旧草稿被新提案替换",
      );
      assert(
        groupTexts()
          .at(-1)!
          .includes("将共享的材料：" + materialB),
      );

      // ---------- H. 确认 → 唯一房间 + 邀请 + 固定回执 + 幂等 ----------
      const confirmId = "cid-confirm-1";
      const proposalFid = await one(
        "SELECT * FROM room_entry WHERE chat_id='oc_test' AND message_id='fid2'",
      );
      // 让 1b 后续断言 request_id 确定：确认消息的确定性 requestId
      await emit("一起看看 确认", { id: confirmId });
      const draftFlush = flush(6);
      await draftFlush;
      // 重放同一 messageId：入站去重，无第二条回执/第二间房/第二次邀请
      const textsAfterConfirm = groupTexts().length;
      const confirmRow = await one(
        "SELECT * FROM room_entry_outbox WHERE chat_id='oc_test' AND inbound_message_id=$1 AND kind='confirm'",
        [confirmId],
      );
      assert.equal(confirmRow.state, "delivered");
      await emit("一起看看 确认", { id: confirmId });
      await flush(3);
      assert.equal(
        groupTexts().length,
        textsAfterConfirm,
        "重放同一 messageId 无新回执",
      );
      const roomRow = await one("SELECT * FROM room WHERE tenant='fixture'");
      assert(roomRow, "恰 1 间房间");
      assert.equal(await count("SELECT count(*)::int n FROM room"), 1);
      assert.equal(await count("SELECT count(*)::int n FROM room_job"), 0);
      assert.equal(roomRow.owner, "dev");
      assert.equal(roomRow.state, "active");
      assert.deepEqual(roomRow.members_snapshot, ["dev", "qa"]);
      const members = await sql(
        "SELECT uid,slot,role,invited,visible_from,epoch FROM room_member WHERE room=$1 ORDER BY uid",
        [roomRow.id],
      );
      assert.deepEqual(members, [
        {
          uid: "dev",
          slot: "A",
          role: "host",
          invited: false,
          visible_from: 1,
          epoch: 1,
        },
        {
          uid: "qa",
          slot: "B",
          role: "member",
          invited: false,
          visible_from: 1,
          epoch: 1,
        },
      ]);
      const topicId = defaultTopicId("fixture", roomRow.id);
      const topicRow = await one(
        "SELECT * FROM room_topic WHERE room=$1 AND id=$2",
        [roomRow.id, topicId],
      );
      assert.equal(topicRow.title, "默认话题");
      assert.equal(topicRow.state, "active");
      const request = await one("SELECT * FROM room_request WHERE room=$1", [
        roomRow.id,
      ]);
      assert.equal(request.mode, "independent");
      assert.equal(request.rounds, 1);
      assert.equal(request.total_turns, 2);
      assert.equal(request.state, "active");
      assert.equal(request.requester_uid, "dev");
      assert.equal(request.request_id, "ge_" + proposalFid.request_id.slice(3));
      assert.equal(request.request_id, entryRequestId("fid2"));
      assert.equal(request.snapshot.question, draftQuestion);
      assert.equal(request.snapshot.material.text, materialB);
      assert.deepEqual(request.snapshot.targets, [
        { uid: "dev" },
        { uid: "qa" },
      ]);
      const invitations = await sql(
        "SELECT id::text,owner_uid,state,public_seq,material_seq FROM room_invitation WHERE room=$1 ORDER BY owner_uid",
        [roomRow.id],
      );
      assert.equal(invitations.length, 2);
      for (const invitation of invitations) {
        assert.equal(invitation.state, "pending");
        assert(invitation.public_seq !== null, "public_seq 已回填");
        assert.equal(invitation.material_seq, null);
      }
      assert.deepEqual(
        invitations.map((item) => item.owner_uid),
        ["dev", "qa"],
      );
      const confirmed = await one(
        "SELECT state,room_id,request_id FROM room_entry WHERE chat_id='oc_test' AND message_id='fid2'",
      );
      assert.equal(confirmed.state, "confirmed");
      assert.equal(confirmed.room_id, roomRow.id);
      assert.equal(confirmed.request_id, "ge_fid2");
      const confirmText = groupTexts().find((text) =>
        text.includes("已在本群发起协作"),
      )!;
      for (const word of fixture.texts.confirm_contains)
        assert(confirmText.includes(word), "确认回执应含 " + word);
      for (const word of fixture.texts.forbidden_in_group)
        assert(!confirmText.includes(word), "确认回执不得含 " + word);
      for (const invitation of invitations) {
        assert(!confirmText.includes(invitation.id), "回执不含 inviteId");
      }
      assert(!confirmText.includes(roomRow.id), "回执不含完整 roomId");
      // 不同 messageId 再确认：固定「没有待确认的发起」
      await send("一起看看 确认", { uid: "dev" });
      assert(groupTexts().at(-1)!.includes("没有待确认的发起"));
      assert.equal(
        await count("SELECT count(*)::int n FROM room_invitation"),
        2,
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_request"), 1);

      // ---------- L. 两人独立各答一次后停止 ----------
      const inviteOf = async (uid: string) =>
        (
          await one(
            "SELECT id::text AS id FROM room_invitation WHERE room=$1 AND owner_uid=$2",
            [roomRow.id, uid],
          )
        ).id as string;
      const replyAs = async (uid: string, text: string, requestId: string) => {
        const revision = Number(
          (await one("SELECT revision FROM room WHERE id=$1", [roomRow.id]))
            .revision,
        );
        const inviteId = await inviteOf(uid);
        return withTx((tx) =>
          actInvitationTx(tx, "fixture", roomRow.id, uid, inviteId, {
            requestId,
            expectedRevision: revision,
            action: "reply",
            text,
          }),
        );
      };
      const devAnswer = "虚构答复：建议分两期投入。";
      const qaAnswer = "虚构答复：同意分两期，先做虚构版本。";
      const first = await replyAs("dev", devAnswer, "l-reply-dev");
      assert.equal(first!.result.code, "ok");
      assert.equal(
        (
          await one("SELECT state,next_turn FROM room_request WHERE id=$1", [
            request.id,
          ])
        ).state,
        "active",
        "第一人作答后请求仍 active",
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_job"), 0);
      // 中途进度：1/2，零模型
      await send("一起看看 进度", { uid: "dev" });
      const half = groupTexts().at(-1)!;
      assert(half.includes("已回答 1/2 次"), "中途进度 1/2");
      assert(half.includes("等待 1 人处理本人待办"));
      assert(!half.includes(devAnswer), "进度不含答复正文");
      const second = await replyAs("qa", qaAnswer, "l-reply-qa");
      assert.equal(second!.result.code, "ok");
      const done = await one(
        "SELECT state,terminal,next_turn FROM room_request WHERE id=$1",
        [request.id],
      );
      assert.equal(done.state, "completed");
      assert.equal(done.terminal, "independent_done");
      assert.equal(
        await count("SELECT count(*)::int n FROM room_job"),
        0,
        "无新 job",
      );
      const events = await sql(
        "SELECT seq,kind,text FROM room_event WHERE room=$1 ORDER BY seq",
        [roomRow.id],
      );
      assert.deepEqual(
        events.map((event) => event.kind),
        ["question", "answer", "answer"],
        "无下一轮、无额外事件",
      );
      assert.equal(
        events.filter((event) => event.text === devAnswer).length,
        1,
      );
      assert.equal(events.filter((event) => event.text === qaAnswer).length, 1);
      await send("一起看看 进度", { uid: "dev" });
      const finished = groupTexts().at(-1)!;
      assert(finished.includes("已完成（2/2）"), "完成态进度 2/2");
      assert(finished.includes("已停止"), "完成态已停止");
      assert.equal(fetchCalls, 0, "作答与进度全程零模型调用");

      // ---------- F2. 引用本房已公开且可见的 seq ----------
      const revision = Number(roomRow.revision);
      // 引用本房已公开送达的回答（seq 3 是林澄的公开回答）
      await sql(
        `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,state,uuid,remote_id,category,channel,needs_check,attempts)
         VALUES('fixture',$1,'entry-public-question',$2,3,'占位公开展示','delivered',$3,'om_public_question','status','feishu',false,1)`,
        [roomRow.id, revision, randomUUID()],
      );
      await sql(
        `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,state,uuid,remote_id,category,channel,needs_check,attempts)
         VALUES('fixture',$1,'entry-uncertain',$2,1,'占位','uncertain',$3,'om_uncertain','status','feishu',true,1),
                ('fixture',$1,'entry-cancelled',$2,1,'占位','cancelled',$4,'om_cancelled','status','feishu',false,1)`,
        [roomRow.id, revision, randomUUID(), randomUUID()],
      );
      await send("一起看看 陈屿、林澄 各自看看 这条", {
        parent: "om_public_question",
      });
      const quoted = await one(
        "SELECT * FROM room_entry WHERE chat_id='oc_test' AND state='proposed'",
      );
      assert.equal(quoted.material, qaAnswer, "材料取该公开事件的正文");
      assert.equal(quoted.source_seq, 3);
      assert.equal(quoted.question, "陈屿、林澄 各自看看 这条");
      const quotedRequestId = quoted.request_id;
      await emit("一起看看 确认", { id: "cid-confirm-2" });
      await flush(6);
      // 唯一房间被「发现并复用」，不建第二间
      assert.equal(await count("SELECT count(*)::int n FROM room"), 1);
      const requests = await sql(
        "SELECT * FROM room_request WHERE room=$1 ORDER BY created_at,id",
        [roomRow.id],
      );
      assert.equal(requests.length, 2);
      const reused = requests.find((row) => row.id !== request.id)!;
      assert.equal(reused.state, "active");
      assert.equal(
        reused.request_id,
        quotedRequestId,
        "确定性 requestId 来自提案消息",
      );
      assert.equal(reused.snapshot.sourceSeq, 3, "sourceSeq 与公开事件一致");
      assert.equal(reused.snapshot.material.text, qaAnswer);
      assert.equal(await count("SELECT count(*)::int n FROM room_job"), 0);
      assert.equal(
        await count("SELECT count(*)::int n FROM room_invitation"),
        4,
      );

      // ---------- F3. uncertain / cancelled / 早于 visible_from 被拒 ----------
      const unreadableCases: [string, string][] = [
        ["dev", "om_uncertain"],
        ["dev", "om_cancelled"],
      ];
      let promptCount = 0;
      for (const [index, [uid, parent]] of unreadableCases.entries()) {
        await send(`一起看看 陈屿、林澄 各自看看 上面那条${index}`, {
          uid,
          parent,
        });
        assert(
          groupTexts().at(-1)!.includes("无法核验你引用的来源"),
          "被拒引用: " + parent,
        );
        promptCount++;
        const row = await one(
          "SELECT state,question,material FROM room_entry WHERE chat_id='oc_test' AND proposer_uid=$1 AND state='draft'",
          [uid],
        );
        assert(row, "保持问题为 draft: " + parent);
        assert.equal(row.material, null);
      }
      // 先由 dev 取消自己的遗留草稿，空出本群唯一的未决位
      await send("一起看看 取消", { uid: "dev" });
      assert(groupTexts().at(-1)!.includes("已取消本次发起"));
      // seq 早于 visible_from：林澄从 seq 2 起可见，不能引用 seq 1
      await sql(
        `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,state,uuid,remote_id,category,channel,needs_check,attempts)
         VALUES('fixture',$1,'entry-public-q',$2,1,'占位','delivered',$3,'om_public_q','status','feishu',false,1)`,
        [roomRow.id, revision, randomUUID()],
      );
      await sql(
        "UPDATE room_member SET visible_from=2 WHERE room=$1 AND uid='qa'",
        [roomRow.id],
      );
      await send("一起看看 陈屿、林澄 各自看看 这条", {
        uid: "qa",
        parent: "om_public_q",
      });
      assert(
        groupTexts().at(-1)!.includes("无法核验你引用的来源"),
        "早于 visible_from 的引用被拒",
      );
      assert(
        await one(
          "SELECT 1 AS ok FROM room_entry WHERE chat_id='oc_test' AND proposer_uid='qa' AND state='draft'",
        ),
        "被拒引用保留问题为草稿",
      );
      await sql(
        "UPDATE room_member SET visible_from=1 WHERE room=$1 AND uid='qa'",
        [roomRow.id],
      );
      // 取消遗留草稿
      await send("一起看看 取消", { uid: "qa" });
      assert(groupTexts().at(-1)!.includes("已取消本次发起"));
      assert.equal(promptCount, 2);

      // ---------- 开关关闭：入口回落旧行为 ----------
      const entryRowsBefore = await count(
        "SELECT count(*)::int n FROM room_entry",
      );
      const entryOutboxBefore = await count(
        "SELECT count(*)::int n FROM room_entry_outbox",
      );
      delete process.env.WB_ROOM_COLLAB_V1;
      assert.equal(collabSchedulingEnabled(), false);
      await send("一起看看 材料：开关关闭后的普通文本");
      const legacyReply = groupTexts().at(-1)!;
      assert(
        legacyReply.includes("可用：加入、状态"),
        "关闭开关后走旧帮助路径",
      );
      assert.equal(
        await count("SELECT count(*)::int n FROM room_entry"),
        entryRowsBefore,
        "关闭开关时不写提案",
      );
      assert.equal(
        await count("SELECT count(*)::int n FROM room_entry_outbox"),
        entryOutboxBefore,
        "关闭开关时不写入口外发",
      );
      assert.equal(await count("SELECT count(*)::int n FROM room"), 1);
      process.env.WB_ROOM_COLLAB_V1 = "true";

      // ---------- J. 有私密能力（oc_two）：最小私聊 + 同 uuid 重试 ----------
      const privateTexts: string[] = [];
      const proposeTwo = "一起看看 材料：虚构活动方案C：双人独立作答。";
      // 首次私聊投递响应丢失：退避后用同一 uuid 重试
      directMode = "offline";
      await send(proposeTwo, { chat: "oc_two" });
      assert(
        groupTexts().at(-1)!.includes("将共享的材料：虚构活动方案C"),
        "oc_two 提案回执",
      );
      const directMark = directSends().length;
      await emit("一起看看 确认", { chat: "oc_two", id: "cid-two" });
      // 第一次 tick：群内确认回执；第二次 tick：第一条私聊（dev）尝试
      await bridge.tick();
      await bridge.tick();
      const roomTwo = await one("SELECT * FROM room WHERE chat_id='oc_two'");
      assert(roomTwo, "oc_two 建房间");
      const privateRows = await sql(
        "SELECT id,target_uid,uuid::text,state,attempts,retry_at FROM room_entry_outbox WHERE chat_id='oc_two' AND inbound_message_id='cid-two' AND target_uid IS NOT NULL ORDER BY target_uid",
      );
      assert.equal(privateRows.length, 2);
      assert.equal(
        directSends()
          .slice(directMark)
          .filter((item) => item.uid === "dev").length,
        1,
        "先只尝试第一条私聊",
      );
      const failedAttempt = directSends().at(-1)!;
      assert.equal(failedAttempt.delivered, false);
      assert.equal(failedAttempt.text, GROUP_ENTRY_PRIVATE_TEXT);
      // 退避后（清 retry_at 模拟到点）沿用同一 uuid
      directMode = "ok";
      await sql(
        "UPDATE room_entry_outbox SET retry_at=NULL WHERE chat_id='oc_two' AND state='pending'",
      );
      await bridge.tick();
      await bridge.tick();
      const twoDirects = directSends().slice(directMark);
      const devDirects = twoDirects.filter((item) => item.uid === "dev");
      assert.equal(devDirects.length, 2, "dev 重试一次");
      assert.equal(devDirects[0].uuid, devDirects[1].uuid, "重试沿用同一 uuid");
      assert.equal(devDirects[1].delivered, true);
      for (const uid of ["dev", "qa"]) {
        const delivered = twoDirects.filter(
          (item) => item.uid === uid && item.delivered,
        );
        assert.equal(delivered.length, 1, "每个 owner 恰 1 条私聊: " + uid);
        assert.equal(delivered[0].text, GROUP_ENTRY_PRIVATE_TEXT);
        privateTexts.push(delivered[0].text);
      }
      assert.equal(await count("SELECT count(*)::int n FROM room_job"), 0);
      for (const text of privateTexts)
        for (const word of [
          "虚构活动方案",
          "inviteId",
          "http",
          "/rooms/",
          "token",
          "陈屿",
        ])
          assert(!text.includes(word), "私聊文本最小且不含 " + word);
      assert(!privateTexts[0].includes(roomTwo.id), "私聊不含 roomId");
      const inviteTwo = await sql(
        "SELECT id::text AS id,owner_uid FROM room_invitation WHERE room=$1 ORDER BY owner_uid",
        [roomTwo.id],
      );
      assert.equal(inviteTwo.length, 2);
      for (const invitation of inviteTwo)
        assert(!privateTexts[0].includes(invitation.id), "私聊不含 inviteId");

      // ---------- M. 邀请过期不代答 ----------
      const inviteDev = inviteTwo.find((item) => item.owner_uid === "dev")!.id;
      const inviteQa = inviteTwo.find((item) => item.owner_uid === "qa")!.id;
      const revisionTwo = Number(roomTwo.revision);
      // 他人（含发起人）对同一 inviteId 得到统一 404/denied
      const stolen = await withTx((tx) =>
        actInvitationTx(tx, "fixture", roomTwo.id, "dev", inviteQa, {
          requestId: "m-stolen",
          expectedRevision: revisionTwo,
          action: "reply",
          text: "代答尝试",
        }),
      );
      assert.equal(stolen, undefined, "他人不能代按");
      // 房间过期：本人 reply 得 expired，不写事件、不建 job
      const eventsBefore = await count(
        "SELECT count(*)::int n FROM room_event WHERE room=$1",
        [roomTwo.id],
      );
      await sql(
        "UPDATE room SET expires=clock_timestamp()-interval '1 hour' WHERE tenant='fixture' AND id=$1",
        [roomTwo.id],
      );
      const expiredReply = await withTx((tx) =>
        actInvitationTx(tx, "fixture", roomTwo.id, "dev", inviteDev, {
          requestId: "m-expired",
          expectedRevision: revisionTwo,
          action: "reply",
          text: "过期后答复",
        }),
      );
      assert.equal(expiredReply!.result.code, "expired");
      assert.equal(
        await count("SELECT count(*)::int n FROM room_event WHERE room=$1", [
          roomTwo.id,
        ]),
        eventsBefore,
        "过期不写公开事件",
      );
      assert.equal(await count("SELECT count(*)::int n FROM room_job"), 0);
      // 过期后进度只给固定提示，不泄露正文/标识
      await send("一起看看 进度", { chat: "oc_two" });
      assert(groupTexts().at(-1)!.includes("本群还没有可查看的协作"));
      assert(!groupTexts().at(-1)!.includes(inviteDev));
      // 房间恢复、邀请过期：进度只报过期人数
      await sql(
        "UPDATE room SET expires=clock_timestamp()+interval '24 hours' WHERE tenant='fixture' AND id=$1",
        [roomTwo.id],
      );
      await sql(
        "UPDATE room_invitation SET expires=clock_timestamp()-interval '1 hour' WHERE room=$1 AND owner_uid='qa'",
        [roomTwo.id],
      );
      await send("一起看看 进度", { chat: "oc_two" });
      const expiredProgress = groupTexts().at(-1)!;
      assert(expiredProgress.includes("1 人邀请已过期"));
      assert(!expiredProgress.includes(inviteQa));
      assert(!expiredProgress.includes(inviteDev));
      assert(!expiredProgress.includes(roomTwo.id));
      assert(!expiredProgress.includes("代答尝试"));
      await sql(
        "UPDATE room_invitation SET expires=clock_timestamp()+interval '24 hours' WHERE room=$1 AND owner_uid='qa'",
        [roomTwo.id],
      );

      // ---------- K② 机器人移除：入口与既有房间待发均停发 ----------
      const revisionTwoNow = Number(
        (await one("SELECT revision FROM room WHERE id=$1", [roomTwo.id]))
          .revision,
      );
      await sql(
        `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,state,uuid,category,channel,attempts)
         VALUES('fixture',$1,'legacy-pending',$2,1,'状态','pending',$3,'status','feishu',0)`,
        [roomTwo.id, revisionTwoNow, randomUUID()],
      );
      inChatByChat["oc_two"] = false;
      const textsBeforeStop = groupTexts().length;
      await emit("一起看看 进度", { chat: "oc_two" });
      await bridge.tick();
      const twoAfter = await one(
        "SELECT state,reopen_required FROM room WHERE id=$1",
        [roomTwo.id],
      );
      assert.equal(twoAfter.state, "paused");
      assert.equal(twoAfter.reopen_required, true);
      assert.equal(groupTexts().length, textsBeforeStop, "机器人移除零外发");
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM room_entry_outbox WHERE chat_id='oc_two' AND state='pending'",
        ),
        0,
        "入口待发全部取消",
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM room_outbox WHERE room=$1 AND state='pending'",
          [roomTwo.id],
        ),
        0,
        "既有房间待发停发",
      );
      // 进程内停外发直到 leader 变更或重启
      inChatByChat["oc_two"] = true;
      const wireAfterStop = wire.length;
      await emit("一起看看 进度", { chat: "oc_two" });
      await flush(2);
      assert.equal(wire.length, wireAfterStop, "停外发后不再发送");
      const stuck = await one(
        "SELECT state FROM room_inbox WHERE chat_id='oc_two' AND state='pending' LIMIT 1",
      );
      assert(stuck, "停外发期间入站保留");

      // ---------- I. 无私有交互（oc_three）：一次拒绝即降级 ----------
      directMode = "denied";
      const directBeforeThree = directSends().length;
      await send("一起看看 材料：虚构活动方案D：无私有权限。", {
        chat: "oc_three",
      });
      assert(
        groupTexts().at(-1)!.includes("将共享的材料：虚构活动方案D"),
        "oc_three 提案回执",
      );
      await emit("一起看看 确认", { chat: "oc_three", id: "cid-three" });
      await flush(4);
      const roomThree = await one(
        "SELECT * FROM room WHERE chat_id='oc_three'",
      );
      assert(roomThree, "oc_three 建房间");
      const confirmThree = groupTexts().find(
        (text) =>
          text.includes("已在本群发起协作") && text.includes("2 人各答一次"),
      )!;
      assert(confirmThree.includes("到星环桌面端"), "群回执提示本人去桌面待办");
      assert.equal(
        directSends().length - directBeforeThree,
        1,
        "进程内只尝试一次私聊即降级",
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM room_entry_outbox WHERE chat_id='oc_three' AND target_uid IS NOT NULL AND state='delivered'",
        ),
        0,
        "无私聊成功行",
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM room_entry_outbox WHERE chat_id='oc_three' AND target_uid IS NOT NULL AND state='pending'",
        ),
        0,
        "其余私聊行取消不再尝试",
      );
      // 第二次发起：不再写也不尝试任何私聊行
      const directAfterDegrade = directSends().length;
      await send("一起看看 材料：虚构活动方案E：降级后再次发起。", {
        chat: "oc_three",
      });
      await emit("一起看看 确认", { chat: "oc_three", id: "cid-three-2" });
      await flush(4);
      assert.equal(
        directSends().length,
        directAfterDegrade,
        "降级后不再尝试私聊",
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM room_entry_outbox WHERE chat_id='oc_three' AND inbound_message_id='cid-three-2' AND target_uid IS NOT NULL",
        ),
        0,
        "降级后不写私聊行",
      );
      directMode = "ok";

      // ---------- K① 成员变化立即停外发 ----------
      await send("一起看看 材料：虚构活动方案F：成员变化。", {
        chat: "oc_four",
      });
      assert(groupTexts().at(-1)!.includes("将共享的材料：虚构活动方案F"));
      await send("一起看看 确认", { chat: "oc_four" });
      const roomFour = await one("SELECT * FROM room WHERE chat_id='oc_four'");
      assert(roomFour, "oc_four 建房间");
      groupFailure = "offline";
      await emit("一起看看 进度", { chat: "oc_four" });
      await bridge.tick();
      const pendingProgress = await one(
        "SELECT id,state,attempts,retry_at FROM room_entry_outbox WHERE chat_id='oc_four' AND state='pending'",
      );
      assert(pendingProgress, "群外发失败后留 pending 待重试");
      assert.equal(pendingProgress.attempts, 1);
      groupFailure = "";
      await sql(
        "UPDATE room_entry_outbox SET retry_at=NULL WHERE chat_id='oc_four' AND state='pending'",
      );
      membersByChat["oc_four"] = ["dev"];
      const textsBeforeRoster = groupTexts().length;
      await bridge.tick();
      const fourAfter = await one(
        "SELECT state,reopen_required FROM room WHERE id=$1",
        [roomFour.id],
      );
      assert.equal(fourAfter.state, "paused");
      assert.equal(fourAfter.reopen_required, true);
      assert.equal(groupTexts().length, textsBeforeRoster, "成员变化零发送");
      const cancelledProgress = await one(
        "SELECT state,needs_check FROM room_entry_outbox WHERE id=$1",
        [pendingProgress.id],
      );
      assert.equal(cancelledProgress.state, "cancelled");
      assert.equal(
        cancelledProgress.needs_check,
        true,
        "已尝试的行标 needs_check",
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM room_entry_outbox WHERE chat_id='oc_four' AND state='pending'",
        ),
        0,
      );
      membersByChat["oc_four"] = ["dev", "qa"];

      // ---------- K③ 群不可用：本轮不发、不取消、退避后恢复 ----------
      inChatFailure = "unavailable";
      const textsBeforeUnavailable = groupTexts().length;
      await emit("一起看看 进度", { chat: "oc_four" });
      await bridge.tick();
      assert.equal(
        groupTexts().length,
        textsBeforeUnavailable,
        "群不可用本轮不发",
      );
      const deferred = await one(
        "SELECT id,state,retry_at FROM room_entry_outbox WHERE chat_id='oc_four' AND state='pending'",
      );
      assert(deferred, "群不可用不取消，留待退避重试");
      assert(deferred.retry_at !== null, "写入退避时间");
      assert.equal(
        (await one("SELECT state FROM room WHERE id=$1", [roomFour.id])).state,
        "paused",
        "不改变房间状态",
      );
      inChatFailure = "";
      await sql(
        "UPDATE room_entry_outbox SET retry_at=NULL WHERE chat_id='oc_four' AND state='pending'",
      );
      await flush(2);
      assert.equal(
        groupTexts().length,
        textsBeforeUnavailable + 1,
        "退避后可恢复发送",
      );
      assert(groupTexts().at(-1)!.includes("状态 paused"));
      assert.equal(
        (
          await one("SELECT state FROM room_entry_outbox WHERE id=$1", [
            deferred.id,
          ])
        ).state,
        "delivered",
      );
      // denied 也视为机器人移除
      await emit("一起看看 进度", { chat: "oc_four" });
      await bridge.tick();
      assert.equal(
        (
          await one(
            "SELECT state FROM room_entry_outbox WHERE chat_id='oc_four' ORDER BY created_at DESC LIMIT 1",
          )
        ).state,
        "delivered",
      );
      inChatFailure = "denied";
      await sql(
        "UPDATE room_entry_outbox SET retry_at=NULL WHERE chat_id='oc_four' AND state='pending'",
      );
      await emit("一起看看 进度", { chat: "oc_four" });
      const textsBeforeDenied = groupTexts().length;
      await flush(2);
      assert.equal(
        groupTexts().length,
        textsBeforeDenied,
        "is_in_chat denied 零外发",
      );
      assert.equal(
        await count(
          "SELECT count(*)::int n FROM room_entry_outbox WHERE chat_id='oc_four' AND state='pending'",
        ),
        0,
        "denied 同样取消待发",
      );
      inChatFailure = "";

      // ---------- N. 隐私扫描与日志最小化 ----------
      const forbidden: string[] = [
        ...(await sql("SELECT id::text AS id FROM room_invitation")).map(
          (row) => row.id as string,
        ),
        ...(await sql("SELECT id FROM room")).map((row) => row.id as string),
        ...(await sql("SELECT DISTINCT request_id FROM room_entry")).map(
          (row) => row.request_id as string,
        ),
        // dev 的答复从未被引用，任何群消息与日志都不得出现；qa 的公开答复只在
        // F2 被发起人主动引用为「将共享的材料」时按设计出现在提案预览里。
        devAnswer,
        "http",
        "/rooms/",
        "token",
        "inviteId",
        "profileId",
      ].filter((item) => typeof item === "string" && item.length > 4);
      for (const text of groupTexts())
        for (const word of forbidden)
          assert(!text.includes(word), "群消息不得含 " + word);
      for (const line of logs)
        for (const word of forbidden)
          assert(!line.includes(word), "日志不得含 " + word);
      // 零模型调用：全程全局 fetch 计数为 0，且无 room_job
      assert.equal(fetchCalls, 0, "全程零模型/零外部调用");
      assert.equal(await count("SELECT count(*)::int n FROM room_job"), 0);
      console.log("入口桥接隔离测试通过");
    } finally {
      console.info = realInfo;
      console.warn = realWarn;
      globalThis.fetch = realFetch;
      await bridge.stop();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
