import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { application } from "../apps/server/http.ts";
import { Store } from "../packages/db/store.ts";
import { hash } from "../packages/domain/model.ts";
import { sandbox } from "./sandbox.ts";
import { safeReturnTo } from "../packages/adapters/identity.ts";

type Lab = Awaited<ReturnType<typeof sandbox>>;

async function migrations(s: Lab) {
  const db = new Store(
    await s.pg.database("wb_duet_" + Date.now()),
    s.db.tenant,
  );
  try {
    const dir = new URL("../migrations/", import.meta.url);
    const files = (await readdir(dir))
      .filter((name) => /^0(0[1-9]|1[0-4])_.*\.sql$/.test(name))
      .sort();
    assert.equal(files.length, 14);
    for (const file of files)
      await db.pool.query(await readFile(new URL(file, dir), "utf8"));
    await db.pool.query(
      "INSERT INTO rate_limits VALUES($1,'before_upgrade',1,7)",
      [db.tenant],
    );
    await db.migrate();
    await db.migrate();
    assert.equal(
      (
        await db.pool.query(
          "SELECT hits FROM rate_limits WHERE bucket='before_upgrade'",
        )
      ).rows[0].hits,
      7,
    );

    // The three new tables are not part of a logical community backup.
    await db.pool.query("INSERT INTO duet_rate VALUES($1,'fixture',now(),3)", [
      db.tenant,
    ]);
    const snapshot = await s.db.backup();
    await assert.rejects(
      db.restore(snapshot, await s.db.tail(snapshot.seq), snapshot.seq),
      /独立新库/,
    );
    await db.pool.query(
      "ALTER TABLE duet_device ALTER COLUMN revoked SET DEFAULT true",
    );
    await assert.rejects(
      db.migrate(),
      /Duet schema conflict: duet_device columns/,
    );
    await db.pool.query(
      "ALTER TABLE duet_device ALTER COLUMN revoked SET DEFAULT false",
    );
    await db.pool.query("ALTER INDEX duet_inbox RENAME TO original_inbox");
    await db.pool.query("CREATE INDEX duet_inbox ON duet_room(tenant,id)");
    await assert.rejects(
      db.migrate(),
      /Duet schema conflict: duet_inbox index/,
    );
    await db.pool.query("ALTER INDEX duet_inbox RENAME TO other_inbox");
    await db.pool.query("ALTER INDEX original_inbox RENAME TO duet_inbox");
    await db.pool.query(
      "ALTER TABLE duet_device DROP CONSTRAINT duet_device_tenant_token_hash_key",
    );
    await assert.rejects(
      db.migrate(),
      /Duet schema conflict: duet_device constraints/,
    );
    await db.pool.query(
      "ALTER TABLE duet_device ADD UNIQUE(tenant, token_hash)",
    );
    await db.pool.query("ALTER TABLE duet_rate RENAME TO original_rate");
    await db.pool.query("CREATE TABLE duet_rate(unrelated text)");
    await db.pool.query("DELETE FROM version_log WHERE version=14");
    await assert.rejects(
      db.migrate(),
      /Duet schema conflict: duet_rate columns/,
    );
    assert.equal(
      (await db.pool.query("SELECT * FROM version_log WHERE version=14"))
        .rowCount,
      0,
    );
    assert.equal(
      (await db.pool.query("SELECT hits FROM original_rate")).rows[0].hits,
      3,
    );
    console.log(
      "duet: 014 upgrade / repeat / nonempty restore guard / incompatible columns, unique key and index / rollback OK",
    );
  } finally {
    await db.close();
  }
}

