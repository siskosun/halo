import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cluster } from "../ops/postgres.ts";
import { Store } from "../packages/db/store.ts";
import { hash } from "../packages/domain/model.ts";

const pg = await cluster("test-restore-" + Date.now());
const stores: Store[] = [];
async function store(name: string, tenant = "a") {
  const db = new Store(await pg.database(name), tenant);
  stores.push(db);
  return db;
}
const snap: Awaited<ReturnType<Store["backup"]>> = {
  tenant: "a",
  seq: 1,
  rows: [],
};
const tail = { tenant: "a", high: 1, entries: [] };
const first = join(pg.root, "snap.json"),
  second = join(pg.root, "tail.json");
function cli(db: Store, error?: RegExp, overrides: NodeJS.ProcessEnv = {}) {
  const { status, stderr } = spawnSync(
    process.execPath,
    ["--import", "tsx", "ops/backup.ts", "restore", first, second],
    {
      encoding: "utf8",
      timeout: 20000,
      env: {
        ...process.env,
        DATABASE_URL: undefined,
        WB_RESTORE_URL: db.url,
        WB_TENANT: "a",
        WB_RESTORE_CONFIRM: new URL(db.url).pathname.slice(1),
        WB_RESTORE_HIGH: "1",
        WB_SNAPSHOT_HASH: hash(JSON.stringify(snap)),
        WB_TAIL_HASH: hash(JSON.stringify(tail)),
        ...overrides,
      },
    },
  );
  assert.equal(status, error ? 1 : 0, stderr);
  if (error) assert.match(stderr, error);
}
try {
  writeFileSync(first, JSON.stringify(snap));
  writeFileSync(second, JSON.stringify(tail));
  // Malformed escapes can make pg re-encode the entire URL, including %6a.
  const intended = await store("wb_j");
  await intended.pool.query('create database "wb_%6a"');
  const literal = new Store(intended.url.replace("/wb_j", "/wb_%256a"), "a");
  stores.push(literal);
  const encoded = intended.url.replace("/wb_j", "/wb_%6a");
  const malformed = encoded + "?application_name=%zz";
  cli(intended, /百分号编码/, {
    DATABASE_URL: literal.url,
    WB_RESTORE_URL: malformed,
  });
  cli(intended, /百分号编码/, { WB_RESTORE_URL: malformed });
  cli(intended, /百分号编码/, { DATABASE_URL: malformed });
  for (const db of [intended, literal]) {
    const result = await db.pool.query(
      "select to_regclass('workspace') as name",
    );
    assert.equal(result.rows[0].name, null);
  }
  cli(intended, undefined, { WB_RESTORE_URL: encoded });
  assert(await intended.ready());

  const b = await store("wb_shared", "b");
  await b.migrate();
  await b.checkRateLimit("existing", 10);
  const a = await store("wb_shared");
  cli(a, /已承载 1 个组织/);
  assert.deepEqual((await b.pool.query("select tenant from workspace")).rows, [
    { tenant: "b" },
  ]);
  assert.deepEqual((await b.pool.query("select tenant from upkeep")).rows, [
    { tenant: "b" },
  ]);
  assert.equal(
    (await b.pool.query("select hits from rate_limits")).rows[0].hits,
    1,
  );
  await a.migrate();
  await assert.rejects(a.restore(snap, tail, 1), /已承载 1 个组织/);

  const orphan = await store("wb_orphan");
  await orphan.migrate();
  await orphan.pool.query(
    "insert into changes_archive(tenant,seq,delta) values ('b',1,'[]'),('c',2,'[]')",
  );
  await assert.rejects(orphan.restore(snap, tail, 1), /已承载 2 个组织/);

  const budget = await store("wb_budget");
  await budget.migrate();
  await budget.pool.query(
    "insert into write_budgets values ('b','test',array[1],60001)",
  );
  await budget.migrate();
  await assert.rejects(budget.restore(snap, tail, 1), /已承载 1 个组织/);

  const fresh = await store("wb_fresh");
  cli(fresh, /WB_RESTORE_CONFIRM/, { WB_RESTORE_CONFIRM: undefined });
  cli(fresh, /WB_RESTORE_CONFIRM/, { WB_RESTORE_CONFIRM: "wrong" });
  cli(fresh, /源库/, {
    DATABASE_URL: fresh.url
      .replace(/\/\/.*@/, "//other:fake@")
      .replace("fresh", "%66resh"),
  });
  cli(fresh, /禁止连接参数覆盖/, {
    DATABASE_URL: fresh.url + "?host=127.0.0.1",
  });
  cli(fresh, /摘要/, { WB_TAIL_HASH: "wrong" });
  cli(fresh, /高水位/, { WB_RESTORE_HIGH: "2" });
  fresh.flags.fail = (op) => op === "restore";
  await assert.rejects(fresh.restore(snap, tail, 1, true), /事务失败/);
  fresh.flags.fail = undefined;
  assert.equal(
    (await fresh.pool.query("select to_regclass('workspace') as name")).rows[0]
      .name,
    null,
  );
  cli(fresh);
  assert(await fresh.ready());
  cli(fresh, /已承载 1 个组织/);
  await assert.rejects(fresh.restore(snap, tail, 1), /已承载 1 个组织/);
  const separate = await store("wb_separate");
  cli(separate, undefined, {
    DATABASE_URL: fresh.url,
    WB_RESTORE_CONFIRM: undefined,
  });
  assert(await separate.ready());
  const race = await store("wb_race");
  await race.migrate();
  const results = await Promise.allSettled([
    race.restore(snap, tail, 1),
    race.restore(snap, tail, 1),
  ]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.match(
    String(results.find((x) => x.status === "rejected")?.reason),
    /已承载 1 个组织/,
  );
  console.log("restore isolation passed");
} finally {
  await Promise.all(stores.map((s) => s.close()));
  pg.stop();
}
