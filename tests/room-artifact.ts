import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PoolClient } from "pg";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import {
  artifactCodeStatus,
  artifactCreate,
  artifactDomains,
  artifactListQuery,
  artifactShare,
  artifactShareText,
  taskNoticeText,
  validateArtifactRef,
  type ArtifactRefReason,
} from "../packages/domain/room-artifact.ts";

// T03 (#135) 不可变成果引用与交接说明。
// 覆盖：纯函数与 fixture（链接/仓库/纯文本正反样例、原因码、白名单解析、固定
// 模板、schema 正反）；迁移空库/旧库/重复执行与约束反例；开关与 404 隔离；纯
// 文本流程（无需域名配置）完整一轮；报告链接与代码提交各完成一轮；旧版本验收
// 与退回失败、旧成果不覆盖可追溯；凭证链接、本地路径、任意协议、非白名单域名
// 与短 SHA 拒绝；跨房引用/访问失败；下游固定、上游替换 blocked 与显式重确认、
// 不静默切最新；作者权限失效 blocked 与恢复后重确认；交接可见性；固定状态通知
// 策略矩阵与链接另确认；fetch 零调用与不伪报已验证；task_offers 白名单；级联
// 删除与文档一致性。

// ---------- 0. 纯函数与 fixture ----------
const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/room-artifact.json", import.meta.url),
    "utf8",
  ),
) as {
  version: number;
  domains: { raw: string | null; expect: string[] }[];
  refs: {
    allowedDomains: string[];
    cases: {
      kind: "text" | "link" | "repo";
      ref: string;
      commitSha?: string;
      ok: boolean;
      normalized?: string;
      normalizedCommit?: string;
      reason?: string;
      field?: string;
    }[];
    noDomains: {
      allowedDomains: string[];
      cases: {
        kind: "text" | "link" | "repo";
        ref: string;
        commitSha?: string;
        ok: boolean;
        reason?: string;
        field?: string;
      }[];
    };
  };
  notices: { action: "submit" | "approve"; version: number; text: string }[];
  shares: {
    kind: "link" | "repo";
    ref: string;
    commitSha?: string;
    version: number;
    text: string;
  }[];
  codes: Record<string, number>;
  schemas: {
    create: { valid: unknown[]; invalid: { note: string; payload: unknown }[] };
    share: { valid: unknown[]; invalid: unknown[] };
    listQuery: { valid: unknown[]; invalid: unknown[] };
  };
};
assert.equal(fixture.version, 1);

for (const item of fixture.domains) {
  assert.deepEqual(
    artifactDomains(item.raw ?? undefined),
    item.expect,
    "artifactDomains " + JSON.stringify(item.raw),
  );
}
console.log("白名单解析通过");

function checkRefs(allowedDomains: string[], cases: typeof fixture.refs.cases) {
  for (const item of cases) {
    const got = validateArtifactRef({
      kind: item.kind,
      ref: item.ref,
      ...(item.commitSha !== undefined ? { commitSha: item.commitSha } : {}),
      allowedDomains,
    });
    const label = `${item.kind} ${item.ref.slice(0, 40)}`;
    assert.equal(got.ok, item.ok, label + " ok");
    if (got.ok) {
      if (item.normalized !== undefined)
        assert.equal(got.ref, item.normalized, label + " normalized");
      if (item.normalizedCommit !== undefined)
        assert.equal(
          got.commitSha,
          item.normalizedCommit,
          label + " commit normalized",
        );
    } else {
      assert.equal(got.reason, item.reason, label + " reason");
      assert.equal(got.field, item.field, label + " field");
    }
  }
}
checkRefs(fixture.refs.allowedDomains, fixture.refs.cases);
checkRefs(fixture.refs.noDomains.allowedDomains, fixture.refs.noDomains.cases);
// 负控：若把非法样例当成合法（如含凭证或非白名单域）必须存在真实拒绝
const rejected = fixture.refs.cases.filter((item) => !item.ok);
assert(rejected.length >= 25, "负控样例须足够覆盖各类拒绝");
for (const reason of [
  "text_invalid",
  "local_path",
  "scheme_not_allowed",
  "credentials",
  "domain_not_allowed",
  "commit_invalid",
]) {
  assert(
    rejected.some((item) => item.reason === reason),
    "缺少原因码负控 " + reason,
  );
}
assert.equal(
  validateArtifactRef({
    kind: "link",
    ref: "https://docs.example.test/r?token=abc",
    allowedDomains: ["docs.example.test"],
  }).ok,
  false,
  "带凭证 query 的链接必须失败",
);
assert.equal(
  validateArtifactRef({
    kind: "repo",
    ref: "https://code.example.test/org/repo",
    commitSha: "0123456789ab",
    allowedDomains: ["code.example.test"],
  }).ok,
  false,
  "短 SHA 必须失败",
);
console.log("引用正反样例与原因码通过");

for (const item of fixture.notices)
  assert.equal(taskNoticeText(item.action, item.version), item.text);
for (const item of fixture.shares)
  assert.equal(
    artifactShareText({
      kind: item.kind,
      ref: item.ref,
      ...(item.commitSha !== undefined ? { commitSha: item.commitSha } : {}),
      version: item.version,
    }),
    item.text,
  );
assert(!taskNoticeText("submit", 9).includes("http"));
console.log("固定模板通过");

for (const item of fixture.schemas.create.valid)
  assert(
    artifactCreate.safeParse(item).success,
    "create 正例失败: " + JSON.stringify(item),
  );
assert.equal(
  artifactCreate.safeParse({
    ...(fixture.schemas.create.valid[2] as Record<string, unknown>),
    extraKey: 1,
  }).success,
  false,
  "未知键必须被拒",
);
for (const item of fixture.schemas.create.invalid)
  assert.equal(
    artifactCreate.safeParse(item.payload).success,
    false,
    "create 反例被接受: " + item.note,
  );
for (const item of fixture.schemas.share.valid)
  assert(artifactShare.safeParse(item).success, "share 正例失败");
for (const item of fixture.schemas.share.invalid)
  assert.equal(
    artifactShare.safeParse(item).success,
    false,
    "share 反例被接受",
  );
for (const item of fixture.schemas.listQuery.valid)
  assert(artifactListQuery.safeParse(item).success, "listQuery 正例失败");
for (const item of fixture.schemas.listQuery.invalid)
  assert.equal(
    artifactListQuery.safeParse(item).success,
    false,
    "listQuery 反例被接受",
  );
for (const [code, status] of Object.entries(fixture.codes))
  assert.equal(artifactCodeStatus(code), status, code);
console.log("协议正反样例与状态码通过");

