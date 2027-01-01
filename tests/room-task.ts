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
import { defaultTopicId } from "../packages/db/room-topics.ts";
import {
  dependencyCycle,
  taskAction,
  taskCodeStatus,
  taskCreate,
  taskEventProjection,
  taskEventsOf,
  taskListQuery,
  taskOffersQuery,
  taskTransition,
  taskViewOf,
  type RoomTask,
  type RoomTaskActionRecord,
  type RoomTaskRelation,
} from "../packages/domain/room-task.ts";

// T01 (#134) 工作任务模型和指派接口。
// 覆盖：确定性状态转移矩阵与角色权限（tests/fixtures/room-task.json 为唯一
// 事实源）、依赖环、协议正反样例与事件投影、迁移重跑与约束、开关与 404
// 隔离、创建与引用校验、幂等与冲突、两人退回一轮完整流程、越权与非法转移、
// 依赖阻塞与级联、人员撤销惰性暂停与恢复、房间过期/暂停/结束、设备
// task_offers 只读与零写入、零自动工具调用、taskId 与 C01 单向可选引用。

// ---------- 0. 纯函数与 fixture ----------
const fixture = JSON.parse(
  readFileSync(new URL("./fixtures/room-task.json", import.meta.url), "utf8"),
) as {
  version: number;
  matrix: {
    action: string;
    state: string;
    role: string;
    expect: { ok: boolean; code: string; to?: string };
  }[];
  roles: {
    action: string;
    state: string | null;
    role: string;
    expect: { ok: boolean; code: string; to?: string };
  }[];
  cycles: {
    name: string;
    existing: { id: string; dependsOn: string[] }[];
    candidate: { id: string; dependsOn: string[] };
    expect: boolean;
  }[];
  schemas: {
    create: { valid: unknown[]; invalid: { note: string; payload: unknown }[] };
    action: { valid: unknown[]; invalid: { note: string; payload: unknown }[] };
    listQuery: { valid: unknown[]; invalid: unknown[] };
    offersQuery: { valid: unknown[]; invalid: unknown[] };
  };
  projection: {
    task: RoomTask;
    actions: RoomTaskActionRecord[];
    expected: unknown;
  };
};
assert.equal(fixture.version, 2);
assert.equal(
  fixture.matrix.length,
  88,
  "11 个动作 × 8 个状态 = 88 格（T03 新增 revise）",
);

function relationOf(role: string): RoomTaskRelation {
  switch (role) {
    case "owner":
      return { owner: true, member: true };
    case "reviewer":
      return { reviewer: true, member: true };
    case "proposer":
      return { proposer: true, member: true };
    case "member":
      return { member: true };
    case "observer":
      return { observer: true };
    case "system":
      return { system: true };
    default:
      return {};
  }
}

for (const cell of fixture.matrix) {
  const label = `${cell.action} @ ${cell.state} (${cell.role})`;
  const got = taskTransition(
    cell.action as never,
    cell.state as never,
    relationOf(cell.role),
  );
  assert.equal(got.ok, cell.expect.ok, label + " ok");
  assert.equal(got.code, cell.expect.code, label + " code");
  if (cell.expect.ok) {
    assert(got.ok && got.to === cell.expect.to, label + " target state");
  }
  assert.deepEqual(
    taskTransition(
      cell.action as never,
      cell.state as never,
      relationOf(cell.role),
    ),
    got,
    label + " deterministic",
  );
}
for (const cell of fixture.roles) {
  const label = `${cell.action} @ ${String(cell.state)} (${cell.role})`;
  const got = taskTransition(
    cell.action as never,
    cell.state as never,
    relationOf(cell.role),
  );
  assert.equal(got.ok, cell.expect.ok, label + " ok");
  assert.equal(got.code, cell.expect.code, label + " code");
  if (cell.expect.ok)
    assert(got.ok && got.to === cell.expect.to, label + " target state");
}
console.log("状态转移矩阵与角色权限通过");

for (const item of fixture.cycles) {
  assert.equal(
    dependencyCycle(item.existing, item.candidate),
    item.expect,
    item.name,
  );
  assert.equal(
    dependencyCycle(item.existing, item.candidate),
    item.expect,
    item.name + " deterministic",
  );
}
console.log("依赖环检测通过");

for (const item of fixture.schemas.create.valid) {
  const parsed = taskCreate.safeParse(item);
  assert(parsed.success, "create 正例解析失败: " + JSON.stringify(item));
}
assert.equal(
  taskCreate.safeParse({
    ...(fixture.schemas.create.valid[0] as Record<string, unknown>),
    extraKey: undefined,
  }).success,
  false,
  "未知键（即使值为 undefined）必须被拒",
);
for (const item of fixture.schemas.create.invalid) {
  assert.equal(
    taskCreate.safeParse(item.payload).success,
    false,
    "create 反例被接受: " + item.note,
  );
}
for (const item of fixture.schemas.action.valid) {
  const parsed = taskAction.safeParse(item);
  assert(parsed.success, "action 正例解析失败: " + JSON.stringify(item));
}
assert.equal(
  taskAction.safeParse({
    ...(fixture.schemas.action.valid[0] as Record<string, unknown>),
    extraKey: undefined,
  }).success,
  false,
  "action 未知键（即使值为 undefined）必须被拒",
);
for (const item of fixture.schemas.action.invalid) {
  assert.equal(
    taskAction.safeParse(item.payload).success,
    false,
    "action 反例被接受: " + item.note,
  );
}
for (const item of fixture.schemas.listQuery.valid)
  assert(taskListQuery.safeParse(item).success, "listQuery 正例失败");
for (const item of fixture.schemas.listQuery.invalid)
  assert.equal(
    taskListQuery.safeParse(item).success,
    false,
    "listQuery 反例被接受",
  );
for (const item of fixture.schemas.offersQuery.valid)
  assert(taskOffersQuery.safeParse(item).success, "offersQuery 正例失败");
for (const item of fixture.schemas.offersQuery.invalid)
  assert.equal(
    taskOffersQuery.safeParse(item).success,
    false,
    "offersQuery 反例被接受",
  );
console.log("协议正反样例通过");

const projection = fixture.projection;
const projected = taskViewOf(projection.task, projection.actions);
assert.deepEqual(projected, projection.expected, "事件投影须与 fixture 一致");
assert.deepEqual(
  taskViewOf(projection.task, [...projection.actions].reverse()),
  projection.expected,
  "输入顺序不影响确定性投影",
);
assert.deepEqual(
  taskEventsOf(projection.actions),
  taskEventsOf([...projection.actions].reverse()),
);
assert(
  taskEventProjection.safeParse(projected).success,
  "投影须通过严格视图 schema",
);
assert.equal(
  taskEventProjection.safeParse({ ...projected, extraKey: 1 }).success,
  false,
);
assert.equal(taskCodeStatus("ok"), 200);
assert.equal(taskCodeStatus("replayed"), 200);
assert.equal(taskCodeStatus("invalid"), 400);
for (const code of [
  "conflict",
  "stale_revision",
  "invalid_transition",
  "denied",
  "dependency_unmet",
  "blocked_reason",
  "task_not_found",
  "expired",
  "closed",
  "source_invalid",
  "reference_invalid",
  "dependency_cycle",
  "artifact_invalid",
  "artifact_not_found",
  "attempt_mismatch",
  "artifact_version_mismatch",
  "dependency_blocked",
  "reconfirm_required",
])
  assert.equal(taskCodeStatus(code), 409, code);
console.log("投影确定性与状态码映射通过");

