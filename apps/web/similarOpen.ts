import type { PrecheckItem } from "./forms.tsx";
import type { WebRead } from "./client.ts";
import type { HelpPlazaGap } from "../../packages/contracts/responses.ts";

// 「看看谁也在问」与表单相似项预检共用同一套 help_plaza 请求与过滤映射：
// 只保留当前可见的未结求助/议题，已结案、已解决、已归档与已取消都不展示。
const closedStates = new Set(["solved", "resolved", "archived", "cancelled"]);

export type OpenRelatedScope = {
  product?: string;
  release?: string;
  spaceKind?: "commons";
  publicOnly?: boolean;
};

export function openRelatedParams(query: string, scope: OpenRelatedScope) {
  const q = query.trim().slice(0, 120);
  return {
    query: q,
    ...(scope.product ? { product: scope.product } : {}),
    ...(scope.release ? { release: scope.release } : {}),
    ...(scope.spaceKind ? { spaceKind: scope.spaceKind } : {}),
    ...(scope.publicOnly ? { publicOnly: true } : {}),
  };
}

export function openRelatedKey(scope: OpenRelatedScope, query: string) {
  return [
    scope.spaceKind || "business",
    scope.publicOnly ? "public" : "all",
    scope.product || "",
    scope.release || "",
    query.trim(),
  ].join("|");
}

export function mapOpenRelatedRows(rows: HelpPlazaGap[]): PrecheckItem[] {
  return rows
    .filter(
      (g) =>
        g.bucket !== "recentlySolved" &&
        !closedStates.has(String(g.state || "")),
    )
    .map((g): PrecheckItem => ({
      id: g.id,
      kind: g.sourceType === "need" ? "need" : "topic",
      title: g.brief,
      topicId: g.sourceType === "topic" ? g.topicId || g.id : undefined,
      state: g.state,
      bucket: g.bucket,
    }));
}

export async function loadOpenRelated(
  read: WebRead,
  query: string,
  scope: OpenRelatedScope,
  limit?: number,
): Promise<PrecheckItem[]> {
  if (!query.trim()) return [];
  const res = await read("help_plaza", openRelatedParams(query, scope));
  const rows = mapOpenRelatedRows(
    ((res as { items?: HelpPlazaGap[] } | undefined)?.items ||
      []) as HelpPlazaGap[],
  );
  return limit === undefined ? rows : rows.slice(0, limit);
}
