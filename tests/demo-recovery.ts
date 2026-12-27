import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  realpathSync,
  renameSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { postgresBin, port, runPostgres } from "../ops/postgres.ts";

mkdirSync(".runtime", { recursive: true });
const cwd = mkdtempSync(resolve(".runtime", "test-demo-"));
const root = join(cwd, ".runtime/demo"),
  data = join(root, "db");
const bin = postgresBin(process.platform, process.arch, process.env.WB_PG_BIN);
const env = {
  ...process.env,
  WB_PG_BIN: dirname(bin.pg_ctl),
  WB_PORT: String(await port()),
};
const read = (file: string) => readFileSync(join(root, file), "utf8");
const write = (file: string, value: string) =>
  writeFileSync(join(root, file), value);
mkdirSync(root, { recursive: true });
mkdirSync(join(cwd, "dist"));
writeFileSync(join(cwd, "dist/index.html"), "test");
function stop() {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", resolve("ops/stop.ts")],
    { cwd, env, encoding: "utf8", timeout: 22000 },
  );
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
function clean() {
  for (const file of ["running", "stop"]) assert(!existsSync(join(root, file)));
}
function launch(mode = "demo", web = env.WB_PORT) {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", resolve("ops/local.ts"), mode],
    { cwd, env: { ...env, WB_PORT: web }, windowsHide: true },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  const exit = new Promise<number | null>((ok) => child.once("exit", ok));
  const timer = setTimeout(() => child.kill("SIGKILL"), 45000);
  void exit.then(() => clearTimeout(timer));
  return {
    exit,
    output: () => output,
    async ready() {
      while (!output.includes("隔离演示")) {
        assert(child.exitCode === null && !child.signalCode, output);
        await delay(100);
      }
      assert(read("running").startsWith(child.pid + ":"));
    },
    async crash() {
      assert(read("running").startsWith(child.pid + ":"));
      assert(child.kill("SIGKILL"));
      await exit;
    },
  };
}
assert.throws(
  () =>
    runPostgres(
      "pg_ctl",
      process.execPath,
      ["-e", "process.exit(4)", "status"],
      join(root, "postgres.log"),
    ),
  /pg_ctl.*exit 4/,
);
const originalCwd = process.cwd();
process.chdir(cwd);
try {
  const { stopDemo } = await import("../ops/demo-runtime.ts");
  write("running", "0");
  await assert.rejects(stopDemo(), /无效/);
  assert.equal(read("running"), "0");
  assert(!existsSync(join(root, "stop")));
  write("running", String(process.pid));
  const pending = stopDemo();
  assert.equal(read("stop"), String(process.pid));
  const next = process.pid + ":" + "a".repeat(32);
  write("running", next);
  write("stop", next);
  await pending;
  assert.equal(read("running"), next);
  assert.equal(read("stop"), next);
} finally {
  process.chdir(originalCwd);
}
const dead = spawnSync(process.execPath, ["-e", ""], { cwd }).pid;
write("running", String(dead));
write("stop", String(dead));
assert.match(stop(), /上次异常退出已修复/);
clean();
write("stop", "orphan");
stop();
clean();

const bad = launch("demo", "-1");
assert.notEqual(await bad.exit, 0);
assert.match(bad.output(), /ERR_INVALID_URL/);
clean();
assert(!existsSync(join(data, "postmaster.pid")));

const first = launch("fresh");
await first.ready();
const name = read("current"),
  owner = read("running");
const loser = launch("fresh");
assert.notEqual(await loser.exit, 0);
assert.match(loser.output(), /占用/);
assert.equal(read("current"), name);
assert.equal(read("running"), owner);
const pid = () => read("db/postmaster.pid").split(/\r?\n/).slice(0, 4);
const original = pid();
const opts = read("db/postmaster.opts");
await first.crash();

function stopFixture() {
  assert.equal(realpathSync.native(original[1]), realpathSync.native(data));
  assert.deepEqual(pid(), original);
  assert.equal(read("db/postmaster.opts"), opts);
  assert.match(opts, /cluster_name=halo_/);
  runPostgres(
    "pg_ctl",
    bin.pg_ctl,
    ["-D", data, "-m", "fast", "-w", "stop"],
    join(root, "postgres.log"),
  );
}
try {
  const direct = launch();
  await direct.ready();
  assert.equal(read("current"), name);
  assert.deepEqual(pid(), original);
  write("stop", owner);
  await delay(800);
  await direct.crash();
  assert.match(stop(), /上次异常退出已修复/);
  stop();
  clean();
  const pw = read("pw");
  write("pw", "0".repeat(56));
  const invalid = launch();
  assert.notEqual(await invalid.exit, 0);
  assert.match(invalid.output(), /校验失败/);
  assert(!invalid.output().includes("0".repeat(56)));
  write("pw", pw);
  clean();
  const recovered = launch();
  await recovered.ready();
  assert.equal(read("current"), name);
  stop();
  assert.equal(await recovered.exit, 0, recovered.output());
  clean();
} finally {
  stopFixture();
}
const normal = launch();
await normal.ready();
stop();
assert.equal(await normal.exit, 0, normal.output());
clean();
assert(!existsSync(join(data, "postmaster.pid")));
const failure = launch();
await failure.ready();
const saved = pid();
renameSync(join(data, "postmaster.opts"), join(data, "saved.opts"));
try {
  stop();
  assert.equal(await failure.exit, 1);
  assert.match(failure.output(), /清理失败/);
  clean();
} finally {
  renameSync(join(data, "saved.opts"), join(data, "postmaster.opts"));
  assert.deepEqual(pid(), saved);
  assert.equal(realpathSync.native(saved[1]), realpathSync.native(data));
  runPostgres(
    "pg_ctl",
    bin.pg_ctl,
    ["-D", data, "-m", "fast", "-w", "stop"],
    join(root, "postgres.log"),
  );
}
rmSync(cwd, { recursive: true });
console.log("演示进程强杀、并发占用、停机、复用与异常收尾通过");
