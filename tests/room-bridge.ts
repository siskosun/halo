import assert from "node:assert/strict";
import { application } from "../apps/server/http.ts";
import { hash } from "../packages/domain/model.ts";
import { randomUUID, randomBytes } from "node:crypto";
import type { EventDispatcher } from "@larksuiteoapi/node-sdk";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { roomBridge } from "../apps/worker/room-bridge.ts";
import type { RoomOptions } from "../packages/adapters/room-feishu.ts";

const pg = await cluster("test-bridge-" + randomUUID());
try {
  const db = new Store(await pg.database("wb_room_test"), "fixture");
  try {
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const env = {
      FEISHU_APP_ID: "cli_1111111111111111",
      FEISHU_APP_SECRET: "fake",
      FEISHU_ID_FIELD: "user_id",
      WB_ROOM_TENANT_KEY: "test",
      WB_ROOM_CHAT_IDS: "oc_test",
      WB_ROOM_BOT_OPEN_ID: "ou_bot",
      WB_ROOM_ENABLED: "true",
      WB_ROOM_EXCLUSIVE: "true",
    };
    let dispatcher!: EventDispatcher,
      opens = 0,
      closes = 0,
      ids = ["dev", "qa"],
      failure = "",
      pauseOnMemberRead = 0,
      statusOnRead = 0,
      rosterFailure = "",
      beforeSend: undefined | (() => Promise<void>);
    const sent = new Map<string, string>(),
      attempts: string[] = [];
    const options: RoomOptions = {
      env,
      makeWS(params) {
        opens++;
        return {
          async start({ eventDispatcher }) {
            dispatcher = eventDispatcher;
            params.onReady?.();
          },
          close() {
            closes++;
          },
        };
      },
      async call(_, body) {
        const ok = (data: object) => Response.json({ code: 0, data });
        if (!body && statusOnRead > 0 && --statusOnRead === 0) {
          await emit("状态");
          if (rosterFailure === "api") throw Error("member api down");
          return ok({
            items: [{ member_id: "dev", member_id_type: "user_id" }],
            has_more: false,
          });
        }
        if (!body && pauseOnMemberRead > 0 && --pauseOnMemberRead === 0)
          await emit("暂停");
        if (!body)
          return ok({
            items: ids.map((member_id) => ({
              member_id,
              member_id_type: "user_id",
            })),
            has_more: false,
          });
        const { uuid, receive_id, content } = body as Record<string, string>;
        assert.equal(receive_id, "oc_test");
        attempts.push(uuid);
        if (failure === "429")
          return new Response(null, {
            status: 429,
            headers: { "Retry-After": "12" },
          });
        if (failure === "230049") return Response.json({ code: 230049 });
        sent.set(uuid, JSON.parse(content).text);
        await beforeSend?.();
        if (failure === "offline") throw Error("offline");
        return ok({ message_id: "receipt" });
      },
    };
    const create = (
      overrides: NodeJS.ProcessEnv = {},
      origin = "https://example.test",
    ) =>
      roomBridge(db, origin, "feishu", {
        ...options,
        env: { ...env, ...overrides },
      });
    assert.equal(create({ WB_ROOM_ENABLED: "false" }), undefined);
    assert.equal(create({ WB_DUET_DISABLED: "true" }), undefined);
    assert.equal(create({}, "http://example.test"), undefined);
    assert.throws(() => create({ WB_ROOM_EXCLUSIVE: "false" }));
    assert.throws(() => create({ FEISHU_ID_FIELD: "" }));
    assert.equal(opens, 0);
    const sql = async (query: string) => (await db.pool.query(query)).rows;
    const one = async (query: string) => (await sql(query))[0];
    const emit = (
      text: string,
      uid = "dev",
      id: string = randomUUID(),
      chat = "oc_test",
      time = Date.now(),
    ) =>
      dispatcher.invoke(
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
              sender_type: uid === "bot" ? "app" : "user",
              sender_id: { user_id: uid },
            },
            message: {
              chat_type: "group",
              chat_id: chat,
              message_type: "text",
              message_id: id,
              create_time: String(time),
              content: JSON.stringify({ text: "@_user_1 " + text }),
              mentions: [{ key: "@_user_1", id: { open_id: "ou_bot" } }],
            },
          },
        },
        { needCheck: false },
      );
    process.env.WB_ROOM_ENABLED = "true";
    const app = await application({
      db,
      origin: "http://127.0.0.1",
      demo: true,
    });
    const token = "xd_" + randomBytes(32).toString("base64url");
    async function rpc(payload: object) {
      const res = await app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: { host: "127.0.0.1", authorization: "Bearer " + token },
        payload,
      });
      assert.equal(res.statusCode, 200, res.body);
      return res.json();
    }
    async function bind() {
      const roomId: string = (await rpc({ op: "room_list" })).rooms[0].roomId;
      await rpc({
        op: "room_bind",
        roomId,
        slot: "A",
        consent: true,
        mode: "review",
      });
      await rpc({ op: "room_poll", roomId });
      return roomId;
    }
    let bridge = create()!;
    const standby = create()!;
    const send = async (text: string) => {
      await emit(text);
      await bridge.tick();
    };
    const due = () =>
      sql("UPDATE room_outbox SET retry_at=NULL WHERE state='pending'");
    try {
      await bridge.tick();
      await standby.tick();
      assert.equal(opens, 1);
      await emit("开房", "dev", "old", "oc_test", Date.now() - 3600000);
      await emit("开房", "bot");
      await emit("开房", "dev", "x", "oc_bad");
      await emit("开房", "dev", "open");
      await emit("开房", "dev", "open");
      assert.equal((await sql("SELECT * FROM room_inbox")).length, 2);
      await bridge.tick();
      assert.equal(sent.size, 0);
      await bridge.tick();
      assert.equal(sent.size, 1);
      await db.pool.query(
        "INSERT INTO duet_device(tenant,id,uid,epoch,expires,token_hash,pub) VALUES('fixture',$1,'dev',1,now()+interval '1 hour',$2,'fake')",
        [randomBytes(16).toString("hex"), hash(token)],
      );
      let roomId = await bind();
      await emit("A 过期", "dev", "late", "oc_test", Date.now() - 10000);
      await bridge.tick();
      await emit("A 问题", "qa");
      await bridge.tick();
      assert.equal((await sql("SELECT * FROM room_job")).length, 0);
      const result = async () => {
        await send("A 问题");
        const { job } = await rpc({ op: "room_poll", roomId });
        assert(job);
        await rpc({
          op: "room_result",
          roomId,
          jobId: job.jobId,
          revision: job.revision,
          status: "ok",
          text: "测试回答",
        });
      };
      await result();
      failure = "429";
      await bridge.tick();
      assert(
        (
          await one(
            "SELECT retry_at>now()+interval '9 seconds' ok FROM room_outbox WHERE state='pending'",
          )
        ).ok,
      );
      const uuid = attempts.at(-1);
      await bridge.tick();
      assert.equal(attempts.length, 3);
      failure = "230049";
      await due();
      await bridge.tick();
      failure = "offline";
      await due();
      await bridge.tick();
      assert.equal(sent.size, 3);
      assert.equal(
        (await sql("SELECT * FROM room_event WHERE kind='answer'")).length,
        0,
      );
      await bridge.stop();
      bridge = standby;
      failure = "";
      await due();
      await bridge.tick();
      assert.equal(attempts.at(-1), uuid);
      assert.equal(sent.size, 3);
      assert.deepEqual(
        await sql("SELECT actor,text FROM room_event WHERE kind='answer'"),
        [{ actor: "A", text: "测试回答" }],
      );
      assert.equal(
        (await one("SELECT state FROM room_job")).state,
        "delivered",
      );
      assert.equal(sent.get(uuid!), "【A · Codex】\n测试回答");
      await send("A 再问");
      const { job: second } = await rpc({ op: "room_poll", roomId });
      assert.deepEqual(
        second.events.map((e: { text: string }) => e.text),
        ["再问"],
      );
      await rpc({
        op: "room_result",
        roomId,
        jobId: second.jobId,
        revision: second.revision,
        status: "blocked",
      });
      await bridge.tick();
      assert.equal(sent.get(attempts.at(-1)!), "答复已拦截");
      assert.equal(
        (await sql("SELECT * FROM room_event WHERE kind='answer'")).length,
        1,
      );
      assert.equal(
        (
          await sql(
            "SELECT * FROM room_outbox o JOIN room_job j USING(tenant,room,id,revision) WHERE o.remote_id IS NOT NULL AND o.state='delivered' AND j.state='delivered'",
          )
        ).length,
        2,
      );
      assert.equal((await one("SELECT state FROM room")).state, "paused");
      await bridge.tick();
      await send("继续");
      await result();
      // A committed command during the final membership fetch must win over send.
      const beforePause = attempts.length;
      pauseOnMemberRead = 2;
      await bridge.tick();
      assert.equal(attempts.length, beforePause);
      assert.deepEqual(
        await one(
          "SELECT attempts,first_attempt,retry_at FROM room_outbox WHERE state='pending'",
        ),
        { attempts: 0, first_attempt: null, retry_at: null },
      );
      await bridge.tick();
      assert.equal(attempts.length, beforePause + 1);
      assert.equal(sent.get(attempts.at(-1)!), "已暂停");
      assert.equal((await one("SELECT state FROM room")).state, "paused");
      assert.equal(
        (await sql("SELECT * FROM room_job WHERE state='cancelled'")).length,
        1,
      );
      assert.equal(
        (await sql("SELECT * FROM room_event WHERE kind='answer'")).length,
        1,
      );
      await send("继续");
      await result();
      failure = "offline";
      await bridge.tick();
      failure = "";
      await sql(
        "UPDATE room_outbox SET retry_at=NULL,first_attempt=now()-interval '1 hour' WHERE state='pending'",
      );
      const count = attempts.length;
      await bridge.tick();
      assert.equal(attempts.length, count);
      assert(
        (
          await one(
            "SELECT needs_check FROM room_outbox WHERE state='uncertain'",
          )
        ).needs_check,
      );
      await send("继续");
      assert.equal((await one("SELECT state FROM room")).state, "paused");
      await send("结束");
      await send("开房");
      roomId = await bind();
      await result();
      ids.push("unknown");
      await bridge.tick();
      ids.pop();
      assert.equal(
        (await one("SELECT state FROM room WHERE state<>'ended'")).state,
        "paused",
      );
      await send("结束");
      await send("开房");
      roomId = await bind();
      await result();
      // Either membership lookup can fail while a new command is committing.
      for (const read of [1, 2]) {
        for (const problem of ["api", "changed"]) {
          const before: number = attempts.length;
          statusOnRead = read;
          rosterFailure = problem;
          await bridge.tick();
          assert.deepEqual(
            await one(
              "SELECT state,reopen_required FROM room WHERE state<>'ended'",
            ),
            { state: "paused", reopen_required: true },
          );
          assert.deepEqual(
            await one(
              "SELECT j.state AS job,o.state AS delivery FROM room_job j JOIN room_outbox o USING(tenant,room,id,revision) JOIN room r ON r.id=j.room AND r.tenant=j.tenant WHERE r.state<>'ended'",
            ),
            { job: "cancelled", delivery: "cancelled" },
          );
          await bridge.tick();
          await send("继续");
          assert.equal(
            (await one("SELECT state FROM room WHERE state<>'ended'")).state,
            "paused",
          );
          assert.equal(attempts.length, before);
          assert.equal(
            (await sql("SELECT * FROM room_event WHERE kind='answer'")).length,
            1,
          );
          await send("结束");
          assert.equal(sent.get(attempts.at(-1)!), "已结束");
          await send("开房");
          roomId = await bind();
          await result();
        }
      }
      await sql("UPDATE duet_device SET revoked=true");
      await bridge.tick();
      assert.equal(
        (await sql("SELECT * FROM room_event WHERE kind='answer'")).length,
        1,
      );
      assert.equal(
        (await sql("SELECT * FROM room_job WHERE state='cancelled'")).length,
        8,
      );
      await send("结束");
      await send("开房");
      beforeSend = async () => {
        await sql(
          "SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND granted",
        );
      };
      await send("状态");
      beforeSend = undefined;
      assert.equal(closes, 2);
      await due();
      await bridge.tick();
      assert.equal(opens, 3);
      assert.equal(
        (await sql("SELECT * FROM room_outbox WHERE state='pending'")).length,
        0,
      );
      failure = "429";
      await send("状态");
      for (let n = 1; n < 5; n++) {
        await due();
        await bridge.tick();
      }
      assert.equal(
        (
          await sql(
            "SELECT * FROM room_outbox WHERE attempts=5 AND needs_check",
          )
        ).length,
        1,
      );
      failure = "";
      await send("结束");
      await send("开房");
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}','0') WHERE kind='policies' AND id='system'",
      );
      await send("状态");
      assert(
        (await one("SELECT reopen_required FROM room WHERE state='paused'"))
          .reopen_required,
      );
      await sql("ALTER TABLE room_inbox RENAME TO unavailable_inbox");
      await assert.rejects(emit("状态"));
      console.log("桥接隔离测试通过");
    } finally {
      await bridge.stop();
      await standby.stop();
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
