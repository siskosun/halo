import { Store } from "../packages/db/store.ts";
import { env } from "../packages/adapters/identity.ts";
import { convergeDirectHelp } from "../packages/domain/routing.ts";

const tenant = env("WB_TENANT");
const db = new Store(env("DATABASE_URL"), tenant);
const preview = !process.argv.includes("--apply");
const countSql =
  "select count(*)::int n from record where tenant=$1 and kind='needs' and body->>'visibility'='direct'";
try {
  if (preview) {
    const r = await db.pool.query(countSql, [tenant]);
    console.log(
      JSON.stringify({
        preview: true,
        directNeeds: Number(r.rows[0].n),
        hint: "回滚前须先停写；确认后加 --apply 将 direct 收敛为仅本人取消记录",
      }),
    );
  } else {
    const result = await db.tx("rollback_direct_help", (s) =>
      convergeDirectHelp(s),
    );
    const r = await db.pool.query(countSql, [tenant]);
    console.log(
      JSON.stringify({
        preview: false,
        ...result,
        remaining: Number(r.rows[0].n),
      }),
    );
  }
} finally {
  await db.close();
}
