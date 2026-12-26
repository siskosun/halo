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
      process.env.WB_RESTORE_URL !== process.env.DATABASE_URL &&
        Number.isSafeInteger(expected) &&
        expected > 0 &&
        Boolean(second),
      "仅允许独立新库与明确高水位",
    );
    check(
      (await fileHash(first)) === env("WB_SNAPSHOT_HASH") &&
        (await fileHash(second)) === env("WB_TAIL_HASH"),
      "无法核对独立摘要",
    );
    await db.migrate();
    check(!(await db.ready()), "目标已初始化");
    await db.restore(open(first), open(second), expected);
    console.log("已在隔离库还原。复核组织与原始来源、撤权和未决项后才可切换。");
  }
} finally {
  await db.close();
}
