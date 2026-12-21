import {
  env,
  authProvider,
  sourceConnector,
  syncDirectory,
} from "../../packages/adapters/identity.ts";
import { Store } from "../../packages/db/store.ts";
import { application } from "./http.ts";
import { empty } from "../../ops/seed.ts";
import { ensureDefaultCommonsSpaces } from "../../packages/domain/commons.ts";
import { cycles, feishu } from "../worker/main.ts";
const origin = new URL(env("WB_PUBLIC_URL")).origin;
const db = new Store(env("DATABASE_URL"), env("WB_TENANT"));
const source = sourceConnector(db);
db.flags.sourceCheck = source.check;
await db.migrate();
if (!(await db.ready())) await db.init(empty());
await db.tx("seed_commons", (s) => {
  ensureDefaultCommonsSpaces(s);
});
await syncDirectory(db, await source.pull());
const provider = await authProvider(origin, db);
const stop = await cycles(db, source.pull, feishu());
const app = await application({ db, provider, origin, jit: source.jit });
await app.listen({
  host: "127.0.0.1",
  port: Number(process.env.WB_PORT || 4397),
});
const shutdown = async () => {
  stop();
  await app.close();
  await db.close();
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
