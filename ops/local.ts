import { cluster } from "./postgres.ts";
import { claimDemo, publish } from "./demo-runtime.ts";
import { Store } from "../packages/db/store.ts";
import { seed } from "./seed.ts";
import { application } from "../apps/server/http.ts";
import { cycles } from "../apps/worker/main.ts";
import { ensureDefaultCommonsSpaces } from "../packages/domain/commons.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const demo = claimDemo();
const cleanup: (() => unknown)[] = [demo.close];
let closing = false;
const request = () => {
  closing = true;
};
process.on("SIGINT", request);
process.on("SIGTERM", request);
async function main() {
  if (!existsSync("dist/index.html"))
    execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], {
      stdio: "inherit",
    });
  if (closing || demo.requested()) return;
  const pg = await cluster("demo");
  cleanup.push(pg.stop);
  const marker = join(pg.root, "current");
  const fresh = process.argv[2] === "fresh";
  const name = fresh
    ? "wb_demo_" + Date.now()
    : existsSync(marker)
      ? readFileSync(marker, "utf8")
      : "wb_demo";
  if (!/^wb_demo(?:_\d+)?$/.test(name))
    throw Error("演示库名无效，请检查 current");
  const db = new Store(await pg.database(name), "demo");
  cleanup.push(() => db.close());
  await db.migrate();
  if (!(await db.ready())) await seed(db);
  await db.tx("seed_commons", (s) => {
    ensureDefaultCommonsSpaces(s);
  });
  if (closing || demo.requested()) return;
  const port = Number(process.env.WB_PORT || 4397),
    origin = "http://127.0.0.1:" + port;
  const app = await application({ db, origin, demo: true });
  cleanup.push(() => app.close());
  await app.listen({ host: "127.0.0.1", port });
  cleanup.push(await cycles(db));
  publish(marker, name);
  console.log("经验社区 · 隔离演示 " + origin);
  while (!closing && !demo.requested()) await delay(500);
}

try {
  await main();
} finally {
  for (const close of cleanup.reverse()) {
    try {
      await close();
    } catch (error) {
      console.error("演示退出清理失败", error);
      process.exitCode = 1;
    }
  }
  process.off("SIGINT", request);
  process.off("SIGTERM", request);
}
