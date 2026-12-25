import { cluster } from "./postgres.ts";
import { Store } from "../packages/db/store.ts";
import { seed } from "./seed.ts";
import { application } from "../apps/server/http.ts";
import { cycles } from "../apps/worker/main.ts";
import { ensureDefaultCommonsSpaces } from "../packages/domain/commons.ts";
import { existsSync, writeFileSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
if (!existsSync("dist/index.html"))
  execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build"], {
    stdio: "inherit",
  });
const pg = await cluster("demo");
try {
  const marker = join(pg.root, "current"),
    pid = join(pg.root, "running"),
    signal = join(pg.root, "stop");
  const fresh = process.argv[2] === "fresh";
  const name = fresh
    ? "wb_demo_" + Date.now()
    : existsSync(marker)
      ? readFileSync(marker, "utf8")
      : "wb_demo";
  const db = new Store(await pg.database(name), "demo");
  await db.migrate();
  if (!(await db.ready())) await seed(db);
  await db.tx("seed_commons", (s) => {
    ensureDefaultCommonsSpaces(s);
  });
  const port = Number(process.env.WB_PORT || 4397),
    origin = "http://127.0.0.1:" + port;
  const app = await application({ db, origin, demo: true });
  await app.listen({ host: "127.0.0.1", port });
  const stop = await cycles(db);
  writeFileSync(marker, name);
  if (existsSync(signal)) unlinkSync(signal);
  writeFileSync(pid, String(process.pid));
  console.log("经验社区 · 隔离演示 " + origin);
  let closing = false;
  const timer = setInterval(() => {
    if (
      existsSync(signal) &&
      readFileSync(signal, "utf8") === String(process.pid)
    )
      void shutdown();
  }, 500);
  async function shutdown() {
    if (closing) return;
    closing = true;
    clearInterval(timer);
    stop();
    try {
      await app.close();
      await db.close();
    } finally {
      pg.stop();
      if (existsSync(pid)) unlinkSync(pid);
      if (existsSync(signal)) unlinkSync(signal);
    }
  }
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
} catch (e) {
  pg.stop();
  throw e;
}
