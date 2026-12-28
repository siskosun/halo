import { useEffect, useEffectEvent, useState } from "react";
import { Empty, Pagination } from "./shared.tsx";
import type { Desk } from "./main.tsx";
import type { Responses } from "../../packages/contracts/responses.ts";

type Result = Responses["inbox_page"];
type Boundary = { ceiling?: number; before?: NonNullable<Result["next"]> };
type Props = Pick<Desk, "home" | "page" | "inboxItem" | "read" | "session">;

export function InboxPage(props: Props) {
  if (
    props.page !== "inbox" ||
    props.home.user.id !== props.session.identity?.uid
  )
    return null;
  return <History key={props.home.user.id} {...props} />;
}

function History({ home, read, inboxItem }: Props) {
  const [kw, setKw] = useState("");
  const [history, setHistory] = useState<Boundary[]>([{}]);
  const [source, setSource] = useState(home);
  if (source !== home) {
    setSource(home);
    setHistory([{}]);
  }
  const [result, setResult] = useState<Result>();
  const [failed, setFailed] = useState(false);
  const fetchPage = useEffectEvent((query: string, boundary?: Boundary) =>
    read("inbox_page", { query, ...boundary }),
  );
  useEffect(() => {
    let active = true;
    setResult(undefined);
    setFailed(false);
    const timer = setTimeout(
      () => {
        fetchPage(kw, history.at(-1))
          .then((data) => {
            if (!active) return;
            if (!data.items.length && history.length > 1) setHistory([{}]);
            else setResult(data);
          })
          .catch(() => {
            if (active) setFailed(true);
          });
      },
      kw && history.length === 1 ? 180 : 0,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [kw, history, home]);
  return (
    <section className="sheet">
      <header>
        <h2>
          待办与通知{" "}
          {result && (
            <em>
              待处理 {result.pending} · 全部 {result.total}
            </em>
          )}
        </h2>
        <div className="line">
          <input
            type="search"
            className="inline-search"
            value={kw}
            maxLength={120}
            onChange={(e) => {
              setKw(e.target.value);
              setHistory([{}]);
            }}
            aria-label="筛选待办与通知"
            placeholder="筛选类型、状态或编号…"
          />
          <small>仅展示有权查看的内容，刷新后查看新通知</small>
        </div>
      </header>
      {failed ? (
        <button onClick={() => setHistory([...history])}>
          加载失败，点击重试
        </button>
      ) : !result ? (
        <p role="status">加载中…</p>
      ) : (
        <>
          {kw.trim() && <small>匹配 {result.matched} 条</small>}
          {result.items.map(inboxItem)}
          {!result.items.length && <Empty />}
          <Pagination
            total={result.matched}
            page={history.length}
            nextCursor={result.next?.id ?? null}
            onPage={(n) => {
              if (n < history.length) setHistory(history.slice(0, -1));
              else if (result.next)
                setHistory([
                  { ceiling: result.ceiling },
                  ...history.slice(1),
                  { ceiling: result.ceiling, before: result.next },
                ]);
              window.scrollTo({ top: 0, behavior: "smooth" });
            }}
          />
        </>
      )}
    </section>
  );
}
