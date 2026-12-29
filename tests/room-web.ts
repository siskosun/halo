import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { BridgeQueue } from "../packages/db/room-bridge.ts";
import { hash } from "../packages/domain/model.ts";
const pg = await cluster("test-web-" + randomUUID());
try {
  const tenant = "fixture",
    tenantKey = "sample",
    chatId = "group",
    origin = "http://127.0.0.1";
  const url = await pg.database("wb_room_web");
  const db = new Store(url, tenant);
  try {
    await db.migrate();
    const state = demoState();
    state.policies.system.lastSync = Date.now();
    await db.init(state);
    const queue = new RoomQueue(db, tenantKey);
    process.env.WB_ROOM_ENABLED = "true";
    let roster = ["dev", "qa", "ops"];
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
          { tenantKey, chatId, uids: ["dev", "qa", "ops"] },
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
      assert.equal((await send("加入", "qa")).code, "joined");
      const bind = { op: "room_bind", roomId, consent: true, mode: "review" };

      await rpc(a, { ...bind, slot: "A" });
      await rpc(b, { ...bind, slot: "B" });
      const ids = ["dev", "qa", "ops"];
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
      const ask = {
        clientMessageId: "one",
        kind: "ask",
        target: "A",
        text: "提问",
      };
      async function denied(h: Record<string, string> = headers) {
        const res = await get(undefined, h);
        assert.equal(res.statusCode, 404, res.body);
        assert.equal(res.body, "");
        assert.equal((await write(ask, h)).statusCode, 404);
      }
      const other = new Store(url, "another");
      try {
        await other.migrate();
        await other.init(state);
        const foreign = await application({
          db: other,
          origin,
          demo: true,
          roomSource: { tenantKey, listMembers: async () => ids },
        });
        try {
          const logged = await foreign.inject({
            method: "POST",
            url: "/auth/demo",
            headers: { host: "127.0.0.1", origin },
            payload: { uid: "dev" },
          });
          assert.equal(logged.statusCode, 200, logged.body);
          const h = {
            ...headers,
            cookie: logged.cookies
              .map((c) => c.name + "=" + c.value)
              .join("; "),
            "x-wb-csrf": logged.json().csrf,
          };
          assert.equal(
            (
              await foreign.inject({
                method: "GET",
                url: path + "/events",
                headers: h,
              })
            ).statusCode,
            404,
          );
          assert.equal(
            (
              await foreign.inject({
                method: "POST",
                url: path + "/messages",
                headers: h,
                payload: ask,
              })
            ).statusCode,
            404,
          );
        } finally {
          await foreign.close();
        }
      } finally {
        await other.close();
      }
      const stale = await login("dev");
      await db.logout(stale.cookie.split("=")[1]);
      await denied(stale);
      await denied(await login("ops"));
      await denied({ ...headers, authorization: "Bearer " + a.token });
      await denied({ ...headers, cookie: "" });
      await sql("UPDATE room_member SET withdrawn=true WHERE slot='A'");
      await denied();
      await sql(
        "UPDATE room_member SET withdrawn=false,epoch=2 WHERE slot='A'",
      );
      await denied();
      await sql("UPDATE room_member SET epoch=1");
      roster = ["dev", "qa"];
      await denied();
      roster = ids;
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}','0') WHERE kind='policies' AND id='system'",
      );
      await denied();
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{lastSync}',to_jsonb($1::bigint)) WHERE kind='policies' AND id='system'",
        Date.now(),
      );
      assert.equal(
        (await write(ask, { ...headers, origin: "https://bad.test" }))
          .statusCode,
        403,
      );
      assert.equal(
        (await write(ask, { ...headers, "x-wb-csrf": "" })).statusCode,
        404,
      );
      assert.equal((await write({ ...ask, target: "C" })).statusCode, 400);
      assert.equal((await get(path + "/events?limit=101")).statusCode, 400);
      const list = await get("/rooms");
      assert.match(String(list.headers["cache-control"]), /no-store/);
      assert.equal(list.json().rooms[0].members.length, 2);
      assert(!list.body.includes(a.id));
      await flush();
      await flush();
      const repeated = await Promise.all([write(ask), write(ask)]);
      assert.equal(repeated[0].json().code, "queued", repeated[0].body);
      assert.deepEqual(repeated[0].json(), repeated[1].json());
      assert.equal((await write({ ...ask, text: "other" })).statusCode, 409);
      assert.equal(await poll("A"), null);
      assert.match(await flush(), /网页用户】\nA 提问/);
      const job = await poll("A");
      assert.equal((await submit(job, "公开答复")).statusCode, 200);
      await send("状态");
      const before = (await get()).json();
      assert.equal(before.nextAfter, 3);
      assert(!JSON.stringify(before).includes("公开答复"));
      assert.match(await flush(), /公开答复/);
      await flush();
      const after = (await get(path + "/events?after=3")).json();
      assert.deepEqual(
        after.items.map((x: any) => x.text),
        ["公开答复", "状态"],
      );
      const web = async (kind: string, text?: string) => {
        const result = await write({
          kind,
          text,
          clientMessageId: randomUUID(),
        });
        assert.equal(result.statusCode, 200, result.body);
        return result.json();
      };
      for (let i = 0; i < 96; i++) {
        if (i % 2) await send("补充 群内" + i);
        else await web("say", "网页" + i);
      }
      const first = (await get()).json();
      assert(first.hasMore);
      assert.equal(first.items.length, 50);
      const [second] = await Promise.all([
        get(path + "/events?after=50&limit=100"),
        web("say", "并发"),
      ]);
      const last = (
        await get(path + "/events?after=" + second.json().nextAfter)
      ).json();
      const all = [...first.items, ...second.json().items, ...last.items];
      assert.deepEqual(
        all.map((x) => x.seq),
        Array.from({ length: 102 }, (_, i) => i + 1),
      );
      assert.equal(all.filter((x) => x.source === "agent").length, 1);
      assert.equal(all.filter((x) => x.text === "A 提问").length, 1);
      assert.equal(
        (await sql("SELECT 1 FROM room_outbox WHERE text LIKE '%群内%'"))
          .length,
        0,
      );
      assert.equal((await web("discuss", "2轮 测试")).code, "queued");
      assert.equal((await web("pause")).code, "paused");
      assert.equal((await web("resume")).code, "resumed");
      assert.equal((await web("end")).code, "ended");
      assert.equal((await get()).statusCode, 200);
      const next = (await send("开房")).roomId;
      assert.notEqual(next, roomId);
      assert.equal(
        (await write({ ...ask, clientMessageId: "old" })).statusCode,
        409,
      );
      await sql("UPDATE room SET expires=now() WHERE id=$1", roomId);
      await queue.cleanup();
      assert.equal((await get()).statusCode, 404);
      await flush();
      const newPath = "/rooms/" + next;
      const posted = await app.inject({
        method: "POST",
        url: newPath + "/messages",
        headers,
        payload: { kind: "say", clientMessageId: "fail", text: "测试" },
      });
      assert.equal(posted.statusCode, 200, posted.body);
      await flush(true);
      assert.equal((await info()).state, "paused");
      assert.equal(
        (await get(newPath + "/events")).json().items.at(-1).delivery,
        "uncertain",
      );
      await send("结束");
      await flush();
      const retryRoom = (await send("开房")).roomId!;
      await flush();
      await rpc(a, { ...bind, roomId: retryRoom, slot: "A" });
      const retryPoll = { op: "room_poll", roomId: retryRoom };
      await rpc(a, retryPoll);
      const retryPath = "/rooms/" + retryRoom;
      const queued = await app.inject({
        method: "POST",
        url: retryPath + "/messages",
        headers,
        payload: ask,
      });
      assert.equal(queued.json().code, "queued");
      await flush();
      const pending = (await rpc(a, retryPoll)).job;
      await rpc(a, {
        op: "room_result",
        roomId: retryRoom,
        jobId: pending.jobId,
        revision: pending.revision,
        status: "ok",
        text: "未确认内容",
      });
      await send("状态");
      const page = (after: number) =>
        get(retryPath + "/events?after=" + after + "&limit=1");
      assert.equal((await page(2)).json().nextAfter, 2);
      await flush(true);
      const warning = (await page(2)).json();
      assert.deepEqual(warning, {
        items: [
          {
            seq: 3,
            actor: "system",
            source: "system",
            kind: "delivery_check",
            text: "答复投递待核对",
            delivery: "uncertain",
          },
        ],
        nextAfter: 3,
        hasMore: true,
      });
      assert.deepEqual((await page(2)).json(), warning);
      const tail = (await page(warning.nextAfter)).json();
      assert.equal(tail.items[0].text, "状态");
      assert.equal(tail.hasMore, false);
      const timeline = await get(retryPath + "/events");
      assert(!timeline.body.includes("未确认内容"));
      assert.equal(
        timeline
          .json()
          .items.filter((item: any) => item.delivery === "uncertain").length,
        1,
      );
      assert.equal(
        (await sql("SELECT state FROM room WHERE id=$1", retryRoom))[0].state,
        "paused",
      );
      console.log("网页时间线与成员授权通过");
    } finally {
      await app.close();
    }
  } finally {
    await db.close();
  }
} finally {
  pg.stop();
}
