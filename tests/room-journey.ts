import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Response,
  type Route,
} from "playwright-core";
import { cluster, port } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import { controlMatrix } from "../packages/contracts/room-collab.ts";

// B09 (#158): 网页同一话题内完成邀请、点评、补充和个人待办。
// 真实后端（隔离 PostgreSQL 集群 + 真实 HTTP 服务）+ 真实浏览器（playwright-core）。
// 覆盖：新路由 /rooms/:id/requests 的开关关闭 404 空体、鉴权、严格 body、目标/来源/
// 版本拒绝、幂等与排队；以及 D7 的浏览器走查：(1) 发起邀请与草稿/话题切换、
// (2) 顺序点评先手写后 AI、(3) 独立拒绝保留他人答案、(4) 两标签重复确认只发布一次、
// (5) 撤权即时清屏、(6) 离线/跨题不能调用 AI 但可本人手写、(7) 无会话/非成员/旁听只读、
// (8) 补充/替换/打断/暂停/继续/结束、(9) 1440/360/375 布局与无障碍、切题竞态。
// 全部为虚构 uid、文本与设备。

const distIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));
if (!existsSync(distIndex))
  throw new Error(
    "Web bundle missing: run `npm run build` before room-journey",
  );
process.env.WB_SHARE_MODE ??= "strict";

// ---------- 固定文本 ----------
const Q0 = "评审安排问题：本周评审定在周四上午吗？";
const A0 = "已确认：评审定在周四上午十点。";
const CUSTOM_Q = "自定义问题-158：评审与交付清单";
const LONG_TITLE = "评审流程与交付清单核对说明".repeat(8);
const DRAFT_O = "运营话题草稿-158-第二版";
const DEV_REPLY_1 = "ops 邀请后的 dev 手写答复-158";
const QA_REPLY_1 = "qa 对 ops 邀请的答复-158";
const CHAIN_Q = "chain-158：请依次点评交付清单";
const CHAIN_DEV = "dev 手写公开答复-xyz";
const AI_BODY = "qa AI 答复正文-158";
const DECLINE_Q = "独立问题-158-保留他人答案";
const KEEP_ANSWER = "dev 的公开答复-保留";
const TAB_Q = "双标签确认-158：请按轮次答复";
const DUP_TEXT = "双标签唯一公开答复-158";
const QA_D1 = "qa 的讨论答复-158";
const DEV_D2 = "dev 的讨论第二答-158";
const QA_D2 = "qa 的讨论第二答-158";
const CROSS_Q = "跨题问题-158-乙";
const CROSS_REPLY = "跨题人工答复-158";
const OFF_Q = "离线问题-158-甲";
const OFF_REPLY = "离线人工答复-158";
const CTL_Q = "控制问题-158：运营话题的协作控制";
const APPEND_TEXT = "补充要求文本A-158";
const REPLACE_TEXT = "替换后的要求B-158";
const REVOKE_Q = "撤权清屏-158-独有问题";
const REVOKE_DRAFT = "撤权前草稿-158";

type Headers = Record<string, string>;
type Device = { id: string; token: string };

