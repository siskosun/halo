import {
  closeSync,
  createReadStream,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Store } from "../packages/db/store.ts";
import { env } from "../packages/adapters/identity.ts";
import { check } from "../packages/domain/model.ts";
const [mode, first, second] = process.argv.slice(2);
check(
  ["snapshot", "tail", "restore"].includes(mode) && first,
  "用法 snapshot 文件、tail 快照 变更文件、restore 快照 变更文件",
);
function endpoint(raw: string) {
  // pg re-encodes the entire URL on malformed escapes, changing the database.
  check(!/%(?![0-9a-f]{2})/i.test(raw), "数据库连接地址含无效百分号编码");
  try {
    const url = new URL(raw);
    // Match pg's decodeURI for database names. Disallow connection overrides.
    const database = decodeURI(url.pathname.slice(1));
    const port = Number(url.port || process.env.PGPORT || "5432");
    const host = decodeURIComponent(url.hostname)
      .toLowerCase()
      .replace(/\.$/, "");
    if (
      ["postgres:", "postgresql:"].includes(url.protocol) &&
      /^[a-z0-9._-]+$|^\[[0-9a-f:]+\]$/.test(host) &&
      /^[0-9]+$/.test(url.port || process.env.PGPORT || "5432") &&
      port > 0 &&
      port <= 65535 &&
      database &&
      !/[\x00-\x1f/]/.test(database) &&
      Buffer.byteLength(database) <= 63 &&
      !url.hash &&
      !/\s/.test(raw) &&
      [...url.searchParams.keys()].every((k) =>
        ["sslmode", "ssl", "application_name"].includes(k),
      )
    )
      return { host, port, database };
  } catch {
    // URL parser exceptions can include credentials.
  }
  throw Error("还原要求明确的 PostgreSQL 主机、端口和库名，禁止连接参数覆盖");
}
if (mode === "restore") {
  const target = endpoint(env("WB_RESTORE_URL"));
  if (process.env.DATABASE_URL) {
    const source = endpoint(process.env.DATABASE_URL);
    check(
      source.host !== target.host ||
        source.port !== target.port ||
        source.database !== target.database,
      "还原目标不得与源库相同",
    );
  } else {
    check(
      process.env.WB_RESTORE_CONFIRM === target.database,
      "请设置 WB_RESTORE_CONFIRM 精确确认目标库名",
    );
  }
}
const db = new Store(
  env(mode === "restore" ? "WB_RESTORE_URL" : "DATABASE_URL"),
  env("WB_TENANT"),
);
function saveChunked(
  path: string,
  header: Record<string, unknown>,
  listKey: string,
  items: unknown[],
) {
  const full = resolve(path);
  const fd = openSync(full, "wx", 0o600);
  const digest = createHash("sha256");
  const emit = (chunk: string) => {
    digest.update(chunk, "utf8");
    writeSync(fd, chunk, null, "utf8");
  };
  try {
    const prefix = JSON.stringify(header).slice(0, -1);
    emit(
      prefix + (prefix.length > 1 ? "," : "") + JSON.stringify(listKey) + ":[",
    );
    for (let i = 0; i < items.length; i++) {
      if (i > 0) emit(",");
      emit(JSON.stringify(items[i]));
    }
    emit("]}");
  } finally {
    closeSync(fd);
  }
  console.log("已保存", full, "SHA256", digest.digest("hex"));
}
async function fileHash(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(resolve(path))) {
    digest.update(chunk as Buffer);
  }
  return digest.digest("hex");
}
function open(path: string) {
  const file = JSON.parse(readFileSync(resolve(path), "utf8"));
  if (!Object.hasOwn(file, "format")) return file; // legacy unversioned backup
  check(file.format === 10, "无法识别的备份版本");
  return { ...file, rows: file.records, entries: file.deltas };
}
try {
  if (mode === "snapshot") {
    const file = await db.backup();
    saveChunked(
      first,
      { format: 10, tenant: file.tenant, seq: file.seq },
      "records",
      file.rows,
    );
    console.log("快照位置", file.seq);
  } else if (mode === "tail") {
    const before = open(first);
    check(
      before.tenant === db.tenant && second,
      "需指定同一组织的快照和独立输出文件",
    );
    const tail = await db.tail(before.seq);
    saveChunked(
      second,
      { format: 10, tenant: tail.tenant, high: tail.high },
      "deltas",
      tail.entries,
    );
    console.log("请在独立介质记录高水位", tail.high);
  } else {
    const expected = Number(env("WB_RESTORE_HIGH"));
    check(
      Number.isSafeInteger(expected) && expected > 0 && Boolean(second),
      "仅允许独立新库与明确高水位",
    );
    check(
      (await fileHash(first)) === env("WB_SNAPSHOT_HASH") &&
        (await fileHash(second)) === env("WB_TAIL_HASH"),
      "无法核对独立摘要",
    );
    await db.restore(open(first), open(second), expected, true);
    console.log("已在隔离库还原。复核组织与原始来源、撤权和未决项后才可切换。");
  }
} finally {
  await db.close();
}
