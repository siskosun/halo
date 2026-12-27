import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Client } from "pg";
import { cluster, postgresBin, runPostgres } from "../ops/postgres.ts";

const label = "test-postgres-" + randomUUID();
const fixture = resolve(".runtime", label + "-bin");
mkdirSync(fixture, { recursive: true });
for (const [platform, arch, pkg] of [
  ["win32", "x64", "windows-x64"],
  ["darwin", "x64", "darwin-x64"],
  ["darwin", "arm64", "darwin-arm64"],
  ["linux", "x64", "linux-x64"],
]) {
  const bin = join(
    fixture,
    "node_modules",
    "@embedded-postgres",
    pkg,
    "native",
    "bin",
  );
  mkdirSync(bin, { recursive: true });
  const suffix = platform === "win32" ? ".exe" : "";
  const lookup = () => postgresBin(platform, arch, undefined, fixture);
  assert.throws(
    lookup,
    new RegExp(
      platform +
        "/" +
        arch +
        ".*initdb.*@embedded-postgres/" +
        pkg +
        ".*WB_PG_BIN",
    ),
  );
  for (const name of ["initdb", "pg_ctl", "postgres"]) {
    assert.throws(lookup, new RegExp(name + ".*WB_PG_BIN"));
    writeFileSync(join(bin, name + suffix), "", { mode: 0o755 });
  }
  assert.equal(lookup().pg_ctl, join(bin, "pg_ctl" + suffix));
  assert.equal(
    postgresBin(platform, "other", bin).postgres,
    join(bin, "postgres" + suffix),
  );
  assert.throws(
    () => postgresBin(platform, arch, fixture, fixture),
    /initdb.*WB_PG_BIN/,
  );
}
assert.throws(() => postgresBin("linux", "arm64"), /linux\/arm64.*WB_PG_BIN/);
if (process.platform !== "win32") {
  writeFileSync(join(fixture, "initdb"), "", { mode: 0o644 });
  assert.throws(
    () => postgresBin("linux", "x64", fixture),
    /initdb.*WB_PG_BIN/,
  );
}

const missing = label + "-missing";
const originalBin = process.env.WB_PG_BIN;
try {
  process.env.WB_PG_BIN = join(fixture, "missing");
  await assert.rejects(cluster(missing), /initdb.*WB_PG_BIN/);
  assert(!existsSync(resolve(".runtime", missing)));
} finally {
  if (originalBin === undefined) delete process.env.WB_PG_BIN;
  else process.env.WB_PG_BIN = originalBin;
}

const log = join(fixture, "postgres.log");
assert.throws(
  () =>
    runPostgres(
      "pg_ctl",
      process.execPath,
      [
        "-e",
        "console.error('synthetic failure postgresql://user:secret@localhost/db password=secret " +
          "a".repeat(56) +
          " ' + 'x'.repeat(3000)); process.exitCode=7",
      ],
      log,
    ),
  (err: Error) => {
    assert.match(err.message, /pg_ctl.*7/);
    assert(err.message.includes(process.platform + "/" + process.arch));
    assert(err.message.includes(log));
    assert.match(err.message, /synthetic failure/);
    assert.doesNotMatch(err.message, /secret|postgresql:|a{56}/);
    assert(err.message.length < 1500);
    return true;
  },
);
assert.throws(
  () => runPostgres("pg_ctl", join(fixture, "missing"), [], log),
  /pg_ctl.*ENOENT/,
);

const pg = await cluster(label);
try {
  const client = new Client({
    connectionString: await pg.database("wb_probe"),
  });
  try {
    await client.connect();
    assert.equal(
      (await client.query("select current_database() as db")).rows[0].db,
      "wb_probe",
    );
  } finally {
    await client.end();
  }
} finally {
  pg.stop();
}
assert(!existsSync(join(pg.root, "db", "postmaster.pid")));
assert.throws(() => pg.stop(), /pg_ctl.*exit [1-9]\d*\npg_ctl:/);
rmSync(pg.root, { recursive: true });
rmSync(fixture, { recursive: true });
console.log("PostgreSQL 平台定位、启动诊断、隔离建库、查询与停库通过");
