import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
const pid = ".runtime/demo/running";
if (!existsSync(pid)) console.log("当前没有本项目的演示服务。");
else {
  const value = readFileSync(pid, "utf8");
  if (!/^\d+$/.test(value)) throw Error("演示标记无效");
  writeFileSync(".runtime/demo/stop", value);
  for (let i = 0; i < 100 && existsSync(pid); i++) await delay(150);
  if (existsSync(pid))
    throw Error("未收到退出确认，请检查本项目演示进程状态。");
  console.log("演示应用与本地演示数据库已停止。");
}
