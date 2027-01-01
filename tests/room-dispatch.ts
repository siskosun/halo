import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { PoolClient } from "pg";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue, pauseRoom } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import {
  ROOM_TASK_CONCURRENCY,
  TASK_HEARTBEAT_SECONDS,
  TASK_LEASE_SECONDS,
  leasePhase,
  roomTaskBlockedReasons,
  roomTaskCodes,
  roomTaskLeaseStates,
  roomTaskLeaseStopReasons,
  taskClaim,
  taskDispatchKey,
  taskDispatchStatus,
  taskHeartbeat,
  taskLeaseDeadline,
  taskLeaseExpired,
  taskRelease,
  taskStopRequested,
  taskSubmit,
  taskTodoQuery,
  type RoomTaskDispatchResult,
  type TaskClaim,
  type TaskHeartbeat,
  type TaskRelease,
  type TaskSubmit,
  type TaskTodoQuery,
} from "../packages/domain/room-task.ts";
import {
  claimTx,
  heartbeatTx,
  releaseTx,
  submitTx,
  sweepDispatchTx,
  sweepRevoked,
  todoTx,
  type TaskCaller,
} from "../packages/db/room-task.ts";
import {
  roomTasksEnabled,
  roomTasksSweeper,
  startRoomTasks,
} from "../apps/worker/room-tasks.ts";

// T04 (#136) 跨设备任务调度与租约协议。
// 覆盖：租约纯函数边界（lease_until==now 即过期、stopRequested 不续租）与
// fixture 信封正反样例/状态码；迁移空库/旧库/重复执行与约束反例；开关与门控
// （400/401/403/404）；task_todo 纯读与只展示、task_offers 白名单逐字节不变；
// 假时钟两部设备并行（30s 续租、同 Agent busy、同房第 4 路 limit_reached）、
// A→B 接力（依赖未满足不可领、inputs 固定准确 artifactId、revise+approve 后
// 旧固定阻塞与显式重确认）、B 退回 A（旧 attempt 拒绝、新 attempt 提交与旧
// 成果保留）；抢领并发、幂等重放先于版本/状态、拒绝不入账可重试、不同 actor
// 同 requestId 独立；成员撤销/设备撤销/过期/agent 降权 → 在途租约 blocked；
// 迟到心跳/提交/释放 lease_expired、扫描幂等、不自动改派；暂停后「已请求」
// 与「已停止」区分、暂停中 release、解除后人工 resume 新 attempt；讨论占用
// 互斥与普通讨论零执行；worker 单实例选主/失锁降备/tick(now) 幂等；级联删除；
// fetch 零调用与文档一致性。

// ---------- 0. 纯函数与 fixture ----------
const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/room-dispatch.json", import.meta.url),
    "utf8",
  ),
) as any;
assert.equal(fixture.version, 1);

assert.equal(TASK_LEASE_SECONDS, fixture.lease.seconds);
assert.equal(TASK_HEARTBEAT_SECONDS, fixture.lease.heartbeatSeconds);
assert.equal(ROOM_TASK_CONCURRENCY, fixture.lease.concurrency);
assert.equal(TASK_LEASE_SECONDS, 120);
assert.equal(TASK_HEARTBEAT_SECONDS, 30);
assert.equal(ROOM_TASK_CONCURRENCY, 3);
for (const item of fixture.lease.deadlines)
  assert.equal(taskLeaseDeadline(item.nowMs), item.expect);
for (const item of fixture.lease.expired)
  assert.equal(
    taskLeaseExpired(item.leaseUntilMs, item.nowMs),
    item.expect,
    "expired " + JSON.stringify(item),
  );
// 负控：边界相等必须算过期，且早一毫秒不能算过期。
assert.equal(taskLeaseExpired(1000, 1000), true, "lease_until==now 必须过期");
assert.equal(taskLeaseExpired(1000, 999), false);
for (const item of fixture.lease.stopRequested)
  assert.equal(
    taskStopRequested({
      lease: item.lease,
      roomActive: item.roomActive,
      reopenRequired: item.reopenRequired,
    }),
    item.expect,
    "stopRequested " + item.note,
  );
for (const item of fixture.lease.phases)
  assert.equal(
    leasePhase(item.lease, item.nowMs, item.roomActive),
    item.expect,
    "phase " + JSON.stringify(item),
  );
for (const item of fixture.lease.dispatchKeys)
  assert.equal(taskDispatchKey(item.task), item.expect);
assert.equal(
  leasePhase(
    {
      state: "active",
      leaseUntilMs: 2000,
      stopRequestedAtMs: null,
      endedAtMs: null,
    },
    2000,
    true,
  ),
  "expired",
);
console.log("租约纯函数与边界通过");

for (const [code, status] of Object.entries(fixture.codes))
  assert.equal(taskDispatchStatus(code), status, code);
assert.equal(taskDispatchStatus("unheard_code"), 409);
assert.equal(taskDispatchStatus("ok"), 200);
assert.notEqual(taskDispatchStatus("invalid_transition"), 200);
assert.notEqual(taskDispatchStatus("denied"), 409);
for (const reason of fixture.blockedReasons)
  assert(
    (roomTaskBlockedReasons as readonly string[]).includes(reason),
    "缺少 blocked 原因 " + reason,
  );
for (const state of fixture.leaseStates)
  assert((roomTaskLeaseStates as readonly string[]).includes(state));
for (const reason of fixture.stopReasons)
  assert((roomTaskLeaseStopReasons as readonly string[]).includes(reason));
for (const code of [
  "lease_expired",
  "lease_held",
  "agent_busy",
  "limit_reached",
  "device_mismatch",
])
  assert((roomTaskCodes as readonly string[]).includes(code), code);

const schemas: Record<string, any> = {
  todo: taskTodoQuery,
  claim: taskClaim,
  heartbeat: taskHeartbeat,
  submit: taskSubmit,
  release: taskRelease,
};
for (const [name, schema] of Object.entries(schemas)) {
  const group = fixture.schemas[name];
  assert(group.valid.length >= 1, name + " 缺少正例");
  assert(group.invalid.length >= 3, name + " 负控不足");
  for (const item of group.valid)
    assert(
      schema.safeParse(item).success,
      name + " 正例被拒: " + JSON.stringify(item),
    );
  // 负控：每个有效样例加上未知键都必须被严格 schema 拒绝。
  for (const item of group.valid)
    assert.equal(
      schema.safeParse({ ...item, unknownKey: 1 }).success,
      false,
      name + " 必须拒绝未知键",
    );
  for (const item of group.invalid)
    assert.equal(
      schema.safeParse(item.payload).success,
      false,
      name + " 反例被接受: " + item.note,
    );
  // 示例请求本身同时是 schema 正例。
  const example = fixture.examples[name];
  assert(schema.safeParse(example.request).success, name + " 示例请求非法");
}
// 负控：缺协商字面量与未知 op 必须被拒。
assert.equal(
  taskClaim.safeParse({
    ...fixture.examples.claim.request,
    agentsV2: undefined,
  }).success,
  false,
);
assert.equal(
  schemas.todo.safeParse({ ...fixture.examples.todo.request, op: "task_x" })
    .success,
  false,
);
console.log("信封正反样例与状态码通过");

