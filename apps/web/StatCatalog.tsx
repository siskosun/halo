import { useEffect, useRef, useState } from "react";
import type { CommunityMapView } from "../../packages/contracts/responses.ts";
import { spaceName, topicName } from "./presentation.tsx";
import { Empty, SkeletonList } from "./shared.tsx";
import type { Filters } from "./client.ts";
import type { Desk } from "./main.tsx";

type CatalogKind = "knowledge" | "reuse" | "resolved";

const titles: Record<CatalogKind, string> = {
  knowledge: "有效经验",
  reuse: "已核复用任务",
  resolved: "已解决问题",
};

function matchesKnowledge(
  item: NonNullable<CommunityMapView["catalog"]>["knowledge"] extends
    | (infer T)[]
    | undefined
    ? T
    : never,
  filters: Filters,
) {
  if (filters.products?.length && !filters.products.includes(item.product))
    return false;
  if (filters.depts?.length && !item.depts.some((d) => filters.depts!.includes(d)))
    return false;
  if (
    filters.functions?.length &&
    !item.functions.some((f) => filters.functions!.includes(f))
  )
    return false;
  if (
    filters.subtopic?.length &&
    (!item.subtopic || !filters.subtopic.includes(item.subtopic))
  )
    return false;
  return true;
}

export function StatCatalog({
  kind,
  home,
  filters,
  read,
  openClaim,
  navTo,
}: {
  kind: CatalogKind;
  home: Desk["home"];
  filters: Filters;
  read: Desk["read"];
  openClaim: Desk["openClaim"];
  navTo: Desk["navTo"];
}) {
  const [map, setMap] = useState<CommunityMapView>();
  const [err, setErr] = useState("");
  const readRef = useRef(read);
  readRef.current = read;
  useEffect(() => {
    let alive = true;
    setMap(undefined);
    setErr("");
    readRef.current("community_map", { catalog: kind })
      .then((res) => {
        if (alive) setMap(res as CommunityMapView);
      })
      .catch((e: unknown) => {
        if (alive) setErr(e instanceof Error ? e.message : "清单加载失败");
      });
    return () => {
      alive = false;
    };
  }, [kind]);

  const knowledge = (map?.catalog?.knowledge ?? []).filter((item) =>
    matchesKnowledge(item, filters),
  );
  const reuse = map?.catalog?.reuse ?? [];
  const resolved = (map?.catalog?.resolved ?? []).filter(
    (item) => !filters.products?.length || filters.products.includes(item.product),
  );
  const count =
    kind === "knowledge"
      ? filters.products?.length ||
        filters.depts?.length ||
        filters.functions?.length ||
        filters.subtopic?.length
        ? knowledge.length
        : (map?.stats.validKnowledge ?? knowledge.length)
      : kind === "reuse"
        ? (map?.stats.reusedTasks ?? reuse.length)
        : filters.products?.length
          ? resolved.length
          : (map?.stats.resolvedCount ?? resolved.length);

  return (
    <section className="sheet pad statCatalog" data-testid="stat-focus-panel">
      <header>
        <h2>
          {titles[kind]}{" "}
          <em data-testid="stat-focus-count">{map ? count : "…"}</em>
        </h2>
        <small>
          {kind === "knowledge"
            ? "与社区首页同一口径：当前可见范围内仍有效的经验。"
            : kind === "reuse"
              ? "与社区首页同一口径：已独立核验且结果成立的复用任务。"
              : "与社区首页同一口径：已解决的公开议题与求助。"}
        </small>
      </header>
      {err && (
        <p className="warn" role="alert">
          {err}
        </p>
      )}
      {!map && !err && <SkeletonList rows={3} />}
      {map && kind === "knowledge" &&
        (knowledge.length ? (
          knowledge.map((item) => (
            <button
              key={item.id}
              type="button"
              className="row topic"
              onClick={() => openClaim(item.series, item.version)}
            >
              <span className="flex">
                <strong>{topicName(item.subject)}</strong>
                <small>
                  {spaceName(home, item.product)} · {item.release} · 复用{" "}
                  {item.reuseCount}
                </small>
              </span>
            </button>
          ))
        ) : (
          <Empty text="当前范围暂无有效经验" />
        ))}
      {map && kind === "reuse" &&
        (reuse.length ? (
          reuse.map((item) => (
            <button
              key={item.task}
              type="button"
              className="row topic"
              onClick={() =>
                item.series
                  ? openClaim(item.series, item.version)
                  : navTo("impact")
              }
            >
              <span className="flex">
                <strong>{item.title}</strong>
                <small>
                  {item.subject || "已核复用"} · {spaceName(home, item.product)}{" "}
                  · {item.release}
                </small>
              </span>
            </button>
          ))
        ) : (
          <Empty text="暂无已核复用任务" />
        ))}
      {map && kind === "resolved" &&
        (resolved.length ? (
          resolved.map((item) => (
            <button
              key={item.sourceType + item.id}
              type="button"
              className="row topic"
              onClick={() =>
                item.topicId ? navTo("topics", item.topicId) : navTo("plaza")
              }
            >
              <span className="flex">
                <strong>{topicName(item.brief)}</strong>
                <small>
                  {item.sourceType === "topic" ? "议题" : "求助"} ·{" "}
                  {spaceName(home, item.product)} · {item.release}
                </small>
              </span>
            </button>
          ))
        ) : (
          <Empty text="暂无已解决问题" />
        ))}
    </section>
  );
}
