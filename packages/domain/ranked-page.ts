import { z } from "zod";
import { type Obj, Problem } from "./model.ts";

export const topicRank = z.strictObject({
  score: z.number().nonnegative(),
  at: z.number().nonnegative(),
  id: z.string().min(1).max(200),
});
export const plazaRank = topicRank.extend({
  stalled: z.boolean(),
  sourceType: z.enum(["need", "topic"]),
});
export const topicTitleRank = z.strictObject({
  score: z.number().nonnegative(),
  at: z.number().nonnegative(),
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
});
export type TopicRank = z.infer<typeof topicRank>;
export type TopicTitleRank = z.infer<typeof topicTitleRank>;
export type PlazaRank = z.infer<typeof plazaRank>;

function decode<K>(raw: string, schema: z.ZodType<K>): K {
  try {
    const bytes = Buffer.from(raw, "base64url");
    if (bytes.toString("base64url") === raw)
      return schema.parse(JSON.parse(bytes.toString("utf8")));
  } catch {}
  throw new Problem(400, "无效的分页游标", "invalid_cursor");
}

// 输入已经过本次请求的权限、筛选和排序。按同一个比较器找严格后继，
// 边界行被删除或不可见也可续读。只有旧客户端或按页码定位才使用 offset。
export function rankedPage<T, K>(
  rows: T[],
  b: Obj,
  rank: (item: T) => K,
  compare: (a: K, b: K) => number,
  schema: z.ZodType<K>,
) {
  const limit = Math.min(100, Math.max(1, Number(b.limit || 20)));
  let offset = Math.max(0, Number(b.offset || 0));
  if (b.cursor !== undefined) {
    const boundary = decode(b.cursor, schema);
    const index = rows.findIndex((item) => compare(rank(item), boundary) > 0);
    offset = index < 0 ? rows.length : index;
  }
  const items = rows.slice(offset, offset + limit);
  const next = offset + items.length;
  const more = next < rows.length;
  return {
    items,
    total: rows.length,
    nextOffset: more ? next : null,
    nextCursor: more
      ? Buffer.from(JSON.stringify(rank(items[items.length - 1]))).toString(
          "base64url",
        )
      : null,
  };
}
