import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = resolve(".runtime", "demo");
const running = join(root, "running"),
  stop = join(root, "stop");

// 两把独立的 OS 文件锁。进程被强杀时内核自动释放；停机通知不必等待应用锁。
function lock(name: "app" | "markers") {
  mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(join(root, name + ".sqlite"));
  try {
    if (name === "markers") db.exec("PRAGMA busy_timeout=2000");
    db.exec("BEGIN EXCLUSIVE");
    return () => db.close();
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5)
      throw Error("演示目录已占用，请稍后重试");
    throw error;
  }
}
function markers<T>(fn: () => T) {
  const release = lock("markers");
  try {
    return fn();
  } finally {
    release();
  }
}
function read(file: string) {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
export function publish(file: string, value: string) {
  const tmp = file + ".tmp";
  writeFileSync(tmp, value);
  renameSync(tmp, file);
}
function alive(value: string) {
  const pid = Number(/^([1-9]\d*)(?::[a-f0-9]{32})?$/.exec(value)?.[1]);
  if (!Number.isInteger(pid) || pid > 2147483647)
    throw Error("演示标记无效，请核对演示进程");
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw Error("无法验证演示进程，请检查权限");
  }
}
function remove(target: string) {
  try {
    if (read(stop) === target) unlinkSync(stop);
  } finally {
    if (read(running) === target) unlinkSync(running);
  }
}

export function claimDemo() {
  const release = lock("app");
  const token = process.pid + ":" + randomUUID().replaceAll("-", "");
  try {
    markers(() => {
      const old = read(running);
      if (old !== undefined && alive(old))
        throw Error("演示目录已占用，请核对演示进程");
      if (read(stop) !== undefined) unlinkSync(stop);
      publish(running, token);
    });
  } catch (e) {
    release();
    throw e;
  }
  return {
    requested: () => markers(() => read(stop) === token),
    close() {
      try {
        markers(() => remove(token));
      } finally {
        release();
      }
    },
  };
}

export async function stopDemo() {
  let target: string | undefined;
  for (let i = 0; i <= 100; i++) {
    const message = markers(() => {
      const value = read(running);
      if (target !== undefined && value !== target) {
        if (read(stop) === target) unlinkSync(stop);
        return "目标演示应用已退出或更换，数据库可能仍在运行。";
      }
      if (value === undefined) {
        if (read(stop) !== undefined) unlinkSync(stop);
        return "当前没有本项目的演示服务，数据库可能仍在运行。";
      }
      if (!alive(value)) {
        remove(value);
        return "上次异常退出已修复，数据库可能仍在运行。";
      }
      if (target === undefined) {
        target = value;
        publish(stop, value);
      }
    });
    if (message) return message;
    if (i < 100) await delay(150);
  }
  throw Error("未收到退出确认，请检查本项目演示进程状态。");
}
