import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";

export function saveChunked(
  path: string,
  header: Record<string, unknown>,
  listKey: string,
  items: unknown[],
) {
  const full = resolve(path);
  const temp = join(dirname(full), ".backup-" + randomUUID() + ".part");
  const digest = createHash("sha256");
  let published = false;
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      const emit = (chunk: string) => {
        let bytes = Buffer.from(chunk);
        digest.update(bytes);
        while (bytes.length) {
          const written = fs.writeSync(fd, bytes);
          if (!written) throw Error("备份写入未取得进展");
          bytes = bytes.subarray(written);
        }
      };
      const prefix = JSON.stringify(header).slice(0, -1);
      emit(
        prefix +
          (prefix.length > 1 ? "," : "") +
          JSON.stringify(listKey) +
          ":[",
      );
      for (let i = 0; i < items.length; i++) {
        if (i > 0) emit(",");
        emit(JSON.stringify(items[i]));
      }
      emit("]}");
    } finally {
      fs.closeSync(fd);
    }
    const hash = digest.digest("hex");
    // A hard link publishes the closed file without replacing a racing writer.
    fs.linkSync(temp, full);
    published = true;
    return hash;
  } finally {
    try {
      fs.unlinkSync(temp);
    } catch (error) {
      console.warn(
        published ? "备份已发布" : "备份未发布",
        "临时文件清理失败",
        temp,
        error,
      );
    }
  }
}
