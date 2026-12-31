// B11 (#159): web-origin rooms — open a room on the halo web without any
// Feishu group, finish the whole flow (invite, accept, topics, requests,
// human reply, device agent reply, controls, pause/resume/end), then bind the
// room to an admitted group (future messages only) and detach it again.
// Positive and negative assertions: switch off, foreign tenant / non-member /
// expired member / stale directory, concurrency, and "zero group outbox".
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { defaultTopicId } from "../packages/db/room-topics.ts";
import { linkDigest } from "../packages/db/room-origin.ts";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";

const env = { ...process.env };
process.env.WB_ROOM_ENABLED = "true";
process.env.WB_ROOM_COLLAB_V1 = "true";
process.env.WB_ROOM_CHAT_IDS = "group,group2,group3";
delete process.env.WB_ROOM_AGENTS_V2;
const pg = await cluster("test-web-origin-" + randomUUID());
try {
  const tenant = "fixture",
    tenantKey = "sample",
    origin = "http://127.0.0.1";
  const url = await pg.database("wb_room_origin");
  const db = new Store(url, tenant);
  try {
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows;
    const one = async <T = any>(q: string, ...args: unknown[]): Promise<T> =>
      (await sql(q, ...args))[0];
    const freshDirectory = () =>
      sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($2::bigint)) WHERE tenant=$1 AND kind='policies' AND id='system'",
        tenant,
        Date.now(),
      );
    const freshAgents = () =>
      sql(
        "UPDATE room_agent SET seen=clock_timestamp() WHERE tenant=$1",
        tenant,
      );
    const fresh = async () => {
      await freshDirectory();
      await freshAgents();
    };
    // Group roster fixture. A counter proves web-room paths never consult it.
    let listCalls = 0;
    let brokenChat: string | undefined;
    const rosters: Record<string, string[]> = {
      group: ["dev", "qa", "ops"],
      group2: ["dev", "qa", "ops"],
      group3: ["dev", "qa", "ops"],
    };
    const listMembers = async (chat: string) => {
      // A web room has no chat id: nothing to consult, and no group call.
      if (!chat) return [];
      listCalls++;
      if (brokenChat === chat) throw new Error("group down");
      const roster = rosters[chat];
      if (!roster) throw new Error("unknown chat");
      return [...roster];
    };
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: { tenantKey, listMembers },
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
    const post = (
      url: string,
      payload: object | undefined,
      h: Record<string, string>,
      server = app,
    ) =>
      server.inject({
        method: "POST",
        url,
        headers: h,
        ...(payload === undefined ? {} : { payload }),
      });
    const get = (url: string, h: Record<string, string>, server = app) =>
      server.inject({ method: "GET", url, headers: h });
    const empty404 = (
      res: { statusCode: number; body: string },
      label: string,
    ) => {
      assert.equal(res.statusCode, 404, label + ": " + res.body);
      assert.equal(res.body, "", label + " 响应体须为空");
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
    async function rpc(d: Device, payload: object, status = 200) {
      const res = await app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: "127.0.0.1", authorization: "Bearer " + d.token },
        payload,
      });
      assert.equal(res.statusCode, status, res.body);
      return res.json();
    }
    const rev = async (roomId: string) =>
      (
        await one(
          "SELECT revision FROM room WHERE tenant=$1 AND id=$2",
          tenant,
          roomId,
        )
      ).revision as number;
    const roomRow = (roomId: string) =>
      one("SELECT * FROM room WHERE tenant=$1 AND id=$2", tenant, roomId);
    // "Zero group outbox": no feishu channel row and no pending row anywhere.
    const groupOutbox = async () =>
      (
        await one(
          `SELECT count(*)::int AS n FROM room_outbox o JOIN room r ON r.tenant=o.tenant AND r.id=o.room
           WHERE r.tenant=$1 AND r.origin='web' AND (o.channel='feishu' OR o.state='pending')`,
          tenant,
        )
      ).n as number;
    const devH = await login("dev");
    const qaH = await login("qa");
    const opsH = await login("ops");

    // ========== T1: migration is idempotent and constraints hold ==========
    await db.migrate();
    const constraints = (
      await sql(
        `SELECT conname FROM pg_constraint WHERE conrelid='room'::regclass AND conname = ANY($1::text[]) ORDER BY conname`,
        ["room_origin_check", "room_origin_chat", "room_link_start_check"],
      )
    ).map((r: any) => r.conname);
    assert.deepEqual(constraints, [
      "room_link_start_check",
      "room_origin_chat",
      "room_origin_check",
    ]);
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM pg_indexes WHERE tablename='room' AND indexname='room_open_web_owner'",
        )
      ).length,
      1,
    );
    // CHECK room_origin_chat: a web room never carries a group id and a group
    // room never lacks one. Both directions are rejected by the database.
    await assert.rejects(
      sql(
        "INSERT INTO room(tenant,chat_id,id,owner,members_snapshot,origin) VALUES($1,'group',$2,'dev','[]'::jsonb,'web')",
        tenant,
        randomUUID(),
      ),
      /room_origin_chat/,
    );
    await assert.rejects(
      sql(
        "INSERT INTO room(tenant,chat_id,id,owner,members_snapshot,origin) VALUES($1,NULL,$2,'dev','[]'::jsonb,'feishu')",
        tenant,
        randomUUID(),
      ),
      /room_origin_chat/,
    );
    await assert.rejects(
      sql(
        "INSERT INTO room(tenant,chat_id,id,owner,members_snapshot,origin) VALUES($1,'group',$2,'dev','[]'::jsonb,'other')",
        tenant,
        randomUUID(),
      ),
      /room_origin/,
    );
    // Old-database upgrade: apply every earlier migration (the list is read
    // from packages/db/store.ts minus the new file), open a group room with an
    // event, then run the real migrate() and check the backfill.
    {
      const oldUrl = await pg.database("wb_room_origin_old");
      const oldDb = new Store(oldUrl, tenant);
      try {
        const listed = [
          ...readFileSync("packages/db/store.ts", "utf8").matchAll(
            /"([0-9a-z_]+\.sql)"/g,
          ),
        ]
          .map((m) => m[1])
          .filter((file) => file !== "room_web_origin.sql");
        assert(listed.includes("room_v1.sql"));
        const client = await oldDb.pool.connect();
        try {
          await client.query("begin");
          // Same writer-version fence the real migrate() sets.
          await client.query(
            `set local wanba.writer_version='${WRITER_VERSION}'`,
          );
          for (const file of listed)
            await client.query(readFileSync("migrations/" + file, "utf8"));
          await client.query("commit");
        } finally {
          client.release();
        }
        {
          const seedClient = await oldDb.pool.connect();
          try {
            await seedClient.query("begin");
            await seedClient.query(
              `set local wanba.writer_version='${WRITER_VERSION}'`,
            );
            await seedClient.query(
              "INSERT INTO workspace(tenant) VALUES($1) ON CONFLICT DO NOTHING",
              [tenant],
            );
            await seedClient.query(
              "INSERT INTO upkeep(tenant) VALUES($1) ON CONFLICT DO NOTHING",
              [tenant],
            );
            await seedClient.query("commit");
          } finally {
            seedClient.release();
          }
        }
        await oldDb.init(state);
        const oldQueue = new RoomQueue(oldDb, tenantKey);
        const input = {
          tenantKey,
          chatId: "group",
          text: "开房",
          senderId: "dev",
          messageId: randomUUID(),
          eventId: randomUUID(),
          createdAtMs: Date.now(),
        };
        await oldQueue.enqueue(input);
        const opened = await oldQueue.transaction((tx) =>
          oldQueue.apply(
            tx,
            input,
            { tenant, uid: "dev", epoch: 1 },
            { tenantKey, chatId: "group", uids: ["dev", "qa", "ops"] },
          ),
        );
        assert.equal(opened.code, "opened", JSON.stringify(opened));
        await oldDb.migrate();
        const {
          rows: [row],
        } = await oldDb.pool.query(
          "SELECT origin,chat_id,link_start_seq,members_snapshot FROM room WHERE id=$1",
          [opened.roomId],
        );
        assert.equal(row.origin, "feishu", "旧行回填 feishu");
        assert.equal(row.chat_id, "group", "旧行 chat_id 保留");
        assert.equal(row.link_start_seq, null);
        assert.deepEqual(row.members_snapshot, ["dev", "ops", "qa"]);
        const { rows: events } = await oldDb.pool.query(
          "SELECT count(*)::int AS n FROM room_event WHERE room=$1",
          [opened.roomId],
        );
        assert.equal(events[0].n, 1);
      } finally {
        await oldDb.close();
      }
    }

    // ========== T2 (part 1): switch off = nothing can be created ==========
    delete process.env.WB_ROOM_COLLAB_V1;
    empty404(await post("/rooms", {}, devH), "开关关闭时 POST /rooms");
    empty404(
      await post(
        "/rooms/" + randomUUID() + "/link-group",
        { action: "preview" },
        devH,
      ),
      "开关关闭时 link-group",
    );
    process.env.WB_ROOM_COLLAB_V1 = "true";
    assert.equal((await sql("SELECT 1 FROM room")).length, 0);

    // ========== T3: create a web room without any group ==========
    const beforeCalls = listCalls;
    const created = await post("/rooms", {}, devH);
    assert.equal(created.statusCode, 200, created.body);
    const createdBody = created.json();
    assert.equal(createdBody.code, "created");
    assert.equal(createdBody.origin, "web");
    const room1 = createdBody.roomId as string;
    assert.match(String(created.headers["cache-control"]), /no-store/);
    assert.equal(listCalls, beforeCalls, "建房不调用群成员接口");
    const row1 = await roomRow(room1);
    assert.equal(row1.origin, "web");
    assert.equal(row1.chat_id, null, "不伪造群标识");
    assert.deepEqual(row1.members_snapshot, []);
    assert.equal(row1.managed, true);
    assert.equal(row1.link_start_seq, null);
    const hostMember = await one(
      "SELECT * FROM room_member WHERE tenant=$1 AND room=$2 AND uid='dev'",
      tenant,
      room1,
    );
    assert.equal(hostMember.role, "host");
    assert.equal(hostMember.slot, null);
    assert.equal(hostMember.visible_from, 1);
    assert.equal(hostMember.invited, false);
    assert.equal(
      (await sql("SELECT 1 FROM room_outbox WHERE room=$1", room1)).length,
      0,
      "建房不产生任何群 outbox",
    );
    // Repeated POST is idempotent: same room, still one row.
    const again = await post("/rooms", {}, devH);
    assert.equal(again.json().code, "exists");
    assert.equal(again.json().roomId, room1);
    assert.equal(
      (await sql("SELECT 1 FROM room WHERE tenant=$1 AND origin='web'", tenant))
        .length,
      1,
    );
    // Invalid body: unknown keys are 400.
    assert.equal(
      (await post("/rooms", { chatId: "group" }, devH)).statusCode,
      400,
    );
    // Session / origin / csrf gates.
    empty404(await post("/rooms", {}, { ...devH, cookie: "" }), "未登录建房");
    assert.equal(
      (await post("/rooms", {}, { ...devH, origin: "https://bad.test" }))
        .statusCode,
      403,
    );
    empty404(
      await post("/rooms", {}, { ...devH, "x-wb-csrf": "" }),
      "缺 CSRF 建房",
    );
    // Non-employee (inactive person) and epoch mismatch fail closed.
    const newH = await login("new");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}','false') WHERE tenant=$1 AND kind='people' AND id='new'",
      tenant,
    );
    empty404(await post("/rooms", {}, newH), "非在职员工建房");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}','true') WHERE tenant=$1 AND kind='people' AND id='new'",
      tenant,
    );
    // The demo session carries epoch 1; a directory epoch of 2 no longer
    // matches the session epoch, so creation is refused.
    const analystH = await login("analyst");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{epoch}','2') WHERE tenant=$1 AND kind='people' AND id='analyst'",
      tenant,
    );
    const staleSession = await post("/rooms", {}, analystH);
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{epoch}','1') WHERE tenant=$1 AND kind='people' AND id='analyst'",
      tenant,
    );
    empty404(staleSession, "目录 epoch 与登录不一致建房");
    // A non-member employee cannot see the room at all.
    const opsList = await get("/rooms", opsH);
    assert.equal(opsList.statusCode, 200);
    assert.equal(
      opsList.json().rooms.some((r: any) => r.roomId === room1),
      false,
    );
    empty404(await get("/rooms/" + room1 + "/events", opsH), "非成员读事件");
    empty404(
      await post(
        "/rooms/" + room1 + "/requests",
        {
          topicId: defaultTopicId(tenant, room1),
          requestId: "x",
          expectedRevision: 1,
          mode: "solo",
          question: "偷看",
          targets: [{ uid: "dev" }],
        },
        opsH,
      ),
      "非成员发请求",
    );
    // Foreign tenant: its own store and app see nothing of this room.
    const otherTenant = new Store(url, "another");
    try {
      await otherTenant.migrate();
      await otherTenant.init(state);
      const foreign = await application({
        db: otherTenant,
        origin,
        demo: true,
        roomSource: { tenantKey, listMembers },
      });
      try {
        const fh = await login("dev", foreign);
        empty404(
          await get("/rooms/" + room1 + "/events", fh, foreign),
          "错租户读事件",
        );
        empty404(
          await post(
            "/rooms/" + room1 + "/members",
            { action: "accept" },
            fh,
            foreign,
          ),
          "错租户写成员",
        );
        empty404(
          await post(
            "/rooms/" + room1 + "/link-group",
            { action: "preview" },
            fh,
            foreign,
          ),
          "错租户预览绑群",
        );
      } finally {
        await foreign.close();
      }
    } finally {
      await otherTenant.close();
    }
    // /sync, /summaries and /reports stay unreachable for a web room.
    empty404(await get("/rooms/" + room1 + "/sync", devH), "网页房 /sync");
    empty404(
      await get("/rooms/" + room1 + "/summaries", devH),
      "网页房 /summaries",
    );
    empty404(
      await get("/rooms/" + room1 + "/reports", devH),
      "网页房 /reports",
    );
    // The list item carries origin 'web' and the member list, never a chat id.
    const devList = await get("/rooms", devH);
    assert.equal(devList.statusCode, 200);
    const item = devList.json().rooms.find((r: any) => r.roomId === room1);
    assert.equal(item.origin, "web");
    assert.equal(item.members.length, 1);
    assert.equal("linkStartSeq" in item, false);
    assert(!devList.body.includes("group"));
    const topic1 = defaultTopicId(tenant, room1);
    // The legacy /messages slot command is refused for a web room and does
    // not pause it.
    const legacy = await post(
      "/rooms/" + room1 + "/messages",
      { clientMessageId: "legacy-1", kind: "say", text: "旧式发言" },
      devH,
    );
    assert.equal(legacy.statusCode, 409, legacy.body);
    assert.equal(legacy.json().code, "denied");
    assert.equal((await roomRow(room1)).state, "active");
    assert.equal(await groupOutbox(), 0);
    assert.equal(listCalls, beforeCalls, "网页房路径不调用群成员接口");
    console.log("T1-T3 迁移、开关、建房与隔离通过");

    // ========== T4: invitation, acceptance and visibility ==========
    const invite = (roomId: string, body: object, h: Record<string, string>) =>
      post("/rooms/" + roomId + "/members", body, h);
    const invited = await invite(
      room1,
      { action: "invite", uid: "qa", role: "member" },
      devH,
    );
    assert.equal(invited.statusCode, 200, invited.body);
    assert.equal(invited.json().code, "ok");
    // The invitee only sees an invitation item, never the room content.
    const qaInvites = await get("/rooms", qaH);
    assert.deepEqual(qaInvites.json().invitations, [
      { roomId: room1, invited: true, role: "member", origin: "web" },
    ]);
    assert.equal(
      qaInvites.json().rooms.some((r: any) => r.roomId === room1),
      false,
    );
    empty404(await get("/rooms/" + room1 + "/events", qaH), "受邀未接受读事件");
    empty404(
      await get("/rooms/" + room1 + "/invitations", qaH),
      "受邀未接受看待办",
    );
    // Inviting an unknown or inactive person is denied.
    const badInvite = await invite(
      room1,
      { action: "invite", uid: "ghost", role: "member" },
      devH,
    );
    assert.equal(badInvite.statusCode, 409, badInvite.body);
    assert.equal(badInvite.json().code, "denied");
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}','false') WHERE tenant=$1 AND kind='people' AND id='lead'",
      tenant,
    );
    const inactiveInvite = await invite(
      room1,
      { action: "invite", uid: "lead", role: "member" },
      devH,
    );
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}','true') WHERE tenant=$1 AND kind='people' AND id='lead'",
      tenant,
    );
    assert.equal(inactiveInvite.statusCode, 409, inactiveInvite.body);
    // A non-host member cannot invite.
    assert.equal(
      (await invite(room1, { action: "accept" }, qaH)).statusCode,
      200,
    );
    const qaNotHost = await invite(
      room1,
      { action: "invite", uid: "ops", role: "member" },
      qaH,
    );
    assert.equal(qaNotHost.statusCode, 409, qaNotHost.body);
    assert.equal(qaNotHost.json().code, "denied");
    // Accepted: the room becomes readable, but only from the join point on.
    const qaEvents = await get("/rooms/" + room1 + "/events", qaH);
    assert.equal(qaEvents.statusCode, 200, qaEvents.body);
    assert.deepEqual(qaEvents.json().items, [], "接受前历史不可见");
    assert.equal(
      (await sql("SELECT 1 FROM room_event WHERE room=$1 AND seq>1", room1))
        .length,
      0,
    );
    // Observer: can read, cannot speak, cannot dispatch, cannot invite.
    await invite(
      room1,
      { action: "invite", uid: "ops", role: "observer" },
      devH,
    );
    await invite(room1, { action: "accept" }, opsH);
    assert.equal(
      (await get("/rooms/" + room1 + "/events", opsH)).statusCode,
      200,
    );
    const obsRequest = await post(
      "/rooms/" + room1 + "/requests",
      {
        topicId: topic1,
        requestId: "obs-1",
        expectedRevision: await rev(room1),
        mode: "solo",
        question: "旁听不能派发",
        targets: [{ uid: "qa" }],
      },
      opsH,
    );
    assert.equal(obsRequest.statusCode, 409, obsRequest.body);
    assert.equal(obsRequest.json().result.code, "denied");
    // A new public event after acceptance is visible to the invitee.
    const qaRequest = await post(
      "/rooms/" + room1 + "/requests",
      {
        topicId: topic1,
        requestId: "qa-q1",
        expectedRevision: await rev(room1),
        mode: "solo",
        question: "请 dev 说明口径",
        targets: [{ uid: "dev" }],
      },
      qaH,
    );
    assert.equal(qaRequest.statusCode, 200, qaRequest.body);
    const qaSeq = qaRequest.json().result.seq as number;
    assert(qaSeq >= 2);
    const visible = (await get("/rooms/" + room1 + "/events", qaH)).json();
    assert.deepEqual(
      visible.items.map((x: any) => x.seq),
      [qaSeq],
      "只见加入之后的事件",
    );
    assert.equal(visible.items[0].text, "请 dev 说明口径");
    // dev answers this first human request (turn awaits dev).
    const devInbox = await get("/rooms/" + room1 + "/invitations", devH);
    assert.equal(devInbox.statusCode, 200, devInbox.body);
    const devTodo = devInbox
      .json()
      .invitations.find((t: any) => t.requestId === "qa-q1");
    assert(devTodo);
    assert.deepEqual(devTodo.actions, [
      "reply",
      "useAgent",
      "later",
      "decline",
      "withdraw",
    ]);
    const answered = await post(
      "/rooms/" + room1 + "/invitations/" + devTodo.todoId + "/actions",
      {
        requestId: "act-qa-q1",
        expectedRevision: await rev(room1),
        action: "reply",
        text: "口径以最新模板为准。",
      },
      devH,
    );
    assert.equal(answered.statusCode, 200, answered.body);
    assert.equal(answered.json().result.code, "ok");
    assert.equal(answered.json().invitation.state, "done");
    assert.equal(await groupOutbox(), 0);
    console.log("T4 邀请、接受与可见性通过");

    // ========== T5: the whole flow with no group at all ==========
    await fresh();
    const devDevice = await device("dev");
    const qaDevice = await device("qa");
    const agentC = await rpc(qaDevice, {
      op: "room_agent_bind",
      roomId: room1,
      agentsV2: true,
      collabV1: true,
      alias: "C",
      roleText: "复核",
      consent: true,
      mode: "review",
    });
    assert.equal(agentC.agentsV2, true);
    assert(agentC.agentId);
    await fresh();
    // Human target: dev asks qa; qa answers through the private todo.
    const human = await post(
      "/rooms/" + room1 + "/requests",
      {
        topicId: topic1,
        requestId: "dev-h1",
        expectedRevision: await rev(room1),
        mode: "solo",
        question: "无群环境请 qa 本人回答",
        targets: [{ uid: "qa" }],
      },
      devH,
    );
    assert.equal(human.statusCode, 200, human.body);
    assert.equal(human.json().result.code, "ok", human.body);
    const humanSeq = human.json().result.seq as number;
    const qaInbox = await get("/rooms/" + room1 + "/invitations", qaH);
    const qaTodo = qaInbox
      .json()
      .invitations.find((t: any) => t.requestId === "dev-h1");
    assert(qaTodo, JSON.stringify(qaInbox.json()));
    assert.equal(qaTodo.publicSeq, humanSeq);
    assert.equal(qaInbox.json().waiting.uid, "qa");
    const qaReply = await post(
      "/rooms/" + room1 + "/invitations/" + qaTodo.todoId + "/actions",
      {
        requestId: "act-dev-h1",
        expectedRevision: await rev(room1),
        action: "reply",
        text: "qa 的公开答复",
      },
      qaH,
    );
    assert.equal(qaReply.statusCode, 200, qaReply.body);
    assert.equal(qaReply.json().result.code, "ok", qaReply.body);
    const humanAnswerSeq = qaReply.json().result.seq as number;
    assert(humanAnswerSeq > humanSeq);
    assert.equal(
      (
        await one(
          "SELECT state FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='dev-h1'",
          tenant,
          room1,
        )
      ).state,
      "completed",
    );
    // Controls: append / replace requirements, then pause/resume/end.
    const control = (body: object, h: Record<string, string>) =>
      post(
        "/rooms/" + room1 + "/controls",
        {
          agentsV2: true,
          collabV1: true,
          control: { roomId: room1, topicId: topic1, ...body },
        },
        h,
      );
    const appended = await control(
      {
        requestId: "ctl-append-1",
        expectedRevision: await rev(room1),
        action: "append",
        text: "补充要求：请写出处。",
      },
      devH,
    );
    assert.equal(appended.statusCode, 200, appended.body);
    assert.equal(appended.json().result.code, "ok", appended.body);
    const replaced = await control(
      {
        requestId: "ctl-replace-1",
        expectedRevision: await rev(room1),
        action: "replace",
        text: "改为：请分两点回答。",
        // A replace targets the author's own requirement (the append above).
        sourceSeq: appended.json().result.seq,
      },
      devH,
    );
    assert.equal(replaced.statusCode, 200, replaced.body);
    assert.equal(replaced.json().result.code, "ok", replaced.body);
    // Agent target: dev asks qa's bound Agent; the device claims and answers.
    await fresh();
    const agentReq = await post(
      "/rooms/" + room1 + "/requests",
      {
        topicId: topic1,
        requestId: "dev-a1",
        expectedRevision: await rev(room1),
        mode: "solo",
        question: "请 C 复核上一条答复",
        targets: [{ uid: "qa", agentId: agentC.agentId }],
        sourceSeq: humanAnswerSeq,
      },
      devH,
    );
    assert.equal(agentReq.statusCode, 200, agentReq.body);
    assert.equal(agentReq.json().result.code, "ok", agentReq.body);
    await fresh();
    const polled = await rpc(qaDevice, {
      op: "room_agent_poll",
      roomId: room1,
      agentsV2: true,
      agentId: agentC.agentId,
      collabV1: true,
    });
    assert(polled.job, "设备应领取到协作任务");
    await fresh();
    const answered2 = await rpc(qaDevice, {
      op: "room_result",
      roomId: room1,
      agentsV2: true,
      agentId: agentC.agentId,
      collabV1: true,
      jobId: polled.job.jobId,
      revision: polled.job.revision,
      status: "ok",
      text: "两点说明，出处见模板。",
    });
    assert.equal(answered2.ok, true);
    // The collab answer body keeps the existing "【C · Codex】" prefix; the
    // point is that it became public in the same transaction, with no group
    // confirmation step.
    const agentAnswer = await one(
      "SELECT * FROM room_event WHERE tenant=$1 AND room=$2 AND kind='answer' AND text LIKE '%两点说明，出处见模板。'",
      tenant,
      room1,
    );
    assert(agentAnswer, "答复同事务公开");
    assert.equal(agentAnswer.actor, "C");
    assert.equal(agentAnswer.kind, "answer");
    const outboxRow = await one(
      "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 AND id=$3",
      tenant,
      room1,
      polled.job.jobId,
    );
    assert.equal(outboxRow.channel, "web");
    assert.equal(outboxRow.state, "delivered");
    assert.equal(outboxRow.remote_id, null, "不伪造飞书回执");
    assert.equal(
      (
        await one(
          "SELECT state FROM room_request WHERE tenant=$1 AND room=$2 AND request_id='dev-a1'",
          tenant,
          room1,
        )
      ).state,
      "completed",
      "无需群桥确认即完成",
    );
    const timeline = (
      await get("/rooms/" + room1 + "/events?limit=100", devH)
    ).json();
    assert.deepEqual(
      timeline.items.filter((x: any) => x.source === "feishu"),
      [],
      "网页房时间线不出现 feishu 来源",
    );
    const shown = timeline.items.find((x: any) => x.seq === agentAnswer.seq);
    assert.equal(shown.delivery, "delivered");
    assert.equal(shown.source, "agent", "时间线来源为 agent 而非 feishu");
    // Zero group outbox over the whole flow, and no group list call.
    assert.equal(await groupOutbox(), 0);
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM room_outbox WHERE tenant=$1 AND room=$2 AND remote_id IS NOT NULL",
          tenant,
          room1,
        )
      ).length,
      0,
    );
    assert.equal(
      await new BridgeQueue(db, tenantKey).next("group"),
      undefined,
      "群桥取不到网页房任何行",
    );
    assert.equal(listCalls, beforeCalls, "全程未调用群成员接口");
    // Pause by a member, resume only by the host, end only by the host.
    const beforePause = await rev(room1);
    const paused = await control(
      {
        requestId: "ctl-pause-1",
        expectedRevision: beforePause,
        action: "pause",
      },
      qaH,
    );
    assert.equal(paused.statusCode, 200, paused.body);
    const pausedRow = await roomRow(room1);
    assert.equal(pausedRow.state, "paused");
    assert.equal(pausedRow.revision, beforePause + 1, "暂停递增 revision");
    // The fixed pause notice is a public event with no group delivery: no
    // pending outbox row and no Feishu receipt are created for it.
    const notice = await one(
      "SELECT e.*,o.channel,o.state AS ostate,o.remote_id FROM room_event e LEFT JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq WHERE e.tenant=$1 AND e.room=$2 AND e.kind='pause' ORDER BY e.seq DESC LIMIT 1",
      tenant,
      room1,
    );
    assert(notice, "暂停写入固定通知");
    assert.equal(notice.ostate ?? "delivered", "delivered");
    assert.equal(await groupOutbox(), 0);
    const qaResume = await control(
      {
        requestId: "ctl-resume-qa",
        expectedRevision: await rev(room1),
        action: "resume",
      },
      qaH,
    );
    assert.equal(qaResume.statusCode, 409, qaResume.body);
    assert.equal(qaResume.json().result.code, "denied");
    const resumed = await control(
      {
        requestId: "ctl-resume-1",
        expectedRevision: await rev(room1),
        action: "resume",
      },
      devH,
    );
    assert.equal(resumed.statusCode, 200, resumed.body);
    assert.equal((await roomRow(room1)).state, "active");
    const ended = await control(
      {
        requestId: "ctl-end-1",
        expectedRevision: await rev(room1),
        action: "end",
      },
      devH,
    );
    assert.equal(ended.statusCode, 200, ended.body);
    assert.equal((await roomRow(room1)).state, "ended");
    const afterEnd = await post(
      "/rooms/" + room1 + "/requests",
      {
        topicId: topic1,
        requestId: "after-end",
        expectedRevision: await rev(room1),
        mode: "solo",
        question: "已结束后不可再派发",
        targets: [{ uid: "qa" }],
      },
      devH,
    );
    assert.equal(afterEnd.statusCode, 409, afterEnd.body);
    assert.equal(afterEnd.json().result.code, "closed");
    assert.equal(await groupOutbox(), 0);
    console.log("T5 无群全程问答与零群 outbox 通过");

    // ========== T6: expiry, cleanup, member change and revocation ==========
    // An ended room that has not expired yet is retained by the sweep.
    await queue.cleanup();
    assert(await roomRow(room1), "未到期已结束房保留");
    // Expired: the room and every dependent row cascade away.
    await sql(
      "UPDATE room SET expires=statement_timestamp()-interval '1 minute' WHERE tenant=$1 AND id=$2",
      tenant,
      room1,
    );
    await queue.cleanup();
    assert.equal(await roomRow(room1), undefined);
    for (const table of [
      "room_member",
      "room_event",
      "room_request",
      "room_request_turn",
      "room_invitation",
      "room_outbox",
      "room_job",
      "room_audit",
    ]) {
      assert.equal(
        (
          await sql(
            `SELECT 1 FROM ${table} WHERE tenant=$1 AND room=$2`,
            tenant,
            room1,
          )
        ).length,
        0,
        table + " 级联清理",
      );
    }
    // Member change: a second room (qa host) with ops and lead.
    const qaCreated = await post("/rooms", {}, qaH);
    assert.equal(qaCreated.json().code, "created", qaCreated.body);
    const room2 = qaCreated.json().roomId as string;
    const topic2 = defaultTopicId(tenant, room2);
    await invite(room2, { action: "invite", uid: "ops", role: "member" }, qaH);
    await invite(room2, { action: "accept" }, opsH);
    const leadH = await login("lead");
    await invite(room2, { action: "invite", uid: "lead", role: "member" }, qaH);
    await invite(room2, { action: "accept" }, leadH);
    assert.equal(
      (await get("/rooms/" + room2 + "/events", leadH)).statusCode,
      200,
    );
    // leave: the room disappears for the one who left.
    assert.equal(
      (await invite(room2, { action: "leave" }, leadH)).statusCode,
      200,
    );
    empty404(await get("/rooms/" + room2 + "/events", leadH), "退出后不可读");
    // remove: the host removes a member of another room; the removed member
    // loses access at once.
    const leadCreated = await post("/rooms", {}, leadH);
    assert.equal(leadCreated.json().code, "created", leadCreated.body);
    const roomL = leadCreated.json().roomId as string;
    await invite(
      roomL,
      { action: "invite", uid: "ops", role: "member" },
      leadH,
    );
    await invite(roomL, { action: "accept" }, opsH);
    assert.equal(
      (await get("/rooms/" + roomL + "/events", opsH)).statusCode,
      200,
    );
    assert.equal(
      (await invite(roomL, { action: "remove", uid: "ops" }, leadH)).statusCode,
      200,
    );
    empty404(await get("/rooms/" + roomL + "/events", opsH), "被移除后不可读");
    assert.equal((await roomRow(roomL)).state, "active");
    const beforeRevoke = await rev(room2);
    await fresh();
    // Epoch change on a member: the next request fails closed and the room
    // pauses for re-opening, with a web-delivered notice and no group row.
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{epoch}','9') WHERE tenant=$1 AND kind='people' AND id='ops'",
      tenant,
    );
    empty404(
      await post(
        "/rooms/" + room2 + "/requests",
        {
          topicId: topic2,
          requestId: "revoked-epoch",
          expectedRevision: beforeRevoke,
          mode: "solo",
          question: "成员代际变化后不应写入",
          targets: [{ uid: "qa" }],
        },
        qaH,
      ),
      "成员 epoch 变化后写入",
    );
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{epoch}','1') WHERE tenant=$1 AND kind='people' AND id='ops'",
      tenant,
    );
    const paused2 = await roomRow(room2);
    assert.equal(paused2.state, "paused");
    assert.equal(paused2.reopen_required, true);
    assert(paused2.revision > beforeRevoke, "暂停递增 revision");
    const notice2 = await one(
      "SELECT e.kind,e.source,o.channel,o.state AS ostate,o.remote_id FROM room_event e JOIN room_outbox o ON o.tenant=e.tenant AND o.room=e.room AND o.seq=e.seq WHERE e.tenant=$1 AND e.room=$2 AND e.kind='paused'",
      tenant,
      room2,
    );
    assert(notice2, "成员失效写入固定通知");
    assert.equal(notice2.channel, "web");
    assert.equal(notice2.ostate, "delivered");
    assert.equal(notice2.remote_id, null);
    assert.equal(await groupOutbox(), 0);
    empty404(await get("/rooms/" + room2 + "/events", qaH), "重新开房前不可读");
    // Directory person becomes inactive: same fail-closed behaviour.
    const otherH = await login("other");
    const otherCreated = await post("/rooms", {}, otherH);
    assert.equal(otherCreated.json().code, "created", otherCreated.body);
    const room3 = otherCreated.json().roomId as string;
    await invite(
      room3,
      { action: "invite", uid: "ops", role: "member" },
      otherH,
    );
    await invite(room3, { action: "accept" }, opsH);
    assert.equal(
      (await get("/rooms/" + room3 + "/events", opsH)).statusCode,
      200,
    );
    await fresh();
    const beforeInactive = await rev(room3);
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}','false') WHERE tenant=$1 AND kind='people' AND id='ops'",
      tenant,
    );
    empty404(
      await get("/rooms/" + room3 + "/events", otherH),
      "成员停用后写入",
    );
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{active}','true') WHERE tenant=$1 AND kind='people' AND id='ops'",
      tenant,
    );
    const paused3 = await roomRow(room3);
    assert.equal(paused3.state, "paused");
    assert.equal(paused3.reopen_required, true);
    assert(paused3.revision > beforeInactive);
    assert.equal(await groupOutbox(), 0);
    // Stale directory: fail closed without consulting any historical roster.
    const newH2 = await login("new");
    const newCreated = await post("/rooms", {}, newH2);
    assert.equal(newCreated.json().code, "created", newCreated.body);
    const room4 = newCreated.json().roomId as string;
    const callsBeforeStale = listCalls;
    await sql(
      "UPDATE record SET body=jsonb_set(body,'{lastSync}','0') WHERE tenant=$1 AND kind='policies' AND id='system'",
      tenant,
    );
    empty404(await get("/rooms/" + room4 + "/events", newH2), "目录过期时拒绝");
    await freshDirectory();
    assert.equal(listCalls, callsBeforeStale, "目录过期不使用历史群名单");
    assert.equal((await roomRow(room4)).state, "paused");
    console.log("T6 过期清理、成员变化与撤权通过");

    // ========== T7/T8: bind to a group, future messages only, unlink ==========
    const opsCreated = await post("/rooms", {}, opsH);
    assert.equal(opsCreated.json().code, "created", opsCreated.body);
    const room5 = opsCreated.json().roomId as string;
    const topic5 = defaultTopicId(tenant, room5);
    await invite(room5, { action: "invite", uid: "dev", role: "member" }, opsH);
    await invite(room5, { action: "accept" }, devH);
    const preview = (roomId: string, h: Record<string, string>) =>
      post("/rooms/" + roomId + "/link-group", { action: "preview" }, h);
    const link = (roomId: string, body: object, h: Record<string, string>) =>
      post("/rooms/" + roomId + "/link-group", { action: "link", ...body }, h);
    const unlink = (roomId: string, body: object, h: Record<string, string>) =>
      post(
        "/rooms/" + roomId + "/link-group",
        { action: "unlink", ...body },
        h,
      );
    // A group room in chat 'group' (opened through the group bridge) blocks
    // binding another room to that same group.
    const groupInput = {
      tenantKey,
      chatId: "group",
      text: "开房",
      senderId: "dev",
      messageId: randomUUID(),
      eventId: randomUUID(),
      createdAtMs: Date.now(),
    };
    await queue.enqueue(groupInput);
    const groupRoom = await queue.transaction((tx) =>
      queue.apply(
        tx,
        groupInput,
        { tenant, uid: "dev", epoch: 1 },
        { tenantKey, chatId: "group", uids: ["dev", "qa", "ops"] },
      ),
    );
    assert.equal(groupRoom.code, "opened");
    // A non-host cannot preview or link.
    empty404(await preview(room5, devH), "非房主预览");
    empty404(
      await link(
        room5,
        {
          chatId: "group2",
          expectedRevision: await rev(room5),
          expectedDigest: "a".repeat(64),
        },
        devH,
      ),
      "非房主绑群",
    );
    // Host preview lists only whitelisted groups the caller belongs to.
    const previewed = await preview(room5, opsH);
    assert.equal(previewed.statusCode, 200, previewed.body);
    const pv = previewed.json();
    assert.equal(pv.origin, "web");
    assert.equal(pv.linked, false);
    assert.equal(pv.revision, await rev(room5));
    assert.equal(pv.startSeq, (await roomRow(room5)).next_seq);
    const byChat = Object.fromEntries(
      pv.candidates.map((c: any) => [c.chatId, c]),
    );
    assert.equal(byChat.group.reason, "group_has_room");
    assert.equal(byChat.group.canLink, false);
    assert.equal(
      "existingRoomId" in byChat.group,
      false,
      "非该群房成员不返回房间标识",
    );
    assert.equal(byChat.group2.canLink, true);
    assert.deepEqual(byChat.group2.diff.missingInGroup, []);
    assert.deepEqual(byChat.group2.diff.notInRoom, ["qa"]);
    assert.equal(byChat.group2.groupSize, 3);
    const digest2 = byChat.group2.digest as string;
    assert.equal(
      digest2,
      linkDigest(room5, pv.revision, rosters.group2, pv.startSeq),
    );
    // Roster without a web member (dev): the group is still listed for ops
    // (who is in it), preview flags the gap and link answers 409.
    rosters.group3 = ["qa", "ops"];
    const noMember = (await preview(room5, opsH))
      .json()
      .candidates.find((c: any) => c.chatId === "group3");
    assert(noMember, "调用者所在的群应被列出");
    assert.equal(noMember.canLink, false);
    assert.equal(noMember.reason, "members_not_in_group");
    assert.deepEqual(noMember.diff.missingInGroup, ["dev"]);
    const notInGroup = await link(
      room5,
      {
        chatId: "group3",
        expectedRevision: pv.revision,
        expectedDigest: noMember.digest,
      },
      opsH,
    );
    assert.equal(notInGroup.statusCode, 409, notInGroup.body);
    assert.equal(notInGroup.json().code, "members_not_in_group");
    rosters.group3 = ["dev", "qa", "ops"];
    // Stale revision / stale digest / unavailable group all fail and leave
    // the web room exactly as it was.
    const staleRev = await link(
      room5,
      {
        chatId: "group2",
        expectedRevision: pv.revision + 5,
        expectedDigest: digest2,
      },
      opsH,
    );
    assert.equal(staleRev.statusCode, 409, staleRev.body);
    assert.equal(staleRev.json().code, "stale_revision");
    rosters.group2 = ["dev", "qa", "ops", "lead"];
    const staleGroup = await link(
      room5,
      {
        chatId: "group2",
        expectedRevision: pv.revision,
        expectedDigest: digest2,
      },
      opsH,
    );
    assert.equal(staleGroup.statusCode, 409, staleGroup.body);
    assert.equal(staleGroup.json().code, "stale_group");
    rosters.group2 = ["dev", "qa", "ops"];
    brokenChat = "group2";
    const unavailable = await link(
      room5,
      {
        chatId: "group2",
        expectedRevision: pv.revision,
        expectedDigest: digest2,
      },
      opsH,
    );
    assert.equal(unavailable.statusCode, 409, unavailable.body);
    assert.equal(unavailable.json().code, "group_unavailable");
    brokenChat = undefined;
    const hasRoom = await link(
      room5,
      {
        chatId: "group",
        expectedRevision: pv.revision,
        expectedDigest: linkDigest(
          room5,
          pv.revision,
          rosters.group,
          pv.startSeq,
        ),
      },
      opsH,
    );
    assert.equal(hasRoom.statusCode, 409, hasRoom.body);
    assert.equal(hasRoom.json().code, "group_has_room");
    // Invalid bodies: unknown keys and bad action are 400.
    assert.equal(
      (
        await post(
          "/rooms/" + room5 + "/link-group",
          { action: "preview", roomId: room5 },
          opsH,
        )
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await post(
          "/rooms/" + room5 + "/link-group",
          { action: "link", chatId: "group2" },
          opsH,
        )
      ).statusCode,
      400,
    );
    const stillWeb = await roomRow(room5);
    assert.equal(stillWeb.origin, "web");
    assert.equal(stillWeb.chat_id, null);
    assert.deepEqual(stillWeb.members_snapshot, []);
    assert.equal(stillWeb.link_start_seq, null);
    assert.equal(await groupOutbox(), 0);
    // Successful link: only future messages sync.
    const linked = await link(
      room5,
      {
        chatId: "group2",
        expectedRevision: pv.revision,
        expectedDigest: digest2,
      },
      opsH,
    );
    assert.equal(linked.statusCode, 200, linked.body);
    const linkedBody = linked.json();
    assert.equal(linkedBody.code, "ok");
    assert.equal(linkedBody.origin, "feishu");
    assert.equal(linkedBody.chatId, "group2");
    assert.equal(linkedBody.linkStartSeq, pv.startSeq);
    const linkedRow = await roomRow(room5);
    assert.equal(linkedRow.origin, "feishu");
    assert.equal(linkedRow.chat_id, "group2");
    assert.deepEqual(linkedRow.members_snapshot, ["dev", "ops", "qa"]);
    assert.equal(linkedRow.link_start_seq, pv.startSeq);
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM room_audit WHERE tenant=$1 AND room=$2 AND action='link_group' AND target='group2'",
          tenant,
          room5,
        )
      ).length,
      1,
    );
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu'",
          tenant,
          room5,
        )
      ).length,
      0,
      "绑群前没有任何旧正文进入飞书队列",
    );
    // Future message after linking goes through the group path.
    const say = await post(
      "/rooms/" + room5 + "/messages",
      {
        clientMessageId: "say-after-link",
        kind: "say",
        text: "绑定后的新内容",
      },
      opsH,
    );
    assert.equal(say.statusCode, 200, say.body);
    const saySeq = say.json().seq as number | undefined;
    if (saySeq !== undefined) assert(saySeq >= linkedBody.linkStartSeq);
    const pendingRow = await one(
      "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu' AND state='pending'",
      tenant,
      room5,
    );
    assert(pendingRow, "绑群后新消息进入飞书待发");
    assert(pendingRow.seq >= linkedBody.linkStartSeq);
    const bridge = new BridgeQueue(db, tenantKey);
    const next = await bridge.next("group2");
    assert(next);
    assert.equal(next.room, room5);
    const ref = { id: pendingRow.id, room: room5 };
    const claimed = await bridge.transition(
      "group2",
      ref,
      rosters.group2,
      "claim",
    );
    assert(claimed);
    assert(!claimed.text.includes("口径"), "不追发任何旧正文");
    assert(
      await bridge.transition(
        "group2",
        ref,
        rosters.group2,
        "check",
        claimed.attempts,
      ),
    );
    await bridge.transition(
      "group2",
      ref,
      rosters.group2,
      "finish",
      claimed.attempts,
      "receipt",
    );
    assert.equal(
      (
        await one(
          "SELECT state,remote_id FROM room_outbox WHERE tenant=$1 AND id=$2",
          tenant,
          pendingRow.id,
        )
      ).state,
      "delivered",
    );
    // After linking the room is a group room again: /sync and /reports work.
    await freshDirectory();
    assert.equal(
      (await get("/rooms/" + room5 + "/sync", opsH)).statusCode,
      200,
    );
    assert.equal(
      (await get("/rooms/" + room5 + "/reports", opsH)).statusCode,
      200,
    );
    // Unlink with a pending group delivery is busy.
    const say2 = await post(
      "/rooms/" + room5 + "/messages",
      { clientMessageId: "say-busy", kind: "say", text: "待发内容" },
      opsH,
    );
    assert.equal(say2.statusCode, 200, say2.body);
    const busy = await unlink(
      room5,
      { expectedRevision: await rev(room5) },
      opsH,
    );
    assert.equal(busy.statusCode, 409, busy.body);
    assert.equal(busy.json().code, "busy");
    const pending2 = await one(
      "SELECT * FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu' AND state='pending'",
      tenant,
      room5,
    );
    const claimed2 = await bridge.transition(
      "group2",
      { id: pending2.id, room: room5 },
      rosters.group2,
      "claim",
    );
    assert(claimed2, "待发行应可领取");
    await bridge.transition(
      "group2",
      { id: pending2.id, room: room5 },
      rosters.group2,
      "finish",
      claimed2.attempts,
      "receipt",
    );
    // Native group rooms cannot be unlinked (404).
    empty404(
      await unlink(
        groupRoom.roomId!,
        { expectedRevision: await rev(groupRoom.roomId!) },
        devH,
      ),
      "原生群房不可解绑",
    );
    const unlinked = await unlink(
      room5,
      { expectedRevision: await rev(room5) },
      opsH,
    );
    assert.equal(unlinked.statusCode, 200, unlinked.body);
    assert.equal(unlinked.json().code, "ok");
    assert.equal(unlinked.json().origin, "web");
    const unlinkedRow = await roomRow(room5);
    assert.equal(unlinkedRow.origin, "web");
    assert.equal(unlinkedRow.chat_id, null);
    assert.equal(unlinkedRow.link_start_seq, null);
    assert.deepEqual(unlinkedRow.members_snapshot, []);
    assert.equal(unlinkedRow.revision, linkedRow.revision + 1);
    // Back to pure web delivery: a new request produces no group row.
    await fresh();
    const back = await post(
      "/rooms/" + room5 + "/requests",
      {
        topicId: topic5,
        requestId: "after-unlink",
        expectedRevision: await rev(room5),
        mode: "solo",
        question: "解绑后的新问题",
        targets: [{ uid: "ops" }],
      },
      opsH,
    );
    assert.equal(back.statusCode, 200, back.body);
    // Historical Feishu receipts stay as delivered facts, but nothing is
    // pending and the new request is delivered on the web channel only.
    assert.equal(
      (
        await one(
          "SELECT count(*)::int AS n FROM room_outbox WHERE tenant=$1 AND room=$2 AND state='pending'",
          tenant,
          room5,
        )
      ).n,
      0,
    );
    assert.equal(
      (
        await one(
          "SELECT count(*)::int AS n FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu'",
          tenant,
          room5,
        )
      ).n,
      2,
      "解绑不追发也不产生新的飞书行",
    );
    const backSeq = back.json().result.seq as number;
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu' AND seq >= $3",
          tenant,
          room5,
          backSeq,
        )
      ).length,
      0,
      "解绑后的新事件不再进入飞书通道",
    );
    // Re-link to another whitelisted group: the boundary moves to the new
    // next_seq and no old event ever gets a Feishu row.
    const pv2 = (await preview(room5, opsH)).json();
    const group3 = pv2.candidates.find((c: any) => c.chatId === "group3");
    assert.equal(group3.canLink, true);
    const relinked = await link(
      room5,
      {
        chatId: "group3",
        expectedRevision: pv2.revision,
        expectedDigest: group3.digest,
      },
      opsH,
    );
    assert.equal(relinked.statusCode, 200, relinked.body);
    assert.equal(relinked.json().linkStartSeq, pv2.startSeq);
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu' AND state='pending' AND seq < $3",
          tenant,
          room5,
          relinked.json().linkStartSeq,
        )
      ).length,
      0,
      "重绑前没有任何待发飞书行",
    );
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM room_outbox WHERE tenant=$1 AND room=$2 AND channel='feishu' AND remote_id IS NULL",
          tenant,
          room5,
        )
      ).length,
      0,
      "历史飞书行均已送达，不会追发",
    );
    // ========== concurrency ==========
    // Free group3 again and give dev and ops one fresh web room each.
    rosters.group3 = ["dev", "qa", "ops"];
    await sql("DELETE FROM room WHERE tenant=$1 AND id=$2", tenant, room5);
    const opsRoom = await post("/rooms", {}, opsH);
    assert.equal(opsRoom.json().code, "created", opsRoom.body);
    const room7 = opsRoom.json().roomId as string;
    const devRoom = await post("/rooms", {}, devH);
    assert.equal(devRoom.json().code, "created", devRoom.body);
    const room6 = devRoom.json().roomId as string;
    // Same room, two confirmations at once: exactly one wins; the other sees
    // the room already bound and is refused with 409.
    const pv7 = (await preview(room7, opsH)).json();
    const c7 = pv7.candidates.find((c: any) => c.chatId === "group2");
    assert.equal(c7.canLink, true, JSON.stringify(pv7));
    const [sameA, sameB] = await Promise.all([
      link(
        room7,
        {
          chatId: "group2",
          expectedRevision: pv7.revision,
          expectedDigest: c7.digest,
        },
        opsH,
      ),
      link(
        room7,
        {
          chatId: "group2",
          expectedRevision: pv7.revision,
          expectedDigest: c7.digest,
        },
        opsH,
      ),
    ]);
    assert.deepEqual(
      [sameA.statusCode, sameB.statusCode].sort(),
      [200, 409],
      sameA.body + " / " + sameB.body,
    );
    const back2 = await unlink(
      room7,
      { expectedRevision: await rev(room7) },
      opsH,
    );
    assert.equal(back2.statusCode, 200, back2.body);
    assert.equal((await roomRow(room7)).origin, "web");
    // Two web rooms (dev, ops) confirm to the same free group at once:
    // exactly one succeeds; the loser stays an untouched web room.
    const pvA = (await preview(room6, devH)).json();
    const pvB = (await preview(room7, opsH)).json();
    const candA = pvA.candidates.find((c: any) => c.chatId === "group3");
    const candB = pvB.candidates.find((c: any) => c.chatId === "group3");
    assert.equal(candA.canLink, true, JSON.stringify(pvA));
    assert.equal(candB.canLink, true, JSON.stringify(pvB));
    const [raceA, raceB] = await Promise.all([
      link(
        room6,
        {
          chatId: "group3",
          expectedRevision: pvA.revision,
          expectedDigest: candA.digest,
        },
        devH,
      ),
      link(
        room7,
        {
          chatId: "group3",
          expectedRevision: pvB.revision,
          expectedDigest: candB.digest,
        },
        opsH,
      ),
    ]);
    assert.deepEqual(
      [raceA.statusCode, raceB.statusCode].sort(),
      [200, 409],
      raceA.body + " / " + raceB.body,
    );
    const loser = raceA.statusCode === 409 ? room6 : room7;
    const loserRow = await roomRow(loser);
    assert.equal(loserRow.origin, "web");
    assert.equal(loserRow.chat_id, null);
    assert.deepEqual(loserRow.members_snapshot, []);
    assert.equal(loserRow.link_start_seq, null);
    assert.equal(
      (
        await sql(
          "SELECT 1 FROM room WHERE tenant=$1 AND chat_id='group3' AND state<>'ended'",
          tenant,
        )
      ).length,
      1,
      "同群仅一间开放房",
    );
    console.log("T7-T8 绑群、只同步未来消息、解绑与并发通过");
    console.log("room-web-origin passed");
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
  for (const key of Object.keys(process.env))
    if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
}