async function endpoints(s: Lab, key: string) {
  let forwarded = false;
  const provider = {
    mode: "feishu" as const,
    label: "test",
    async login() {
      throw Error("unexpected login");
    },
    async finish() {
      throw Error("unexpected callback");
    },
    async token() {
      forwarded = true;
      throw Error("unexpected bearer");
    },
  };
  const origin = "https://duet.invalid";
  const tls = { origin, provider, db: s.db };
  const headers = {
    host: new URL(origin).host,
    origin,
    authorization: "Bearer " + key,
  };
  const saved = process.env.WB_DUET_DISABLED;
  s.flags.sourceCheck = async () => ({});
  try {
    for (const lan of [true, false]) {
      process.env.WB_DUET_DISABLED = String(!lan);
      const disabled = await application({
        ...tls,
        ...(lan ? { origin: "http://192.168.1.20", allowLanHttp: true } : {}),
      });
      try {
        for (const path of [
          "start",
          "rpc",
          "approve",
          "revoke",
          "link",
          "link.js",
          "devices",
        ]) {
          const method = ["link", "link.js", "devices"].includes(path)
            ? "GET"
            : "POST";
          assert.equal(
            disabled.hasRoute({ method, url: "/duet/" + path }),
            false,
          );
        }
        const response = await disabled.inject({
          method: "GET",
          url: "/duet/link",
          headers: { host: lan ? "192.168.1.20" : headers.host },
          remoteAddress: "192.168.1.12",
        });
        assert.equal(response.statusCode, 404);
      } finally {
        await disabled.close();
      }
    }
    delete process.env.WB_DUET_DISABLED;
    const app = await application({
      ...tls,
      rateLimitMax: 3,
      rateLimitMode: "memory",
    });
    try {
      const rpc = {
        method: "POST" as const,
        url: "/duet/rpc",
        headers,
        payload: { op: "me" },
      };
      await s.change((st) => {
        st.policies.system.lastSync = Date.now() - 70000;
      });
      assert.equal((await app.inject(rpc)).statusCode, 503);
      await s.change((st) => {
        st.policies.system.lastSync = Date.now();
      });
      assert.equal(
        (
          await app.inject({
            ...rpc,
            headers: { ...headers, origin: "https://other.invalid" },
          })
        ).statusCode,
        403,
      );
      const valid = await app.inject({
        ...rpc,
        headers: { ...headers, "x-request-id": key },
      });
      assert.equal(valid.statusCode, 200);
      assert(valid.headers["x-request-id"] !== key);
      assert.equal((await app.inject(rpc)).statusCode, 200);
      assert.equal((await app.inject(rpc)).statusCode, 429);
      assert.equal(
        (await app.inject({ ...rpc, url: "/api/home", payload: {} }))
          .statusCode,
        401,
      );
      assert.equal(forwarded, false);
    } finally {
      await app.close();
    }
    console.log(
      "duet: LAN / disabled / HTTPS / stale directory / origin / IP quota / bearer isolation OK",
    );
  } finally {
    delete s.flags.sourceCheck;
    if (saved === undefined) delete process.env.WB_DUET_DISABLED;
    else process.env.WB_DUET_DISABLED = saved;
  }
}