// ---------- 隔离 PostgreSQL 场景 ----------
const pg = await cluster("test-dispatch-" + randomUUID());
const tenant = "fixture";
const tenantKey = "sample";
const origin = "http://127.0.0.1";
const db = new Store(await pg.database("wb_room_dispatch"), tenant);
const sweepers: { stop(): Promise<void> }[] = [];
const realFetch = globalThis.fetch;
let fetchCalls = 0;
let app: Awaited<ReturnType<typeof application>> | undefined;
try {
  await db.migrate();
  await db.migrate();
  const sql = async (query: string, ...args: unknown[]) =>
    (await db.pool.query(query, args)).rows as any[];
  const one = async (query: string, ...args: unknown[]) =>
    (await sql(query, ...args))[0];

  // 空库迁移：表、列、约束与索引齐备。
  const leaseTable = await one(
    "SELECT to_regclass('public.room_task_lease') IS NOT NULL AS ok",
  );
  assert.equal(leaseTable.ok, true, "空库迁移须建 room_task_lease");
  const leaseCols = await sql(
    "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='room_task_lease' ORDER BY column_name",
  );
  assert.deepEqual(
    leaseCols.map((row: { column_name: string }) => row.column_name),
    [
      "agent_id",
      "attempt_id",
      "attempt_no",
      "created_at",
      "device_id",
      "end_reason",
      "ended_at",
      "heartbeat_at",
      "lease_until",
      "room",
      "state",
      "stop_reason",
      "stop_requested_at",
      "task",
      "tenant",
      "uid",
    ],
    "room_task_lease 列集合",
  );
  const indexNames = async () =>
    (
      await sql(
        "SELECT indexname FROM pg_indexes WHERE schemaname='public' AND tablename='room_task_lease' ORDER BY indexname",
      )
    ).map((row: { indexname: string }) => row.indexname);
  for (const expected of [
    "room_task_lease_agent_active",
    "room_task_lease_attempt",
    "room_task_lease_due",
    "room_task_lease_room_active",
    "room_task_lease_task_active",
    "room_task_lease_uid_active",
  ])
    assert((await indexNames()).includes(expected), "缺少索引 " + expected);

  // 模拟 28f150e0 (T03) 旧库：去掉 T04 对象并恢复旧值集约束（甚至改名），
  // 重跑两次迁移必须按定义定位并重建，保留配对约束且允许值已扩展。
  await sql("DROP TABLE IF EXISTS room_task_lease CASCADE");
  await sql(
    "ALTER TABLE room_task DROP CONSTRAINT IF EXISTS room_task_blocked_reason_values",
  );
  await sql(
    "ALTER TABLE room_task ADD CONSTRAINT room_task_legacy_t04_check CHECK (blocked_reason IS NULL OR blocked_reason IN ('dependency','revoked','artifact_changed','permission_changed'))",
  );
  await sql(
    "ALTER TABLE room_task_action DROP CONSTRAINT IF EXISTS room_task_action_reason_values",
  );
  await sql(
    "ALTER TABLE room_task_action ADD CONSTRAINT room_task_legacy_action_t04_check CHECK (reason IS NULL OR reason IN ('dependency','revoked','artifact_changed','permission_changed'))",
  );
  await db.migrate();
  await db.migrate();
  assert.equal(
    (
      await one(
        "SELECT to_regclass('public.room_task_lease') IS NOT NULL AS ok",
      )
    ).ok,
    true,
    "旧库重跑迁移须重建 room_task_lease",
  );
  const defs = await sql(
    `SELECT c.conname, pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       WHERE c.conrelid IN ('room_task'::regclass,'room_task_action'::regclass) AND c.contype='c'
       ORDER BY c.conname`,
  );
  const allDefs = defs.map((row: { def: string }) => row.def).join("\n");
  for (const token of [
    "'lease_expired'",
    "'device_disconnected'",
    "'stopped'",
    "'artifact_changed'",
  ])
    assert(allDefs.includes(token), "迁移后约束缺少允许值 " + token);
  assert(
    !defs.some(
      (row: { conname: string }) =>
        row.conname === "room_task_legacy_t04_check" ||
        row.conname === "room_task_legacy_action_t04_check",
    ),
    "旧约束须按定义定位并替换",
  );
  assert.equal(
    (
      await sql(
        "SELECT count(*)::int AS c FROM pg_constraint WHERE conname='room_task_blocked_reason_values'",
      )
    )[0].c,
    1,
    "重复迁移不得叠加命名约束",
  );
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
  for (const expected of [
    "room_task_lease_agent_active",
    "room_task_lease_attempt",
    "room_task_lease_due",
    "room_task_lease_room_active",
    "room_task_lease_task_active",
    "room_task_lease_uid_active",
  ])
    assert(
      (await indexNames()).includes(expected),
      "旧库迁移缺少索引 " + expected,
    );
  console.log("迁移空库、旧库与重复执行幂等通过");

  const state = demoState();
  state.policies.system.lastSync = Date.now();
  await db.init(state);
  process.env.WB_ROOM_ENABLED = "true";
  process.env.WB_ROOM_COLLAB_V1 = "true";
  delete process.env.WB_ROOM_AGENTS_V2;
  delete process.env.WB_ROOM_ARTIFACT_DOMAINS;
  delete process.env.WB_DUET_DISABLED;

  // 开关与启动接线：sweeper 只受 WB_ROOM_ENABLED（且非 WB_DUET_DISABLED）控制。
  assert.equal(roomTasksEnabled({}), false);
  assert.equal(roomTasksEnabled({ WB_ROOM_ENABLED: "true" }), true);
  assert.equal(
    roomTasksEnabled({ WB_ROOM_ENABLED: "true", WB_DUET_DISABLED: "true" }),
    false,
  );
  assert.equal(
    roomTasksEnabled({
      WB_ROOM_ENABLED: "true",
      WB_ROOM_COLLAB_V1: "false",
    }),
    true,
    "任务开关关闭也不得停掉 sweeper",
  );
  const stopOff = startRoomTasks(db, {});
  assert.equal(typeof stopOff, "function");
  await stopOff();
  const stopOn = startRoomTasks(db, {
    WB_ROOM_ENABLED: "true",
    WB_DUET_DISABLED: "false",
  });
  assert.equal(typeof stopOn, "function");
  await stopOn();

  const queue = new RoomQueue(db, tenantKey);
  const roster = ["dev", "qa", "ops", "lead", "analyst", "new"];
  app = await application({
    db,
    origin,
    demo: true,
    roomSource: { tenantKey, listMembers: async () => roster },
  });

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
    app!.inject({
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
  async function login(uid: string) {
    await freshDirectory();
    const res = await app!.inject({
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
    } as Record<string, string>;
  }
  const devH = await login("dev");
  const qaH = await login("qa");
  const opsH = await login("ops");
  const leadH = await login("lead");
  const H: Record<string, Record<string, string>> = {
    dev: devH,
    qa: qaH,
    ops: opsH,
    lead: leadH,
  };
  async function send(text: string, senderId: string, chat: string) {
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
        { tenant, uid: senderId, epoch: 1 } as any,
        { tenantKey, chatId: chat, uids: roster } as any,
      ),
    );
  }
  async function manage(
    roomId: string,
    payload: object,
    headers: Record<string, string>,
    status = 200,
  ) {
    const res = await call(
      "POST",
      "/rooms/" + roomId + "/members",
      headers,
      payload,
    );
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  type Device = { id: string; token: string; uid: string };
  async function device(uid: string): Promise<Device> {
    const token = "xd_" + randomBytes(32).toString("base64url");
    const id = randomBytes(16).toString("hex");
    await sql(
      "INSERT INTO duet_device(tenant,id,token_hash,pub,uid,epoch,expires) VALUES($1,$2,$3,'fake',$4,1,now()+interval '30 days')",
      tenant,
      id,
      hash(token),
      uid,
    );
    return { id, token, uid };
  }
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
  async function expectProblem(
    d: Device,
    payload: object,
    status: number,
    code: string,
    messagePart?: string,
  ) {
    await freshDirectory();
    const res = await raw(
      "POST",
      "/duet/rpc",
      { host: "127.0.0.1", authorization: "Bearer " + d.token },
      payload,
    );
    assert.equal(res.statusCode, status, res.body);
    const body = res.json();
    assert.equal(body.error, code, res.body);
    if (messagePart !== undefined)
      assert(
        String(body.message).includes(messagePart),
        "message " + JSON.stringify(body.message) + " 缺少 " + messagePart,
      );
    return body;
  }
  async function openRoom(chat: string, members: string[], observer?: string) {
    const opened = await send("开房", "dev", chat);
    const roomId = opened.roomId as string;
    assert(roomId, "开房失败 " + JSON.stringify(opened));
    for (const uid of members) {
      if (uid === "qa") {
        const joined = await send("加入", "qa", chat);
        assert.equal(joined.code, "joined");
      } else {
        await manage(roomId, { action: "invite", uid, role: "member" }, devH);
        await manage(roomId, { action: "accept" }, H[uid]);
      }
    }
    if (observer) {
      await manage(
        roomId,
        { action: "invite", uid: observer, role: "observer" },
        devH,
      );
      await manage(roomId, { action: "accept" }, H[observer]);
    }
    return roomId;
  }
  async function roomInfo(roomId: string) {
    const topicId = (
      await one(
        "SELECT id::text AS id FROM room_topic WHERE tenant=$1 AND room=$2 ORDER BY created_at NULLS LAST, id LIMIT 1",
        tenant,
        roomId,
      )
    ).id as string;
    await sql(
      "UPDATE room_outbox SET state='delivered',needs_check=false WHERE tenant=$1 AND room=$2",
      tenant,
      roomId,
    );
    const row = await one(
      `SELECT e.seq FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq
         WHERE e.tenant=$1 AND e.room=$2 AND coalesce(o.state,'delivered')='delivered' ORDER BY e.seq LIMIT 1`,
      tenant,
      roomId,
    );
    assert(row, "房间缺少已投递公开事件");
    return { topicId, sourceSeq: Number(row.seq) };
  }
  async function bind(roomId: string, d: Device, alias: string) {
    const res = await rpc(d, {
      op: "room_agent_bind",
      roomId,
      agentsV2: true,
      consent: true,
      mode: "review",
      alias,
      roleText: "虚构执行者",
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.agentsV2, true);
    return res.agentId as string;
  }
  const tasksPath = (roomId: string) => "/rooms/" + roomId + "/tasks";
  let seqNo = 0;
  const nextId = (prefix: string) =>
    `${prefix}-${++seqNo}-${randomBytes(2).toString("hex")}`;
  async function createTask(
    roomId: string,
    src: { topicId: string; sourceSeq: number },
    overrides: Record<string, unknown> = {},
  ) {
    const res = await call("POST", tasksPath(roomId), devH, {
      requestId: nextId("tc"),
      expectedVersion: 0,
      topicId: src.topicId,
      sourceSeq: src.sourceSeq,
      title: "虚构任务：核对虚构清单并交付",
      objective: "虚构目标：核对三项虚构内容。",
      acceptance: "虚构验收：逐项注明来源。",
      ownerUid: "dev",
      reviewerUid: "ops",
      ...overrides,
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.code, "ok", res.body);
    return body;
  }
  async function taskAct(
    roomId: string,
    taskId: string,
    headers: Record<string, string>,
    payload: Record<string, unknown>,
    status = 200,
  ) {
    const res = await call(
      "POST",
      tasksPath(roomId) + "/" + taskId + "/actions",
      headers,
      { requestId: nextId("ta"), ...payload },
    );
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  async function accepted(
    roomId: string,
    src: { topicId: string; sourceSeq: number },
    overrides: Record<string, unknown> = {},
  ) {
    const created = await createTask(roomId, src, overrides);
    const ownerUid = (overrides.ownerUid as string) ?? "dev";
    const res = await taskAct(roomId, created.taskId, H[ownerUid], {
      action: "accept",
      expectedVersion: created.task.version,
    });
    assert.equal(res.task.state, "accepted", JSON.stringify(res));
    return { taskId: created.taskId as string, view: res.task };
  }

  // 假时钟（纯内存，不 sleep、不依赖墙钟）与数据库事务包装。
  const base = Date.now() + 10 * 60 * 1000;
  const clock = {
    now: base,
    advance(ms: number) {
      this.now += ms;
    },
  };
  const txRun = async <T>(
    action: (tx: PoolClient) => Promise<T>,
  ): Promise<T> => {
    await freshDirectory();
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const out = await action(client);
      await client.query("COMMIT");
      return out;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  };
  async function expectSqlError(
    query: string,
    args: unknown[],
    pattern: RegExp,
  ) {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      let failed: any;
      try {
        await client.query(query, args);
      } catch (error) {
        failed = error;
      }
      await client.query("ROLLBACK");
      assert(failed, "必须被数据库约束拒绝: " + query);
      assert(
        pattern.test(String(failed.message)),
        "错误信息不符: " + String(failed.message),
      );
    } finally {
      client.release();
    }
  }
  async function callerIn(roomId: string, d: Device): Promise<TaskCaller> {
    const row = await one(
      "SELECT epoch FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3",
      tenant,
      roomId,
      d.uid,
    );
    assert(row, "成员不存在 " + d.uid + " in " + roomId);
    return { uid: d.uid, epoch: Number(row.epoch), deviceId: d.id };
  }
  const todoBody = (roomId: string): TaskTodoQuery => ({
    op: "task_todo",
    roomId,
    agentsV2: true,
    collabV1: true,
  });
  const claimBody = (
    roomId: string,
    taskId: string,
    expectedVersion: number,
    requestId = nextId("claim"),
  ): TaskClaim => ({
    op: "task_claim",
    roomId,
    agentsV2: true,
    collabV1: true,
    taskId,
    requestId,
    expectedVersion,
  });
  const heartbeatBody = (
    roomId: string,
    taskId: string,
    attemptId: string,
    expectedVersion: number,
    requestId = nextId("hb"),
  ): TaskHeartbeat => ({
    op: "task_heartbeat",
    roomId,
    agentsV2: true,
    collabV1: true,
    taskId,
    attemptId,
    requestId,
    expectedVersion,
  });
  const submitBody = (
    roomId: string,
    taskId: string,
    attemptId: string,
    expectedVersion: number,
    overrides: Partial<TaskSubmit> = {},
  ): TaskSubmit => ({
    op: "task_submit",
    roomId,
    agentsV2: true,
    collabV1: true,
    taskId,
    attemptId,
    requestId: nextId("submit"),
    expectedVersion,
    kind: "text",
    ref: "虚构交付说明：三项虚构核对完成",
    summary: "虚构摘要：交付虚构清单与核对结果",
    verify: "虚构验证：隔离环境重跑虚构核对脚本",
    limits: "虚构限制：只适用于虚构样例，不外推到真实数据",
    ...overrides,
  });
  const releaseBody = (
    roomId: string,
    taskId: string,
    attemptId: string,
    expectedVersion: number,
    reason: TaskRelease["reason"],
    requestId = nextId("rel"),
  ): TaskRelease => ({
    op: "task_release",
    roomId,
    agentsV2: true,
    collabV1: true,
    taskId,
    attemptId,
    requestId,
    expectedVersion,
    reason,
  });
  const claimAt = async (
    roomId: string,
    d: Device,
    request: TaskClaim,
    now = clock.now,
  ) => {
    const caller = await callerIn(roomId, d);
    return txRun((tx) =>
      claimTx(tx, tenant, roomId, caller, request, roster, now),
    );
  };
  const heartbeatAt = async (
    roomId: string,
    d: Device,
    request: TaskHeartbeat,
    now = clock.now,
  ) => {
    const caller = await callerIn(roomId, d);
    return txRun((tx) =>
      heartbeatTx(tx, tenant, roomId, caller, request, roster, now),
    );
  };
  const submitAt = async (
    roomId: string,
    d: Device,
    request: TaskSubmit,
    now = clock.now,
  ) => {
    const caller = await callerIn(roomId, d);
    return txRun((tx) =>
      submitTx(tx, tenant, roomId, caller, request, roster, now),
    );
  };
  const releaseAt = async (
    roomId: string,
    d: Device,
    request: TaskRelease,
    now = clock.now,
  ) => {
    const caller = await callerIn(roomId, d);
    return txRun((tx) =>
      releaseTx(tx, tenant, roomId, caller, request, roster, now),
    );
  };
  const todoAt = async (roomId: string, d: Device, now = clock.now) => {
    const caller = await callerIn(roomId, d);
    return txRun((tx) => todoTx(tx, tenant, roomId, caller, roster, now));
  };
  const sweepAt = async (roomId: string, now = clock.now) =>
    txRun((tx) => sweepDispatchTx(tx, tenant, roomId, now));
  function ok(
    result: RoomTaskDispatchResult | undefined | null,
    code = "ok",
  ): RoomTaskDispatchResult {
    assert(result, "缺少返回结果");
    assert.equal(result.code, code, JSON.stringify(result));
    return result;
  }
  function hasKeys(obj: any, keys: string[], label: string) {
    for (const key of keys)
      assert(
        obj !== null &&
          typeof obj === "object" &&
          Object.prototype.hasOwnProperty.call(obj, key),
        label + " 缺少字段 " + key,
      );
  }
  const quietTables = [
    "room_event",
    "room_outbox",
    "room_job",
    "room_request",
    "room_request_turn",
  ];
  async function snapshot(roomId: string) {
    const counts: Record<string, number> = {};
    for (const table of [
      "room_task",
      "room_task_action",
      "room_task_request",
      "room_task_lease",
      "room_event",
      "room_outbox",
      "room_job",
      "room_request",
      "room_request_turn",
    ])
      counts[table] = Number(
        (
          await one(
            `SELECT count(*)::int AS c FROM ${table} WHERE tenant=$1 AND room=$2`,
            tenant,
            roomId,
          )
        ).c,
      );
    const room = await one(
      "SELECT revision,next_seq,state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
      tenant,
      roomId,
    );
    return {
      counts,
      revision: Number(room.revision),
      next_seq: Number(room.next_seq),
      state: room.state,
      reopen_required: room.reopen_required,
    };
  }
  function assertQuiet(
    before: Awaited<ReturnType<typeof snapshot>>,
    after: Awaited<ReturnType<typeof snapshot>>,
    label: string,
  ) {
    for (const table of quietTables)
      assert.equal(
        after.counts[table],
        before.counts[table],
        label + " 意外写入 " + table,
      );
    assert.equal(after.revision, before.revision, label + " 改了 revision");
    assert.equal(after.next_seq, before.next_seq, label + " 改了 next_seq");
  }
  async function leaseRow(roomId: string, attemptId: string) {
    return one(
      `SELECT state,lease_until,heartbeat_at,stop_requested_at,stop_reason,ended_at,end_reason,
              floor(extract(epoch FROM lease_until)*1000)::float8 AS lease_until_ms,
              floor(extract(epoch FROM ended_at)*1000)::float8 AS ended_at_ms,
              floor(extract(epoch FROM stop_requested_at)*1000)::float8 AS stop_requested_ms,
              attempt_no,uid,device_id,agent_id::text AS agent_id
       FROM room_task_lease WHERE tenant=$1 AND room=$2 AND attempt_id=$3`,
      tenant,
      roomId,
      attemptId,
    );
  }
  async function leasesOfTask(roomId: string, taskId: string) {
    return sql(
      "SELECT state,end_reason,attempt_no,attempt_id::text AS attempt_id,device_id FROM room_task_lease WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY attempt_no",
      tenant,
      roomId,
      taskId,
    );
  }
  async function actionRows(roomId: string, taskId: string) {
    return sql(
      "SELECT version,action,actor_uid,from_state,to_state,reason,attempt_no,attempt_id::text AS attempt_id,artifact_id::text AS artifact_id,artifact_version FROM room_task_action WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
      tenant,
      roomId,
      taskId,
    );
  }

  // 设备（同一 uid 可有多个设备）。
  const dDev = await device("dev");
  const dDev2 = await device("dev");
  const dOps = await device("ops");
  const dQa = await device("qa");
  const dLead = await device("lead");
  const dNew = await device("new");
  const dBad = await device("dev");
  await sql("UPDATE duet_device SET revoked=true WHERE id=$1", dBad.id);

  const cDev: TaskCaller = { uid: "dev", epoch: 1, deviceId: dDev.id };
  assert(cDev.epoch === 1);

  // fetch 不可用 + 计数：全流程不得外呼（含飞书/模型等经由 fetch 的路径）。
  globalThis.fetch = ((..._args: Parameters<typeof fetch>) => {
    fetchCalls += 1;
    throw new Error("fetch forbidden in task dispatch flow");
  }) as typeof fetch;

  // ===== R1：假时钟并行、串行、并发上限、边界过期与幂等 =====
  const R1 = await openRoom("g1", ["qa", "ops"], "lead");
  const src1 = await roomInfo(R1);
  const C1 = await bind(R1, dDev, "C");
  const E1 = await bind(R1, dOps, "E");
  const F1 = await bind(R1, dOps, "F");
  const t1 = await accepted(R1, src1, { agentId: C1 });
  const t2 = await accepted(R1, src1, {
    ownerUid: "ops",
    reviewerUid: "dev",
    agentId: E1,
  });
  const t3 = await accepted(R1, src1, { agentId: C1 });
  const t4 = await accepted(R1, src1, {
    ownerUid: "ops",
    reviewerUid: "qa",
    agentId: F1,
  });
  const t5 = await accepted(R1, src1, {});

  // task_todo：纯读、零写入、无授权只展示 claimable:false。
  const beforeTodo = await snapshot(R1);
  const todoDev = await rpc(dDev, todoBody(R1));
  hasKeys(todoDev, fixture.examples.todo.responseKeys, "todo 响应");
  assert.equal(todoDev.roomId, R1);
  assert.deepEqual(
    todoDev.todos.map((item: any) => item.task.taskId).sort(),
    [t1.taskId, t3.taskId, t5.taskId].sort(),
  );
  for (const item of todoDev.todos) {
    hasKeys(item, fixture.examples.todo.itemKeys, "todo 条目");
    assert.equal(item.claimable, true, JSON.stringify(item));
    assert.equal(item.reason, undefined);
  }
  const todoDev2 = await rpc(dDev2, todoBody(R1));
  assert.equal(todoDev2.todos.length, 3);
  for (const item of todoDev2.todos) {
    if (item.task.taskId === t5.taskId) {
      assert.equal(item.claimable, true);
      assert.equal(item.reason, undefined);
    } else {
      assert.equal(item.claimable, false, "未绑定设备只展示");
      assert.equal(item.reason, "denied");
    }
  }
  // 直接 db 层 todo 也零写入。
  await txRun((tx) => todoTx(tx, tenant, R1, cDev, roster, clock.now));
  assert.deepEqual(await snapshot(R1), beforeTodo, "task_todo 必须纯读零写入");
  console.log("task_todo 纯读与只展示通过");

  // task_offers 白名单逐字节不变（纯读、同输入同字节、无租约字段）。
  const beforeOffers = await snapshot(R1);
  const offers1 = await rpc(dDev, {
    op: "task_offers",
    roomId: R1,
    agentsV2: true,
    collabV1: true,
  });
  const offers2 = await rpc(dDev, {
    op: "task_offers",
    roomId: R1,
    agentsV2: true,
    collabV1: true,
  });
  assert.equal(JSON.stringify(offers1), JSON.stringify(offers2));
  assert.deepEqual(Object.keys(offers1), ["roomId", "offers"]);
  assert.equal(offers1.offers.length, 3);
  for (const offer of offers1.offers) {
    for (const key of fixture.offersForbiddenKeys) {
      assert(!(key in offer), "task_offers 不得出现 " + key);
      for (const event of offer.events)
        assert(!(key in event), "task_offers 事件不得出现 " + key);
    }
  }
  assert.equal(JSON.stringify(offers1).includes("lease"), false);
  assert.deepEqual(
    await snapshot(R1),
    beforeOffers,
    "task_offers 必须纯读零写入",
  );
  console.log("task_offers 白名单与纯读通过");

  // 门控/鉴权/成员边界（在 R1/T1 未领取前）。
  await expectProblem(dBad, todoBody(R1), 401, "unavailable", "设备未授权");
  await expectProblem(dNew, todoBody(R1), 404, "unavailable");
  await expectProblem(dLead, todoBody(R1), 403, "forbidden");
  await expectProblem(
    dDev,
    { ...todoBody(R1), collabV1: undefined },
    400,
    "unavailable",
  );
  await expectProblem(dDev, { ...todoBody(R1), extra: 1 }, 400, "unavailable");
  const beforeGate = await snapshot(R1);
  const off = async (key: string, value: string | undefined) => {
    const env = process.env as Record<string, string | undefined>;
    const old = env[key];
    if (value === undefined) delete env[key];
    else env[key] = value;
    return () => {
      if (old === undefined) delete env[key];
      else env[key] = old;
    };
  };
  {
    const restore = await off("WB_ROOM_COLLAB_V1", "false");
    try {
      await expectProblem(dDev, todoBody(R1), 400, "unavailable", "协议不匹配");
      await expectProblem(
        dDev,
        {
          op: "task_offers",
          roomId: R1,
          agentsV2: true,
          collabV1: true,
        },
        400,
        "unavailable",
        "协议不匹配",
      );
    } finally {
      restore();
    }
  }
  {
    const restore = await off("WB_ROOM_ENABLED", "false");
    try {
      // WB_ROOM_ENABLED 关闭由 duet.ts 既有门先拦截（沿用 room_* 的 404）。
      await expectProblem(
        dDev,
        claimBody(R1, t5.taskId, 2),
        404,
        "unavailable",
      );
    } finally {
      restore();
    }
  }
  {
    const restore = await off("WB_ROOM_AGENTS_V2", "false");
    try {
      await expectProblem(
        dDev,
        claimBody(R1, t5.taskId, 2),
        400,
        "unavailable",
        "协议不匹配",
      );
    } finally {
      restore();
    }
  }
  {
    await freshDirectory();
    const res = await raw(
      "POST",
      "/duet/rpc",
      { host: "127.0.0.1", authorization: "Bearer " + dDev.token },
      { op: "task_bogus", roomId: R1, agentsV2: true, collabV1: true },
    );
    assert.equal(res.statusCode, 400, res.body);
  }
  assert.deepEqual(await snapshot(R1), beforeGate, "门控拒绝必须零写入");
  console.log("门控与鉴权（400/401/403/404）通过");

  // 假时钟并行主路径 a：两部设备各自领取并续租。
  clock.now = base;
  const beforeClaim1 = await snapshot(R1);
  const t1c = ok(
    await claimAt(R1, dDev, claimBody(R1, t1.taskId, t1.view.version)),
  );
  hasKeys(t1c, fixture.examples.claim.responseKeys, "claim 响应");
  assert.equal(t1c.attemptNo, 1);
  assert.equal(t1c.leaseUntil, base + 120000);
  assert.deepEqual(t1c.inputs, []);
  assert.equal((t1c.task as any).state, "running");
  assert.equal((t1c.task as any).attemptId, t1c.attemptId);
  assert.equal((t1c.task as any).version, t1.view.version + 1);
  const afterClaim1 = await snapshot(R1);
  assertQuiet(beforeClaim1, afterClaim1, "claim");
  assert.equal(
    afterClaim1.counts.room_task_action,
    beforeClaim1.counts.room_task_action + 1,
  );
  assert.equal(
    afterClaim1.counts.room_task_lease,
    beforeClaim1.counts.room_task_lease + 1,
  );
  assert.equal(
    afterClaim1.counts.room_task_request,
    beforeClaim1.counts.room_task_request + 1,
  );
  const t1Actions = await actionRows(R1, t1.taskId);
  assert.deepEqual(
    t1Actions.map((row: any) => [
      row.action,
      row.actor_uid,
      row.from_state,
      row.to_state,
    ]),
    [
      ["create", "dev", null, "proposed"],
      ["accept", "dev", "proposed", "accepted"],
      ["start", "dev", "accepted", "running"],
    ],
  );
  assert.equal(t1Actions[2].attempt_id, t1c.attemptId);
  assert.equal(t1Actions[2].attempt_no, 1);

  // 同房另一设备（不同 Agent）同时领取：互不阻塞。
  const t2c = ok(
    await claimAt(R1, dOps, claimBody(R1, t2.taskId, t2.view.version)),
  );
  assert.equal(t2c.leaseUntil, base + 120000);
  assert.notEqual(t2c.attemptId, t1c.attemptId);
  // 同 Agent 第二任务：agent_busy，零副作用。
  const beforeBusy = await snapshot(R1);
  const t3busy = ok(
    await claimAt(R1, dDev, claimBody(R1, t3.taskId, t3.view.version)),
    "agent_busy",
  );
  assert.equal(t3busy.replayed, undefined);
  assert.deepEqual(await snapshot(R1), beforeBusy, "agent_busy 必须零写入");
  // 第 3 路（第三个不同 Agent）成功；第 4 路 limit_reached。
  const t4c = ok(
    await claimAt(R1, dOps, claimBody(R1, t4.taskId, t4.view.version)),
  );
  const beforeLimit = await snapshot(R1);
  ok(
    await claimAt(R1, dDev, claimBody(R1, t5.taskId, t5.view.version)),
    "limit_reached",
  );
  assert.deepEqual(await snapshot(R1), beforeLimit, "limit_reached 必须零写入");
  // task_offers 在领取后仍无租约字段，且纯读逐字节可重复。
  const offersAfterClaim = await rpc(dDev, {
    op: "task_offers",
    roomId: R1,
    agentsV2: true,
    collabV1: true,
  });
  const offerT1 = offersAfterClaim.offers.find(
    (offer: any) => offer.taskId === t1.taskId,
  );
  assert.equal(offerT1.state, "running");
  assert.equal(offerT1.attemptId, t1c.attemptId);
  for (const key of fixture.offersForbiddenKeys)
    assert(!(key in offerT1), "task_offers 领取后不得出现 " + key);
  // todo：running 不在待办；agent_busy / limit_reached 的 accepted 任务给出原因。
  const todoAfterClaim = await rpc(dDev, todoBody(R1));
  const byId = new Map(
    todoAfterClaim.todos.map((item: any) => [item.task.taskId, item]),
  );
  assert.equal(byId.has(t1.taskId), false, "running 不出现在待办");
  assert.equal((byId.get(t3.taskId) as any).claimable, false);
  assert.equal((byId.get(t3.taskId) as any).reason, "agent_busy");
  assert.equal((byId.get(t5.taskId) as any).claimable, false);
  assert.equal((byId.get(t5.taskId) as any).reason, "limit_reached");
  assert.equal((await rpc(dOps, todoBody(R1))).todos.length, 0);

  // 30s 心跳各自续租（lease_until = now+120s）；心跳幂等重放不二次续租。
  clock.now = base + 30000;
  const hb1Request = heartbeatBody(
    R1,
    t1.taskId,
    t1c.attemptId as string,
    t1c.task!.version,
    "hb-replay-1",
  );
  const beforeHb = await snapshot(R1);
  const hb1 = ok(await heartbeatAt(R1, dDev, hb1Request));
  hasKeys(hb1, fixture.examples.heartbeat.responseKeys, "heartbeat 响应");
  assert.equal(hb1.stopRequested, false);
  assert.equal(hb1.leaseUntil, base + 150000);
  assert.equal(hb1.task!.version, t1c.task!.version, "心跳不改任务版本");
  assertQuiet(beforeHb, await snapshot(R1), "heartbeat");
  const hb1Row = await leaseRow(R1, t1c.attemptId as string);
  assert.equal(hb1Row.lease_until_ms, base + 150000);
  // 同 requestId 同载荷：即使时间前进也重放原结果，不延长租约。
  clock.now = base + 40000;
  const hb1Replay = ok(await heartbeatAt(R1, dDev, hb1Request), "replayed");
  assert.equal(hb1Replay.replayed, true);
  assert.equal(hb1Replay.leaseUntil, base + 150000);
  assert.equal(
    (await leaseRow(R1, t1c.attemptId as string)).lease_until_ms,
    base + 150000,
    "重放不得二次续租",
  );
  // 同 requestId 异载荷 → conflict。
  ok(
    await heartbeatAt(R1, dDev, {
      ...hb1Request,
      expectedVersion: hb1Request.expectedVersion + 1,
    }),
    "conflict",
  );
  clock.now = base + 30000;
  const hb2 = ok(
    await heartbeatAt(
      R1,
      dOps,
      heartbeatBody(R1, t2.taskId, t2c.attemptId as string, t2c.task!.version),
    ),
  );
  assert.equal(hb2.leaseUntil, base + 150000);
  console.log("两部设备并行、30s 续租、同 Agent busy 与同房 3 路上限通过");

  // 边界 lease_until==now：T4 未续租，到点即过期；扫描幂等、不自动改派。
  clock.now = base + 120000;
  const t4LeaseBefore = await leaseRow(R1, t4c.attemptId as string);
  assert.equal(t4LeaseBefore.lease_until_ms, base + 120000);
  const t4VersionBefore = Number(
    (
      await one(
        "SELECT version FROM room_task WHERE tenant=$1 AND id=$2",
        tenant,
        t4.taskId,
      )
    ).version,
  );
  // 迟到心跳（旧版本）：请求内惰性扫描先过期并 block，版本已推进 → stale_revision。
  ok(
    await heartbeatAt(
      R1,
      dOps,
      heartbeatBody(
        R1,
        t4.taskId,
        t4c.attemptId as string,
        t4VersionBefore,
        "t4-late-old",
      ),
    ),
    "stale_revision",
  );
  const t4After = await one(
    "SELECT state,blocked_reason,attempt_no,owner_uid,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    t4.taskId,
  );
  assert.equal(t4After.state, "blocked");
  assert.equal(t4After.blocked_reason, "lease_expired");
  assert.equal(Number(t4After.attempt_no), 1, "不自动改派/不新建 attempt");
  assert.equal(t4After.owner_uid, "ops", "owner 不因过期变更");
  const t4Lease = await leaseRow(R1, t4c.attemptId as string);
  assert.equal(t4Lease.state, "expired");
  assert.equal(t4Lease.end_reason, "lease_expired");
  assert.equal(t4Lease.ended_at_ms, base + 120000);
  assert.equal(t4Lease.lease_until_ms, base + 120000, "过期不续租");
  // 刷新版本后迟到心跳 → lease_expired，不续租。
  ok(
    await heartbeatAt(
      R1,
      dOps,
      heartbeatBody(
        R1,
        t4.taskId,
        t4c.attemptId as string,
        Number(t4After.version),
        "t4-late",
      ),
    ),
    "lease_expired",
  );
  assert.equal(
    (await leaseRow(R1, t4c.attemptId as string)).lease_until_ms,
    base + 120000,
  );
  // 重复扫描幂等：不产生第二行 block 动作，版本不再变化。
  await sweepAt(R1);
  await sweepAt(R1);
  const t4Actions = await actionRows(R1, t4.taskId);
  assert.equal(
    t4Actions.filter((row: any) => row.action === "block").length,
    1,
    "过期只能写一行系统 block",
  );
  assert.equal(t4Actions.at(-1).actor_uid, "system");
  assert.equal(t4Actions.at(-1).reason, "lease_expired");
  assert.equal(
    Number(
      (
        await one(
          "SELECT version FROM room_task WHERE tenant=$1 AND id=$2",
          tenant,
          t4.taskId,
        )
      ).version,
    ),
    Number(t4After.version),
    "重复扫描不得推进版本",
  );
  assert.deepEqual(
    (await leasesOfTask(R1, t4.taskId)).map((row: any) => row.state),
    ["expired"],
  );
  // 此时 T1/T2 仍 active（续租到 base+150000）。
  assert.equal((await leaseRow(R1, t1c.attemptId as string)).state, "active");
  assert.equal((await leaseRow(R1, t2c.attemptId as string)).state, "active");

  // base+150001：T1/T2 越过续租后的到期点；迟到心跳/提交/释放全部 lease_expired。
  clock.now = base + 150001;
  ok(
    await heartbeatAt(
      R1,
      dDev,
      heartbeatBody(
        R1,
        t1.taskId,
        t1c.attemptId as string,
        t1c.task!.version,
        "t1-late-old",
      ),
    ),
    "stale_revision",
  );
  const t1After = await one(
    "SELECT state,blocked_reason,attempt_no,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    t1.taskId,
  );
  const t2After = await one(
    "SELECT state,blocked_reason,attempt_no,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    t2.taskId,
  );
  assert.equal(t1After.state, "blocked");
  assert.equal(t1After.blocked_reason, "lease_expired");
  assert.equal(t2After.state, "blocked");
  assert.equal(t2After.blocked_reason, "lease_expired");
  assert.equal(Number(t2After.attempt_no), 1);
  const beforeLate = await snapshot(R1);
  ok(
    await submitAt(
      R1,
      dOps,
      submitBody(
        R1,
        t2.taskId,
        t2c.attemptId as string,
        Number(t2After.version),
      ),
    ),
    "lease_expired",
  );
  ok(
    await releaseAt(
      R1,
      dDev,
      releaseBody(
        R1,
        t1.taskId,
        t1c.attemptId as string,
        Number(t1After.version),
        "stopped",
      ),
    ),
    "lease_expired",
  );
  assert.deepEqual(await snapshot(R1), beforeLate, "迟到拒绝必须零写入");
  assert.equal(
    (await leaseRow(R1, t1c.attemptId as string)).lease_until_ms,
    base + 150000,
    "迟到操作不得续租",
  );
  assert.equal(
    (await leaseRow(R1, t2c.attemptId as string)).lease_until_ms,
    base + 150000,
  );
  assert.equal(
    (
      await sql(
        "SELECT id FROM room_artifact WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        R1,
        t2.taskId,
      )
    ).length,
    0,
    "过期提交不得产出成果",
  );

  // 人工 resume → 新 attempt；旧 attempt 一律拒绝且旧租约保留可追溯。
  const resumeT1 = await taskAct(R1, t1.taskId, devH, {
    action: "resume",
    expectedVersion: Number(t1After.version),
  });
  assert.equal(resumeT1.code, "ok", JSON.stringify(resumeT1));
  assert.equal(resumeT1.task.state, "accepted");
  const t1c2 = ok(
    await claimAt(R1, dDev, claimBody(R1, t1.taskId, resumeT1.task.version)),
  );
  assert.equal(t1c2.attemptNo, 2);
  assert.notEqual(t1c2.attemptId, t1c.attemptId);
  assert.equal(t1c2.leaseUntil, clock.now + 120000);
  const beforeOld = await snapshot(R1);
  ok(
    await heartbeatAt(
      R1,
      dDev,
      heartbeatBody(R1, t1.taskId, t1c.attemptId as string, t1c2.task!.version),
    ),
    "attempt_mismatch",
  );
  ok(
    await submitAt(
      R1,
      dDev,
      submitBody(R1, t1.taskId, t1c.attemptId as string, t1c2.task!.version),
    ),
    "attempt_mismatch",
  );
  ok(
    await releaseAt(
      R1,
      dDev,
      releaseBody(
        R1,
        t1.taskId,
        t1c.attemptId as string,
        t1c2.task!.version,
        "stopped",
      ),
    ),
    "attempt_mismatch",
  );
  assert.deepEqual(await snapshot(R1), beforeOld, "旧 attempt 拒绝零写入");
  // 释放新 attempt（stopped）→ blocked(stopped)，租约 stopped 且有 ended_at。
  const t1rel = ok(
    await releaseAt(
      R1,
      dDev,
      releaseBody(
        R1,
        t1.taskId,
        t1c2.attemptId as string,
        t1c2.task!.version,
        "stopped",
      ),
    ),
  );
  assert.equal(t1rel.task!.state, "blocked");
  assert.equal(t1rel.task!.blockedReason, "stopped");
  const t1relLease = await leaseRow(R1, t1c2.attemptId as string);
  assert.equal(t1relLease.state, "stopped");
  assert.equal(t1relLease.end_reason, "stopped");
  assert(t1relLease.ended_at_ms !== null);
  assert.deepEqual(
    (await leasesOfTask(R1, t1.taskId)).map((row: any) => row.state),
    ["expired", "stopped"],
    "旧租约保留，新租约终止",
  );
  // 释放后心跳旧/新 attempt 均拒绝（终态）。
  ok(
    await heartbeatAt(
      R1,
      dDev,
      heartbeatBody(
        R1,
        t1.taskId,
        t1c2.attemptId as string,
        t1rel.task!.version,
      ),
    ),
    "invalid_transition",
  );
  console.log("边界过期、迟到拒绝、扫描幂等与人工 resume 新 attempt 通过");

  // ===== R2：A→B 接力、依赖固定与 revise 后阻塞/重确认、提交幂等 =====
  const R2 = await openRoom("g2", ["qa", "ops"]);
  const src2 = await roomInfo(R2);
  const C2 = await bind(R2, dDev, "C");
  const E2 = await bind(R2, dOps, "E");
  const p1 = await accepted(R2, src2, { agentId: C2 });
  const p2 = await accepted(R2, src2, {
    ownerUid: "ops",
    reviewerUid: "qa",
    agentId: E2,
    dependsOn: [p1.taskId],
  });
  clock.now = base + 200000;
  // 依赖未验收：task_todo 不出现 P2；claim → dependency_unmet 且不入账。
  assert.equal((await rpc(dOps, todoBody(R2))).todos.length, 0);
  const beforeDep = await snapshot(R2);
  const p2FirstRequest = claimBody(
    R2,
    p2.taskId,
    p2.view.version,
    "p2-retry-1",
  );
  ok(await claimAt(R2, dOps, p2FirstRequest), "dependency_unmet");
  assert.deepEqual(await snapshot(R2), beforeDep, "dependency_unmet 零写入");

  // A 设备领取并提交成果 → reviewer 网页验收 → P2 进入 B 待办。
  const p1c1 = ok(
    await claimAt(R2, dDev, claimBody(R2, p1.taskId, p1.view.version)),
  );
  clock.now = base + 205000;
  const beforeSubmit = await snapshot(R2);
  const p1SubmitRequest = submitBody(
    R2,
    p1.taskId,
    p1c1.attemptId as string,
    p1c1.task!.version,
  );
  const p1s1 = ok(await submitAt(R2, dDev, p1SubmitRequest));
  hasKeys(p1s1, fixture.examples.submit.responseKeys, "submit 响应");
  assert.equal(p1s1.artifactVersion, 1);
  assert.equal(p1s1.task!.state, "submitted");
  assert.equal(p1s1.task!.submittedArtifactId, p1s1.artifactId);
  // submit 写成果、租约 submitted、固定 status 通知并推进 revision/next_seq +1。
  const afterSubmit = await snapshot(R2);
  assert.equal(afterSubmit.revision, beforeSubmit.revision + 1);
  assert.equal(afterSubmit.next_seq, beforeSubmit.next_seq + 1);
  assert.equal(
    afterSubmit.counts.room_event,
    beforeSubmit.counts.room_event + 1,
  );
  assert.equal(
    afterSubmit.counts.room_outbox,
    beforeSubmit.counts.room_outbox + 1,
  );
  assert.equal(afterSubmit.counts.room_job, beforeSubmit.counts.room_job);
  assert.equal(
    afterSubmit.counts.room_request,
    beforeSubmit.counts.room_request,
  );
  const notice = await one(
    "SELECT actor,kind,text,source FROM room_event WHERE tenant=$1 AND room=$2 AND kind='status' ORDER BY seq DESC LIMIT 1",
    tenant,
    R2,
  );
  assert.equal(notice.actor, "system");
  assert.equal(notice.source, "system");
  assert.equal(notice.text, "任务交付已提交（第 1 版）");
  const outboxRow = await one(
    "SELECT category,channel,state FROM room_outbox WHERE tenant=$1 AND room=$2 ORDER BY seq DESC LIMIT 1",
    tenant,
    R2,
  );
  assert.equal(outboxRow.category, "status");
  assert.equal(outboxRow.channel, "feishu");
  assert.equal(outboxRow.state, "pending");
  const p1Lease1 = await leaseRow(R2, p1c1.attemptId as string);
  assert.equal(p1Lease1.state, "submitted");
  assert.equal(p1Lease1.end_reason, "submitted");
  assert.equal(p1Lease1.ended_at_ms, base + 205000);
  // 成果落库且归属于当前 attempt 与调用者。
  const p1Artifacts = await sql(
    "SELECT id::text AS id,version,attempt_id::text AS attempt_id,author_uid FROM room_artifact WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
    tenant,
    R2,
    p1.taskId,
  );
  assert.equal(p1Artifacts.length, 1);
  assert.equal(p1Artifacts[0].id, p1s1.artifactId);
  assert.equal(p1Artifacts[0].attempt_id, p1c1.attemptId);
  assert.equal(p1Artifacts[0].author_uid, "dev");

  // 重复提交：同 requestId 同载荷重放 replayed，零新增；异载荷 conflict；新 requestId invalid_transition。
  const afterSubmitSnap = await snapshot(R2);
  clock.now = base + 206000;
  const p1Replay = ok(await submitAt(R2, dDev, p1SubmitRequest), "replayed");
  assert.equal(p1Replay.replayed, true);
  assert.equal(p1Replay.artifactId, p1s1.artifactId);
  assert.deepEqual(await snapshot(R2), afterSubmitSnap, "submit 重放零写入");
  const p1Conflict = ok(
    await submitAt(R2, dDev, { ...p1SubmitRequest, ref: "虚构异载荷交付" }),
    "conflict",
  );
  assert.equal(p1Conflict.replayed, undefined);
  assert.deepEqual(await snapshot(R2), afterSubmitSnap, "冲突零写入");
  ok(
    await submitAt(
      R2,
      dDev,
      submitBody(R2, p1.taskId, p1c1.attemptId as string, p1s1.task!.version),
    ),
    "invalid_transition",
  );
  assert.deepEqual(await snapshot(R2), afterSubmitSnap, "重复提交拒绝零写入");

  // reviewer 网页 approve v1 → accepted_done；P2 进入 B 待办，claim 用旧 requestId 重试成功。
  const p1Approved1 = await taskAct(R2, p1.taskId, opsH, {
    action: "approve",
    expectedVersion: p1s1.task!.version,
    artifactVersion: 1,
  });
  assert.equal(p1Approved1.code, "ok", JSON.stringify(p1Approved1));
  assert.equal(p1Approved1.task.state, "accepted_done");
  assert.equal(p1Approved1.task.approvedArtifactId, p1s1.artifactId);
  const todoB = await rpc(dOps, todoBody(R2));
  assert.deepEqual(
    todoB.todos.map((item: any) => item.task.taskId),
    [p2.taskId],
    "依赖验收后 P2 进入待办",
  );
  assert.equal(todoB.todos[0].claimable, true);
  clock.now = base + 210000;
  const p2c1 = ok(await claimAt(R2, dOps, p2FirstRequest));
  assert.equal(p2c1.code, "ok", "拒绝不入账，可用同 requestId 修正重试");
  assert.equal(p2c1.attemptNo, 1);
  assert.deepEqual(
    p2c1.inputs,
    [p1s1.artifactId],
    "inputs 为固定的准确 artifactId",
  );
  assert.equal(p2c1.task!.state, "running");

  // revise + 新版本 approve：旧固定不自动追最新，在途下游被 artifact_changed 阻塞。
  const p1Revised = await taskAct(R2, p1.taskId, devH, {
    action: "revise",
    expectedVersion: p1Approved1.task.version,
  });
  assert.equal(p1Revised.code, "ok", JSON.stringify(p1Revised));
  assert.equal(p1Revised.task.state, "accepted");
  const p1c2 = ok(
    await claimAt(R2, dDev, claimBody(R2, p1.taskId, p1Revised.task.version)),
  );
  assert.equal(p1c2.attemptNo, 2);
  assert.notEqual(p1c2.attemptId, p1c1.attemptId);
  // artifact_invalid：零副作用且不入账，可用同 requestId 修正重试。
  clock.now = base + 215000;
  const beforeInvalid = await snapshot(R2);
  const p1BadRequest = submitBody(
    R2,
    p1.taskId,
    p1c2.attemptId as string,
    p1c2.task!.version,
    { ref: "   " },
  );
  const badSubmit = ok(
    await submitAt(R2, dDev, p1BadRequest),
    "artifact_invalid",
  );
  assert.equal(badSubmit.taskId, p1.taskId);
  assert.deepEqual(
    await snapshot(R2),
    beforeInvalid,
    "artifact_invalid 零写入",
  );
  assert.equal(
    (
      await sql(
        "SELECT id FROM room_artifact WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        R2,
        p1.taskId,
      )
    ).length,
    1,
    "非法成果不得落库",
  );
  // 同 requestId 修正 ref 重试（未入账），版本号推为第 2 版。
  const p1s2 = ok(
    await submitAt(R2, dDev, {
      ...p1BadRequest,
      ref: "虚构交付第 2 版：补充核对记录",
    }),
  );
  assert.equal(p1s2.artifactVersion, 2);
  assert.notEqual(p1s2.artifactId, p1s1.artifactId);
  const p1Approved2 = await taskAct(R2, p1.taskId, opsH, {
    action: "approve",
    expectedVersion: p1s2.task!.version,
    artifactVersion: 2,
  });
  assert.equal(p1Approved2.code, "ok", JSON.stringify(p1Approved2));
  assert.equal(p1Approved2.task.approvedArtifactId, p1s2.artifactId);
  // P2（在途 running，固定旧 v1）被系统阻塞为 artifact_changed，租约一并结束。
  const p2Blocked = await one(
    "SELECT state,blocked_reason,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    p2.taskId,
  );
  assert.equal(p2Blocked.state, "blocked");
  assert.equal(p2Blocked.blocked_reason, "artifact_changed");
  const p2Lease1 = await leaseRow(R2, p2c1.attemptId as string);
  assert.equal(p2Lease1.state, "blocked");
  assert.equal(p2Lease1.end_reason, "artifact_changed");
  assert(p2Lease1.ended_at_ms !== null);
  const p2Actions = await actionRows(R2, p2.taskId);
  assert.equal(p2Actions.at(-1).action, "block");
  assert.equal(p2Actions.at(-1).actor_uid, "system");
  assert.equal(p2Actions.at(-1).reason, "artifact_changed");
  // 旧成果与旧绑定保留可追溯（不自动切最新）。
  const depP2 = await one(
    "SELECT artifact_id::text AS artifact_id,artifact_version,state,reason FROM room_task_dependency WHERE tenant=$1 AND room=$2 AND task=$3",
    tenant,
    R2,
    p2.taskId,
  );
  assert.equal(depP2.artifact_id, p1s1.artifactId);
  assert.equal(Number(depP2.artifact_version), 1);
  assert.equal(depP2.state, "blocked");
  assert.equal(depP2.reason, "upstream_replaced");
  assert.equal(
    (
      await sql(
        "SELECT id FROM room_artifact WHERE tenant=$1 AND room=$2 AND task=$3",
        tenant,
        R2,
        p1.taskId,
      )
    ).length,
    2,
    "旧版本成果保留",
  );
  // 新下游只固定当前批准版本（v2）。
  const p4 = await accepted(R2, src2, {
    ownerUid: "ops",
    reviewerUid: "qa",
    agentId: E2,
    dependsOn: [p1.taskId],
  });
  const p4c = ok(
    await claimAt(R2, dOps, claimBody(R2, p4.taskId, p4.view.version)),
  );
  assert.deepEqual(p4c.inputs, [p1s2.artifactId]);
  ok(
    await releaseAt(
      R2,
      dOps,
      releaseBody(
        R2,
        p4.taskId,
        p4c.attemptId as string,
        p4c.task!.version,
        "stopped",
      ),
    ),
  );
  // P2 人工 resume 必须显式重确认（缺项 reconfirm_required）；重确认后可重新领取并输入 v2。
  await taskAct(
    R2,
    p2.taskId,
    devH,
    { action: "resume", expectedVersion: Number(p2Blocked.version) },
    409,
  ).then((res) =>
    assert.equal(res.code, "reconfirm_required", JSON.stringify(res)),
  );
  const p2Resumed = await taskAct(R2, p2.taskId, devH, {
    action: "resume",
    expectedVersion: Number(p2Blocked.version),
    dependencies: [{ taskId: p1.taskId, artifactVersion: 2 }],
  });
  assert.equal(p2Resumed.code, "ok", JSON.stringify(p2Resumed));
  assert.equal(p2Resumed.task.state, "accepted");
  const p2c2 = ok(
    await claimAt(R2, dOps, claimBody(R2, p2.taskId, p2Resumed.task.version)),
  );
  assert.equal(p2c2.attemptNo, 2);
  assert.deepEqual(p2c2.inputs, [p1s2.artifactId]);
  const p2Rel = ok(
    await releaseAt(
      R2,
      dOps,
      releaseBody(
        R2,
        p2.taskId,
        p2c2.attemptId as string,
        p2c2.task!.version,
        "cancelled",
      ),
    ),
  );
  assert.equal(p2Rel.task!.blockedReason, "stopped");
  const p2Lease2 = await leaseRow(R2, p2c2.attemptId as string);
  assert.equal(p2Lease2.state, "cancelled");
  assert.equal(p2Lease2.end_reason, "cancelled");
  assert(
    p2Lease2.stop_requested_ms !== null,
    "cancelled 需记录 stop_requested_at",
  );
  assert.equal(p2Lease2.stop_reason, "task_cancelled");
  console.log("A→B 接力、固定输入、修订阻塞与显式重确认通过");

  // 成果作者失效 → 在途下游 blocked(permission_changed) 且租约结束。
  const p5 = await accepted(R2, src2, {
    ownerUid: "ops",
    reviewerUid: "qa",
    agentId: E2,
    dependsOn: [p1.taskId],
  });
  const p5c = ok(
    await claimAt(R2, dOps, claimBody(R2, p5.taskId, p5.view.version)),
  );
  await sql(
    "UPDATE room_member SET withdrawn=true WHERE tenant=$1 AND room=$2 AND uid='dev'",
    tenant,
    R2,
  );
  ok(
    await heartbeatAt(
      R2,
      dOps,
      heartbeatBody(R2, p5.taskId, p5c.attemptId as string, p5c.task!.version),
    ),
    "stale_revision",
  );
  const p5After = await one(
    "SELECT state,blocked_reason FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    p5.taskId,
  );
  assert.equal(p5After.state, "blocked");
  assert.equal(p5After.blocked_reason, "permission_changed");
  const p5Lease = await leaseRow(R2, p5c.attemptId as string);
  assert.equal(p5Lease.state, "blocked");
  assert.equal(p5Lease.end_reason, "permission_changed");
  console.log("成果作者失效在途租约转 blocked 通过");

  // ===== R3：B 退回 A、旧 attempt 拒绝、新 attempt 与旧成果保留 =====
  const R3 = await openRoom("g3", ["qa", "ops"]);
  const src3 = await roomInfo(R3);
  const C3 = await bind(R3, dDev, "C");
  const E3 = await bind(R3, dOps, "E");
  const rt = await accepted(R3, src3, { agentId: C3 });
  const ot = await accepted(R3, src3, {
    ownerUid: "ops",
    reviewerUid: "dev",
    agentId: E3,
  });
  clock.now = base + 300000;
  // 不同 actor 相同 requestId 互相独立。
  const rtC1 = ok(
    await claimAt(
      R3,
      dDev,
      claimBody(R3, rt.taskId, rt.view.version, "same-req-1"),
    ),
  );
  const otC1 = ok(
    await claimAt(
      R3,
      dOps,
      claimBody(R3, ot.taskId, ot.view.version, "same-req-1"),
    ),
  );
  assert.notEqual(rtC1.attemptId, otC1.attemptId);
  const ledgers = await sql(
    "SELECT actor_uid,request_id,task::text AS task FROM room_task_request WHERE tenant=$1 AND room=$2 AND request_id='same-req-1' ORDER BY actor_uid",
    tenant,
    R3,
  );
  assert.deepEqual(
    ledgers.map((row: any) => [row.actor_uid, row.task]),
    [
      ["dev", rt.taskId],
      ["ops", ot.taskId],
    ],
  );
  ok(
    await releaseAt(
      R3,
      dOps,
      releaseBody(
        R3,
        ot.taskId,
        otC1.attemptId as string,
        otC1.task!.version,
        "stopped",
      ),
    ),
  );
  clock.now = base + 301000;
  const rtS1 = ok(
    await submitAt(
      R3,
      dDev,
      submitBody(R3, rt.taskId, rtC1.attemptId as string, rtC1.task!.version),
    ),
  );
  assert.equal(rtS1.artifactVersion, 1);
  const rtReturned = await taskAct(R3, rt.taskId, opsH, {
    action: "return",
    expectedVersion: rtS1.task!.version,
    artifactVersion: 1,
    note: "虚构退回：补充核对记录",
  });
  assert.equal(rtReturned.code, "ok", JSON.stringify(rtReturned));
  assert.equal(rtReturned.task.state, "accepted");
  const afterReturn = await snapshot(R3);
  const returnVersion = rtReturned.task.version;
  // 旧 attempt 的 submit/heartbeat/release 全部拒绝且零写入。
  ok(
    await submitAt(
      R3,
      dDev,
      submitBody(R3, rt.taskId, rtC1.attemptId as string, returnVersion),
    ),
    "attempt_mismatch",
  );
  ok(
    await heartbeatAt(
      R3,
      dDev,
      heartbeatBody(R3, rt.taskId, rtC1.attemptId as string, returnVersion),
    ),
    "invalid_transition",
  );
  ok(
    await releaseAt(
      R3,
      dDev,
      releaseBody(
        R3,
        rt.taskId,
        rtC1.attemptId as string,
        returnVersion,
        "stopped",
      ),
    ),
    "invalid_transition",
  );
  assert.deepEqual(
    await snapshot(R3),
    afterReturn,
    "退回后旧 attempt 拒绝零写入",
  );
  // 再次 claim：新 attempt（attemptNo=2、新 attemptId、新租约）。
  clock.now = base + 302000;
  const rtC2 = ok(
    await claimAt(R3, dDev, claimBody(R3, rt.taskId, returnVersion)),
  );
  assert.equal(rtC2.attemptNo, 2);
  assert.notEqual(rtC2.attemptId, rtC1.attemptId);
  assert.equal(rtC2.leaseUntil, base + 302000 + 120000);
  ok(
    await submitAt(
      R3,
      dDev,
      submitBody(R3, rt.taskId, rtC1.attemptId as string, rtC2.task!.version),
    ),
    "attempt_mismatch",
  );
  clock.now = base + 303000;
  const rtS2 = ok(
    await submitAt(
      R3,
      dDev,
      submitBody(R3, rt.taskId, rtC2.attemptId as string, rtC2.task!.version),
    ),
  );
  assert.equal(rtS2.artifactVersion, 2);
  const rtApproved = await taskAct(R3, rt.taskId, opsH, {
    action: "approve",
    expectedVersion: rtS2.task!.version,
    artifactVersion: 2,
  });
  assert.equal(rtApproved.code, "ok", JSON.stringify(rtApproved));
  assert.equal(rtApproved.task.state, "accepted_done");
  assert.equal(rtApproved.task.approvedArtifactId, rtS2.artifactId);
  // 旧成果与旧 attempt 保留可追溯，不被覆盖。
  const rtArtifacts = await sql(
    "SELECT version,attempt_id::text AS attempt_id FROM room_artifact WHERE tenant=$1 AND room=$2 AND task=$3 ORDER BY version",
    tenant,
    R3,
    rt.taskId,
  );
  assert.deepEqual(
    rtArtifacts.map((row: any) => [Number(row.version), row.attempt_id]),
    [
      [1, rtC1.attemptId],
      [2, rtC2.attemptId],
    ],
  );
  assert.deepEqual(
    (await leasesOfTask(R3, rt.taskId)).map((row: any) => [
      row.attempt_no,
      row.state,
    ]),
    [
      [1, "submitted"],
      [2, "submitted"],
    ],
  );
  const rtActions = await actionRows(R3, rt.taskId);
  assert.deepEqual(
    rtActions.map((row: any) => row.action),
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
  assert.equal(rtActions[3].artifact_version, 1);
  assert.equal(rtActions[6].artifact_version, 2);
  assert.equal(rtActions[5].attempt_id, rtC2.attemptId);
  const rtEvents = rtApproved.task.events;
  assert.deepEqual(
    rtEvents.map((event: any) => event.action),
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
  assert.equal(rtEvents[2].attemptNo, 1);
  assert.equal(rtEvents[5].attemptNo, 2);
  assert.equal(rtEvents[6].artifactVersion, 2);
  console.log("B 退回 A、旧 attempt 拒绝与新 attempt 提交通过");

  // ===== R4：暂停→已请求→已停止→解除后 resume 新 attempt；未回报到期 =====
  const R4 = await openRoom("g4", ["qa", "ops"]);
  const src4 = await roomInfo(R4);
  const C4 = await bind(R4, dDev, "C");
  const st = await accepted(R4, src4, { agentId: C4 });
  const pa = await accepted(R4, src4, { agentId: C4 });
  clock.now = base + 400000;
  const stC1 = ok(
    await claimAt(R4, dDev, claimBody(R4, st.taskId, st.view.version)),
  );
  assert.equal(stC1.leaseUntil, base + 520000);
  await txRun((tx) => pauseRoom(tx, tenant, R4, "虚构暂停"));
  // 暂停房间：新 claim closed；submit closed；heartbeat stopRequested:true 不续租。
  const beforePaused = await snapshot(R4);
  ok(
    await claimAt(R4, dDev, claimBody(R4, pa.taskId, pa.view.version)),
    "closed",
  );
  clock.now = base + 410000;
  const stHb1 = ok(
    await heartbeatAt(
      R4,
      dDev,
      heartbeatBody(
        R4,
        st.taskId,
        stC1.attemptId as string,
        stC1.task!.version,
      ),
    ),
  );
  assert.equal(stHb1.stopRequested, true);
  assert.equal(stHb1.leaseUntil, base + 520000, "暂停心跳不得续租");
  // 已请求 ≠ 已停止：租约仍 active、ended_at 为空、任务仍 running。
  const requestedLease = await leaseRow(R4, stC1.attemptId as string);
  assert.equal(requestedLease.state, "active");
  assert.equal(requestedLease.ended_at_ms, null);
  assert.equal(requestedLease.lease_until_ms, base + 520000);
  assert.equal(requestedLease.stop_requested_ms, base + 400000);
  assert.equal(requestedLease.stop_reason, "room_paused");
  const stDuringPause = await one(
    "SELECT state,blocked_reason,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    st.taskId,
  );
  assert.equal(stDuringPause.state, "running");
  assert.equal(stDuringPause.blocked_reason, null);
  ok(
    await submitAt(
      R4,
      dDev,
      submitBody(R4, st.taskId, stC1.attemptId as string, stC1.task!.version),
    ),
    "closed",
  );
  // 再次心跳：仍 stopRequested 且 stop_requested_at 不被覆盖。
  clock.now = base + 420000;
  const stHb2 = ok(
    await heartbeatAt(
      R4,
      dDev,
      heartbeatBody(
        R4,
        st.taskId,
        stC1.attemptId as string,
        stC1.task!.version,
      ),
    ),
  );
  assert.equal(stHb2.stopRequested, true);
  assert.equal(stHb2.leaseUntil, base + 520000);
  const requestedLease2 = await leaseRow(R4, stC1.attemptId as string);
  assert.equal(requestedLease2.stop_requested_ms, base + 400000);
  // 暂停中允许 task_release 回报停止 → 已停止。
  clock.now = base + 430000;
  const stRel = ok(
    await releaseAt(
      R4,
      dDev,
      releaseBody(
        R4,
        st.taskId,
        stC1.attemptId as string,
        stC1.task!.version,
        "stopped",
      ),
    ),
  );
  assert.equal(stRel.task!.state, "blocked");
  assert.equal(stRel.task!.blockedReason, "stopped");
  const stoppedLease = await leaseRow(R4, stC1.attemptId as string);
  assert.equal(stoppedLease.state, "stopped");
  assert.equal(stoppedLease.end_reason, "stopped");
  assert.equal(stoppedLease.ended_at_ms, base + 430000);
  const stBlocked = await one(
    "SELECT state,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    st.taskId,
  );
  assert.equal(stBlocked.state, "blocked");
  // 已停止后旧 attempt 心跳 invalid_transition；claim 也拒绝（blocked 非 accepted）。
  ok(
    await heartbeatAt(
      R4,
      dDev,
      heartbeatBody(
        R4,
        st.taskId,
        stC1.attemptId as string,
        Number(stBlocked.version),
      ),
    ),
    "invalid_transition",
  );
  ok(
    await claimAt(
      R4,
      dDev,
      claimBody(R4, st.taskId, Number(stBlocked.version)),
    ),
    "closed",
  );
  // 模拟暂停解除（重开连接）：直接恢复 active 并保留历史。
  await sql(
    "UPDATE room SET state='active',reopen_required=false,revision=revision+1 WHERE tenant=$1 AND id=$2",
    tenant,
    R4,
  );
  // 服务/连接重启后的持久化：新 sweeper 实例读取 DB，旧停止状态不丢失。
  const restartSweeper = roomTasksSweeper(db);
  sweepers.push(restartSweeper);
  await restartSweeper.tick(clock.now);
  await restartSweeper.stop();
  assert.equal(
    (await leaseRow(R4, stC1.attemptId as string)).state,
    "stopped",
    "重启后已停止状态保持",
  );
  ok(
    await claimAt(
      R4,
      dDev,
      claimBody(R4, st.taskId, Number(stBlocked.version)),
    ),
    "invalid_transition",
  );
  // 人工 resume → 新 attempt；旧 attempt 拒绝。
  const stResumed = await taskAct(R4, st.taskId, devH, {
    action: "resume",
    expectedVersion: Number(stBlocked.version),
  });
  assert.equal(stResumed.code, "ok", JSON.stringify(stResumed));
  clock.now = base + 440000;
  const stC2 = ok(
    await claimAt(R4, dDev, claimBody(R4, st.taskId, stResumed.task.version)),
  );
  assert.equal(stC2.attemptNo, 2);
  assert.notEqual(stC2.attemptId, stC1.attemptId);
  ok(
    await heartbeatAt(
      R4,
      dDev,
      heartbeatBody(
        R4,
        st.taskId,
        stC1.attemptId as string,
        stC2.task!.version,
      ),
    ),
    "attempt_mismatch",
  );
  // 暂停期间设备未回报：到期仍转 blocked(lease_expired)。
  await txRun((tx) => pauseRoom(tx, tenant, R4, "虚构再次暂停"));
  clock.now = base + 445000;
  const stHb3 = ok(
    await heartbeatAt(
      R4,
      dDev,
      heartbeatBody(
        R4,
        st.taskId,
        stC2.attemptId as string,
        stC2.task!.version,
      ),
    ),
  );
  assert.equal(stHb3.stopRequested, true);
  clock.now = base + 560001;
  await sweepAt(R4);
  const stAfterExpire = await one(
    "SELECT state,blocked_reason,attempt_no FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    st.taskId,
  );
  assert.equal(stAfterExpire.state, "blocked");
  assert.equal(stAfterExpire.blocked_reason, "lease_expired");
  assert.equal(Number(stAfterExpire.attempt_no), 2, "不自动改派");
  const expiredWhilePaused = await leaseRow(R4, stC2.attemptId as string);
  assert.equal(expiredWhilePaused.state, "expired");
  assert.equal(expiredWhilePaused.end_reason, "lease_expired");
  assert.equal(expiredWhilePaused.lease_until_ms, base + 560000);
  console.log("暂停已请求/已停止、暂停中释放、解除后 resume 与未回报到期通过");

  // ===== R5/R6：worker 单实例选主、失锁降备、tick(now) 幂等 =====
  const R5 = await openRoom("g5", ["qa"]);
  const src5 = await roomInfo(R5);
  const C5 = await bind(R5, dDev, "C");
  const s1 = await accepted(R5, src5, { reviewerUid: "qa", agentId: C5 });
  const R6 = await openRoom("g6", ["qa"]);
  const src6 = await roomInfo(R6);
  const C6 = await bind(R6, dDev, "C");
  const s2 = await accepted(R6, src6, { reviewerUid: "qa", agentId: C6 });
  const s3 = await accepted(R6, src6, { reviewerUid: "qa", agentId: C6 });
  clock.now = base + 500000;
  const s1c = ok(
    await claimAt(R5, dDev, claimBody(R5, s1.taskId, s1.view.version)),
  );
  const s2c = ok(
    await claimAt(R6, dDev, claimBody(R6, s2.taskId, s2.view.version)),
  );
  assert.equal(s1c.leaseUntil, base + 620000);
  assert.equal(s2c.leaseUntil, base + 620000);
  const sweepA = roomTasksSweeper(db);
  const sweepB = roomTasksSweeper(db);
  sweepers.push(sweepA, sweepB);
  const leaderCount = async () =>
    Number(
      (
        await one(
          "SELECT count(*)::int AS c FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND granted",
        )
      ).c,
    );
  await sweepA.tick(clock.now);
  assert.equal(await leaderCount(), 1, "leader 持有唯一会话锁");
  await sweepB.tick(clock.now);
  assert.equal(await leaderCount(), 1, "备实例不得成为第二个 leader");
  // 到点：备实例 tick 不得执行任何清理（仅 leader 生效）。
  clock.now = base + 620000;
  await sweepB.tick(clock.now);
  assert.equal(
    (await leaseRow(R5, s1c.attemptId as string)).state,
    "active",
    "备实例不扫描",
  );
  assert.equal((await leaseRow(R6, s2c.attemptId as string)).state, "active");
  await sweepA.tick(clock.now);
  for (const [roomId, attemptId] of [
    [R5, s1c.attemptId as string],
    [R6, s2c.attemptId as string],
  ] as [string, string][]) {
    const lease = await leaseRow(roomId, attemptId);
    assert.equal(lease.state, "expired", "leader 扫描过期租约");
  }
  const s1Blocked = await one(
    "SELECT state,blocked_reason,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    s1.taskId,
  );
  const s2Blocked = await one(
    "SELECT state,blocked_reason,version FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    s2.taskId,
  );
  assert.equal(s1Blocked.blocked_reason, "lease_expired");
  assert.equal(s2Blocked.blocked_reason, "lease_expired");
  await sweepA.tick(clock.now);
  await sweepA.tick(clock.now);
  assert.equal(
    Number(
      (
        await one(
          "SELECT version FROM room_task WHERE tenant=$1 AND id=$2",
          tenant,
          s1.taskId,
        )
      ).version,
    ),
    Number(s1Blocked.version),
    "tick 幂等：版本不再变化",
  );
  assert.equal(
    (await actionRows(R5, s1.taskId)).filter(
      (row: any) => row.action === "block",
    ).length,
    1,
  );
  // 人工 resume 后再领取一个新租约，终止 leader 会话模拟失锁，备实例接任。
  const s2Resumed = await taskAct(R6, s2.taskId, devH, {
    action: "resume",
    expectedVersion: Number(s2Blocked.version),
  });
  assert.equal(s2Resumed.code, "ok", JSON.stringify(s2Resumed));
  clock.now = base + 630000;
  const s2c2 = ok(
    await claimAt(R6, dDev, claimBody(R6, s2.taskId, s2Resumed.task.version)),
  );
  assert.equal(s2c2.attemptNo, 2);
  await sql(
    "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND granted AND pid<>pg_backend_pid()",
  );
  await assert.rejects(sweepA.heartbeat(), "失锁/断线后心跳必须失败并降备");
  clock.now = base + 750001;
  await sweepB.tick(clock.now);
  const s2AfterHandover = await leaseRow(R6, s2c2.attemptId as string);
  assert.equal(s2AfterHandover.state, "expired", "备实例接任后回收过期租约");
  assert.equal(
    (
      await one(
        "SELECT blocked_reason FROM room_task WHERE tenant=$1 AND id=$2",
        tenant,
        s2.taskId,
      )
    ).blocked_reason,
    "lease_expired",
  );
  // 原 leader 失锁后不得再执行。
  const s3c = ok(
    await claimAt(R6, dDev, claimBody(R6, s3.taskId, s3.view.version)),
  );
  clock.now = base + 880000;
  await sweepA.tick(clock.now);
  assert.equal(
    (await leaseRow(R6, s3c.attemptId as string)).state,
    "active",
    "已降备的旧实例不得再扫描",
  );
  await sweepB.stop();
  await sweepB.stop();
  await sweepA.stop();
  assert.equal(await leaderCount(), 0, "stop 后释放会话锁");
  console.log("worker 单实例选主、失锁降备与 tick 幂等通过");

  // ===== R7：抢领并发、拒绝不入账、他人设备/旁听/他房、讨论互斥、撤销 =====
  const R7 = await openRoom("g7", ["qa", "ops"]);
  const src7 = await roomInfo(R7);
  const C7 = await bind(R7, dDev, "C");
  const E7 = await bind(R7, dOps, "E");
  const F7 = await bind(R7, dOps, "F");
  const q1 = await accepted(R7, src7, {});
  clock.now = base + 700000;
  // 同一 accepted 任务两设备并发 claim：恰一个成功，另一个 invalid_transition。
  const [raceA, raceB] = await Promise.all([
    claimAt(R7, dDev, claimBody(R7, q1.taskId, q1.view.version, "race-a")),
    claimAt(R7, dDev2, claimBody(R7, q1.taskId, q1.view.version, "race-b")),
  ]);
  const raceResults = [raceA, raceB];
  const winners = raceResults.filter((item) => item?.code === "ok");
  const losers = raceResults.filter(
    (item) =>
      item?.code === "invalid_transition" || item?.code === "stale_revision",
  );
  assert.equal(winners.length, 1, JSON.stringify(raceResults));
  assert.equal(losers.length, 1, JSON.stringify(raceResults));
  const q1Leases = await leasesOfTask(R7, q1.taskId);
  assert.equal(q1Leases.length, 1, "仅 1 个租约");
  assert.equal(q1Leases[0].state, "active");
  const q1Actions = await actionRows(R7, q1.taskId);
  assert.equal(
    q1Actions.filter((row: any) => row.action === "start").length,
    1,
  );
  assert.equal(
    (
      await sql(
        "SELECT request_id FROM room_task_request WHERE tenant=$1 AND room=$2 AND task=$3 AND request_id LIKE 'race-%'",
        tenant,
        R7,
        q1.taskId,
      )
    ).length,
    1,
    "失败方不入账",
  );
  const q1Row = await one(
    "SELECT version,attempt_no,attempt_id::text AS attempt_id FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    q1.taskId,
  );
  assert.equal(Number(q1Row.attempt_no), 1);
  assert.equal(q1Row.attempt_id, q1Leases[0].attempt_id);
  // 释放抢领赢家的租约，避免 uid 串行键影响后续场景。
  ok(
    await releaseAt(
      R7,
      q1Leases[0].device_id === dDev.id ? dDev : dDev2,
      releaseBody(
        R7,
        q1.taskId,
        q1Leases[0].attempt_id,
        Number(q1Row.version),
        "stopped",
      ),
    ),
  );

  // 拒绝不入账可修正重试：先用错版本 claim（stale_revision），再用同 requestId 成功。
  const q2 = await accepted(R7, src7, { reviewerUid: "qa" });
  const fixRequest = claimBody(R7, q2.taskId, q2.view.version + 1, "fix-1");
  ok(await claimAt(R7, dDev, fixRequest), "stale_revision");
  assert.equal(
    (
      await sql(
        "SELECT request_id FROM room_task_request WHERE tenant=$1 AND room=$2 AND request_id='fix-1'",
        tenant,
        R7,
      )
    ).length,
    0,
  );
  const q2c = ok(
    await claimAt(R7, dDev, claimBody(R7, q2.taskId, q2.view.version, "fix-1")),
  );
  assert.equal(q2c.code, "ok");
  ok(
    await releaseAt(
      R7,
      dDev,
      releaseBody(
        R7,
        q2.taskId,
        q2c.attemptId as string,
        q2c.task!.version,
        "stopped",
      ),
    ),
  );

  // 他人设备对非本人 owner 任务 claim/heartbeat/submit/release → 403 denied 且零写入。
  const q3 = await accepted(R7, src7, { agentId: C7 });
  const beforeDenied = await snapshot(R7);
  await expectProblem(
    dOps,
    claimBody(R7, q3.taskId, q3.view.version),
    403,
    "denied",
  );
  await expectProblem(
    dOps,
    heartbeatBody(R7, q3.taskId, randomUUID(), q3.view.version),
    403,
    "denied",
  );
  await expectProblem(
    dOps,
    submitBody(R7, q3.taskId, randomUUID(), q3.view.version),
    403,
    "denied",
  );
  await expectProblem(
    dOps,
    releaseBody(R7, q3.taskId, randomUUID(), q3.view.version, "stopped"),
    403,
    "denied",
  );
  await expectProblem(
    dQa,
    claimBody(R7, q3.taskId, q3.view.version),
    403,
    "denied",
  );
  // 他房任务：在 R3（dDev 是成员）请求 R7 的任务 → 404 task_not_found。
  await expectProblem(
    dDev,
    claimBody(R3, q3.taskId, q3.view.version),
    404,
    "task_not_found",
  );
  // 旁听设备与未授权设备。
  await expectProblem(
    dLead,
    claimBody(R1, t3.taskId, t3.view.version),
    403,
    "forbidden",
  );
  await expectProblem(
    dNew,
    claimBody(R7, q3.taskId, q3.view.version),
    404,
    "unavailable",
  );
  assert.deepEqual(await snapshot(R7), beforeDenied, "越权请求必须零写入");
  // 越权 attemptId 组合（本任务当前 attempt 不匹配）经 RPC → 409 attempt_mismatch。
  const q3r = ok(
    await claimAt(
      R7,
      dDev,
      claimBody(R7, q3.taskId, q3.view.version),
      base + 700000,
    ),
  );
  await expectProblem(
    dDev,
    heartbeatBody(R7, q3.taskId, randomUUID(), q3r.task!.version),
    409,
    "attempt_mismatch",
  );
  ok(
    await releaseAt(
      R7,
      dDev,
      releaseBody(
        R7,
        q3.taskId,
        q3r.attemptId as string,
        q3r.task!.version,
        "stopped",
      ),
    ),
  );
  console.log("抢领并发、拒绝不入账、越权与他房边界通过");

  // 普通讨论不触发执行：讨论/补充前后 room_task* 与租约零新增。
  const beforeChat = await snapshot(R7);
  await send("补充 普通补充不触发执行", "qa", "g7");
  await send("讨论 普通讨论不触发执行", "dev", "g7");
  const afterChat = await snapshot(R7);
  for (const table of [
    "room_task",
    "room_task_action",
    "room_task_request",
    "room_task_lease",
  ])
    assert.equal(
      afterChat.counts[table],
      beforeChat.counts[table],
      "普通讨论不得写 " + table,
    );
  // 清理普通讨论可能创建的讨论 job / 剩余轮次，避免干扰后续受控互斥场景。
  await sql("DELETE FROM room_job WHERE tenant=$1 AND room=$2", tenant, R7);
  await sql(
    "UPDATE room SET remaining=0,state='active',reopen_required=false WHERE tenant=$1 AND id=$2",
    tenant,
    R7,
  );
  // 讨论 job 在途：同 Agent claim → agent_busy。
  const q4 = await accepted(R7, src7, { reviewerUid: "qa", agentId: C7 });
  const roomRow = await one(
    "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
    tenant,
    R7,
  );
  await sql(
    `INSERT INTO room_job(tenant,id,room,revision,slot,events,state,device,agent_id,legacy)
     VALUES($1,$2,$3,$4,'C','[]'::jsonb,'pending',$5,$6,false)`,
    tenant,
    randomUUID(),
    R7,
    Number(roomRow.revision),
    dDev.id,
    C7,
  );
  const beforeDiscussion = await snapshot(R7);
  ok(
    await claimAt(R7, dDev, claimBody(R7, q4.taskId, q4.view.version)),
    "agent_busy",
  );
  assert.deepEqual(await snapshot(R7), beforeDiscussion, "讨论占用拒绝零写入");
  // 工作租约在途：同 Agent room_agent_poll 不领讨论 job；释放后恢复可领。
  await sql(
    "DELETE FROM room_job WHERE tenant=$1 AND room=$2 AND agent_id=$3",
    tenant,
    R7,
    C7,
  );
  const q5 = await accepted(R7, src7, { reviewerUid: "qa", agentId: C7 });
  const q5c = ok(
    await claimAt(R7, dDev, claimBody(R7, q5.taskId, q5.view.version)),
  );
  const jobId = randomUUID();
  await sql(
    `INSERT INTO room_job(tenant,id,room,revision,slot,events,state,device,agent_id,legacy)
     VALUES($1,$2,$3,$4,'C','[]'::jsonb,'pending',$5,$6,false)`,
    tenant,
    jobId,
    R7,
    Number(roomRow.revision),
    dDev.id,
    C7,
  );
  const pollPayload = {
    op: "room_agent_poll",
    roomId: R7,
    agentsV2: true,
    agentId: C7,
  };
  const pollBusy = await rpc(dDev, pollPayload);
  assert.equal(pollBusy.job, null, "有工作租约时不得领取讨论 job");
  ok(
    await releaseAt(
      R7,
      dDev,
      releaseBody(
        R7,
        q5.taskId,
        q5c.attemptId as string,
        q5c.task!.version,
        "stopped",
      ),
    ),
  );
  const pollFree = await rpc(dDev, pollPayload);
  assert(pollFree.job, "无工作租约时讨论 job 可正常领取");
  assert.equal(pollFree.job.jobId, jobId);
  await sql(
    "DELETE FROM room_job WHERE tenant=$1 AND room=$2 AND id=$3",
    tenant,
    R7,
    jobId,
  );
  console.log("讨论互斥与普通讨论零执行通过");

  // 设备撤销/过期、agent 降权、成员撤销 → 在途租约 blocked。
  const q6 = await accepted(R7, src7, {
    ownerUid: "ops",
    reviewerUid: "qa",
    agentId: E7,
  });
  const q7 = await accepted(R7, src7, {
    ownerUid: "ops",
    reviewerUid: "qa",
    agentId: F7,
  });
  const q6c = ok(
    await claimAt(R7, dOps, claimBody(R7, q6.taskId, q6.view.version)),
  );
  // 设备被撤销（dOps 是 E7/F7 的绑定设备）。
  await sql("UPDATE duet_device SET revoked=true WHERE id=$1", dOps.id);
  await sweepAt(R7);
  const q6Lease = await leaseRow(R7, q6c.attemptId as string);
  assert.equal(q6Lease.state, "disconnected");
  assert.equal(q6Lease.end_reason, "device_disconnected");
  const q6After = await one(
    "SELECT state,blocked_reason FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    q6.taskId,
  );
  assert.equal(q6After.state, "blocked");
  assert.equal(q6After.blocked_reason, "device_disconnected");
  await expectProblem(
    dOps,
    claimBody(R7, q7.taskId, q7.view.version),
    401,
    "unavailable",
  );
  // 设备撤销后的重新连接/重开：恢复房间 active 继续验证设备过期与降权。
  await sql(
    "UPDATE room SET state='active',reopen_required=false WHERE tenant=$1 AND id=$2",
    tenant,
    R7,
  );
  // 设备过期：另造一个设备，绑定 qa 的第二个 agent 后领取，再置为过期。
  const dQa2 = await device("qa");
  const D7 = await bind(R7, dQa2, "D");
  // 绑定 qa 第二设备时房间可能因遗留授权清理进入 paused；恢复 active 继续验证。
  await sql(
    "UPDATE room SET state='active',reopen_required=false WHERE tenant=$1 AND id=$2",
    tenant,
    R7,
  );
  const q8 = await accepted(R7, src7, {
    ownerUid: "qa",
    reviewerUid: "ops",
    agentId: D7,
  });
  const q8c = ok(
    await claimAt(R7, dQa2, claimBody(R7, q8.taskId, q8.view.version)),
  );
  await sql(
    "UPDATE duet_device SET expires=to_timestamp($2::float8/1000.0)-interval '1 second' WHERE id=$1",
    dQa2.id,
    clock.now,
  );
  await sweepAt(R7);
  const q8Lease = await leaseRow(R7, q8c.attemptId as string);
  assert.equal(q8Lease.state, "disconnected");
  assert.equal(q8Lease.end_reason, "device_disconnected");
  // agent 降权（state=paused）：新任务 claim 直接 device_mismatch。
  const q8After = await one(
    "SELECT state,blocked_reason FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    q8.taskId,
  );
  assert.equal(q8After.blocked_reason, "device_disconnected");
  await sql(
    "UPDATE room SET state='active',reopen_required=false WHERE tenant=$1 AND id=$2",
    tenant,
    R7,
  );
  const q9 = await accepted(R7, src7, {
    ownerUid: "qa",
    reviewerUid: "ops",
    agentId: D7,
  });
  await sql(
    "UPDATE room_agent SET state='paused' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
    tenant,
    R7,
    D7,
  );
  ok(
    await claimAt(R7, dQa2, claimBody(R7, q9.taskId, q9.view.version)),
    "device_mismatch",
  );
  // 成员撤销：在途租约随 sweepRevoked 转 blocked(revoked)。
  const q10 = await accepted(R7, src7, { reviewerUid: "qa" });
  const q10c = ok(
    await claimAt(R7, dDev, claimBody(R7, q10.taskId, q10.view.version)),
  );
  await sql(
    "UPDATE room_member SET withdrawn=true WHERE tenant=$1 AND room=$2 AND uid='dev'",
    tenant,
    R7,
  );
  await txRun((tx) => sweepRevoked(tx, tenant, R7));
  const q10Lease = await leaseRow(R7, q10c.attemptId as string);
  assert.equal(q10Lease.state, "blocked");
  assert.equal(q10Lease.end_reason, "revoked");
  const q10After = await one(
    "SELECT state,blocked_reason FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    q10.taskId,
  );
  assert.equal(q10After.state, "blocked");
  assert.equal(q10After.blocked_reason, "revoked");
  // 撤权后调用者无效：心跳/提交被拒 denied。
  ok(
    await heartbeatAt(
      R7,
      dDev,
      heartbeatBody(
        R7,
        q10.taskId,
        q10c.attemptId as string,
        q10c.task!.version,
      ),
    ),
    "denied",
  );
  ok(
    await submitAt(
      R7,
      dDev,
      submitBody(R7, q10.taskId, q10c.attemptId as string, q10c.task!.version),
    ),
    "denied",
  );
  console.log("设备撤销/过期、agent 降权与成员撤销租约转 blocked 通过");

  // ===== R8：约束反例、级联删除 =====
  const R8 = await openRoom("g8", ["qa"]);
  const src8 = await roomInfo(R8);
  const C8 = await bind(R8, dDev, "C");
  const c8t = await accepted(R8, src8, { reviewerUid: "qa", agentId: C8 });
  const c8t2 = await accepted(R8, src8, { reviewerUid: "qa" });
  const c8t3 = await accepted(R8, src8, { reviewerUid: "qa", agentId: C8 });
  const c8t4 = await accepted(R8, src8, { reviewerUid: "qa" });
  clock.now = base + 900000;
  const c8tC = ok(
    await claimAt(R8, dDev, claimBody(R8, c8t.taskId, c8t.view.version)),
  );
  const c8t2C = ok(
    await claimAt(R8, dDev, claimBody(R8, c8t2.taskId, c8t2.view.version)),
  );
  assert.equal(c8t2C.task!.state, "running");

  // 非法 state、ended_at 配对、stop 原因配对、blocked 原因、action reason。
  await expectSqlError(
    `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,uid,device_id,state,lease_until)
     VALUES($1,$2,$3,$4,99,'dev','dev-x','weird',now())`,
    [tenant, R8, c8t3.taskId, randomUUID()],
    /room_task_lease_state_check|check constraint/i,
  );
  await expectSqlError(
    `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,uid,device_id,state,lease_until,ended_at)
     VALUES($1,$2,$3,$4,99,'dev','dev-x','active',now(),now())`,
    [tenant, R8, c8t3.taskId, randomUUID()],
    /check constraint/i,
  );
  await expectSqlError(
    `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,uid,device_id,state,lease_until,ended_at,stop_requested_at)
     VALUES($1,$2,$3,$4,99,'dev','dev-x','stopped',now(),now(),now())`,
    [tenant, R8, c8t3.taskId, randomUUID()],
    /check constraint/i,
  );
  await expectSqlError(
    `UPDATE room_task SET state='blocked',blocked_reason='bogus' WHERE tenant=$1 AND room=$2 AND id=$3`,
    [tenant, R8, c8t3.taskId],
    /room_task_blocked_reason_values/,
  );
  await expectSqlError(
    `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,reason)
     VALUES($1,$2,$3,999,'block','system','running','blocked','bogus')`,
    [tenant, R8, c8t3.taskId],
    /room_task_action_reason_values/,
  );
  // 新原因值经数据库约束可接受（回滚不落盘）。
  {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE room_task SET state='blocked',blocked_reason='lease_expired' WHERE tenant=$1 AND room=$2 AND id=$3",
        [tenant, R8, c8t3.taskId],
      );
      await client.query(
        "UPDATE room_task SET blocked_reason='device_disconnected' WHERE tenant=$1 AND room=$2 AND id=$3",
        [tenant, R8, c8t3.taskId],
      );
      await client.query(
        "UPDATE room_task SET blocked_reason='stopped' WHERE tenant=$1 AND room=$2 AND id=$3",
        [tenant, R8, c8t3.taskId],
      );
      await client.query(
        `INSERT INTO room_task_action(tenant,room,task,version,action,actor_uid,from_state,to_state,reason)
         VALUES($1,$2,$3,999,'block','system','running','blocked','stopped')`,
        [tenant, R8, c8t3.taskId],
      );
      await client.query("ROLLBACK");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  // 活动租约部分唯一索引：同任务、同 agent、同 uid 各兜底一次。
  await expectSqlError(
    `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,uid,device_id,state,lease_until)
     VALUES($1,$2,$3,$4,99,'dev','dev-x','active',now())`,
    [tenant, R8, c8t2.taskId, randomUUID()],
    /room_task_lease_task_active/,
  );
  await expectSqlError(
    `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,agent_id,uid,device_id,state,lease_until)
     VALUES($1,$2,$3,$4,1,$5,'dev','dev-x','active',now())`,
    [tenant, R8, c8t3.taskId, randomUUID(), C8],
    /room_task_lease_agent_active/,
  );
  await expectSqlError(
    `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,uid,device_id,state,lease_until)
     VALUES($1,$2,$3,$4,1,'dev','dev-x','active',now())`,
    [tenant, R8, c8t4.taskId, randomUUID()],
    /room_task_lease_uid_active/,
  );
  // 结束 active 租约后可占用（回滚验证）：新状态不再命中部分唯一索引。
  {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "UPDATE room_task_lease SET state='stopped',ended_at=now(),end_reason='stopped' WHERE tenant=$1 AND room=$2 AND task=$3 AND state='active'",
        [tenant, R8, c8t2.taskId],
      );
      await client.query(
        `INSERT INTO room_task_lease(tenant,room,task,attempt_id,attempt_no,uid,device_id,state,lease_until)
         VALUES($1,$2,$3,$4,2,'dev','dev-x','active',now())`,
        [tenant, R8, c8t2.taskId, randomUUID()],
      );
      await client.query("ROLLBACK");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  // 任务级与房间级联删除房间内租约。
  await sql(
    "DELETE FROM room_task WHERE tenant=$1 AND room=$2 AND id=$3",
    tenant,
    R8,
    c8t2.taskId,
  );
  assert.equal(
    (await leasesOfTask(R8, c8t2.taskId)).length,
    0,
    "删除任务须级联删除其租约",
  );
  assert.notEqual(
    (await leaseRow(R8, c8tC.attemptId as string)).state,
    undefined,
    "其它任务租约不受影响",
  );
  await sql("DELETE FROM room WHERE tenant=$1 AND id=$2", tenant, R8);
  assert.equal(
    Number(
      (
        await one(
          "SELECT count(*)::int AS c FROM room_task_lease WHERE tenant=$1 AND room=$2",
          tenant,
          R8,
        )
      ).c,
    ),
    0,
    "删除房间须级联删除全部租约",
  );
  console.log("约束反例与级联删除通过");

  // ===== R9：T04 授权链负例：组房名单漂移与目录过期 =====
  const countRoomRows = async (roomId: string) => {
    const out: Record<string, number> = {};
    for (const table of [
      "room_task",
      "room_task_action",
      "room_task_request",
      "room_task_lease",
      "room_artifact",
      "room_event",
      "room_outbox",
      "room_job",
      "room_request",
      "room_request_turn",
    ])
      out[table] = Number(
        (
          await one(
            `SELECT count(*)::int AS c FROM ${table} WHERE tenant=$1 AND room=$2`,
            tenant,
            roomId,
          )
        ).c,
      );
    return out;
  };
  const R9 = await openRoom("g9", ["qa"]);
  const src9 = await roomInfo(R9);
  const C9 = await bind(R9, dDev, "C");
  const r9 = await accepted(R9, src9, { reviewerUid: "qa", agentId: C9 });
  clock.now = base + 1000000;
  // 组房名单漂移：dev 被移出群（实时名单不再含 dev，房间快照仍含 dev），
  // 在其它请求触发暂停之前，5 个 T04 op 必须按 RoomTasks.access 先例暂停房间
  // 并拒绝（404），不得领取/续租/提交/释放或写入任何任务、租约、账本、成果与通知。
  const beforeDrift = await countRoomRows(R9);
  const rosterIndex = roster.indexOf("dev");
  assert(rosterIndex >= 0, "测试名单缺少 dev");
  roster.splice(rosterIndex, 1);
  try {
    await expectProblem(
      dDev,
      claimBody(R9, r9.taskId, r9.view.version),
      404,
      "unavailable",
    );
    await expectProblem(dDev, todoBody(R9), 404, "unavailable");
    await expectProblem(
      dDev,
      heartbeatBody(R9, r9.taskId, randomUUID(), r9.view.version),
      404,
      "unavailable",
    );
    await expectProblem(
      dDev,
      submitBody(R9, r9.taskId, randomUUID(), r9.view.version),
      404,
      "unavailable",
    );
    await expectProblem(
      dDev,
      releaseBody(R9, r9.taskId, randomUUID(), r9.view.version, "stopped"),
      404,
      "unavailable",
    );
  } finally {
    roster.splice(rosterIndex, 0, "dev");
  }
  assert.deepEqual(
    await countRoomRows(R9),
    beforeDrift,
    "名单漂移拒绝不得写任务/租约/账本/成果/通知",
  );
  const driftRoom = await one(
    "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
    tenant,
    R9,
  );
  assert.equal(driftRoom.state, "paused", "名单漂移须暂停房间");
  assert.equal(driftRoom.reopen_required, true);
  const taskAfterDrift = await one(
    "SELECT state,version,attempt_id FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    r9.taskId,
  );
  assert.equal(taskAfterDrift.state, "accepted", "漂移拒绝后任务仍为 accepted");
  assert.equal(Number(taskAfterDrift.version), Number(r9.view.version));
  assert.equal(taskAfterDrift.attempt_id, null, "漂移拒绝不得生成 attempt");

  // 目录过期（lastSync 超 60 秒）：名单已恢复一致，但目录不新鲜同样拒绝且零写入。
  await sql(
    "UPDATE room SET state='active',reopen_required=false WHERE tenant=$1 AND id=$2",
    tenant,
    R9,
  );
  const beforeStale = await countRoomRows(R9);
  await sql(
    "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
    tenant,
    Date.now() - 3600000,
  );
  try {
    for (const payload of [
      todoBody(R9),
      claimBody(R9, r9.taskId, r9.view.version),
      heartbeatBody(R9, r9.taskId, randomUUID(), r9.view.version),
      submitBody(R9, r9.taskId, randomUUID(), r9.view.version),
      releaseBody(R9, r9.taskId, randomUUID(), r9.view.version, "stopped"),
    ]) {
      const res = await raw(
        "POST",
        "/duet/rpc",
        { host: "127.0.0.1", authorization: "Bearer " + dDev.token },
        payload,
      );
      assert.equal(res.statusCode, 404, res.body);
      assert.equal(res.json().error, "unavailable", res.body);
    }
  } finally {
    await freshDirectory();
  }
  assert.deepEqual(
    await countRoomRows(R9),
    beforeStale,
    "目录过期拒绝不得写任务/租约/账本/成果/通知",
  );
  const staleRoom = await one(
    "SELECT state,reopen_required FROM room WHERE tenant=$1 AND id=$2",
    tenant,
    R9,
  );
  assert.equal(staleRoom.state, "paused", "目录过期须暂停房间");
  assert.equal(staleRoom.reopen_required, true);
  const taskAfterStale = await one(
    "SELECT state,version,attempt_id FROM room_task WHERE tenant=$1 AND id=$2",
    tenant,
    r9.taskId,
  );
  assert.equal(taskAfterStale.state, "accepted");
  assert.equal(Number(taskAfterStale.version), Number(r9.view.version));
  assert.equal(taskAfterStale.attempt_id, null);
  console.log("组房名单漂移与目录过期拒绝 T04 操作通过");

  // 收尾：没有 fetch 外呼；文档一致性。
  assert.equal(fetchCalls, 0, "全流程不得调用 fetch（含飞书/模型）");
  const doc = readFileSync(
    new URL("../docs/room-tasks.md", import.meta.url),
    "utf8",
  );
  for (const token of fixture.docsTokens)
    assert(doc.includes(token), "docs/room-tasks.md 缺少登记 " + token);
  for (const op of [
    "task_todo",
    "task_claim",
    "task_heartbeat",
    "task_submit",
    "task_release",
  ])
    assert(doc.includes(op), "文档缺少操作 " + op);
  for (const code of [
    "lease_expired",
    "lease_held",
    "agent_busy",
    "limit_reached",
    "device_mismatch",
    "attempt_mismatch",
    "artifact_invalid",
    "conflict",
  ])
    assert(doc.includes(code), "文档缺少错误码 " + code);
  assert(doc.includes("migrations/room_dispatch.sql"));
  assert(doc.includes("room_task_lease"));
  assert(doc.includes("tests/room-dispatch.ts"));
  assert(
    doc.includes("node node_modules/tsx/dist/cli.mjs tests/room-dispatch.ts"),
  );
  assert(doc.includes("| `ok` / `replayed` | 200 |"));
  console.log("文档一致性通过");

  await app.close();
  app = undefined;
  console.log("room-dispatch OK");
} finally {
  globalThis.fetch = realFetch;
  for (const sweeper of sweepers) await sweeper.stop().catch(() => {});
  if (app) await app.close().catch(() => {});
  await db.close().catch(() => {});
  pg.stop();
}