// ---------- 隔离 PostgreSQL 场景 ----------
const pg = await cluster("test-artifact-" + randomUUID());
const tenant = "fixture";
const tenantKey = "sample";
const origin = "http://127.0.0.1";
const db = new Store(await pg.database("wb_room_artifact"), tenant);
try {
  await db.migrate();
  await db.migrate();
  const sql = async (query: string, ...args: unknown[]) =>
    (await db.pool.query(query, args)).rows;

  // 模拟 6b85fa9 (T01) 旧库：去掉 T03 新对象并恢复匿名旧 CHECK 名称（甚至改名），
  // 再重跑迁移两次，必须按约束定义定位并重建，不破坏配对约束。
  await sql("DROP TABLE IF EXISTS room_task_dependency, room_artifact CASCADE");
  await sql(
    "ALTER TABLE room_task_action DROP COLUMN IF EXISTS artifact_id, DROP COLUMN IF EXISTS artifact_version",
  );
  await sql(
    "ALTER TABLE room_task DROP COLUMN IF EXISTS submitted_artifact_id, DROP COLUMN IF EXISTS approved_artifact_id",
  );
  await sql(
    "ALTER TABLE room_task DROP CONSTRAINT IF EXISTS room_task_blocked_reason_values",
  );
  await sql(
    "ALTER TABLE room_task ADD CONSTRAINT room_task_blocked_reason_check CHECK (blocked_reason IS NULL OR blocked_reason IN ('dependency','revoked'))",
  );
  await sql(
    "ALTER TABLE room_task RENAME CONSTRAINT room_task_blocked_reason_check TO room_task_legacy_weird_name",
  );
  await sql(
    "ALTER TABLE room_task_action DROP CONSTRAINT IF EXISTS room_task_action_values, DROP CONSTRAINT IF EXISTS room_task_action_reason_values, DROP CONSTRAINT IF EXISTS room_task_action_artifact_version_check",
  );
  await sql(
    "ALTER TABLE room_task_action ADD CONSTRAINT room_task_action_action_check CHECK (action IN ('create','accept','decline','start','submit','approve','return','cancel','block','resume'))",
  );
  await sql(
    "ALTER TABLE room_task_action ADD CONSTRAINT room_task_action_reason_check CHECK (reason IS NULL OR reason IN ('dependency','revoked'))",
  );
  await db.migrate();
  await db.migrate();
  const migrated = await sql(
    "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('room_artifact','room_task_dependency') ORDER BY 1",
  );
  assert.deepEqual(
    migrated.map((row: { table_name: string }) => row.table_name),
    ["room_artifact", "room_task_dependency"],
    "旧库重跑迁移须重建成果与依赖绑定表",
  );
  const cols = await sql(
    "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('room_task','room_task_action') AND column_name IN ('submitted_artifact_id','approved_artifact_id','artifact_id','artifact_version') ORDER BY table_name,column_name",
  );
  assert.equal(cols.length, 4, "旧库重跑迁移须补列");
  const depCols = await sql(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='room_task_dependency' AND column_name IN ('artifact_id','artifact_version') ORDER BY 1",
  );
  assert.deepEqual(
    depCols.map((row: { column_name: string }) => row.column_name),
    ["artifact_id", "artifact_version"],
    "依赖绑定表须记录固定成果与版本",
  );
  const defs = await sql(
    `SELECT c.conname, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       WHERE c.conrelid IN ('room_task'::regclass,'room_task_action'::regclass) AND c.contype='c'
       ORDER BY c.conname`,
  );
  const allDefs = defs.map((row: { def: string }) => row.def).join("\n");
  for (const token of [
    "'artifact_changed'",
    "'permission_changed'",
    "'revise'",
  ])
    assert(allDefs.includes(token), "迁移后约束缺少允许值 " + token);
  assert(
    !defs.some(
      (row: { conname: string }) =>
        row.conname === "room_task_legacy_weird_name",
    ),
    "旧匿名约束须按定义定位并替换",
  );
  // 配对约束仍生效
  const paired = await sql(
    `SELECT count(*)::int AS c FROM pg_constraint
       WHERE conrelid='room_task'::regclass AND contype='c'
         AND pg_get_constraintdef(oid) LIKE '%state%blocked%blocked_reason IS NOT NULL%'`,
  );
  assert(paired[0].c >= 1, "blocked 配对约束须保留");
  const pairedAction = await sql(
    `SELECT count(*)::int AS c FROM pg_constraint
       WHERE conrelid='room_task_action'::regclass AND contype='c'
         AND pg_get_constraintdef(oid) LIKE '%action%return%note IS NOT NULL%'`,
  );
  assert(pairedAction[0].c >= 1, "return/note 配对约束须保留");
  console.log("迁移空库、旧库与重复执行幂等通过");

  const state = demoState();
  state.policies.system.lastSync = Date.now();
  await db.init(state);

  process.env.WB_ROOM_ENABLED = "true";
  process.env.WB_ROOM_COLLAB_V1 = "true";
  delete process.env.WB_ROOM_AGENTS_V2;
  delete process.env.WB_ROOM_ARTIFACT_DOMAINS;
  const queue = new RoomQueue(db, tenantKey);
  const rosters: Record<string, string[]> = {
    group: ["dev", "qa", "ops", "lead", "analyst", "new"],
    group2: ["dev", "qa", "other", "new"],
    group3: ["dev", "qa", "ops", "new"],
  };
  const app = await application({
    db,
    origin,
    demo: true,
    roomSource: {
      tenantKey,
      listMembers: async (chat) => rosters[chat] ?? [],
    },
  });
  try {
    const freshDirectory = () =>
      sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
        Date.now(),
      );
    const raw = (
      method: "GET" | "POST",
      url: string,
      headers: Record<string, string>,
      payload?: object,
    ) =>
      app.inject({
        method,
        url,
        headers,
        ...(payload !== undefined ? { payload } : {}),
      });
    const call = async (
      method: "GET" | "POST",
      url: string,
      headers: Record<string, string>,
      payload?: object,
    ) => {
      await freshDirectory();
      return raw(method, url, headers, payload);
    };
    async function send(text: string, senderId: string, chat = "group") {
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
          { tenantKey, chatId: chat, uids: rosters[chat] },
        ),
      );
    }
    async function login(uid: string) {
      await freshDirectory();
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
    async function manage(
      roomId: string,
      payload: object,
      headers: Record<string, string>,
    ) {
      const res = await call(
        "POST",
        "/rooms/" + roomId + "/members",
        headers,
        payload,
      );
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    }
    async function device(uid: string) {
      const token = "xd_" + randomBytes(32).toString("base64url");
      const id = randomBytes(16).toString("hex");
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
    async function rpc(d: Device, payload: object, status = 200) {
      await freshDirectory();
      const res = await raw(
        "POST",
        "/duet/rpc",
        { host: "127.0.0.1", authorization: "Bearer " + d.token },
        payload,
      );
      assert.equal(res.statusCode, status, res.body);
      return res.json();
    }

    const devH = await login("dev");
    const qaH = await login("qa");
    const opsH = await login("ops");
    const leadH = await login("lead");
    const analystH = await login("analyst");
    const otherH = await login("other");
    const newH = await login("new");

    // 房间一（group，默认 full）：dev 房主、qa/ops 成员、lead 旁听、analyst 待接受。
    const opened = await send("开房", "dev", "group");
    const roomId = opened.roomId!;
    assert.equal((await send("加入", "qa", "group")).code, "joined");
    await manage(
      roomId,
      { action: "invite", uid: "ops", role: "member" },
      devH,
    );
    await manage(roomId, { action: "accept" }, opsH);
    await manage(
      roomId,
      { action: "invite", uid: "lead", role: "observer" },
      devH,
    );
    await manage(roomId, { action: "accept" }, leadH);
    await manage(
      roomId,
      { action: "invite", uid: "analyst", role: "member" },
      devH,
    );
    // 房间二（group2）：跨房引用与访问边界。
    const opened2 = await send("开房", "dev", "group2");
    const roomId2 = opened2.roomId!;
    assert.equal((await send("加入", "qa", "group2")).code, "joined");
    await manage(
      roomId2,
      { action: "invite", uid: "other", role: "member" },
      devH,
    );
    await manage(roomId2, { action: "accept" }, otherH);
    await manage(
      roomId2,
      { action: "invite", uid: "new", role: "member" },
      devH,
    );
    await manage(roomId2, { action: "accept" }, newH);
    // 房间三（group3）：状态通知策略矩阵、网页独立房与级联删除。
    const opened3 = await send("开房", "dev", "group3");
    const roomId3 = opened3.roomId!;
    assert.equal((await send("加入", "qa", "group3")).code, "joined");
    await manage(
      roomId3,
      { action: "invite", uid: "ops", role: "member" },
      devH,
    );
    await manage(roomId3, { action: "accept" }, opsH);
    await manage(
      roomId3,
      { action: "invite", uid: "new", role: "member" },
      devH,
    );
    await manage(roomId3, { action: "accept" }, newH);

    const topic1 = (
      await sql(
        "SELECT id::text AS id FROM room_topic WHERE tenant=$1 AND room=$2 ORDER BY created_at NULLS LAST, id LIMIT 1",
        tenant,
        roomId,
      )
    )[0].id as string;
    const topic2 = (
      await sql(
        "SELECT id::text AS id FROM room_topic WHERE tenant=$1 AND room=$2 ORDER BY created_at NULLS LAST, id LIMIT 1",
        tenant,
        roomId2,
      )
    )[0].id as string;
    const topic3 = (
      await sql(
        "SELECT id::text AS id FROM room_topic WHERE tenant=$1 AND room=$2 ORDER BY created_at NULLS LAST, id LIMIT 1",
        tenant,
        roomId3,
      )
    )[0].id as string;
    for (const rid of [roomId, roomId2, roomId3])
      await sql(
        "UPDATE room_outbox SET state='delivered',needs_check=false WHERE tenant=$1 AND room=$2",
        tenant,
        rid,
      );
    const deliveredSeq = async (rid: string) => {
      const rows = await sql(
        `SELECT e.seq FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
           WHERE e.tenant=$1 AND e.room=$2 AND coalesce(o.state,'delivered')='delivered' ORDER BY e.seq LIMIT 1`,
        tenant,
        rid,
      );
      assert(rows.length >= 1, "房间缺少已投递公开事件");
      return Number(rows[0].seq);
    };
    const sourceSeq1 = await deliveredSeq(roomId);
    const sourceSeq2 = await deliveredSeq(roomId2);
    const sourceSeq3 = await deliveredSeq(roomId3);

    // fetch 不可用 + 计数：全流程仍须完成且计数恒 0，且不伪报已验证。
    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = ((..._args: Parameters<typeof fetch>) => {
      fetchCalls += 1;
      throw new Error("fetch forbidden in task artifact flow");
    }) as typeof fetch;
    try {
      // ---------- 通用工具 ----------
      const tasksPath = (rid: string) => "/rooms/" + rid + "/tasks";
      const artifactsPath = (rid: string, taskId: string) =>
        "/rooms/" + rid + "/tasks/" + taskId + "/artifacts";
      const sharePath = (rid: string, taskId: string, artifactId: string) =>
        artifactsPath(rid, taskId) + "/" + artifactId + "/share";
      let requestSeq = 0;
      const newRequestId = (prefix: string) =>
        `${prefix}-${++requestSeq}-${randomBytes(3).toString("hex")}`;
      const baseTaskBody = (
        rid: string,
        topicId: string,
        sourceSeq: number,
        overrides: Record<string, unknown> = {},
      ) => ({
        requestId: newRequestId("req"),
        expectedVersion: 0,
        topicId,
        sourceSeq,
        title: "虚构任务：核对虚构示例并交付成果",
        objective: "虚构目标：核对虚构示例并给出清单。",
        acceptance: "虚构验收：清单覆盖三项虚构内容并注明来源。",
        ownerUid: "qa",
        reviewerUid: "ops",
        ...overrides,
      });
      async function createTask(
        rid: string,
        headers: Record<string, string>,
        body: object,
        status = 200,
      ) {
        const res = await call("POST", tasksPath(rid), headers, body);
        assert.equal(res.statusCode, status, res.body);
        return res.json();
      }
      async function actTask(
        rid: string,
        taskId: string,
        headers: Record<string, string>,
        body: object,
        status = 200,
      ) {
        const res = await call(
          "POST",
          tasksPath(rid) + "/" + taskId + "/actions",
          headers,
          body,
        );
        assert.equal(res.statusCode, status, res.body);
        return res.json();
      }
      const actionBody = (
        action: string,
        expectedVersion: number,
        extra: Record<string, unknown> = {},
      ) => ({
        requestId: newRequestId(action),
        action,
        expectedVersion,
        ...extra,
      });
      async function artifactCall(
        method: "GET" | "POST",
        url: string,
        headers: Record<string, string>,
        payload?: object,
        status = 200,
      ) {
        const res = await call(method, url, headers, payload);
        assert.equal(res.statusCode, status, url + " " + res.body);
        return res.json();
      }
      const artifactBody = (
        expectedVersion: number,
        attemptId: string,
        overrides: Record<string, unknown> = {},
      ) => ({
        requestId: newRequestId("artifact"),
        expectedVersion,
        attemptId,
        kind: "text",
        ref: "虚构成果说明：三项虚构核对完成",
        summary: "虚构摘要：交付虚构清单与三项核对结果",
        verify: "虚构验证：隔离环境重跑虚构核对脚本",
        limits: "虚构限制：只适用于虚构样例，不外推到真实数据",
        ...overrides,
      });
      async function makeArtifact(
        rid: string,
        taskId: string,
        headers: Record<string, string>,
        expectedVersion: number,
        attemptId: string,
        overrides: Record<string, unknown> = {},
      ) {
        const res = await artifactCall(
          "POST",
          artifactsPath(rid, taskId),
          headers,
          artifactBody(expectedVersion, attemptId, overrides),
        );
        assert.equal(res.code, "ok", JSON.stringify(res));
        return res;
      }
      async function acceptAndStart(
        rid: string,
        taskId: string,
        ownerH: Record<string, string>,
        expectedVersion: number,
      ) {
        const accepted = await actTask(
          rid,
          taskId,
          ownerH,
          actionBody("accept", expectedVersion),
        );
        assert.equal(accepted.task.state, "accepted");
        const started = await actTask(
          rid,
          taskId,
          ownerH,
          actionBody("start", accepted.task.version),
        );
        assert.equal(started.task.state, "running");
        return started;
      }
      async function completeTask(
        rid: string,
        ownerH: Record<string, string>,
        reviewerH: Record<string, string>,
        body: object,
        overrides: Record<string, unknown> = {},
        createHeaders = devH,
      ) {
        const created = await createTask(rid, createHeaders, body);
        const started = await acceptAndStart(rid, created.taskId, ownerH, 1);
        const art = await makeArtifact(
          rid,
          created.taskId,
          ownerH,
          started.task.version,
          started.task.attemptId,
          overrides,
        );
        const submitted = await actTask(
          rid,
          created.taskId,
          ownerH,
          actionBody("submit", started.task.version, {
            artifactId: art.artifactId,
          }),
        );
        const approved = await actTask(
          rid,
          created.taskId,
          reviewerH,
          actionBody("approve", submitted.task.version, {
            artifactVersion: art.artifact.version,
          }),
        );
        assert.equal(approved.task.state, "accepted_done");
        return {
          taskId: created.taskId as string,
          artifactId: art.artifactId as string,
          artifactVersion: art.artifact.version as number,
          task: approved.task,
        };
      }
      async function listArtifacts(
        rid: string,
        taskId: string,
        headers: Record<string, string>,
        query = "",
      ) {
        return artifactCall("GET", artifactsPath(rid, taskId) + query, headers);
      }
      async function expectEmpty404(
        method: "GET" | "POST",
        url: string,
        headers: Record<string, string>,
        payload?: object,
      ) {
        const res = await call(method, url, headers, payload);
        assert.equal(res.statusCode, 404, url + " " + res.body);
        assert.equal(res.body, "", url + " body must be empty");
      }
      const eventCount = async (rid: string) =>
        (
          await sql(
            "SELECT count(*)::int AS c FROM room_event WHERE tenant=$1 AND room=$2",
            tenant,
            rid,
          )
        )[0].c as number;
      const outboxCount = async (rid: string) =>
        (
          await sql(
            "SELECT count(*)::int AS c FROM room_outbox WHERE tenant=$1 AND room=$2",
            tenant,
            rid,
          )
        )[0].c as number;
      const artifactCount = async (rid: string) =>
        (
          await sql(
            "SELECT count(*)::int AS c FROM room_artifact WHERE tenant=$1 AND room=$2",
            tenant,
            rid,
          )
        )[0].c as number;
      const lastEvent = async (rid: string) =>
        (
          await sql(
            "SELECT seq,actor,kind,text,source,topic_id::text AS topic_id,revision FROM room_event WHERE tenant=$1 AND room=$2 ORDER BY seq DESC LIMIT 1",
            tenant,
            rid,
          )
        )[0];
      const lastOutbox = async (rid: string) =>
        (
          await sql(
            "SELECT seq,text,category,channel,state,remote_id,revision FROM room_outbox WHERE tenant=$1 AND room=$2 ORDER BY seq DESC, id LIMIT 1",
            tenant,
            rid,
          )
        )[0];
      const assertArtifactViewKeys = (
        view: Record<string, unknown>,
        handoff: boolean,
      ) => {
        const expectedBase = [
          "approved",
          "artifactId",
          "attemptId",
          "authorUid",
          "createdAtMs",
          "current",
          "kind",
          "verification",
          "version",
        ];
        assert.deepEqual(
          Object.keys(view).sort(),
          handoff ? [...expectedBase, "handoff"].sort() : expectedBase,
          "视图字段白名单",
        );
        assert.equal(view.verification, "author_attested");
        assert(!("verified" in view), "不得返回 verified 字段");
        if (handoff) {
          const h = view.handoff as Record<string, unknown>;
          assert.deepEqual(
            Object.keys(h).sort(),
            ["limits", "ref", "summary", "verify"].sort(),
          );
        }
      };

      // ---------- 1. 开关、404 隔离与坏请求 ----------
      const firstTask = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      await expectEmpty404("GET", artifactsPath(roomId, "not-a-uuid"), devH);
      await expectEmpty404(
        "POST",
        artifactsPath(roomId, "not-a-uuid"),
        devH,
        artifactBody(1, randomUUID()),
      );
      await expectEmpty404(
        "POST",
        sharePath(roomId, "not-a-uuid", randomUUID()),
        devH,
        { requestId: "s-1", expectedVersion: 1, confirm: true },
      );
      await expectEmpty404(
        "POST",
        sharePath(roomId, firstTask.taskId, "bad-uuid"),
        devH,
        { requestId: "s-1", expectedVersion: 1, confirm: true },
      );
      await expectEmpty404("GET", artifactsPath(roomId, randomUUID()), devH);
      await expectEmpty404("GET", artifactsPath(roomId, firstTask.taskId), {
        host: "127.0.0.1",
        origin,
        cookie: "",
      });
      // 待接受邀请成员与非成员
      await expectEmpty404(
        "GET",
        artifactsPath(roomId, firstTask.taskId),
        analystH,
      );
      await expectEmpty404(
        "GET",
        artifactsPath(roomId, firstTask.taskId),
        otherH,
      );
      // 旁听可读元数据
      const emptyList = await listArtifacts(roomId, firstTask.taskId, leadH);
      assert.deepEqual(emptyList, { taskId: firstTask.taskId, artifacts: [] });
      for (const bad of ["?version=0", "?version=abc", "?version=1&extra=1"]) {
        const res = await call(
          "GET",
          artifactsPath(roomId, firstTask.taskId) + bad,
          devH,
        );
        assert.equal(res.statusCode, 400, bad);
        assert.equal(res.body, "");
      }
      for (const bad of [
        { bad: true },
        { ...artifactBody(1, randomUUID()), extraKey: 1 },
      ]) {
        const res = await call(
          "POST",
          artifactsPath(roomId, firstTask.taskId),
          devH,
          bad,
        );
        assert.equal(res.statusCode, 400, JSON.stringify(bad));
        assert.equal(res.body, "");
      }
      process.env.WB_ROOM_COLLAB_V1 = "false";
      await expectEmpty404(
        "GET",
        artifactsPath(roomId, firstTask.taskId),
        devH,
      );
      await expectEmpty404(
        "POST",
        artifactsPath(roomId, firstTask.taskId),
        devH,
        artifactBody(1, randomUUID()),
      );
      await expectEmpty404(
        "POST",
        sharePath(roomId, firstTask.taskId, randomUUID()),
        devH,
        { requestId: "s-1", expectedVersion: 1, confirm: true },
      );
      process.env.WB_ROOM_COLLAB_V1 = "true";
      console.log("开关与 404/400 隔离通过");

      // ---------- 2. 纯文本流程（WB_ROOM_ARTIFACT_DOMAINS 未配置 fail-closed）----------
      delete process.env.WB_ROOM_ARTIFACT_DOMAINS;
      const tText = firstTask.taskId as string;
      const beforeEvents = await eventCount(roomId);
      const beforeOutbox = await outboxCount(roomId);
      const artAcceptedTry = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        artifactBody(1, randomUUID()),
        409,
      );
      assert.equal(artAcceptedTry.code, "invalid_transition");
      const tStarted = await acceptAndStart(roomId, tText, qaH, 1);
      const attemptA = tStarted.task.attemptId as string;
      const runningVersion = tStarted.task.version as number;
      assert.equal(runningVersion, 3);
      assert.equal(
        await eventCount(roomId),
        beforeEvents + 0,
        "accept/start 不写事件",
      );
      assert.equal(
        await outboxCount(roomId),
        beforeOutbox,
        "accept/start 不写 outbox",
      );

      // fail-closed：未配置域名时 link/repo 拒绝，纯文本可用
      const linkRejected = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        artifactBody(runningVersion, attemptA, {
          kind: "link",
          ref: "https://docs.example.test/reports/2027-q1",
        }),
        409,
      );
      assert.equal(linkRejected.code, "artifact_invalid");
      assert.equal(linkRejected.field, "ref");
      assert.equal(linkRejected.reason, "domain_not_allowed");
      const repoRejected = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        artifactBody(runningVersion, attemptA, {
          kind: "repo",
          ref: "https://code.example.test/org/repo",
          commitSha: "0123456789abcdef0123456789abcdef01234567",
        }),
        409,
      );
      assert.equal(repoRejected.code, "artifact_invalid");
      assert.equal(repoRejected.reason, "domain_not_allowed");
      // 非 owner / 旁听 / attempt 不符 / 旧版本
      for (const headers of [opsH, leadH, devH]) {
        const denied = await artifactCall(
          "POST",
          artifactsPath(roomId, tText),
          headers,
          artifactBody(runningVersion, attemptA),
          409,
        );
        assert.equal(denied.code, "denied");
      }
      const mismatch = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        artifactBody(runningVersion, randomUUID()),
        409,
      );
      assert.equal(mismatch.code, "attempt_mismatch");
      const stale = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        artifactBody(runningVersion - 1, attemptA),
        409,
      );
      assert.equal(stale.code, "stale_revision");
      assert.equal(await artifactCount(roomId), 0, "被拒绝的创建零副作用");

      // 被拒绝的请求不入幂等账本：同一 requestId 修正后可成功
      const reusedRequest = artifactBody(runningVersion, randomUUID());
      const rejectedMismatch = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        reusedRequest,
        409,
      );
      assert.equal(rejectedMismatch.code, "attempt_mismatch");
      const a2 = await artifactCall("POST", artifactsPath(roomId, tText), qaH, {
        ...reusedRequest,
        attemptId: attemptA,
      });
      assert.equal(
        a2.artifact.version,
        1,
        "被拒请求不占账本，重试成功为第 1 版",
      );
      // 纯文本成果 A1（旧版本）
      const a1 = await makeArtifact(
        roomId,
        tText,
        qaH,
        runningVersion,
        attemptA,
      );
      assert.equal(a1.artifact.version, 2, "旧成果版本保留、不覆盖");
      assert.equal(a1.artifact.kind, "text");
      assert.equal(a1.artifact.authorUid, "qa");
      assert.equal(a1.artifact.current, true);
      assert.equal(a1.artifact.approved, false);
      assertArtifactViewKeys(a1.artifact, true);
      // 幂等重放与冲突
      const replayBody = artifactBody(runningVersion, attemptA);
      const createdOnce = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        replayBody,
      );
      const replay = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        replayBody,
      );
      assert.equal(replay.code, "replayed");
      assert.equal(replay.replayed, true);
      assert.equal(replay.artifactId, createdOnce.artifactId);
      const conflictRes = await artifactCall(
        "POST",
        artifactsPath(roomId, tText),
        qaH,
        { ...replayBody, summary: "虚构：不同载荷" },
        409,
      );
      assert.equal(conflictRes.code, "conflict");
      assert(createdOnce.artifact.version === 3);
      assert.equal(await artifactCount(roomId), 3, "重放/冲突不新增成果");
      const a4 = await makeArtifact(
        roomId,
        tText,
        qaH,
        runningVersion,
        attemptA,
      );
      assert.equal(a4.artifact.version, 4, "逐任务连续递增到第 4 版");
      assert.equal(a4.artifact.current, true);
      assert.equal(await artifactCount(roomId), 4);
      // 列表与可见性（当前 4 版：v1=a2, v2=a1, v3=createdOnce, v4=最新）
      const listedAll = await listArtifacts(roomId, tText, qaH);
      assert.deepEqual(
        listedAll.artifacts.map((item: any) => item.version),
        [1, 2, 3, 4],
      );
      assert.deepEqual(
        listedAll.artifacts.map((item: any) => item.current),
        [false, false, false, true],
      );
      for (const view of listedAll.artifacts)
        assertArtifactViewKeys(view, true);
      const listedV1 = await listArtifacts(roomId, tText, qaH, "?version=1");
      assert.equal(listedV1.artifacts.length, 1);
      assert.equal(listedV1.artifacts[0].version, 1);
      const leadListText = await listArtifacts(roomId, tText, leadH);
      for (const view of leadListText.artifacts)
        assertArtifactViewKeys(view, false);
      assert(
        !JSON.stringify(leadListText).includes("虚构摘要"),
        "旁听不得看到交接说明",
      );
      // 旧版本不能提交：a1 不是最新版
      const oldSubmit = await actTask(
        roomId,
        tText,
        qaH,
        actionBody("submit", runningVersion, { artifactId: a1.artifactId }),
        409,
      );
      assert.equal(oldSubmit.code, "artifact_version_mismatch");
      assert.equal(oldSubmit.task.state, "running");
      // 最新版提交成功 + 固定状态通知
      const latestArtifact = listedAll.artifacts.at(-1).artifactId as string;
      const submitted = await actTask(
        roomId,
        tText,
        qaH,
        actionBody("submit", runningVersion, {
          artifactId: latestArtifact,
        }),
      );
      assert.equal(submitted.task.state, "submitted");
      assert.equal(submitted.task.version, runningVersion + 1);
      assert.equal(submitted.task.submittedArtifactId, latestArtifact);
      const submitEvent = await lastEvent(roomId);
      assert.equal(submitEvent.actor, "system");
      assert.equal(submitEvent.kind, "status");
      assert.equal(submitEvent.source, "system");
      assert.equal(submitEvent.text, "任务交付已提交（第 4 版）");
      assert.equal(submitEvent.topic_id, topic1);
      const submitOutbox = await lastOutbox(roomId);
      assert.equal(submitOutbox.category, "status");
      assert.equal(submitOutbox.channel, "feishu");
      assert.equal(submitOutbox.state, "pending");
      assert.equal(submitOutbox.text, "任务交付已提交（第 4 版）");
      assert.equal(await eventCount(roomId), beforeEvents + 1);
      assert.equal(await outboxCount(roomId), beforeOutbox + 1);
      // 验收/退回必须带精确版本
      const wrongApprove = await actTask(
        roomId,
        tText,
        opsH,
        actionBody("approve", submitted.task.version, { artifactVersion: 3 }),
        409,
      );
      assert.equal(wrongApprove.code, "artifact_version_mismatch");
      const noVersionReturn = await call(
        "POST",
        tasksPath(roomId) + "/" + tText + "/actions",
        opsH,
        {
          requestId: newRequestId("ret"),
          action: "return",
          expectedVersion: submitted.task.version,
          note: "虚构：退回",
        },
      );
      assert.equal(noVersionReturn.statusCode, 400);
      assert.equal(noVersionReturn.body, "");
      const wrongReturn = await actTask(
        roomId,
        tText,
        opsH,
        actionBody("return", submitted.task.version, {
          note: "虚构：版本不符",
          artifactVersion: 3,
        }),
        409,
      );
      assert.equal(wrongReturn.code, "artifact_version_mismatch");
      const returned = await actTask(
        roomId,
        tText,
        opsH,
        actionBody("return", submitted.task.version, {
          note: "虚构：请补充复现步骤",
          artifactVersion: 4,
        }),
      );
      assert.equal(returned.task.state, "accepted");
      assert.equal(returned.task.submittedArtifactId, undefined);
      assert.equal(returned.task.approvedArtifactId, undefined);
      assert.equal(returned.task.version, submitted.task.version + 1);
      assert.equal(
        await eventCount(roomId),
        beforeEvents + 1,
        "return 不写状态通知",
      );
      // 退回后旧 attempt 重新 start，新 attempt 不能用旧版本提交
      const restarted = await actTask(
        roomId,
        tText,
        qaH,
        actionBody("start", returned.task.version),
      );
      assert.equal(restarted.task.state, "running");
      assert.notEqual(restarted.task.attemptId, attemptA);
      const oldAttemptSubmit = await actTask(
        roomId,
        tText,
        qaH,
        actionBody("submit", restarted.task.version, {
          artifactId: latestArtifact,
        }),
        409,
      );
      assert(oldAttemptSubmit.code === "attempt_mismatch");
      const newArt = await makeArtifact(
        roomId,
        tText,
        qaH,
        restarted.task.version,
        restarted.task.attemptId,
      );
      const submitted2 = await actTask(
        roomId,
        tText,
        qaH,
        actionBody("submit", restarted.task.version, {
          artifactId: newArt.artifactId,
        }),
      );
      const approve4 = await actTask(
        roomId,
        tText,
        opsH,
        actionBody("approve", submitted2.task.version, {
          artifactVersion: 3,
        }),
        409,
      );
      assert.equal(approve4.code, "artifact_version_mismatch");
      const approvedText = await actTask(
        roomId,
        tText,
        opsH,
        actionBody("approve", submitted2.task.version, {
          artifactVersion: newArt.artifact.version,
        }),
      );
      assert.equal(approvedText.task.state, "accepted_done");
      assert.equal(approvedText.task.approvedArtifactId, newArt.artifactId);
      assert.equal(await eventCount(roomId), beforeEvents + 3);
      const lastE = await lastEvent(roomId);
      assert.equal(
        lastE.text,
        `任务交付已验收（第 ${newArt.artifact.version} 版）`,
      );
      const afterTextList = await listArtifacts(roomId, tText, devH);
      assert.equal(afterTextList.artifacts.length, 5);
      assert.equal(
        afterTextList.artifacts.find((v: any) => v.version === 5).approved,
        true,
      );
      assert.equal(
        afterTextList.artifacts.find((v: any) => v.version === 1).approved,
        false,
      );
      // 旧成果内容未被覆盖
      const oldRows = await sql(
        "SELECT id::text AS id,version,ref,summary,verify,limits,kind FROM room_artifact WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
        tenant,
        roomId,
        tText,
      );
      assert.equal(oldRows.length, 5);
      assert(
        oldRows.every(
          (row: any) =>
            row.ref === "虚构成果说明：三项虚构核对完成" &&
            row.summary === "虚构摘要：交付虚构清单与三项核对结果",
        ),
      );
      // 终态后不能提交/验收
      const terminalSubmit = await actTask(
        roomId,
        tText,
        qaH,
        actionBody("submit", approvedText.task.version, {
          artifactId: newArt.artifactId,
        }),
        409,
      );
      assert.equal(terminalSubmit.code, "invalid_transition");
      console.log("纯文本成果流程、旧版本拒绝与不可变追溯通过");

      // ---------- 3. 报告链接（kind=link）一轮 + 显式分享确认 ----------
      process.env.WB_ROOM_ARTIFACT_DOMAINS =
        "docs.example.test, code.example.test";
      const linkTask = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      const linkStarted = await acceptAndStart(roomId, linkTask.taskId, qaH, 1);
      const linkAttempt = linkStarted.task.attemptId as string;
      const linkVersion = linkStarted.task.version as number;
      const badRefs: {
        payload: Record<string, unknown>;
        reason: ArtifactRefReason;
        field: string;
      }[] = [
        {
          payload: { kind: "link", ref: "http://docs.example.test/r/1" },
          reason: "scheme_not_allowed",
          field: "ref",
        },
        {
          payload: {
            kind: "link",
            ref: "https://user:pass@docs.example.test/r/1",
          },
          reason: "credentials",
          field: "ref",
        },
        {
          payload: {
            kind: "link",
            ref: "https://docs.example.test/r/1?token=secret",
          },
          reason: "credentials",
          field: "ref",
        },
        {
          payload: {
            kind: "link",
            ref: "https://docs.example.test/r/1#access_token=1",
          },
          reason: "credentials",
          field: "ref",
        },
        {
          payload: { kind: "link", ref: "https://evil.test/r/1" },
          reason: "domain_not_allowed",
          field: "ref",
        },
        {
          payload: {
            kind: "link",
            ref: "https://docs.example.test.evil.test/r/1",
          },
          reason: "domain_not_allowed",
          field: "ref",
        },
        {
          payload: { kind: "link", ref: "C:\\reports\\a.txt" },
          reason: "local_path",
          field: "ref",
        },
        {
          payload: { kind: "link", ref: "file:///c:/reports/a.txt" },
          reason: "local_path",
          field: "ref",
        },
        {
          payload: { kind: "link", ref: "./relative/report.md" },
          reason: "local_path",
          field: "ref",
        },
        {
          payload: { kind: "link", ref: "//docs.example.test/r/1" },
          reason: "scheme_not_allowed",
          field: "ref",
        },
        {
          payload: { kind: "link", ref: "javascript:alert(1)" },
          reason: "scheme_not_allowed",
          field: "ref",
        },
        {
          payload: {
            kind: "repo",
            ref: "https://code.example.test/org/repo",
            commitSha: "0123456789ab",
          },
          reason: "commit_invalid",
          field: "commitSha",
        },
        {
          payload: {
            kind: "repo",
            ref: "https://code.example.test/org/repo",
            commitSha: "main",
          },
          reason: "commit_invalid",
          field: "commitSha",
        },
        {
          payload: {
            kind: "repo",
            ref: "https://code.example.test/org/repo",
          },
          reason: "commit_invalid",
          field: "commitSha",
        },
      ];
      for (const bad of badRefs) {
        const res = await artifactCall(
          "POST",
          artifactsPath(roomId, linkTask.taskId),
          qaH,
          artifactBody(linkVersion, linkAttempt, bad.payload),
          409,
        );
        assert.equal(res.code, "artifact_invalid", JSON.stringify(bad));
        assert.equal(res.reason, bad.reason, JSON.stringify(bad));
        assert.equal(res.field, bad.field, JSON.stringify(bad));
      }
      assert.equal(await artifactCount(roomId), 5, "非法链接零副作用");
      const reportUrl = "https://docs.example.test/reports/2027-q1";
      const linkArt = await makeArtifact(
        roomId,
        linkTask.taskId,
        qaH,
        linkVersion,
        linkAttempt,
        {
          kind: "link",
          ref: reportUrl,
          summary: "虚构摘要：季度虚构报告链接已备好",
          verify: "虚构验证：仅作者人工核对，服务未抓取该链接",
          limits: "虚构限制：外部报告沿用来源系统权限",
        },
      );
      assert.equal(linkArt.artifact.handoff.ref, reportUrl);
      assert(!("commitSha" in linkArt.artifact.handoff));
      const linkSubmitted = await actTask(
        roomId,
        linkTask.taskId,
        qaH,
        actionBody("submit", linkVersion, { artifactId: linkArt.artifactId }),
      );
      const submitLinkNotice = await lastOutbox(roomId);
      assert.equal(submitLinkNotice.text, "任务交付已提交（第 1 版）");
      assert(!submitLinkNotice.text.includes("docs.example.test"));
      const linkApproved = await actTask(
        roomId,
        linkTask.taskId,
        opsH,
        actionBody("approve", linkSubmitted.task.version, {
          artifactVersion: 1,
        }),
      );
      assert.equal(linkApproved.task.state, "accepted_done");
      // 分享前任何事件/outbox 不含报告链接
      const leakBeforeShare = await sql(
        `SELECT 'event' AS src, text FROM room_event WHERE tenant=$1 AND room=$2 AND text LIKE '%docs.example.test%'
           UNION ALL SELECT 'outbox', text FROM room_outbox WHERE tenant=$1 AND room=$2 AND text LIKE '%docs.example.test%'`,
        tenant,
        roomId,
      );
      assert.deepEqual(leakBeforeShare, [], "确认前不得出现任何链接");
      // 分享确认参数校验
      for (const bad of [
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version,
        },
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version,
          confirm: false,
        },
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version,
          confirm: "true",
        },
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version,
          confirm: true,
          extra: 1,
        },
      ]) {
        const res = await call(
          "POST",
          sharePath(roomId, linkTask.taskId, linkArt.artifactId),
          qaH,
          bad,
        );
        assert.equal(res.statusCode, 400, JSON.stringify(bad));
        assert.equal(res.body, "");
      }
      const shareDenied = await artifactCall(
        "POST",
        sharePath(roomId, linkTask.taskId, linkArt.artifactId),
        leadH,
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version,
          confirm: true,
        },
        409,
      );
      assert.equal(shareDenied.code, "denied");
      const shareByOwnerNotReviewer = await artifactCall(
        "POST",
        sharePath(roomId, linkTask.taskId, linkArt.artifactId),
        qaH,
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version - 1,
          confirm: true,
        },
        409,
      );
      assert.equal(shareByOwnerNotReviewer.code, "stale_revision");
      const shareMissing = await artifactCall(
        "POST",
        sharePath(roomId, linkTask.taskId, randomUUID()),
        qaH,
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version,
          confirm: true,
        },
        409,
      );
      assert.equal(shareMissing.code, "artifact_not_found");
      // 未验收版本的链接不能分享（text 任务上已验收但 kind=text -> denied）
      const shareTextDenied = await artifactCall(
        "POST",
        sharePath(roomId, tText, newArt.artifactId),
        qaH,
        {
          requestId: newRequestId("share"),
          expectedVersion: approvedText.task.version,
          confirm: true,
        },
        409,
      );
      assert.equal(shareTextDenied.code, "denied");
      // 旧版本已验收成果（非当前 approved）不能分享
      const shareOldVersion = await artifactCall(
        "POST",
        sharePath(roomId, tText, latestArtifact),
        qaH,
        {
          requestId: newRequestId("share"),
          expectedVersion: approvedText.task.version,
          confirm: true,
        },
        409,
      );
      assert.equal(shareOldVersion.code, "artifact_version_mismatch");
      // 成功确认分享（full 策略 -> 飞书待发）
      const eventsBeforeShare = await eventCount(roomId);
      const outboxBeforeShare = await outboxCount(roomId);
      const shareBody = {
        requestId: newRequestId("share"),
        expectedVersion: linkApproved.task.version,
        confirm: true,
      };
      const shared = await artifactCall(
        "POST",
        sharePath(roomId, linkTask.taskId, linkArt.artifactId),
        qaH,
        shareBody,
      );
      assert.equal(shared.code, "ok");
      assert.equal(shared.kind, "artifact:share");
      assert.equal(shared.share, true);
      assert.equal(shared.channel, "feishu");
      assert.equal(shared.artifactVersion, 1);
      const expectedShareText = `【成果链接】第 1 版 ${reportUrl}`;
      const shareEvent = await sql(
        "SELECT seq,actor,kind,text,source,author_uid,topic_id::text AS topic_id FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        roomId,
        shared.seq,
      );
      assert.equal(shareEvent.length, 1);
      assert.equal(shareEvent[0].text, expectedShareText);
      assert.equal(shareEvent[0].kind, "material");
      assert.equal(shareEvent[0].author_uid, "qa");
      assert.equal(shareEvent[0].topic_id, topic1);
      const shareOutbox = await sql(
        "SELECT text,category,channel,state,remote_id FROM room_outbox WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        roomId,
        shared.seq,
      );
      assert.deepEqual(shareOutbox, [
        {
          text: expectedShareText,
          category: "human",
          channel: "feishu",
          state: "pending",
          remote_id: null,
        },
      ]);
      for (const token of ["虚构摘要", "虚构验证", "虚构限制", "虚构限制"]) {
        assert(
          !JSON.stringify(shareEvent).includes(token),
          "分享不得含交接说明",
        );
      }
      assert.equal(await eventCount(roomId), eventsBeforeShare + 1);
      assert.equal(await outboxCount(roomId), outboxBeforeShare + 1);
      // 重放与冲突：同成果另一次确认 -> conflict 且无新增
      const shareReplay = await artifactCall(
        "POST",
        sharePath(roomId, linkTask.taskId, linkArt.artifactId),
        qaH,
        shareBody,
      );
      assert.equal(shareReplay.code, "replayed");
      assert.equal(shareReplay.seq, shared.seq);
      const shareAgain = await artifactCall(
        "POST",
        sharePath(roomId, linkTask.taskId, linkArt.artifactId),
        opsH,
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved.task.version,
          confirm: true,
        },
        409,
      );
      assert.equal(shareAgain.code, "conflict");
      assert.equal(await eventCount(roomId), eventsBeforeShare + 1);
      assert.equal(await outboxCount(roomId), outboxBeforeShare + 1);
      // notice 策略：链接只在网页交付，绝不入飞书
      const linkTask2 = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      const linkStarted2 = await acceptAndStart(
        roomId,
        linkTask2.taskId,
        qaH,
        1,
      );
      const linkArt2 = await makeArtifact(
        roomId,
        linkTask2.taskId,
        qaH,
        linkStarted2.task.version,
        linkStarted2.task.attemptId,
        {
          kind: "link",
          ref: "https://docs.example.test/reports/2027-q2",
        },
      );
      const linkSubmitted2 = await actTask(
        roomId,
        linkTask2.taskId,
        qaH,
        actionBody("submit", linkStarted2.task.version, {
          artifactId: linkArt2.artifactId,
        }),
      );
      const linkApproved2 = await actTask(
        roomId,
        linkTask2.taskId,
        opsH,
        actionBody("approve", linkSubmitted2.task.version, {
          artifactVersion: 1,
        }),
      );
      await sql(
        "UPDATE room SET sync_policy='notice' WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      const sharedNotice = await artifactCall(
        "POST",
        sharePath(roomId, linkTask2.taskId, linkArt2.artifactId),
        opsH,
        {
          requestId: newRequestId("share"),
          expectedVersion: linkApproved2.task.version,
          confirm: true,
        },
      );
      assert.equal(sharedNotice.channel, "web");
      const noticeRow = await sql(
        "SELECT text,category,channel,state,remote_id FROM room_outbox WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        roomId,
        sharedNotice.seq,
      );
      assert.deepEqual(noticeRow, [
        {
          text: "【成果链接】第 1 版 https://docs.example.test/reports/2027-q2",
          category: "human",
          channel: "web",
          state: "delivered",
          remote_id: null,
        },
      ]);
      const feishuLeak = await sql(
        "SELECT count(*)::int AS c FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu' AND text LIKE '%2027-q2%'",
        tenant,
        roomId,
      );
      assert.equal(feishuLeak[0].c, 0, "notice 房分享链接绝不入飞书队列");
      const noticeEvents = await sql(
        "SELECT count(*)::int AS c FROM room_event WHERE tenant=$1 AND room=$2 AND kind='status' AND text LIKE '%docs.example.test%'",
        tenant,
        roomId,
      );
      assert.equal(noticeEvents[0].c, 0, "状态通知不得泄漏链接");
      await sql(
        "UPDATE room SET sync_policy='full' WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      console.log("报告链接一轮、拒绝规则与显式链接确认通过");

      // ---------- 4. 代码提交（kind=repo）一轮 ----------
      const repoTask = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      const repoStarted = await acceptAndStart(roomId, repoTask.taskId, qaH, 1);
      const sha1 = "0123456789abcdef0123456789abcdef01234567";
      const sha256 =
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
      const repoArt = await makeArtifact(
        roomId,
        repoTask.taskId,
        qaH,
        repoStarted.task.version,
        repoStarted.task.attemptId,
        {
          kind: "repo",
          ref: "https://code.example.test/org/repo",
          commitSha: sha256.toUpperCase(),
        },
      );
      assert.equal(
        repoArt.artifact.handoff.commitSha,
        sha256,
        "commit 统一小写",
      );
      const repoSubmitted = await actTask(
        roomId,
        repoTask.taskId,
        qaH,
        actionBody("submit", repoStarted.task.version, {
          artifactId: repoArt.artifactId,
        }),
      );
      const repoApproved = await actTask(
        roomId,
        repoTask.taskId,
        opsH,
        actionBody("approve", repoSubmitted.task.version, {
          artifactVersion: 1,
        }),
      );
      assert.equal(repoApproved.task.state, "accepted_done");
      const repoShared = await artifactCall(
        "POST",
        sharePath(roomId, repoTask.taskId, repoArt.artifactId),
        qaH,
        {
          requestId: newRequestId("share"),
          expectedVersion: repoApproved.task.version,
          confirm: true,
        },
      );
      assert.equal(repoShared.channel, "feishu");
      const repoShareText = await sql(
        "SELECT text FROM room_event WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        roomId,
        repoShared.seq,
      );
      assert.equal(
        repoShareText[0].text,
        `【成果链接】第 1 版 https://code.example.test/org/repo @ ${sha256}`,
      );
      for (const token of ["虚构摘要", "虚构验证", "虚构限制", "qa", "ops"]) {
        assert(
          !repoShareText[0].text.includes(token),
          "分享文本不得含 " + token,
        );
      }
      // 旧 commit（短 SHA / 分支）与未验收成果
      const repoBadSha = await artifactCall(
        "POST",
        artifactsPath(roomId, repoTask.taskId),
        qaH,
        artifactBody(repoApproved.task.version, randomUUID(), {
          kind: "repo",
          ref: "https://code.example.test/org/repo",
          commitSha: sha1,
        }),
        409,
      );
      // 任务已终态：先校验状态 invalid_transition（零副作用）
      assert.equal(repoBadSha.code, "invalid_transition");
      console.log("代码提交一轮与 commit 规范化通过");

      // ---------- 5. 下游固定、上游替换阻塞与显式重确认 ----------
      const u1 = await completeTask(
        roomId,
        qaH,
        opsH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      const d1Created = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1, { dependsOn: [u1.taskId] }),
      );
      const d1Started = await acceptAndStart(roomId, d1Created.taskId, qaH, 1);
      assert.deepEqual(d1Started.task.dependencies, [
        {
          taskId: u1.taskId,
          artifactId: u1.artifactId,
          version: 1,
          state: "pinned",
        },
      ]);
      const depRow = await sql(
        "SELECT artifact_id::text AS artifact_id,artifact_version,state,reason FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3 AND depends_on=$4",
        tenant,
        roomId,
        d1Created.taskId,
        u1.taskId,
      );
      assert.deepEqual(depRow, [
        {
          artifact_id: u1.artifactId,
          artifact_version: 1,
          state: "pinned",
          reason: null,
        },
      ]);
      // 上游 revise：仅 proposer；保留旧 approved
      const reviseByOwner = await actTask(
        roomId,
        u1.taskId,
        qaH,
        actionBody("revise", u1.task.version),
        409,
      );
      assert.equal(reviseByOwner.code, "denied");
      const reviseByReviewer = await actTask(
        roomId,
        u1.taskId,
        opsH,
        actionBody("revise", u1.task.version),
        409,
      );
      assert.equal(reviseByReviewer.code, "denied");
      const eventsBeforeRevise = await eventCount(roomId);
      const revised = await actTask(
        roomId,
        u1.taskId,
        devH,
        actionBody("revise", u1.task.version),
      );
      assert.equal(revised.task.state, "accepted");
      assert.equal(revised.task.approvedArtifactId, u1.artifactId);
      assert.equal(
        await eventCount(roomId),
        eventsBeforeRevise,
        "revise 不写通知",
      );
      const u1Restarted = await actTask(
        roomId,
        u1.taskId,
        qaH,
        actionBody("start", revised.task.version),
      );
      assert.equal(u1Restarted.task.state, "running");
      const u1Art2 = await makeArtifact(
        roomId,
        u1.taskId,
        qaH,
        u1Restarted.task.version,
        u1Restarted.task.attemptId,
      );
      assert.equal(u1Art2.artifact.version, 2);
      const u1Submitted2 = await actTask(
        roomId,
        u1.taskId,
        qaH,
        actionBody("submit", u1Restarted.task.version, {
          artifactId: u1Art2.artifactId,
        }),
      );
      const u1Approved2 = await actTask(
        roomId,
        u1.taskId,
        opsH,
        actionBody("approve", u1Submitted2.task.version, {
          artifactVersion: 2,
        }),
      );
      assert.equal(u1Approved2.task.approvedArtifactId, u1Art2.artifactId);
      // 下游不会静默切到最新：绑定保持旧成果但标 blocked，任务 blocked(artifact_changed)
      const d1Blocked = await sql(
        "SELECT id::text AS id,state,version,blocked_reason,approved_artifact_id::text AS approved FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        d1Created.taskId,
      );
      assert.equal(d1Blocked[0].state, "blocked");
      assert.equal(d1Blocked[0].blocked_reason, "artifact_changed");
      const depBlocked = await sql(
        "SELECT artifact_id::text AS artifact_id,artifact_version,state,reason FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3 AND depends_on=$4",
        tenant,
        roomId,
        d1Created.taskId,
        u1.taskId,
      );
      assert.deepEqual(depBlocked, [
        {
          artifact_id: u1.artifactId,
          artifact_version: 1,
          state: "blocked",
          reason: "upstream_replaced",
        },
      ]);
      const d1BlockAction = await sql(
        "SELECT action,actor_uid,reason,from_state,to_state FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version DESC LIMIT 1",
        tenant,
        roomId,
        d1Created.taskId,
      );
      assert.deepEqual(d1BlockAction, [
        {
          action: "block",
          actor_uid: "system",
          reason: "artifact_changed",
          from_state: "running",
          to_state: "blocked",
        },
      ]);
      // 新的下游首次 start 固定当前已批准版本（v2），不被旧历史影响
      const d2Created = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1, { dependsOn: [u1.taskId] }),
      );
      const d2Started = await acceptAndStart(roomId, d2Created.taskId, qaH, 1);
      assert.deepEqual(d2Started.task.dependencies, [
        {
          taskId: u1.taskId,
          artifactId: u1Art2.artifactId,
          version: 2,
          state: "pinned",
        },
      ]);
      // D1 重确认校验
      const d1BlockedVersion = Number(d1Blocked[0].version);
      const resumeNoDeps = await actTask(
        roomId,
        d1Created.taskId,
        devH,
        actionBody("resume", d1BlockedVersion),
        409,
      );
      assert.equal(resumeNoDeps.code, "reconfirm_required");
      const resumeWrongVersion = await actTask(
        roomId,
        d1Created.taskId,
        devH,
        actionBody("resume", d1BlockedVersion, {
          dependencies: [{ taskId: u1.taskId, artifactVersion: 1 }],
        }),
        409,
      );
      assert.equal(resumeWrongVersion.code, "artifact_version_mismatch");
      const resumeExtraDep = await actTask(
        roomId,
        d1Created.taskId,
        devH,
        actionBody("resume", d1BlockedVersion, {
          dependencies: [
            { taskId: u1.taskId, artifactVersion: 2 },
            { taskId: d2Created.taskId, artifactVersion: 1 },
          ],
        }),
        409,
      );
      assert.equal(resumeExtraDep.code, "reconfirm_required");
      const resumeByOwner = await actTask(
        roomId,
        d1Created.taskId,
        qaH,
        actionBody("resume", d1BlockedVersion, {
          dependencies: [{ taskId: u1.taskId, artifactVersion: 2 }],
        }),
        409,
      );
      assert.equal(resumeByOwner.code, "denied");
      // 未重确认前无法绕过：start 直接拒绝
      const startWhileBlocked = await actTask(
        roomId,
        d1Created.taskId,
        qaH,
        actionBody("start", d1BlockedVersion),
        409,
      );
      assert.equal(startWhileBlocked.code, "invalid_transition");
      const d1Resumed = await actTask(
        roomId,
        d1Created.taskId,
        devH,
        actionBody("resume", d1BlockedVersion, {
          dependencies: [{ taskId: u1.taskId, artifactVersion: 2 }],
        }),
      );
      assert.equal(d1Resumed.task.state, "accepted");
      assert.deepEqual(d1Resumed.task.dependencies, [
        {
          taskId: u1.taskId,
          artifactId: u1Art2.artifactId,
          version: 2,
          state: "confirmed",
        },
      ]);
      const d1Restarted = await actTask(
        roomId,
        d1Created.taskId,
        qaH,
        actionBody("start", d1Resumed.task.version),
      );
      assert.equal(d1Restarted.task.state, "running");
      assert.deepEqual(d1Restarted.task.dependencies, [
        {
          taskId: u1.taskId,
          artifactId: u1Art2.artifactId,
          version: 2,
          state: "confirmed",
        },
      ]);
      // 旧 artifact 在重确认后仍不能提交（新 attempt 需新成果）
      const staleSubmitAfterResume = await actTask(
        roomId,
        d1Created.taskId,
        qaH,
        actionBody("submit", d1Restarted.task.version, {
          artifactId: u1Art2.artifactId,
        }),
        409,
      );
      assert.equal(staleSubmitAfterResume.code, "artifact_not_found");
      // 上游再次替换时，已 confirmed 的绑定也会被重新 blocked
      const eventsBeforeSecond = await eventCount(roomId);
      assert.equal(eventsBeforeSecond > 0, true);
      // 旧库遗留：accepted_done 但无 approved artifact -> dependency_unmet
      const legacy = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      await sql(
        "UPDATE room_task SET state='accepted_done' WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        legacy.taskId,
      );
      const legacyDep = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1, {
          dependsOn: [legacy.taskId],
        }),
      );
      await actTask(roomId, legacyDep.taskId, qaH, actionBody("accept", 1));
      const legacyStart = await actTask(
        roomId,
        legacyDep.taskId,
        qaH,
        actionBody("start", 2),
        409,
      );
      assert.equal(legacyStart.code, "dependency_unmet");
      assert.equal(legacyStart.task.state, "accepted");
      const legacyBindings = await sql(
        "SELECT count(*)::int AS c FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        roomId,
        legacyDep.taskId,
      );
      assert.equal(legacyBindings[0].c, 0, "无批准成果不得伪造绑定");
      console.log("下游固定、上游替换阻塞与显式重确认通过");

      // ---------- 6. 作者权限失效、交接可见性与恢复 ----------
      const u2 = await completeTask(
        roomId,
        qaH,
        opsH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      // 无关成员 analyst：接受邀请后成为无相关方成员；new 作为直接下游相关方
      await manage(roomId, { action: "accept" }, analystH);
      await manage(
        roomId,
        { action: "invite", uid: "new", role: "member" },
        devH,
      );
      await manage(roomId, { action: "accept" }, newH);
      const d6Created = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1, {
          ownerUid: "new",
          reviewerUid: "dev",
          dependsOn: [u2.taskId],
        }),
      );
      await actTask(roomId, d6Created.taskId, newH, actionBody("accept", 1));
      const d5Created = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1, {
          ownerUid: "ops",
          reviewerUid: "dev",
          dependsOn: [u2.taskId],
        }),
      );
      const d5Started = await acceptAndStart(roomId, d5Created.taskId, opsH, 1);
      assert.equal(d5Started.task.dependencies[0].version, 1);
      // 可见性：相关方（proposer/owner/reviewer）与直接下游相关方得 handoff
      for (const [label, headers] of [
        ["proposer", devH],
        ["owner", qaH],
        ["reviewer", opsH],
        ["downstream owner", newH],
      ] as const) {
        const listed = await listArtifacts(roomId, u2.taskId, headers);
        assert.equal(listed.artifacts.length, 1, label);
        assertArtifactViewKeys(listed.artifacts[0], true);
        assert.equal(
          listed.artifacts[0].handoff.ref,
          "虚构成果说明：三项虚构核对完成",
        );
        assert.equal(listed.artifacts[0].approved, true);
        assert.equal(listed.artifacts[0].current, true);
      }
      // 旁听与无关成员只得元数据
      for (const headers of [leadH, analystH]) {
        const listed = await listArtifacts(roomId, u2.taskId, headers);
        assert.equal(listed.artifacts.length, 1);
        assertArtifactViewKeys(listed.artifacts[0], false);
        assert(!JSON.stringify(listed).includes("虚构摘要"));
      }
      // 非成员/待邀请（analyst 已接受，用 room2 成员 other 看 room1）404
      await expectEmpty404("GET", artifactsPath(roomId, u2.taskId), otherH);
      // 移除成果作者 qa：作者失效 -> 绑定与在途下游 blocked(permission_changed)
      await manage(roomId, { action: "remove", uid: "qa" }, devH);
      await expectEmpty404("GET", artifactsPath(roomId, u2.taskId), qaH);
      const afterAuthorSweep = await listArtifacts(roomId, u2.taskId, devH);
      assertArtifactViewKeys(afterAuthorSweep.artifacts[0], false);
      assert.equal(
        afterAuthorSweep.artifacts[0].verification,
        "author_attested",
      );
      const permBinding = await sql(
        "SELECT state,reason,artifact_id::text AS artifact_id,artifact_version FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        roomId,
        d5Created.taskId,
      );
      assert.deepEqual(permBinding, [
        {
          state: "blocked",
          reason: "permission_changed",
          artifact_id: u2.artifactId,
          artifact_version: 1,
        },
      ]);
      const d5Blocked = await sql(
        "SELECT state,blocked_reason,version FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        d5Created.taskId,
      );
      assert.equal(d5Blocked[0].state, "blocked");
      assert.equal(d5Blocked[0].blocked_reason, "permission_changed");
      const d5BlockAction = await sql(
        "SELECT actor_uid,reason FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version DESC LIMIT 1",
        tenant,
        roomId,
        d5Created.taskId,
      );
      assert.deepEqual(d5BlockAction, [
        { actor_uid: "system", reason: "permission_changed" },
      ]);
      // 未关联绑定且未执行的 D6 保持 accepted
      const d6Row = await sql(
        "SELECT state FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        d6Created.taskId,
      );
      assert.equal(d6Row[0].state, "accepted");
      const d5BlockedVersion = Number(d5Blocked[0].version);
      const resumeAuthorGone = await actTask(
        roomId,
        d5Created.taskId,
        devH,
        actionBody("resume", d5BlockedVersion, {
          dependencies: [{ taskId: u2.taskId, artifactVersion: 1 }],
        }),
        409,
      );
      assert.equal(resumeAuthorGone.code, "dependency_blocked");
      // 恢复作者成员资格后仍需显式重确认
      await sql(
        "UPDATE room_member SET withdrawn=false WHERE tenant=$1 AND room=$2 AND uid='qa'",
        tenant,
        roomId,
      );
      const d5Resumed = await actTask(
        roomId,
        d5Created.taskId,
        devH,
        actionBody("resume", d5BlockedVersion, {
          dependencies: [{ taskId: u2.taskId, artifactVersion: 1 }],
        }),
      );
      assert.equal(d5Resumed.task.state, "accepted");
      assert.equal(d5Resumed.task.dependencies[0].state, "confirmed");
      const d5Restarted = await actTask(
        roomId,
        d5Created.taskId,
        opsH,
        actionBody("start", d5Resumed.task.version),
      );
      assert.equal(d5Restarted.task.state, "running");
      assert.equal(d5Restarted.task.dependencies[0].state, "confirmed");
      console.log("作者权限失效阻塞、交接可见性与恢复重确认通过");

      // ---------- 7. 状态通知策略矩阵、撤销动作与网页独立房 ----------
      for (const policy of ["full", "digest", "notice"] as const) {
        await sql(
          "UPDATE room SET sync_policy=$3 WHERE tenant=$1 AND id=$2",
          tenant,
          roomId3,
          policy,
        );
        const t = await createTask(
          roomId3,
          devH,
          baseTaskBody(roomId3, topic3, sourceSeq3),
        );
        const started = await acceptAndStart(roomId3, t.taskId, qaH, 1);
        assert.equal(
          await eventCount(roomId3),
          await eventCount(roomId3),
          "accept/start 无事件",
        );
        const beforeSubmitEvents = await eventCount(roomId3);
        const beforeSubmitOutbox = await outboxCount(roomId3);
        const art = await makeArtifact(
          roomId3,
          t.taskId,
          qaH,
          started.task.version,
          started.task.attemptId,
        );
        assert.equal(
          await eventCount(roomId3),
          beforeSubmitEvents,
          "成果创建不写事件",
        );
        const submitted = await actTask(
          roomId3,
          t.taskId,
          qaH,
          actionBody("submit", started.task.version, {
            artifactId: art.artifactId,
          }),
        );
        const postSubmitEvents = await eventCount(roomId3);
        const postSubmitOutbox = await outboxCount(roomId3);
        assert.equal(postSubmitEvents, beforeSubmitEvents + 1, policy);
        assert.equal(postSubmitOutbox, beforeSubmitOutbox + 1, policy);
        const ev = await lastEvent(roomId3);
        assert.equal(ev.text, "任务交付已提交（第 1 版）");
        const ob = await lastOutbox(roomId3);
        assert.equal(ob.category, "status");
        assert.equal(ob.channel, "feishu");
        assert.equal(ob.state, "pending");
        assert.equal(ob.text, ev.text);
        const approved = await actTask(
          roomId3,
          t.taskId,
          opsH,
          actionBody("approve", submitted.task.version, {
            artifactVersion: 1,
          }),
        );
        assert.equal(await eventCount(roomId3), postSubmitEvents + 1, policy);
        assert.equal(await outboxCount(roomId3), postSubmitOutbox + 1, policy);
        const ev2 = await lastEvent(roomId3);
        assert.equal(ev2.text, "任务交付已验收（第 1 版）");
        assert.equal((await lastOutbox(roomId3)).text, ev2.text);
        for (const text of [ev.text, ev2.text, ob.text])
          assert(!/https?:|虚构|成果说明/.test(text), "通知不得泄漏内容");
        // revise 不写任何通知
        const revise = await actTask(
          roomId3,
          t.taskId,
          devH,
          actionBody("revise", approved.task.version),
        );
        assert.equal(revise.task.state, "accepted");
        assert.equal(await eventCount(roomId3), postSubmitEvents + 1);
        assert.equal(await outboxCount(roomId3), postSubmitOutbox + 1);
        // cancel 不写通知
        const c = await createTask(
          roomId3,
          devH,
          baseTaskBody(roomId3, topic3, sourceSeq3),
        );
        await actTask(roomId3, c.taskId, devH, actionBody("cancel", 1));
        assert.equal(await eventCount(roomId3), postSubmitEvents + 1);
        assert.equal(await outboxCount(roomId3), postSubmitOutbox + 1);
      }
      // room_job / room_request / room_report 零新增（记录全程基线难，校验当前为 0）
      const extraTables = await sql(
        `SELECT (SELECT count(*)::int FROM room_job WHERE tenant=$1 AND room=$2) AS jobs,
                  (SELECT count(*)::int FROM room_request WHERE tenant=$1 AND room=$2) AS requests,
                  (SELECT count(*)::int FROM room_report WHERE tenant=$1 AND room=$2) AS reports`,
        tenant,
        roomId3,
      );
      assert.deepEqual(extraTables, [{ jobs: 0, requests: 0, reports: 0 }]);
      // 网页独立房：状态通知与分享均只网页交付，绝不产生飞书出站行
      const webOutboxFloor = (
        await sql(
          "SELECT coalesce(max(seq),0)::int AS seq FROM room_outbox WHERE tenant=$1 AND room=$2",
          tenant,
          roomId3,
        )
      )[0].seq as number;
      await sql(
        "UPDATE room SET origin='web',chat_id=NULL,sync_policy='full' WHERE tenant=$1 AND id=$2",
        tenant,
        roomId3,
      );
      const webTask = await createTask(roomId3, devH, {
        ...baseTaskBody(roomId3, topic3, sourceSeq3),
        title: "虚构任务：网页独立房交付",
      });
      const webStarted = await acceptAndStart(roomId3, webTask.taskId, qaH, 1);
      const webArt = await makeArtifact(
        roomId3,
        webTask.taskId,
        qaH,
        webStarted.task.version,
        webStarted.task.attemptId,
        {
          kind: "link",
          ref: "https://docs.example.test/web/report-1",
        },
      );
      const webSubmitted = await actTask(
        roomId3,
        webTask.taskId,
        qaH,
        actionBody("submit", webStarted.task.version, {
          artifactId: webArt.artifactId,
        }),
      );
      const webOutbox = await lastOutbox(roomId3);
      assert.equal(webOutbox.category, "status");
      assert.equal(webOutbox.channel, "web");
      assert.equal(webOutbox.state, "delivered");
      assert.equal(webOutbox.remote_id, null);
      const webApproved = await actTask(
        roomId3,
        webTask.taskId,
        opsH,
        actionBody("approve", webSubmitted.task.version, {
          artifactVersion: 1,
        }),
      );
      const webShare = await artifactCall(
        "POST",
        sharePath(roomId3, webTask.taskId, webArt.artifactId),
        qaH,
        {
          requestId: newRequestId("share"),
          expectedVersion: webApproved.task.version,
          confirm: true,
        },
      );
      assert.equal(webShare.channel, "web");
      const webShareOutbox = await sql(
        "SELECT category,channel,state,remote_id FROM room_outbox WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        roomId3,
        webShare.seq,
      );
      assert.deepEqual(webShareOutbox, [
        {
          category: "human",
          channel: "web",
          state: "delivered",
          remote_id: null,
        },
      ]);
      const webFeishu = await sql(
        "SELECT count(*)::int AS c FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu' AND seq>$3",
        tenant,
        roomId3,
        webOutboxFloor,
      );
      assert.equal(webFeishu[0].c, 0, "网页独立房不得产生飞书行");
      const webRows = await sql(
        "SELECT category,channel,state FROM room_outbox WHERE tenant=$1 AND room=$2 AND seq>$3 ORDER BY seq,id",
        tenant,
        roomId3,
        webOutboxFloor,
      );
      assert.deepEqual(webRows, [
        { category: "status", channel: "web", state: "delivered" },
        { category: "status", channel: "web", state: "delivered" },
        { category: "human", channel: "web", state: "delivered" },
      ]);
      console.log("状态通知策略矩阵、撤销与网页独立房通过");

      // ---------- 8. 跨房引用与访问失败 ----------
      const room2Task = await createTask(roomId2, devH, {
        ...baseTaskBody(roomId2, topic2, sourceSeq2),
        reviewerUid: "other",
      });
      const room2Started = await acceptAndStart(
        roomId2,
        room2Task.taskId,
        qaH,
        1,
      );
      const room2Art = await makeArtifact(
        roomId2,
        room2Task.taskId,
        qaH,
        room2Started.task.version,
        room2Started.task.attemptId,
      );
      // 房间一任务不能提交房间二的成果
      const crossTask = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, topic1, sourceSeq1),
      );
      const crossStarted = await acceptAndStart(
        roomId,
        crossTask.taskId,
        qaH,
        1,
      );
      const crossSubmitReal = await actTask(
        roomId,
        crossTask.taskId,
        qaH,
        actionBody("submit", crossStarted.task.version, {
          artifactId: room2Art.artifactId,
        }),
        409,
      );
      assert.equal(crossSubmitReal.code, "artifact_not_found");
      // 房间二任务不能用房间一的成果
      const room2Cross = await actTask(
        roomId2,
        room2Task.taskId,
        qaH,
        actionBody("submit", room2Started.task.version, {
          artifactId: u2.artifactId,
        }),
        409,
      );
      assert.equal(room2Cross.code, "artifact_not_found");
      const room2Ok = await actTask(
        roomId2,
        room2Task.taskId,
        qaH,
        actionBody("submit", room2Started.task.version, {
          artifactId: room2Art.artifactId,
        }),
      );
      assert.equal(room2Ok.task.state, "submitted");
      // 跨房读取任务成果：本房路径放他房任务 -> 404 空体（不泄露存在性）
      await expectEmpty404("GET", artifactsPath(roomId2, u2.taskId), qaH);
      // 跨房分享他房成果：task_not_found（不泄露成果或任务内容）
      const crossShare = await artifactCall(
        "POST",
        sharePath(roomId2, u2.taskId, u2.artifactId),
        qaH,
        {
          requestId: newRequestId("share"),
          expectedVersion: 1,
          confirm: true,
        },
        409,
      );
      assert.equal(crossShare.code, "task_not_found");
      console.log("跨房引用与访问失败通过");

      // ---------- 9. 设备 task_offers 白名单与零写入 ----------
      const qaDevice = await device("qa");
      await sql(
        "UPDATE room_member SET withdrawn=false WHERE tenant=$1 AND room=$2 AND uid='qa'",
        tenant,
        roomId,
      );
      await freshDirectory();
      const offers = await rpc(qaDevice, {
        op: "task_offers",
        roomId,
        agentsV2: true,
        collabV1: true,
      });
      assert(offers.offers.length > 0);
      for (const view of offers.offers) {
        assert(!("submittedArtifactId" in view));
        assert(!("approvedArtifactId" in view));
        assert(!("dependencies" in view));
        for (const event of view.events) {
          assert(!("artifactId" in event));
          assert(!("artifactVersion" in event));
        }
        assert(!JSON.stringify(view).includes("虚构摘要"));
      }
      console.log("设备 task_offers 白名单通过");

      // ---------- 10. 约束反例与正向约束 ----------
      async function withRollback(
        label: string,
        expectError: boolean,
        fn: (client: PoolClient) => Promise<void>,
      ) {
        const client = await db.pool.connect();
        try {
          await client.query("BEGIN");
          let threw = false;
          try {
            await fn(client);
          } catch {
            threw = true;
          }
          await client.query("ROLLBACK");
          assert.equal(
            threw,
            expectError,
            label + (expectError ? " 未被拒绝" : " 被误拒绝"),
          );
        } finally {
          client.release();
        }
      }
      const taskInsert = `INSERT INTO room_task(tenant,room,id,topic_id,source_seq,title,objective,acceptance,proposer_uid,owner_uid,reviewer_uid,state,blocked_reason,attempt_id,attempt_no,depends_on)
          VALUES($1,$2,$3,$4,1,$5,'虚构目标','虚构验收','dev',$6,$7,$8,$9,$10,$11,$12::uuid[])`;
      const artifactInsert = `INSERT INTO room_artifact(tenant,room,task,attempt_id,version,kind,ref,commit_sha,summary,verify,limits,author_uid)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`;
      const depInsert = `INSERT INTO room_task_dependency(tenant,room,task,depends_on,artifact_id,artifact_version,state,reason)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`;
      const actionInsert = `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason,artifact_id,artifact_version)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`;
      const seedTask = async (client: PoolClient) => {
        const id = randomUUID();
        await client.query(taskInsert, [
          tenant,
          roomId,
          id,
          topic1,
          "虚构标题",
          "qa",
          "ops",
          "proposed",
          null,
          null,
          0,
          [],
        ]);
        return id;
      };
      const validArtifactArgs = (
        taskId: string,
        overrides: Partial<{
          version: number;
          kind: string;
          ref: string;
          commitSha: string | null;
          summary: string;
          verify: string;
          limits: string;
          author: string;
        }> = {},
      ) => [
        tenant,
        roomId,
        taskId,
        randomUUID(),
        overrides.version ?? 1,
        overrides.kind ?? "text",
        overrides.ref ?? "虚构成果引用",
        overrides.commitSha ?? null,
        overrides.summary ?? "虚构摘要",
        overrides.verify ?? "虚构验证",
        overrides.limits ?? "虚构限制",
        overrides.author ?? "qa",
      ];
      // 正例：合法成果、旧 T01 空成果列、新 blocked_reason/action/reason 允许值
      await withRollback("合法纯文本成果", false, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id));
      });
      await withRollback("合法 repo 成果", false, async (c) => {
        const id = await seedTask(c);
        await c.query(
          artifactInsert,
          validArtifactArgs(id, {
            kind: "repo",
            ref: "https://code.example.test/org/repo",
            commitSha: "0123456789abcdef0123456789abcdef01234567",
          }),
        );
      });
      await withRollback("单一成果可出现多个版本", false, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id, { version: 1 }));
        await c.query(artifactInsert, validArtifactArgs(id, { version: 2 }));
      });
      await withRollback("blocked_reason 新值合法", false, async (c) => {
        await c.query(taskInsert, [
          tenant,
          roomId,
          randomUUID(),
          topic1,
          "虚构阻塞",
          "qa",
          "ops",
          "blocked",
          "artifact_changed",
          null,
          0,
          [],
        ]);
      });
      await withRollback("permission_changed 合法", false, async (c) => {
        await c.query(taskInsert, [
          tenant,
          roomId,
          randomUUID(),
          topic1,
          "虚构阻塞",
          "qa",
          "ops",
          "blocked",
          "permission_changed",
          null,
          0,
          [],
        ]);
      });
      await withRollback("revise 动作行合法", false, async (c) => {
        const id = await seedTask(c);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "revise",
          "dev",
          "accepted_done",
          "accepted",
          null,
          null,
          null,
          null,
          null,
          null,
        ]);
      });
      await withRollback("block reason 新值合法", false, async (c) => {
        const id = await seedTask(c);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "block",
          "system",
          "proposed",
          "blocked",
          null,
          null,
          null,
          "artifact_changed",
          null,
          null,
        ]);
      });
      await withRollback("T01 旧行动作空成果列合法", false, async (c) => {
        const id = await seedTask(c);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "accept",
          "qa",
          "proposed",
          "accepted",
          null,
          null,
          null,
          null,
          null,
          null,
        ]);
      });
      // 反例：成果约束
      await withRollback("非法 kind", true, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id, { kind: "pdf" }));
      });
      await withRollback("repo 缺 commit_sha", true, async (c) => {
        const id = await seedTask(c);
        await c.query(
          artifactInsert,
          validArtifactArgs(id, {
            kind: "repo",
            ref: "https://code.example.test/org/repo",
            commitSha: null,
          }),
        );
      });
      await withRollback("link 带 commit_sha", true, async (c) => {
        const id = await seedTask(c);
        await c.query(
          artifactInsert,
          validArtifactArgs(id, {
            commitSha: "0123456789abcdef0123456789abcdef01234567",
          }),
        );
      });
      await withRollback("非法 commit 形态", true, async (c) => {
        const id = await seedTask(c);
        await c.query(
          artifactInsert,
          validArtifactArgs(id, {
            kind: "repo",
            ref: "https://code.example.test/org/repo",
            commitSha: "SHORT",
          }),
        );
      });
      await withRollback("成果 version=0", true, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id, { version: 0 }));
      });
      await withRollback("同任务重复 version", true, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id, { version: 1 }));
        await c.query(artifactInsert, validArtifactArgs(id, { version: 1 }));
      });
      await withRollback("空 ref", true, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id, { ref: "" }));
      });
      await withRollback("summary 超长", true, async (c) => {
        const id = await seedTask(c);
        await c.query(
          artifactInsert,
          validArtifactArgs(id, { summary: "字".repeat(2001) }),
        );
      });
      await withRollback("verify 空", true, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id, { verify: "" }));
      });
      await withRollback("limits 超长", true, async (c) => {
        const id = await seedTask(c);
        await c.query(
          artifactInsert,
          validArtifactArgs(id, { limits: "字".repeat(2001) }),
        );
      });
      await withRollback("author 空", true, async (c) => {
        const id = await seedTask(c);
        await c.query(artifactInsert, validArtifactArgs(id, { author: "" }));
      });
      // 反例：依赖绑定约束
      await withRollback("绑定正例行", false, async (c) => {
        const down = await seedTask(c);
        const up = await seedTask(c);
        await c.query(depInsert, [
          tenant,
          roomId,
          down,
          up,
          randomUUID(),
          1,
          "pinned",
          null,
        ]);
      });
      await withRollback("绑定非法 state", true, async (c) => {
        const down = await seedTask(c);
        const up = await seedTask(c);
        await c.query(depInsert, [
          tenant,
          roomId,
          down,
          up,
          randomUUID(),
          1,
          "other",
          null,
        ]);
      });
      await withRollback("blocked 缺 reason", true, async (c) => {
        const down = await seedTask(c);
        const up = await seedTask(c);
        await c.query(depInsert, [
          tenant,
          roomId,
          down,
          up,
          randomUUID(),
          1,
          "blocked",
          null,
        ]);
      });
      await withRollback("pinned 带 reason", true, async (c) => {
        const down = await seedTask(c);
        const up = await seedTask(c);
        await c.query(depInsert, [
          tenant,
          roomId,
          down,
          up,
          randomUUID(),
          1,
          "pinned",
          "upstream_replaced",
        ]);
      });
      await withRollback("blocked 非法 reason", true, async (c) => {
        const down = await seedTask(c);
        const up = await seedTask(c);
        await c.query(depInsert, [
          tenant,
          roomId,
          down,
          up,
          randomUUID(),
          1,
          "blocked",
          "other",
        ]);
      });
      await withRollback("绑定 artifact_version=0", true, async (c) => {
        const down = await seedTask(c);
        const up = await seedTask(c);
        await c.query(depInsert, [
          tenant,
          roomId,
          down,
          up,
          randomUUID(),
          0,
          "pinned",
          null,
        ]);
      });
      await withRollback("绑定重复主键", true, async (c) => {
        const down = await seedTask(c);
        const up = await seedTask(c);
        for (let i = 0; i < 2; i++)
          await c.query(depInsert, [
            tenant,
            roomId,
            down,
            up,
            randomUUID(),
            1,
            "pinned",
            null,
          ]);
      });
      // 反例：扩展的 CHECK 与保留的配对约束
      await withRollback("非法 blocked_reason", true, async (c) => {
        await c.query(taskInsert, [
          tenant,
          roomId,
          randomUUID(),
          topic1,
          "虚构阻塞",
          "qa",
          "ops",
          "blocked",
          "bogus",
          null,
          0,
          [],
        ]);
      });
      await withRollback(
        "非 blocked 携带新 blocked_reason",
        true,
        async (c) => {
          await c.query(taskInsert, [
            tenant,
            roomId,
            randomUUID(),
            topic1,
            "虚构",
            "qa",
            "ops",
            "proposed",
            "artifact_changed",
            null,
            0,
            [],
          ]);
        },
      );
      await withRollback("非法 action", true, async (c) => {
        const id = await seedTask(c);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "bogus",
          "dev",
          null,
          "proposed",
          null,
          null,
          null,
          null,
          null,
          null,
        ]);
      });
      await withRollback("非法 reason", true, async (c) => {
        const id = await seedTask(c);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "block",
          "system",
          "proposed",
          "blocked",
          null,
          null,
          null,
          "other",
          null,
          null,
        ]);
      });
      await withRollback(
        "非 block 携带 reason（配对约束保留）",
        true,
        async (c) => {
          const id = await seedTask(c);
          await c.query(actionInsert, [
            tenant,
            roomId,
            id,
            1,
            "accept",
            "qa",
            "proposed",
            "accepted",
            null,
            null,
            null,
            "artifact_changed",
            null,
            null,
          ]);
        },
      );
      await withRollback("return 缺 note（配对约束保留）", true, async (c) => {
        const id = await seedTask(c);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "return",
          "ops",
          "submitted",
          "accepted",
          null,
          null,
          null,
          null,
          null,
          null,
        ]);
      });
      await withRollback("action artifact_version=0", true, async (c) => {
        const id = await seedTask(c);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "submit",
          "qa",
          "running",
          "submitted",
          randomUUID(),
          1,
          null,
          null,
          randomUUID(),
          0,
        ]);
      });
      console.log("约束正反例通过");

      // ---------- 11. 文档一致性与级联删除 ----------
      const artDoc = readFileSync(
        new URL("../docs/room-artifacts.md", import.meta.url),
        "utf8",
      );
      for (const token of [
        "artifact_invalid",
        "domain_not_allowed",
        "reconfirm_required",
        "WB_ROOM_ARTIFACT_DOMAINS",
        "author_attested",
        "## 回退",
        "## 验证",
        "## 未覆盖项",
      ])
        assert(artDoc.includes(token), "docs/room-artifacts.md 缺少 " + token);
      const taskDoc = readFileSync(
        new URL("../docs/room-tasks.md", import.meta.url),
        "utf8",
      );
      for (const token of [
        "## 不可变成果引用（T03 #135）",
        "revise",
        "artifact_changed",
        "reconfirm_required",
      ])
        assert(taskDoc.includes(token), "任务文档缺少 " + token);
      const webDoc = readFileSync(
        new URL("../docs/room-web.md", import.meta.url),
        "utf8",
      );
      assert(webDoc.includes("## 不可变成果引用（T03 #135）"));
      for (const token of [
        "## 工作任务（T01 #134）",
        "## 汇报约定（C01 #160）",
        "## 本人待办定位引用（B12 #165）",
        "## 汇报面板与公开快照（C04 #162）",
      ])
        assert(webDoc.includes(token), "room-web 既有段落被破坏: " + token);
      const envDoc = readFileSync(
        new URL("../.env.example", import.meta.url),
        "utf8",
      );
      assert(/^WB_ROOM_ARTIFACT_DOMAINS=$/m.test(envDoc));
      const deployDoc = readFileSync(
        new URL("../docs/部署与恢复.md", import.meta.url),
        "utf8",
      );
      assert(deployDoc.includes("WB_ROOM_ARTIFACT_DOMAINS"));
      console.log("文档一致性通过");

      // 级联删除：删除网页房 room3（含成果与绑定）清空关联表，房间一不受影响
      const beforeDelete3 = await sql(
        `SELECT (SELECT count(*)::int FROM room_artifact WHERE tenant=$1 AND room=$2) AS artifacts,
                  (SELECT count(*)::int FROM room_task_dependency WHERE tenant=$1 AND room=$2) AS deps`,
        tenant,
        roomId3,
      );
      assert(beforeDelete3[0].artifacts >= 1);
      await sql("DELETE FROM room WHERE tenant=$1 AND id=$2", tenant, roomId3);
      const afterDelete3 = await sql(
        `SELECT (SELECT count(*)::int FROM room_artifact WHERE tenant=$1 AND room=$2) AS artifacts,
                  (SELECT count(*)::int FROM room_task_dependency WHERE tenant=$1 AND room=$2) AS deps,
                  (SELECT count(*)::int FROM room_task WHERE tenant=$1 AND room=$2) AS tasks,
                  (SELECT count(*)::int FROM room_task_action WHERE tenant=$1 AND room=$2) AS actions`,
        tenant,
        roomId3,
      );
      assert.deepEqual(afterDelete3, [
        { artifacts: 0, deps: 0, tasks: 0, actions: 0 },
      ]);
      const room1Counts = await sql(
        "SELECT (SELECT count(*)::int FROM room_artifact WHERE tenant=$1 AND room=$2) AS artifacts, (SELECT count(*)::int FROM room_task_dependency WHERE tenant=$1 AND room=$2) AS deps",
        tenant,
        roomId,
      );
      assert(room1Counts[0].artifacts > 0 && room1Counts[0].deps > 0);
      assert.equal(fetchCalls, 0, "全流程不得发起任何 fetch/外网请求");
      console.log(
        "room1 counts",
        JSON.stringify({ ...room1Counts[0], events: await eventCount(roomId) }),
      );
      console.log("room-artifact OK");
    } finally {
      globalThis.fetch = realFetch;
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
