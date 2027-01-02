import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Page,
} from "playwright-core";
import { cluster, port } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import {
  RETURN_REF_KEEP,
  RETURN_REF_TTL_MS,
  RoomReturns,
  installUrl,
  returnEnabled,
  returnRefFormat,
  returnRefPattern,
} from "../packages/db/room-return.ts";
import { invitationsEnabled } from "../packages/db/room-invitations.ts";
import {
  FEISHU_PRIVATE_CAPABILITIES,
  roomFeishu,
} from "../packages/adapters/room-feishu.ts";
import {
  GROUP_ENTRY_PRIVATE_TEXT,
  GROUP_ENTRY_QUESTION,
  groupEntryNotices,
  groupEntryPrompts,
} from "../packages/db/room-entry.ts";
import {
  installEntryOf,
  nextStepText,
  returnNotices,
} from "../apps/web/RoomInbox.tsx";

// B12 (#165)：本人邀请从群或网页回到原题 + 飞书私有操作能力核实。
// 离线断言（纯函数、文案、能力声明、文档）+ 隔离 PostgreSQL 真实服务端 API +
// 真实浏览器（playwright-core）1440/360 走查与截图。全部为虚构 uid、文本与数据；
// 不连接真实飞书、真实租户或真实设备（本测试全程不创建任何设备行）。

const distIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));
if (!existsSync(distIndex))
  throw new Error("Web bundle missing: run `npm run build` before room-return");
process.env.WB_SHARE_MODE ??= "strict";

// ---------- 固定虚构文本 ----------
const Q_MAIN = "定位主场景问题-165：周四评审在上午还是下午？";
const Q_EXP = "邀请过期场景问题-165：评审名单确认？";
const Q_REFEXP = "引用过期场景问题-165：会议地点确认？";
const Q_ENDED = "已结束房间问题-165：结项确认？";
const Q_REOPEN = "需重开房问题-165：返工确认？";
const Q_MANAGED = "托管房间问题-165：复核确认？";
const Q_ACCEPT = "尚未接受邀请问题-165：参与确认？";
const Q_REVOKE = "撤权场景问题-165：权限确认？";
const Q_STALE = "目录核对场景问题-165：同步确认？";
const Q_PAUSED = "暂停场景问题-165：继续确认？";
const Q_UI = "网页定位走查-165：请确认评审时间与地点";
const Q_INSTALL = "安装入口走查-165：请确认桌面端安装方式";
const TOPIC_UI = "待办话题-165";
const DRAFT_UI = "qa 网页草稿-165-定位前";
const REPLY_UI = "qa 手写公开回复-165：周四上午十点，三楼会议室。";
const REPLY_STALE = "旧版本答复不应发布-165";
const REPLY_MAIN = "qa 本人网页答复-165-主场景：周四上午。";
const REPLY_EXP = "邀请过期答复不应发布-165";
const REPLY_PAUSED = "暂停房间答复不应发布-165";

type Headers = Record<string, string>;

