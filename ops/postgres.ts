import { randomBytes } from "node:crypto";
import { resolve, join } from "node:path";
import {
  realpathSync,
  readdirSync,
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
    if (
      !ret.error &&
      ret.status === 3 &&
      name === "pg_ctl" &&
      args.at(-1) === "status"
    )
      return false;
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
  return true;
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
  const demo = label === "demo";
  if (!existsSync(join(data, "PG_VERSION"))) {
    if (
      (existsSync(data) && readdirSync(data).length) ||
      (demo && existsSync(join(root, "current")))
    )
      throw Error("数据目录不完整，拒绝初始化。日志 " + log);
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

  function failure(reason: string) {
    return Error("演示数据库" + reason + "。日志 " + log);
  }
  if (demo && !existsSync(pw)) throw failure("缺少本地凭据");
  const password = readFileSync(pw, "utf8").trim();
  if (demo && !/^[a-f0-9]{56}$/.test(password))
    throw failure("本地凭据格式错误");
  const borrowed =
    demo && runPostgres("pg_ctl", bin.pg_ctl, ["-D", data, "status"], log);
  function identity() {
    try {
      const [pid, dir, time, port] = readFileSync(
        join(data, "postmaster.pid"),
        "utf8",
      ).split(/\r?\n/);
      if (
        !/^[1-9]\d*$/.test(pid) ||
        !/^\d+$/.test(time) ||
        !/^[1-9]\d{0,4}$/.test(port) ||
        Number(port) > 65535 ||
        realpathSync.native(dir) !== realpathSync.native(data)
      )
        throw Error();
      return { pid, time, port: Number(port) };
    } catch {
      throw failure("进程标记或目录异常");
    }
  }
  const existing = borrowed ? identity() : undefined;
  const n = existing?.port ?? (await port());
  const url = "postgresql://wb_local:" + password + "@127.0.0.1:" + n + "/";
  const tag = "halo_" + randomBytes(16).toString("hex");
  let owned: ReturnType<typeof identity> | undefined;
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
        " -c timezone=UTC -c jit=off -c log_min_error_statement=panic" +
        (demo ? " -c cluster_name=" + tag : ""),
      "-w",
      "start",
    ]);
  }
  function ours() {
    try {
      return readFileSync(join(data, "postmaster.opts"), "utf8").includes(
        "cluster_name=" + tag,
      );
    } catch {
      throw failure("无法验证启动参数，拒绝停库");
    }
  }
  function stop() {
    if (borrowed) return;
    try {
      if (demo) {
        const current = identity();
        if (
          !owned ||
          current.pid !== owned.pid ||
          current.time !== owned.time ||
          current.port !== n ||
          !ours()
        )
          throw failure("身份已变化，拒绝停库");
      }
      run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
    } catch (error) {
      // Windows 控制台的 Ctrl+C 也可能直接送达 postmaster，和应用收尾竞速。
      if (
        demo &&
        owned &&
        !existsSync(join(data, "postmaster.pid")) &&
        !runPostgres("pg_ctl", bin.pg_ctl, ["-D", data, "status"], log)
      ) {
        try {
          process.kill(Number(owned.pid), 0);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "ESRCH") return;
        }
      }
      throw error;
    }
  }
  if (!borrowed) {
    try {
      start();
      if (demo) owned = identity();
    } catch (error) {
      // pg_ctl 等待超时也可能已启动。只回收带本次随机启动参数的实例。
      if (demo && existsSync(join(data, "postmaster.pid"))) {
        try {
          if (ours()) {
            owned = identity();
            stop();
          }
        } catch (cleanup) {
          console.error("启动失败后未能确认停库", log, cleanup);
        }
      }
      throw error;
    }
  } else
    console.log(
      "发现运行中的演示数据库，验证后借用，应用退出后数据库仍会运行。",
    );

  async function database(name: string) {
    if (!/^wb_[a-z0-9_]+$/.test(name)) throw Error("测试库名错误");
    const c = new Client({
      connectionString: url + "postgres",
      ...(demo ? { connectionTimeoutMillis: 5000, query_timeout: 5000 } : {}),
    });
    try {
      await c.connect();
      if (demo) {
        const row = (
          await c.query(
            "select current_setting('data_directory') as dir, inet_server_port() as port, current_setting('cluster_name') as tag",
          )
        ).rows[0];
        const server = existing ?? owned,
          actual = identity();
        if (
          !server ||
          realpathSync.native(row.dir) !== realpathSync.native(data) ||
          row.port !== n ||
          server.port !== n ||
          server.time !== actual.time ||
          actual.port !== n ||
          actual.pid !== server.pid ||
          (!borrowed && row.tag !== tag)
        )
          throw failure("身份不匹配");
      }
      if (
        !(await c.query("select 1 from pg_database where datname=$1", [name]))
          .rowCount
      ) {
        if (
          demo &&
          existsSync(join(root, "current")) &&
          readFileSync(join(root, "current"), "utf8") === name
        )
          throw failure("原演示库不存在，拒绝覆盖进度");
        await c.query("create database " + name);
      }
    } catch (error) {
      if (
        !demo ||
        (error instanceof Error && error.message.startsWith("演示数据库"))
      )
        throw error;
      throw failure("连接或校验失败，请核对端口、凭据与数据库名称");
    } finally {
      await c.end();
    }
    return url + name;
  }
  return { database, stop, start, root };
}