const pg = await cluster("test-journey-" + randomUUID());
let browser: Browser | undefined;
let app: Awaited<ReturnType<typeof application>> | undefined;
let keepFresh: ReturnType<typeof setInterval> | undefined;
try {
  const tenant = "fixture";
  const tenantKey = "sample";
  const db = new Store(await pg.database("wb_room_journey"), tenant);
  try {
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    process.env.WB_ROOM_ENABLED = "true";
    process.env.WB_ROOM_COLLAB_V1 = "true";
    delete process.env.WB_ROOM_AGENTS_V2;

    const queue = new RoomQueue(db, tenantKey);
    const bridge = () => new BridgeQueue(db, tenantKey);
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows as any[];
    let roster = ["dev", "qa", "ops", "lead"];
    const originUrl = new URL("http://127.0.0.1:" + (await port()));
    const origin = originUrl.origin;
    const hostHeader = originUrl.host;
    app = await application({
      db,
      origin,
      demo: true,
      roomSource: { tenantKey, listMembers: async () => roster },
    });
    await app.listen({ host: "127.0.0.1", port: Number(originUrl.port) });

    const people = state.people as unknown as Record<string, { name: string }>;
    const personName = (uid: string) => people[uid].name;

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
    async function device(uid: string): Promise<Device> {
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
    const rpc = async (d: Device, payload: object, status = 200) => {
      assert(app, "app 应已启动");
      const res = await app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: hostHeader, authorization: "Bearer " + d.token },
        payload,
      });
      assert.equal(res.statusCode, status, res.body);
      return res.json() as any;
    };
    async function login(uid: string): Promise<Headers> {
      assert(app, "app 应已启动");
      const res = await app.inject({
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
      assert(app, "app 应已启动");
      const r = await app.inject({
        method: "POST",
        url: "/rooms/" + roomId + "/members",
        headers: h,
        payload,
      });
      assert.equal(r.statusCode, 200, r.body);
    }
    const freshDir = async () => {
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
        Date.now(),
      );
    };
    const freshAgents = async () => {
      await sql(
        "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1",
        tenant,
      );
    };
    const fresh = async () => {
      await freshDir();
      await freshAgents();
    };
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
      assert(app, "app 应已启动");
      const res = await app.inject({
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
    // 目录新鲜（lastSync 60s 内）是 web 访问与协作写入的前提；浏览器走查期间
    // 周期刷新目录与 Agent 心跳，避免长流程把房间拖入「目录不新鲜」的 404。
    let autoAgents = true;
    keepFresh = setInterval(() => {
      void (async () => {
        await freshDir();
        if (autoAgents) await freshAgents();
      })().catch(() => {});
    }, 8000);

    const devDevice = await device("dev");
    const qaDevice = await device("qa");
    const devHeaders = await login("dev");
    const qaHeaders = await login("qa");
    const opsHeaders = await login("ops");
    const leadHeaders = await login("lead");
    const otherHeaders = await login("other");
    const headersOf: Record<string, Headers> = {
      dev: devHeaders,
      qa: qaHeaders,
      ops: opsHeaders,
      lead: leadHeaders,
    };

    async function bindAgent(
      d: Device,
      roomId: string,
      alias: string,
      topicId?: string,
    ) {
      await fresh();
      const out = await rpc(d, {
        op: "room_agent_bind",
        roomId,
        agentsV2: true,
        alias,
        roleText: "复核",
        consent: true,
        mode: "review",
        ...(topicId ? { collabV1: true, topicId } : {}),
      });
      assert.equal(out.agentsV2, true);
      return out.agentId as string;
    }
    async function newTopicRow(roomId: string, title: string) {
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
    async function makeRoom(
      chat: string,
      owner: string,
      members: string[],
      observers: string[] = [],
    ) {
      const opened = await send("开房", owner, chat);
      const roomId = opened.roomId as string;
      assert(roomId, "开房应返回房间");
      // 「加入」只允许直接加入一人（总人数 < 2 且房间非托管）；其余成员由房主邀请。
      for (const [index, uid] of members.entries()) {
        if (uid === owner) continue;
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
      for (const uid of observers) {
        await manage(
          roomId,
          { action: "invite", uid, role: "observer" },
          headersOf[owner],
        );
        await manage(roomId, { action: "accept" }, headersOf[uid]);
      }
      const topic = defaultTopicId(tenant, roomId);
      await sql(
        `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
         SELECT tenant,id,$3,'默认话题',owner,1,'active',NULL,expires FROM room WHERE tenant=$1 AND id=$2
         ON CONFLICT DO NOTHING`,
        tenant,
        roomId,
        topic,
      );
      await fresh();
      return { roomId, topic };
    }
    async function pollAgent(roomId: string, d: Device, agentId: string) {
      await fresh();
      return rpc(d, {
        op: "room_agent_poll",
        roomId,
        agentsV2: true,
        agentId,
        collabV1: true,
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
      assert(await q.transition(chat, ref, members, "check", claimed.attempts));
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
    async function submit(
      roomId: string,
      headers: Headers,
      body: Record<string, unknown>,
    ) {
      await freshDir();
      return raw("POST", "/rooms/" + roomId + "/requests", headers, body);
    }
    const seqOf = async (roomId: string, text: string) =>
      (
        await sql(
          "SELECT seq FROM room_event WHERE tenant=$1 AND room=$2 AND text=$3 ORDER BY seq LIMIT 1",
          tenant,
          roomId,
          text,
        )
      )[0]?.seq as number | undefined;
    const eventCount = async (roomId: string, text: string) =>
      (
        await sql(
          "SELECT count(*)::int AS n FROM room_event WHERE tenant=$1 AND room=$2 AND text=$3",
          tenant,
          roomId,
          text,
        )
      )[0].n as number;
    const requestState = async (roomId: string) =>
      (
        await sql(
          "SELECT state FROM room_request WHERE tenant=$1 AND room=$2 ORDER BY created_at DESC,id DESC LIMIT 1",
          tenant,
          roomId,
        )
      )[0]?.state as string | undefined;

    // ---------- 0. /rooms/:id/requests 服务端语义（独立房间 api-chat） ----------
    const api = await makeRoom("api-chat", "ops", ["dev", "qa"], ["lead"]);
    const R0 = api.roomId;
    const topicR0 = api.topic;
    const apiBody = (over: Record<string, unknown> = {}) => ({
      topicId: topicR0,
      requestId: "api-" + randomBytes(6).toString("hex"),
      expectedRevision: 1,
      mode: "solo",
      question: "API 问题-158",
      targets: [{ uid: "qa" }],
      ...over,
    });
    // 开关关闭：POST 与既有读路由都是 404 空体
    delete process.env.WB_ROOM_COLLAB_V1;
    const offReq = await raw(
      "POST",
      "/rooms/" + R0 + "/requests",
      opsHeaders,
      apiBody({ expectedRevision: await rev(R0) }),
    );
    assert.equal(offReq.status, 404);
    assert.equal(offReq.raw, "", "开关关闭时 404 必须为空体");
    assert.equal(
      (await raw("GET", "/rooms/" + R0 + "/topics", opsHeaders)).status,
      404,
    );
    assert.equal(
      (await raw("GET", "/rooms/" + R0 + "/invitations", opsHeaders)).status,
      404,
    );
    process.env.WB_ROOM_COLLAB_V1 = "true";
    await freshDir();
    // 未登录与非成员：空 404，不泄露房间
    const anon = await raw(
      "POST",
      "/rooms/" + R0 + "/requests",
      { host: hostHeader, origin },
      apiBody({ expectedRevision: await rev(R0) }),
    );
    assert.equal(anon.status, 404);
    assert.equal(anon.raw, "");
    const outsider = await raw(
      "POST",
      "/rooms/" + R0 + "/requests",
      otherHeaders,
      apiBody({ expectedRevision: await rev(R0) }),
    );
    assert.equal(outsider.status, 404, outsider.raw);
    assert.equal(outsider.raw, "");
    // 严格 body：带 roomId、多余键、非法组合、空问题都是 400 空体
    const validRev = await rev(R0);
    for (const [label, over] of [
      ["自带 roomId", { roomId: R0 }],
      ["多余 agentsV2", { agentsV2: true }],
      ["多余 tid", { tid: "secret-topic" }],
      ["independent 只有 1 个目标", { mode: "independent" }],
      ["solo 带 rounds", { rounds: 2 }],
      ["duplicate targets", { targets: [{ uid: "qa" }, { uid: "qa" }] }],
      ["空问题", { question: "" }],
    ] as [string, Record<string, unknown>][]) {
      const bad = await submit(
        R0,
        opsHeaders,
        apiBody({ expectedRevision: validRev, ...over }),
      );
      assert.equal(bad.status, 400, label + " 应 400: " + bad.raw);
      assert.equal(bad.raw, "", label + " 400 应为空体");
    }
    // 目标校验：旁听只读、未入房成员、未送达来源、跨房话题、过期版本
    const observerTarget = await submit(
      R0,
      opsHeaders,
      apiBody({
        expectedRevision: validRev,
        mode: "solo",
        targets: [{ uid: "lead" }],
      }),
    );
    assert.equal(
      observerTarget.status,
      409,
      JSON.stringify(observerTarget.body),
    );
    assert.equal(observerTarget.body.result.code, "denied");
    assert.equal(observerTarget.body.gaps?.[0]?.reason, "observer");
    const nonMember = await submit(
      R0,
      opsHeaders,
      apiBody({
        expectedRevision: validRev,
        mode: "solo",
        targets: [{ uid: "new" }],
      }),
    );
    assert.equal(nonMember.status, 409);
    assert.equal(nonMember.body.result.code, "denied");
    assert.equal(nonMember.body.gaps?.[0]?.reason, "not_member");
    const noTopic = await submit(
      R0,
      opsHeaders,
      apiBody({ expectedRevision: validRev, topicId: randomUUID() }),
    );
    assert.equal(noTopic.status, 409);
    assert.equal(noTopic.body.result.code, "denied");
    const missingSource = await submit(
      R0,
      opsHeaders,
      apiBody({ expectedRevision: validRev, sourceSeq: 9999 }),
    );
    assert.equal(missingSource.status, 409);
    assert.equal(missingSource.body.result.code, "denied");
    assert.equal(missingSource.body.gaps?.[0]?.reason, "source_not_delivered");
    assert.equal(missingSource.body.gaps?.[0]?.index, -1);
    assert.equal(missingSource.body.gaps?.[0]?.uid, "ops");
    const stale = await submit(
      R0,
      opsHeaders,
      apiBody({ expectedRevision: validRev + 5 }),
    );
    assert.equal(stale.status, 409, JSON.stringify(stale.body));
    assert.equal(stale.body.result.code, "stale_revision");
    assert.equal(await eventCount(R0, "API 问题-158"), 0, "被拒请求无副作用");
    // 正常请求：200 {result.code:ok, seq, queued:false}，一条公开问题 + 每人类目标一条待办
    const rid1 = "api-ok-158";
    const okBody = apiBody({
      requestId: rid1,
      expectedRevision: validRev,
      mode: "independent",
      question: "API 邀请问题-158",
      targets: [{ uid: "dev" }, { uid: "qa" }],
      material: { text: "API 材料-158" },
    });
    const ok = await submit(R0, opsHeaders, okBody);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.result.code, "ok");
    assert.equal(ok.body.queued, false);
    assert.equal(ok.body.result.requestId, rid1);
    assert.equal(ok.body.result.roomId, R0);
    assert.equal(ok.body.result.topicId, topicR0);
    assert(Number.isInteger(ok.body.result.seq));
    const qSeq = ok.body.result.seq as number;
    assert.equal(await eventCount(R0, "API 邀请问题-158"), 1);
    const qRows = await sql(
      "SELECT seq,topic_id,source,kind,author_uid,actor FROM room_event WHERE tenant=$1 AND room=$2 AND text=$3",
      tenant,
      R0,
      "API 邀请问题-158",
    );
    assert.equal(qRows.length, 1);
    assert.equal(qRows[0].seq, qSeq);
    assert.equal(qRows[0].topic_id, topicR0);
    assert.equal(qRows[0].source, "web");
    assert.equal(qRows[0].kind, "question");
    assert.equal(qRows[0].author_uid, "ops");
    const invites = await sql(
      "SELECT id,owner_uid,state,public_seq,revision FROM room_invitation WHERE tenant=$1 AND room=$2 AND request_id=$3 ORDER BY owner_uid",
      tenant,
      R0,
      rid1,
    );
    assert.equal(invites.length, 2, "每个无 agentId 的目标各一条待办");
    assert.deepEqual(
      invites.map((row) => row.owner_uid),
      ["dev", "qa"],
    );
    assert.equal(invites[0].public_seq, qSeq);
    assert.equal(invites[0].state, "pending");
    // 待办列表只回本人
    const devInbox = await raw(
      "GET",
      "/rooms/" + R0 + "/invitations",
      devHeaders,
    );
    assert.equal(devInbox.status, 200, devInbox.raw);
    assert.equal(devInbox.body.invitations.length, 1);
    const devTodo = devInbox.body.invitations[0];
    assert.equal(devTodo.ownerUid, "dev");
    assert.equal(devTodo.publicSeq, qSeq);
    assert.equal(devTodo.state, "pending");
    assert(devTodo.actions.includes("reply"));
    assert(devTodo.actions.includes("useAgent"));
    assert(devTodo.actions.includes("decline"));
    assert.deepEqual(devInbox.body.waiting?.uid, "dev");
    const opsInbox = await raw(
      "GET",
      "/rooms/" + R0 + "/invitations",
      opsHeaders,
    );
    assert.equal(opsInbox.status, 200);
    assert.equal(
      opsInbox.body.invitations.filter((item: any) => item.requestId === rid1)
        .length,
      0,
      "发起人不应看到他人的待办",
    );
    // 同 requestId 同载荷：replayed，不重复写事件与待办
    const replay = await submit(R0, opsHeaders, okBody);
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.result.code, "replayed");
    assert.equal(replay.body.result.seq, qSeq);
    assert.equal(await eventCount(R0, "API 邀请问题-158"), 1);
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int AS n FROM room_invitation WHERE tenant=$1 AND room=$2 AND request_id=$3",
          tenant,
          R0,
          rid1,
        )
      )[0].n,
      2,
    );
    // 同 requestId 异载荷：conflict，无副作用
    const conflict = await submit(R0, opsHeaders, {
      ...okBody,
      question: "API 邀请问题-158（改）",
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.result.code, "conflict");
    assert.equal(await eventCount(R0, "API 邀请问题-158（改）"), 0);
    // 已有进行中的请求：新请求排队（queued:true，不新增公开事件）
    const queued = await submit(
      R0,
      opsHeaders,
      apiBody({
        requestId: "api-queued-158",
        expectedRevision: validRev,
        mode: "solo",
        question: "API 排队问题-158",
        targets: [{ uid: "qa" }],
      }),
    );
    assert.equal(queued.status, 200, JSON.stringify(queued.body));
    assert.equal(queued.body.result.code, "ok");
    assert.equal(queued.body.queued, true);
    assert.equal(queued.body.result.seq, undefined);
    assert.equal(await eventCount(R0, "API 排队问题-158"), 0);
    assert.equal(
      (
        await sql(
          "SELECT state FROM room_request WHERE tenant=$1 AND room=$2 AND request_id=$3",
          tenant,
          R0,
          "api-queued-158",
        )
      )[0].state,
      "draft",
    );
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int AS n FROM room_invitation WHERE tenant=$1 AND room=$2 AND request_id=$3",
          tenant,
          R0,
          "api-queued-158",
        )
      )[0].n,
      1,
    );
    // 来源校验：待送达事件（pending outbox）与跨题事件都拒绝并给出确定原因
    const holeSeq = (
      await sql(
        "UPDATE room SET next_seq=next_seq+1 WHERE tenant=$1 AND id=$2 RETURNING next_seq-1 AS seq",
        tenant,
        R0,
      )
    )[0].seq as number;
    await sql(
      `INSERT INTO room_event(tenant,room,seq,actor,kind,text,revision,source,topic_id,author_uid)
       VALUES($1,$2,$3,'A','answer','API 待送达事件-158',1,'web',$4,'dev')`,
      tenant,
      R0,
      holeSeq,
      topicR0,
    );
    await sql(
      `INSERT INTO room_outbox(tenant,room,id,revision,seq,text,uuid,category,channel)
       VALUES($1,$2,$3,1,$4,'API 待送达事件-158',$5,'answer','feishu')`,
      tenant,
      R0,
      randomUUID(),
      holeSeq,
      randomUUID(),
    );
    const pendingSource = await submit(
      R0,
      opsHeaders,
      apiBody({ expectedRevision: validRev, sourceSeq: holeSeq }),
    );
    assert.equal(pendingSource.status, 409);
    assert.equal(pendingSource.body.result.code, "denied");
    assert.equal(pendingSource.body.gaps?.[0]?.reason, "source_not_delivered");
    const topicB0 = await newTopicRow(R0, "API 附加话题");
    const otherTopicEvent = await submit(
      R0,
      opsHeaders,
      apiBody({
        requestId: "api-other-topic-158",
        expectedRevision: validRev,
        topicId: topicB0,
        question: "API 另一话题问题-158",
      }),
    );
    assert.equal(
      otherTopicEvent.status,
      200,
      JSON.stringify(otherTopicEvent.body),
    );
    assert.equal(otherTopicEvent.body.queued, true, "仍有进行中请求时应排队");
    assert.equal(await eventCount(R0, "API 另一话题问题-158"), 0);
    const crossSource = await submit(
      R0,
      opsHeaders,
      apiBody({
        expectedRevision: await rev(R0),
        topicId: topicB0,
        sourceSeq: qSeq,
      }),
    );
    assert.equal(crossSource.status, 409, JSON.stringify(crossSource.body));
    assert.equal(crossSource.body.result.code, "denied");
    assert.equal(crossSource.body.gaps?.[0]?.reason, "source_topic_mismatch");
    // GET /topics 返回默认题（owner 为房主）
    const topics0 = await raw("GET", "/rooms/" + R0 + "/topics", opsHeaders);
    assert.equal(topics0.status, 200, topics0.raw);
    const defaultTopicRow = topics0.body.topics.find(
      (item: any) => item.topicId === topicR0,
    );
    assert(defaultTopicRow, "应包含默认话题");
    assert.equal(defaultTopicRow.title, "默认话题");
    assert.equal(defaultTopicRow.ownerUid, "ops");
    console.log("服务端 /rooms/:id/requests 语义通过");

    browser = await chromium.launch({
      executablePath: [
        process.env.WB_BROWSER,
        "C:/Program Files/Google/Chrome/Application/chrome.exe",
        "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
        "/usr/bin/chromium",
      ].find((item): item is string => !!item && existsSync(item)),
      headless: true,
    });
    mkdirSync(".artifacts", { recursive: true });

    // ---------- 浏览器走查（真实页面 + 真实后端） ----------
    type Kit = { page: Page; context: BrowserContext; errors: string[] };
    const kits: Kit[] = [];
    async function newKit(
      width = 1440,
      height = 900,
      shared?: BrowserContext,
    ): Promise<Kit> {
      const context =
        shared ??
        (await browser!.newContext({
          viewport: { width, height },
          locale: "zh-CN",
          serviceWorkers: "block",
        }));
      const page = await context.newPage();
      if (shared) await page.setViewportSize({ width, height });
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.route("**/*", (route) =>
        route
          .request()
          .url()
          .startsWith(origin + "/")
          ? route.continue()
          : route.abort(),
      );
      page.setDefaultTimeout(10000);
      const kit = { page, context, errors };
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
    async function enterRooms(kit: Kit, roomId: string) {
      const { page } = kit;
      await page.getByRole("button", { name: "协作室", exact: true }).click();
      await chooseRoom(kit, roomId);
    }
    async function chooseRoom(kit: Kit, roomId: string) {
      const { page } = kit;
      const picker = page.getByLabel("选择房间");
      await picker.waitFor();
      await page
        .locator('select[aria-label="选择房间"] option[value="' + roomId + '"]')
        .waitFor({ state: "attached" });
      if ((await picker.inputValue()) !== roomId)
        await picker.selectOption(roomId);
      await page.locator('nav[aria-label="话题"]').waitFor();
    }
    async function chooseTopic(kit: Kit, topicId: string) {
      const { page } = kit;
      await page
        .locator(
          'select[aria-label="选择话题"] option[value="' + topicId + '"]',
        )
        .waitFor({ state: "attached" });
      await page.getByLabel("选择话题").selectOption(topicId);
    }
    async function shot(page: Page, file: string) {
      const width = await page.evaluate(() => ({
        client: document.documentElement.clientWidth,
        scroll: document.documentElement.scrollWidth,
      }));
      assert(
        width.scroll <= width.client + 1,
        file + " 横向溢出: " + JSON.stringify(width),
      );
      await page.screenshot({
        path: ".artifacts/" + file + ".png",
        fullPage: true,
      });
    }
    const articleOf = (kit: Kit, text: string) =>
      kit.page
        .locator("section.rooms-inbox article.rooms-todo")
        .filter({ hasText: text })
        .first();
    async function replyIn(
      kit: Kit,
      articleText: string,
      answer: string,
      attempts = 3,
    ) {
      const { page } = kit;
      const article = articleOf(kit, articleText);
      await article.waitFor();
      await article.getByLabel("公开回复").fill(answer);
      for (let i = 0; i < attempts; i++) {
        const asked = page.waitForResponse(
          (r) =>
            r.url().includes("/invitations/") && r.url().endsWith("/actions"),
        );
        await article.getByRole("button", { name: "公开发布回复" }).click();
        const res = await asked;
        const body = (await res.json()) as any;
        if (
          res.status() === 200 &&
          ["ok", "replayed"].includes(body?.result?.code)
        )
          return body;
        if (res.status() === 409 && body?.result?.code === "stale_revision") {
          await page.waitForTimeout(3600);
          continue;
        }
        throw new Error(
          "reply failed: " + res.status() + " " + JSON.stringify(body),
        );
      }
      throw new Error("reply retries exhausted");
    }
    const phaseNames: Record<string, string> = {
      generating: "生成中",
      previewing: "预览中",
      submitted: "已提交待送达",
      delivered: "已送达",
    };
    const outcomeNames: Record<string, string> = {
      continued: "从下一次生成生效",
      kept: "当前草稿保留，追加从下一次生效",
      recorded: "已记录，不改写已提交或已送达",
      reissued: "已作废旧内容并重做一次",
      discarded: "已作废草稿并重做一次",
      uncertain: "回执不明，先核对原回执",
      preserved: "已送达内容保留",
      paused: "已暂停",
      cancelled: "已取消",
    };
    const noticeText = (receipt: any) =>
      "从「" +
      phaseNames[receipt.phase] +
      "」阶段生效：" +
      outcomeNames[receipt.outcome] +
      "；剩余次数：" +
      receipt.remainingTurns +
      "；说明：" +
      receipt.notice;
    const matrix = (action: string, phase: string) =>
      (controlMatrix as any)[action][phase].code as string;
    async function controlOp(
      kit: Kit,
      label: string,
      fill?: { label: string; text: string },
      attempts = 3,
    ) {
      const { page } = kit;
      for (let i = 0; i < attempts; i++) {
        if (fill) await page.getByLabel(fill.label).fill(fill.text);
        const asked = page.waitForResponse(
          (r) =>
            r.url().endsWith("/controls") && r.request().method() === "POST",
        );
        await page.getByRole("button", { name: label, exact: true }).click();
        const res = await asked;
        const body = (await res.json()) as any;
        if (res.status() === 200) return { status: res.status(), body };
        if (res.status() === 409 && body?.result?.code === "stale_revision") {
          await page.waitForTimeout(3600);
          continue;
        }
        return { status: res.status(), body };
      }
      throw new Error("control " + label + " 重试仍失败");
    }
    const controlNoticeOf = async (kit: Kit) => {
      const loc = kit.page.locator(".rooms-controls p[role=status]");
      await loc.waitFor();
      return loc.innerText();
    };
    const eventKinds = async (roomId: string, kind: string, text: string) =>
      (
        await sql(
          "SELECT seq FROM room_event WHERE tenant=$1 AND room=$2 AND kind=$3 AND text=$4",
          tenant,
          roomId,
          kind,
          text,
        )
      ).length;
    const roomState = async (roomId: string) =>
      (
        await sql(
          "SELECT state FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          roomId,
        )
      )[0].state as string;
    const requestByTopic = async (roomId: string, topicId: string) =>
      (
        await sql(
          "SELECT request_id,state FROM room_request WHERE tenant=$1 AND room=$2 AND topic_id=$3 ORDER BY created_at DESC,id DESC LIMIT 1",
          tenant,
          roomId,
          topicId,
        )
      )[0] as { request_id: string; state: string } | undefined;

    // ===== 房间 A：journey-chat（dev 房主，qa/ops 成员，lead 旁听；qa 绑定 Agent D） =====
    const J = (await makeRoom("journey-chat", "dev", ["qa", "ops"], ["lead"]))
      .roomId;
    const Jtopic = defaultTopicId(tenant, J);
    const qaAgentD = await bindAgent(qaDevice, J, "D");
    const devKit = await newKit(1440, 900);
    await signIn(devKit, "dev");
    await enterRooms(devKit, J);
    const opsKit = await newKit(1440, 900);
    await signIn(opsKit, "ops");
    await enterRooms(opsKit, J);
    const qaKit = await newKit(1440, 900);
    await signIn(qaKit, "qa");
    await enterRooms(qaKit, J);

    // ----- (1) 初始界面、待办与公开回复、引用事件、预填、话题草稿与切换 -----
    for (const kit of [devKit, opsKit, qaKit]) {
      await kit.page
        .locator('nav[aria-label="话题"] select[aria-label="选择话题"]')
        .waitFor();
      await kit.page.getByRole("button", { name: "＋新建话题" }).waitFor();
      await kit.page.getByRole("button", { name: "查看列表" }).waitFor();
    }
    const status0 = await opsKit.page
      .locator(".rooms-collab-status")
      .innerText();
    assert(status0.includes("当前没有待人工回应的轮次"), status0);
    assert(status0.includes("当前无需你操作"), status0);
    assert(status0.includes("问题：网页成员 + 飞书群（全群可见）"), status0);
    assert(status0.includes("答复：网页成员 + 飞书群（全群可见）"), status0);
    const topicOptions0 = await opsKit.page
      .locator('select[aria-label="选择话题"] option')
      .allInnerTexts();
    assert(
      topicOptions0.includes("默认话题（进行中）"),
      topicOptions0.join("|"),
    );
    // 初始空态：无待办提示
    await devKit.page
      .getByText("当前没有需要你处理的邀请；新邀请会出现在这里")
      .waitFor();

    // ops 发起给 dev 的 solo 提问 → dev 的待办 → dev 本人公开回复
    const q0 = await submit(J, opsHeaders, {
      topicId: Jtopic,
      requestId: "journey-q0-158",
      expectedRevision: await rev(J),
      mode: "solo",
      question: Q0,
      targets: [{ uid: "dev" }],
    });
    assert.equal(q0.status, 200, JSON.stringify(q0.body));
    const q0Seq = q0.body.result.seq as number;
    const devTodo0 = articleOf(devKit, Q0);
    await devTodo0.waitFor();
    const devTodo0Text = await devTodo0.innerText();
    assert(devTodo0Text.includes("待办 · #" + q0Seq), devTodo0Text);
    assert(devTodo0Text.includes("话题：默认话题"), devTodo0Text);
    assert(devTodo0Text.includes("待处理"), devTodo0Text);
    assert(devTodo0Text.includes("到期"), devTodo0Text);
    assert(devTodo0Text.includes("来源："), devTodo0Text);
    assert(devTodo0Text.includes("公开回复会立即公开"), devTodo0Text);
    await devKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "等待本人操作" })
      .waitFor();
    await opsKit.page
      .locator("section.rooms-inbox > p[role=status]")
      .filter({ hasText: "等待 dev" })
      .waitFor();
    await opsKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "等待 dev" })
      .waitFor();
    const reply0 = await replyIn(devKit, Q0, A0);
    assert.equal(reply0.result.outcome, "replied");
    await devKit.page
      .locator("section.rooms-inbox > p[role=status]")
      .filter({ hasText: "已发布（#" + reply0.result.seq + "）" })
      .waitFor();
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(A0, { exact: true })
      .waitFor();
    assert.equal((await requestByTopic(J, Jtopic))?.state, "completed");

    // ops 引用 dev 的公开答复：材料预填、引用条、焦点、未编辑预填随模式/对象变化
    await opsKit.page
      .getByRole("button", { name: "用这条提问 #" + reply0.result.seq })
      .click();
    const opsQuestion = opsKit.page.getByLabel("协作问题");
    const opsMaterial = opsKit.page.getByLabel("协作材料");
    await opsKit.page.locator(".rooms-request-ref").waitFor();
    for (let i = 0; i < 20; i++) {
      if ((await opsMaterial.inputValue()) === A0) break;
      await opsKit.page.waitForTimeout(150);
    }
    assert.equal(await opsMaterial.inputValue(), A0);
    assert(
      (await opsKit.page.locator(".rooms-request-ref").innerText()).includes(
        "引用事件 #" + reply0.result.seq,
      ),
    );
    assert.equal(
      await opsKit.page.evaluate(
        () => document.activeElement?.getAttribute("aria-label") ?? "",
      ),
      "协作问题",
    );
    assert.equal(await opsQuestion.inputValue(), "请 对象 回答：" + A0);
    await opsKit.page.getByLabel("对象 dev").check();
    assert.equal(await opsQuestion.inputValue(), "请 dev 回答：" + A0);
    await opsKit.page.getByLabel("协作模式").selectOption("independent");
    assert.equal(await opsQuestion.inputValue(), "请 dev 各自回答：" + A0);
    await opsKit.page.getByLabel("对象 qa").check();
    assert.equal(await opsQuestion.inputValue(), "请 dev、qa 各自回答：" + A0);
    // 用户编辑后，切换模式与对象不再改写
    await opsQuestion.fill(CUSTOM_Q);
    await opsKit.page.getByLabel("协作模式").selectOption("solo");
    assert.equal(await opsQuestion.inputValue(), CUSTOM_Q);
    await opsKit.page.getByLabel("对象 qa").uncheck();
    assert.equal(await opsQuestion.inputValue(), CUSTOM_Q);
    // 取消引用：引用条消失、材料保留
    await opsKit.page.getByRole("button", { name: "取消引用" }).click();
    assert.equal(await opsKit.page.locator(".rooms-request-ref").count(), 0);
    assert.equal(await opsMaterial.inputValue(), A0);
    await opsMaterial.fill("");
    // 新建话题：标题默认取问题首行；长标题（120 字）创建并带入草稿
    await opsKit.page.getByRole("button", { name: "＋新建话题" }).click();
    const titleInput = opsKit.page.getByLabel("新话题标题");
    await titleInput.waitFor();
    assert.equal(await titleInput.inputValue(), CUSTOM_Q);
    assert.equal(
      await opsKit.page.evaluate(
        () => document.activeElement?.getAttribute("aria-label") ?? "",
      ),
      "新话题标题",
    );
    await titleInput.fill(LONG_TITLE);
    const created = opsKit.page.waitForResponse(
      (r) => r.url().endsWith("/topics") && r.request().method() === "POST",
    );
    await opsKit.page
      .getByRole("button", { name: "创建话题", exact: true })
      .click();
    const createdRes = await created;
    assert.equal(createdRes.status(), 200);
    const createdBody = (await createdRes.json()) as any;
    assert.equal(createdBody.code, "ok");
    const topicO = createdBody.topicId as string;
    assert(topicO && topicO !== Jtopic);
    await opsKit.page
      .locator(".rooms-request-form p[role=status]")
      .filter({ hasText: "已创建话题：" + LONG_TITLE })
      .waitFor();
    await opsKit.page
      .locator('select[aria-label="选择话题"] option[value="' + topicO + '"]')
      .waitFor({ state: "attached" });
    assert.equal(await opsKit.page.getByLabel("选择话题").inputValue(), topicO);
    assert.equal(await opsQuestion.inputValue(), CUSTOM_Q);
    // 长标题不截断省略：可见区域无横向溢出
    const titleFit = await opsKit.page.evaluate(() => {
      const pick = document.querySelector(
        'select[aria-label="选择话题"]',
      ) as HTMLElement;
      const style = getComputedStyle(pick);
      return {
        overflow: pick.scrollWidth - pick.clientWidth,
        nowrap:
          style.whiteSpace === "nowrap" || style.textOverflow === "ellipsis",
      };
    });
    assert(
      titleFit.overflow <= 1,
      "话题下拉横向溢出 " + JSON.stringify(titleFit),
    );
    assert.equal(titleFit.nowrap, false, "话题标题不应省略截断");
    await opsQuestion.fill(DRAFT_O);
    // 列表视图：当前项、切回原题后草稿保留且焦点回到触发按钮
    await opsKit.page.getByRole("button", { name: "查看列表" }).click();
    const topicList = opsKit.page.locator(
      'section.rooms-topic-list[aria-label="话题列表"]',
    );
    await topicList.waitFor();
    const listButtons = topicList.locator("button.rooms-topic");
    assert((await listButtons.count()) >= 2);
    const currentTopicBtn = topicList.locator(
      'button.rooms-topic[aria-current="true"]',
    );
    assert(
      (await currentTopicBtn.innerText()).includes(LONG_TITLE),
      await currentTopicBtn.innerText(),
    );
    await opsKit.page
      .getByText("选择任一条回到原题继续编辑；未提交的草稿会保留。")
      .waitFor();
    // 长标题在列表项内换行、不溢出、不省略
    const listFit = await currentTopicBtn.evaluate((el) => {
      const style = getComputedStyle(el);
      return {
        overflow: el.scrollWidth - el.clientWidth,
        nowrap:
          style.whiteSpace === "nowrap" || style.textOverflow === "ellipsis",
      };
    });
    assert(listFit.overflow <= 1, "话题列表项溢出 " + JSON.stringify(listFit));
    assert.equal(listFit.nowrap, false, "列表项标题不应省略截断");
    const backButton = opsKit.page.getByRole("button", { name: "切回原题" });
    await backButton.click();
    await opsKit.page.locator(".rooms-request-form").waitFor();
    assert.equal(await opsQuestion.inputValue(), DRAFT_O);
    assert.equal(
      await opsKit.page.evaluate(
        () => document.activeElement?.textContent ?? "",
      ),
      "查看列表",
    );
    // ＋新建话题 → 取消：焦点回到触发按钮；标题默认取当前问题
    await opsKit.page.getByRole("button", { name: "＋新建话题" }).click();
    await titleInput.waitFor();
    assert.equal(await titleInput.inputValue(), LONG_TITLE);
    await opsKit.page
      .getByRole("button", { name: "取消", exact: true })
      .click();
    await opsKit.page
      .getByText("请先创建话题，再发出邀请")
      .waitFor({ state: "detached" })
      .catch(() => {});
    assert.equal(
      await opsKit.page.evaluate(
        () => document.activeElement?.textContent ?? "",
      ),
      "＋新建话题",
    );
    // 切回默认话题：原草稿恢复；再切回新话题：第二版草稿恢复
    await opsKit.page.getByLabel("选择话题").selectOption(Jtopic);
    await opsQuestion.waitFor();
    await opsKit.page
      .locator('textarea[aria-label="协作问题"]')
      .filter({ hasNotText: "不会出现" })
      .first()
      .waitFor();
    for (let i = 0; i < 20; i++) {
      if ((await opsQuestion.inputValue()) === CUSTOM_Q) break;
      await opsKit.page.waitForTimeout(200);
    }
    assert.equal(await opsQuestion.inputValue(), CUSTOM_Q);
    await opsKit.page.getByLabel("选择话题").selectOption(topicO);
    for (let i = 0; i < 20; i++) {
      if ((await opsQuestion.inputValue()) === DRAFT_O) break;
      await opsKit.page.waitForTimeout(200);
    }
    assert.equal(await opsQuestion.inputValue(), DRAFT_O);
    // 发出协作邀请：各自一次（dev、qa）
    await opsKit.page.getByLabel("协作模式").selectOption("independent");
    await opsKit.page.getByLabel("对象 qa").check();
    assert.equal(await opsQuestion.inputValue(), DRAFT_O);
    assert(
      await opsKit.page
        .getByRole("button", { name: "发出协作邀请" })
        .isEnabled(),
      "表单应可提交",
    );
    const reqAsk = opsKit.page.waitForResponse(
      (r) => r.url().endsWith("/requests") && r.request().method() === "POST",
    );
    await opsKit.page.getByRole("button", { name: "发出协作邀请" }).click();
    const reqRes = await reqAsk;
    const reqBody = (await reqRes.json()) as any;
    assert.equal(reqRes.status(), 200, JSON.stringify(reqBody));
    assert.equal(reqBody.result.code, "ok");
    assert.equal(reqBody.queued, false);
    await opsKit.page
      .locator(".rooms-request-form p[role=status]")
      .filter({ hasText: "已发出邀请，等待 dev、qa 回应" })
      .waitFor();
    assert.equal(await opsQuestion.inputValue(), "请 对象 各自回答");
    assert.equal(
      await opsKit.page.getByLabel("协作模式").inputValue(),
      "independent",
    );
    assert.equal(await opsKit.page.getByLabel("对象 qa").isChecked(), false);
    // dev 的新待办：话题为新话题、原文在时间线；状态条提示需要本人处理
    const devTodo1 = articleOf(devKit, LONG_TITLE.slice(0, 10));
    await devTodo1.waitFor();
    const devTodo1Text = await devTodo1.innerText();
    assert(
      devTodo1Text.includes("原文请在公开时间线查看 #" + reqBody.result.seq),
      devTodo1Text,
    );
    assert(devTodo1Text.includes("待处理"), devTodo1Text);
    await devKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "需要你处理" })
      .waitFor();
    await devKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "等待本人操作" })
      .waitFor();
    await opsKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "等待 dev" })
      .waitFor();
    await shot(devKit.page, "rooms-journey-1440");
    // dev、qa 各自本人回复 → 请求完成
    await replyIn(devKit, LONG_TITLE.slice(0, 10), DEV_REPLY_1);
    const qaTodo1 = articleOf(qaKit, LONG_TITLE.slice(0, 10));
    await qaTodo1.waitFor();
    await replyIn(qaKit, LONG_TITLE.slice(0, 10), QA_REPLY_1);
    for (let i = 0; i < 25; i++) {
      if ((await requestByTopic(J, topicO))?.state === "completed") break;
      await opsKit.page.waitForTimeout(200);
    }
    assert.equal((await requestByTopic(J, topicO))?.state, "completed");
    // 两位回答都在新话题的公开时间线里
    await chooseTopic(devKit, topicO);
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(DEV_REPLY_1, { exact: true })
      .waitFor();
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(QA_REPLY_1, { exact: true })
      .waitFor();
    await chooseTopic(devKit, Jtopic);
    await chooseTopic(opsKit, Jtopic);
    await chooseTopic(qaKit, Jtopic);
    console.log("(1) 话题内邀请、草稿、引用与切换通过");

    // ----- (2) 顺序点评：先手写，再交给本人 AI 回应并公开 -----
    const topicC = await newTopicRow(J, "顺序点评话题-158");
    const chain = await submit(J, opsHeaders, {
      topicId: topicC,
      requestId: "journey-chain-158",
      expectedRevision: await rev(J),
      mode: "chain",
      question: CHAIN_Q,
      targets: [{ uid: "dev" }, { uid: "qa" }],
    });
    assert.equal(chain.status, 200, JSON.stringify(chain.body));
    assert.equal(chain.body.result.code, "ok");
    assert.equal(chain.body.queued, false);
    await chooseTopic(devKit, topicC);
    await chooseTopic(qaKit, topicC);
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(CHAIN_Q, { exact: true })
      .waitFor();
    await qaKit.page
      .locator("section.rooms-inbox article.rooms-todo")
      .filter({ hasText: CHAIN_Q })
      .first()
      .waitFor();
    await replyIn(devKit, CHAIN_Q, CHAIN_DEV);
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(CHAIN_DEV, { exact: true })
      .waitFor();
    const qaChainTodo = articleOf(qaKit, CHAIN_Q);
    await qaChainTodo
      .locator('.rooms-todo-agent p[role="status"]')
      .filter({ hasText: "已就绪：我的 Codex" })
      .waitFor();
    await fresh();
    const used = qaKit.page.waitForResponse(
      (r) => r.url().includes("/invitations/") && r.url().endsWith("/actions"),
    );
    await qaChainTodo.getByRole("button", { name: "用我的 AI" }).click();
    const usedRes = await used;
    const usedBody = (await usedRes.json()) as any;
    assert.equal(usedRes.status(), 200, JSON.stringify(usedBody));
    assert.equal(usedBody.result.code, "ok");
    await qaKit.page
      .locator("section.rooms-inbox > p[role=status]")
      .filter({ hasText: "已交给你的 AI 回应（仍可本人回复或撤回）" })
      .waitFor();
    const polled = await pollAgent(J, qaDevice, qaAgentD);
    assert(
      polled.job,
      "qa 的 Agent 应领取到顺序点评第二棒: " + JSON.stringify(polled),
    );
    const chainJob = polled.job;
    assert(
      chainJob.events.some((item: any) =>
        String(item.text).includes(CHAIN_DEV),
      ),
      "第二棒输入应包含上一位已公开答复: " + JSON.stringify(chainJob.events),
    );
    await resultRpc(J, qaDevice, qaAgentD, chainJob, {
      status: "ok",
      text: AI_BODY,
    });
    const deliveredText = await finishOutbox(
      J,
      chainJob.jobId,
      "journey-chat",
      roster,
    );
    assert(
      deliveredText && deliveredText.includes(AI_BODY),
      "AI 送达文本: " + String(deliveredText),
    );
    const aiRows = await sql(
      "SELECT kind,text,source,actor FROM room_event WHERE tenant=$1 AND room=$2 AND text LIKE $3",
      tenant,
      J,
      "%" + AI_BODY + "%",
    );
    assert.equal(aiRows.length, 1);
    assert.equal(aiRows[0].text, "【D · Codex】\n" + AI_BODY);
    assert.equal(aiRows[0].kind, "answer");
    await qaKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(AI_BODY, { exact: false })
      .waitFor();
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(AI_BODY, { exact: false })
      .waitFor();
    assert.equal((await requestByTopic(J, topicC))?.state, "completed");
    console.log("(2) 顺序点评先手写后 AI 通过");

    // ----- (4) 同人两标签对同一待办重复确认：只发布一次 -----
    const tab = await submit(J, opsHeaders, {
      topicId: topicC,
      requestId: "journey-tab-158",
      expectedRevision: await rev(J),
      mode: "solo",
      question: TAB_Q,
      targets: [{ uid: "dev" }],
    });
    assert.equal(tab.status, 200, JSON.stringify(tab.body));
    assert.equal(tab.body.result.code, "ok");
    const tabTwo = await newKit(1440, 900, devKit.context);
    await tabTwo.page.goto(origin);
    await tabTwo.page.locator(".compactHero h1").waitFor();
    await enterRooms(tabTwo, J);
    await chooseTopic(tabTwo, topicC);
    const todoA = articleOf(devKit, TAB_Q);
    const todoB = articleOf(tabTwo, TAB_Q);
    await todoA.waitFor();
    await todoB.waitFor();
    await todoA.getByLabel("公开回复").fill(DUP_TEXT);
    await todoB.getByLabel("公开回复").fill(DUP_TEXT);
    const sentA: string[] = [];
    const sentB: string[] = [];
    const capture = (page: Page, into: string[]) =>
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url().includes("/invitations/")) {
          try {
            const id = JSON.parse(r.postData() ?? "{}").requestId;
            if (typeof id === "string") into.push(id);
          } catch {}
        }
      });
    capture(devKit.page, sentA);
    capture(tabTwo.page, sentB);
    const askedA = devKit.page.waitForResponse(
      (r) => r.url().includes("/invitations/") && r.url().endsWith("/actions"),
    );
    const askedB = tabTwo.page.waitForResponse(
      (r) => r.url().includes("/invitations/") && r.url().endsWith("/actions"),
    );
    // 真实并发：两个标签几乎同时点下「公开发布回复」，并人为拖慢响应，
    // 让两边都先算好同一待办的幂等 requestId 再得到回执。
    const slowActions = async (route: Route) => {
      if (
        route.request().method() === "POST" &&
        route.request().url().endsWith("/actions")
      )
        await new Promise((resolve) => setTimeout(resolve, 350));
      await route.continue();
    };
    await devKit.page.route("**/invitations/*/actions", slowActions);
    await tabTwo.page.route("**/invitations/*/actions", slowActions);
    const pressPublish = (page: Page) =>
      page.evaluate((q) => {
        const art = Array.from(
          document.querySelectorAll("section.rooms-inbox article.rooms-todo"),
        ).find((item) => item.textContent?.includes(q));
        const button = Array.from(art?.querySelectorAll("button") ?? []).find(
          (item) => item.textContent?.includes("公开发布回复"),
        );
        button?.click();
      }, TAB_Q);
    await Promise.all([pressPublish(devKit.page), pressPublish(tabTwo.page)]);
    const [resA, resB] = await Promise.all([askedA, askedB]);
    await devKit.page.unroute("**/invitations/*/actions", slowActions);
    await tabTwo.page.unroute("**/invitations/*/actions", slowActions);
    const bodyA = (await resA.json()) as any;
    const bodyB = (await resB.json()) as any;
    assert.equal(resA.status(), 200, JSON.stringify(bodyA));
    assert.equal(resB.status(), 200, JSON.stringify(bodyB));
    assert(["ok", "replayed"].includes(bodyA.result.code));
    assert(["ok", "replayed"].includes(bodyB.result.code));
    assert(bodyA.result.seq && bodyA.result.seq === bodyB.result.seq);
    assert(
      sentA.some((id) => sentB.includes(id)),
      "两标签应共用同一待办幂等 requestId: " + JSON.stringify([sentA, sentB]),
    );
    const noteA = devKit.page
      .locator("section.rooms-inbox > p[role=status]")
      .filter({ hasText: "#" + bodyA.result.seq });
    const noteB = tabTwo.page
      .locator("section.rooms-inbox > p[role=status]")
      .filter({ hasText: "#" + bodyA.result.seq });
    await noteA.waitFor();
    await noteB.waitFor();
    const textA = await noteA.innerText();
    const textB = await noteB.innerText();
    assert(/已发布(过)?（#\d+）/.test(textA), textA);
    assert(/已发布(过)?（#\d+）/.test(textB), textB);
    assert(textA.includes("#" + bodyA.result.seq), textA);
    assert(textB.includes("#" + bodyB.result.seq), textB);
    assert.equal(await eventCount(J, DUP_TEXT), 1, "同一待办只发布一次");
    assert.equal((await requestByTopic(J, topicC))?.state, "completed");
    await tabTwo.page.close();
    console.log("(4) 两标签重复确认只发布一次通过");

    // ----- (6) 跨题 / 离线不能调用 AI，但可本人手写 -----
    const topicX = await newTopicRow(J, "跨题绑定话题-158");
    // 跨题：dev 的 Agent E 在线但只绑定到另一个话题 topicX；
    // 请求发在 topicC 上，网页不得据此改用 AI。
    const devAgentE = await bindAgent(devDevice, J, "E", topicX);
    assert(devAgentE && devAgentE !== qaAgentD);
    const cross = await submit(J, opsHeaders, {
      topicId: topicC,
      requestId: "journey-cross-158",
      expectedRevision: await rev(J),
      mode: "solo",
      question: CROSS_Q,
      targets: [{ uid: "dev" }],
    });
    assert.equal(cross.status, 200, JSON.stringify(cross.body));
    assert.equal(cross.body.result.code, "ok");
    const devCross = articleOf(devKit, CROSS_Q);
    await devCross.waitFor();
    await devCross
      .getByText("没有可用 AI：设备离线", { exact: false })
      .waitFor();
    assert(
      await devCross.getByRole("button", { name: "用我的 AI" }).isDisabled(),
      "跨题时用我的 AI 必须禁用",
    );
    assert.equal(
      await devCross.getByRole("link", { name: "查看我的绑定" }).count(),
      1,
    );
    assert.equal(
      await devCross.getByRole("button", { name: "重新核对 AI 就绪" }).count(),
      1,
    );
    const inboxDev = await raw(
      "GET",
      "/rooms/" + J + "/invitations",
      devHeaders,
    );
    const crossTodo = inboxDev.body.invitations.find(
      (item: any) => item.requestId === "journey-cross-158",
    );
    assert(crossTodo, "dev 应有跨题待办");
    const forcedCross = await raw(
      "POST",
      "/rooms/" + J + "/invitations/" + crossTodo.todoId + "/actions",
      devHeaders,
      {
        requestId: randomUUID(),
        expectedRevision: crossTodo.revision,
        action: "useAgent",
      },
    );
    assert.equal(forcedCross.status, 409, forcedCross.raw);
    assert.equal(forcedCross.body.result.code, "denied");
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int AS n FROM room_job WHERE tenant=$1 AND room=$2 AND agent_id=$3",
          tenant,
          J,
          devAgentE,
        )
      )[0].n,
      0,
      "被拒的 useAgent 不得建 job",
    );
    await replyIn(devKit, CROSS_Q, CROSS_REPLY);
    for (let i = 0; i < 25; i++) {
      if ((await requestByTopic(J, topicC))?.state === "completed") break;
      await devKit.page.waitForTimeout(200);
    }
    assert.equal((await requestByTopic(J, topicC))?.state, "completed");
    // 离线：qa 的 Agent D 心跳过期（2 分钟前）；同样禁用，恢复心跳后可重新核对
    autoAgents = false;
    await sql(
      "UPDATE room_agent SET seen=clock_timestamp()-interval '2 minutes' WHERE tenant=$1 AND room=$2 AND agent_id=$3",
      tenant,
      J,
      qaAgentD,
    );
    const off = await submit(J, opsHeaders, {
      topicId: topicC,
      requestId: "journey-off-158",
      expectedRevision: await rev(J),
      mode: "solo",
      question: OFF_Q,
      targets: [{ uid: "qa" }],
    });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    assert.equal(off.body.result.code, "ok");
    const qaOff = articleOf(qaKit, OFF_Q);
    await qaOff.waitFor();
    await qaOff.getByText("没有可用 AI：设备离线", { exact: false }).waitFor();
    assert(await qaOff.getByRole("button", { name: "用我的 AI" }).isDisabled());
    const inboxQa = await raw("GET", "/rooms/" + J + "/invitations", qaHeaders);
    const offTodo = inboxQa.body.invitations.find(
      (item: any) => item.requestId === "journey-off-158",
    );
    assert(offTodo, "qa 应有离线待办");
    const forcedOff = await raw(
      "POST",
      "/rooms/" + J + "/invitations/" + offTodo.todoId + "/actions",
      qaHeaders,
      {
        requestId: randomUUID(),
        expectedRevision: offTodo.revision,
        action: "useAgent",
      },
    );
    assert.equal(forcedOff.status, 409, forcedOff.raw);
    assert.equal(forcedOff.body.result.code, "denied");
    assert.equal(
      (
        await sql(
          "SELECT count(*)::int AS n FROM room_job WHERE tenant=$1 AND room=$2 AND agent_id=$3 AND request=(SELECT id FROM room_request WHERE tenant=$1 AND room=$2 AND request_id=$4)",
          tenant,
          J,
          qaAgentD,
          "journey-off-158",
        )
      )[0].n,
      0,
      "离线被拒的 useAgent 不得建 job",
    );
    autoAgents = true;
    await freshAgents();
    await qaOff.getByRole("button", { name: "重新核对 AI 就绪" }).click();
    await qaOff
      .locator('.rooms-todo-agent p[role="status"]')
      .filter({ hasText: "已就绪：我的 Codex" })
      .waitFor();
    assert(await qaOff.getByRole("button", { name: "用我的 AI" }).isEnabled());
    await replyIn(qaKit, OFF_Q, OFF_REPLY);
    for (let i = 0; i < 25; i++) {
      if ((await requestByTopic(J, topicC))?.state === "completed") break;
      await qaKit.page.waitForTimeout(200);
    }
    assert.equal((await requestByTopic(J, topicC))?.state, "completed");
    console.log("(6) 跨题/离线不能调用 AI 但可本人手写通过");

    // ----- (7) 无会话只引导本人、非成员空态、旁听只读 -----
    const anonKit = await newKit(1280, 900);
    await anonKit.page.goto(origin);
    await anonKit.page
      .getByRole("button", { name: new RegExp(personName("dev")) })
      .waitFor();
    assert.equal(
      await anonKit.page.locator('nav[aria-label="话题"]').count(),
      0,
    );
    assert.equal(
      await anonKit.page.getByRole("button", { name: "发出协作邀请" }).count(),
      0,
    );
    assert.equal(await anonKit.page.locator("section.rooms-inbox").count(), 0);
    await anonKit.page.close();
    const otherKit = await newKit(1280, 900);
    await signIn(otherKit, "other");
    await otherKit.page
      .getByRole("button", { name: "协作室", exact: true })
      .click();
    await otherKit.page.getByText("暂无可访问的房间").waitFor();
    await otherKit.page
      .getByText(
        "没有可用的网页会话时，只在本人设备待办中处理，不请他人代按。",
        {
          exact: false,
        },
      )
      .waitFor();
    assert.equal(
      await otherKit.page.getByRole("button", { name: "发出协作邀请" }).count(),
      0,
    );
    assert.equal(
      await otherKit.page.getByRole("button", { name: "用我的 AI" }).count(),
      0,
    );
    assert.equal(
      await otherKit.page.getByRole("button", { name: "公开发布回复" }).count(),
      0,
    );
    await otherKit.page.close();
    const leadKit = await newKit(1280, 900);
    await signIn(leadKit, "lead");
    await enterRooms(leadKit, J);
    await leadKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "旁听只读，等待其他成员处理" })
      .waitFor();
    assert(
      (await leadKit.page.locator(".rooms-collab-status").innerText()).includes(
        "当前无需你操作",
      ),
    );
    const leadRequest = leadKit.page.locator(
      'section.rooms-request[aria-label="协作请求"]',
    );
    assert.equal(
      await leadKit.page
        .locator('section[aria-label="协作请求"] p[role="status"]')
        .innerText(),
      "旁听只读：不能发起请求或控制话题。",
    );
    for (const name of [
      "发出协作邀请",
      "用我的 AI",
      "公开发布回复",
      "协作暂停",
      "协作打断",
      "协作补充",
      "协作替换",
      "结束协作",
    ]) {
      assert.equal(
        await leadKit.page.getByRole("button", { name, exact: true }).count(),
        0,
        "旁听不应出现按钮 " + name,
      );
    }
    assert.equal(
      await leadKit.page
        .locator('section[aria-label="我的待办"] button')
        .count(),
      0,
    );
    assert.equal(await leadKit.page.locator(".rooms-pick").count(), 0);
    await leadKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(A0, { exact: true })
      .waitFor();
    assert.equal(await leadRequest.count(), 1);
    await leadKit.page.close();
    console.log("(7) 无会话/非成员/旁听只读通过");

    // ----- (8) 补充、替换、打断、暂停、继续、结束（独立房间 ctl-chat） -----
    const C = (await makeRoom("ctl-chat", "dev", ["ops"])).roomId;
    const Ctopic = defaultTopicId(tenant, C);
    await chooseRoom(devKit, C);
    await chooseRoom(opsKit, C);
    const ctlAsk = await submit(C, devHeaders, {
      topicId: Ctopic,
      requestId: "journey-ctl-158",
      expectedRevision: await rev(C),
      mode: "solo",
      question: CTL_Q,
      targets: [{ uid: "ops" }],
    });
    assert.equal(ctlAsk.status, 200, JSON.stringify(ctlAsk.body));
    assert.equal(ctlAsk.body.result.code, "ok");
    await articleOf(opsKit, CTL_Q).waitFor();
    await devKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "等待 ops" })
      .waitFor();
    await opsKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "等待本人操作" })
      .waitFor();
    // 房主可见补充/替换/打断/暂停/结束；成员只见打断/暂停（无补充/替换/继续/结束）
    for (const name of [
      "协作补充",
      "协作替换",
      "协作打断",
      "协作暂停",
      "结束协作",
    ]) {
      await devKit.page.getByRole("button", { name, exact: true }).waitFor();
    }
    assert.equal(
      await devKit.page
        .getByRole("button", { name: "协作继续", exact: true })
        .count(),
      0,
    );
    for (const name of ["协作打断", "协作暂停"]) {
      await opsKit.page.getByRole("button", { name, exact: true }).waitFor();
    }
    for (const name of ["协作补充", "协作替换", "协作继续", "结束协作"]) {
      assert.equal(
        await opsKit.page.getByRole("button", { name, exact: true }).count(),
        0,
        "成员不应出现 " + name,
      );
    }
    // 权限：成员直接调用 append 被拒，无副作用
    const beforeDeny = await rev(C);
    const denyControl = await raw(
      "POST",
      "/rooms/" + C + "/controls",
      opsHeaders,
      {
        agentsV2: true,
        collabV1: true,
        control: {
          roomId: C,
          topicId: Ctopic,
          requestId: randomUUID(),
          expectedRevision: beforeDeny,
          action: "append",
          text: "成员越权补充-158",
        },
      },
    );
    assert.equal(denyControl.status, 409, denyControl.raw);
    assert.equal(denyControl.body.result.code, "denied");
    assert.equal(await eventCount(C, "成员越权补充-158"), 0);
    assert.equal(await rev(C), beforeDeny);
    // 成员（当前轮对象）打断预览中的草稿：作废并重做一次
    const interrupted = await controlOp(opsKit, "协作打断");
    assert.equal(interrupted.status, 200, JSON.stringify(interrupted.body));
    const r1 = interrupted.body.receipt;
    assert.equal(interrupted.body.result.code, "ok");
    assert.equal(r1.phase, "previewing");
    assert.equal(r1.outcome, matrix("interrupt", "previewing"));
    assert.equal(r1.outcome, "discarded");
    assert.equal(await controlNoticeOf(opsKit), noticeText(r1));
    assert.equal(
      await eventKinds(C, "interrupt", r1.notice),
      1,
      "公开打断提示",
    );
    assert.equal(await roomState(C), "active");
    await opsKit.page.waitForTimeout(3600);
    // 房主补充（预览中：保留草稿，从下一次生效）
    const appended = await controlOp(devKit, "协作补充", {
      label: "协作补充内容",
      text: APPEND_TEXT,
    });
    assert.equal(appended.status, 200, JSON.stringify(appended.body));
    const r2 = appended.body.receipt;
    assert.equal(r2.phase, "previewing");
    assert.equal(r2.outcome, matrix("append", "previewing"));
    assert.equal(r2.outcome, "kept");
    assert.equal(await controlNoticeOf(devKit), noticeText(r2));
    assert.equal(await devKit.page.getByLabel("协作补充内容").inputValue(), "");
    const appendRows = await sql(
      "SELECT kind,text,author_uid,source FROM room_event WHERE tenant=$1 AND room=$2 AND text=$3",
      tenant,
      C,
      APPEND_TEXT,
    );
    assert.equal(appendRows.length, 1);
    assert.equal(appendRows[0].kind, "append");
    assert.equal(appendRows[0].author_uid, "dev");
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(APPEND_TEXT, { exact: true })
      .waitFor();
    await devKit.page.waitForTimeout(600);
    // 房主替换本人要求
    const replaced = await controlOp(devKit, "协作替换", {
      label: "协作替换内容",
      text: REPLACE_TEXT,
    });
    assert.equal(replaced.status, 200, JSON.stringify(replaced.body));
    const r3 = replaced.body.receipt;
    assert.equal(r3.phase, "previewing");
    assert.equal(r3.outcome, matrix("replace", "previewing"));
    assert.equal(replaced.body.result.code, "ok");
    assert.equal(await controlNoticeOf(devKit), noticeText(r3));
    const replaceRows = await sql(
      "SELECT kind,author_uid FROM room_event WHERE tenant=$1 AND room=$2 AND text=$3",
      tenant,
      C,
      REPLACE_TEXT,
    );
    assert.equal(replaceRows.length, 1);
    assert.equal(replaceRows[0].kind, "replace");
    await devKit.page.waitForTimeout(600);
    // 成员暂停：房间 paused，成员无「协作继续」，房主有
    const paused = await controlOp(opsKit, "协作暂停");
    assert.equal(paused.status, 200, JSON.stringify(paused.body));
    const r4 = paused.body.receipt;
    assert.equal(r4.phase, "previewing");
    assert.equal(r4.outcome, matrix("pause", "previewing"));
    assert.equal(r4.outcome, "paused");
    assert.equal(await roomState(C), "paused");
    assert.equal(await eventKinds(C, "pause", r4.notice), 1);
    assert.equal(await controlNoticeOf(opsKit), noticeText(r4));
    await opsKit.page
      .getByRole("button", { name: "协作暂停", exact: true })
      .waitFor({ state: "detached" });
    assert.equal(
      await opsKit.page
        .getByRole("button", { name: "协作继续", exact: true })
        .count(),
      0,
    );
    await devKit.page.waitForTimeout(3600);
    await devKit.page
      .getByRole("button", { name: "协作继续", exact: true })
      .waitFor();
    assert.equal(
      await devKit.page
        .getByRole("button", { name: "协作暂停", exact: true })
        .count(),
      0,
    );
    // 房主继续：保留草稿
    const resumed = await controlOp(devKit, "协作继续");
    assert.equal(resumed.status, 200, JSON.stringify(resumed.body));
    const r5 = resumed.body.receipt;
    assert.equal(r5.phase, "previewing");
    assert.equal(r5.outcome, matrix("resume", "previewing"));
    assert.equal(r5.outcome, "kept");
    assert.equal(await roomState(C), "active");
    assert.equal(await eventKinds(C, "resume", r5.notice), 1);
    assert.equal(await controlNoticeOf(devKit), noticeText(r5));
    await devKit.page.waitForTimeout(3600);
    // 结束：先确认行（取消不改状态），再确认结束
    await devKit.page
      .getByRole("button", { name: "结束协作", exact: true })
      .click();
    await devKit.page
      .getByText("结束后无法继续；已公开的他人发言会保留，不会删除。", {
        exact: true,
      })
      .waitFor();
    await devKit.page
      .getByRole("button", { name: "确认结束协作", exact: true })
      .waitFor();
    await devKit.page
      .getByRole("button", { name: "取消", exact: true })
      .click();
    await devKit.page
      .getByRole("button", { name: "确认结束协作", exact: true })
      .waitFor({ state: "detached" });
    assert.equal(await roomState(C), "active");
    await devKit.page
      .getByRole("button", { name: "结束协作", exact: true })
      .click();
    const ended = await controlOp(devKit, "确认结束协作");
    assert.equal(ended.status, 200, JSON.stringify(ended.body));
    const r6 = ended.body.receipt;
    assert.equal(r6.phase, "previewing");
    assert.equal(r6.outcome, matrix("end", "previewing"));
    assert.equal(r6.outcome, "discarded");
    assert.equal(ended.body.result.code, "ok");
    assert.equal(await controlNoticeOf(devKit), noticeText(r6));
    assert.equal(await roomState(C), "ended");
    assert.equal(await eventKinds(C, "end", r6.notice), 1);
    await devKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "房间已结束，只读" })
      .waitFor();
    assert.equal(
      await devKit.page
        .locator('section[aria-label="协作请求"] p[role="status"]')
        .innerText(),
      "房间已结束，只读。",
    );
    assert.equal(
      await devKit.page
        .getByRole("button", { name: "结束协作", exact: true })
        .count(),
      0,
    );
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(APPEND_TEXT, { exact: true })
      .waitFor();
    await opsKit.page.waitForTimeout(3600);
    await opsKit.page
      .locator(".rooms-collab-status")
      .filter({ hasText: "房间已结束，只读" })
      .waitFor();
    assert.equal(
      await opsKit.page
        .locator('section[aria-label="协作请求"] p[role="status"]')
        .innerText(),
      "房间已结束，只读。",
    );
    assert.equal(
      await opsKit.page
        .getByRole("button", { name: "协作暂停", exact: true })
        .count(),
      0,
    );
    console.log("(8) 补充/替换/打断/暂停/继续/结束通过");

    // ----- (3) 各自一次：一方拒绝后保留他人已公开答复（独立房间 decline-chat） -----
    const D = (await makeRoom("decline-chat", "dev", ["qa", "ops"])).roomId;
    const Dtopic = defaultTopicId(tenant, D);
    await chooseRoom(devKit, D);
    await chooseRoom(qaKit, D);
    const dec = await submit(D, opsHeaders, {
      topicId: Dtopic,
      requestId: "journey-decline-158",
      expectedRevision: await rev(D),
      mode: "independent",
      question: DECLINE_Q,
      targets: [{ uid: "dev" }, { uid: "qa" }],
    });
    assert.equal(dec.status, 200, JSON.stringify(dec.body));
    assert.equal(dec.body.result.code, "ok");
    await articleOf(devKit, DECLINE_Q).waitFor();
    await replyIn(devKit, DECLINE_Q, KEEP_ANSWER);
    const qaDecline = articleOf(qaKit, DECLINE_Q);
    await qaDecline.waitFor();
    await qaDecline.getByRole("button", { name: "本次不参与" }).waitFor();
    const declined = qaKit.page.waitForResponse(
      (r) => r.url().includes("/invitations/") && r.url().endsWith("/actions"),
    );
    await qaDecline.getByRole("button", { name: "本次不参与" }).click();
    const declinedRes = await declined;
    const declinedBody = (await declinedRes.json()) as any;
    assert.equal(declinedRes.status(), 200, JSON.stringify(declinedBody));
    assert.equal(declinedBody.result.code, "ok");
    await qaKit.page
      .locator("section.rooms-inbox > p[role=status]")
      .filter({ hasText: "已表示本次不参与；他人已公开的答复保留" })
      .waitFor();
    await qaKit.page
      .locator("section.rooms-inbox article.rooms-todo .rooms-todo-state")
      .filter({ hasText: "已不参与" })
      .first()
      .waitFor();
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(KEEP_ANSWER, { exact: true })
      .waitFor();
    await qaKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(KEEP_ANSWER, { exact: true })
      .waitFor();
    assert.equal(await eventCount(D, KEEP_ANSWER), 1, "他人已公开的答复保留");
    const qaRows = await sql(
      "SELECT seq,kind,text FROM room_event WHERE tenant=$1 AND room=$2 AND author_uid='qa' AND kind='answer'",
      tenant,
      D,
    );
    assert.deepEqual(qaRows, [], "拒绝不写公开正文");
    assert.equal(await roomState(D), "paused");
    console.log("(3) 拒绝保留他人答案通过");

    // ----- (9) 布局与无障碍：1440/360/375、无模拟控件、切题竞态 -----
    await chooseRoom(devKit, J);
    assert.equal(
      await devKit.page.getByRole("button", { name: /模拟|重演/ }).count(),
      0,
    );
    const narrowKit = await newKit(1440, 900);
    await signIn(narrowKit, "dev");
    await enterRooms(narrowKit, J);
    await narrowKit.page.setViewportSize({ width: 360, height: 820 });
    await narrowKit.page.waitForTimeout(500);
    const fitAt = async (page: Page) =>
      page.evaluate(() => {
        const out: Record<string, number> = {
          root:
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        };
        for (const selector of [
          'nav[aria-label="话题"]',
          'nav[aria-label="话题"] select',
          ".rooms-collab-status",
          ".rooms-request",
          ".rooms-request-form",
          ".rooms-controls",
          ".rooms-inbox",
          ".rooms-discussion",
          ".rooms-stream",
        ]) {
          const el = document.querySelector(selector) as HTMLElement | null;
          if (el) out[selector] = el.scrollWidth - el.clientWidth;
        }
        return out;
      });
    for (const [selector, overflow] of Object.entries(
      await fitAt(narrowKit.page),
    )) {
      assert(overflow <= 1, "360 布局溢出 " + selector + ": " + overflow);
    }
    await shot(narrowKit.page, "rooms-journey-360");
    await narrowKit.page.setViewportSize({ width: 375, height: 812 });
    await narrowKit.page.waitForTimeout(300);
    for (const [selector, overflow] of Object.entries(
      await fitAt(narrowKit.page),
    )) {
      assert(overflow <= 1, "375 布局溢出 " + selector + ": " + overflow);
    }
    await shot(narrowKit.page, "rooms-journey-375");
    await narrowKit.page.close();
    // 切题竞态：慢的旧话题事件流返回时被丢弃，界面只显示当前话题
    await chooseRoom(devKit, J);
    await chooseTopic(devKit, Jtopic);
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(A0, { exact: true })
      .waitFor();
    let delayed = 0;
    const slow = async (route: Route) => {
      if (
        route
          .request()
          .url()
          .includes("topicId=" + topicC)
      ) {
        delayed += 1;
        await new Promise((resolve) => setTimeout(resolve, 800));
      }
      await route.continue();
    };
    await devKit.page.route("**/events?**", slow);
    const slowAsked = devKit.page.waitForRequest(
      (r) =>
        r.url().includes("/events") && r.url().includes("topicId=" + topicC),
    );
    await devKit.page.getByLabel("选择话题").selectOption(topicC);
    await slowAsked;
    await devKit.page.getByLabel("选择话题").selectOption(Jtopic);
    await devKit.page.waitForTimeout(1600);
    assert(delayed >= 1, "应确实发出并延迟了旧话题请求");
    assert.equal(
      await devKit.page.getByText(CHAIN_DEV).count(),
      0,
      "迟到的旧话题事件不得覆盖当前话题时间线",
    );
    await devKit.page
      .locator('ol[aria-label="公开时间线"]')
      .getByText(A0, { exact: true })
      .waitFor();
    await devKit.page.unroute("**/events?**", slow);
    console.log("(9) 布局与无障碍、切题竞态通过");

    // ----- (5) 撤权即时清屏（独立未托管房间 revoke-chat） -----
    const V = (await makeRoom("revoke-chat", "dev", ["ops"])).roomId;
    const Vtopic = defaultTopicId(tenant, V);
    const rq = await submit(V, opsHeaders, {
      topicId: Vtopic,
      requestId: "journey-revoke-158",
      expectedRevision: await rev(V),
      mode: "solo",
      question: REVOKE_Q,
      targets: [{ uid: "dev" }],
    });
    assert.equal(rq.status, 200, JSON.stringify(rq.body));
    assert.equal(rq.body.result.code, "ok");
    await chooseRoom(devKit, V);
    await articleOf(devKit, REVOKE_Q).waitFor();
    await devKit.page.getByLabel("协作问题").fill(REVOKE_DRAFT);
    await devKit.page.waitForTimeout(400);
    const beforeKeys = await devKit.page.evaluate((roomId) => {
      const out: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i) ?? "";
        if (key.includes(":dev:") && key.includes(roomId)) out.push(key);
      }
      return out;
    }, V);
    assert(
      beforeKeys.some((key) =>
        key.startsWith("wb-room-draft:v1:dev:" + V + ":"),
      ),
      "撤权前应有草稿键: " + JSON.stringify(beforeKeys),
    );
    assert(
      beforeKeys.includes("wb-room-topic:v1:dev:" + V),
      "撤权前应有选中话题键: " + JSON.stringify(beforeKeys),
    );
    // 撤权：成员目录不再包含 dev
    roster = ["qa", "ops", "lead"];
    await devKit.page
      .locator(".rooms-note[role=alert]")
      .filter({ hasText: "无权访问" })
      .waitFor();
    assert.equal(
      await devKit.page.locator('nav[aria-label="话题"]').count(),
      0,
    );
    assert.equal(await devKit.page.locator("section.rooms-inbox").count(), 0);
    assert.equal(await devKit.page.getByText(REVOKE_Q).count(), 0);
    assert.equal(await devKit.page.getByLabel("协作问题").count(), 0);
    const afterKeys = await devKit.page.evaluate((roomId) => {
      const out: string[] = [];
      for (const store of [sessionStorage, localStorage]) {
        for (let i = 0; i < store.length; i++) {
          const key = store.key(i) ?? "";
          if (key.includes(":dev:") && key.includes(roomId)) out.push(key);
        }
      }
      return out;
    }, V);
    assert.deepEqual(afterKeys, [], "撤权后该房缓存应全部清除");
    // 恢复成员目录：未托管房间恢复可见（托管房间已被置为需重新开房）
    roster = ["dev", "qa", "ops", "lead"];
    await devKit.page
      .locator('select[aria-label="选择房间"] option[value="' + V + '"]')
      .waitFor({ state: "attached", timeout: 15000 });
    await chooseRoom(devKit, V);
    assert.notEqual(
      await devKit.page.getByLabel("协作问题").inputValue(),
      REVOKE_DRAFT,
      "撤权清除后的草稿不应恢复",
    );
    console.log("(5) 撤权即时清屏通过");

    for (const kit of kits) {
      if (kit.page.isClosed()) continue;
      assert.deepEqual(
        kit.errors,
        [],
        "页面脚本错误: " + kit.errors.join("; "),
      );
    }
    console.log("room-journey OK");
  } finally {
    if (keepFresh) clearInterval(keepFresh);
    if (browser) await browser.close().catch(() => {});
    if (app) await app.close().catch(() => {});
    await db.pool.end().catch(() => {});
    pg.stop();
  }
} catch (error) {
  if (keepFresh) clearInterval(keepFresh);
  if (browser) await browser.close().catch(() => {});
  throw error;
}