// ---------- 隔离 PostgreSQL 场景 ----------
const pg = await cluster("test-task-" + randomUUID());
try {
  const tenant = "fixture";
  const tenantKey = "sample";
  const origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_task"), tenant);
  try {
    await db.migrate();
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const sql = async (query: string, ...args: unknown[]) =>
      (await db.pool.query(query, args)).rows;
    // 空库迁移幂等已由上面两次 migrate 覆盖；模拟旧库删除新表后重跑迁移。
    await sql(
      "DROP TABLE IF EXISTS room_task_request, room_task_action, room_task CASCADE",
    );
    await db.migrate();
    await db.migrate();
    const migrated = await sql(
      "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_name IN ('room_task','room_task_action','room_task_request') ORDER BY 1",
    );
    assert.deepEqual(
      migrated.map((row: { table_name: string }) => row.table_name),
      ["room_task", "room_task_action", "room_task_request"],
      "旧库重跑迁移须重建三张表",
    );
    console.log("迁移空库与重跑幂等通过");

    process.env.WB_ROOM_ENABLED = "true";
    process.env.WB_ROOM_COLLAB_V1 = "true";
    delete process.env.WB_ROOM_AGENTS_V2;
    const queue = new RoomQueue(db, tenantKey);
    const roster1 = ["dev", "qa", "ops", "lead", "analyst"];
    const roster2 = ["dev", "qa", "other", "new"];
    const rosters: Record<string, string[]> = {
      group: roster1,
      group2: roster2,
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
          {
            host: "127.0.0.1",
            authorization: "Bearer " + d.token,
          },
          payload,
        );
        assert.equal(res.statusCode, status, res.body);
        return res.json();
      }
      const devH = await login("dev");
      const qaH = await login("qa");
      const opsH = await login("ops");
      const leadH = await login("lead");
      const otherH = await login("other");
      const newH = await login("new");

      // 房间一（group）：dev 房主、qa 成员、ops 成员、lead 旁听、analyst 待接受。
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
      // 房间二（group2）：用于跨房引用与过期/暂停/结束边界。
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

      const topic1 = defaultTopicId(tenant, roomId);
      const topic2 = defaultTopicId(tenant, roomId2);
      await sql(
        "UPDATE room_outbox SET state='delivered',needs_check=false WHERE tenant=$1 AND room=$2",
        tenant,
        roomId,
      );
      await sql(
        "UPDATE room_outbox SET state='delivered',needs_check=false WHERE tenant=$1 AND room=$2",
        tenant,
        roomId2,
      );
      const events1 = await sql(
        "SELECT seq,topic_id::text AS topic_id FROM room_event WHERE tenant=$1 AND room=$2 ORDER BY seq",
        tenant,
        roomId,
      );
      assert(events1.length >= 2);
      assert.equal(events1[0].topic_id, topic1);
      const sourceSeq1 = Number(events1[0].seq);
      const sourceSeqJoin = Number(events1[1].seq);
      const events2 = await sql(
        "SELECT seq,topic_id::text AS topic_id FROM room_event WHERE tenant=$1 AND room=$2 ORDER BY seq",
        tenant,
        roomId2,
      );
      assert(events2.length >= 2);
      const sourceSeq2 = Number(events2[0].seq);

      // 第二个话题及其公开事件（无 outbox 行即视为 delivered）。
      const topicAlt = randomUUID();
      await sql(
        "INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires) SELECT tenant,id,$3,'虚构话题二',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
        topicAlt,
      );
      const [{ next_seq: nextSeq }] = await sql(
        "SELECT next_seq FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      await sql(
        "UPDATE room SET next_seq=next_seq+1 WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      await sql(
        "INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,source,public_text,topic_id) VALUES($1,$2,$3,'system','status','虚构话题二事件',1,'web','虚构话题二事件',$4)",
        tenant,
        roomId,
        Number(nextSeq),
        topicAlt,
      );
      const sourceSeqAlt = Number(nextSeq);

      // 绑定 qa 的 v2 Agent（只作指派信息，不触发任何执行），并收窄到 topicAlt。
      const devDevice = await device("dev");
      const qaDevice = await device("qa");
      const opsDevice = await device("ops");
      const otherDevice = await device("other");
      const leadDevice = await device("lead");
      const newDevice = await device("new");
      const boundAgent = await rpc(qaDevice, {
        op: "room_agent_bind",
        roomId,
        agentsV2: true,
        alias: "C",
        roleText: "虚构执行角色",
        consent: true,
        mode: "review",
        collabV1: true,
        topicId: topicAlt,
      });
      const qaAgentId = boundAgent.agentId as string;
      assert(qaAgentId);

      // ---------- 1. 表约束反例（事务回滚，不留数据） ----------
      async function expectTxError(
        label: string,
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
          assert(threw, "约束反例未被拒绝: " + label);
        } finally {
          client.release();
        }
      }
      const taskInsert = `INSERT INTO room_task(tenant,room,id,topic_id,source_seq,title,objective,acceptance,proposer_uid,owner_uid,reviewer_uid,state,blocked_reason,attempt_id,attempt_no,depends_on,publication_ref)
      VALUES($1,$2,$3,$4,1,$5,'虚构目标','虚构验收','dev',$6,$7,$8,$9,$10,$11,$12::uuid[],$13)`;
      const badTask = async (
        label: string,
        patch: Partial<{
          id: string;
          title: string;
          owner: string;
          reviewer: string;
          state: string;
          blocked: string | null;
          attemptId: string | null;
          attemptNo: number;
          dependsOn: string[];
          publicationRef: string | null;
        }> = {},
      ) => {
        const id = patch.id ?? randomUUID();
        await expectTxError(label, async (client) => {
          await client.query(taskInsert, [
            tenant,
            roomId,
            id,
            topic1,
            patch.title ?? "虚构标题",
            patch.owner ?? "qa",
            patch.reviewer ?? "ops",
            patch.state ?? "proposed",
            patch.blocked ?? null,
            patch.attemptId ?? null,
            patch.attemptNo ?? 0,
            patch.dependsOn ?? [],
            patch.publicationRef ?? null,
          ]);
        });
      };
      await badTask("非法 state", { state: "bogus" });
      await badTask("blocked 缺少 blocked_reason", { state: "blocked" });
      await badTask("非 blocked 携带 blocked_reason", { blocked: "revoked" });
      await badTask("attempt_no=0 却带 attempt_id", {
        attemptId: randomUUID(),
        attemptNo: 0,
      });
      await badTask("attempt_no=1 却无 attempt_id", {
        state: "running",
        attemptNo: 1,
      });
      await badTask("owner=reviewer", { reviewer: "qa" });
      await badTask("自依赖", { dependsOn: [] }).catch(() => {});
      const selfId = randomUUID();
      await badTask("自依赖 CHECK", { id: selfId, dependsOn: [selfId] });
      await badTask("标题超长", { title: "字".repeat(121) });
      await badTask("公开引用超长", { publicationRef: "r".repeat(129) });
      await badTask("依赖超过 8 个", {
        dependsOn: Array.from({ length: 9 }, () => randomUUID()),
      });
      const actionInsert = `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,attempt_id,attempt_no,note,reason)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`;
      const withTask = async (
        label: string,
        fn: (client: PoolClient, taskId: string) => Promise<unknown>,
      ) => {
        await expectTxError(label, async (client) => {
          const taskId = randomUUID();
          await client.query(taskInsert, [
            tenant,
            roomId,
            taskId,
            topic1,
            "虚构标题",
            "qa",
            "ops",
            "proposed",
            null,
            null,
            0,
            [],
            null,
          ]);
          await fn(client, taskId);
        });
      };
      await withTask("create 带 from_state", (c, id) =>
        c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "create",
          "dev",
          "proposed",
          "proposed",
          null,
          null,
          null,
          null,
        ]),
      );
      await withTask("非 create 缺少 from_state", (c, id) =>
        c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "accept",
          "qa",
          null,
          "accepted",
          null,
          null,
          null,
          null,
        ]),
      );
      await withTask("return 缺少 note", (c, id) =>
        c.query(actionInsert, [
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
        ]),
      );
      await withTask("block 缺少 reason", (c, id) =>
        c.query(actionInsert, [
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
          null,
        ]),
      );
      await withTask("block reason 非法", (c, id) =>
        c.query(actionInsert, [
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
        ]),
      );
      await withTask("accept 携带 note", (c, id) =>
        c.query(actionInsert, [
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
          "不应接受",
          null,
        ]),
      );
      await withTask("action attempt 不配对", (c, id) =>
        c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "create",
          "dev",
          null,
          "proposed",
          randomUUID(),
          null,
          null,
          null,
        ]),
      );
      await withTask("action attempt_no=0", (c, id) =>
        c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "create",
          "dev",
          null,
          "proposed",
          null,
          0,
          null,
          null,
        ]),
      );
      await withTask("action from_state 非法", (c, id) =>
        c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "accept",
          "qa",
          "bogus",
          "accepted",
          null,
          null,
          null,
          null,
        ]),
      );
      await withTask("action to_state 非法", (c, id) =>
        c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "accept",
          "qa",
          "proposed",
          "bogus",
          null,
          null,
          null,
          null,
        ]),
      );
      await withTask("重复 action version 主键冲突", async (c, id) => {
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "create",
          "dev",
          null,
          "proposed",
          null,
          null,
          null,
          null,
        ]);
        await c.query(actionInsert, [
          tenant,
          roomId,
          id,
          1,
          "create",
          "dev",
          null,
          "proposed",
          null,
          null,
          null,
          null,
        ]);
      });
      await withTask("坏 request_id", (c, id) =>
        c.query(
          "INSERT INTO room_task_request(tenant,room,actor_uid,request_id,task,digest,result) VALUES($1,$2,'dev','bad id!',$3,'d','{}'::jsonb)",
          [tenant, roomId, id],
        ),
      );
      console.log("迁移约束反例通过");

      // ---------- 2. 通用工具 ----------
      const snapshotTables = [
        "room",
        "room_event",
        "room_outbox",
        "room_job",
        "room_request",
        "room_request_turn",
        "room_control",
        "room_invitation",
        "room_invitation_action",
        "room_report",
        "room_report_author",
        "room_report_pending",
        "room_report_change",
        "room_report_request",
        "room_report_outbox",
        "room_report_public",
      ];
      async function otherSnapshot(): Promise<Record<string, string[]>> {
        const out: Record<string, string[]> = {};
        for (const table of snapshotTables) {
          const rows = await sql(
            `SELECT to_jsonb(x)::text AS j FROM ${table} x WHERE tenant=$1 ORDER BY 1`,
            tenant,
          );
          out[table] = rows.map((row: { j: string }) => row.j);
        }
        return out;
      }
      async function taskTableSnapshot(): Promise<Record<string, string[]>> {
        const out: Record<string, string[]> = {};
        for (const table of [
          "room_task",
          "room_task_action",
          "room_task_request",
        ]) {
          const rows = await sql(
            `SELECT to_jsonb(x)::text AS j FROM ${table} x WHERE tenant=$1 ORDER BY 1`,
            tenant,
          );
          out[table] = rows.map((row: { j: string }) => row.j);
        }
        return out;
      }
      async function taskCounts(room?: string) {
        const where =
          room === undefined ? "tenant=$1" : "tenant=$1 AND room=$2";
        const args = room === undefined ? [tenant] : [tenant, room];
        const out: Record<string, number> = {};
        for (const table of [
          "room_task",
          "room_task_action",
          "room_task_request",
        ]) {
          const rows = await sql(
            `SELECT count(*)::int AS c FROM ${table} WHERE ${where}`,
            ...args,
          );
          out[table] = rows[0].c;
        }
        return out;
      }
      const assertSame = (
        label: string,
        before: Record<string, unknown>,
        after: Record<string, unknown>,
      ) => assert.deepEqual(after, before, label);

      const tasksPath = (rid: string) => "/rooms/" + rid + "/tasks";
      let requestSeq = 0;
      const newRequestId = (prefix: string) =>
        `${prefix}-${++requestSeq}-${randomBytes(3).toString("hex")}`;
      const baseTaskBody = (
        rid: string,
        overrides: Record<string, unknown> = {},
      ) => ({
        requestId: newRequestId("req"),
        expectedVersion: 0,
        topicId: topic1,
        sourceSeq: sourceSeq1,
        title: "虚构任务标题",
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
      async function listTasks(
        rid: string,
        headers: Record<string, string>,
        query = "",
        status = 200,
      ) {
        const res = await call("GET", tasksPath(rid) + query, headers);
        assert.equal(res.statusCode, status, res.body);
        return res.json();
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
      const parseView = (task: unknown) => {
        const parsed = taskEventProjection.safeParse(task);
        assert(
          parsed.success,
          "任务视图不符合严格 schema: " + JSON.stringify(parsed.error?.issues),
        );
        return parsed.data;
      };
      const artifactsPath = (rid: string, taskId: string) =>
        "/rooms/" + rid + "/tasks/" + taskId + "/artifacts";
      async function createArtifact(
        rid: string,
        taskId: string,
        headers: Record<string, string>,
        body: object,
        status = 200,
      ) {
        const res = await call(
          "POST",
          artifactsPath(rid, taskId),
          headers,
          body,
        );
        assert.equal(res.statusCode, status, res.body);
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
        ref: "虚构成果说明：核对虚构示例并列出三项要点",
        summary: "虚构摘要：交付虚构清单",
        verify: "虚构验证：在隔离环境核对三项虚构条目",
        limits: "虚构限制：仅适用于虚构样例",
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
        const res = await createArtifact(
          rid,
          taskId,
          headers,
          artifactBody(expectedVersion, attemptId, overrides),
        );
        assert.equal(res.code, "ok", JSON.stringify(res));
        return res;
      }

      // ---------- 3. 创建正例、历史不变与引用/来源反例 ----------
      const T1Body = baseTaskBody(roomId);
      const beforeCreateOther = await otherSnapshot();
      const beforeCreateCounts = await taskCounts(roomId);
      const T1 = await createTask(roomId, devH, T1Body);
      assert.equal(T1.code, "ok");
      assert.equal(typeof T1.taskId, "string");
      parseView(T1.task);
      assert.equal(T1.task.taskId, T1.taskId);
      assert.equal(T1.task.roomId, roomId);
      assert.equal(T1.task.topicId, topic1);
      assert.equal(T1.task.sourceSeq, sourceSeq1);
      assert.equal(T1.task.proposerUid, "dev");
      assert.equal(T1.task.ownerUid, "qa");
      assert.equal(T1.task.reviewerUid, "ops");
      assert.equal(T1.task.version, 1);
      assert.equal(T1.task.state, "proposed");
      assert.equal(T1.task.attemptNo, 0);
      assert.equal(T1.task.attemptId, undefined);
      assert.deepEqual(T1.task.dependsOn, []);
      assert.equal(T1.task.events.length, 1);
      assert.deepEqual(
        {
          version: T1.task.events[0].version,
          action: T1.task.events[0].action,
          actorUid: T1.task.events[0].actorUid,
          fromState: T1.task.events[0].fromState,
          toState: T1.task.events[0].toState,
        },
        {
          version: 1,
          action: "create",
          actorUid: "dev",
          fromState: null,
          toState: "proposed",
        },
      );
      assertSame(
        "创建任务不得改变房间历史",
        beforeCreateOther,
        await otherSnapshot(),
      );
      const afterCreateCounts = await taskCounts(roomId);
      assert.equal(
        afterCreateCounts.room_task,
        beforeCreateCounts.room_task + 1,
      );
      assert.equal(
        afterCreateCounts.room_task_action,
        beforeCreateCounts.room_task_action + 1,
      );
      assert.equal(
        afterCreateCounts.room_task_request,
        beforeCreateCounts.room_task_request + 1,
      );
      console.log("创建任务正例与历史不变通过");

      // 同 requestId 同载荷重放
      const beforeReplay = await taskCounts(roomId);
      const replayCreate = await createTask(roomId, devH, T1Body);
      assert.equal(replayCreate.code, "replayed");
      assert.equal(replayCreate.replayed, true);
      assert.equal(replayCreate.taskId, T1.taskId);
      assert.deepEqual(replayCreate.task, T1.task);
      assert.deepEqual(
        await taskCounts(roomId),
        beforeReplay,
        "重放不得新增行",
      );
      // 同 requestId 异载荷 -> 409 conflict，零副作用
      const conflictCreateRes = await call("POST", tasksPath(roomId), devH, {
        ...T1Body,
        title: "虚构：不同载荷",
      });
      assert.equal(conflictCreateRes.statusCode, 409, conflictCreateRes.body);
      assert.equal(conflictCreateRes.json().code, "conflict");
      assert.deepEqual(
        await taskCounts(roomId),
        beforeReplay,
        "冲突不得新增行",
      );
      // 不同 actor 相同 requestId 互不影响
      const qaSameRequest = await createTask(roomId, qaH, {
        ...baseTaskBody(roomId),
        requestId: T1Body.requestId,
        title: "虚构：同一幂等键不同发起人",
      });
      assert.equal(qaSameRequest.code, "ok");
      assert.notEqual(qaSameRequest.taskId, T1.taskId);
      // expectedVersion 非 0 -> 409 stale_revision
      const beforeStale = await taskCounts(roomId);
      const staleCreate = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { expectedVersion: 1 }),
        409,
      );
      assert.equal(staleCreate.code, "stale_revision");
      assert.deepEqual(await taskCounts(roomId), beforeStale);
      console.log("创建幂等、冲突与旧版本通过");

      // 来源与引用反例
      await sql(
        "UPDATE room_outbox SET state='pending',needs_check=false WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        roomId,
        sourceSeqJoin,
      );
      const notDelivered = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { sourceSeq: sourceSeqJoin }),
        409,
      );
      assert.equal(notDelivered.code, "source_invalid");
      assert.equal(notDelivered.reason, "source_not_delivered");
      await sql(
        "UPDATE room_outbox SET state='delivered',needs_check=false WHERE tenant=$1 AND room=$2 AND seq=$3",
        tenant,
        roomId,
        sourceSeqJoin,
      );
      const missingSeq = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { sourceSeq: 999999 }),
        409,
      );
      assert.equal(missingSeq.code, "source_invalid");
      assert.equal(missingSeq.reason, "source_not_delivered");
      const crossTopicSource = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { topicId: topicAlt, sourceSeq: sourceSeq1 }),
        409,
      );
      assert.equal(crossTopicSource.code, "source_invalid");
      assert.equal(crossTopicSource.reason, "source_topic_mismatch");
      const unknownTopic = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { topicId: randomUUID() }),
        409,
      );
      assert.equal(unknownTopic.code, "reference_invalid");
      assert.equal(unknownTopic.field, "topicId");
      for (const [label, uid] of [
        ["待邀请成员", "analyst"],
        ["非成员", "new"],
        ["旁听", "lead"],
      ] as const) {
        const res = await createTask(
          roomId,
          devH,
          baseTaskBody(roomId, { ownerUid: uid }),
          409,
        );
        assert.equal(res.code, "reference_invalid", label + " owner");
        assert.equal(res.field, "ownerUid", label + " owner field");
      }
      for (const uid of ["analyst", "new"]) {
        const res = await createTask(
          roomId,
          devH,
          baseTaskBody(roomId, { reviewerUid: uid }),
          409,
        );
        assert.equal(res.code, "reference_invalid");
        assert.equal(res.field, "reviewerUid");
      }
      const unknownDep = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [randomUUID()] }),
        409,
      );
      assert.equal(unknownDep.code, "reference_invalid");
      assert.equal(unknownDep.field, "dependsOn");
      // Agent：topic 收窄不符 / 他人 Agent / legacy / 不存在 / 已移除
      const agentMismatch = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { agentId: qaAgentId }),
        409,
      );
      assert.equal(agentMismatch.code, "reference_invalid");
      assert.equal(agentMismatch.field, "agentId");
      const agentOtherOwner = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, {
          topicId: topicAlt,
          sourceSeq: sourceSeqAlt,
          ownerUid: "ops",
          reviewerUid: "qa",
          agentId: qaAgentId,
        }),
        409,
      );
      assert.equal(agentOtherOwner.code, "reference_invalid");
      assert.equal(agentOtherOwner.field, "agentId");
      const legacyAgent = await sql(
        "SELECT agent_id::text AS agent_id FROM room_agent WHERE tenant=$1 AND room=$2 AND legacy AND uid='qa' LIMIT 1",
        tenant,
        roomId,
      );
      if (legacyAgent[0]) {
        const legacyRes = await createTask(
          roomId,
          devH,
          baseTaskBody(roomId, {
            topicId: topicAlt,
            sourceSeq: sourceSeqAlt,
            agentId: legacyAgent[0].agent_id,
          }),
          409,
        );
        assert.equal(legacyRes.code, "reference_invalid");
        assert.equal(legacyRes.field, "agentId");
      }
      const unknownAgent = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, {
          topicId: topicAlt,
          sourceSeq: sourceSeqAlt,
          agentId: randomUUID(),
        }),
        409,
      );
      assert.equal(unknownAgent.code, "reference_invalid");
      assert.equal(unknownAgent.field, "agentId");
      await sql(
        "UPDATE room_agent SET state='removed' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
        tenant,
        roomId,
        qaAgentId,
      );
      const removedAgent = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, {
          topicId: topicAlt,
          sourceSeq: sourceSeqAlt,
          agentId: qaAgentId,
        }),
        409,
      );
      assert.equal(removedAgent.code, "reference_invalid");
      assert.equal(removedAgent.field, "agentId");
      await sql(
        "UPDATE room_agent SET state='active' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
        tenant,
        roomId,
        qaAgentId,
      );
      // 合法：指定 topicAlt 来源 + Agent + 发布范围引用
      const agentTask = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, {
          topicId: topicAlt,
          sourceSeq: sourceSeqAlt,
          agentId: qaAgentId,
          publicationRef: "report:demo-1",
        }),
      );
      assert.equal(agentTask.code, "ok");
      assert.equal(agentTask.task.topicId, topicAlt);
      assert.equal(agentTask.task.agentId, qaAgentId);
      assert.equal(agentTask.task.publicationRef, "report:demo-1");
      console.log("来源与引用校验通过");

      // 依赖环：A<->B 既有环路可达时新建任务被拒（纯函数矩阵另测 A/B/C/自环/菱形）
      const cycleA = await createTask(roomId, devH, baseTaskBody(roomId));
      const cycleB = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [cycleA.taskId] }),
      );
      assert.deepEqual(cycleB.task.dependsOn, [cycleA.taskId]);
      await sql(
        "UPDATE room_task SET depends_on=ARRAY[$3::uuid] WHERE tenant=$1 AND room=$2 AND id=$4",
        tenant,
        roomId,
        cycleB.taskId,
        cycleA.taskId,
      );
      const beforeCycle = await taskCounts(roomId);
      const cycleReject = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [cycleA.taskId] }),
        409,
      );
      assert.equal(cycleReject.code, "dependency_cycle");
      assert.deepEqual(await taskCounts(roomId), beforeCycle, "环拒绝零副作用");
      console.log("依赖环拒绝通过");

      // 房间二的合法任务（用于跨房引用）
      const room2Task = await createTask(roomId2, devH, {
        ...baseTaskBody(roomId2),
        topicId: topic2,
        sourceSeq: sourceSeq2,
        ownerUid: "qa",
        reviewerUid: "other",
      });
      assert.equal(room2Task.code, "ok");
      assert.equal(room2Task.task.roomId, roomId2);

      // ---------- 4. 访问链、开关与 404 隔离 ----------
      const T0 = await createTask(roomId, devH, baseTaskBody(roomId));
      const listed = await listTasks(roomId, devH);
      assert(listed.tasks.some((task: any) => task.taskId === T0.taskId));
      for (const task of listed.tasks) parseView(task);
      // 按 topic 过滤
      const listedAlt = await listTasks(roomId, devH, "?topicId=" + topicAlt);
      assert(listedAlt.tasks.length >= 1);
      assert(
        listedAlt.tasks.every((task: any) => task.topicId === topicAlt),
        "topicId 过滤",
      );
      assert.equal(
        (await call("GET", tasksPath(roomId) + "?topicId=bad", devH))
          .statusCode,
        400,
      );
      assert.equal(
        (await call("GET", tasksPath(roomId) + "?extra=1", devH)).statusCode,
        400,
      );
      // 未登录 / 非成员 / 邀请未接受 / 过期会话 / 目录不一致
      await expectEmpty404("GET", tasksPath(roomId), {
        host: "127.0.0.1",
        origin,
        cookie: "",
      });
      await expectEmpty404(
        "POST",
        tasksPath(roomId),
        {
          host: "127.0.0.1",
          origin,
          cookie: "",
        },
        baseTaskBody(roomId),
      );
      await expectEmpty404("GET", tasksPath(roomId), otherH);
      await expectEmpty404("GET", tasksPath(roomId), {
        host: "127.0.0.1",
        origin,
        cookie: (await login("analyst")).cookie,
      });
      const analystRes = await call(
        "GET",
        tasksPath(roomId),
        await login("analyst"),
      );
      assert.equal(analystRes.statusCode, 404, "待接受邀请成员不得读取任务");
      const staleSession = await login("dev");
      await db.logout(staleSession.cookie.split("=")[1]);
      const staleRes = await call("GET", tasksPath(roomId), staleSession);
      assert.equal(staleRes.statusCode, 404, "过期会话返回 404");
      assert.equal(staleRes.body, "");
      const lastSyncNow = await sql(
        "SELECT body->>'lastSync' AS last_sync FROM record WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
      );
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
        Date.now() - 3600000,
      );
      const staleDir = await raw("GET", tasksPath(roomId), devH);
      assert.equal(staleDir.statusCode, 404, "目录过期返回 404");
      assert.equal(staleDir.body, "");
      const pausedByStale = await sql(
        "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      assert.equal(pausedByStale[0].state, "paused", "目录漂移暂停房间");
      assert.equal(pausedByStale[0].reopen_required, true);
      await sql(
        "UPDATE room SET state='active',reopen_required=false WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
        Number(lastSyncNow[0].last_sync),
      );
      // 旁听：只读 200，写 409 denied
      const leadList = await listTasks(roomId, leadH);
      assert(leadList.tasks.some((task: any) => task.taskId === T0.taskId));
      const leadCreate = await createTask(
        roomId,
        leadH,
        baseTaskBody(roomId),
        409,
      );
      assert.equal(leadCreate.code, "denied");
      const leadAct = await actTask(
        roomId,
        T0.taskId,
        leadH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(leadAct.code, "denied");
      // 坏 body / 坏 taskId
      assert.equal(
        (await call("POST", tasksPath(roomId), devH, { bad: true })).statusCode,
        400,
      );
      assert.equal(
        (
          await call(
            "POST",
            tasksPath(roomId) + "/" + T0.taskId + "/actions",
            devH,
            {
              action: "accept",
            },
          )
        ).statusCode,
        400,
      );
      await expectEmpty404(
        "POST",
        tasksPath(roomId) + "/not-a-uuid/actions",
        devH,
        actionBody("accept", 1),
      );
      // 开关关闭：三条路由空体 404，设备 400
      process.env.WB_ROOM_COLLAB_V1 = "false";
      await expectEmpty404("GET", tasksPath(roomId), devH);
      await expectEmpty404(
        "POST",
        tasksPath(roomId),
        devH,
        baseTaskBody(roomId),
      );
      await expectEmpty404(
        "POST",
        tasksPath(roomId) + "/" + T0.taskId + "/actions",
        devH,
        actionBody("accept", 1),
      );
      await rpc(
        qaDevice,
        { op: "task_offers", roomId, agentsV2: true, collabV1: true },
        400,
      );
      process.env.WB_ROOM_COLLAB_V1 = "true";
      console.log("访问链、开关与 404 隔离通过");

      // ---------- 5. 动作幂等、冲突与旧版本 ----------
      const beforeDenied = await taskCounts(roomId);
      const hostAccept = await actTask(
        roomId,
        T0.taskId,
        devH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(hostAccept.code, "denied", "房主/发起人不能代 owner 接单");
      assert.equal(hostAccept.task.version, 1);
      const reviewerAccept = await actTask(
        roomId,
        T0.taskId,
        opsH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(reviewerAccept.code, "denied");
      assert.deepEqual(
        await taskCounts(roomId),
        beforeDenied,
        "拒绝动作零副作用",
      );
      // 被拒绝的动作不入账：同一 requestId 改正后可成功
      const idemRequestId = newRequestId("idem-accept");
      const staleAccept = await actTask(
        roomId,
        T0.taskId,
        qaH,
        { requestId: idemRequestId, action: "accept", expectedVersion: 5 },
        409,
      );
      assert.equal(staleAccept.code, "stale_revision");
      assert.equal(staleAccept.taskId, T0.taskId);
      assert.equal(staleAccept.task.version, 1);
      assert.equal(staleAccept.task.state, "proposed");
      const accepted = await actTask(roomId, T0.taskId, qaH, {
        requestId: idemRequestId,
        action: "accept",
        expectedVersion: 1,
      });
      assert.equal(accepted.code, "ok");
      assert.equal(accepted.task.version, 2);
      assert.equal(accepted.task.state, "accepted");
      // 重放：同载荷返回原结果与 code replayed
      const beforeActReplay = await taskCounts(roomId);
      const replayAccept = await actTask(roomId, T0.taskId, qaH, {
        requestId: idemRequestId,
        action: "accept",
        expectedVersion: 1,
      });
      assert.equal(replayAccept.code, "replayed");
      assert.equal(replayAccept.replayed, true);
      assert.deepEqual(replayAccept.task, accepted.task);
      assert.deepEqual(await taskCounts(roomId), beforeActReplay);
      // 同 requestId 异载荷 -> conflict
      const conflictAct = await actTask(
        roomId,
        T0.taskId,
        qaH,
        { requestId: idemRequestId, action: "decline", expectedVersion: 2 },
        409,
      );
      assert.equal(conflictAct.code, "conflict");
      assert.equal(conflictAct.taskId, T0.taskId);
      assert.deepEqual(await taskCounts(roomId), beforeActReplay);
      // 不同 actor 同 requestId 不冲突（dev 走状态机校验 -> invalid_transition）
      const otherActorSameId = await actTask(
        roomId,
        T0.taskId,
        devH,
        { requestId: idemRequestId, action: "accept", expectedVersion: 2 },
        409,
      );
      assert.equal(otherActorSameId.code, "invalid_transition");
      // 重复接单 + 未开始提交 + 未提交验收 -> invalid_transition
      const dupAccept = await actTask(
        roomId,
        T0.taskId,
        qaH,
        actionBody("accept", 2),
        409,
      );
      assert.equal(dupAccept.code, "invalid_transition");
      const earlySubmit = await actTask(
        roomId,
        T0.taskId,
        qaH,
        actionBody("submit", 2, { artifactId: randomUUID() }),
        409,
      );
      assert.equal(earlySubmit.code, "invalid_transition");
      const earlyApprove = await actTask(
        roomId,
        T0.taskId,
        opsH,
        actionBody("approve", 2, { artifactVersion: 1 }),
        409,
      );
      assert.equal(earlyApprove.code, "invalid_transition");
      // 过期版本：不改状态且不带入账本
      const staleStart = await actTask(
        roomId,
        T0.taskId,
        qaH,
        actionBody("start", 1),
        409,
      );
      assert.equal(staleStart.code, "stale_revision");
      assert.equal(staleStart.task.version, 2);
      // T0: 开始 -> 运行中 -> 取消
      const started = await actTask(
        roomId,
        T0.taskId,
        qaH,
        actionBody("start", 2),
      );
      assert.equal(started.task.state, "running");
      assert.equal(started.task.version, 3);
      assert.equal(started.task.attemptNo, 1);
      const attemptT0 = started.task.attemptId;
      assert(attemptT0);
      assert.deepEqual(started.task.events.at(-1), {
        version: 3,
        action: "start",
        actorUid: "qa",
        fromState: "accepted",
        toState: "running",
        attemptId: attemptT0,
        attemptNo: 1,
        atMs: started.task.events.at(-1).atMs,
      });
      // 未提交退回 -> invalid_transition
      const earlyReturn = await actTask(
        roomId,
        T0.taskId,
        opsH,
        actionBody("return", 3, { note: "虚构：尚未提交", artifactVersion: 1 }),
        409,
      );
      assert.equal(earlyReturn.code, "invalid_transition");
      // cancel 不是 proposer -> denied
      const ownerCancel = await actTask(
        roomId,
        T0.taskId,
        qaH,
        actionBody("cancel", 3),
        409,
      );
      assert.equal(ownerCancel.code, "denied");
      const reviewerCancel = await actTask(
        roomId,
        T0.taskId,
        opsH,
        actionBody("cancel", 3),
        409,
      );
      assert.equal(reviewerCancel.code, "denied");
      const cancelledFromRunning = await actTask(
        roomId,
        T0.taskId,
        devH,
        actionBody("cancel", 3),
      );
      assert.equal(cancelledFromRunning.task.state, "cancelled");
      assert.equal(cancelledFromRunning.task.version, 4);
      assert.equal(cancelledFromRunning.task.attemptId, attemptT0);
      const cancelTerminal = await actTask(
        roomId,
        T0.taskId,
        devH,
        actionBody("cancel", 4),
        409,
      );
      assert.equal(cancelTerminal.code, "invalid_transition");
      console.log("动作幂等、冲突、重复接单与旧版本通过");

      // ---------- 6. 两人分配与退回一轮完整流程 ----------
      const flowBody = baseTaskBody(roomId);
      const beforeFlowOther = await otherSnapshot();
      const beforeFlowCounts = await taskCounts(roomId);
      const beforeFlowTaskTables = await taskTableSnapshot();
      const realFetch = globalThis.fetch;
      let fetchCalls = 0;
      globalThis.fetch = ((...args: Parameters<typeof fetch>) => {
        fetchCalls += 1;
        return realFetch(...args);
      }) as typeof fetch;
      let flow: any;
      let flowEvents: any[] = [];
      try {
        flow = await createTask(roomId, devH, flowBody); // v1
        const v1 = flow.task;
        assert.equal(v1.version, 1);
        assert.equal(v1.state, "proposed");
        const acceptReq = actionBody("accept", 1);
        const v2 = await actTask(roomId, flow.taskId, qaH, acceptReq);
        assert.equal(v2.task.version, 2);
        assert.equal(v2.task.state, "accepted");
        const staleStartFlow = await actTask(
          roomId,
          flow.taskId,
          qaH,
          actionBody("start", 1),
          409,
        );
        assert.equal(staleStartFlow.code, "stale_revision");
        const v3 = await actTask(
          roomId,
          flow.taskId,
          qaH,
          actionBody("start", 2),
        );
        assert.equal(v3.task.state, "running");
        assert.equal(v3.task.version, 3);
        assert.equal(v3.task.attemptNo, 1);
        const attemptX = v3.task.attemptId;
        assert(attemptX);
        // 重放先于版本校验：任务已到 v3，仍返回 accept 当时的 v2 结果
        const replayAcceptAfterAdvance = await actTask(
          roomId,
          flow.taskId,
          qaH,
          acceptReq,
        );
        assert.equal(replayAcceptAfterAdvance.code, "replayed");
        assert.equal(replayAcceptAfterAdvance.replayed, true);
        assert.deepEqual(replayAcceptAfterAdvance.task, v2.task);
        const flowArt1 = await makeArtifact(
          roomId,
          flow.taskId,
          qaH,
          3,
          attemptX,
        );
        assert.equal(flowArt1.artifact.version, 1);
        const v4 = await actTask(
          roomId,
          flow.taskId,
          qaH,
          actionBody("submit", 3, { artifactId: flowArt1.artifactId }),
        );
        assert.equal(v4.task.version, 4);
        assert.equal(v4.task.state, "submitted");
        assert.equal(v4.task.submittedArtifactId, flowArt1.artifactId);
        const returnNote = "虚构：请补充复现步骤";
        const v5 = await actTask(
          roomId,
          flow.taskId,
          opsH,
          actionBody("return", 4, {
            note: returnNote,
            artifactVersion: flowArt1.artifact.version,
          }),
        );
        assert.equal(v5.task.submittedArtifactId, undefined);
        assert.equal(v5.task.version, 5);
        assert.equal(v5.task.state, "accepted");
        assert.equal(v5.task.attemptId, attemptX);
        assert.equal(v5.task.attemptNo, 1);
        const v6 = await actTask(
          roomId,
          flow.taskId,
          qaH,
          actionBody("start", 5),
        );
        assert.equal(v6.task.version, 6);
        assert.equal(v6.task.state, "running");
        assert.equal(v6.task.attemptNo, 2);
        const attemptY = v6.task.attemptId;
        assert(attemptY);
        assert.notEqual(attemptY, attemptX, "重新执行必须生成新 attempt");
        const flowArt2 = await makeArtifact(
          roomId,
          flow.taskId,
          qaH,
          6,
          attemptY,
        );
        assert.equal(flowArt2.artifact.version, 2);
        assert.notEqual(flowArt2.artifactId, flowArt1.artifactId);
        // 旧 attempt 的成果不能提交，旧版本不能用验收
        const oldSubmit = await actTask(
          roomId,
          flow.taskId,
          qaH,
          actionBody("submit", 6, { artifactId: flowArt1.artifactId }),
          409,
        );
        assert.equal(oldSubmit.code, "attempt_mismatch");
        const v7 = await actTask(
          roomId,
          flow.taskId,
          qaH,
          actionBody("submit", 6, { artifactId: flowArt2.artifactId }),
        );
        assert.equal(v7.task.version, 7);
        assert.equal(v7.task.state, "submitted");
        assert.equal(v7.task.submittedArtifactId, flowArt2.artifactId);
        const oldApprove = await actTask(
          roomId,
          flow.taskId,
          opsH,
          actionBody("approve", 7, { artifactVersion: 1 }),
          409,
        );
        assert.equal(oldApprove.code, "artifact_version_mismatch");
        const v8 = await actTask(
          roomId,
          flow.taskId,
          opsH,
          actionBody("approve", 7, {
            artifactVersion: flowArt2.artifact.version,
          }),
        );
        assert.equal(v8.task.version, 8);
        assert.equal(v8.task.state, "accepted_done");
        assert.equal(v8.task.approvedArtifactId, flowArt2.artifactId);
        assert.equal(v8.task.attemptId, attemptY);
        assert.equal(v8.task.attemptNo, 2);
        const finalView = parseView(v8.task);
        flowEvents = finalView.events;
        assert.deepEqual(
          flowEvents.map((event: any) => event.version),
          [1, 2, 3, 4, 5, 6, 7, 8],
        );
        assert.deepEqual(
          flowEvents.map((event: any) => event.action),
          [
            "create",
            "accept",
            "start",
            "submit",
            "return",
            "start",
            "submit",
            "approve",
          ],
        );
        assert.deepEqual(
          flowEvents.map((event: any) => event.fromState),
          [
            null,
            "proposed",
            "accepted",
            "running",
            "submitted",
            "accepted",
            "running",
            "submitted",
          ],
        );
        assert.deepEqual(
          flowEvents.map((event: any) => event.toState),
          [
            "proposed",
            "accepted",
            "running",
            "submitted",
            "accepted",
            "running",
            "submitted",
            "accepted_done",
          ],
        );
        assert.deepEqual(
          flowEvents.map((event: any) => event.actorUid),
          ["dev", "qa", "qa", "qa", "ops", "qa", "qa", "ops"],
        );
        assert.equal(flowEvents[1].attemptId, undefined);
        assert.equal(flowEvents[2].attemptId, attemptX);
        assert.equal(flowEvents[2].attemptNo, 1);
        assert.equal(flowEvents[3].attemptId, attemptX);
        assert.equal(flowEvents[4].attemptId, attemptX);
        assert.equal(flowEvents[4].note, returnNote);
        assert.equal(flowEvents[5].attemptId, attemptY);
        assert.equal(flowEvents[5].attemptNo, 2);
        assert.equal(flowEvents[6].attemptId, attemptY);
        assert.equal(flowEvents[7].attemptId, attemptY);
        assert(flowEvents.every((event: any) => event.reason === undefined));
        // 终态后任何动作都是 invalid_transition，零副作用
        const beforeTerminal = await taskCounts(roomId);
        for (const [h, body] of [
          [qaH, actionBody("submit", 8, { artifactId: flowArt2.artifactId })],
          [opsH, actionBody("approve", 8, { artifactVersion: 2 })],
          [devH, actionBody("cancel", 8)],
        ] as const) {
          const res = await actTask(roomId, flow.taskId, h, body, 409);
          assert.equal(res.code, "invalid_transition");
          assert.equal(res.task.version, 8);
        }
        assert.deepEqual(await taskCounts(roomId), beforeTerminal);
      } finally {
        globalThis.fetch = realFetch;
      }
      assert.equal(fetchCalls, 0, "任务全流程不得发起 fetch/模型/工具调用");
      // T03: submit×2 + approve×1 写固定 status 通知（room_event/room_outbox 各 +3，
      // room.revision/next_seq 递增）；其余房间表与任务无关表保持不变。
      const afterFlowOther = await otherSnapshot();
      for (const table of Object.keys(beforeFlowOther)) {
        if (["room", "room_event", "room_outbox"].includes(table)) continue;
        assert.deepEqual(
          afterFlowOther[table],
          beforeFlowOther[table],
          "任务全流程不得改动 " + table,
        );
      }
      assert.equal(
        afterFlowOther.room_event.length,
        beforeFlowOther.room_event.length + 3,
        "submit×2 + approve×1 各写一条固定状态通知事件",
      );
      assert.equal(
        afterFlowOther.room_outbox.length,
        beforeFlowOther.room_outbox.length + 3,
        "状态通知各写一条 status outbox 行",
      );
      const flowAddedEvents = afterFlowOther.room_event
        .filter((row) => !beforeFlowOther.room_event.includes(row))
        .map((row) => JSON.parse(row));
      assert.deepEqual(
        flowAddedEvents.map((row) => row.text).sort(),
        [
          "任务交付已提交（第 1 版）",
          "任务交付已验收（第 2 版）",
          "任务交付已提交（第 2 版）",
        ].sort(),
        "状态通知只含动作与版本",
      );
      for (const row of flowAddedEvents) {
        assert.equal(row.actor, "system");
        assert.equal(row.kind, "status");
      }
      const flowAddedOutbox = afterFlowOther.room_outbox
        .filter((row) => !beforeFlowOther.room_outbox.includes(row))
        .map((row) => JSON.parse(row));
      for (const row of flowAddedOutbox) {
        assert.equal(row.category, "status");
        assert.equal(row.channel, "feishu");
        assert.equal(row.state, "pending");
        assert(!/https?:|虚构：核对|虚构摘要|虚构验证|虚构限制/.test(row.text));
      }
      const afterFlow = await taskCounts(roomId);
      assert.equal(afterFlow.room_task, beforeFlowCounts.room_task + 1);
      assert.equal(
        afterFlow.room_task_action,
        beforeFlowCounts.room_task_action + 8,
      );
      assert.equal(
        afterFlow.room_task_request,
        beforeFlowCounts.room_task_request + 10,
        "8 条动作 + 2 条成果创建各占一条幂等账本",
      );
      const flowArtifacts = await sql(
        "SELECT id::text AS id, version FROM room_artifact WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
        tenant,
        roomId,
        flow.taskId,
      );
      assert.deepEqual(
        flowArtifacts.map((row: any) => Number(row.version)),
        [1, 2],
        "旧成果不被新版覆盖",
      );
      const flowArt1Id = flowArtifacts[0].id as string;
      const flowArt2Id = flowArtifacts[1].id as string;
      assert.notEqual(flowArt1Id, flowArt2Id);
      const flowActionRows = await sql(
        "SELECT version,action,actor_uid,from_state,to_state,attempt_id::text AS attempt_id,attempt_no,note,reason,artifact_id::text AS artifact_id,artifact_version FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
        tenant,
        roomId,
        flow.taskId,
      );
      assert.equal(flowActionRows.length, 8);
      assert.equal(flowActionRows[3].artifact_id, flowArt1Id);
      assert.equal(flowActionRows[3].artifact_version, 1);
      assert.equal(flowActionRows[4].artifact_id, flowArt1Id);
      assert.equal(flowActionRows[4].artifact_version, 1);
      assert.equal(flowActionRows[6].artifact_id, flowArt2Id);
      assert.equal(flowActionRows[6].artifact_version, 2);
      assert.equal(flowActionRows[7].artifact_id, flowArt2Id);
      assert.equal(flowActionRows[7].artifact_version, 2);
      assert.deepEqual(
        flowActionRows.map((row: any) => Number(row.version)),
        [1, 2, 3, 4, 5, 6, 7, 8],
      );
      // 只有 1 条任务行、8 条操作行、8 条幂等记录为新增
      const addedTasks = await sql(
        "SELECT to_jsonb(x)::text AS j FROM room_task x WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        flow.taskId,
      );
      assert.equal(addedTasks.length, 1);
      const beforeAfterDiff = Object.keys(afterFlow).filter(
        (key) => afterFlow[key] !== beforeFlowCounts[key],
      );
      assert.deepEqual(beforeAfterDiff.sort(), [
        "room_task",
        "room_task_action",
        "room_task_request",
      ]);
      assert(
        beforeFlowTaskTables.room_task.length <
          (await taskTableSnapshot()).room_task.length,
      );
      console.log("两人分配与退回一轮完整流程通过");

      // ---------- 7. 越权、非法转移与取消各起始态 ----------
      // 角色：owner 不能验收、reviewer 不能接单/提交、proposer 不能验收
      const roleFlow = await createTask(roomId, devH, baseTaskBody(roomId));
      const roleId = roleFlow.taskId;
      assert.equal(
        (await actTask(roomId, roleId, opsH, actionBody("accept", 1), 409))
          .code,
        "denied",
      );
      assert.equal(
        (await actTask(roomId, roleId, qaH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const roleStarted = await actTask(
        roomId,
        roleId,
        qaH,
        actionBody("start", 2),
      );
      assert.equal(roleStarted.task.version, 3);
      const roleArt = await makeArtifact(
        roomId,
        roleId,
        qaH,
        3,
        roleStarted.task.attemptId,
      );
      assert.equal(
        (
          await actTask(
            roomId,
            roleId,
            qaH,
            actionBody("submit", 3, { artifactId: roleArt.artifactId }),
          )
        ).task.version,
        4,
      );
      const beforeRole = await taskCounts(roomId);
      assert.equal(
        (
          await actTask(
            roomId,
            roleId,
            qaH,
            actionBody("approve", 4, { artifactVersion: 1 }),
            409,
          )
        ).code,
        "denied",
      );
      assert.equal(
        (
          await actTask(
            roomId,
            roleId,
            devH,
            actionBody("approve", 4, { artifactVersion: 1 }),
            409,
          )
        ).code,
        "denied",
      );
      assert.equal(
        (
          await actTask(
            roomId,
            roleId,
            qaH,
            actionBody("return", 4, { note: "虚构", artifactVersion: 1 }),
            409,
          )
        ).code,
        "denied",
      );
      assert.equal(
        (
          await actTask(
            roomId,
            roleId,
            devH,
            actionBody("return", 4, { note: "虚构", artifactVersion: 1 }),
            409,
          )
        ).code,
        "denied",
      );
      assert.equal(
        (
          await actTask(
            roomId,
            roleId,
            leadH,
            actionBody("approve", 4, { artifactVersion: 1 }),
            409,
          )
        ).code,
        "denied",
      );
      assert.deepEqual(await taskCounts(roomId), beforeRole);
      // return 缺 note / note 非法 -> 400
      for (const bad of [
        {
          requestId: newRequestId("bad-return"),
          action: "return",
          expectedVersion: 4,
          artifactVersion: 1,
        },
        {
          requestId: newRequestId("bad-return"),
          action: "return",
          expectedVersion: 4,
          artifactVersion: 1,
          note: "",
        },
        {
          requestId: newRequestId("bad-return"),
          action: "return",
          expectedVersion: 4,
          artifactVersion: 1,
          note: "  ",
        },
        {
          requestId: newRequestId("bad-return"),
          action: "return",
          expectedVersion: 4,
          artifactVersion: 1,
          note: "字".repeat(201),
        },
        {
          requestId: newRequestId("bad-return"),
          action: "return",
          expectedVersion: 4,
          note: "缺少成果版本",
        },
      ]) {
        const res = await call(
          "POST",
          tasksPath(roomId) + "/" + roleId + "/actions",
          opsH,
          bad,
        );
        assert.equal(res.statusCode, 400, JSON.stringify(bad));
        assert.equal(res.body, "");
      }
      assert.deepEqual(await taskCounts(roomId), beforeRole);
      const returned = await actTask(
        roomId,
        roleId,
        opsH,
        actionBody("return", 4, {
          note: "虚构：退回修改",
          artifactVersion: 1,
        }),
      );
      assert.equal(returned.task.state, "accepted");
      assert.equal(returned.task.version, 5);
      // 退回后旧尝试不可直接用 submit：未重新 start 前 submit -> invalid_transition
      const submitAfterReturn = await actTask(
        roomId,
        roleId,
        qaH,
        actionBody("submit", 5, { artifactId: roleArt.artifactId }),
        409,
      );
      assert.equal(submitAfterReturn.code, "invalid_transition");
      const approveAfterReturn = await actTask(
        roomId,
        roleId,
        opsH,
        actionBody("approve", 5, { artifactVersion: 1 }),
        409,
      );
      assert.equal(approveAfterReturn.code, "invalid_transition");
      // cancel 各态：accepted -> cancelled；终态不再可取消
      const cancelAccepted = await actTask(
        roomId,
        roleId,
        devH,
        actionBody("cancel", 5),
      );
      assert.equal(cancelAccepted.task.state, "cancelled");
      assert.equal(cancelAccepted.task.version, 6);
      assert.equal(
        (await actTask(roomId, roleId, devH, actionBody("cancel", 6), 409))
          .code,
        "invalid_transition",
      );
      // cancel from proposed
      const canP = await createTask(roomId, devH, baseTaskBody(roomId));
      assert.equal(
        (await actTask(roomId, canP.taskId, qaH, actionBody("cancel", 1), 409))
          .code,
        "denied",
      );
      const cancelProposed = await actTask(
        roomId,
        canP.taskId,
        devH,
        actionBody("cancel", 1),
      );
      assert.equal(cancelProposed.task.state, "cancelled");
      // cancel from submitted
      const canS = await createTask(roomId, devH, baseTaskBody(roomId));
      assert.equal(
        (await actTask(roomId, canS.taskId, qaH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const canSStarted = await actTask(
        roomId,
        canS.taskId,
        qaH,
        actionBody("start", 2),
      );
      assert.equal(canSStarted.task.version, 3);
      const canSArt = await makeArtifact(
        roomId,
        canS.taskId,
        qaH,
        3,
        canSStarted.task.attemptId,
      );
      assert.equal(
        (
          await actTask(
            roomId,
            canS.taskId,
            qaH,
            actionBody("submit", 3, { artifactId: canSArt.artifactId }),
          )
        ).task.version,
        4,
      );
      const cancelByReviewer = await actTask(
        roomId,
        canS.taskId,
        opsH,
        actionBody("cancel", 4),
        409,
      );
      assert.equal(cancelByReviewer.code, "denied");
      assert.equal(cancelByReviewer.task.version, 4);
      const cancelSubmitted = await actTask(
        roomId,
        canS.taskId,
        devH,
        actionBody("cancel", 4),
      );
      assert.equal(cancelSubmitted.task.state, "cancelled");
      console.log("越权、非法转移与取消各起始态通过");

      // ---------- 8. 依赖：未满足拒绝、级联阻塞、resume 规则 ----------
      const D1 = await createTask(roomId, devH, baseTaskBody(roomId));
      const D2 = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [D1.taskId] }),
      );
      assert.equal(
        (await actTask(roomId, D2.taskId, qaH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const beforeDep = await taskCounts(roomId);
      const d2StartReq = actionBody("start", 2);
      const unmet = await actTask(roomId, D2.taskId, qaH, d2StartReq, 409);
      assert.equal(unmet.code, "dependency_unmet");
      assert.equal(unmet.task.version, 2);
      assert.equal(unmet.task.state, "accepted");
      assert.deepEqual(
        await taskCounts(roomId),
        beforeDep,
        "依赖未满足零副作用",
      );
      // 完成 D1
      assert.equal(
        (await actTask(roomId, D1.taskId, qaH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const d1Started = await actTask(
        roomId,
        D1.taskId,
        qaH,
        actionBody("start", 2),
      );
      assert.equal(d1Started.task.version, 3);
      const d1Art = await makeArtifact(
        roomId,
        D1.taskId,
        qaH,
        3,
        d1Started.task.attemptId,
      );
      assert.equal(
        (
          await actTask(
            roomId,
            D1.taskId,
            qaH,
            actionBody("submit", 3, { artifactId: d1Art.artifactId }),
          )
        ).task.version,
        4,
      );
      const d1Approved = await actTask(
        roomId,
        D1.taskId,
        opsH,
        actionBody("approve", 4, { artifactVersion: 1 }),
      );
      assert.equal(d1Approved.task.state, "accepted_done");
      assert.equal(d1Approved.task.approvedArtifactId, d1Art.artifactId);
      // 之前被拒的 requestId 可再次使用并成功（拒绝不入账）
      const startedD2 = await actTask(roomId, D2.taskId, qaH, d2StartReq);
      assert.equal(startedD2.task.state, "running");
      assert.equal(startedD2.task.version, 3);

      // decline 级联：E1 被 decline -> E2(accepted) 阻塞依赖，E3(proposed) 不变
      const E1 = await createTask(roomId, devH, baseTaskBody(roomId));
      const E2 = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [E1.taskId] }),
      );
      const E3 = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [E1.taskId] }),
      );
      assert.equal(
        (await actTask(roomId, E2.taskId, qaH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const e2LedgerBefore = await sql(
        "SELECT count(*)::int AS c FROM room_task_request WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        roomId,
        E2.taskId,
      );
      const declinedE1 = await actTask(
        roomId,
        E1.taskId,
        qaH,
        actionBody("decline", 1),
      );
      assert.equal(declinedE1.task.state, "declined");
      assert.equal(declinedE1.task.version, 2);
      const e2Rows = await sql(
        `SELECT state,version,blocked_reason,attempt_no FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3`,
        tenant,
        roomId,
        E2.taskId,
      );
      assert.deepEqual(e2Rows, [
        {
          state: "blocked",
          version: 3,
          blocked_reason: "dependency",
          attempt_no: 0,
        },
      ]);
      const e2Actions = await sql(
        "SELECT version,action,actor_uid,from_state,to_state,reason FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
        tenant,
        roomId,
        E2.taskId,
      );
      assert.deepEqual(
        e2Actions.map((row: any) => ({
          version: Number(row.version),
          action: row.action,
          actor_uid: row.actor_uid,
          from_state: row.from_state,
          to_state: row.to_state,
          reason: row.reason,
        })),
        [
          {
            version: 1,
            action: "create",
            actor_uid: "dev",
            from_state: null,
            to_state: "proposed",
            reason: null,
          },
          {
            version: 2,
            action: "accept",
            actor_uid: "qa",
            from_state: "proposed",
            to_state: "accepted",
            reason: null,
          },
          {
            version: 3,
            action: "block",
            actor_uid: "system",
            from_state: "accepted",
            to_state: "blocked",
            reason: "dependency",
          },
        ],
      );
      const e2LedgerAfter = await sql(
        "SELECT count(*)::int AS c FROM room_task_request WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        roomId,
        E2.taskId,
      );
      assert.equal(
        e2LedgerAfter[0].c,
        e2LedgerBefore[0].c,
        "系统 block 不占用客户端 requestId 账本",
      );
      const e3Rows = await sql(
        "SELECT state,version FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        E3.taskId,
      );
      assert.deepEqual(
        e3Rows,
        [{ state: "proposed", version: 1 }],
        "proposed 依赖方不变",
      );
      const e3Actions = await sql(
        "SELECT count(*)::int AS c FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        roomId,
        E3.taskId,
      );
      assert.equal(e3Actions[0].c, 1);
      // resume 依赖未满足 -> blocked_reason，零副作用
      const e2ResumeFail = await actTask(
        roomId,
        E2.taskId,
        devH,
        actionBody("resume", 3),
        409,
      );
      assert.equal(e2ResumeFail.code, "blocked_reason");
      assert.equal(e2ResumeFail.task.state, "blocked");
      assert.equal(e2ResumeFail.task.version, 3);
      assert.equal(e2ResumeFail.task.blockedReason, "dependency");
      // blocked 可被 proposer 取消
      const e2Cancel = await actTask(
        roomId,
        E2.taskId,
        devH,
        actionBody("cancel", 3),
      );
      assert.equal(e2Cancel.task.state, "cancelled");
      assert.equal(e2Cancel.task.version, 4);
      assert.equal(e2Cancel.task.blockedReason, undefined);

      // cancel 级联：G1 被取消 -> G2(accepted) 阻塞依赖
      const G1 = await createTask(roomId, devH, baseTaskBody(roomId));
      const G2 = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [G1.taskId] }),
      );
      assert.equal(
        (await actTask(roomId, G2.taskId, qaH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const cancelledG1 = await actTask(
        roomId,
        G1.taskId,
        devH,
        actionBody("cancel", 1),
      );
      assert.equal(cancelledG1.task.state, "cancelled");
      const g2Row = await sql(
        "SELECT state,version,blocked_reason FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        G2.taskId,
      );
      assert.deepEqual(g2Row, [
        { state: "blocked", version: 3, blocked_reason: "dependency" },
      ]);
      // 保留一个 blocked(dependency) 且 owner=qa 的任务给设备 offers 使用（G2）
      console.log("依赖未满足、级联阻塞与 resume 规则通过");

      // ---------- 9. 人员撤销惰性暂停、恢复与 resume ----------
      const R1 = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [D1.taskId] }),
      );
      assert.equal(
        (await actTask(roomId, R1.taskId, qaH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const R2 = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { ownerUid: "ops", reviewerUid: "qa" }),
      );
      assert.equal(
        (await actTask(roomId, R2.taskId, opsH, actionBody("accept", 1))).task
          .version,
        2,
      );
      const r2Started = await actTask(
        roomId,
        R2.taskId,
        opsH,
        actionBody("start", 2),
      );
      assert.equal(r2Started.task.version, 3);
      const r2Attempt = r2Started.task.attemptId;
      assert(r2Attempt);
      const r2Art = await makeArtifact(roomId, R2.taskId, opsH, 3, r2Attempt);
      assert.equal(
        (
          await actTask(
            roomId,
            R2.taskId,
            opsH,
            actionBody("submit", 3, { artifactId: r2Art.artifactId }),
          )
        ).task.version,
        4,
      );
      // 房主移除 qa
      await manage(roomId, { action: "remove", uid: "qa" }, devH);
      await expectEmpty404("GET", tasksPath(roomId), qaH);
      await expectEmpty404(
        "POST",
        tasksPath(roomId) + "/" + R1.taskId + "/actions",
        qaH,
        actionBody("accept", 2),
      );
      // 其他成员下一次 GET 触发惰性扫描
      const swept = await listTasks(roomId, devH);
      const r1View = swept.tasks.find((task: any) => task.taskId === R1.taskId);
      const r2View = swept.tasks.find((task: any) => task.taskId === R2.taskId);
      assert(r1View && r2View);
      assert.equal(r1View.state, "blocked");
      assert.equal(r1View.blockedReason, "revoked");
      assert.equal(r1View.version, 3);
      assert.equal(r1View.events.at(-1).action, "block");
      assert.equal(r1View.events.at(-1).actorUid, "system");
      assert.equal(r1View.events.at(-1).reason, "revoked");
      assert.equal(r1View.events.at(-1).fromState, "accepted");
      assert.equal(r2View.state, "blocked");
      assert.equal(r2View.blockedReason, "revoked");
      assert.equal(r2View.version, 5, "submitted 被验收人撤销后阻塞");
      assert.equal(r2View.events.at(-1).action, "block");
      assert.equal(r2View.events.at(-1).reason, "revoked");
      assert.equal(r2View.events.at(-1).fromState, "submitted");
      assert.equal(r2View.events.at(-1).attemptId, r2Attempt);
      // 再次 GET 不重复阻塞
      const sweptAgain = await listTasks(roomId, devH);
      const r1Again = sweptAgain.tasks.find(
        (task: any) => task.taskId === R1.taskId,
      );
      assert.equal(r1Again.version, 3);
      const r1ActionCount = await sql(
        "SELECT count(*)::int AS c FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        roomId,
        R1.taskId,
      );
      assert.equal(r1ActionCount[0].c, 3);
      // 撤销未恢复时 resume 均 blocked_reason
      const r1ResumeReq = actionBody("resume", 3);
      const failR1 = await actTask(roomId, R1.taskId, devH, r1ResumeReq, 409);
      assert.equal(failR1.code, "blocked_reason");
      assert.equal(failR1.task.version, 3);
      const failR2 = await actTask(
        roomId,
        R2.taskId,
        devH,
        actionBody("resume", 5),
        409,
      );
      assert.equal(failR2.code, "blocked_reason");
      // 恢复成员资格（模拟重新加入且 epoch 匹配）
      await sql(
        "UPDATE room_member SET withdrawn=false WHERE tenant=$1 AND room=$2 AND uid='qa'",
        tenant,
        roomId,
      );
      const qaAgain = await listTasks(roomId, qaH);
      assert(qaAgain.tasks.some((task: any) => task.taskId === R1.taskId));
      const resumedR1 = await actTask(roomId, R1.taskId, devH, r1ResumeReq);
      assert.equal(resumedR1.code, "ok");
      assert.equal(resumedR1.task.state, "accepted");
      assert.equal(resumedR1.task.version, 4);
      assert.equal(resumedR1.task.blockedReason, undefined);
      assert.equal(resumedR1.task.attemptId, undefined);
      assert.equal(resumedR1.task.events.at(-1).action, "resume");
      assert.equal(resumedR1.task.events.at(-1).actorUid, "dev");
      const resumedR2 = await actTask(
        roomId,
        R2.taskId,
        devH,
        actionBody("resume", 5),
      );
      assert.equal(resumedR2.task.state, "accepted");
      assert.equal(resumedR2.task.version, 6);
      assert.equal(
        resumedR2.task.attemptId,
        r2Attempt,
        "resume 保留最后 attempt",
      );
      assert.equal(resumedR2.task.attemptNo, 1);
      const resumeAgain = await actTask(
        roomId,
        R1.taskId,
        devH,
        actionBody("resume", 4),
        409,
      );
      assert.equal(resumeAgain.code, "invalid_transition");
      // 目录 epoch 变化 -> 访问链 404；恢复后 200
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{epoch}','2') WHERE tenant=$1 AND kind='people' AND id='qa'",
        tenant,
      );
      const epochMismatch = await call("GET", tasksPath(roomId), devH);
      assert.equal(epochMismatch.statusCode, 404, "目录 epoch 不一致返回 404");
      assert.equal(epochMismatch.body, "");
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{epoch}','1') WHERE tenant=$1 AND kind='people' AND id='qa'",
        tenant,
      );
      const pausedByEpoch = await sql(
        "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      assert.equal(
        pausedByEpoch[0].state,
        "paused",
        "目录 epoch 不一致暂停房间",
      );
      assert.equal(pausedByEpoch[0].reopen_required, true);
      await sql(
        "UPDATE room SET state='active',reopen_required=false WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      assert((await listTasks(roomId, devH)).tasks.length > 0);
      console.log("人员撤销惰性暂停、恢复与 resume 通过");

      // ---------- 10. 房间过期/暂停/结束与跨房引用（房间二） ----------
      const crossDep = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { dependsOn: [room2Task.taskId] }),
        409,
      );
      assert.equal(crossDep.code, "reference_invalid");
      assert.equal(crossDep.field, "dependsOn");
      const crossOwner = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { ownerUid: "new" }),
        409,
      );
      assert.equal(crossOwner.code, "reference_invalid");
      assert.equal(crossOwner.field, "ownerUid");
      const crossTopic = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId, { topicId: topic2, sourceSeq: sourceSeq2 }),
        409,
      );
      assert.equal(crossTopic.code, "reference_invalid");
      assert.equal(crossTopic.field, "topicId");
      const room1TaskIds = (await listTasks(roomId, devH)).tasks.map(
        (task: any) => task.taskId,
      );
      assert(
        !room1TaskIds.includes(room2Task.taskId),
        "房间一列表不得出现房间二任务",
      );
      const notFoundAction = await actTask(
        roomId,
        room2Task.taskId,
        devH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(notFoundAction.code, "task_not_found");
      const randomAction = await actTask(
        roomId,
        randomUUID(),
        devH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(randomAction.code, "task_not_found");
      // 暂停前先完成一次接单，便于验证级联清理多条操作记录
      const acceptedRoom2 = await actTask(
        roomId2,
        room2Task.taskId,
        qaH,
        actionBody("accept", 1),
      );
      assert.equal(acceptedRoom2.task.state, "accepted");
      assert.equal(acceptedRoom2.task.version, 2);
      // 暂停：写 409 closed，读与 task_offers 可读
      await sql(
        "UPDATE room SET state='paused' WHERE tenant=$1 AND id=$2",
        tenant,
        roomId2,
      );
      const pausedCreate = await createTask(
        roomId2,
        devH,
        {
          ...baseTaskBody(roomId2),
          topicId: topic2,
          sourceSeq: sourceSeq2,
          ownerUid: "qa",
          reviewerUid: "other",
        },
        409,
      );
      assert.equal(pausedCreate.code, "closed");
      const pausedAct = await actTask(
        roomId2,
        room2Task.taskId,
        qaH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(pausedAct.code, "closed");
      const pausedList = await listTasks(roomId2, devH);
      assert(
        pausedList.tasks.some((task: any) => task.taskId === room2Task.taskId),
      );
      const pausedOffers = await rpc(qaDevice, {
        op: "task_offers",
        roomId: roomId2,
        agentsV2: true,
        collabV1: true,
      });
      assert(
        pausedOffers.offers.some(
          (task: any) => task.taskId === room2Task.taskId,
        ),
      );
      // 过期：写 409 expired，读与 task_offers 可读
      await sql(
        "UPDATE room SET state='active',expires=clock_timestamp()-interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        roomId2,
      );
      const expiredCreate = await createTask(
        roomId2,
        devH,
        {
          ...baseTaskBody(roomId2),
          topicId: topic2,
          sourceSeq: sourceSeq2,
          ownerUid: "qa",
          reviewerUid: "other",
        },
        409,
      );
      assert.equal(expiredCreate.code, "expired");
      const expiredAct = await actTask(
        roomId2,
        room2Task.taskId,
        qaH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(expiredAct.code, "expired");
      const expiredList = await listTasks(roomId2, devH);
      assert(
        expiredList.tasks.some((task: any) => task.taskId === room2Task.taskId),
      );
      const expiredOffers = await rpc(qaDevice, {
        op: "task_offers",
        roomId: roomId2,
        agentsV2: true,
        collabV1: true,
      });
      assert(
        expiredOffers.offers.some(
          (task: any) => task.taskId === room2Task.taskId,
        ),
      );
      // 结束：写 409 expired，读与 task_offers 可读
      await sql(
        "UPDATE room SET state='ended',expires=clock_timestamp()+interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        roomId2,
      );
      const endedCreate = await createTask(
        roomId2,
        devH,
        {
          ...baseTaskBody(roomId2),
          topicId: topic2,
          sourceSeq: sourceSeq2,
          ownerUid: "qa",
          reviewerUid: "other",
        },
        409,
      );
      assert.equal(endedCreate.code, "expired");
      const endedAct = await actTask(
        roomId2,
        room2Task.taskId,
        qaH,
        actionBody("accept", 1),
        409,
      );
      assert.equal(endedAct.code, "expired");
      const endedList = await listTasks(roomId2, devH);
      assert(
        endedList.tasks.some((task: any) => task.taskId === room2Task.taskId),
      );
      const endedOffers = await rpc(qaDevice, {
        op: "task_offers",
        roomId: roomId2,
        agentsV2: true,
        collabV1: true,
      });
      assert(
        endedOffers.offers.some(
          (task: any) => task.taskId === room2Task.taskId,
        ),
      );
      console.log("跨房引用与房间暂停/过期/结束门控通过");

      // ---------- 11. 设备 task_offers 只读查询 ----------
      const offersBody = (overrides: Record<string, unknown> = {}) => ({
        op: "task_offers",
        roomId,
        agentsV2: true,
        collabV1: true,
        ...overrides,
      });
      // 认证/信封反例
      for (const bad of [
        { op: "task_offers", roomId, agentsV2: true },
        { op: "task_offers", roomId, collabV1: true },
        { op: "task_offers", roomId, agentsV2: true, collabV1: false },
        { op: "task_offers", roomId, agentsV2: false, collabV1: true },
        { op: "task_offers", roomId },
        offersBody({ extraKey: 1 }),
        offersBody({ tid: "private" }),
      ]) {
        await rpc(qaDevice, bad, 400);
      }
      // 非成员 -> 404；旁听 -> 403
      await rpc(newDevice, offersBody(), 404);
      await rpc(leadDevice, offersBody(), 403);
      // 开关关闭 -> 400
      process.env.WB_ROOM_COLLAB_V1 = "false";
      await rpc(qaDevice, offersBody(), 400);
      process.env.WB_ROOM_COLLAB_V1 = "true";
      // 设备撤销/过期 -> 401
      const revokedDevice = await device("qa");
      await sql(
        "UPDATE duet_device SET revoked=true WHERE tenant=$1 AND id=$2",
        tenant,
        revokedDevice.id,
      );
      await rpc(revokedDevice, offersBody(), 401);
      const expiredDevice = await device("qa");
      await sql(
        "UPDATE duet_device SET expires=clock_timestamp()-interval '1 hour' WHERE tenant=$1 AND id=$2",
        tenant,
        expiredDevice.id,
      );
      await rpc(expiredDevice, offersBody(), 401);
      // 正常只读查询：仅本人非终态任务，只读零写入
      const offeredProposed = await createTask(
        roomId,
        devH,
        baseTaskBody(roomId),
      );
      const beforeOffersOther = await otherSnapshot();
      const beforeOffersTask = await taskTableSnapshot();
      await freshDirectory();
      const offers = await rpc(qaDevice, offersBody());
      assert.deepEqual(Object.keys(offers).sort(), ["offers", "roomId"]);
      assert.equal(offers.roomId, roomId);
      const qaNonTerminal = await sql(
        `SELECT id::text AS id FROM room_task WHERE tenant=$1 AND room=$2 AND owner_uid='qa' AND state IN ('proposed','accepted','running','submitted','blocked') ORDER BY updated_at DESC,id`,
        tenant,
        roomId,
      );
      assert.deepEqual(
        offers.offers.map((task: any) => task.taskId),
        qaNonTerminal.map((row: any) => row.id),
        "offers 必须只含本人非终态任务且顺序一致",
      );
      assert(
        offers.offers.some(
          (task: any) =>
            task.taskId === G2.taskId &&
            task.state === "blocked" &&
            task.blockedReason === "dependency",
        ),
      );
      assert(
        offers.offers.some(
          (task: any) =>
            task.taskId === offeredProposed.taskId && task.state === "proposed",
        ),
      );
      for (const task of offers.offers) {
        parseView(task);
        assert.equal(task.ownerUid, "qa");
        assert(
          ["proposed", "accepted", "running", "submitted", "blocked"].includes(
            task.state,
          ),
        );
      }
      assert(
        !offers.offers.some((task: any) => task.taskId === E1.taskId),
        "终态任务不返回",
      );
      assertSame(
        "task_offers 不得写任何表",
        beforeOffersOther,
        await otherSnapshot(),
      );
      assertSame(
        "task_offers 不得写任务三表",
        beforeOffersTask,
        await taskTableSnapshot(),
      );
      // task_offers 不触发撤销扫描：移除 ops 后，仅调用 offers 不应阻塞任务
      const SW = await createTask(roomId, devH, baseTaskBody(roomId));
      await manage(roomId, { action: "remove", uid: "ops" }, devH);
      const afterRemoveOffers = await rpc(qaDevice, offersBody());
      assert(afterRemoveOffers.offers.length > 0);
      const swRow = await sql(
        "SELECT state,version FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
        tenant,
        roomId,
        SW.taskId,
      );
      assert.deepEqual(
        swRow,
        [{ state: "proposed", version: 1 }],
        "task_offers 不做撤销扫描",
      );
      const swActions = await sql(
        "SELECT count(*)::int AS c FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        roomId,
        SW.taskId,
      );
      assert.equal(swActions[0].c, 1);
      await sql(
        "UPDATE room_member SET withdrawn=false WHERE tenant=$1 AND room=$2 AND uid='ops'",
        tenant,
        roomId,
      );
      console.log("设备 task_offers 只读查询与零写入通过");

      // ---------- 12. taskId 与 C01 报告的单向可选引用 ----------
      const [{ revision: reportRev }] = await sql(
        "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
        tenant,
        roomId,
      );
      const beforeReportTask = await taskTableSnapshot();
      const reportWithTask = await call(
        "POST",
        "/rooms/" + roomId + "/reports",
        devH,
        {
          requestId: newRequestId("report-task"),
          expectedVersion: reportRev,
          topicId: topic1,
          taskId: T1.taskId,
          audience: "room",
          mode: "review",
          trigger: "on_result",
          expiresAtMs: Date.now() + 3600000,
          consent: true,
        },
      );
      assert.equal(reportWithTask.statusCode, 200, reportWithTask.body);
      assert.equal(reportWithTask.json().code, "ok");
      assert.equal(typeof reportWithTask.json().reportId, "string");
      assertSame(
        "C01 引用 taskId 不得改动任务三表",
        beforeReportTask,
        await taskTableSnapshot(),
      );
      const reportWithWorkRef = await call(
        "POST",
        "/rooms/" + roomId + "/reports",
        devH,
        {
          requestId: newRequestId("report-work"),
          expectedVersion: reportRev,
          topicId: topic1,
          workRef: "work:demo_1",
          audience: "room",
          mode: "review",
          trigger: "on_result",
          expiresAtMs: Date.now() + 3600000,
          consent: true,
        },
      );
      assert.equal(reportWithWorkRef.statusCode, 200, reportWithWorkRef.body);
      assert.equal(reportWithWorkRef.json().code, "ok");
      const beforeReports = await sql(
        "SELECT to_jsonb(x)::text AS j FROM room_report x WHERE tenant=$1 ORDER BY 1",
        tenant,
      );
      const reportTables = [
        "room_report",
        "room_report_author",
        "room_report_change",
        "room_report_request",
      ];
      const reportSnapshot: Record<string, string[]> = {};
      for (const table of reportTables) {
        const rows = await sql(
          `SELECT to_jsonb(x)::text AS j FROM ${table} x WHERE tenant=$1 ORDER BY 1`,
          tenant,
        );
        reportSnapshot[table] = rows.map((row: { j: string }) => row.j);
      }
      const actionAfterReport = await createTask(
        roomId,
        qaH,
        baseTaskBody(roomId),
      );
      assert.equal(actionAfterReport.code, "ok");
      for (const table of reportTables) {
        const rows = await sql(
          `SELECT to_jsonb(x)::text AS j FROM ${table} x WHERE tenant=$1 ORDER BY 1`,
          tenant,
        );
        assert.deepEqual(
          rows.map((row: { j: string }) => row.j),
          reportSnapshot[table],
          "任务动作不得写 " + table,
        );
      }
      assert(beforeReports.length >= 1);
      console.log("taskId 与 C01 单向可选引用通过");

      // ---------- 13. 文档一致性 ----------
      const roomTasksDoc = readFileSync(
        new URL("../docs/room-tasks.md", import.meta.url),
        "utf8",
      );
      for (const token of [
        "invalid_transition",
        "stale_revision",
        "dependency_unmet",
        "blocked_reason",
        "dependency_cycle",
        "task_offers",
        "## 回退",
        "## 验证",
        "## 未覆盖项",
      ])
        assert(
          roomTasksDoc.includes(token),
          "docs/room-tasks.md 缺少 " + token,
        );
      const roomWebDoc = readFileSync(
        new URL("../docs/room-web.md", import.meta.url),
        "utf8",
      );
      assert(roomWebDoc.includes("## 工作任务（T01 #134）"));
      for (const token of [
        "## 汇报约定（C01 #160）",
        "## 本人待办定位引用（B12 #165）",
        "## 汇报面板与公开快照（C04 #162）",
      ])
        assert(
          roomWebDoc.includes(token),
          "docs/room-web.md 既有段落被破坏: " + token,
        );
      console.log("文档一致性通过");

      // ---------- 14. 级联删除：删房间清空三张表 ----------
      const room2CountsBefore = await taskCounts(roomId2);
      assert(room2CountsBefore.room_task >= 1);
      assert(room2CountsBefore.room_task_action >= 2);
      assert(room2CountsBefore.room_task_request >= 1);
      await sql("DELETE FROM room WHERE tenant=$1 AND id=$2", tenant, roomId2);
      assert.deepEqual(await taskCounts(roomId2), {
        room_task: 0,
        room_task_action: 0,
        room_task_request: 0,
      });
      const room1Counts = await taskCounts(roomId);
      assert(room1Counts.room_task > 0, "删除房间二不得影响房间一");

      console.log("task counts room1", JSON.stringify(room1Counts));
      console.log("room-task OK");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
