import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import {
  SUMMARY_BODY_MAX,
  SUMMARY_INSTRUCTION,
  SUMMARY_PREFIX,
  allowedCategories,
  allows,
  audiencePreview,
  citationsAllowed,
  outboundAllowed,
  parseProposal,
  parseSummaryJob,
  policyRank,
  summaryAction,
  summaryCitations,
  summaryDraftText,
  summaryMaterial,
  summaryPublishText,
  syncAction,
  syncEnabled,
  syncPolicies,
  syncPolicy,
  widens,
  type SyncCategory,
  type SyncPolicy,
} from "../packages/domain/room-sync.ts";

// W05 (#133) 同步策略、扩大确认、受限网页交付与私有阶段总结：隔离 PG、虚构数据。
const fixture = JSON.parse(
  readFileSync("tests/fixtures/room-sync.json", "utf8"),
) as {
  policies: string[];
  categories: string[];
  matrix: Record<string, Record<string, boolean>>;
  widening: [string, string][];
  notWidening: [string, string][];
  audiencePreview: Record<string, Record<string, string>>;
  syncRequests: { valid: unknown[]; invalid: unknown[] };
  summaryRequests: { valid: unknown[]; invalid: unknown[] };
};

// ---------- 0. 纯函数与样例 ----------
assert.deepEqual(fixture.policies, [...syncPolicies]);
assert.deepEqual(fixture.categories, ["status", "human", "answer", "summary"]);
for (const policy of syncPolicies) {
  for (const category of fixture.categories as SyncCategory[]) {
    assert.equal(
      allows(policy, category),
      fixture.matrix[policy][category],
      policy + "/" + category,
    );
    assert.equal(
      outboundAllowed(policy, category),
      fixture.matrix[policy][category],
    );
    assert.equal(
      audiencePreview(policy, category),
      fixture.audiencePreview[policy][category],
      "audience " + policy + "/" + category,
    );
  }
}
assert.deepEqual(allowedCategories("full"), [
  "status",
  "human",
  "answer",
  "summary",
]);
assert.deepEqual(allowedCategories("digest"), ["status", "human", "summary"]);
assert.deepEqual(allowedCategories("notice"), ["status"]);
assert.equal(outboundAllowed("bogus", "answer"), false, "未知策略按最窄处理");
assert.equal(outboundAllowed("bogus", "status"), true);
assert.equal(outboundAllowed("full", "bogus"), true, "未知类别按 status");
assert.equal(policyRank("full") > policyRank("digest"), true);
assert.equal(policyRank("digest") > policyRank("notice"), true);
for (const [from, to] of fixture.widening)
  assert.equal(
    widens(from as SyncPolicy, to as SyncPolicy),
    true,
    from + "→" + to,
  );
for (const [from, to] of fixture.notWidening)
  assert.equal(
    widens(from as SyncPolicy, to as SyncPolicy),
    false,
    from + "→" + to,
  );
assert.equal(syncPolicy.safeParse("digest").success, true);
assert.equal(syncPolicy.safeParse("all").success, false);
for (const good of fixture.syncRequests.valid) {
  assert.equal(syncAction.safeParse(good).success, true, JSON.stringify(good));
  const parsed = syncAction.parse(good);
  assert.equal(syncAction.safeParse({ ...parsed, extra: 1 }).success, false);
}
for (const bad of fixture.syncRequests.invalid)
  assert.equal(syncAction.safeParse(bad).success, false, JSON.stringify(bad));
for (const good of fixture.summaryRequests.valid) {
  assert.equal(
    summaryAction.safeParse(good).success,
    true,
    JSON.stringify(good),
  );
  const parsed = summaryAction.parse(good);
  assert.equal(summaryAction.safeParse({ ...parsed, extra: 1 }).success, false);
}
for (const bad of fixture.summaryRequests.invalid)
  assert.equal(
    summaryAction.safeParse(bad).success,
    false,
    JSON.stringify(bad),
  );
for (const [env, expected] of [
  [{ WB_ROOM_ENABLED: "true" }, true],
  [{ WB_ROOM_ENABLED: "true", WB_ROOM_AGENTS_V2: "true" }, true],
  [{ WB_ROOM_ENABLED: "true", WB_ROOM_AGENTS_V2: "false" }, false],
  [{ WB_ROOM_ENABLED: "1" }, false],
  [{}, false],
] as const)
  assert.equal(syncEnabled(env), expected, JSON.stringify(env));

