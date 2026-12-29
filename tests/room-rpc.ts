import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { cluster } from "../ops/postgres.ts";
import { demoState } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { RoomQueue } from "../packages/db/room.ts";
import { application } from "../apps/server/http.ts";
import { readFile } from "node:fs/promises";
import { roomCommand } from "../apps/server/room-rpc.ts";
import { hash } from "../packages/domain/model.ts";

const fixture = JSON.parse(
  await readFile(new URL("./fixtures/room-v1.json", import.meta.url), "utf8"),
);
for (const { request } of fixture) {
  assert.deepEqual(roomCommand.parse(request), request);
  assert.equal(
    roomCommand.safeParse({ ...request, tid: "private" }).success,
    false,
  );
}
const pg = await cluster("test-rpc-" + randomUUID());
try {
  const tenant = "fixture",
    tenantKey = "sample",
    chatId = "group",
    origin = "http://127.0.0.1";
  const db = new Store(await pg.database("wb_room_rpc"), tenant);
  try {
    await db.migrate();
    await db.init(demoState());
    const queue = new RoomQueue(db, tenantKey);
    const app = await application({ db, origin, demo: true });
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
        a2 = await device("dev"),
        b = await device("qa"),
        other = await device("ops");
      const roomId = (await send("开房")).roomId!;
      assert.equal((await send("加入", "qa")).code, "joined");
      const list = { op: "room_list" },
        bind = {
          op: "room_bind",
          roomId,
          slot: "A",
          consent: true,
          mode: "review",
        },
        poll = { op: "room_poll", roomId };
      process.env.WB_ROOM_ENABLED = "false";
      await rpc(a, list, 404);
      await rpc(a, { op: "me" });
      process.env.WB_ROOM_ENABLED = "true";
      await rpc({ ...a, token: "invalid" }, list, 401);
      const limited = await application({
        db,
        origin,
        demo: true,
        rateLimitMode: "memory",
        rateLimitMax: 1,
      });
      try {
        assert.equal((await post(a, list, limited)).statusCode, 200);
        assert.equal((await post(a, list, limited)).statusCode, 429);
      } finally {
        await limited.close();
      }
      assert.deepEqual((await rpc(other, list)).rooms, []);
      await rpc(other, poll, 404);
      await rpc(other, bind, 404);
      await rpc(a, { ...bind, tid: "private" }, 400);
      await rpc(a, { ...bind, consent: false }, 400);
      await rpc(b, bind, 403);
      assert.equal(
        (await sql("SELECT * FROM room_member WHERE consent")).length,
        0,
      );
      const res = await Promise.all([post(a, bind), post(a2, bind)]);
      assert.deepEqual(res.map((r) => r.statusCode).sort(), [200, 409]);
      const [winner, loser] = res[0].statusCode === 200 ? [a, a2] : [a2, a];
      assert.deepEqual(
        await sql("SELECT device,mode FROM room_member WHERE consent"),
        [{ device: winner.id, mode: "review" }],
      );
      await rpc(b, { ...bind, slot: "B", mode: "auto" });
      const [room] = (await rpc(winner, list)).rooms;
      assert.equal(room.label, roomId.slice(0, 8));
      assert(room.boundHere && room.expiresAtMs > Date.now());
      assert.equal((await rpc(loser, list)).rooms[0].boundHere, false);
      async function claim(d: Device, slot = "A") {
        assert.equal((await send(slot + " 提问")).code, "queued");
        const [first, again] = await Promise.all([rpc(d, poll), rpc(d, poll)]);
        assert.deepEqual(first, again);
        assert.equal(first.job.slot, slot);
        assert.equal(first.job.events.at(-1).text, "提问");
        assert.equal(
          (
            await sql(
              "SELECT id FROM room_job WHERE state='claimed' AND deadline BETWEEN now()+interval '4 minutes' AND now()+interval '5 minutes'",
            )
          ).length,
          1,
        );
        return {
          op: "room_result",
          roomId,
          jobId: first.job.jobId,
          revision: first.revision,
        };
      }
      const request = await claim(winner);
      await rpc(loser, poll, 403);
      assert.equal((await rpc(b, poll)).job, null);
      const answer = { ...request, status: "ok", text: "😀".repeat(1200) };
      await rpc(winner, { ...answer, text: answer.text + "字" }, 400);
      await rpc(winner, { ...answer, status: "blocked" }, 400);
      await rpc(winner, { ...answer, revision: 99 }, 409);
      await rpc(loser, answer, 403);
      await rpc(b, answer, 409);
      await rpc(other, answer, 404);
      assert.equal(
        (await sql("SELECT * FROM room_outbox WHERE id=$1", request.jobId))
          .length,
        0,
      );
      await post(winner, answer); // response discarded after commit
      for (const retry of await Promise.all([
        rpc(winner, answer),
        rpc(winner, answer),
      ]))
        assert.deepEqual(retry, { ok: true });
      await rpc(winner, { ...answer, text: "不同" }, 409);
      assert.deepEqual(
        await sql(
          "SELECT text,state FROM room_outbox WHERE id=$1",
          request.jobId,
        ),
        [{ text: "【A · Codex】\n" + answer.text, state: "pending" }],
      );
      assert.equal((await rpc(winner, poll)).job, null);
      assert.equal(
        (await sql("SELECT * FROM room_event WHERE kind='answer'")).length,
        0,
      );
      await rpc(winner, { op: "room_unbind", roomId });
      assert.equal(
        (
          await sql("SELECT state FROM room_outbox WHERE id=$1", request.jobId)
        )[0].state,
        "cancelled",
      );
      await rpc(winner, bind);
      await rpc(winner, answer, 409);
      await send("继续");
      for (const [status, text] of [
        ["blocked", "答复已拦截"],
        ["declined", "已拒绝答复"],
        ["failed", "答复失败"],
      ]) {
        const result = { ...(await claim(b, "B")), status };
        await rpc(b, result);
        await rpc(b, result);
        assert.deepEqual(
          await sql("SELECT text FROM room_outbox WHERE id=$1", result.jobId),
          [{ text }],
        );
        await send("暂停");
        await rpc(b, result, 409);
        await send("继续");
      }
      for (const background of [false, true]) {
        const late = { ...(await claim(winner)), status: "failed" };
        await sql("UPDATE room_job SET deadline=now() WHERE state='claimed'");
        if (background) await queue.cleanup();
        await rpc(winner, late, 409);
        assert.equal((await rpc(winner, poll)).state, "paused");
        assert.equal(
          (await sql("SELECT * FROM room_outbox WHERE id=$1", late.jobId))
            .length,
          0,
        );
        await send("继续");
      }
      const stale = { ...(await claim(winner)), status: "failed" };
      await rpc(winner, { op: "disconnect" });
      await rpc(winner, stale, 401);
      await rpc(loser, bind);
      await rpc(loser, stale, 409);
      await send("继续");
      const race = await claim(loser);
      const login = await app.inject({
        method: "POST",
        url: "/auth/demo",
        headers: { host: "127.0.0.1", origin },
        payload: { uid: "dev" },
      });
      const revoke = (id = loser.id) =>
        app.inject({
          method: "POST",
          url: "/duet/revoke",
          headers: {
            origin,
            host: "127.0.0.1",
            cookie: login.cookies.map((c) => c.name + "=" + c.value).join("; "),
            "x-wb-csrf": login.json().csrf,
          },
          payload: { id },
        });
      const [removed, submitted] = await Promise.all([
        revoke(),
        post(loser, { ...race, status: "failed" }),
      ]);
      assert.equal(removed.statusCode, 200, removed.body);
      assert([200, 401].includes(submitted.statusCode));
      assert.equal(
        (
          await sql(
            "SELECT * FROM room_outbox WHERE id=$1 AND state='pending'",
            race.jobId,
          )
        ).length,
        0,
      );
      await send("继续");
      const old = { ...(await claim(b, "B")), status: "failed" };
      await sql(
        "UPDATE record SET body=jsonb_set(body,'{epoch}','2') WHERE kind='people' AND id='qa'",
      );
      await rpc(b, old, 401);
      assert.deepEqual(
        await sql("SELECT state FROM room_job WHERE id=$1", old.jobId),
        [{ state: "cancelled" }],
      );
      const competing = await device("dev");
      const [revoked, bound] = await Promise.all([
        revoke(competing.id),
        post(competing, bind),
      ]);
      assert.equal(revoked.statusCode, 200);
      assert([200, 401].includes(bound.statusCode));
      assert.deepEqual(
        await sql("SELECT device FROM room_member WHERE slot='A'"),
        [{ device: null }],
      );
      const temporary = await device("dev");
      await rpc(temporary, bind);
      await send("继续");
      const missed = await claim(temporary);
      await sql(
        "UPDATE duet_device SET expires=now() WHERE id=$1",
        temporary.id,
      );
      await queue.cleanup();
      assert.deepEqual(
        await sql("SELECT state FROM room_job WHERE id=$1", missed.jobId),
        [{ state: "cancelled" }],
      );
      const fresh = await device("dev");
      await rpc(fresh, bind);
      await send("继续");
      const expired = { ...(await claim(fresh)), status: "failed" };
      await sql("UPDATE room SET expires=now()");
      await rpc(fresh, expired, 404);
      assert.equal((await rpc(fresh, list)).rooms.length, 0);
      assert.equal(
        (await sql("SELECT * FROM room_job WHERE state='claimed'")).length,
        0,
      );
      console.log(
        "room RPC authorization, claims, retries, timeout, cancellation and expiry OK",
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
