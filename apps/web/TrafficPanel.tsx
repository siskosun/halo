import { useState, useEffect, type FormEvent } from "react";
import type { Desk } from "./main.tsx";
import type { Responses } from "../../packages/contracts/responses.ts";
import {
  captions,
  levelNames,
  type Limits,
} from "../../packages/contracts/traffic.ts";

export function TrafficPanel({
  read,
  home,
  doWrite,
}: Pick<Desk, "read" | "home" | "doWrite">) {
  const [panel, set] = useState<Responses["traffic_status"]>();
  const [note, show] = useState("");
  const [busy, wait] = useState(false);
  const [who, pick] = useState("");
  const load = () => read("traffic_status").then(set);
  useEffect(() => {
    let live = true;
    read("traffic_status").then(
      (x) => {
        if (live) set(x);
      },
      () => {
        if (live) show("无法读取传播额度");
      },
    );
    return () => {
      live = false;
    };
  }, [home.user.id]);
  const act = (op: string) => (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (busy) return;
    const form = e.currentTarget,
      data = new FormData(form),
      reason = String(data.get("reason") || "");
    const params =
      op === "traffic_policy"
        ? {
            limits: Object.fromEntries(
              Object.keys(captions).map((k) => [k, Number(data.get(k))]),
            ),
          }
        : op === "traffic_decide"
          ? { employee: who, level: data.get("level") }
          : {};
    if (op === "traffic_decide" && params && "level" in params) {
      const lv = String(params.level || "");
      const label = (levelNames as Record<string, string>)[lv] || lv;
      if (
        !window.confirm(
          `确认对员工执行「${label}」？${
            lv === "disabled"
              ? "停用后其名下 Agent 将暂停写入、反例和风险上报，仅保留只读收尾，并联动断开远程客户端连接。"
              : ""
          }`,
        )
      )
        return;
    }
    wait(true);
    show("");
    doWrite(async (api) => {
      try {
        await api(op, { ...params, reason });
        form.reset();
        await load();
        show(
          op === "traffic_appeal"
            ? "申诉已提交"
            : "已保存，后续请求按新状态处理",
        );
      } finally {
        wait(false);
      }
    });
  };
  const reason = (
    <label>
      处理说明
      <input
        name="reason"
        minLength={2}
        required
        maxLength={240}
        placeholder="请勿填写敏感原值或原件正文"
      />
    </label>
  );
  const rows =
    panel?.team
      .filter((x) => x.uid !== home.user.id)
      .sort(
        (a, b) =>
          Number(!!b.appeal) - Number(!!a.appeal) ||
          Number(b.level !== "normal") - Number(a.level !== "normal"),
      ) || [];
  const row = rows.find((x) => x.uid === who);
  const me = panel?.self;
  const summary = (x: typeof me) =>
    x
      ? Object.entries(x.summary.byReason)
          .map(([k, v]) => k + " × " + v)
          .join("　")
      : "";
  return (
    <section className="sheet pad flowdesk">
      <h2>传播额度与申诉</h2>
      {note && <p role="status">{note}</p>}
      {panel && me && (
        <>
          <p>
            <strong>{levelNames[me.level]}</strong>　今天已受理 {me.sent}{" "}
            次（自动 {me.auto}/{panel.limits.daily}，普通提醒 {me.received}/
            {panel.limits.recipient}，紧急上报 {me.urgent}/
            {panel.limits.urgentDaily}）。
          </p>
          <small>
            额度按员工合并所有客户端，每日零点重置，超限请求不自动补发。紧急问题请用上方「报告风险」。
          </small>
          {me.summary.count > 0 && <p>合并摘要 · {summary(me)}</p>}
          {me.history[0] &&
            !summary(me).includes(me.history[0].reason) && (
              <p>最近处理 · {me.history[0].reason}</p>
            )}
          {me.appeal ? (
            <p>已提交申诉，等待管理员处理。</p>
          ) : (
            (me.level !== "normal" || me.summary.count > 0) && (
              <form onSubmit={act("traffic_appeal")}>
                {reason}
                <button disabled={busy}>提交申诉</button>
              </form>
            )
          )}
          {panel.admin && (
            <>
              <details>
                <summary>
                  员工复核与恢复 ·{" "}
                  {rows.filter((x) => x.appeal || x.level !== "normal").length}{" "}
                  人待处理
                </summary>
                <label>
                  选择员工
                  <select value={who} onChange={(e) => pick(e.target.value)}>
                    <option value="">选择需要核实的员工</option>
                    {rows.map((x) => (
                      <option key={x.uid} value={x.uid}>
                        {home.directory.find((z) => z.id === x.uid)?.name ||
                          x.uid}{" "}
                        · {levelNames[x.level]}
                        {x.appeal ? " · 有申诉" : ""}
                      </option>
                    ))}
                  </select>
                </label>
                {row && (
                  <form key={who + row.level} onSubmit={act("traffic_decide")}>
                    <p>
                      已受理 {row.sent} 次{summary(row) ? " · " + summary(row) : ""}
                    </p>
                    {row.review?.reason &&
                      !summary(row).includes(row.review.reason) && (
                        <p>限制原因 · {row.review.reason}</p>
                      )}
                    {row.appeal && <p>员工申诉 · {row.appeal.reason}</p>}
                    <label>
                      处理决定
                      <select name="level" defaultValue={row.level}>
                        {Object.entries(levelNames).map(([k, v]) => (
                          <option key={k} value={k}>
                            {k === "normal" ? "恢复正常" : v}
                          </option>
                        ))}
                      </select>
                    </label>
                    {reason}
                    <button disabled={busy}>保存处理决定</button>
                    <p>恢复不会清空已用额度。请让员工核实后再提交。</p>
                  </form>
                )}
              </details>
              <details>
                <summary>配置全员传播额度</summary>
                <form
                  onSubmit={act("traffic_policy")}
                  key={JSON.stringify(panel.limits)}
                >
                  <div className="flowlimits">
                    {(Object.keys(captions) as (keyof Limits)[]).map((k) => (
                      <label key={k}>
                        {captions[k]}
                        <input
                          type="number"
                          name={k}
                          min={1}
                          max={10000}
                          required
                          defaultValue={panel.limits[k]}
                        />
                      </label>
                    ))}
                  </div>
                  <p>
                    分级次数按最近十分钟超额或受限后继续发送的次数计算，需严格递增。
                  </p>
                  {reason}
                  <button disabled={busy}>更新额度</button>
                </form>
              </details>
            </>
          )}
        </>
      )}
    </section>
  );
}