const s = await sandbox();
try {
  await migrations(s);
  const page = await s.browser.newPage({
    viewport: { width: 360, height: 760 },
  });
  const origin = s.origin;
  const newDevice = async (uid = "ops") => {
    const login = await page.request.post(origin + "/auth/demo", {
      headers: { origin },
      data: { uid },
    });
    assert.equal(login.status(), 200);
    const headers = { origin, "x-wb-csrf": (await login.json()).csrf };
    const key = "xd_" + randomBytes(32).toString("base64url");
    const post = async (path: string, body: unknown) => {
      const res = await fetch(origin + path, {
        method: "POST",
        headers: {
          Authorization: "Bearer " + key,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return { status: res.status, data: (await res.json()) as any };
    };
    const pub = randomBytes(32).toString("base64url");
    const sent = await post("/duet/start", { pub });
    assert.equal(sent.status, 200);
    const id: string = sent.data.id;
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal((await post("/duet/start", { pub })).data.id, id);
    assert.equal((await post("/duet/rpc", { op: "me" })).status, 401);
    const link = "/duet/link?id=" + id;
    assert.equal(safeReturnTo(link), link);
    assert.equal(
      (
        await page.request.post(origin + "/duet/approve", {
          headers: { origin },
          data: { id },
        })
      ).status(),
      401,
    );
    await page.goto(origin + link);
    await page.locator("#match").waitFor({ timeout: 5000 });
    assert.equal(
      await page.locator("#device").textContent(),
      id.slice(0, 8).toUpperCase(),
    );
    assert(await page.locator("#allow").isDisabled());
    await page.check("#match");
    await page.click("#allow");
    await page.waitForFunction(
      () =>
        document.querySelector("#status")?.textContent?.includes("连接成功"),
      null,
      { timeout: 5000 },
    );
    await page.locator("#active button").first().waitFor();
    assert(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    );
    assert.equal((await post("/api/home", {})).status, 401);
    const m = await post("/duet/rpc", { op: "me" });
    assert.equal(m.status, 200);
    assert.equal(m.data.user, uid);
    assert.equal(m.data.pub, pub);
    const result = await s.db.pool.query(
      "SELECT * FROM duet_device WHERE tenant=$1 and id=$2",
      [s.db.tenant, id],
    );
    assert.equal(result.rowCount, 1);
    assert(!JSON.stringify(result.rows).includes(key));
    assert.equal(result.rows[0].token_hash, hash(key));
    const rpc = async (body: unknown, status = 200) => {
      const res = await post("/duet/rpc", body);
      assert.equal(res.status, status);
      return res.data;
    };
    return { id, key, rpc, headers };
  };
  const first = await newDevice();
  const r = await first.rpc({ op: "roster", q: "" });
  assert(r.people.some((x: { id: string }) => x.id === "qa"));
  assert(!r.people.some((x: { id: string }) => x.id === "ops"));
  await first.rpc({ op: "me", uid: "qa" }, 400);
  await first.rpc({ op: "unknown" }, 400);
  await endpoints(s, first.key);
  const wrongTenant = new Store(s.db.url, "separate");
  try {
    await wrongTenant.migrate();
    const app = await application({ db: wrongTenant, origin, demo: true });
    try {
      const result = await app.inject({
        method: "POST",
        url: "/duet/rpc",
        headers: {
          origin,
          host: new URL(origin).host,
          authorization: "Bearer " + first.key,
        },
        payload: { op: "me" },
      });
      assert.equal(result.statusCode, 401);
    } finally {
      await app.close();
    }
  } finally {
    await wrongTenant.close();
  }
  await s.restart();
  await first.rpc({ op: "me" });
  page.once("dialog", (d) => void d.accept());
  await page.locator("#active button").first().click();
  await page.waitForFunction(
    () => document.querySelector("#status")?.textContent?.includes("已撤销"),
    null,
    { timeout: 5000 },
  );
  await first.rpc({ op: "me" }, 401);
  const second = await newDevice();
  const qa = await newDevice("qa");
  const qa2 = await newDevice("qa");
  const devices = await (
    await page.request.get(origin + "/duet/devices")
  ).json();
  assert.deepEqual(
    devices.map((d: { id: string }) => d.id).sort(),
    [qa.id, qa2.id].sort(),
  );
  const revoke = (id: string) =>
    page.request.post(origin + "/duet/revoke", {
      headers: qa2.headers,
      data: { id },
    });
  assert.equal((await revoke(second.id)).status(), 404);

  const cipher = () => randomBytes(64).toString("base64url");
  async function invite() {
    const id = randomBytes(16).toString("hex");
    const create = {
      op: "create",
      id,
      recipient: "qa",
      limit: 2,
      expires: Math.floor(Date.now() / 1000) + 3600,
    };
    await second.rpc(create);
    await second.rpc(create);
    const pending = await second.rpc({ op: "status", id, after: 0 });
    assert.equal(pending.state, "pending");
    for (const peer of pending.devices) {
      await second.rpc({ op: "offer", id, to: peer.id, cipher: cipher() });
    }
    return id;
  }
  const id = await invite();
  for (const peer of [qa, qa2]) {
    const { invitations } = await peer.rpc({ op: "inbox" });
    assert.equal(invitations.length, 1);
    assert.equal(invitations[0].id, id);
  }
  const accept = { op: "accept", id };
  const states = (await Promise.all([qa.rpc(accept), qa2.rpc(accept)])).map(
    (r) => r.state,
  );
  assert.deepEqual([...states].sort(), ["active", "claimed"]);
  const [winner, loser] = states[0] === "active" ? [qa, qa2] : [qa2, qa];
  const status = { op: "status", id, after: 0 };
  assert.deepEqual(await loser.rpc(status), { state: "claimed" });
  const put = { op: "put", id, seq: 1, cipher: cipher() };
  await winner.rpc(put, 409);
  await second.rpc(put);
  assert.equal(
    (await second.rpc({ ...put, cipher: cipher() })).cipher,
    put.cipher,
  );
  await s.db.migrate();
  assert.equal((await winner.rpc(status)).next, put.cipher);
  const answer = { ...put, seq: 2, cipher: cipher() };
  await winner.rpc(answer);
  assert.equal((await second.rpc({ ...status, after: 1 })).next, answer.cipher);
  assert.equal((await second.rpc({ op: "finish", id })).state, "done");
  assert.equal((await winner.rpc(answer)).receipt, hash(answer.cipher));
  const stored = (
    await s.db.pool.query(
      "SELECT items,offers FROM duet_room WHERE tenant=$1 AND id=$2",
      [s.db.tenant, id],
    )
  ).rows;
  assert.deepEqual(stored, [{ items: [], offers: {} }]);

  const declined = await invite();
  await qa.rpc({ op: "decline", id: declined });
  assert.equal(
    (await second.rpc({ ...status, id: declined })).state,
    "declined",
  );
  const stopped = await invite();
  await second.rpc({ op: "stop", id: stopped });
  assert.equal((await qa.rpc({ ...accept, id: stopped })).state, "stopped");
  const revoked = await invite();
  await qa.rpc({ ...accept, id: revoked });
  assert.equal((await revoke(qa.id)).status(), 200);
  await qa.rpc({ op: "me" }, 401);
  assert.equal((await second.rpc({ ...status, id: revoked })).state, "stopped");

  const expiring = await invite();
  await qa2.rpc({ ...accept, id: expiring });
  await s.db.pool.query(
    "UPDATE duet_device SET expires=now()-interval '1 minute' WHERE tenant=$1 AND id=$2",
    [s.db.tenant, qa2.id],
  );
  await qa2.rpc({ op: "me" }, 401);
  assert.equal(
    (await second.rpc({ ...status, id: expiring })).state,
    "stopped",
  );
  const inactive = await newDevice("qa");
  const connected = await invite();
  await inactive.rpc({ ...accept, id: connected });
  await s.change((st) => {
    st.people.qa.active = false;
  });
  await inactive.rpc({ op: "me" }, 401);
  assert.equal(
    (await second.rpc({ ...status, id: connected })).state,
    "stopped",
  );
  console.log(
    "duet: owner isolation / competing accepts / retries / ciphertext across migration / final receipt / stop, revoke, expiry and inactivity OK",
  );
  await s.change((st) => {
    st.people.ops.epoch++;
  });
  await second.rpc({ op: "inbox" }, 401);
  console.log(
    "duet: real browser consent / CSRF / narrow display / device-only scope / restart / revoke / employee epoch OK",
  );
} finally {
  await s.stop();
}