// Citations, draft text limits, publish text and material.
assert.deepEqual(
  summaryCitations("共识 #12，分歧 #3，再提 #12 与 #40"),
  [3, 12, 40],
);
assert.deepEqual(summaryCitations("没有引用"), []);
assert.equal(citationsAllowed([3, 12], 3, 12, new Set([3, 12])), true);
assert.equal(
  citationsAllowed([2, 12], 3, 12, new Set([2, 3, 12])),
  false,
  "低于 floor 引用拒绝",
);
assert.equal(
  citationsAllowed([3, 13], 3, 12, new Set([3, 13])),
  false,
  "高于 toSeq 引用拒绝",
);
assert.equal(
  citationsAllowed([3, 9], 3, 12, new Set([3])),
  false,
  "非公开/不存在事件拒绝",
);
assert.equal(SUMMARY_PREFIX, "【阶段总结】\n");
assert.equal([...SUMMARY_PREFIX].length + SUMMARY_BODY_MAX, 4096);
assert.equal(summaryDraftText.safeParse(" 共识 #1 ").success, true);
assert.equal(summaryDraftText.safeParse("   ").success, false);
assert.equal(summaryDraftText.safeParse("a\0b").success, false);
assert.equal(
  summaryDraftText.safeParse("😀".repeat(SUMMARY_BODY_MAX)).success,
  true,
);
assert.equal(
  summaryDraftText.safeParse("字".repeat(SUMMARY_BODY_MAX + 1)).success,
  false,
);
assert.equal(
  summaryDraftText.safeParse("\ud800").success,
  false,
  "孤立代理码拒绝",
);
assert.equal(summaryPublishText("共识 #2"), "【阶段总结】\n共识 #2");
const material = summaryMaterial(
  [
    { seq: 2, actor: "A", text: "旧问题不可见", kind: "question" },
    { seq: 5, actor: "A", text: "公开问题", kind: "question" },
    { seq: 6, actor: "B", text: "B 的答复", kind: "answer" },
    { seq: 7, actor: "system", text: "已暂停", kind: "paused" },
    { seq: 8, actor: "member", text: "材料", kind: "material" },
    { seq: 9, actor: "A", text: "区间之后", kind: "question" },
  ],
  { floorSeq: 5, fromSeq: 5, toSeq: 8 },
);
assert.equal(material[0].seq, 0);
assert.equal(material[0].text, SUMMARY_INSTRUCTION);
assert.match(material[0].text, /共识/);
assert.match(material[0].text, /分歧/);
assert.match(material[0].text, /下一步/);
assert.match(material[0].text, /#seq/);
assert.deepEqual(
  material.slice(1).map((e) => [e.seq, e.actor, e.text.split(" ")[0]]),
  [
    [5, "A", "#5"],
    [6, "B", "#6"],
    [8, "member", "#8"],
  ],
  "只取 [floor,to] 内公开 question/answer/material，逐条带 #seq",
);
assert(
  material.every(
    (e) => !e.text.includes("旧问题") && !e.text.includes("区间之后"),
  ),
);
assert.equal(parseProposal(null), undefined);
assert.equal(
  parseProposal({
    id: "12345678-1234-4234-a234-123456789abc",
    policy: "full",
    baseRevision: 1,
    createdBy: "dev",
    createdAtMs: 1,
    required: ["dev", "dev", "qa"],
    confirmed: ["qa", "ghost"],
  })?.required.length,
  2,
);
assert.equal(parseSummaryJob({ ownerUid: "dev" }), undefined);
console.log("纯函数与样例：策略矩阵、受众预览、确认判定、引用与材料通过");

// ---------- 1. 旧库升级与迁移重跑 ----------
const pg = await cluster("test-sync-" + randomUUID());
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
  ];
  const legacy = new Client({
    connectionString: await pg.database("wb_sync_legacy"),
  });
  await legacy.connect();
  try {
    await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
    for (const file of baseMigrations)
      await legacy.query(readFileSync("migrations/" + file, "utf8"));
    const missing = await legacy.query(
      "SELECT 1 FROM information_schema.tables WHERE table_name='room_summary'",
    );
    assert.equal(missing.rowCount, 0, "旧库不应已有 room_summary");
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
    const agentRow = (
      await legacy.query<{ agent_id: string }>(
        "SELECT agent_id FROM room_agent WHERE tenant='fixture' AND room='legacy-room' AND alias='A'",
      )
    ).rows[0];
    await legacy.query(
      "INSERT INTO room_job(tenant,id,room,revision,slot,events,device,agent_id) VALUES('fixture','legacy-job','legacy-room',2,'A','[]','dev',$1)",
      [agentRow.agent_id],
    );
    await legacy.query(
      `INSERT INTO room_outbox(tenant,id,room,revision,seq,text,uuid) VALUES('fixture','legacy-outbox','legacy-room',2,3,'已点名 A',$1)`,
      [randomUUID()],
    );
    const syncSql = readFileSync("migrations/room_sync.sql", "utf8");
    const columns = async (table: string, names: string[]) =>
      (
        await legacy.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema='public' AND table_name=$1 AND column_name = ANY($2::text[])
           ORDER BY column_name`,
          [table, names],
        )
      ).rows.map((r) => r.column_name);
    const before = {
      room: await columns("room", ["sync_policy", "sync_proposal"]),
      outbox: await columns("room_outbox", ["category", "channel"]),
      job: await columns("room_job", ["purpose", "summary"]),
    };
    assert.deepEqual(before.room, [], "旧库不应已有 sync 列");
    await legacy.query(syncSql);
    await legacy.query(syncSql);
    await legacy.query(syncSql);
    assert.deepEqual(await columns("room", ["sync_policy", "sync_proposal"]), [
      "sync_policy",
      "sync_proposal",
    ]);
    assert.deepEqual(await columns("room_outbox", ["category", "channel"]), [
      "category",
      "channel",
    ]);
    assert.deepEqual(await columns("room_job", ["purpose", "summary"]), [
      "purpose",
      "summary",
    ]);
    const oldRoom = (
      await legacy.query(
        "SELECT sync_policy,sync_proposal FROM room WHERE tenant='fixture' AND id='legacy-room'",
      )
    ).rows[0];
    assert.deepEqual(oldRoom, { sync_policy: "full", sync_proposal: null });
    const oldOutbox = (
      await legacy.query(
        "SELECT category,channel,state FROM room_outbox WHERE tenant='fixture' AND id='legacy-outbox'",
      )
    ).rows[0];
    assert.deepEqual(oldOutbox, {
      category: "status",
      channel: "feishu",
      state: "pending",
    });
    const oldJob = (
      await legacy.query(
        "SELECT purpose,summary FROM room_job WHERE tenant='fixture' AND id='legacy-job'",
      )
    ).rows[0];
    assert.deepEqual(oldJob, { purpose: "answer", summary: null });
    // 约束
    await assert.rejects(
      legacy.query(
        "UPDATE room SET sync_policy='all' WHERE tenant='fixture' AND id='legacy-room'",
      ),
      /room_sync_policy_check/,
    );
    await assert.rejects(
      legacy.query(
        "UPDATE room_outbox SET category='other' WHERE tenant='fixture' AND id='legacy-outbox'",
      ),
      /room_outbox_category_check/,
    );
    await assert.rejects(
      legacy.query(
        "UPDATE room_outbox SET channel='sms' WHERE tenant='fixture' AND id='legacy-outbox'",
      ),
      /room_outbox_channel_check/,
    );
    await assert.rejects(
      legacy.query(
        "UPDATE room_job SET purpose='other' WHERE tenant='fixture' AND id='legacy-job'",
      ),
      /room_job_purpose_check/,
    );
    await assert.rejects(
      legacy.query(
        "UPDATE room SET sync_proposal='{\"id\":\"x\"}'::jsonb WHERE tenant='fixture' AND id='legacy-room'",
      ),
      /room_sync_proposal_check/,
    );
    // 旧写入路径的类别派生：按任务归属与公开来源，绝不靠文本
    const outboxId = async (sql: string, params: unknown[]) =>
      (await legacy.query<{ id: string; category: string }>(sql, params))
        .rows[0];
    const jobAnswer = await outboxId(
      `INSERT INTO room_outbox(tenant,id,room,revision,seq,text,uuid)
       VALUES('fixture','legacy-job','legacy-room',2,4,'【A · Codex】'||chr(10)||'答复',$1)
       RETURNING id,category`,
      [randomUUID()],
    );
    assert.equal(jobAnswer.category, "answer", "在途任务正文派生 answer");
    await legacy.query(
      `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,source,public_text)
       VALUES('fixture','legacy-room',5,'A','question','网页补充',2,'web','补充 网页文字')`,
    );
    const human = await outboxId(
      `INSERT INTO room_outbox(tenant,id,room,revision,seq,text,uuid)
       VALUES('fixture','web-human','legacy-room',2,5,'【A · 网页用户】'||chr(10)||'补充 网页文字',$1)
       RETURNING id,category`,
      [randomUUID()],
    );
    assert.equal(human.category, "human", "网页提问回显派生 human");
    const statusRow = await outboxId(
      `INSERT INTO room_outbox(tenant,id,room,revision,seq,text,uuid)
       VALUES('fixture','status-row','legacy-room',2,4,'已暂停',$1)
       RETURNING id,category`,
      [randomUUID()],
    );
    assert.equal(statusRow.category, "status");
    const failedJob = await legacy.query<{ id: string }>(
      "INSERT INTO room_job(tenant,id,room,revision,slot,events,device,agent_id,state) VALUES('fixture','legacy-failed','legacy-room',2,'A','[]','dev',$1,'failed') RETURNING id",
      [agentRow.agent_id],
    );
    assert.equal(failedJob.rows[0].id, "legacy-failed");
    const failedReceipt = await outboxId(
      `INSERT INTO room_outbox(tenant,id,room,revision,seq,text,uuid)
       VALUES('fixture','legacy-failed','legacy-room',2,6,'答复已拦截',$1)
       RETURNING id,category`,
      [randomUUID()],
    );
    assert.equal(
      failedReceipt.category,
      "status",
      "失败任务的固定回执仍是 status",
    );
    const explicit = await outboxId(
      `INSERT INTO room_outbox(tenant,id,room,revision,seq,text,uuid,category,channel)
       VALUES('fixture','summary-row','legacy-room',2,7,'【阶段总结】'||chr(10)||'正文',$1,'summary','web')
       RETURNING id,category`,
      [randomUUID()],
    );
    assert.equal(explicit.category, "summary", "显式类别保持");
    // 私有草稿随房间级联
    await legacy.query(
      `INSERT INTO room_summary(tenant,room,id,owner_uid,agent_id,floor_seq,from_seq,to_seq,state,text,citations,job_id)
       VALUES('fixture','legacy-room',gen_random_uuid(),'dev',$1,1,1,3,'draft','草稿 #1','[1]'::jsonb,$2)`,
      [randomUUID(), randomUUID()],
    );
    await legacy.query(
      "DELETE FROM room WHERE tenant='fixture' AND id='legacy-room'",
    );
    const leftover = await legacy.query(
      `SELECT (SELECT count(*)::int FROM room_summary WHERE room='legacy-room') AS summaries,
              (SELECT count(*)::int FROM room_outbox WHERE room='legacy-room') AS outbox,
              (SELECT count(*)::int FROM room_job WHERE room='legacy-room') AS jobs`,
    );
    assert.deepEqual(leftover.rows[0], { summaries: 0, outbox: 0, jobs: 0 });
    await legacy.query(syncSql);
    console.log("旧库升级、默认值、类别派生、约束与级联删除通过");
  } finally {
    await legacy.end();
  }

  // ---------- 2. 主库与三 Agent 设备 ----------
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_sync"), tenant);
  try {
    await db.migrate();
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    for (const uid of ["late"])
      await db.pool.query(
        "INSERT INTO record(tenant,kind,id,body) SELECT tenant,kind,$1,jsonb_set(body,'{id}',to_jsonb($1::text)) FROM record WHERE kind='people' AND id='dev'",
        [uid],
      );
    const queue = new RoomQueue(db, tenantKey);
    const bridge = () => new BridgeQueue(db, tenantKey);
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows;
    const one = async (q: string, ...args: unknown[]) =>
      (await sql(q, ...args))[0];
    process.env.WB_ROOM_ENABLED = "true";
    delete process.env.WB_ROOM_COLLAB_V1;
    delete process.env.WB_ROOM_AGENTS_V2;
    const roster = ["dev", "qa", "ops", "lead", "late", "new", "analyst"];
    let rosterView = [...roster];
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: {
        tenantKey,
        listMembers: async () => [...rosterView],
      },
    });
    try {
      async function sendT(text: string, senderId = "dev", chat = "group") {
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
      const send = (text: string, senderId = "dev", chat = "group") => {
        void text;
        return sendT(text, senderId, chat);
      };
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
      const headers = {
        dev: await login("dev"),
        qa: await login("qa"),
        ops: await login("ops"),
        lead: await login("lead"),
        late: await login("late"),
        new: await login("new"),
      };
      const get = (url: string, h: Record<string, string> = headers.dev) =>
        app.inject({ method: "GET", url, headers: h });
      const post = (
        url: string,
        payload: object,
        h: Record<string, string> = headers.dev,
      ) => app.inject({ method: "POST", url, headers: h, payload });
      async function manage(
        roomId: string,
        payload: object,
        h: Record<string, string> = headers.dev,
      ) {
        const r = await post("/rooms/" + roomId + "/members", payload, h);
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      }
      // 刷新目录 lastSync 与 Agent/成员心跳（模拟真实在线），避免测试耗时导致假离线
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
        await sql(
          "UPDATE room_member SET seen=clock_timestamp() WHERE tenant=$1 AND device IS NOT NULL",
          tenant,
        );
      }
      const a = await device("dev"),
        b = await device("qa"),
        c = await device("ops");
      const rev = async (roomId: string) =>
        (
          await sql(
            "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].revision as number;
      const policyOf = async (roomId: string) =>
        (
          await sql(
            "SELECT sync_policy FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        )[0].sync_policy as string;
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
      async function legacyBind(d: Device, roomId: string, slot: "A" | "B") {
        await rpc(d, {
          op: "room_bind",
          roomId,
          slot,
          consent: true,
          mode: "review",
        });
      }
      const sent: string[] = [];
      // 模拟 worker：next -> claim -> check(通过才发给假适配器) -> finish
      async function flush(chat = "group") {
        const q = bridge();
        for (let i = 0; i < 100; i++) {
          await fresh();
          const ref = await q.next(chat);
          if (!ref) return;
          const item = await q.transition(chat, ref, rosterView, "claim");
          if (!item) continue;
          const check = await q.transition(
            chat,
            ref,
            rosterView,
            "check",
            item.attempts,
          );
          if (!check) continue;
          sent.push(item.text);
          await q.transition(
            chat,
            ref,
            rosterView,
            "finish",
            item.attempts,
            "receipt-" + i,
          );
        }
      }
      const outbox = async (roomId: string) =>
        sql(
          "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 ORDER BY seq,id",
          tenant,
          roomId,
        );
      const events = async (roomId: string) =>
        sql(
          "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 ORDER BY seq",
          tenant,
          roomId,
        );
      const jobs = async (roomId: string) =>
        sql(
          "SELECT * FROM room_job WHERE tenant=$1 AND room=$2 ORDER BY scheduled_at,id",
          tenant,
          roomId,
        );
      const coolDown = (roomId: string) =>
        sql(
          "UPDATE room_job SET scheduled_at=statement_timestamp()-interval '2 minutes' WHERE tenant=$1 AND room=$2",
          tenant,
          roomId,
        );
      const syncGet = async (roomId: string, h = headers.dev) => {
        const r = await get("/rooms/" + roomId + "/sync", h);
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      };
      const syncPost = async (
        roomId: string,
        payload: object,
        h = headers.dev,
      ) => {
        const r = await post("/rooms/" + roomId + "/sync", payload, h);
        return { status: r.statusCode, body: r.json() };
      };
      const summaryGet = async (roomId: string, h = headers.dev) => {
        const r = await get("/rooms/" + roomId + "/summaries", h);
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      };
      const summaryPost = async (
        roomId: string,
        payload: object,
        h = headers.dev,
      ) => {
        const r = await post("/rooms/" + roomId + "/summaries", payload, h);
        return { status: r.statusCode, body: r.json() };
      };
      async function setPolicy(roomId: string, policy: SyncPolicy) {
        const cur = await syncGet(roomId);
        if (cur.policy === policy) return cur.revision as number;
        if (widens(cur.policy, policy)) {
          const proposed = await syncPost(roomId, {
            action: "propose",
            requestId: "prop-" + randomUUID(),
            expectedRevision: cur.revision,
            policy,
          });
          assert.equal(proposed.body.code, "ok", JSON.stringify(proposed.body));
          for (const uid of proposed.body.pending.required as string[]) {
            const now = await syncGet(roomId);
            if (now.pending?.confirmed.includes(uid)) continue;
            await fresh();
            const result = await syncPost(
              roomId,
              {
                action: "confirm",
                requestId: "cfm-" + randomUUID(),
                expectedRevision: now.revision,
              },
              headers[uid as keyof typeof headers],
            );
            assert.equal(result.body.code, "ok", JSON.stringify(result.body));
          }
          assert.equal(await policyOf(roomId), policy);
          return rev(roomId);
        }
        const result = await syncPost(roomId, {
          action: "set",
          requestId: "set-" + randomUUID(),
          expectedRevision: cur.revision,
          policy,
        });
        assert.equal(result.body.code, "ok", JSON.stringify(result.body));
        return result.body.revision as number;
      }
      async function openRoom(
        chat: string,
        host = "dev",
        join: string[] = ["qa"],
      ) {
        const opened = await send("开房", host, chat);
        const roomId = opened.roomId as string;
        for (const uid of join) {
          const joined = await send("加入", uid, chat);
          assert.equal(joined.code, "joined");
        }
        return roomId;
      }
      async function answerLegacy(
        d: Device,
        roomId: string,
        text: string,
        entry:
          { op: "room_poll" } | { op: "room_agent_poll"; agentId: string } = {
          op: "room_poll",
        },
      ) {
        await fresh();
        const v2 = "agentId" in entry;
        const { job } = await rpc(
          d,
          v2 ? { ...entry, roomId, agentsV2: true } : { ...entry, roomId },
        );
        assert(job, "应有可领取任务");
        await rpc(d, {
          op: "room_result",
          roomId,
          jobId: job.jobId,
          revision: job.revision,
          status: "ok",
          text,
          ...(v2 ? { agentsV2: true, agentId: entry.agentId } : {}),
        });
        return job;
      }

      // 主房间：dev 房主(A)，qa 成员(B)，ops 成员(无旧槽位)，lead 旁听
      const roomId = await openRoom("group");
      for (const [uid, role] of [
        ["ops", "member"],
        ["lead", "observer"],
      ] as const) {
        await manage(roomId, { action: "invite", uid, role });
        await manage(roomId, { action: "accept" }, headers[uid]);
      }
      await legacyBind(a, roomId, "A");
      await legacyBind(b, roomId, "B");
      const agentC = await bindAgent(a, roomId, "C", "主持");
      const agentD = await bindAgent(b, roomId, "D", "复核");
      const agentE = await bindAgent(c, roomId, "E", "补充");
      await fresh();
      await flush();

      // ---------- 3. 权限与可见子集 ----------
      // 非成员（尚未加入的 late）一律 404 空体
      const outsiderSync = await get(
        "/rooms/" + roomId + "/sync",
        headers.late,
      );
      assert.equal(outsiderSync.statusCode, 404);
      assert.equal(outsiderSync.body, "");
      const outsiderSummary = await get(
        "/rooms/" + roomId + "/summaries",
        headers.late,
      );
      assert.equal(outsiderSummary.statusCode, 404);
      assert.equal(outsiderSummary.body, "");
      // 旁听可读策略与自己的（空）草稿列表，但不能控制或派发
      assert.deepEqual(await syncGet(roomId, headers.lead), {
        policy: "full",
        revision: await rev(roomId),
      });
      assert.deepEqual(await summaryGet(roomId, headers.lead), {
        revision: await rev(roomId),
        summaries: [],
      });
      for (const action of ["set", "propose", "withdraw"] as const) {
        const denied = await syncPost(
          roomId,
          {
            action,
            requestId: "obs-" + action,
            expectedRevision: await rev(roomId),
            ...(action === "withdraw" ? {} : { policy: "notice" }),
          },
          headers.lead,
        );
        assert.equal(denied.status, 409);
        assert.equal(denied.body.code, "denied", action);
      }
      const leadSummary = await summaryPost(
        roomId,
        {
          action: "request",
          requestId: "lead-sum",
          expectedRevision: await rev(roomId),
          agentId: agentC,
        },
        headers.lead,
      );
      assert.equal(leadSummary.status, 409);
      assert.equal(leadSummary.body.code, "denied");
      // 普通成员不能 set/propose/withdraw/confirm，也不能假装有提案
      for (const action of ["set", "propose", "withdraw"] as const) {
        const denied = await syncPost(
          roomId,
          {
            action,
            requestId: "qa-" + action,
            expectedRevision: await rev(roomId),
            ...(action === "withdraw" ? {} : { policy: "digest" }),
          },
          headers.qa,
        );
        assert.equal(denied.status, 409);
        assert.equal(denied.body.code, "denied", action);
      }
      const noProposal = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "qa-no-proposal",
          expectedRevision: await rev(roomId),
        },
        headers.qa,
      );
      assert.equal(noProposal.body.code, "no_proposal");
      assert.equal(await policyOf(roomId), "full", "被拒绝的操作不得改策略");
      // 参数校验 400；严格对象拒绝多余字段
      const badBody = await post("/rooms/" + roomId + "/sync", {
        action: "set",
        requestId: "bad-1",
        expectedRevision: await rev(roomId),
        policy: "digest",
        category: "answer",
      });
      assert.equal(badBody.statusCode, 400);
      const badSummary = await post("/rooms/" + roomId + "/summaries", {
        action: "request",
        requestId: "bad-sum",
        expectedRevision: await rev(roomId),
        agentId: "nope",
      });
      assert.equal(badSummary.statusCode, 400);
      // 列表视角：房主/成员/旁听各自成员子集；late 只看到待接受邀请
      await manage(roomId, { action: "invite", uid: "late", role: "member" });
      const listFor = async (h: Record<string, string>) => {
        const r = await get("/rooms", h);
        assert.equal(r.statusCode, 200, r.body);
        return r.json();
      };
      const devList = await listFor(headers.dev);
      assert.deepEqual(devList.rooms[0].members.map((m: any) => m.uid).sort(), [
        "dev",
        "lead",
        "ops",
        "qa",
      ]);
      const leadList = await listFor(headers.lead);
      assert.equal(leadList.rooms.length, 1);
      const lateList = await listFor(headers.late);
      assert.deepEqual(lateList.rooms, []);
      assert.deepEqual(lateList.invitations, [
        { roomId, role: "member", invited: true },
      ]);
      // 旁听可见子集从加入序号开始；不能看到加入前的公开事件
      const leadEvents = await get(
        "/rooms/" + roomId + "/events?after=0&limit=100",
        headers.lead,
      );
      assert.equal(leadEvents.statusCode, 200);
      const allEventsBefore = await events(roomId);
      assert(
        leadEvents.json().items.every((e: any) => e.seq >= 3),
        "旁听只看到加入后的公开事件",
      );
      assert(allEventsBefore.some((e) => e.seq === 1));

      // ---------- 4. 收紧：即时生效、取证取消、不回填 ----------
      // 准备：已提交待发答复（full 下 pending；在途期间旧一期不允许新网页发言，
      // 因此网页人类行改在收紧后的 digest 下补充）
      const askRes = await send("A 第一问");
      assert.equal(askRes.code, "queued");
      await fresh();
      const firstJob = await answerLegacy(a, roomId, "答案一"); // full：仅入 outbox pending
      const beforeRows = await outbox(roomId);
      const answerRow = beforeRows.find((r) => r.id === firstJob.jobId);
      assert.equal(answerRow.category, "answer");
      assert.equal(answerRow.channel, "feishu");
      assert.equal(answerRow.state, "pending");
      const revBeforeTighten = await rev(roomId);
      const tightened = await syncPost(roomId, {
        action: "set",
        requestId: "tighten-1",
        expectedRevision: revBeforeTighten,
        policy: "digest",
      });
      assert.equal(tightened.body.code, "ok");
      assert.equal(tightened.body.policy, "digest");
      assert.equal(tightened.body.revision, revBeforeTighten + 1);
      assert.equal(await policyOf(roomId), "digest");
      const afterTighten = await outbox(roomId);
      const cancelledAnswer = afterTighten.find((r) => r.id === firstJob.jobId);
      assert.equal(
        cancelledAnswer.state,
        "cancelled",
        "超范围待发答复立即取消",
      );
      assert.equal(
        cancelledAnswer.needs_check,
        false,
        "未尝试发送，不标待核对",
      );
      assert.equal(
        (await jobs(roomId)).find((j) => j.id === firstJob.jobId).state,
        "cancelled",
        "对应任务一并取消，避免占住唯一在途位",
      );
      const sentBefore = sent.length;
      await flush();
      assert(
        sent.slice(sentBefore).every((t) => !t.includes("答案一")),
        "取消的答复不得发往飞书",
      );
      assert(
        (await events(roomId)).every((e) => !e.text.includes("答案一")),
        "取消的答复不得进入公开时间线",
      );
      assert.equal(await bridge().next("group"), undefined);
      // 收紧后的 digest 下网页人类发言仍入飞书待发（稍后在扩回 full 时送达并作为 floor 前素材）
      const webSay = await post(
        "/rooms/" + roomId + "/messages",
        { clientMessageId: "web-say-1", kind: "say", text: "网页补充内容" },
        headers.dev,
      );
      assert.equal(webSay.statusCode, 200, webSay.body);
      assert.equal(webSay.json().code, "recorded");
      const preFloorSeq = webSay.json().seq as number;
      const humanRow = (await outbox(roomId)).find(
        (r) => r.seq === preFloorSeq,
      );
      assert.deepEqual(
        [
          humanRow.category,
          humanRow.channel,
          humanRow.state,
          humanRow.revision,
        ],
        ["human", "feishu", "pending", tightened.body.revision],
      );
      // 提案/幂等：同 requestId 同载荷回放，异载荷 conflict
      const replay = await syncPost(roomId, {
        action: "set",
        requestId: "tighten-1",
        expectedRevision: revBeforeTighten,
        policy: "digest",
      });
      assert.deepEqual(replay.body, tightened.body);
      const conflict = await syncPost(roomId, {
        action: "set",
        requestId: "tighten-1",
        expectedRevision: revBeforeTighten,
        policy: "notice",
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.code, "conflict");
      // 直接 set 到更宽策略被拒绝
      const needsProposal = await syncPost(roomId, {
        action: "set",
        requestId: "widen-direct",
        expectedRevision: await rev(roomId),
        policy: "full",
      });
      assert.equal(needsProposal.status, 409);
      assert.equal(needsProposal.body.code, "requires_proposal");

      // ---------- 5. 扩大提案与全员确认 ----------
      const proposeRev = await rev(roomId);
      const proposed = await syncPost(roomId, {
        action: "propose",
        requestId: "propose-1",
        expectedRevision: proposeRev,
        policy: "full",
      });
      assert.equal(proposed.body.code, "ok");
      assert.equal(proposed.body.policy, "digest", "提案未确认前旧策略仍生效");
      assert.equal(proposed.body.revision, proposeRev, "提案不改 revision");
      assert.deepEqual(proposed.body.pending.required, ["dev", "ops", "qa"]);
      assert.deepEqual(proposed.body.pending.confirmed, []);
      assert.equal((await syncGet(roomId)).pending.policy, "full");
      // 部分确认：不生效、revision 不变、无外发
      const qaConfirm = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-qa",
          expectedRevision: proposeRev,
        },
        headers.qa,
      );
      assert.equal(qaConfirm.body.code, "ok");
      assert.equal(qaConfirm.body.applied, false);
      assert.equal(qaConfirm.body.revision, proposeRev);
      assert.deepEqual(qaConfirm.body.pending.confirmed, ["qa"]);
      assert.equal(await policyOf(roomId), "digest");
      const observerConfirm = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-lead",
          expectedRevision: proposeRev,
        },
        headers.lead,
      );
      assert.equal(observerConfirm.body.code, "denied", "旁听不计入也不可确认");
      const devConfirm = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-dev",
          expectedRevision: proposeRev,
        },
        headers.dev,
      );
      assert.equal(devConfirm.body.applied, false);
      assert.deepEqual(devConfirm.body.pending.confirmed, ["dev", "qa"]);
      assert.equal(await policyOf(roomId), "digest");
      const opsConfirm = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-ops",
          expectedRevision: proposeRev,
        },
        headers.ops,
      );
      assert.equal(opsConfirm.body.code, "ok");
      assert.equal(opsConfirm.body.applied, true);
      assert.equal(opsConfirm.body.policy, "full");
      assert.equal(opsConfirm.body.revision, proposeRev + 1);
      assert.equal(await policyOf(roomId), "full");
      assert.equal((await syncGet(roomId)).pending, undefined);
      const opsReplay = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-ops",
          expectedRevision: proposeRev,
        },
        headers.ops,
      );
      assert.deepEqual(opsReplay.body, opsConfirm.body, "确认回执幂等回放");
      const opsConflict = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-ops",
          expectedRevision: proposeRev + 1,
        },
        headers.ops,
      );
      assert.equal(opsConflict.body.code, "conflict");
      // 撤回提案
      await setPolicy(roomId, "digest");
      const pendingAgain = await syncPost(roomId, {
        action: "propose",
        requestId: "propose-withdraw",
        expectedRevision: await rev(roomId),
        policy: "full",
      });
      assert.equal(pendingAgain.body.code, "ok");
      const withdrawn = await syncPost(roomId, {
        action: "withdraw",
        requestId: "withdraw-1",
        expectedRevision: await rev(roomId),
      });
      assert.equal(withdrawn.body.code, "ok");
      assert.equal((await syncGet(roomId)).pending, undefined);
      const afterWithdraw = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-after-withdraw",
          expectedRevision: await rev(roomId),
        },
        headers.dev,
      );
      assert.equal(afterWithdraw.body.code, "no_proposal");
      // 成员变动使 pending 失效：发出邀请即清空
      const p1 = await syncPost(roomId, {
        action: "propose",
        requestId: "propose-invite",
        expectedRevision: await rev(roomId),
        policy: "full",
      });
      assert.equal(p1.body.code, "ok");
      assert((await syncGet(roomId)).pending);
      await manage(roomId, {
        action: "invite",
        uid: "analyst",
        role: "member",
      });
      assert.equal(
        (await syncGet(roomId)).pending,
        undefined,
        "成员邀请/变动必须清空待确认提案",
      );
      // 接受加入同样清空；之后 required 快照包含全部活跃成员
      const p2 = await syncPost(roomId, {
        action: "propose",
        requestId: "propose-accept",
        expectedRevision: await rev(roomId),
        policy: "full",
      });
      assert.equal(p2.body.code, "ok");
      await manage(roomId, { action: "accept" }, headers.late);
      assert.equal((await syncGet(roomId)).pending, undefined);
      // 暂停/继续等无关 revision 变化不使提案失效；确认时按当前 revision 校验
      const p3 = await syncPost(roomId, {
        action: "propose",
        requestId: "propose-pause",
        expectedRevision: await rev(roomId),
        policy: "full",
      });
      assert.equal(p3.body.code, "ok");
      assert.deepEqual(p3.body.pending.required, ["dev", "late", "ops", "qa"]);
      assert.equal((await send("暂停")).code, "paused");
      assert((await syncGet(roomId)).pending, "暂停不应清空提案");
      const staleConfirm = await syncPost(
        roomId,
        {
          action: "confirm",
          requestId: "confirm-stale",
          expectedRevision: p3.body.revision,
        },
        headers.dev,
      );
      assert.equal(staleConfirm.body.code, "stale_revision");
      await flush();
      assert.equal((await send("继续")).code, "resumed");
      await fresh();
      for (const uid of ["dev", "late", "ops", "qa"]) {
        const now = await syncGet(roomId);
        const confirmed = await syncPost(
          roomId,
          {
            action: "confirm",
            requestId: "confirm-" + uid + "-2",
            expectedRevision: now.revision,
          },
          headers[uid as keyof typeof headers],
        );
        assert.equal(confirmed.body.code, "ok", uid);
      }
      assert.equal(await policyOf(roomId), "full");
      await flush();

      // ---------- 6. 先 claim 后收紧：check 拒绝且假适配器零发送 ----------
      await fresh();
      const raceAsk = await send("A 竞态问");
      assert.equal(raceAsk.code, "queued");
      const raceJob = await answerLegacy(a, roomId, "竞态答案");
      await fresh();
      const q = bridge();
      const raceRef = { id: raceJob.jobId, room: roomId };
      const claimed = await q.transition("group", raceRef, roster, "claim");
      assert(claimed && claimed.attempts === 1);
      const raceRev = await rev(roomId);
      const noticeSet = await syncPost(roomId, {
        action: "set",
        requestId: "race-tighten",
        expectedRevision: raceRev,
        policy: "notice",
      });
      assert.equal(noticeSet.body.code, "ok");
      const raceRow = (await outbox(roomId)).find(
        (r) => r.id === raceJob.jobId,
      );
      assert.equal(raceRow.state, "cancelled");
      assert.equal(raceRow.needs_check, true, "已尝试发送的行标待人工核对");
      const beforeCheck = sent.length;
      const checked = await q.transition(
        "group",
        raceRef,
        roster,
        "check",
        claimed.attempts,
      );
      assert.equal(checked, undefined, "check 必须拒绝，worker 在发信前中止");
      assert.equal(sent.length, beforeCheck);
      await flush();
      assert((await events(roomId)).every((e) => !e.text.includes("竞态答案")));
      assert.equal(
        (await outbox(roomId)).find((r) => r.id === raceJob.jobId).needs_check,
        true,
      );
      // 再放宽回 full：不回填被取消的历史答复
      const eventsBeforeWiden = (await events(roomId)).length;
      const outboxBeforeWiden = (await outbox(roomId)).length;
      await setPolicy(roomId, "full");
      assert.equal(
        (await events(roomId)).length,
        eventsBeforeWiden,
        "放宽不回填历史事件",
      );
      assert.equal(
        (await outbox(roomId)).length,
        outboxBeforeWiden,
        "放宽不回填历史待发",
      );
      await flush();

      // ---------- 7. 三种策略下的投递矩阵 ----------
      // full：答复经桥接且只发一次；确认后写公开事件；无回声
      await setPolicy(roomId, "full");
      await flush();
      // 收紧时仍在范围内的人类待发行：保留并沿用新 revision 继续送达
      const fullSay = await post(
        "/rooms/" + roomId + "/messages",
        { clientMessageId: "web-say-full", kind: "say", text: "全量补充" },
        headers.dev,
      );
      assert.equal(fullSay.statusCode, 200, fullSay.body);
      assert.equal(fullSay.json().code, "recorded");
      const fullSaySeq = fullSay.json().seq as number;
      const fullSayRev = await rev(roomId);
      const keepHuman = await syncPost(roomId, {
        action: "set",
        requestId: "tighten-human",
        expectedRevision: fullSayRev,
        policy: "digest",
      });
      assert.equal(keepHuman.body.code, "ok");
      const keptRow = (await outbox(roomId)).find((r) => r.seq === fullSaySeq);
      assert.equal(keptRow.state, "pending", "范围内待发行不被取消");
      assert.equal(
        keptRow.revision,
        fullSayRev + 1,
        "范围内待发行沿用新 revision",
      );
      await setPolicy(roomId, "full");
      const sentBeforeHuman = sent.length;
      await flush();
      assert(
        sent.slice(sentBeforeHuman).some((t) => t.includes("全量补充")),
        "范围内待发行在放宽后继续送达飞书",
      );
      const fullAsk = await send("A 完整问");
      assert.equal(fullAsk.code, "queued");
      await flush();
      await fresh();
      const fullJob = await answerLegacy(a, roomId, "完整答案");
      const fullRow = (await outbox(roomId)).find(
        (r) => r.id === fullJob.jobId,
      );
      assert.deepEqual(
        [fullRow.category, fullRow.channel, fullRow.state, fullRow.remote_id],
        ["answer", "feishu", "pending", null],
      );
      assert(
        (await events(roomId)).every((e) => !e.text.includes("完整答案")),
        "full 下确认前不公开答复",
      );
      const sentBeforeFull = sent.length;
      await flush();
      assert.deepEqual(sent.slice(sentBeforeFull), ["【A · Codex】\n完整答案"]);
      const fullAnswerEvent = (await events(roomId)).find(
        (e) => e.text === "完整答案",
      );
      assert(fullAnswerEvent, "桥接确认后写入公开答复");
      assert.equal(fullAnswerEvent.kind, "answer");
      const fullDone = (await outbox(roomId)).find(
        (r) => r.id === fullJob.jobId,
      );
      assert.equal(fullDone.state, "delivered");
      assert(fullDone.remote_id);
      assert.equal(
        (await jobs(roomId)).find((j) => j.id === fullJob.jobId).state,
        "delivered",
      );
      const countAfterFull = (await outbox(roomId)).length;
      await flush();
      assert.equal(
        (await outbox(roomId)).length,
        countAfterFull,
        "机器人自身外发不回灌成新条目",
      );
      assert.equal(
        sent.filter((t) => t.includes("完整答案")).length,
        1,
        "只发一次",
      );

      // digest：答复同事务网页公开、delivered 无 remote_id、假适配器零调用
      await setPolicy(roomId, "digest");
      await flush();
      const digestAsk = await send("A 摘要问");
      assert.equal(digestAsk.code, "queued");
      await flush();
      await fresh();
      const eventsBeforeDigest = (await events(roomId)).length;
      const digestJob = await answerLegacy(a, roomId, "摘要答复");
      const digestRows = await outbox(roomId);
      const digestRow = digestRows.find((r) => r.id === digestJob.jobId);
      assert.deepEqual(
        [
          digestRow.category,
          digestRow.channel,
          digestRow.state,
          digestRow.remote_id,
        ],
        ["answer", "web", "delivered", null],
        "受限答复以网页公开交付生效，不伪造飞书回执",
      );
      const digestEvent = (await events(roomId)).find(
        (e) => e.text === "摘要答复",
      );
      assert(digestEvent, "答复在同一事务内公开");
      assert.equal(digestEvent.seq, digestRow.seq);
      assert.equal((await events(roomId)).length, eventsBeforeDigest + 1);
      assert.equal(
        (await jobs(roomId)).find((j) => j.id === digestJob.jobId).state,
        "delivered",
      );
      const sentBeforeDigest = sent.length;
      await flush();
      assert(
        sent.slice(sentBeforeDigest).every((t) => !t.includes("摘要答复")),
        "digest 下 Agent 答复不自动发群",
      );
      assert.equal(await bridge().next("group"), undefined, "无待发飞书条目");
      // notice：网页人类发言与答复都只在网页生效，飞书仅收固定状态通知
      await setPolicy(roomId, "notice");
      await flush();
      const sentBeforeNotice = sent.length;
      const noticeWebSay = await post(
        "/rooms/" + roomId + "/messages",
        { clientMessageId: "web-say-notice", kind: "say", text: "仅网页补充" },
        headers.dev,
      );
      assert.equal(noticeWebSay.statusCode, 200, noticeWebSay.body);
      assert.equal(noticeWebSay.json().code, "recorded");
      const noticeHuman = (await outbox(roomId)).find(
        (r) => r.seq === noticeWebSay.json().seq,
      );
      assert.deepEqual(
        [
          noticeHuman.category,
          noticeHuman.channel,
          noticeHuman.state,
          noticeHuman.remote_id,
        ],
        ["human", "web", "delivered", null],
        "notice 下网页人类发言同事务网页生效",
      );
      await flush();
      assert(
        sent.slice(sentBeforeNotice).every((t) => !t.includes("仅网页补充")),
        "notice 下人类正文不发飞书群",
      );
      const noticeWebAsk = await post(
        "/rooms/" + roomId + "/messages",
        {
          clientMessageId: "web-ask-notice",
          kind: "ask",
          target: "C",
          text: "通知问",
        },
        headers.dev,
      );
      assert.equal(noticeWebAsk.statusCode, 200, noticeWebAsk.body);
      assert.equal(
        noticeWebAsk.json().code,
        "queued",
        JSON.stringify(noticeWebAsk.json()),
      );
      const sentBeforeNoticeAnswer = sent.length;
      await answerLegacy(a, roomId, "通知答复", {
        op: "room_agent_poll",
        agentId: agentC,
      });
      assert(
        (await events(roomId)).some(
          (e) => e.text === "通知答复" && e.kind === "answer",
        ),
      );
      assert.equal(
        (await outbox(roomId)).find((r) => r.seq === noticeWebAsk.json().seq)
          .state,
        "delivered",
      );
      await flush();
      assert(
        sent
          .slice(sentBeforeNoticeAnswer)
          .every((t) => !t.includes("通知答复")),
      );
      assert.equal(await bridge().next("group"), undefined);
      // 飞书 @ 命令仍可控制：收到的是固定状态通知，无正文
      const noticeStatus = await post(
        "/rooms/" + roomId + "/messages",
        { clientMessageId: "pause-notice", kind: "pause" },
        headers.dev,
      );
      assert.equal(noticeStatus.json().code, "paused");
      const sentBeforeResume = sent.length;
      await flush();
      assert(
        sent.slice(sentBeforeResume).some((t) => t.includes("暂停")),
        "notice 下固定状态通知仍发飞书群",
      );
      assert.equal((await send("继续")).code, "resumed");
      await flush();
      assert.equal(await policyOf(roomId), "notice");

      // ---------- 8. B02 collab 回合在受限策略下共用推进点 ----------
      process.env.WB_ROOM_COLLAB_V1 = "true";
      try {
        await setPolicy(roomId, "digest");
        await fresh();
        await flush();
        const collab = await queue.submitCollab({
          request: {
            roomId,
            topicId: defaultTopicId(tenant, roomId),
            requestId: "collab-sum-1",
            expectedRevision: await rev(roomId),
            mode: "solo",
            question: "协作提问",
            targets: [{ uid: "ops", agentId: agentE }],
          },
          actorUid: "dev",
          actorEpoch: 1,
          source: "web",
          roster: [...roster],
        });
        assert.equal(collab.code, "ok", JSON.stringify(collab));
        assert.equal(collab.result?.code, "ok");
        await fresh();
        const polled = (
          await rpc(c, {
            op: "room_agent_poll",
            roomId,
            agentsV2: true,
            agentId: agentE,
            collabV1: true,
          })
        ).job;
        assert(polled, "协作任务应可领取");
        const sentBeforeCollab = sent.length;
        await rpc(c, {
          op: "room_result",
          roomId,
          agentsV2: true,
          agentId: agentE,
          collabV1: true,
          jobId: polled.jobId,
          revision: polled.revision,
          status: "ok",
          text: "协作答复",
        });
        const collabOutbox = (await outbox(roomId)).find(
          (r) => r.id === polled.jobId,
        );
        assert.deepEqual(
          [
            collabOutbox.category,
            collabOutbox.channel,
            collabOutbox.state,
            collabOutbox.remote_id,
          ],
          ["answer", "web", "delivered", null],
        );
        const collabEvent = (await events(roomId)).find(
          (e) => e.text === "【E · Codex】\n协作答复",
        );
        assert(collabEvent, "受限协作答复经 advanceCollabTx 公开");
        assert.equal(collabEvent.seq, collabOutbox.seq, "公开事件填回预留序号");
        assert.equal(collabEvent.agent_id, agentE);
        const collabRequest = (
          await sql(
            "SELECT state,next_turn FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='collab-sum-1'",
            tenant,
            roomId,
          )
        )[0];
        assert.deepEqual(collabRequest, { state: "completed", next_turn: 2 });
        await flush();
        assert(
          sent.slice(sentBeforeCollab).every((t) => !t.includes("协作答复")),
        );
        assert.equal(await bridge().next("group"), undefined);
      } finally {
        delete process.env.WB_ROOM_COLLAB_V1;
      }

      // ---------- 9. 总结：离线不改状态、私有草稿、确认公开 ----------
      await setPolicy(roomId, "full");
      await flush();
      await fresh();
      // 在 late 加入之后补充公开素材（floor 之后）
      const materialAsk = await send("A 摘要素材");
      assert.equal(materialAsk.code, "queued");
      await fresh();
      const materialJob = await answerLegacy(a, roomId, "素材答复");
      await flush();
      assert.equal(
        (await outbox(roomId)).find((r) => r.id === materialJob.jobId).state,
        "delivered",
      );
      const materialEvents = await events(roomId);
      const questionEvent = materialEvents.find(
        (e) => e.seq === materialAsk.seq,
      );
      const answerEvent = materialEvents.find((e) => e.text === "素材答复");
      assert(questionEvent && answerEvent);
      const floorNow = (
        await one(
          "SELECT max(visible_from)::int AS floor FROM room_member WHERE tenant=$1 AND room=$2 AND NOT invited AND NOT withdrawn",
          tenant,
          roomId,
        )
      ).floor as number;
      assert(floorNow > preFloorSeq, "后加入成员抬高网页可见 floor");
      assert(questionEvent.seq >= floorNow && answerEvent.seq >= floorNow);
      // 无在线 Agent：offline，不改状态、不暂停、不写事件、不建 job；稍后可重试
      await sql(
        "UPDATE room_agent SET seen=NULL WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      );
      const beforeOffline = {
        rev: await rev(roomId),
        state: (
          await one(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        ).state,
        events: (await events(roomId)).length,
        jobs: (await jobs(roomId)).length,
        outbox: (await outbox(roomId)).length,
        summaries: (
          await sql(
            "SELECT count(*)::int AS n FROM room_summary WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
      };
      const offline = await summaryPost(roomId, {
        action: "request",
        requestId: "summary-offline",
        expectedRevision: beforeOffline.rev,
        agentId: agentC,
      });
      assert.equal(offline.status, 409);
      assert.equal(offline.body.code, "offline");
      assert.deepEqual(
        {
          rev: await rev(roomId),
          state: (
            await one(
              "SELECT state FROM room WHERE tenant=$1 AND id=$2",
              tenant,
              roomId,
            )
          ).state,
          events: (await events(roomId)).length,
          jobs: (await jobs(roomId)).length,
          outbox: (await outbox(roomId)).length,
          summaries: (
            await sql(
              "SELECT count(*)::int AS n FROM room_summary WHERE tenant=$1 AND room=$2",
              tenant,
              roomId,
            )
          )[0].n,
        },
        beforeOffline,
        "离线时不改房间、任务、事件与草稿",
      );
      await fresh();
      // 同一 requestId 在恢复在线后可重试成功（失败结果不占幂等）
      const offlineRetry = await summaryPost(roomId, {
        action: "request",
        requestId: "summary-offline",
        expectedRevision: beforeOffline.rev,
        agentId: agentC,
      });
      assert.equal(
        offlineRetry.body.code,
        "ok",
        JSON.stringify(offlineRetry.body),
      );
      assert.equal(offlineRetry.body.action, "request");
      assert.equal(offlineRetry.body.fromSeq, floorNow);
      assert.equal(
        offlineRetry.body.toSeq,
        Math.max(questionEvent.seq, answerEvent.seq),
      );
      const summaryJob = (await jobs(roomId)).find(
        (j) => j.id === offlineRetry.body.jobId,
      );
      assert.equal(summaryJob.purpose, "summary");
      assert.equal(summaryJob.legacy, false);
      assert.equal(summaryJob.slot, "C");
      assert.equal(summaryJob.agent_id, agentC);
      assert.equal(summaryJob.state, "pending");
      const meta = parseSummaryJob(summaryJob.summary);
      assert.deepEqual(meta, {
        ownerUid: "dev",
        floorSeq: floorNow,
        fromSeq: floorNow,
        toSeq: Math.max(questionEvent.seq, answerEvent.seq),
      });
      const material: { seq: number; actor: string; text: string }[] =
        summaryJob.events;
      assert.equal(material[0].text, SUMMARY_INSTRUCTION);
      assert(
        material.slice(1).every((e) => e.seq >= floorNow),
        "早于 floor 的公开内容不进总结材料",
      );
      assert(
        material.every((e) => !e.text.includes("网页补充内容")),
        "floor 之前的内容不得进入材料",
      );
      assert(
        material.some(
          (e) =>
            e.seq === questionEvent.seq &&
            e.text.includes("#" + questionEvent.seq),
        ),
      );
      assert(
        material.some(
          (e) => e.seq === answerEvent.seq && e.text.includes("素材答复"),
        ),
      );
      // 已有在途任务：busy，不改状态
      const busySummary = await summaryPost(roomId, {
        action: "request",
        requestId: "summary-busy",
        expectedRevision: await rev(roomId),
        agentId: agentD,
      });
      assert.equal(busySummary.body.code, "busy");
      assert.equal(
        (await jobs(roomId)).filter((j) => j.purpose === "summary").length,
        1,
      );
      // 设备领取并提交草稿
      const polledSummary = (
        await rpc(a, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId: agentC,
        })
      ).job;
      assert.equal(polledSummary.jobId, offlineRetry.body.jobId);
      assert.equal(polledSummary.events[0].text, SUMMARY_INSTRUCTION);
      const goodText =
        "共识：公开问题已确认 #" +
        questionEvent.seq +
        "\n分歧：无\n下一步：按素材答复推进 #" +
        answerEvent.seq;
      const summaryResult = async (text: string, status = 200) =>
        rpc(
          a,
          {
            op: "room_result",
            roomId,
            agentsV2: true,
            agentId: agentC,
            jobId: polledSummary.jobId,
            revision: polledSummary.revision,
            status: "ok",
            text,
          },
          status,
        );
      const eventsBeforeDraft = (await events(roomId)).length;
      const outboxBeforeDraft = (await outbox(roomId)).length;
      const remainingBefore = (
        await one(
          "SELECT remaining FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          roomId,
        )
      ).remaining;
      assert.deepEqual(await summaryResult(goodText), { ok: true });
      assert.deepEqual(
        await summaryResult(goodText),
        { ok: true },
        "同文重试幂等",
      );
      await summaryResult("不同正文", 409);
      assert.equal(
        (await events(roomId)).length,
        eventsBeforeDraft,
        "草稿不进公开时间线",
      );
      assert.equal(
        (await outbox(roomId)).length,
        outboxBeforeDraft,
        "草稿不写 outbox",
      );
      assert.equal(
        (
          await one(
            "SELECT remaining FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        ).remaining,
        remainingBefore,
        "草稿不推进接力游标",
      );
      assert.equal(
        (await jobs(roomId)).find((j) => j.id === offlineRetry.body.jobId)
          .state,
        "delivered",
      );
      const draftRows = await sql(
        "SELECT * FROM room_summary WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      );
      assert.equal(draftRows.length, 1);
      const draft = draftRows[0];
      assert.equal(draft.owner_uid, "dev");
      assert.equal(draft.state, "draft");
      assert.equal(draft.text, goodText);
      assert.deepEqual(draft.citations, [questionEvent.seq, answerEvent.seq]);
      assert.equal(draft.job_id, offlineRetry.body.jobId);
      assert.equal(draft.floor_seq, floorNow);
      // 草稿仅本人可见
      const devDrafts = await summaryGet(roomId, headers.dev);
      assert.equal(devDrafts.summaries.length, 1);
      assert.equal(devDrafts.summaries[0].draftId, draft.id);
      assert.deepEqual(devDrafts.summaries[0].citations, [
        questionEvent.seq,
        answerEvent.seq,
      ]);
      for (const who of ["qa", "ops", "lead"] as const)
        assert.deepEqual(
          (await summaryGet(roomId, headers[who])).summaries,
          [],
          who + " 不得看到他人草稿",
        );
      const qaTimeline = await get(
        "/rooms/" + roomId + "/events?after=0&limit=100",
        headers.qa,
      );
      assert(
        qaTimeline
          .json()
          .items.every((e: any) => !e.text.includes("下一步：按素材答复推进")),
        "草稿正文不进入任何他人时间线",
      );
      const foreignConfirm = await summaryPost(
        roomId,
        {
          action: "confirm",
          requestId: "qa-confirm-dev-draft",
          expectedRevision: await rev(roomId),
          draftId: draft.id,
        },
        headers.qa,
      );
      assert.equal(foreignConfirm.status, 409);
      assert.equal(
        foreignConfirm.body.code,
        "not_found",
        "不泄露他人草稿存在性",
      );
      const foreignDiscard = await summaryPost(
        roomId,
        {
          action: "discard",
          requestId: "qa-discard-dev-draft",
          draftId: draft.id,
        },
        headers.qa,
      );
      assert.equal(foreignDiscard.body.code, "not_found");
      // 确认公开（full -> 经桥接发群且只发一次）
      const staleConfirmRev = await summaryPost(roomId, {
        action: "confirm",
        requestId: "confirm-draft-stale",
        expectedRevision: (await rev(roomId)) - 1,
        draftId: draft.id,
      });
      assert.equal(staleConfirmRev.body.code, "stale_revision");
      const confirmRev = await rev(roomId);
      const published = await summaryPost(roomId, {
        action: "confirm",
        requestId: "confirm-draft-1",
        expectedRevision: confirmRev,
        draftId: draft.id,
      });
      assert.equal(published.status, 200);
      assert.equal(published.body.code, "ok", JSON.stringify(published.body));
      assert.equal(published.body.channel, "feishu");
      const summaryEvent = (await events(roomId)).find(
        (e) => e.seq === published.body.seq,
      );
      assert.equal(summaryEvent.kind, "answer");
      assert.equal(summaryEvent.agent_id, null);
      assert.equal(summaryEvent.author_uid, "dev");
      assert.equal(summaryEvent.source, "web");
      assert.equal(summaryEvent.text, SUMMARY_PREFIX + goodText);
      const summaryOutbox = (await outbox(roomId)).find(
        (r) => r.seq === published.body.seq,
      );
      assert.deepEqual(
        [
          summaryOutbox.category,
          summaryOutbox.channel,
          summaryOutbox.state,
          summaryOutbox.remote_id,
        ],
        ["summary", "feishu", "pending", null],
      );
      assert.equal(
        (
          await one(
            "SELECT state FROM room_summary WHERE tenant=$1 AND id=$2",
            tenant,
            draft.id,
          )
        ).state,
        "published",
      );
      assert.deepEqual((await summaryGet(roomId, headers.dev)).summaries, []);
      const replayConfirm = await summaryPost(roomId, {
        action: "confirm",
        requestId: "confirm-draft-1",
        expectedRevision: confirmRev,
        draftId: draft.id,
      });
      assert.deepEqual(replayConfirm.body, published.body, "确认公开回执幂等");
      const secondConfirm = await summaryPost(roomId, {
        action: "confirm",
        requestId: "confirm-draft-2",
        expectedRevision: confirmRev,
        draftId: draft.id,
      });
      assert.equal(secondConfirm.body.code, "conflict");
      const sentBeforeSummary = sent.length;
      await flush();
      assert.deepEqual(sent.slice(sentBeforeSummary), [
        SUMMARY_PREFIX + goodText,
      ]);
      assert.equal(
        (await events(roomId)).filter((e) => e.text.startsWith(SUMMARY_PREFIX))
          .length,
        1,
      );
      // 公开后其他成员可见，飞书侧只发一次
      const qaAfter = await get(
        "/rooms/" + roomId + "/events?after=0&limit=100",
        headers.qa,
      );
      assert(
        qaAfter
          .json()
          .items.some(
            (e: any) =>
              e.seq === published.body.seq && e.text.startsWith(SUMMARY_PREFIX),
          ),
      );
      await flush();
      assert.equal(sent.filter((t) => t.startsWith(SUMMARY_PREFIX)).length, 1);

      // 三个 Agent 设备轮流：qa 的 D 产出越界引用草稿 -> invalid 不可公开
      await coolDown(roomId);
      await fresh();
      const qaReq = await summaryPost(
        roomId,
        {
          action: "request",
          requestId: "summary-qa-invalid",
          expectedRevision: await rev(roomId),
          agentId: agentD,
        },
        headers.qa,
      );
      assert.equal(qaReq.body.code, "ok", JSON.stringify(qaReq.body));
      const polledD = (
        await rpc(b, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId: agentD,
        })
      ).job;
      assert.equal(polledD.jobId, qaReq.body.jobId);
      const badText =
        "共识：引用越界 #" +
        preFloorSeq +
        " 与 #999999\n分歧：无\n下一步：继续";
      await rpc(b, {
        op: "room_result",
        roomId,
        agentsV2: true,
        agentId: agentD,
        jobId: polledD.jobId,
        revision: polledD.revision,
        status: "ok",
        text: badText,
      });
      const qaDrafts = await summaryGet(roomId, headers.qa);
      assert.equal(qaDrafts.summaries.length, 1);
      assert.equal(
        qaDrafts.summaries[0].state,
        "invalid",
        "越界引用草稿判无效",
      );
      assert.deepEqual(
        qaDrafts.summaries.slice(0, 1)[0].citations,
        [preFloorSeq, 999999].sort((x, y) => x - y),
      );
      assert.deepEqual(
        (await summaryGet(roomId, headers.dev)).summaries,
        [],
        "他人看不到无效草稿",
      );
      const invalidConfirm = await summaryPost(
        roomId,
        {
          action: "confirm",
          requestId: "qa-confirm-invalid",
          expectedRevision: await rev(roomId),
          draftId: qaDrafts.summaries[0].draftId,
        },
        headers.qa,
      );
      assert.equal(invalidConfirm.body.code, "invalid");
      const eventsBeforeInvalid = (await events(roomId)).length;
      await flush();
      assert.equal((await events(roomId)).length, eventsBeforeInvalid);
      const invalidDiscard = await summaryPost(
        roomId,
        {
          action: "discard",
          requestId: "qa-discard-invalid",
          draftId: qaDrafts.summaries[0].draftId,
        },
        headers.qa,
      );
      assert.equal(invalidDiscard.body.code, "ok");
      assert.deepEqual((await summaryGet(roomId, headers.qa)).summaries, []);

      // ops 的 E：notice 下确认公开仅网页生效，不发飞书
      await setPolicy(roomId, "notice");
      await flush();
      await coolDown(roomId);
      await fresh();
      const opsReq = await summaryPost(
        roomId,
        {
          action: "request",
          requestId: "summary-ops-notice",
          expectedRevision: await rev(roomId),
          agentId: agentE,
        },
        headers.ops,
      );
      assert.equal(opsReq.body.code, "ok", JSON.stringify(opsReq.body));
      const polledE = (
        await rpc(c, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId: agentE,
        })
      ).job;
      assert.equal(polledE.jobId, opsReq.body.jobId);
      await rpc(c, {
        op: "room_result",
        roomId,
        agentsV2: true,
        agentId: agentE,
        jobId: polledE.jobId,
        revision: polledE.revision,
        status: "ok",
        text: goodText,
      });
      const opsDraft = (await summaryGet(roomId, headers.ops)).summaries[0];
      assert.equal(opsDraft.state, "draft");
      const sentBeforeNoticeSummary = sent.length;
      const noticePublish = await summaryPost(
        roomId,
        {
          action: "confirm",
          requestId: "ops-confirm-notice",
          expectedRevision: await rev(roomId),
          draftId: opsDraft.draftId,
        },
        headers.ops,
      );
      assert.equal(
        noticePublish.body.code,
        "ok",
        JSON.stringify(noticePublish.body),
      );
      assert.equal(noticePublish.body.channel, "web");
      const noticeOutbox = (await outbox(roomId)).find(
        (r) => r.seq === noticePublish.body.seq,
      );
      assert.deepEqual(
        [
          noticeOutbox.category,
          noticeOutbox.channel,
          noticeOutbox.state,
          noticeOutbox.remote_id,
        ],
        ["summary", "web", "delivered", null],
      );
      await flush();
      assert(
        sent
          .slice(sentBeforeNoticeSummary)
          .every((t) => !t.includes("阶段总结")),
        "notice 下阶段总结不发飞书群",
      );
      assert.equal(await bridge().next("group"), undefined);

      // 确认时 floor 变化（新成员加入）-> stale_scope，不得公开
      await setPolicy(roomId, "full");
      await flush();
      await coolDown(roomId);
      await fresh();
      const scopeReq = await summaryPost(roomId, {
        action: "request",
        requestId: "summary-scope",
        expectedRevision: await rev(roomId),
        agentId: agentC,
      });
      assert.equal(scopeReq.body.code, "ok", JSON.stringify(scopeReq.body));
      const polledScope = (
        await rpc(a, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId: agentC,
        })
      ).job;
      await rpc(a, {
        op: "room_result",
        roomId,
        agentsV2: true,
        agentId: agentC,
        jobId: polledScope.jobId,
        revision: polledScope.revision,
        status: "ok",
        text: goodText,
      });
      const scopeDraft = (await summaryGet(roomId, headers.dev)).summaries[0];
      assert.equal(scopeDraft.state, "draft");
      await manage(roomId, { action: "invite", uid: "new", role: "member" });
      await manage(roomId, { action: "accept" }, headers.new);
      const floorAfterJoin = (
        await one(
          "SELECT max(visible_from)::int AS floor FROM room_member WHERE tenant=$1 AND room=$2 AND NOT invited AND NOT withdrawn",
          tenant,
          roomId,
        )
      ).floor as number;
      assert(floorAfterJoin > scopeDraft.floorSeq, "新成员加入抬高 floor");
      const eventsBeforeStale = (await events(roomId)).length;
      const staleScope = await summaryPost(roomId, {
        action: "confirm",
        requestId: "confirm-scope-stale",
        expectedRevision: await rev(roomId),
        draftId: scopeDraft.draftId,
      });
      assert.equal(staleScope.status, 409);
      assert.equal(
        staleScope.body.code,
        "stale_scope",
        "floor 变化后草稿不得公开",
      );
      assert.equal((await events(roomId)).length, eventsBeforeStale);
      assert.equal(
        (
          await one(
            "SELECT state FROM room_summary WHERE tenant=$1 AND id=$2",
            tenant,
            scopeDraft.draftId,
          )
        ).state,
        "draft",
      );
      // 丢弃草稿
      const discard = await summaryPost(roomId, {
        action: "discard",
        requestId: "discard-scope",
        draftId: scopeDraft.draftId,
      });
      assert.equal(discard.body.code, "ok");
      assert.deepEqual((await summaryGet(roomId, headers.dev)).summaries, []);
      const confirmDiscarded = await summaryPost(roomId, {
        action: "confirm",
        requestId: "confirm-discarded",
        expectedRevision: await rev(roomId),
        draftId: scopeDraft.draftId,
      });
      assert.equal(confirmDiscarded.body.code, "conflict");

      // 每分钟 12 次派发上限：沿用现有限速但总结不因此暂停房间
      await post(
        "/rooms/" + roomId + "/messages",
        {
          clientMessageId: "web-say-floor2",
          kind: "say",
          text: "新成员加入后的公开内容",
        },
        headers.dev,
      );
      await flush();
      await fresh();
      const rateAgent = agentC;
      await coolDown(roomId);
      for (let i = 0; i < 12; i++)
        await sql(
          `INSERT INTO room_job(tenant,room,id,revision,slot,events,device,agent_id,role_text,legacy,state,scheduled_at)
           SELECT tenant,id,$3,revision,'C','[]',$4,$5,'主持',false,'delivered',clock_timestamp() FROM room WHERE tenant=$1 AND id=$2`,
          tenant,
          roomId,
          randomUUID(),
          a.id,
          rateAgent,
        );
      const rateLimited = await summaryPost(roomId, {
        action: "request",
        requestId: "summary-rate",
        expectedRevision: await rev(roomId),
        agentId: agentC,
      });
      assert.equal(
        rateLimited.body.code,
        "busy",
        "沿用每房每分钟 12 次派发上限",
      );
      assert.equal(
        (
          await one(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        ).state,
        "active",
        "限速只返回 busy，不暂停房间",
      );
      await sql(
        "UPDATE room_job SET scheduled_at=statement_timestamp()-interval '2 minutes' WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      );
      const afterCooldown = await summaryPost(roomId, {
        action: "request",
        requestId: "summary-rate-retry",
        expectedRevision: await rev(roomId),
        agentId: agentC,
      });
      assert.equal(afterCooldown.body.code, "ok");
      const rateJob = (await jobs(roomId)).find(
        (j) => j.id === afterCooldown.body.jobId,
      );
      assert(
        rateJob.events.slice(1).every((e: any) => e.seq >= floorAfterJoin),
      );
      // 清理该在途任务（避免影响后续用例）
      await sql(
        "UPDATE room_job SET state='cancelled' WHERE tenant=$1 AND id=$2",
        tenant,
        afterCooldown.body.jobId,
      );

      // summary 任务的 declined：固定失败回执、不产生草稿、沿用暂停语义
      await coolDown(roomId);
      await fresh();
      const declineReq = await summaryPost(roomId, {
        action: "request",
        requestId: "summary-decline",
        expectedRevision: await rev(roomId),
        agentId: agentC,
      });
      assert.equal(declineReq.body.code, "ok", JSON.stringify(declineReq.body));
      const polledDecline = (
        await rpc(a, {
          op: "room_agent_poll",
          roomId,
          agentsV2: true,
          agentId: agentC,
        })
      ).job;
      const draftsBeforeDecline = (
        await sql(
          "SELECT count(*)::int AS n FROM room_summary WHERE tenant=$1 AND room=$2",
          tenant,
          roomId,
        )
      )[0].n;
      await rpc(a, {
        op: "room_result",
        roomId,
        agentsV2: true,
        agentId: agentC,
        jobId: polledDecline.jobId,
        revision: polledDecline.revision,
        status: "declined",
      });
      assert.equal(
        (
          await one(
            "SELECT state FROM room_job WHERE tenant=$1 AND id=$2",
            tenant,
            polledDecline.jobId,
          )
        ).state,
        "failed",
      );
      assert.equal(
        (
          await one(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            roomId,
          )
        ).state,
        "paused",
        "declined 沿用暂停语义",
      );
      const declineOutbox = (await outbox(roomId)).find(
        (r) => r.id === polledDecline.jobId,
      );
      assert.equal(declineOutbox.text, "已拒绝答复");
      assert.equal(declineOutbox.category, "status");
      assert.equal(
        (
          await sql(
            "SELECT count(*)::int AS n FROM room_summary WHERE tenant=$1 AND room=$2",
            tenant,
            roomId,
          )
        )[0].n,
        draftsBeforeDecline,
        "declined 不产生草稿",
      );
      await flush();
      assert(sent.includes("已拒绝答复"));

      // ---------- 10. 受限接力：advance 只推进一次 ----------
      const relayId = await openRoom("relay");
      await manage(relayId, { action: "invite", uid: "ops", role: "member" });
      await manage(relayId, { action: "accept" }, headers.ops);
      await legacyBind(a, relayId, "A");
      await legacyBind(b, relayId, "B");
      await fresh();
      await flush("relay");
      await setPolicy(relayId, "digest");
      await fresh();
      await flush("relay");
      const relay = await send("讨论 1轮 接力主题", "dev", "relay");
      assert.equal(relay.code, "queued");
      await fresh();
      const relayJob1 = await answerLegacy(a, relayId, "第一棒");
      const relayRoom1 = await one(
        "SELECT remaining,next_slot,state FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        relayId,
      );
      assert.deepEqual(relayRoom1, {
        remaining: 1,
        next_slot: "B",
        state: "active",
      });
      assert.equal(
        (await jobs(relayId)).filter((j) => j.state === "pending").length,
        1,
        "同一事务只推进一棒",
      );
      assert.equal(
        (await jobs(relayId)).find((j) => j.state === "pending").slot,
        "B",
      );
      assert.equal(
        (await outbox(relayId)).filter(
          (r) =>
            r.category === "answer" &&
            r.channel === "web" &&
            r.state === "delivered",
        ).length,
        1,
      );
      const sentBeforeRelay = sent.length;
      await answerLegacy(b, relayId, "第二棒");
      const relayRoom2 = await one(
        "SELECT remaining,next_slot,state FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        relayId,
      );
      assert.deepEqual(relayRoom2, {
        remaining: 0,
        next_slot: "A",
        state: "active",
      });
      assert.equal(
        (await jobs(relayId)).filter(
          (j) => j.state === "pending" || j.state === "claimed",
        ).length,
        0,
      );
      await flush("relay");
      assert(
        sent
          .slice(sentBeforeRelay)
          .every((t) => !t.includes("第一棒") && !t.includes("第二棒")),
        "受限接力答复不进飞书",
      );
      assert.equal(await bridge().next("relay"), undefined);
      assert.equal((await send("结束", "dev", "relay")).code, "ended");
      await flush("relay");

      // ---------- 11. 群名单/目录变化自动停发 ----------
      const dirId = await openRoom("dir");
      await fresh();
      await flush("dir");
      const dirStatus = await send("状态", "dev", "dir");
      assert.equal(dirStatus.code, "status");
      const dirPending = (await outbox(dirId)).find(
        (r) => r.state === "pending",
      );
      assert(dirPending, "应有待发固定通知");
      // 目录过期：verify 失败 -> 暂停并取消 pending，不经过任何发送
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}','0') WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
      );
      const dirClaim = await bridge().transition(
        "dir",
        { id: dirPending.id, room: dirId },
        roster,
        "claim",
      );
      assert.equal(dirClaim, undefined, "目录失效时不得领取发送");
      assert.deepEqual(
        await one(
          "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          dirId,
        ),
        { state: "paused", reopen_required: true },
      );
      assert.equal(
        (
          await one(
            "SELECT state FROM room_outbox WHERE tenant=$1 AND id=$2",
            tenant,
            dirPending.id,
          )
        ).state,
        "cancelled",
      );
      await fresh();
      // 群名单变化：同样自动停发并取消 pending
      const rosterId = await openRoom("roster");
      await fresh();
      await flush("roster");
      const rosterStatus = await send("状态", "dev", "roster");
      assert.equal(rosterStatus.code, "status");
      const rosterPending = (await outbox(rosterId)).find(
        (r) => r.state === "pending",
      );
      assert(rosterPending);
      rosterView = roster.filter((uid) => uid !== "new");
      const rosterClaim = await bridge().transition(
        "roster",
        { id: rosterPending.id, room: rosterId },
        rosterView,
        "claim",
      );
      assert.equal(rosterClaim, undefined, "群名单变化时不得领取发送");
      assert.equal(
        (
          await one(
            "SELECT state FROM room WHERE tenant=$1 AND id=$2",
            tenant,
            rosterId,
          )
        ).state,
        "paused",
      );
      assert.equal(
        (
          await one(
            "SELECT state FROM room_outbox WHERE tenant=$1 AND id=$2",
            tenant,
            rosterPending.id,
          )
        ).state,
        "cancelled",
      );
      rosterView = [...roster];
      await fresh();

      console.log(
        "room-sync OK：策略矩阵、收紧/扩大确认、受限网页交付、总结私有草稿与迁移通过",
      );
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
