import { Store } from "../packages/db/store.ts";
import { env } from "../packages/adapters/identity.ts";
const db = new Store(env("DATABASE_URL"), env("WB_TENANT"));
const preview = !process.argv.includes("--apply");
try {
  console.log(
    JSON.stringify({
      preview,
      ...(await db.maintain(
        Number(process.env.WB_ARCHIVE_DAYS ?? 90),
        preview,
      )),
    }),
  );
} finally {
  await db.close();
}
