import { requireProductionConfig } from "../../packages/adapters/production-config.ts";
import { sweepSuggestions } from "../../packages/domain/suggestions.ts";
import {
  env,
  authProvider,
  sourceConnector,
} from "../../packages/adapters/identity.ts";
import { Store } from "../../packages/db/store.ts";
import { application } from "./http.ts";
import { listener } from "./listener.ts";
import { empty } from "../../ops/seed.ts";
import { ensureDefaultCommonsSpaces } from "../../packages/domain/commons.ts";
import { cycles, feishu } from "../worker/main.ts";
import { startRoomBridge } from "../worker/room-bridge.ts";
import { startRoomTasks } from "../worker/room-tasks.ts";
import { initializeDirectory } from "./directory.ts";
requireProductionConfig("serve");
const { origin, host, port, allowLanHttp } = listener(
  env("WB_PUBLIC_URL"),
  process.env,
);
if (allowLanHttp)
  console.warn(
    "内网 HTTP 已启用。网页和会话未加密，仅限受控内网或 VPN，远程 Agent 接入已关闭。",
  );
const db = new Store(env("DATABASE_URL"), env("WB_TENANT"));
const provider = await authProvider(origin, db);
if (allowLanHttp && provider.mode !== "feishu")
  throw Error("内网 HTTP 仅支持飞书登录");
const source = sourceConnector(db);
if (source.externalAcl) db.flags.sourceCheck = source.check;
else db.flags.localAcl = true;
await db.migrate();
if (!(await db.ready())) await db.init(empty());
await db.tx("seed_commons", (s) => {
  ensureDefaultCommonsSpaces(s);
  sweepSuggestions(s, Date.now());
});
await initializeDirectory(db, source.pull);
const stop = await cycles(db, source.pull, feishu());
const app = await application({
  db,
  provider,
  origin,
  jit: source.jit,
  allowLanHttp,
});
await app.listen({ host, port });
const stopBridge = startRoomBridge(db, origin, provider.mode);
const stopTasks = startRoomTasks(db);
const shutdown = async () => {
  stop();
  await stopBridge();
  await stopTasks();
  await app.close();
  await db.close();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
