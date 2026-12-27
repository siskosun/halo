import { randomBytes } from "node:crypto";
import { resolve, join } from "node:path";
import {
  closeSync,
  openSync,
  readSync,
  unlinkSync,
  accessSync,
  constants,
  statSync,
  existsSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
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

const packages = new Map([
  ["win32/x64", "windows-x64"],
  ["darwin/x64", "darwin-x64"],
  ["darwin/arm64", "darwin-arm64"],
  ["linux/x64", "linux-x64"],
]);

export function postgresBin(
  platform: string,
  arch: string,
  override?: string,
  cwd = process.cwd(),
) {
  const target = platform + "/" + arch;
  const pkg = packages.get(target);
  const hint =
    "设置 WB_PG_BIN 指向 PostgreSQL 18 的 bin 目录（需含 initdb、pg_ctl、postgres）";
  if (!override && !pkg)
    throw Error(target + " 暂无内置 PostgreSQL，请" + hint);
  const bin = override
    ? resolve(cwd, override)
    : resolve(cwd, "node_modules/@embedded-postgres/" + pkg + "/native/bin");
  function executable(name: string) {
    const file = join(bin, name + (platform === "win32" ? ".exe" : ""));
    try {
      if (!statSync(file).isFile()) throw Error();
      accessSync(file, constants.X_OK);
    } catch {
      const fix = pkg
        ? "可取消覆盖并用 npm ci 安装 @embedded-postgres/" + pkg + "，或"
        : "";
      throw Error(target + " 缺少或无法执行 " + file + "。" + fix + hint);
    }
    return file;
  }
  return {
    initdb: executable("initdb"),
    pg_ctl: executable("pg_ctl"),
    postgres: executable("postgres"),
  };
}

export function runPostgres(
  name: "initdb" | "pg_ctl",
  file: string,
  args: string[],
  log: string,
) {
  // Windows 后台 postgres 会继承 pg_ctl 的管道，等待 EOF 会卡住启动。
  const path = log + "." + randomBytes(8).toString("hex") + ".stderr";
  const fd = openSync(path, "wx+", 0o600);
  try {
    const ret = spawnSync(file, args, {
      windowsHide: true,
      timeout: 60000,
      encoding: "utf8",
      stdio: ["ignore", "ignore", fd],
    });
    if (ret.error || ret.status !== 0) {
      const reason =
        (ret.error as NodeJS.ErrnoException | undefined)?.code ??
        ret.signal ??
        "exit " + ret.status;
      const buf = Buffer.alloc(4096);
      const detail = buf
        .toString("utf8", 0, readSync(fd, buf, 0, buf.length, 0))
        .replace(
          /postgres(?:ql)?:\/\/\S+|(?:pg)?password\s*[:=].*|[a-f0-9]{56}/gi,
          "[已隐藏]",
        )
        .trim()
        .slice(0, 800);
      throw Error(
        [
          name + " (" + process.platform + "/" + process.arch + ") " + reason,
          detail,
          "日志 " + log,
          "请检查 PostgreSQL 18 运行库、权限与 WB_PG_BIN 配置",
        ].join("\n"),
      );
    }
  } finally {
    closeSync(fd);
    unlinkSync(path);
  }
}

export async function cluster(label: string) {
  if (!/^(demo|test-[a-z0-9-]+)$/.test(label))
    throw Error("仅支持本项目本地库");
  const root = resolve(".runtime", label),
    data = join(root, "db"),
    pw = join(root, "pw"),
    log = join(root, "postgres.log");
  const bin = postgresBin(
    process.platform,
    process.arch,
    process.env.WB_PG_BIN,
  );
  mkdirSync(root, { recursive: true });
  function run(name: "initdb" | "pg_ctl", args: string[]) {
    runPostgres(name, bin[name], args, log);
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
        (process.platform === "win32" ? "" : " -c unix_socket_directories=") +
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
