import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { hash } from "../packages/domain/model.ts";
const pg = await cluster("test-agents-" + randomUUID());
try {
  const tenant = "fixture",
    tenantKey = "sample",
    chatId = "group",
    origin = "http://127.0.0.1";
  const url = await pg.database("wb_room_agents");
  const db = new Store(url, tenant);
  try {
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    process.env.WB_ROOM_ENABLED = "true";
    const extra = Array.from({ length: 10 }, (_, i) => "extra" + i);
    for (const uid of extra)
      await db.pool.query(
        "INSERT INTO record(tenant,kind,id,body) SELECT tenant,kind,$1,jsonb_set(body,'{id}',to_jsonb($1::text)) FROM record WHERE kind='people' AND id='dev'",
        [uid],
      );
    let roster = ["dev", "qa", "ops", "lead", "analyst", ...extra];
    const app = await application({
      db,
      origin,
      demo: true,
      roomSource: { tenantKey, listMembers: async () => roster },
    });
    const sql = async (q: string, ...args: unknown[]) =>
      (await db.pool.query(q, args)).rows;
    async function send(text: string, senderId = "dev") {
      const input = {
        tenantKey,
        chatId,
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
          { tenantKey, chatId, uids: roster },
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
    const post = (d: Device, payload: object, server = app) =>
      server.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: "127.0.0.1", authorization: "Bearer " + d.token },
        payload,
      });
    async function rpc(d: Device, payload: object, status = 200) {
      const res = await post(d, payload);
      assert.equal(res.statusCode, status, res.body);
      return res.json();
    }
    try {
      const a = await device("dev"),
        b = await device("qa");
      const roomId = (await send("开房")).roomId!;
      await send("补充 加入前记录");
      const joined = await send("加入", "qa");
      assert.equal(joined.code, "joined");
      const bind = { op: "room_bind", roomId, consent: true, mode: "review" };

      await rpc(a, { ...bind, slot: "A" });
      await rpc(b, { ...bind, slot: "B" });
      const ids = roster;
      const bridge = () => new BridgeQueue(db, tenantKey);
      const info = async () => (await sql("SELECT * FROM room"))[0];
      const poll = async (slot: string) =>
        (await rpc(slot === "A" ? a : b, { op: "room_poll", roomId })).job;
      const submit = (job: any, text?: string) =>
        post(job.slot === "A" ? a : b, {
          op: "room_result",
          roomId,
          jobId: job.jobId,
          revision: job.revision,
          ...(text ? { status: "ok", text } : { status: "declined" }),
        });
      async function flush(fail = false) {
        const q = bridge();
        const ref = await q.next(chatId);
        assert(ref);
        const o = await q.transition(chatId, ref, ids, "claim");
        assert(o);
        assert(await q.transition(chatId, ref, ids, "check", o.attempts));
        await q.transition(
          chatId,
          ref,
          ids,
          "finish",
          o.attempts,
          fail ? undefined : "receipt",
        );
        return o.text;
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
      const path = "/rooms/" + roomId;
      const get = (
        url = path + "/events",
        h: Record<string, string> = headers,
      ) => app.inject({ method: "GET", url, headers: h });
      const write = (payload: object, h: Record<string, string> = headers) =>
        app.inject({
          method: "POST",
          url: path + "/messages",
          headers: h,
          payload,
        });
      const manage = async (payload: object, h = headers, status = 200) => {
        const r = await app.inject({
          method: "POST",
          url: path + "/members",
          headers: h,
          payload,
        });
        assert.equal(r.statusCode, status, r.body);
      };
      const observer = await login("ops");
      const qa = await login("qa");
      const v = { roomId, agentsV2: true };
      const create = {
        ...v,
        op: "room_agent_bind",
        consent: true,
        mode: "review",
        alias: "C",
        roleText: "评审",
      };
      // Simulate the pre-upgrade job columns, then verify backfill and repeated boot.
      await send("A 旧题");
      const old = await poll("A");
      await sql(
        "ALTER TABLE room_job DROP COLUMN agent_id; DROP VIEW room_binding; DROP TRIGGER mirror_room_legacy ON room_member; DROP TABLE room_agent; ALTER TABLE room_member DROP COLUMN visible_from",
      );
      await sql(`INSERT INTO room(tenant,chat_id,id,owner,members_snapshot,next_seq,state)
        VALUES('fixture','missing','missing','dev','["dev","qa"]',8,'ended');
        INSERT INTO room_member(tenant,room,uid,epoch,slot) VALUES('fixture','missing','qa',1,'B')`);
      await db.migrate();
      await sql("UPDATE room SET next_seq=9 WHERE id='missing'");
      await db.migrate();
      assert.equal(
        (
          await sql("SELECT visible_from FROM room_member WHERE room='missing'")
        )[0].visible_from,
        8,
      );
      await sql("DELETE FROM room WHERE id='missing'");
      const page = (await get(undefined, qa)).json();
      assert.equal(page.items[0].seq, joined.seq);
      assert.equal(page.items[0].kind, "joined");
      assert.deepEqual(await poll("A"), old);
      assert.equal((await submit(old, "旧答复")).statusCode, 200);
      while (await bridge().next(chatId)) await flush();
      await send("B 升级后");
      const upgraded = await poll("B");
      assert(
        upgraded.events.every(
          (event: { seq: number }) => event.seq >= joined.seq!,
        ),
      );
      assert.equal((await submit(upgraded, "新答复")).statusCode, 200);
      while (await bridge().next(chatId)) await flush();
      await manage({ action: "invite", uid: "ops", role: "observer" }, qa, 409);
      await manage(
        { action: "invite", uid: "outside", role: "member" },
        headers,
        409,
      );
      await manage({ action: "invite", uid: "ops", role: "observer" });
      assert.equal((await get(undefined, observer)).statusCode, 404);
      assert.equal(
        (await get("/rooms", observer)).json().invitations[0].roomId,
        roomId,
      );
      await manage({ action: "accept" }, observer);
      assert.deepEqual((await get(undefined, observer)).json().items, []);
      assert.equal(
        (
          await write(
            { clientMessageId: "test", kind: "ask", target: "A", text: "拒绝" },
            observer,
          )
        ).statusCode,
        409,
      );
      assert.equal((await send("讨论 禁止", "ops")).code, "denied");
      await rpc(await device("ops"), create, 404);
      await rpc(a, { ...create, agentsV2: undefined }, 400);
      const { agentId } = await rpc(a, create);
      await rpc(b, create, 403);
      await rpc(a, create, 409);
      await rpc(a, { ...create, alias: "D" }, 409);
      await rpc(b, { ...create, alias: "D", agentId }, 409);
      await rpc(a, { ...create, agentId, roleText: "房主" });
      await manage(
        { action: "configure", agentId, state: "active", position: 3 },
        qa,
        409,
      );
      assert.equal(
        (await rpc(a, { op: "room_list", agentsV2: true })).rooms[0].roomId,
        roomId,
      );
      const cp = { ...v, op: "room_agent_poll", agentId };
      await rpc(b, cp, 403);
      assert.equal((await send("讨论 主题")).code, "queued");
      for (const slot of ["A", "B", "C"]) {
        const job = slot === "C" ? (await rpc(a, cp)).job : await poll(slot);
        assert.equal(job.slot, slot);
        assert(!job.events.some((e: any) => e.text.includes("旧")));
        if (slot === "C") {
          assert.equal(job.roleText, "房主");
          assert.equal(job.agentId, agentId);
          assert.equal(await poll("A"), null);
          await rpc(a, {
            op: "room_result",
            ...v,
            agentId,
            jobId: job.jobId,
            revision: job.revision,
            status: "ok",
            text: "三",
          });
        } else assert.equal((await submit(job, slot)).statusCode, 200);
        while (await bridge().next(chatId)) await flush();
      }
      assert.equal((await info()).remaining, 0);
      assert((await get(undefined, observer)).json().items.length > 0);
      for (const h of [headers, qa, observer])
        await manage({ action: "shareHistory" }, h);
      assert.equal((await send("C 点名")).code, "queued");
      const [first, second] = await Promise.all([rpc(a, cp), rpc(a, cp)]);
      assert.equal(first.job.slot, "C");
      assert.deepEqual(first, second);
      assert.deepEqual(
        first.job.events.map((e: any) => e.text),
        ["点名"],
      );
      assert.deepEqual(Object.keys(first.job).sort(), [
        "agentId",
        "events",
        "jobId",
        "revision",
        "roleText",
        "roomId",
        "slot",
      ]);
      assert.equal(await poll("A"), null);
      await rpc(a, { ...v, agentId, op: "room_agent_unbind" });
      assert.equal(
        (await rpc(a, { op: "room_list" })).rooms[0].boundHere,
        true,
      );
      await rpc(a, { ...create, agentId });
      await send("继续");
      assert.equal((await send("讨论 退出前")).code, "queued");
      assert.equal((await send("B 撤销")).code, "queued");
      const withdrawn = await poll("B");
      assert.equal(withdrawn.slot, "B");
      assert.equal((await send("退出", "qa")).code, "paused");
      assert.equal((await info()).remaining, 0);
      assert.equal((await info()).next_slot, null);
      assert.equal((await submit(withdrawn, "过期")).statusCode, 404);
      assert.equal((await get(undefined, qa)).statusCode, 404);
      await rpc(b, { op: "room_poll", roomId }, 404);
      assert.equal((await rpc(a, cp)).job, null);
      assert.equal((await send("继续")).code, "resumed");
      assert.equal((await send("讨论 退出后")).code, "queued");
      const active = await poll("A");
      assert.equal(
        (
          await write({
            kind: "ask",
            target: "B",
            text: "已移除",
            clientMessageId: "removed",
          })
        ).json().code,
        "unbound",
      );
      assert.equal((await send("B 已移除")).code, "unbound");
      // 无效目标只提示、不派发：不改任务、不改房间状态，已选槽位按 position 排序。
      const beforeHint = await info();
      const beforeHintJobs = (
        await sql("SELECT count(*)::int AS n FROM room_job")
      )[0].n;
      for (const cmd of ["B 已移除", "D 问题"]) {
        assert.equal((await send(cmd)).code, "unbound", cmd);
        assert.equal(
          (
            await sql("SELECT text FROM room_outbox ORDER BY seq DESC LIMIT 1")
          )[0].text,
          cmd[0] + " 未绑定，未派发。当前已选：A、C；例：A 请只回答蓝色",
          cmd,
        );
        const after = await info();
        for (const key of [
          "state",
          "revision",
          "remaining",
          "next_slot",
          "topic_seq",
          "instruction_seq",
        ])
          assert.deepEqual(after[key], beforeHint[key], cmd + " " + key);
        assert.equal(
          (await sql("SELECT count(*)::int AS n FROM room_job"))[0].n,
          beforeHintJobs,
          cmd,
        );
      }
      assert.deepEqual(await poll("A"), active);
      assert.equal((await submit(active, "重开")).statusCode, 200);
      while (await bridge().next(chatId)) await flush();
      const last = (await rpc(a, cp)).job;
      assert.equal(last.slot, "C");
      await rpc(a, {
        op: "room_result",
        ...v,
        agentId,
        jobId: last.jobId,
        revision: last.revision,
        status: "ok",
        text: "接力完成",
      });
      while (await bridge().next(chatId)) await flush();
      assert.equal((await info()).remaining, 0);
      await sql(
        "UPDATE room_agent SET seen=now()-interval '1 minute' WHERE alias='C'",
      );
      {
        const beforeOffline = (
          await sql("SELECT count(*)::int AS n FROM room_job")
        )[0].n;
        assert.equal((await send("C 离线")).code, "paused");
        assert.equal((await info()).state, "paused");
        assert.equal(
          (await sql("SELECT count(*)::int AS n FROM room_job"))[0].n,
          beforeOffline,
        );
      }
      process.env.WB_ROOM_AGENTS_V2 = "false";
      await rpc(a, cp, 404);
      assert.equal(
        (await sql("SELECT count(*)::int AS n FROM room_agent"))[0].n,
        3,
      );
      process.env.WB_ROOM_AGENTS_V2 = "true";
      await rpc(a, cp);
      await send("继续");
      await manage({ action: "invite", uid: "lead", role: "member" });
      const lead = await login("lead");
      await manage({ action: "accept" }, lead);
      assert.equal(
        (
          await write(
            { kind: "say", text: "加入", clientMessageId: "say" },
            lead,
          )
        ).statusCode,
        200,
      );
      await manage({ action: "invite", uid: "analyst", role: "member" });
      await manage({ action: "accept" }, await login("analyst"));
      const analyst = await device("analyst");
      for (const uid of extra.slice(0, 8))
        await manage({ action: "invite", uid, role: "observer" });
      await manage(
        { action: "invite", uid: extra[9], role: "observer" },
        headers,
        409,
      );
      const l = await device("lead");
      const x = await rpc(l, { ...create, alias: "D" });
      assert.equal(
        (await rpc(l, { op: "room_agents", ...v })).agents[0].agentId,
        x.agentId,
      );
      await rpc(l, { ...create, alias: "E" });
      await rpc(analyst, { ...create, alias: "F" });
      await rpc(analyst, { ...create, alias: "B" });
      await rpc(analyst, { ...create, alias: "G" }, 400);
      assert.equal((await sql("SELECT * FROM room_binding")).length, 6);
      await manage({
        action: "configure",
        agentId: x.agentId,
        position: 1,
        state: "paused",
      });
      await rpc(l, { ...cp, agentId: x.agentId }, 403);
      await manage({ action: "removeAgent", agentId: x.agentId });
      await rpc(l, { ...cp, agentId: x.agentId }, 403);
      assert.equal((await send("E 移除")).code, "queued");
      // 托管房格式错误只回提示：不取消在途任务、不新增派发，已选槽位按 position 排序。
      {
        const pendingJob = async () =>
          (
            await sql(
              "SELECT count(*)::int AS n FROM room_job WHERE state IN ('pending','claimed')",
            )
          )[0].n;
        assert.equal(await pendingJob(), 1);
        for (const [cmd, code] of [
          ["E问题", "help"],
          ["@_user_2 E", "help"],
          ["E　", "invalid"],
          ["hello", "help"],
        ] as const) {
          assert.equal((await send(cmd)).code, code, cmd);
          assert.equal(await pendingJob(), 1, cmd);
          const text = (
            await sql("SELECT text FROM room_outbox ORDER BY seq DESC LIMIT 1")
          )[0].text;
          assert.ok(
            text.includes("当前已选：A、B、C、E、F"),
            cmd + ": " + text,
          );
          assert.ok(text.includes("飞书提及菜单"), cmd + ": " + text);
        }
      }
      const beforeRemove = (
        await sql("SELECT count(*)::int AS n FROM room_job")
      )[0].n;
      await manage({ action: "remove", uid: "lead" });
      assert.equal((await info()).state, "paused");
      assert.equal((await send("继续")).code, "resumed");
      assert.equal(
        (await sql("SELECT count(*)::int AS n FROM room_job"))[0].n,
        beforeRemove,
      );
      assert.equal((await get(undefined, lead)).statusCode, 404);
      await send("C 变更");
      roster = ids.slice(0, 2);
      await rpc(a, cp, 404);
      assert((await info()).reopen_required);
      console.log("多人授权、分代领取、接力、历史边界与撤销通过");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
