import assert from "node:assert/strict";
import { brokenClaims } from "../apps/worker/claim-health.ts";
import { tick, MAX_ATTEMPTS } from "../apps/worker/main.ts";
import { cluster } from "../ops/postgres.ts";
import { empty } from "../ops/seed.ts";
import { Store } from "../packages/db/store.ts";
import { measuresText } from "../packages/db/telemetry.ts";
import { put, type State } from "../packages/domain/model.ts";

function claim(
  id: string,
  parents: string[],
  refs: string[] = [],
  active = true,
): State["claims"][string] {
  return {
    id,
    series: id,
    product: "A",
    owner: "ops",
    parents,
    refs,
    mentions: [],
    rebuts: [],
    state: active ? "active" : "withdrawn",
    at: 1,
    release: "R1",
    body: id,
    limits: "",
    verify: "",
    kind: "method",
    version: 1,
    topic: "topic",
    authors: ["ops"],
    functions: [],
    depts: [],
    shareDecisions: {},
    roots: [],
    aliases: [],
  };
}
for (const reverse of [false, true]) {
  const s = empty();
  const add = (...args: Parameters<typeof claim>) =>
    put(s, "claims", claim(...args));
  add("base", [], ["ok"], false);
  put(s, "evidence", { id: "ok" });
  add("left", ["base", "base"]);
  add("right", ["base"]);
  add("diamond", ["left", "right"]);
  for (let i = 1; i <= 128; i++)
    add("p" + i, [i === 1 ? "base" : "p" + (i - 1)], [], i === 128);
  add("long", reverse ? ["p128", "base"] : ["base", "p128"]);
  add("short", ["base"]);
  add("missing", ["unknown"]);
  add("bad", [], ["gone"], false);
  add("child", ["bad"]);
  add("a", ["b"]);
  add("b", ["a", "base"]);
  add("downstream", ["a"]);
  add("self", ["self"]);
  const reads = new Map<string, number>();
  for (const row of Object.values(s.claims)) {
    const parents = row.parents;
    Object.defineProperty(row, "parents", {
      get() {
        reads.set(row.id, (reads.get(row.id) ?? 0) + 1);
        return parents;
      },
    });
  }
  assert.deepEqual(
    brokenClaims(s).map((x) => x.id),
    ["long", "missing", "child", "a", "b", "downstream", "self"],
  );
  assert.equal(reads.size, Object.keys(s.claims).length);
  for (const n of reads.values()) assert.equal(n, 1);
}

function count(name: string) {
  const line = measuresText()
    .split("\n")
    .find((s) => s.startsWith("wanba_community_" + name + "_count "));
  return line ? Number(line.split(" ")[1]) : 0;
}
const pg = await cluster("test-worker-claim");
const db = new Store(await pg.database("wb_claim_" + Date.now()), "worker");
const peer = new Store(db.url, db.tenant);
const query = (sql: string) => db.pool.query(sql);
const status = async () =>
  (await query("select dirty,last_sweep from upkeep")).rows[0];
const dirty = () => query("update upkeep set dirty=true");
try {
  await db.migrate();
  const s = empty();
  put(s, "people", { id: "ops", active: true, admin: true });
  await db.init(s);
  await tick(db);
  assert.equal((await status()).dirty, false);
  assert.ok(Number((await status()).last_sweep) > 0);
  await tick(db);
  assert.equal(count("worker_claim_ms"), 1);
  await db.tx("fixture", (s) => {
    for (const id of ["expired", "current"])
      put(s, "outbox", {
        id,
        kind: "risk",
        owner: "ops",
        next: 0,
        state: id === "expired" ? "sending" : "pending",
        tries: id === "expired" ? MAX_ATTEMPTS : 0,
      });
  });
  await dirty();
  const sent: string[] = [];
  const send = async (owner: string, id: string) => {
    assert.equal(owner, "ops");
    const job = await peer.point("outbox", id);
    assert.ok(job?.lease && job.next > Date.now());
    sent.push(id);
  };
  db.flags.fail = (op) => op === "reconcile";
  await assert.rejects(tick(db, send), /事务失败/);
  delete db.flags.fail;
  assert.equal((await status()).dirty, true);
  assert.equal(count("delivery_unsettled"), 0);
  assert.equal(count("effects_added"), 1);
  assert.deepEqual(sent, []);

  // Two writers advance seq after each RR snapshot, before the projection.
  let attempts = 0;
  db.flags.afterLock = async (op) => {
    if (op !== "reconcile") return;
    if (++attempts <= 2)
      await peer.tx("parallel", (s) => {
        s.policies.system.cursor++;
      });
    else
      await assert.rejects(
        peer.pool.query("select seq from workspace for update nowait"),
        { code: "55P03" },
      );
  };
  await tick(db, send);
  assert.equal(attempts, 3);
  assert.equal(count("write_retry"), 2);
  assert.equal(count("delivery_unsettled"), 1);
  assert.equal(count("effects_added"), 2);
  assert.equal((await db.point("outbox", "expired"))?.state, "manual");
  assert.deepEqual(sent, ["current"]);

  // Both workers start from the same snapshot. Only the winner may relay.
  await db.tx("fixture", (s) => {
    put(s, "outbox", {
      id: "race",
      kind: "risk",
      owner: "ops",
      next: 0,
      state: "pending",
      tries: 0,
    });
  });
  let arrivals = 0;
  let release!: () => void;
  const barrier = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error("second worker did not arrive")),
      5000,
    );
    release = () => {
      clearTimeout(timeout);
      resolve();
    };
  });
  db.flags.afterLock = peer.flags.afterLock = async (op) => {
    if (op !== "reconcile") return;
    if (++arrivals === 2) release();
    await barrier;
  };
  await Promise.all([tick(db, send), tick(peer, send)]);
  delete peer.flags.afterLock;
  delete db.flags.afterLock;
  assert.ok(arrivals >= 3);
  assert.deepEqual(sent, ["current", "race"]);
  assert.equal((await db.point("outbox", "race"))?.tries, 1);

  await db.tx("fixture", (s) => {
    put(s, "claims", claim("broken", ["missing"]));
  });
  await dirty();
  await tick(db);
  const notices = async () =>
    (await query("select body from record where kind='notices'")).rows.map(
      (x) => x.body,
    );
  const [n] = await notices();
  assert.deepEqual(
    [n.owner, n.event, n.kind, n.object],
    ["ops", "broken-broken", "repair", "broken"],
  );
  await dirty();
  attempts = 0;
  db.flags.afterLock = async (op) => {
    if (op === "reconcile" && ++attempts === 1)
      await peer.pool.query(
        "delete from record where kind='outbox' and id=$1",
        [n.id],
      );
  };
  await tick(db);
  assert.equal(attempts, 2);
  assert.equal((await status()).dirty, false);
  assert.deepEqual(await notices(), [n]);
  assert.equal((await db.point("outbox", n.id))?.event, n.event);
  console.log(
    "worker graph, retries, fallback, rollback, single delivery and repair passed",
  );
} finally {
  await Promise.all([db.close(), peer.close()]);
  pg.stop();
}
