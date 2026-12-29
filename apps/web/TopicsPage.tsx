import {
  spaceName,
  topicName,
  sourceName,
  SourceDetails,
} from "./presentation.tsx";
import { useEffect, useState } from "react";
import { ArrowRight } from "lucide-react";
import {
  avatarTone,
  date,
  State,
  Empty,
  Pagination,
  SkeletonList,
} from "./shared.tsx";
import { pick } from "./forms.tsx";
import { knowledgeReturn, returnToKnowledge } from "./client.ts";
import type { Desk } from "./main.tsx";
export function TopicsPage({
  home,
  page,
  navTo,
  refs,
  mainSearch,
  listFilters,
  form,
  ask,
  openNeedForm,
  doIt,
  addSource,
  reply,
  propose,
  read,
  setView,
  rows,
  topic,
  showTopic,
  openTopicKnowledge,
  who,
  reason,
  loading,
  topicTotal,
  topicPage,
  topicNextCursor,
  changeTopicPage,
}: Pick<
  Desk,
  | "home"
  | "page"
  | "navTo"
  | "refs"
  | "mainSearch"
  | "listFilters"
  | "form"
  | "ask"
  | "openNeedForm"
  | "doIt"
  | "addSource"
  | "reply"
  | "propose"
  | "read"
  | "setView"
  | "rows"
  | "topic"
  | "showTopic"
  | "openTopicKnowledge"
  | "who"
  | "reason"
  | "loading"
  | "topicTotal"
  | "topicPage"
  | "topicNextCursor"
  | "changeTopicPage"
>) {
  const [sortBy, setSortBy] = useState<"recent" | "title">("recent");
  if (page === "topics" && !topic) {
    const publicRows = rows;
    const sorted =
      sortBy === "title"
        ? [...publicRows].sort((a, b) =>
            a.title.localeCompare(b.title, "zh-CN"),
          )
        : publicRows;
    const pageSize = 20;
    const slice = sorted;
    return (
      <>
        <section className="sheet pad">
          {mainSearch}
          {listFilters}
          <div className="pageRelationBar">
            <p>
              这里是公开讨论帖：抛出话题、交流看法、补充依据。需要别人认领补证的公开求助请登记到「求助广场」，找指定同事请用定向求助。
            </p>
            <div className="actions" style={{ marginTop: 0 }}>
              <button type="button" className="primary" onClick={ask}>
                发起讨论议题
              </button>
              <button
                type="button"
                onClick={() => openNeedForm({ visibility: "open" })}
              >
                登记公开求助
              </button>
            </div>
          </div>
        </section>
        <section className="sheet">
          <header>
            <h2>
              社区议题 <em>{topicTotal}</em>
            </h2>
            <select
              className="sort-select"
              aria-label="议题排序方式"
              title="切换排序方式"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as "recent" | "title")}
            >
              <option value="recent">按最新活跃排序</option>
              <option value="title">按标题排序</option>
            </select>
          </header>
          {loading && !rows.length ? (
            <SkeletonList rows={4} />
          ) : (
            slice.map(showTopic)
          )}
          {!loading && !publicRows.length && <Empty text="未找到可见议题" />}
          <Pagination
            total={topicTotal}
            page={topicPage}
            nextCursor={topicNextCursor}
            loading={loading}
            pageSize={pageSize}
            onPage={(n) => {
              changeTopicPage(n);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        </section>
      </>
    );
  }
  if (page === "topics" && topic)
    return (
      <>
        <div className="backRow">
          <button className="link back" onClick={() => navTo("topics")}>
            ← 全部议题
          </button>
          {knowledgeReturn() && (
            <button
              type="button"
              className="link back"
              data-testid="return-to-knowledge"
              onClick={() => returnToKnowledge()}
            >
              返回原查询
            </button>
          )}
        </div>
        <section className="sheet pad">
          <div className="line">
            <State v={topic.state} />
            {topic.visibility === "direct" && (
              <span className="chip">定向求助 · 仅参与者可见</span>
            )}
            <small>
              {spaceName(home, topic.product)} · {topic.release}　
              {topic.depts.join(" / ")}
            </small>
          </div>
          <h1>{topicName(topic.title)}</h1>
          {topic.mergedInto && (
            <div
              className="warn topicMergedBanner"
              data-testid="topic-merged-banner"
            >
              <span>
                本议题已与同类话题归并，完整讨论与关联经验请前往归并后的主题帖。
              </span>
              <button
                type="button"
                className="primary"
                onClick={() => navTo("topics", topic.mergedInto)}
              >
                前往归并后的议题 <ArrowRight size={14} />
              </button>
            </div>
          )}
          <button className="link" onClick={() => openTopicKnowledge(topic)}>
            查看关联经验 <ArrowRight size={15} />
          </button>
          {topic.blind && (
            <div className="warn">请根据原始材料提交独立初判。</div>
          )}
          {topic.warning && <div className="warn">已有反例，请优先核实。</div>}
          <div className="actions">
            <button className="primary" onClick={reply}>
              回复议题
            </button>
            <button onClick={addSource}>补充证据</button>
            {topic.visibility !== "direct" && (
              <button onClick={() => propose()}>提交主张</button>
            )}
            {topic.visibility !== "direct" &&
              (topic.owner === home.user.id ||
                home.user.review.includes(topic.product)) && (
                <button
                  onClick={() =>
                    form(
                      "管理议题",
                      "topic_state",
                      [
                        pick("state", "状态", [
                          ["open", "重开"],
                          ["resolved", "已解决"],
                          ["archived", "归档"],
                        ]),
                        pick(
                          "accepted",
                          "采纳回复",
                          topic.messages.map((m) => [
                            m.id,
                            m.body.slice(0, 30),
                          ]),
                          undefined,
                          true,
                        ),
                      ],
                      { topic: topic.id },
                    )
                  }
                >
                  管理议题
                </button>
              )}
          </div>
        </section>
        <div className="columns">
          <section className="sheet">
            <header>
              <h2>交流记录</h2>
              <small>{topic.functions.join(" / ")}</small>
            </header>
            {topic.messages.map((m) => {
              const ap = m.agentProfileId
                ? home.agentDirectory?.find((a) => a.id === m.agentProfileId)
                : undefined;
              const authorRole =
                home.directory.find((p) => p.id === m.owner)?.role || "";
              return (
                <article key={m.id}>
                  <div className="line">
                    <span
                      className={
                        "avatar " +
                        (ap ? "tone-" + ap.tone : avatarTone(authorRole))
                      }
                    >
                      {ap ? ap.avatar : who(m.owner).slice(-1)}
                    </span>
                    <b>
                      {ap ? `${ap.nickname}（${who(m.owner)}）` : who(m.owner)}
                    </b>
                    <small>
                      {m.agent || "本人"} · {date(m.at)}
                    </small>
                    <State v={m.kind} />
                  </div>
                  <p>{m.body}</p>
                  {topic.accepted === m.id && (
                    <small>已采纳 · 仍需正式复核</small>
                  )}
                  {m.hasAttachment && (
                    <button
                      onClick={() =>
                        doIt(async () =>
                          setView(await read("attachment", { id: m.id })),
                        )
                      }
                    >
                      查看文本附件
                    </button>
                  )}
                </article>
              );
            })}
            {!topic.messages.length && (
              <Empty text="当前权限范围内暂无可显示的讨论内容" />
            )}
          </section>
          <section className="sheet pad">
            <h2>原始材料</h2>
            {topic.evidence.map((e) => (
              <div className="ev" key={e.id}>
                <b>{sourceName(e)}</b>
                {!e.live && <span className="chip withdrawn">已撤回</span>}
                <p>{e.body}</p>
                <SourceDetails item={e} />
                {e.canWithdraw && (
                  <button
                    className="danger-action"
                    onClick={() =>
                      form("撤回来源", "withdraw_source", [reason], {
                        id: e.id,
                      })
                    }
                  >
                    撤回来源
                  </button>
                )}
              </div>
            ))}
            {!refs.length && <Empty text="等待补充证据" />}
          </section>
        </div>
      </>
    );
  return null;
}
