import { useState } from "react";
import type { Desk } from "./main.tsx";
import type { SuggestionList } from "../../packages/contracts/responses.ts";

const states: Record<string, string> = {
  open: "待处理",
  accepted: "已采纳",
  resolved: "已解决",
  archived: "已归档",
  rejected: "不采纳",
};
const areas: Record<string, string> = {
  search: "检索",
  questions: "求助",
  sharing: "分享",
  access: "接入",
  skill: "笔谈",
  other: "其他",
};
export function SuggestionPanel({
  read,
  doIt,
  doWrite,
}: Pick<Desk, "read" | "doIt" | "doWrite">) {
  const [list, setList] = useState<SuggestionList>();
  const [history, setHistory] = useState(false);
  const [page, setPage] = useState(0);
  async function load(all = history, index = 0) {
    const data = await read("search_suggestions", {
      history: all,
      offset: index * 10,
    });
    setList(data);
    setHistory(all);
    setPage(index);
  }
  return (
    <details
      className="sheet pad"
      onToggle={(e) => {
        if (e.currentTarget.open && !list) doIt(() => load());
      }}
    >
      <summary>
        <b>社区改进建议</b>
      </summary>
      <p>
        只收录实际使用障碍。同一问题保留不同方案，按受影响人数和最近反馈排序。普通建议长期未复现会自动归档。
      </p>
      <div className="row">
        <button onClick={() => doIt(() => load(!history))}>
          {history ? "仅看待处理和已采纳" : "包含历史记录"}
        </button>
        <button onClick={() => doIt(() => load(history, page))}>刷新</button>
      </div>
      {list && (
        <>
          <p role="status">
            共 {list.total} 条 · 服务 {list.serverVersion} · 笔谈{" "}
            {list.skillVersion}
          </p>
          {list.items.map((x) => (
            <details key={x.id} className="guideBox">
              <summary>
                {states[x.state]} · {areas[x.area]} · {x.count} 人 ·{" "}
                {x.reports[0]?.obstacle}
              </summary>
              {x.probe && (
                <p>
                  自动检查 {x.tool} ·{" "}
                  {x.probe === "missing_tool"
                    ? "工具是否已提供"
                    : "查询是否免任务"}{" "}
                  · {x.checked}
                </p>
              )}
              {x.reason && <p>处理说明　{x.reason}</p>}
              {x.reports.map((r, i) => (
                <section key={i}>
                  <p>
                    {new Date(r.at).toLocaleDateString()} · 版本 {r.build}
                  </p>
                  <b>{r.goal}</b>
                  <p>{r.obstacle}</p>
                  <p>复现　{r.reproduce}</p>
                  <p>验收　{r.acceptance}</p>
                  {r.proposal && <p>备选方案　{r.proposal}</p>}
                </section>
              ))}
              <div className="row">
                {Object.entries(states)
                  .filter(([k]) => k !== x.state)
                  .map(([k, label]) => (
                    <button
                      key={k}
                      onClick={() => {
                        const reason = window.prompt("请填写处理原因");
                        if (reason?.trim())
                          doWrite(async (api) => {
                            await api("manage_suggestion", {
                              id: x.id,
                              decision: k,
                              reason,
                            });
                            await load(history, 0);
                          });
                      }}
                    >
                      {k === "open" ? "重新打开" : label}
                    </button>
                  ))}
              </div>
            </details>
          ))}
          <div className="row">
            {page > 0 && (
              <button onClick={() => doIt(() => load(history, page - 1))}>
                上一页
              </button>
            )}
            {(page + 1) * 10 < list.total && (
              <button onClick={() => doIt(() => load(history, page + 1))}>
                下一页
              </button>
            )}
          </div>
        </>
      )}
    </details>
  );
}