const envKeys = [
  "WB_ROOM_ENABLED",
  "WB_ROOM_COLLAB_V1",
  "WB_ROOM_AGENTS_V2",
  "WB_ROOM_INSTALL_URL",
] as const;
const savedEnv = Object.fromEntries(
  envKeys.map((key) => [key, process.env[key]]),
) as Record<(typeof envKeys)[number], string | undefined>;
function restoreEnv() {
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

// ========== 0. 离线纯函数、文案、飞书能力声明与文档 ==========
assert.equal(RETURN_REF_TTL_MS, 30 * 60 * 1000);
assert.equal(RETURN_REF_KEEP, 5);
assert.equal(returnRefFormat, "rr_[A-Za-z0-9_-]{32}");
assert.equal(returnRefPattern.source, "^rr_[A-Za-z0-9_-]{32}$");
for (const good of [
  "rr_" + "A".repeat(32),
  "rr_" + "aB09_-".repeat(5) + "xy",
  "rr_" + randomBytes(24).toString("base64url"),
])
  assert(returnRefPattern.test(good), "合法引用应匹配: " + good);
for (const bad of [
  "rr_" + "A".repeat(31),
  "rr_" + "A".repeat(33),
  "rr_" + "A".repeat(31) + "=",
  "rr_" + "A".repeat(31) + ".",
  "r_" + "A".repeat(32),
  "rr_" + "A".repeat(31) + " ",
  "RR_" + "A".repeat(32),
  " rr_" + "A".repeat(32),
  "",
])
  assert(!returnRefPattern.test(bad), "非法引用应拒绝: " + JSON.stringify(bad));

// 开关：与 B06 邀请同一交集，不新增开关
const onEnv = { WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true" };
assert.equal(returnEnabled(onEnv), true);
assert.equal(returnEnabled(onEnv), invitationsEnabled(onEnv));
for (const off of [
  {},
  { WB_ROOM_ENABLED: "true" },
  { WB_ROOM_COLLAB_V1: "true" },
  {
    WB_ROOM_COLLAB_V1: "true",
    WB_ROOM_ENABLED: "true",
    WB_ROOM_AGENTS_V2: "false",
  },
  { WB_ROOM_COLLAB_V1: "TRUE", WB_ROOM_ENABLED: "true" },
  { WB_ROOM_COLLAB_V1: "true", WB_ROOM_ENABLED: "true " },
] as Record<string, string | undefined>[])
  assert.equal(returnEnabled(off), false, JSON.stringify(off));

// 安装入口：只接受绝对 https、无凭据、无空白/控制字符、≤512；非法按未配置
assert.equal(installUrl({}), undefined);
assert.equal(installUrl({ WB_ROOM_INSTALL_URL: "" }), undefined);
assert.equal(
  installUrl({ WB_ROOM_INSTALL_URL: "https://install.example.invalid/halo" }),
  "https://install.example.invalid/halo",
);
const longest = "https://install.example.invalid/" + "a".repeat(480);
assert.equal(installUrl({ WB_ROOM_INSTALL_URL: longest }), longest);
for (const bad of [
  "http://install.example.invalid/halo/desktop",
  "javascript:alert(1)",
  "ftp://install.example.invalid/halo",
  "https://user:pass@install.example.invalid/halo",
  "https://install.example.invalid/halo desktop",
  " https://install.example.invalid/halo",
  "https://install.example.invalid/halo\u0000",
  "https://install.example.invalid/halo\n",
  "https://install.example.invalid/" + "a".repeat(600),
  "not a url",
  "//install.example.invalid/halo",
  "https://",
])
  assert.equal(
    installUrl({ WB_ROOM_INSTALL_URL: bad }),
    undefined,
    "非法安装地址应按未配置: " + JSON.stringify(bad),
  );

// 集中文案（供界面与测试直接断言）
assert.deepEqual(returnNotices, {
  accept: "尚未接受房间邀请：请先在「待接受的邀请」中点接受邀请，再回到原题。",
  stale:
    "成员或目录信息正在核对，房间可能已暂停：请稍后重试，或联系房主重新开房。",
  locked: "房间已结束、已过期或需房主重新开房；公开记录仍可在协作室只读查看。",
  expired: "定位引用已过期：请在本人待办中重新点「回到原题」。",
  failed: "定位已失效或无权使用：请在本人待办中重新进入；不要转发定位引用。",
  issueFailed: "定位入口未开放或待办已失效，请刷新后重试",
  entryMissing: "未配置安装入口，请联系管理员获取员工可访问的安装方式",
  privateNote:
    "飞书群内不提供私有按钮；私有动作只能在已登录网页或桌面待办由本人完成，不请他人代按。",
});
assert.equal(
  nextStepText("pending"),
  "下一步：点回到原题查看公开原文，再本人回复或稍后/不参与",
);
assert.equal(nextStepText("later"), nextStepText("pending"));
assert.equal(
  nextStepText("accepted"),
  "下一步：点回到原题查看公开原文，再本人回复或撤回",
);
for (const state of ["declined", "withdrawn", "done", "expired"] as const)
  assert.equal(nextStepText(state), "无需再处理", state);
assert.deepEqual(installEntryOf({}), { status: "none" });
assert.deepEqual(installEntryOf(undefined), { status: "none" });
assert.deepEqual(installEntryOf({ install: 42 }), { status: "none" });
assert.deepEqual(installEntryOf({ install: "http://x.invalid/a" }), {
  status: "none",
});
assert.deepEqual(installEntryOf({ install: "https://x.invalid/a" }), {
  status: "ready",
  url: "https://x.invalid/a",
});
assert.deepEqual(installEntryOf({ install: "javascript:alert(1)" }), {
  status: "none",
});

// 飞书私有操作能力：三项均未验证 → 适配器显式只读声明全部关闭、已冻结、无开关
assert.deepEqual(Object.keys(FEISHU_PRIVATE_CAPABILITIES).sort(), [
  "cardCallbackIdentity",
  "groupCardPrivate",
  "quotedBodyRead",
]);
for (const value of Object.values(FEISHU_PRIVATE_CAPABILITIES))
  assert.equal(value, false);
assert.equal(Object.isFrozen(FEISHU_PRIVATE_CAPABILITIES), true);
const feishuSource = readFileSync("packages/adapters/room-feishu.ts", "utf8");
for (const forbidden of ["interactive", "card.action", "CardActionHandler"])
  assert(
    !feishuSource.includes(forbidden),
    "适配器源码不应出现卡片/回调片段: " + forbidden,
  );
// 适配器返回对象的键集合与既有测试一致：不新增卡片、回调或引用正文读取
const fakeFeishu = roomFeishu(async () => {}, {
  env: {
    FEISHU_APP_ID: "cli_1111111111111111",
    FEISHU_APP_SECRET: "fake-secret",
    FEISHU_ID_FIELD: "user_id",
    WB_ROOM_TENANT_KEY: "fake-tenant",
    WB_ROOM_CHAT_IDS: "oc_test",
    WB_ROOM_BOT_OPEN_ID: "ou_bot",
  },
});
assert.deepEqual(Object.keys(fakeFeishu).sort(), [
  "inChat",
  "listMembers",
  "sendDirect",
  "sendText",
  "start",
  "stop",
]);
for (const fn of Object.values(fakeFeishu)) assert.equal(typeof fn, "function");
// 群内固定文案不含任何可消费的私人令牌、链接、路由或 UUID
const uuidPattern =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const groupTexts = [
  GROUP_ENTRY_QUESTION,
  GROUP_ENTRY_PRIVATE_TEXT,
  ...Object.values(groupEntryNotices),
  ...Object.values(groupEntryPrompts),
];
for (const text of groupTexts) {
  assert(!text.includes("rr_"), "群内文案不得含定位引用: " + text);
  assert(!/https?:\/\//i.test(text), "群内文案不得含链接: " + text);
  assert(!text.includes("/rooms"), "群内文案不得含路由: " + text);
  assert(!uuidPattern.test(text), "群内文案不得含 UUID: " + text);
}
// 文档：能力核对、恢复字段与回退
const feishuDoc = readFileSync("docs/room-feishu.md", "utf8");
for (const word of [
  "## 群内私有操作能力核对与安装入口（B12 #165）",
  "群卡片私有可见性",
  "回调身份",
  "引用正文",
  "WB_ROOM_INSTALL_URL",
])
  assert(feishuDoc.includes(word), "docs/room-feishu.md 应包含 " + word);
const collabDoc = readFileSync("docs/room-collab.md", "utf8");
assert(collabDoc.includes("## 本人待办定位引用与恢复（B12 #165）"));
for (const word of ["恢复查找字段", "无客户端唤起", "重入", "草稿只留本机"])
  assert(collabDoc.includes(word), "docs/room-collab.md 应包含 " + word);
for (const token of ["不接生产路由", "不新增迁移"])
  assert(
    collabDoc.includes(token),
    "docs/room-collab.md 既有 token 应保留: " + token,
  );
const webDoc = readFileSync("docs/room-web.md", "utf8");
assert(webDoc.includes("## 本人待办定位引用（B12 #165）"));
for (const word of ["/rooms/return/entry", "/rooms/return?ref=", "400", "404"])
  assert(webDoc.includes(word), "docs/room-web.md 应包含 " + word);
assert(
  /^WB_ROOM_INSTALL_URL=$/m.test(readFileSync(".env.example", "utf8")),
  ".env.example 应登记 WB_ROOM_INSTALL_URL=",
);
assert(
  readFileSync("docs/部署与恢复.md", "utf8").includes("WB_ROOM_INSTALL_URL"),
  "docs/部署与恢复.md 应登记 WB_ROOM_INSTALL_URL",
);
console.log("离线纯函数、文案、飞书能力声明与文档通过");

// ========== 隔离集群 ==========
const pg = await cluster("test-return-" + randomUUID());
let browser: Browser | undefined;
let app: Awaited<ReturnType<typeof application>> | undefined;
let db: Store | undefined;
let keepFresh: ReturnType<typeof setInterval> | undefined;
let autoFresh = true;
try {
  const tenant = "fixture";
  const tenantKey = "sample";
  const rowsOf = async (
    client: Client | Store["pool"],
    text: string,
    values: unknown[] = [],
  ): Promise<any[]> => (await (client as any).query(text, values)).rows;
  const columnsOf = async (client: Client | Store["pool"], table: string) =>
    (
      await rowsOf(
        client,
        "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY column_name",
        [table],
      )
    ).map((row) => row.column_name as string);
  const indexesOf = async (client: Client | Store["pool"], table: string) =>
    (
      await rowsOf(
        client,
        "SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename=$1 ORDER BY indexname",
        [table],
      )
    ).map((row) => row.indexname as string);

  // ---------- T1 迁移登记与旧库升级 ----------
  const storeSource = readFileSync("packages/db/store.ts", "utf8");
  const migrationList = [
    ...storeSource.matchAll(/^\s+"([a-z0-9_]+\.sql)",$/gm),
  ].map((match) => match[1]);
  assert(
    migrationList.includes("room_return.sql"),
    "store.ts 迁移清单应登记 room_return.sql",
  );
  assert.equal(
    migrationList[migrationList.length - 1],
    "room_return.sql",
    "room_return.sql 应位于迁移清单末尾",
  );
  const baseMigrations = migrationList.filter(
    (file) => file !== "room_return.sql",
  );
  assert(baseMigrations.includes("room_web_origin.sql"));
  assert(baseMigrations.includes("room_report_delivery.sql"));

  // 空库：两次 migrate（幂等），表、列、主键与索引齐备
  db = new Store(await pg.database("wb_room_return"), tenant);
  await db.migrate();
  await db.migrate();
  assert.deepEqual(
    await columnsOf(db.pool, "room_todo_ref"),
    [
      "created_at",
      "expires",
      "invitation",
      "owner_uid",
      "ref_hash",
      "room",
      "tenant",
    ],
    "room_todo_ref 只存摘要与归属，不存明文引用或正文",
  );
  const primaryKey = (
    await rowsOf(
      db.pool,
      `SELECT array_agg(a.attname::text ORDER BY k.ord) AS cols
       FROM pg_index i
       JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
       JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
       WHERE i.indrelid='room_todo_ref'::regclass AND i.indisprimary`,
    )
  )[0].cols;
  assert.deepEqual(primaryKey, ["tenant", "ref_hash"]);
  assert.deepEqual(await indexesOf(db.pool, "room_todo_ref"), [
    "room_todo_ref_expires",
    "room_todo_ref_invitation",
    "room_todo_ref_pkey",
  ]);
  console.log("T1 空库迁移、幂等与约束通过");

  // 旧库升级：按旧清单（去掉 room_return.sql）建库并写入房间/邀请，再完整迁移
  {
    const legacyUrl = await pg.database("wb_return_legacy");
    const legacy = new Client({ connectionString: legacyUrl });
    await legacy.connect();
    try {
      await legacy.query("set wanba.writer_version='" + WRITER_VERSION + "'");
      for (const file of baseMigrations)
        await legacy.query(readFileSync("migrations/" + file, "utf8"));
      assert.equal(
        (
          await rowsOf(
            legacy,
            "SELECT 1 FROM information_schema.tables WHERE table_schema='public' AND table_name='room_todo_ref'",
          )
        ).length,
        0,
        "旧清单不应已创建 room_todo_ref",
      );
      await legacy.query("INSERT INTO workspace(tenant) VALUES('fixture')");
      await legacy.query(
        `INSERT INTO room(tenant,id,chat_id,owner,members_snapshot,next_seq,revision,expires)
         VALUES('fixture','legacy-room','legacy-chat','dev','["dev","qa"]',5,3,now()+interval '10 hours')`,
      );
      await legacy.query(
        `INSERT INTO room_member(tenant,room,uid,epoch,slot,role,visible_from)
         VALUES('fixture','legacy-room','dev',1,'A','host',1),
               ('fixture','legacy-room','qa',1,'B','member',1)`,
      );
      const topic = defaultTopicId("fixture", "legacy-room");
      await legacy.query(
        `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
         SELECT tenant,id,$1,'默认话题',owner,1,'active',NULL,expires
         FROM room WHERE tenant='fixture' AND id='legacy-room'`,
        [topic],
      );
      const requestId = (
        await legacy.query<{ id: string }>(
          `INSERT INTO room_request(tenant,room,topic_id,request_id,requester_uid,digest,mode,rounds,snapshot,state,next_turn,total_turns,result,expires)
           VALUES('fixture','legacy-room',$1,'legacy-r1','dev','d','discuss',1,$2::jsonb,'active',1,1,NULL,now()+interval '10 hours')
           RETURNING id::text AS id`,
          [topic, '{"question":"q","sourceSeq":2}'],
        )
      ).rows[0].id;
      await legacy.query(
        `INSERT INTO room_request_turn(tenant,room,request,turn_index,round,uid,agent_id,sees,state)
         VALUES('fixture','legacy-room',$1,1,1,'qa',NULL,'frozen_input','pending')`,
        [requestId],
      );
      const inv1 = (
        await legacy.query<{ id: string }>(
          `INSERT INTO room_invitation(tenant,room,request,topic_id,owner_uid,request_id,state,revision,expires)
           SELECT 'fixture','legacy-room',id,topic_id,'qa','legacy-r1','pending',3,expires
           FROM room_request WHERE tenant='fixture' AND room='legacy-room' AND request_id='legacy-r1'
           RETURNING id::text AS id`,
        )
      ).rows[0].id;
      const inv2 = (
        await legacy.query<{ id: string }>(
          `INSERT INTO room_invitation(tenant,room,request,topic_id,owner_uid,request_id,state,revision,expires)
           SELECT 'fixture','legacy-room',id,topic_id,'dev','legacy-r1-dev','pending',3,expires
           FROM room_request WHERE tenant='fixture' AND room='legacy-room' AND request_id='legacy-r1'
           RETURNING id::text AS id`,
        )
      ).rows[0].id;
      const snapshot = async () => ({
        room: await rowsOf(
          legacy,
          "SELECT row_to_json(r)::text AS j FROM room r WHERE r.tenant='fixture' ORDER BY r.id",
        ),
        invitation: await rowsOf(
          legacy,
          "SELECT row_to_json(i)::text AS j FROM room_invitation i WHERE i.tenant='fixture' ORDER BY i.id",
        ),
        member: await rowsOf(
          legacy,
          "SELECT row_to_json(m)::text AS j FROM room_member m WHERE m.tenant='fixture' ORDER BY m.uid",
        ),
      });
      const before = await snapshot();
      const legacyStore = new Store(legacyUrl, "fixture");
      try {
        await legacyStore.migrate();
        await legacyStore.migrate();
      } finally {
        await legacyStore.pool.end();
      }
      assert.deepEqual(await columnsOf(legacy, "room_todo_ref"), [
        "created_at",
        "expires",
        "invitation",
        "owner_uid",
        "ref_hash",
        "room",
        "tenant",
      ]);
      assert.deepEqual(await indexesOf(legacy, "room_todo_ref"), [
        "room_todo_ref_expires",
        "room_todo_ref_invitation",
        "room_todo_ref_pkey",
      ]);
      assert.deepEqual(
        await snapshot(),
        before,
        "旧库升级后既有房间、成员与邀请数据不变",
      );
      // CHECK：ref_hash 必须是 64 位小写 hex 摘要
      await assert.rejects(
        legacy.query(
          `INSERT INTO room_todo_ref(tenant,ref_hash,room,invitation,owner_uid,expires)
           VALUES('fixture','not-a-hash','legacy-room',$1,'qa',now()+interval '10 minutes')`,
          [inv1],
        ),
        /room_todo_ref_ref_hash_check/,
      );
      await assert.rejects(
        legacy.query(
          `INSERT INTO room_todo_ref(tenant,ref_hash,room,invitation,owner_uid,expires)
           VALUES('fixture',$1,'legacy-room',$2,'qa',now()+interval '10 minutes')`,
          ["A".repeat(64), inv1],
        ),
        /room_todo_ref_ref_hash_check/,
      );
      // 外键：不存在的邀请拒绝；同一摘要不可重复
      await assert.rejects(
        legacy.query(
          `INSERT INTO room_todo_ref(tenant,ref_hash,room,invitation,owner_uid,expires)
           VALUES('fixture',$1,'legacy-room',$2,'qa',now()+interval '10 minutes')`,
          [hash("no-such-invitation"), randomUUID()],
        ),
        /room_todo_ref_tenant_room_invitation_fkey|foreign key/i,
      );
      const refA = hash("legacy-ref-a");
      const refB = hash("legacy-ref-b");
      await legacy.query(
        `INSERT INTO room_todo_ref(tenant,ref_hash,room,invitation,owner_uid,expires)
         VALUES('fixture',$1,'legacy-room',$2,'qa',now()+interval '10 minutes')`,
        [refA, inv1],
      );
      await assert.rejects(
        legacy.query(
          `INSERT INTO room_todo_ref(tenant,ref_hash,room,invitation,owner_uid,expires)
           VALUES('fixture',$1,'legacy-room',$2,'qa',now()+interval '10 minutes')`,
          [refA, inv1],
        ),
        /duplicate key|room_todo_ref_pkey/,
      );
      await legacy.query(
        `INSERT INTO room_todo_ref(tenant,ref_hash,room,invitation,owner_uid,expires)
         VALUES('fixture',$1,'legacy-room',$2,'dev',now()+interval '10 minutes')`,
        [refB, inv2],
      );
      // 级联：删邀请只清理该邀请的引用；删房间经邀请级联清理全部引用
      await legacy.query(
        "DELETE FROM room_invitation WHERE tenant='fixture' AND room='legacy-room' AND id=$1",
        [inv1],
      );
      assert.deepEqual(
        (
          await rowsOf(
            legacy,
            "SELECT ref_hash FROM room_todo_ref WHERE tenant='fixture'",
          )
        ).map((row) => row.ref_hash),
        [refB],
        "删除邀请只级联该邀请的引用",
      );
      await legacy.query(
        "DELETE FROM room WHERE tenant='fixture' AND id='legacy-room'",
      );
      assert.equal(
        (
          await rowsOf(
            legacy,
            "SELECT count(*)::int AS n FROM room_todo_ref WHERE tenant='fixture'",
          )
        )[0].n,
        0,
        "删除房间经 room_invitation 级联清理全部引用",
      );
      assert.equal(
        (
          await rowsOf(
            legacy,
            "SELECT count(*)::int AS n FROM room_invitation WHERE tenant='fixture'",
          )
        )[0].n,
        0,
      );
      console.log("T1 旧库升级、约束与级联删除通过");
    } finally {
      await legacy.end();
    }
  }

  // ---------- 主库与真实 HTTP 服务 ----------
  const state = demoState();
  state.policies.system.lastSync = Date.now();
  await db.init(state);
  process.env.WB_ROOM_ENABLED = "true";
  process.env.WB_ROOM_COLLAB_V1 = "true";
  delete process.env.WB_ROOM_AGENTS_V2;
  delete process.env.WB_ROOM_INSTALL_URL;
  const queue = new RoomQueue(db, tenantKey);
  const sql = (q: string, ...args: unknown[]) => rowsOf(db!.pool, q, args);
  let roster = ["dev", "qa", "ops", "lead"];
  const originUrl = new URL("http://127.0.0.1:" + (await port()));
  const origin = originUrl.origin;
  const hostHeader = originUrl.host;
  const store = db;
  app = await application({
    db: store,
    origin,
    demo: true,
    roomSource: { tenantKey, listMembers: async () => roster },
  });
  await app.listen({ host: "127.0.0.1", port: Number(originUrl.port) });
  const server = app;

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
  async function login(uid: string): Promise<Headers> {
    const res = await server.inject({
      method: "POST",
      url: "/auth/demo",
      headers: { host: hostHeader, origin },
      payload: { uid },
    });
    assert.equal(res.statusCode, 200, res.body);
    return {
      host: hostHeader,
      origin,
      cookie: res.cookies.map((c) => c.name + "=" + c.value).join("; "),
      "x-wb-csrf": (res.json() as { csrf: string }).csrf,
    };
  }
  async function manage(roomId: string, payload: object, h: Headers) {
    const r = await server.inject({
      method: "POST",
      url: "/rooms/" + roomId + "/members",
      headers: h,
      payload,
    });
    assert.equal(r.statusCode, 200, r.body);
  }
  const freshDir = () =>
    sql(
      "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
      tenant,
      Date.now(),
    );
  keepFresh = setInterval(() => {
    if (autoFresh) void freshDir().catch(() => {});
  }, 5000);
  const rev = async (roomId: string) =>
    (
      await sql(
        "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      )
    )[0].revision as number;
  async function raw(
    method: "GET" | "POST",
    url: string,
    headers?: Headers,
    payload?: unknown,
  ) {
    const res = await server.inject({
      method,
      url,
      headers: headers ?? { host: hostHeader },
      ...(payload !== undefined ? { payload: payload as object } : {}),
    });
    let body: any = res.body;
    try {
      body = res.body ? JSON.parse(res.body) : "";
    } catch {}
    return { status: res.statusCode, body, raw: res.body };
  }
  const issue = (
    roomId: string,
    inviteId: string,
    headers: Headers,
    payload?: unknown,
  ) =>
    raw(
      "POST",
      "/rooms/" +
        encodeURIComponent(roomId) +
        "/invitations/" +
        encodeURIComponent(inviteId) +
        "/ref",
      headers,
      payload,
    );
  const resolve = (ref: string, headers?: Headers) =>
    raw("GET", "/rooms/return?ref=" + encodeURIComponent(ref), headers);

  const devHeaders = await login("dev");
  const qaHeaders = await login("qa");
  const opsHeaders = await login("ops");
  const headersOf: Record<string, Headers> = {
    dev: devHeaders,
    qa: qaHeaders,
    ops: opsHeaders,
  };

  async function newTopicRow(roomId: string, title: string) {
    const id = randomUUID();
    await sql(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       SELECT tenant,id,$3,$4,owner,1,'active',clock_timestamp(),expires
       FROM room WHERE tenant=$1 AND id=$2`,
      tenant,
      roomId,
      id,
      title,
    );
    return id;
  }
  async function makeRoom(chat: string, owner: string, others: string[]) {
    const opened = await send("开房", owner, chat);
    const roomId = opened.roomId as string;
    assert(roomId, "开房应返回房间: " + JSON.stringify(opened));
    for (const [index, uid] of others.entries()) {
      if (index === 0) {
        const joined = await send("加入", uid, chat);
        assert.equal(
          joined.code,
          "joined",
          "加入 " + uid + ": " + JSON.stringify(joined),
        );
        continue;
      }
      await manage(
        roomId,
        { action: "invite", uid, role: "member" },
        headersOf[owner],
      );
      await manage(roomId, { action: "accept" }, headersOf[uid]);
    }
    const topic = defaultTopicId(tenant, roomId);
    await sql(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       SELECT tenant,id,$3,'默认话题',owner,1,'active',NULL,expires
       FROM room WHERE tenant=$1 AND id=$2 ON CONFLICT DO NOTHING`,
      tenant,
      roomId,
      topic,
    );
    await freshDir();
    return { roomId, topic };
  }
  type Invitation = {
    id: string;
    topic_id: string;
    public_seq: number | null;
    state: string;
    revision: number;
    expires_ms: number;
  };
  const inviteOf = async (roomId: string, uid: string): Promise<Invitation> => {
    const rows = await sql(
      `SELECT id::text AS id,topic_id::text AS topic_id,public_seq,state,revision,
              floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms
       FROM room_invitation WHERE tenant=$1 AND room=$2 AND owner_uid=$3`,
      tenant,
      roomId,
      uid,
    );
    assert.equal(rows.length, 1, roomId + " 应有唯一本人邀请");
    return rows[0] as Invitation;
  };
  async function ask(
    roomId: string,
    owner: string,
    topicId: string,
    target: string,
    question: string,
  ) {
    await freshDir();
    const res = await raw(
      "POST",
      "/rooms/" + roomId + "/requests",
      headersOf[owner],
      {
        topicId,
        requestId: "ret-" + randomBytes(6).toString("hex"),
        expectedRevision: await rev(roomId),
        mode: "solo",
        question,
        targets: [{ uid: target }],
      },
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.result.code, "ok");
    return res.body.result.seq as number;
  }
  type Todo = {
    roomId: string;
    chat: string;
    topicId: string;
    seq: number;
    invitation: Invitation;
    question: string;
  };
  async function newTodo(
    chat: string,
    owner: string,
    others: string[],
    options: {
      target?: string;
      topicTitle?: string;
      question?: string;
    } = {},
  ): Promise<Todo> {
    const total = others.length + 1;
    assert(total >= 2, "至少需要两位成员: " + chat);
    const { roomId } = await makeRoom(chat, owner, others);
    const topicId = options.topicTitle
      ? await newTopicRow(roomId, options.topicTitle)
      : defaultTopicId(tenant, roomId);
    const target = options.target ?? "qa";
    const question = options.question ?? "定位原题-" + chat + "-165";
    const seq = await ask(roomId, owner, topicId, target, question);
    const invitation = await inviteOf(roomId, target);
    assert.equal(
      invitation.public_seq,
      seq,
      chat + " 待办公开序号应等于提问事件序号",
    );
    assert.equal(invitation.topic_id, topicId, chat + " 待办话题");
    assert.equal(invitation.state, "pending", chat + " 待办初始态");
    return { roomId, chat, topicId, seq, invitation, question };
  }
  const refCount = async () =>
    (
      await sql(
        "SELECT count(*)::int AS n FROM room_todo_ref WHERE tenant=$1",
        [tenant],
      )
    )[0].n as number;
  const roomRow = async (roomId: string) =>
    (
      await sql(
        "SELECT state,revision,reopen_required,managed,origin,floor(extract(epoch FROM expires)*1000)::float8 AS expires_ms FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      )
    )[0] as {
      state: string;
      revision: number;
      reopen_required: boolean;
      managed: boolean;
      origin: string;
      expires_ms: number;
    };
  const facts = async (roomId: string) => ({
    revision: await rev(roomId),
    invitationState: (
      await sql(
        "SELECT state FROM room_invitation WHERE tenant=$1 AND room=$2 ORDER BY created_at,id",
        tenant,
        roomId,
      )
    ).map((row: any) => row.state as string),
    events: (
      await sql(
        "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      )
    )[0].n as number,
    outbox: (
      await sql(
        "SELECT count(*)::int AS n FROM room_outbox WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      )
    )[0].n as number,
    refs: (
      await sql(
        "SELECT count(*)::int AS n FROM room_todo_ref WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      )
    )[0].n as number,
  });
  const eventCount = async (roomId: string, text: string) =>
    (
      await sql(
        "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2 AND text=$3",
        tenant,
        roomId,
        text,
      )
    )[0].n as number;

  // ---------- 建房间与本人待办（全部虚构） ----------
  const mainTodo = await newTodo("ret-main", "dev", ["qa"], {
    question: Q_MAIN,
  });
  const expTodo = await newTodo("ret-expinv", "dev", ["qa"], {
    question: Q_EXP,
  });
  const refExpTodo = await newTodo("ret-refexp", "dev", ["qa"], {
    question: Q_REFEXP,
  });
  const endedTodo = await newTodo("ret-ended", "dev", ["qa"], {
    question: Q_ENDED,
  });
  const reopenTodo = await newTodo("ret-reopen", "dev", ["qa"], {
    question: Q_REOPEN,
  });
  const managedTodo = await newTodo("ret-managed", "dev", ["qa"], {
    question: Q_MANAGED,
  });
  const acceptTodo = await newTodo("ret-accept", "dev", ["qa"], {
    question: Q_ACCEPT,
  });
  const revokeTodo = await newTodo("ret-revoke", "dev", ["qa"], {
    question: Q_REVOKE,
  });
  const staleTodo = await newTodo("ret-stale", "dev", ["qa"], {
    question: Q_STALE,
  });
  const pausedTodo = await newTodo("ret-paused", "dev", ["qa"], {
    question: Q_PAUSED,
  });
  const uiTodo = await newTodo("ret-ui", "dev", ["qa", "ops"], {
    topicTitle: TOPIC_UI,
    question: Q_UI,
  });
  const installTodo = await newTodo("ret-install", "ops", ["dev"], {
    target: "dev",
    question: Q_INSTALL,
  });
  const uiTopicA = defaultTopicId(tenant, uiTodo.roomId);
  const installTopic = defaultTopicId(tenant, installTodo.roomId);
  console.log("12 个虚构房间与本人待办就绪");

  // ---------- T2 开关关闭、鉴权与签发 ----------
  assert.equal(await refCount(), 0);
  delete process.env.WB_ROOM_COLLAB_V1;
  const offIssue = await issue(
    mainTodo.roomId,
    mainTodo.invitation.id,
    qaHeaders,
    {},
  );
  assert.equal(offIssue.status, 404);
  assert.equal(offIssue.raw, "", "开关关闭时签发必须 404 空体");
  const offReturn = await resolve("rr_" + "A".repeat(32), qaHeaders);
  assert.equal(offReturn.status, 404);
  assert.equal(offReturn.raw, "", "开关关闭时解析必须 404 空体");
  const offEntry = await raw("GET", "/rooms/return/entry", qaHeaders);
  assert.equal(offEntry.status, 404);
  assert.equal(offEntry.raw, "", "开关关闭时安装入口必须 404 空体");
  assert.equal(await refCount(), 0, "开关关闭时三条路由零写入");
  process.env.WB_ROOM_COLLAB_V1 = "true";

  const refPath =
    "/rooms/" + mainTodo.roomId + "/invitations/" + mainTodo.invitation.id;
  // 缺 CSRF：会话包装拒绝 → 404 空体（与既有写路由一致）
  const noCsrf = await raw("POST", refPath + "/ref", {
    ...qaHeaders,
    "x-wb-csrf": "",
  });
  assert(!noCsrf.raw.includes("rr_"));
  assert.equal(noCsrf.raw, "", "缺 CSRF 不得返回任何引用或内容");
  assert.equal(noCsrf.status, 404);
  // 跨源：全局同源校验拒绝（403），不产生引用
  const crossOrigin = await raw("POST", refPath + "/ref", {
    ...qaHeaders,
    origin: "http://evil.invalid",
  });
  assert.equal(crossOrigin.status, 403);
  assert(!crossOrigin.raw.includes("rr_"));
  // 带 Authorization 头：不按浏览器会话处理 → 404 空体
  const bearer = await raw("POST", refPath + "/ref", {
    ...qaHeaders,
    authorization: "Bearer forged-token",
  });
  assert.equal(bearer.status, 404);
  assert.equal(bearer.raw, "");
  // 未登录（带同源头但不带 Cookie）与伪造 Cookie
  const anonPost = await raw("POST", refPath + "/ref", {
    host: hostHeader,
    origin,
  });
  assert.equal(anonPost.status, 404);
  assert.equal(anonPost.raw, "");
  const forged = {
    host: hostHeader,
    origin,
    cookie: "wb_session=forged-invalid-token",
    "x-wb-csrf": "forged",
  };
  const forgedPost = await raw("POST", refPath + "/ref", forged);
  assert.equal(forgedPost.status, 404);
  assert.equal(forgedPost.raw, "");
  const forgedGet = await resolve("rr_" + "A".repeat(32), forged);
  assert.equal(forgedGet.status, 404);
  assert.equal(forgedGet.raw, "");
  // 非本人：房主 dev 不能为 qa 的待办签发；非成员 ops 也无法签发；本人签发他人的邀请
  for (const other of [devHeaders, opsHeaders]) {
    const res = await issue(mainTodo.roomId, mainTodo.invitation.id, other, {});
    assert.equal(res.status, 404, res.raw);
    assert.equal(res.raw, "");
  }
  // 参数：非 UUID / 不存在 / 非法房间 / 多余 query / 多余 body
  assert.equal(
    (await issue(mainTodo.roomId, "not-a-uuid", qaHeaders, {})).status,
    404,
  );
  assert.equal(
    (await issue(mainTodo.roomId, randomUUID(), qaHeaders, {})).status,
    404,
  );
  assert.equal(
    (await issue("not-a-room", mainTodo.invitation.id, qaHeaders, {})).status,
    404,
  );
  const extraQueryIssue = await raw(
    "POST",
    refPath + "/ref?x=1",
    qaHeaders,
    {},
  );
  assert.equal(extraQueryIssue.status, 400);
  assert.equal(extraQueryIssue.raw, "");
  const extraBodyIssue = await raw("POST", refPath + "/ref", qaHeaders, {
    draft: "x",
  });
  assert.equal(extraBodyIssue.status, 400);
  assert.equal(extraBodyIssue.raw, "");
  assert.equal(await refCount(), 0, "被拒绝的签发不得写入引用表");

  // 连续签发：每次互不相同；第 6 次后只保留最近 5 条，最早的引用立即 404
  const issued: { ref: string; expiresAtMs: number }[] = [];
  for (let index = 0; index < RETURN_REF_KEEP + 1; index++) {
    const res = await issue(
      mainTodo.roomId,
      mainTodo.invitation.id,
      qaHeaders,
      {},
    );
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(
      Object.keys(res.body).sort(),
      ["expiresAtMs", "ref"],
      "签发响应只含 ref 与 expiresAtMs",
    );
    assert(
      returnRefPattern.test(res.body.ref),
      "引用应为 rr_+32 位 base64url: " + res.body.ref,
    );
    assert.equal(typeof res.body.expiresAtMs, "number");
    assert(!res.raw.includes(Q_MAIN) && !res.raw.includes(mainTodo.chat));
    issued.push({ ref: res.body.ref, expiresAtMs: res.body.expiresAtMs });
  }
  assert.equal(new Set(issued.map((item) => item.ref)).size, 6);
  const oldest = issued[0];
  const mainRef = issued[issued.length - 1].ref;
  const mainExpiry = issued[issued.length - 1].expiresAtMs;
  assert(
    mainExpiry <= Date.now() + RETURN_REF_TTL_MS + 2000,
    "引用期限不得超过 30 分钟",
  );
  assert(
    mainExpiry >= Date.now() + RETURN_REF_TTL_MS - 60_000,
    "房间与邀请期限更晚时按 30 分钟签发",
  );
  const mainRoomRow = await roomRow(mainTodo.roomId);
  assert(
    mainExpiry <=
      Math.min(mainTodo.invitation.expires_ms, mainRoomRow.expires_ms),
    "引用期限不得越过邀请或房间期限",
  );
  const mainRefRows = await sql(
    "SELECT ref_hash,owner_uid,room,invitation::text AS invitation,expires FROM room_todo_ref WHERE tenant=$1 AND invitation=$2",
    tenant,
    mainTodo.invitation.id,
  );
  assert.equal(mainRefRows.length, RETURN_REF_KEEP, "每邀请至多保留最近 5 条");
  const storedHashes = new Set(mainRefRows.map((row: any) => row.ref_hash));
  assert(storedHashes.has(hash(mainRef)), "库中只存 sha256(ref)");
  assert(!storedHashes.has(hash(oldest.ref)), "最早的引用应被裁剪");
  for (const row of mainRefRows) {
    assert.equal(row.owner_uid, "qa");
    assert.equal(row.room, mainTodo.roomId);
    assert.equal(row.invitation, mainTodo.invitation.id);
    assert(row.expires > new Date());
  }
  for (const row of await sql(
    "SELECT row_to_json(t)::text AS j FROM room_todo_ref t WHERE t.tenant=$1",
    tenant,
  )) {
    assert(!(row.j as string).includes("rr_"), "引用表任何列不出现原始引用");
    assert(!(row.j as string).includes(Q_MAIN));
  }
  const trimmed = await resolve(oldest.ref, qaHeaders);
  assert.equal(trimmed.status, 404, "被裁剪的旧引用应 404");
  assert.equal(trimmed.raw, "");
  for (const kept of issued.slice(1)) {
    const res = await resolve(kept.ref, qaHeaders);
    assert.equal(res.status, 200, "保留的最近 5 条应可解析: " + kept.ref);
  }
  console.log("T2 开关、鉴权、签发、摘要与裁剪通过");

  // ---------- T3 解析与重验 ----------
  // 未登录（只带 host）→ 404 空体
  const anonGet = await resolve(mainRef);
  assert.equal(anonGet.status, 404);
  assert.equal(anonGet.raw, "");
  // 房主 dev（成员但非本人）与 ops（非成员）均 404 空体
  for (const other of [devHeaders, opsHeaders]) {
    const res = await resolve(mainRef, other);
    assert.equal(res.status, 404, res.raw);
    assert.equal(res.raw, "");
  }
  // 第二租户：同一摘要永不命中
  {
    const otherDb = new Store(await pg.database("wb_room_return"), "other");
    try {
      const outcome = await new RoomReturns(otherDb).locate(
        { uid: "qa", epoch: 1, sessionHash: hash("other-tenant-session") },
        async () => roster,
        mainRef,
      );
      assert.equal(outcome, undefined, "其它租户永不命中同名引用");
    } finally {
      await otherDb.pool.end();
    }
  }
  // 签发者重新登录（新会话）后仍按当前会话重新核验通过
  const qa2 = await login("qa");
  const okKeys = [
    "code",
    "expiresAtMs",
    "inviteId",
    "publicSeq",
    "revision",
    "roomId",
    "roomState",
    "state",
    "topicId",
  ];
  const factsBefore = await facts(mainTodo.roomId);
  const okRes = await resolve(mainRef, qa2);
  assert.equal(okRes.status, 200, okRes.raw);
  assert.equal(okRes.body.code, "ok");
  assert.deepEqual(
    Object.keys(okRes.body).sort(),
    okKeys,
    "解析响应必须是字段白名单投影",
  );
  assert.equal(okRes.body.roomId, mainTodo.roomId);
  assert.equal(okRes.body.inviteId, mainTodo.invitation.id);
  assert.equal(okRes.body.topicId, mainTodo.topicId);
  assert.equal(okRes.body.publicSeq, mainTodo.seq);
  assert.equal(okRes.body.state, "pending");
  assert.equal(okRes.body.roomState, "active");
  assert.equal(okRes.body.revision, factsBefore.revision);
  assert.equal(
    okRes.body.expiresAtMs,
    Math.floor(
      Math.min(mainTodo.invitation.expires_ms, mainRoomRow.expires_ms),
    ),
  );
  for (const forbidden of [
    "chatId",
    "ownerUid",
    "profileId",
    "question",
    "draft",
    "device",
    "rr_",
    "public_text",
    "snapshot",
    Q_MAIN,
    mainTodo.chat,
    mainRef,
  ])
    assert(!okRes.raw.includes(forbidden), "解析响应不应包含 " + forbidden);
  // 重放无副作用：结果一致且房间、邀请、事件、outbox 与引用行都不变
  const replay1 = await resolve(mainRef, qa2);
  const replay2 = await resolve(mainRef, qa2);
  assert.equal(replay1.raw, okRes.raw, "重放结果应一致");
  assert.equal(replay2.raw, okRes.raw, "重放结果应一致");
  assert.deepEqual(
    await facts(mainTodo.roomId),
    factsBefore,
    "解析与重放不得改变房间、邀请、事件、outbox 或引用行",
  );
  // 房间版本变化后：解析返回当前版本；旧版本动作 409 stale_revision 且零副作用
  await sql(
    "UPDATE room SET revision=revision+1 WHERE tenant=$1 AND id=$2",
    tenant,
    mainTodo.roomId,
  );
  const bumped = factsBefore.revision + 1;
  assert.equal(await rev(mainTodo.roomId), bumped);
  const okRev = await resolve(mainRef, qa2);
  assert.equal(okRev.status, 200, okRev.raw);
  assert.equal(okRev.body.code, "ok");
  assert.equal(okRev.body.revision, bumped, "解析应返回当前房间版本");
  assert.deepEqual(Object.keys(okRev.body).sort(), okKeys);
  const staleRequestId = "ret-stale-" + randomBytes(4).toString("hex");
  const staleAction = await raw("POST", refPath + "/actions", qa2, {
    requestId: staleRequestId,
    expectedRevision: factsBefore.revision,
    action: "reply",
    text: REPLY_STALE,
  });
  assert.equal(staleAction.status, 409, staleAction.raw);
  assert.equal(staleAction.body.result.code, "stale_revision");
  assert.equal(
    (
      await sql(
        "SELECT state FROM room_invitation WHERE tenant=$1 AND id=$2",
        tenant,
        mainTodo.invitation.id,
      )
    )[0].state,
    "pending",
    "旧版本拒绝不得改变待办状态",
  );
  assert.equal(await eventCount(mainTodo.roomId, REPLY_STALE), 0);
  assert.equal(
    (
      await sql(
        "SELECT count(*)::int AS n FROM room_invitation_action WHERE tenant=$1 AND room=$2 AND request_id=$3",
        tenant,
        mainTodo.roomId,
        staleRequestId,
      )
    )[0].n,
    0,
    "旧版本拒绝不写动作回执",
  );
  assert.equal(await rev(mainTodo.roomId), bumped);
  // 用当前版本成功本人回复（网页本人动作，无设备零安装）
  const okReply = await raw("POST", refPath + "/actions", qa2, {
    requestId: "ret-reply-" + randomBytes(4).toString("hex"),
    expectedRevision: bumped,
    action: "reply",
    text: REPLY_MAIN,
  });
  assert.equal(okReply.status, 200, okReply.raw);
  assert.equal(okReply.body.result.code, "ok");
  assert.equal(okReply.body.result.outcome, "replied");
  assert.equal(
    (
      await sql(
        "SELECT state FROM room_invitation WHERE tenant=$1 AND id=$2",
        tenant,
        mainTodo.invitation.id,
      )
    )[0].state,
    "done",
    "本人回复后待办应为已完成",
  );
  assert.equal(await eventCount(mainTodo.roomId, REPLY_MAIN), 1);
  const okDone = await resolve(mainRef, qa2);
  assert.equal(okDone.status, 200, okDone.raw);
  assert.equal(okDone.body.code, "ok");
  assert.equal(okDone.body.state, "done", "已完成待办仍可回到原题");
  assert.equal(okDone.body.revision, await rev(mainTodo.roomId));
  console.log("T3 解析正反、重放、版本与旧版本拒绝通过");

  const issueOne = async (todo: Todo, headers: Headers, payload?: unknown) => {
    const res = await issue(todo.roomId, todo.invitation.id, headers, payload);
    assert.equal(res.status, 200, res.raw);
    return res.body as { ref: string; expiresAtMs: number };
  };

  // 邀请过期：解析只回 {code:"expired"}；动作 expired 且零副作用；不再签发
  {
    const ref = (await issueOne(expTodo, qa2)).ref;
    await sql(
      "UPDATE room_invitation SET expires=clock_timestamp()-interval '1 minute' WHERE tenant=$1 AND id=$2",
      tenant,
      expTodo.invitation.id,
    );
    const res = await resolve(ref, qa2);
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(res.body, { code: "expired" });
    assert.deepEqual(Object.keys(res.body), ["code"]);
    assert(
      !res.raw.includes(expTodo.roomId) &&
        !res.raw.includes(expTodo.invitation.id),
      "非 ok 码不得携带任何 id",
    );
    // #185：仅邀请过期、房间仍 live：动作边界即返回 expired 且零副作用
    const invExpiredAction = await raw(
      "POST",
      "/rooms/" +
        expTodo.roomId +
        "/invitations/" +
        expTodo.invitation.id +
        "/actions",
      qa2,
      {
        requestId: "ret-inv-exp-" + randomBytes(4).toString("hex"),
        expectedRevision: await rev(expTodo.roomId),
        action: "reply",
        text: REPLY_EXP,
      },
    );
    assert.equal(invExpiredAction.status, 409, invExpiredAction.raw);
    assert.equal(invExpiredAction.body.result.code, "expired");
    assert.equal(invExpiredAction.body.invitation.state, "expired");
    assert.deepEqual(invExpiredAction.body.invitation.actions, []);
    assert.equal(await eventCount(expTodo.roomId, REPLY_EXP), 0);
    // 房间与邀请期限同步到期（邀请期限取自房间期限）：动作仍返回 expired
    await sql(
      "UPDATE room SET expires=clock_timestamp()-interval '1 minute' WHERE tenant=$1 AND id=$2",
      tenant,
      expTodo.roomId,
    );
    const expAction = await raw(
      "POST",
      "/rooms/" +
        expTodo.roomId +
        "/invitations/" +
        expTodo.invitation.id +
        "/actions",
      qa2,
      {
        requestId: "ret-exp-" + randomBytes(4).toString("hex"),
        expectedRevision: await rev(expTodo.roomId),
        action: "reply",
        text: REPLY_EXP,
      },
    );
    assert.equal(expAction.status, 409, expAction.raw);
    assert.equal(expAction.body.result.code, "expired");
    assert.equal(await eventCount(expTodo.roomId, REPLY_EXP), 0);
    const again = await issue(expTodo.roomId, expTodo.invitation.id, qa2, {});
    assert.equal(again.status, 404, "过期邀请不再签发引用");
    assert.equal(again.raw, "");
    console.log("T3 邀请过期通过");
  }

  // 引用本身过期（邀请仍有效）：只回 {code:"expired"}
  {
    const ref = (await issueOne(refExpTodo, qa2)).ref;
    await sql(
      "UPDATE room_todo_ref SET expires=clock_timestamp()-interval '1 minute' WHERE tenant=$1 AND ref_hash=$2",
      tenant,
      hash(ref),
    );
    const res = await resolve(ref, qa2);
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(res.body, { code: "expired" });
    assert(!res.raw.includes(refExpTodo.roomId));
    console.log("T3 引用过期通过");
  }

  // 房间已结束 / 需重新开房（未托管与托管两条路径）→ {code:"locked"}
  {
    const endedRef = (await issueOne(endedTodo, qa2)).ref;
    await sql(
      "UPDATE room SET state='ended' WHERE tenant=$1 AND id=$2",
      tenant,
      endedTodo.roomId,
    );
    const endedRes = await resolve(endedRef, qa2);
    assert.equal(endedRes.status, 200, endedRes.raw);
    assert.deepEqual(endedRes.body, { code: "locked" });
    assert(!endedRes.raw.includes(endedTodo.roomId));
    assert(!endedRes.raw.includes(endedTodo.invitation.id));

    const reopenRef = (await issueOne(reopenTodo, qa2)).ref;
    await sql(
      "UPDATE room SET state='paused',reopen_required=true,revision=revision+1 WHERE tenant=$1 AND id=$2",
      tenant,
      reopenTodo.roomId,
    );
    assert.deepEqual((await resolve(reopenRef, qa2)).body, { code: "locked" });

    const managedRef = (await issueOne(managedTodo, qa2)).ref;
    await sql(
      "UPDATE room SET managed=true,state='paused',reopen_required=true,revision=revision+1 WHERE tenant=$1 AND id=$2",
      tenant,
      managedTodo.roomId,
    );
    const managedRes = await resolve(managedRef, qa2);
    assert.equal(managedRes.status, 200, managedRes.raw);
    assert.deepEqual(managedRes.body, { code: "locked" });
    console.log("T3 房间已结束/需重开房通过");
  }

  // 协作暂停（reopen_required=false）：仍 ok 且 roomState=paused，动作 closed
  {
    const ref = (await issueOne(pausedTodo, qa2)).ref;
    const revBefore = await rev(pausedTodo.roomId);
    await sql(
      "UPDATE room SET state='paused',revision=revision+1 WHERE tenant=$1 AND id=$2",
      tenant,
      pausedTodo.roomId,
    );
    const res = await resolve(ref, qa2);
    assert.equal(res.status, 200, res.raw);
    assert.equal(res.body.code, "ok");
    assert.equal(res.body.roomState, "paused");
    assert.equal(res.body.state, "pending", "暂停但无需重开房不使待办失效");
    assert.equal(res.body.revision, revBefore + 1);
    const pausedAction = await raw(
      "POST",
      "/rooms/" +
        pausedTodo.roomId +
        "/invitations/" +
        pausedTodo.invitation.id +
        "/actions",
      qa2,
      {
        requestId: "ret-paused-" + randomBytes(4).toString("hex"),
        expectedRevision: revBefore + 1,
        action: "reply",
        text: REPLY_PAUSED,
      },
    );
    assert.equal(pausedAction.status, 409, pausedAction.raw);
    assert.equal(pausedAction.body.result.code, "closed");
    assert.equal(await eventCount(pausedTodo.roomId, REPLY_PAUSED), 0);
    console.log("T3 协作暂停仍可定位但动作 closed 通过");
  }

  // 尚未接受邀请：{code:"accept"}（无 id）；接受后恢复 ok；开关回退与重开
  {
    const { ref } = await issueOne(acceptTodo, qa2, {});
    await sql(
      "UPDATE room_member SET invited=true WHERE tenant=$1 AND room=$2 AND uid='qa'",
      tenant,
      acceptTodo.roomId,
    );
    const acceptRes = await resolve(ref, qa2);
    assert.equal(acceptRes.status, 200, acceptRes.raw);
    assert.deepEqual(acceptRes.body, { code: "accept" });
    assert(!acceptRes.raw.includes(acceptTodo.roomId));
    assert(!acceptRes.raw.includes(acceptTodo.invitation.id));
    // 尚未接受邀请的本人也不能签发（既有 invited 判定）
    const invitedIssue = await issue(
      acceptTodo.roomId,
      acceptTodo.invitation.id,
      qa2,
      {},
    );
    assert.equal(invitedIssue.status, 404);
    assert.equal(invitedIssue.raw, "");
    await sql(
      "UPDATE room_member SET invited=false WHERE tenant=$1 AND room=$2 AND uid='qa'",
      tenant,
      acceptTodo.roomId,
    );
    const back = await resolve(ref, qa2);
    assert.equal(back.status, 200, back.raw);
    assert.equal(back.body.code, "ok");
    // 开关关闭：三条路由 404 空体；重开后同一未过期引用仍可解析
    delete process.env.WB_ROOM_COLLAB_V1;
    for (const [label, res] of [
      ["解析", await resolve(ref, qa2)],
      [
        "签发",
        await issue(acceptTodo.roomId, acceptTodo.invitation.id, qa2, {}),
      ],
      ["安装入口", await raw("GET", "/rooms/return/entry", qa2)],
    ] as const) {
      assert.equal(res.status, 404, label + " 关闭开关应 404");
      assert.equal(res.raw, "", label + " 关闭开关应空体");
    }
    process.env.WB_ROOM_COLLAB_V1 = "true";
    const reopened = await resolve(ref, qa2);
    assert.equal(reopened.status, 200, reopened.raw);
    assert.equal(reopened.body.code, "ok", "重开开关后既有未过期引用仍可用");
    console.log("T3 尚未接受邀请、开关回退与重开通过");
  }

  // 撤权与代际变化 fail-closed：people epoch、成员 epoch、退出、people 失效均 404 空体
  {
    const ref = (await issueOne(revokeTodo, qa2)).ref;
    const expectOk = async (label: string) => {
      const res = await resolve(ref, qa2);
      assert.equal(res.status, 200, label + ": " + res.raw);
      assert.equal(res.body.code, "ok", label);
    };
    const expectDenied = async (label: string) => {
      const res = await resolve(ref, qa2);
      assert.equal(res.status, 404, label + ": " + res.raw);
      assert.equal(res.raw, "", label + " 必须 404 空体");
    };
    await expectOk("初始");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{epoch}',to_jsonb(2)) WHERE tenant=$1 AND kind='people' AND id='qa'",
      tenant,
    );
    await expectDenied("people epoch 变化");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{epoch}',to_jsonb(1)) WHERE tenant=$1 AND kind='people' AND id='qa'",
      tenant,
    );
    await expectOk("people epoch 恢复");
    await sql(
      "UPDATE room_member SET epoch=2 WHERE tenant=$1 AND room=$2 AND uid='qa'",
      tenant,
      revokeTodo.roomId,
    );
    await expectDenied("成员 epoch 变化");
    await sql(
      "UPDATE room_member SET epoch=1 WHERE tenant=$1 AND room=$2 AND uid='qa'",
      tenant,
      revokeTodo.roomId,
    );
    await expectOk("成员 epoch 恢复");
    await sql(
      "UPDATE room_member SET withdrawn=true WHERE tenant=$1 AND room=$2 AND uid='qa'",
      tenant,
      revokeTodo.roomId,
    );
    await expectDenied("成员已退出");
    await sql(
      "UPDATE room_member SET withdrawn=false WHERE tenant=$1 AND room=$2 AND uid='qa'",
      tenant,
      revokeTodo.roomId,
    );
    await expectOk("成员恢复");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}',to_jsonb(false)) WHERE tenant=$1 AND kind='people' AND id='qa'",
      tenant,
    );
    await expectDenied("people 失效");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}',to_jsonb(true)) WHERE tenant=$1 AND kind='people' AND id='qa'",
      tenant,
    );
    await expectOk("people 恢复");
    console.log("T3 撤权与代际变化 fail-closed 通过");
  }

  // 目录不新鲜：{code:"stale"}（无 id）＋既有暂停语义（暂停房间、取消未决外发）
  {
    await sql(
      "UPDATE room SET managed=true WHERE tenant=$1 AND id=$2",
      tenant,
      staleTodo.roomId,
    );
    const ref = (await issueOne(staleTodo, qa2)).ref;
    const revBefore = await rev(staleTodo.roomId);
    await sql(
      `INSERT INTO room_outbox(tenant,id,room,revision,seq,text,state,uuid,category,channel)
       VALUES($1,$2,$3,$4,$5,'固定回执-待送达-165','pending',gen_random_uuid(),'status','feishu')`,
      tenant,
      randomUUID(),
      staleTodo.roomId,
      revBefore,
      staleTodo.seq + 100,
    );
    autoFresh = false;
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb(0::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
      tenant,
    );
    const staleRes = await resolve(ref, qa2);
    autoFresh = true;
    assert.equal(staleRes.status, 200, staleRes.raw);
    assert.deepEqual(staleRes.body, { code: "stale" });
    assert(Object.keys(staleRes.body).length === 1);
    assert(!staleRes.raw.includes(staleTodo.roomId));
    assert(!staleRes.raw.includes(staleTodo.invitation.id));
    const afterPause = await roomRow(staleTodo.roomId);
    assert.equal(afterPause.state, "paused", "目录不新鲜应按既有语义暂停房间");
    assert.equal(afterPause.reopen_required, true);
    assert.equal(afterPause.revision, revBefore + 1);
    const outbox = await sql(
      "SELECT state FROM room_outbox WHERE tenant=$1 AND room=$2",
      tenant,
      staleTodo.roomId,
    );
    assert.equal(
      outbox.filter((row: any) => row.state === "pending").length,
      0,
      "未决外发应被取消",
    );
    assert(
      outbox.filter((row: any) => row.state === "cancelled").length >= 1,
      "暂停应取消未决外发（含测试放入的待送达回执）",
    );
    await freshDir();
    const recovered = await resolve(ref, qa2);
    assert.deepEqual(
      recovered.body,
      { code: "locked" },
      "暂停后需房主重新开房",
    );
    console.log("T3 目录不新鲜 stale 与既有暂停语义通过");
  }

  // ---------- T4 安装入口 ----------
  delete process.env.WB_ROOM_INSTALL_URL;
  const entryNone = await raw("GET", "/rooms/return/entry", qa2);
  assert.equal(entryNone.status, 200, entryNone.raw);
  assert.equal(entryNone.raw, "{}", "未配置时只返回空对象");
  assert.deepEqual(entryNone.body, {});
  const entryAnon = await raw("GET", "/rooms/return/entry");
  assert.equal(entryAnon.status, 404);
  assert.equal(entryAnon.raw, "");
  const entryForged = await raw("GET", "/rooms/return/entry", forged);
  assert.equal(entryForged.status, 404);
  assert.equal(entryForged.raw, "");
  const installAddress = "https://install.example.invalid/halo/desktop";
  process.env.WB_ROOM_INSTALL_URL = installAddress;
  const entrySet = await raw("GET", "/rooms/return/entry", qa2);
  assert.equal(entrySet.status, 200, entrySet.raw);
  assert.deepEqual(Object.keys(entrySet.body), ["install"]);
  assert.equal(entrySet.body.install, installAddress);
  for (const bad of [
    "http://install.example.invalid/halo/desktop",
    "javascript:alert(1)",
    "https://user:pass@install.example.invalid/x",
    "https://install.example.invalid/with space",
    "https://install.example.invalid/" + "a".repeat(600),
    "",
  ]) {
    process.env.WB_ROOM_INSTALL_URL = bad;
    const res = await raw("GET", "/rooms/return/entry", qa2);
    assert.equal(res.status, 200, res.raw);
    assert.deepEqual(
      res.body,
      {},
      "非法安装地址应按未配置: " + JSON.stringify(bad),
    );
    assert(
      !res.raw.includes("install.example.invalid") &&
        !res.raw.includes("alert(1)") &&
        !res.raw.includes("pass@"),
      "非法安装地址不得回显: " + res.raw,
    );
  }
  process.env.WB_ROOM_INSTALL_URL = installAddress;
  const entryExtra = await raw("GET", "/rooms/return/entry?x=1", qa2);
  assert.equal(entryExtra.status, 400);
  assert.equal(entryExtra.raw, "");
  delete process.env.WB_ROOM_INSTALL_URL;
  console.log("T4 安装入口配置与校验通过");

  // ---------- T6/T7 真实浏览器走查 ----------
  browser = await chromium.launch({
    executablePath: [
      process.env.WB_BROWSER,
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "/usr/bin/chromium",
    ].find((item): item is string => !!item && existsSync(item)),
    headless: true,
  });
  const people = state.people as unknown as Record<string, { name: string }>;
  const personName = (uid: string) => people[uid].name;
  type Kit = {
    page: Page;
    context: BrowserContext;
    errors: string[];
    bodies: string[];
  };
  const kits: Kit[] = [];
  async function newKit(width = 1440, height = 900): Promise<Kit> {
    const context = await browser!.newContext({
      viewport: { width, height },
      locale: "zh-CN",
      serviceWorkers: "block",
    });
    await context.addInitScript(() => {
      const w = window as unknown as {
        __opened: string[];
        __scrolled: (string | null)[];
      };
      w.__opened = [];
      w.__scrolled = [];
      const open = window.open.bind(window);
      window.open = ((...args: unknown[]) => {
        w.__opened.push(String(args[0] ?? ""));
        return (open as (...rest: unknown[]) => Window | null)(...args);
      }) as typeof window.open;
      const scroll = Element.prototype.scrollIntoView;
      Element.prototype.scrollIntoView = function (
        this: Element,
        ...args: unknown[]
      ) {
        w.__scrolled.push(this.getAttribute("data-seq"));
        return (scroll as (...rest: unknown[]) => void).apply(this, args);
      } as typeof Element.prototype.scrollIntoView;
    });
    const page = await context.newPage();
    const errors: string[] = [];
    const bodies: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    page.on("request", (request) => {
      const data = request.postData();
      if (data) bodies.push(data);
    });
    await page.route("**/*", (route) =>
      route
        .request()
        .url()
        .startsWith(origin + "/")
        ? route.continue()
        : route.abort(),
    );
    page.setDefaultTimeout(15000);
    const kit = { page, context, errors, bodies };
    kits.push(kit);
    return kit;
  }
  async function signIn(kit: Kit, uid: string) {
    const { page } = kit;
    await page.goto(origin);
    await page
      .getByRole("button", { name: new RegExp(personName(uid)) })
      .click();
    await page.locator(".compactHero h1").waitFor();
  }
  async function chooseRoom(kit: Kit, roomId: string) {
    const { page } = kit;
    const picker = page.locator('select[aria-label="选择房间"]');
    await picker.waitFor();
    await page
      .locator('select[aria-label="选择房间"] option[value="' + roomId + '"]')
      .waitFor({ state: "attached" });
    if ((await picker.inputValue()) !== roomId)
      await picker.selectOption(roomId);
    await page.locator('nav[aria-label="话题"]').waitFor();
  }
  async function enterRooms(kit: Kit, roomId: string) {
    const { page } = kit;
    await page.getByRole("button", { name: "协作室", exact: true }).click();
    await chooseRoom(kit, roomId);
  }
  async function chooseTopic(kit: Kit, topicId: string) {
    const { page } = kit;
    await page
      .locator('select[aria-label="选择话题"] option[value="' + topicId + '"]')
      .waitFor({ state: "attached" });
    if (
      (await page.locator('select[aria-label="选择话题"]').inputValue()) !==
      topicId
    )
      await page.locator('select[aria-label="选择话题"]').selectOption(topicId);
  }
  const overflowOf = (page: Page) =>
    page.evaluate(() => ({
      client: document.documentElement.clientWidth,
      scroll: document.documentElement.scrollWidth,
    }));
  const fitAt = (page: Page) =>
    page.evaluate(
      (selectors) => {
        const out: Record<string, number> = {};
        for (const selector of selectors as string[]) {
          const element = document.querySelector(
            selector,
          ) as HTMLElement | null;
          if (element)
            out[selector] = element.scrollWidth - element.clientWidth;
        }
        return out;
      },
      [
        ".rooms-request-form",
        ".rooms-controls",
        ".rooms-inbox",
        ".rooms-discussion",
        ".rooms-stream",
      ],
    );
  async function shot(page: Page, file: string) {
    const width = await overflowOf(page);
    assert(
      width.scroll <= width.client + 1,
      file + " 横向溢出: " + JSON.stringify(width),
    );
    await page.screenshot({ path: file, fullPage: true });
  }
  const scrollsOf = (page: Page, seq: number) =>
    page.evaluate(
      (value) =>
        (
          (window as unknown as { __scrolled: (string | null)[] }).__scrolled ??
          []
        ).filter((item) => item === String(value)).length,
      seq,
    );
  const waitFor = async (
    check: () => Promise<boolean>,
    label: string,
    attempts = 60,
  ) => {
    for (let index = 0; index < attempts; index++) {
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error("等待超时: " + label);
  };
  assert.equal(
    (
      await sql("SELECT count(*)::int AS n FROM duet_device WHERE tenant=$1", [
        tenant,
      ])
    )[0].n,
    0,
    "本测试全程不创建任何设备行（普通成员零安装）",
  );

  // ----- T6 qa（无设备）在网页回到原题：1440 与 360 -----
  const qaKit = await newKit(1440, 900);
  await signIn(qaKit, "qa");
  await enterRooms(qaKit, uiTodo.roomId);
  await chooseTopic(qaKit, uiTopicA);
  const qaPage = qaKit.page;
  const qaArticle = qaPage
    .locator("section.rooms-inbox article.rooms-todo")
    .first();
  await qaArticle.waitFor();
  const qaCardText = await qaArticle.innerText();
  assert(
    qaCardText.includes("回到原题"),
    "待办卡片应含回到原题: " + qaCardText,
  );
  assert(
    qaCardText.includes(nextStepText("pending")),
    "待办卡片应含本人下一步短句: " + qaCardText,
  );
  const inboxText = await qaPage.locator("section.rooms-inbox").innerText();
  assert(
    inboxText.includes("飞书群内不提供私有按钮"),
    "待办区应含静态说明: " + inboxText,
  );
  const timeline = qaPage.locator('ol[aria-label="公开时间线"]');
  assert.equal(
    await timeline
      .getByRole("button", { name: /回到原题|用我的 AI|公开发布回复/ })
      .count(),
    0,
    "公开时间线内不得出现私有动作按钮",
  );
  assert.equal(await qaPage.getByText("rr_").count(), 0, "界面不显示定位引用");
  // 先在默认话题写一份本机草稿（定位后应原样保留、不上传）
  await qaPage.getByLabel("协作问题").fill(DRAFT_UI);
  const draftKeyA = "wb-room-draft:v1:qa:" + uiTodo.roomId + ":" + uiTopicA;
  await waitFor(
    async () =>
      (
        (await qaPage.evaluate(
          (key) => sessionStorage.getItem(key),
          draftKeyA,
        )) ?? ""
      ).includes(DRAFT_UI),
    "默认话题草稿写入本机会话",
  );
  const qaReturnKey = "wb-room-return:v1:qa";
  assert.equal(
    await qaPage.evaluate((key) => sessionStorage.getItem(key), qaReturnKey),
    null,
  );
  // 点击「回到原题」：捕获签发与解析两次请求
  const locateButton = qaArticle.getByRole("button", { name: /回到原题/ });
  assert.equal(
    await locateButton.getAttribute("aria-label"),
    "回到原题 #" + uiTodo.seq,
    "回到原题按钮的 aria-label 应含完整序号",
  );
  const refAsked = qaPage.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      /\/invitations\/[^/]+\/ref$/.test(new URL(r.url()).pathname),
  );
  const returnAsked = qaPage.waitForResponse(
    (r) =>
      r.request().method() === "GET" &&
      new URL(r.url()).pathname === "/rooms/return",
  );
  const hashBefore = await qaPage.evaluate(() => location.hash);
  await locateButton.click();
  const refResponse = await refAsked;
  assert.equal(refResponse.status(), 200);
  const refBody = (await refResponse.json()) as { ref?: string };
  assert.deepEqual(Object.keys(refBody).sort(), ["expiresAtMs", "ref"]);
  assert(
    typeof refBody.ref === "string" && returnRefPattern.test(refBody.ref),
    "浏览器取得的引用应合法: " + JSON.stringify(refBody),
  );
  const returnResponse = await returnAsked;
  assert.equal(returnResponse.status(), 200);
  const returnBody = (await returnResponse.json()) as {
    code?: string;
    roomId?: string;
    topicId?: string;
    publicSeq?: number;
  };
  assert.equal(returnBody.code, "ok");
  assert.equal(returnBody.roomId, uiTodo.roomId);
  assert.equal(returnBody.topicId, uiTodo.topicId);
  assert.equal(returnBody.publicSeq, uiTodo.seq);
  // 话题选择框切到待办话题（离开默认话题）
  await waitFor(
    async () =>
      (await qaPage.locator('select[aria-label="选择话题"]').inputValue()) ===
      uiTodo.topicId,
    "话题选择框切到待办话题",
  );
  // 时间线渲染目标序号并滚动进入视口
  const targetItem = timeline.locator('li[data-seq="' + uiTodo.seq + '"]');
  await targetItem.waitFor();
  await waitFor(
    async () => (await scrollsOf(qaPage, uiTodo.seq)) >= 1,
    "scrollIntoView 滚到原题事件",
  );
  await waitFor(
    async () =>
      await targetItem.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return (
          rect.height > 0 && rect.top < window.innerHeight && rect.bottom > 0
        );
      }),
    "原题事件进入视口",
  );
  // 不强制跳转、不唤起新页/客户端、一次性定位键已消费、草稿只留本机
  assert.equal(await qaPage.evaluate(() => location.hash), hashBefore);
  assert.equal(await qaPage.evaluate(() => location.hash), "#rooms");
  assert.equal(
    (
      await qaPage.evaluate(
        () => (window as unknown as { __opened: string[] }).__opened,
      )
    ).length,
    0,
    "不得调用 window.open",
  );
  assert.equal(qaKit.context.pages().length, 1, "不得打开新页面");
  await waitFor(
    async () =>
      (await qaPage.evaluate(
        (key) => sessionStorage.getItem(key),
        qaReturnKey,
      )) === null,
    "成功后一次性定位键清除",
  );
  assert.equal(
    await qaPage.evaluate(
      (key) => sessionStorage.getItem(key),
      "wb-room-topic:v1:qa:" + uiTodo.roomId,
    ),
    uiTodo.topicId,
    "选中话题应固定在待办话题",
  );
  const draftAfter = await qaPage.evaluate(
    (key) => sessionStorage.getItem(key),
    draftKeyA,
  );
  assert(
    (draftAfter ?? "").includes(DRAFT_UI),
    "定位后本机草稿应原样保留: " + draftAfter,
  );
  assert(
    !qaKit.bodies.some((body) => body.includes(DRAFT_UI)),
    "草稿不得上传到服务端",
  );
  await shot(qaPage, "docs/rooms-return-1440.png");
  // 键盘 Tab 可聚焦「回到原题」且 aria-label 完整
  await qaPage.locator('select[aria-label="选择话题"]').focus();
  let focusedLabel = "";
  for (let index = 0; index < 160; index++) {
    await qaPage.keyboard.press("Tab");
    focusedLabel = await qaPage.evaluate(
      () => document.activeElement?.getAttribute("aria-label") ?? "",
    );
    if (focusedLabel.startsWith("回到原题 #")) break;
  }
  assert.equal(
    focusedLabel,
    "回到原题 #" + uiTodo.seq,
    "Tab 应可聚焦回到原题且 aria-label 完整",
  );
  // 360 窄屏：卡片与按钮仍可见，再次回到原题仍滚动到原题，无横向溢出
  await qaPage.setViewportSize({ width: 360, height: 820 });
  await qaPage.waitForTimeout(400);
  assert(await qaArticle.isVisible(), "360 下待办卡片应可见");
  assert(await locateButton.isVisible(), "360 下回到原题按钮应可见");
  const refAsked360 = qaPage.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      /\/invitations\/[^/]+\/ref$/.test(new URL(r.url()).pathname),
  );
  const returnAsked360 = qaPage.waitForResponse(
    (r) =>
      r.request().method() === "GET" &&
      new URL(r.url()).pathname === "/rooms/return",
  );
  await locateButton.click();
  const refResponse360 = await refAsked360;
  assert.equal(refResponse360.status(), 200);
  const ref360 = (await refResponse360.json()) as { ref?: string };
  assert(typeof ref360.ref === "string" && returnRefPattern.test(ref360.ref));
  const return360 = await returnAsked360;
  assert.equal(return360.status(), 200);
  const body360 = (await return360.json()) as {
    code?: string;
    publicSeq?: number;
  };
  assert.equal(body360.code, "ok");
  assert.equal(body360.publicSeq, uiTodo.seq);
  await waitFor(
    async () => (await scrollsOf(qaPage, uiTodo.seq)) >= 2,
    "360 下再次回到原题也会滚动到原题事件",
  );
  for (const [selector, overflow] of Object.entries(await fitAt(qaPage)))
    assert(overflow <= 1, "360 布局溢出 " + selector + ": " + overflow);
  await shot(qaPage, "docs/rooms-return-360.png");
  // qa 手写回复发布成功（无设备、零安装），公开时间线仍无私有按钮与引用
  await qaPage.setViewportSize({ width: 1440, height: 900 });
  await qaArticle.getByLabel("公开回复").fill(REPLY_UI);
  const replyAsked = qaPage.waitForResponse(
    (r) =>
      r.request().method() === "POST" &&
      /\/invitations\/[^/]+\/actions$/.test(new URL(r.url()).pathname),
  );
  await qaArticle.getByRole("button", { name: "公开发布回复" }).click();
  const replyResponse = await replyAsked;
  const replyBody = (await replyResponse.json()) as any;
  assert.equal(replyResponse.status(), 200, JSON.stringify(replyBody));
  assert(
    ["ok", "replayed"].includes(replyBody.result?.code),
    JSON.stringify(replyBody),
  );
  assert.equal(replyBody.result?.outcome, "replied");
  await timeline.getByText(REPLY_UI, { exact: true }).waitFor();
  assert.equal(
    await timeline.getByRole("button", { name: /回到原题/ }).count(),
    0,
    "公开时间线内不得出现回到原题按钮",
  );
  const timelineText = await timeline.innerText();
  assert(!timelineText.includes("rr_"), "公开时间线不得出现定位引用");
  assert(
    !(await qaPage.locator("body").innerText()).includes("rr_"),
    "页面不得显示定位引用",
  );
  // 草稿仍未上传且仍在（切到待办话题后回到默认话题可见）
  assert(
    !qaKit.bodies.some((body) => body.includes(DRAFT_UI)),
    "回复后草稿仍未上传",
  );
  // 页面重新挂载（刷新，等价于重新登录后再进协作室）：本机定位键存在时自动解析一次
  await qaPage.evaluate(([key, value]) => sessionStorage.setItem(key, value), [
    qaReturnKey,
    ref360.ref!,
  ] as [string, string]);
  await qaPage.reload();
  await qaPage.locator('select[aria-label="选择话题"]').waitFor();
  await waitFor(
    async () => (await scrollsOf(qaPage, uiTodo.seq)) >= 1,
    "重新挂载后自动解析并滚动到原题事件",
  );
  await waitFor(
    async () =>
      (await qaPage.evaluate(
        (key) => sessionStorage.getItem(key),
        qaReturnKey,
      )) === null,
    "自动解析成功后一次性定位键清除",
  );
  assert.equal(await qaPage.evaluate(() => location.hash), "#rooms");
  assert.equal(
    await qaPage.locator('select[aria-label="选择话题"]').inputValue(),
    uiTodo.topicId,
    "重新挂载后仍固定到待办话题",
  );
  await timeline.locator('li[data-seq="' + uiTodo.seq + '"]').waitFor();
  assert(
    (await qaPage.locator("section.rooms-inbox").innerText()).includes(
      "飞书群内不提供私有按钮",
    ),
    "重新挂载后待办区仍显示静态说明",
  );
  assert.deepEqual(
    qaKit.errors,
    [],
    "qa 页面脚本错误: " + qaKit.errors.join("; "),
  );
  console.log("T6 qa 网页回到原题、360 窄屏、Tab 焦点与手写回复通过");

  // 无待办身份（ops，成员但无待办）打开同房：待办区无任何按钮
  const opsKit = await newKit(1440, 900);
  await signIn(opsKit, "ops");
  await enterRooms(opsKit, uiTodo.roomId);
  const opsInbox = opsKit.page.locator('section[aria-label="我的待办"]');
  await opsInbox.waitFor();
  assert.equal(
    await opsInbox.getByRole("button").count(),
    0,
    "无待办身份的待办区不应出现任何按钮",
  );
  assert(
    (await opsInbox.innerText()).includes("飞书群内不提供私有按钮"),
    "无待办身份仍显示静态说明",
  );
  assert.deepEqual(
    opsKit.errors,
    [],
    "ops 页面脚本错误: " + opsKit.errors.join("; "),
  );
  console.log("T6 无待办身份待办区零按钮通过");

  // ----- T7 安装入口界面（dev 无设备且有待办） -----
  process.env.WB_ROOM_INSTALL_URL = installAddress;
  const devKit = await newKit(1440, 900);
  await signIn(devKit, "dev");
  await enterRooms(devKit, installTodo.roomId);
  await chooseTopic(devKit, installTopic);
  const devPage = devKit.page;
  const devArticle = () =>
    devPage.locator("section.rooms-inbox article.rooms-todo").first();
  await devArticle().waitFor();
  const installLink = devArticle().getByRole("link", { name: "安装桌面端" });
  await installLink.waitFor();
  assert.equal(await installLink.getAttribute("href"), installAddress);
  assert.equal(await installLink.getAttribute("target"), "_blank");
  assert.equal(await installLink.getAttribute("rel"), "noreferrer");
  assert(await installLink.isVisible(), "1440 下安装入口应可见");
  const wide = await overflowOf(devPage);
  assert(
    wide.scroll <= wide.client + 1,
    "1440 横向溢出: " + JSON.stringify(wide),
  );
  // 删除配置后刷新：链接消失，改为引导管理员，页面无任何硬编码安装地址
  delete process.env.WB_ROOM_INSTALL_URL;
  await devPage.reload();
  await devPage.getByRole("button", { name: "协作室", exact: true }).click();
  await chooseRoom(devKit, installTodo.roomId);
  await chooseTopic(devKit, installTopic);
  await devArticle().waitFor();
  await devArticle().getByText(returnNotices.entryMissing).waitFor();
  assert.equal(
    await devArticle().getByRole("link", { name: "安装桌面端" }).count(),
    0,
    "未配置时不应展示安装链接",
  );
  assert.equal(
    await devPage.locator('a[href*="install"]').count(),
    0,
    "未配置时页面不得出现任何安装地址",
  );
  assert.equal(
    await devPage.locator('section.rooms-inbox a[href^="http"]').count(),
    0,
    "待办区不得出现硬编码 http(s) 地址",
  );
  assert(
    !(await devPage.locator("body").innerText()).includes(
      "install.example.invalid",
    ),
    "页面不得回显被删除的安装地址",
  );
  const missingWide = await overflowOf(devPage);
  assert(
    missingWide.scroll <= missingWide.client + 1,
    "1440 横向溢出: " + JSON.stringify(missingWide),
  );
  // 360 窄屏复检：仍可见且不溢出
  await devPage.setViewportSize({ width: 360, height: 820 });
  await devPage.waitForTimeout(400);
  assert(
    await devArticle().getByText(returnNotices.entryMissing).isVisible(),
    "360 下未配置提示应可见",
  );
  for (const [selector, overflow] of Object.entries(await fitAt(devPage)))
    assert(overflow <= 1, "360 布局溢出 " + selector + ": " + overflow);
  const narrow = await overflowOf(devPage);
  assert(
    narrow.scroll <= narrow.client + 1,
    "360 横向溢出: " + JSON.stringify(narrow),
  );
  assert.deepEqual(
    devKit.errors,
    [],
    "dev 页面脚本错误: " + devKit.errors.join("; "),
  );
  assert.equal(
    (
      await sql("SELECT count(*)::int AS n FROM duet_device WHERE tenant=$1", [
        tenant,
      ])
    )[0].n,
    0,
    "安装入口走查全程没有任何设备行",
  );
  console.log("T7 安装入口配置展示、移除后引导管理员与 360 复检通过");

  for (const kit of kits) {
    if (kit.page.isClosed()) continue;
    assert.deepEqual(kit.errors, [], "页面脚本错误: " + kit.errors.join("; "));
  }
  // 最终隐私扫描：引用表不出现明文引用；outbox/事件不含定位引用
  for (const row of await sql(
    "SELECT row_to_json(t)::text AS j FROM room_todo_ref t WHERE t.tenant=$1",
    tenant,
  ))
    assert(!(row.j as string).includes("rr_"), "引用表不得出现明文引用");
  for (const row of await sql(
    "SELECT text FROM room_outbox WHERE tenant=$1",
    tenant,
  ))
    assert(!(row.text as string).includes("rr_"), "outbox 不得出现定位引用");
  console.log("room-return OK");
} finally {
  restoreEnv();
  if (keepFresh) clearInterval(keepFresh);
  if (browser) await browser.close().catch(() => {});
  if (app) await app.close().catch(() => {});
  if (db) await db.pool.end().catch(() => {});
  pg.stop();
}
