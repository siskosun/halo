import { useEffect, useState } from "react";
import { Empty, label, Pagination } from "./shared.tsx";
import type { Desk } from "./main.tsx";

export function InboxPage({
  home,
  page,
  inboxItem,
}: Pick<Desk, "home" | "page" | "inboxItem">) {
  const [kw, setKw] = useState("");
  const [listPage, setListPage] = useState(1);
  useEffect(() => {
    setListPage(1);
  }, [kw, home.notices.length]);
  if (page === "inbox") {
    const q = kw.trim().toLowerCase();
    const filtered = q
      ? home.notices.filter((n) =>
          [n.kind, label(n.kind), n.state, label(n.state), n.object]
            .join(" ")
            .toLowerCase()
            .includes(q),
        )
      : home.notices;
    const pageSize = 20;
    const slice = filtered.slice(
      (listPage - 1) * pageSize,
      listPage * pageSize,
    );
    return (
      <section className="sheet">
        <header>
          <h2>
            待办与通知 <em>{q ? filtered.length : (home.noticeTotal ?? filtered.length)}</em>
          </h2>
          <div className="line">
            <input
              type="search"
              className="inline-search"
              value={kw}
              onChange={(e) => setKw(e.target.value)}
              aria-label="筛选待办与通知"
              placeholder="筛选类型或编号…"
            />
            <small>仅展示当前有权查看的内容</small>
          </div>
        </header>
        {slice.map(inboxItem)}
        {!filtered.length && <Empty />}
        <Pagination
          total={filtered.length}
          page={listPage}
          pageSize={pageSize}
          onPage={(n) => {
            setListPage(n);
            window.scrollTo({ top: 0, behavior: "smooth" });
          }}
        />
      </section>
    );
  }
  return null;
}
