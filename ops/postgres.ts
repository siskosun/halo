import { randomBytes } from "node:crypto";
import { resolve, join } from "node:path";
import { existsSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { Client } from "pg";
export async function port() {
  const srv = createServer();
  await new Promise<void>((ok, no) =>
    srv.once("error", no).listen(0, "127.0.0.1", ok),
  );
  const n = (srv.address() as any).port as number;
  await new Promise<void>((ok) => srv.close(() => ok()));
  return n;
}
export async function cluster(label: string) {
  if (!/^(demo|test-[a-z0-9-]+)$/.test(label))
    throw Error("仅支持本项目本地库");
  const root = resolve(".runtime", label),
    data = join(root, "db"),
    pw = join(root, "pw"),
    log = join(root, "postgres.log");
  mkdirSync(root, { recursive: true });
  const exe = (name: string) =>
    process.env.WB_PG_BIN
      ? join(
          process.env.WB_PG_BIN,
          name + (process.platform === "win32" ? ".exe" : ""),
        )
      : resolve(
          "node_modules/@embedded-postgres/windows-x64/native/bin",
          name + ".exe",
        );
  function run(name: string, args: string[]) {
    const ret = spawnSync(exe(name), args, {
      windowsHide: true,
      timeout: 60000,
      encoding: "utf8",
      stdio: name === "pg_ctl" ? "ignore" : ["ignore", "pipe", "pipe"],
    });
    if (ret.status !== 0)
      throw Error([name, ret.error, ret.stderr, ret.stdout, log].join("\n"));
  }
  if (!existsSync(join(data, "PG_VERSION"))) {
    if (!existsSync(pw))
      writeFileSync(pw, randomBytes(28).toString("hex"), {
        mode: 0o600,
        flag: "wx",
      });
    run("initdb", [
      "-D",
      data,
      "-U",
      "wb_local",
      "--auth=scram-sha-256",
      "--encoding=UTF8",
      "--locale=C",
      "--pwfile=" + pw,
    ]);
  }
  const password = readFileSync(pw, "utf8").trim();
  const n = await port();
  const url = "postgresql://wb_local:" + password + "@127.0.0.1:" + n + "/";
  function start() {
    run("pg_ctl", [
      "-D",
      data,
      "-l",
      log,
      "-o",
      "-h 127.0.0.1 -p " +
        n +
        " -c timezone=UTC -c jit=off -c log_min_error_statement=panic",
      "-w",
      "start",
    ]);
  }
  function stop() {
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  }
  start();
  async function database(name: string) {
    if (!/^wb_[a-z0-9_]+$/.test(name)) throw Error("测试库名错误");
    const c = new Client({ connectionString: url + "postgres" });
    await c.connect();
    try {
      if (
        !(await c.query("select 1 from pg_database where datname=$1", [name]))
          .rowCount
      )
        await c.query("create database " + name);
    } finally {
      await c.end();
    }
    return url + name;
  }
  return { database, stop, start, root };
}
