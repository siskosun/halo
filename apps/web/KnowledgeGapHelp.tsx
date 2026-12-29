import { useEffect, useRef, useState } from "react";
import type { PrecheckItem } from "./forms.tsx";
import type { Filters, WebRead } from "./client.ts";
import {
  loadOpenRelated,
  openRelatedKey,
  type OpenRelatedScope,
} from "./similarOpen.ts";

type GapTask = { product: string; release: string };

// 经验库搜索已提交且确无可用结论时的下一步：只读查看同范围未结讨论/求助，
// 或由本人显式选择可见范围后进入可编辑的求助表单；这里不发起任何写入或通知。
export function KnowledgeGapHelp({
  knowledgeSource,
  t,
  filters,
  committedQuery,
  read,
  openGapItem,
  openNeedForm,
}: {
  knowledgeSource: "task" | "commons";
  t?: GapTask;
  filters: Filters;
  committedQuery: string;
  read: WebRead;
  openGapItem: (item: PrecheckItem) => void;
  openNeedForm: (opts?: {
    visibility?: "open" | "direct";
    taskId?: string;
    prefill?: { brief?: string };
  }) => void;
}) {
  const query = committedQuery.trim();
  const scope: OpenRelatedScope =
    knowledgeSource === "commons"
      ? {
          spaceKind: "commons",
          publicOnly: true,
          ...(filters.products?.[0] ? { product: filters.products[0] } : {}),
        }
      : {
          product: t?.product || "",
          release: t?.release || "",
          publicOnly: true,
        };
  const scopeKey = openRelatedKey(scope, query);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const tokenRef = useRef(0);
  const [lookOpen, setLookOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [items, setItems] = useState<PrecheckItem[] | null>(null);
  const [askOpen, setAskOpen] = useState(false);

  useEffect(() => {
    // 换搜索词、任务或来源后，旧范围的相关讨论与错误立即失效。
    tokenRef.current += 1;
    setLookOpen(false);
    setLoading(false);
    setError("");
    setItems(null);
    setAskOpen(false);
  }, [scopeKey]);

  const findRelated = async () => {
    const keyAtStart = scopeKey;
    const token = ++tokenRef.current;
    setLookOpen(true);
    setLoading(true);
    setError("");
    try {
      const rows = await loadOpenRelated(read, query, scope, 3);
      if (token !== tokenRef.current || keyAtStart !== scopeKeyRef.current)
        return;
      setItems(rows);
    } catch (e) {
      if (token !== tokenRef.current || keyAtStart !== scopeKeyRef.current)
        return;
      setError(e instanceof Error ? e.message : "连接中断");
    } finally {
      if (token === tokenRef.current && keyAtStart === scopeKeyRef.current)
        setLoading(false);
    }
  };

  return (
    <section
      className="sheet pad knowledgeGapHelp"
      aria-label="没找到可用结论时的下一步"
      data-testid="knowledge-gap-help"
    >
      <header>
        <h2>没找到可用结论时的下一步</h2>
        <p className="mutedHint">
          以下只查看当前可见范围，不会自动建单或通知他人。
        </p>
      </header>
      <div className="actions gapHelpActions">
        <button
          type="button"
          data-testid="gap-look-who"
          aria-busy={loading}
          disabled={loading && lookOpen}
          onClick={() => void findRelated()}
        >
          {loading && lookOpen ? "正在查看…" : "看看谁也在问"}
        </button>
        <button
          type="button"
          data-testid="gap-ask-help"
          aria-expanded={askOpen}
          onClick={() => setAskOpen((v) => !v)}
        >
          发起求助
        </button>
      </div>
      {askOpen && (
        <div
          className="gapAskOptions"
          role="group"
          aria-label="求助可见范围"
          data-testid="gap-ask-options"
        >
          <p className="mutedHint">
            请本人选择求助的可见范围；表单只会带入已提交的搜索词，仍可修改，也不会自动提交。
          </p>
          <div className="gapAskOption">
            <button
              type="button"
              data-testid="gap-ask-open"
              onClick={() =>
                openNeedForm({
                  visibility: "open",
                  prefill: { brief: committedQuery },
                })
              }
            >
              公开求助
            </button>
            <small>
              生成公开求助单，展示在「求助广场」，同范围同事可查看与认领补证。
            </small>
          </div>
          <div className="gapAskOption">
            <button
              type="button"
              data-testid="gap-ask-direct"
              onClick={() =>
                openNeedForm({
                  visibility: "direct",
                  prefill: { brief: committedQuery },
                })
              }
            >
              指定同事
            </button>
            <small>
              定向邀请只发给指定 1～3
              位同事（飞书姓名或名片昵称），不进求助广场，也不转为公开。
            </small>
          </div>
        </div>
      )}
      {lookOpen && (
        <div
          className="gapRelated"
          role="region"
          aria-label="当前可见范围内的相关未结讨论与求助"
          data-testid="gap-related"
        >
          {loading ? (
            <p role="status" className="mutedHint">
              正在查看当前可见范围内的未结讨论与求助…
            </p>
          ) : error ? (
            <div className="warn" role="alert" data-testid="gap-related-error">
              查看相关讨论失败：{error}{" "}
              <button type="button" onClick={() => void findRelated()}>
                重试
              </button>
            </div>
          ) : items && items.length > 0 ? (
            <ul className="gapRelatedList">
              {items.map((it) => (
                <li
                  key={it.kind + ":" + it.id}
                  data-testid="gap-related-item"
                  data-gap-kind={it.kind}
                >
                  <span className="chip">
                    {it.kind === "need" ? "求助" : "议题"}
                  </span>
                  <span className="gapRelatedTitle">{it.title}</span>
                  <button type="button" onClick={() => openGapItem(it)}>
                    {it.kind === "need" ? "查看求助" : "参与讨论"}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            <p role="status" className="mutedHint">
              当前可见范围内没有相关的未结讨论或求助。
            </p>
          )}
        </div>
      )}
    </section>
  );
}
