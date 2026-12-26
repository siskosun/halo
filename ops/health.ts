import { Store, WRITER_VERSION } from "../packages/db/store.ts";
import { env } from "../packages/adapters/identity.ts";

const db = new Store(env("DATABASE_URL"), env("WB_TENANT"));
let ready = false;
let writeOk = false;
try {
  ready = await db.ready();
} catch (e: any) {
  console.error("health_ready_failed:", e?.code || e?.message || e);
}
if (ready) {
  try {
    writeOk = await db.writeProbe(WRITER_VERSION);
  } catch (e: any) {
    console.error("health_write_probe_failed:", e?.code || e?.message || e);
  }
}
await db.close();
const ok = ready && writeOk;
console.log(JSON.stringify({ ok, ready, writeOk, writerVersion: WRITER_VERSION }));
if (!ok) process.exitCode = 1;
