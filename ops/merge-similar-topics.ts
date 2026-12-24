import { Store } from "../packages/db/store.ts";
import { env } from "../packages/adapters/identity.ts";
import {
  planSimilarTopicMerges,
  mergeSimilarIndexTopics,
} from "../packages/domain/community.ts";

const tenant = env("WB_TENANT");
const db = new Store(env("DATABASE_URL"), tenant);
const preview = !process.argv.includes("--apply");
try {
  if (preview) {
    const plans = await db.tx(
      "preview_topic_merge",
      (s) => planSimilarTopicMerges(s),
      true,
    );
    console.log(
      JSON.stringify(
        {
          preview: true,
          groups: plans.length,
          mergedTopicsPlanned: plans.reduce((n, p) => n + p.memberIds.length, 0),
          plans,
          hint: "预检只读不改库；确认后加 --apply 执行同类归并，建议执行前先备份数据库",
        },
        null,
        2,
      ),
    );
  } else {
    const result = await db.tx("merge_similar_topics", (s) =>
      mergeSimilarIndexTopics(s, Date.now()),
    );
    console.log(JSON.stringify({ preview: false, ...result }, null, 2));
  }
} finally {
  await db.close();
}
