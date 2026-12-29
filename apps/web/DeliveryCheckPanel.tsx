import { useEffect, useRef, useState } from "react";
import type {
  DeliveryCheck,
  DeliveryCheckItem,
} from "../../packages/contracts/responses.ts";
import { parseClaimId } from "./client.ts";
import type { Desk } from "./main.tsx";

type ReportPair = { artifact: string; version: string };

const STATE_LABEL: Record<DeliveryCheckItem["state"], string> = {
  usable: "可继续使用",
  verify: "需核对",
  invalid: "已失效",
  unknown: "无法确认",
};
// 复用既有状态色：可用=成功色、需核对=提醒色、已失效=阻断色、无法确认=中性色。
const STATE_TONE: Record<DeliveryCheckItem["state"], string> = {
  usable: "usable",
  verify: "paused",
  invalid: "blocked",
  unknown: "unknown",
};

const pad2 = (n: number) => String(n).padStart(2, "0");
// 固定格式便于复制清单在交付说明中留痕，也与测试断言一致。
export function deliveryStamp(at: number) {
  const d = new Date(at);
  return (
    d.getFullYear() +
    "-" +
    pad2(d.getMonth() + 1) +
    "-" +
    pad2(d.getDate()) +
    " " +
    pad2(d.getHours()) +
    ":" +
    pad2(d.getMinutes()) +
    ":" +
    pad2(d.getSeconds())
  );
}
const lastKey = (uid: string, pair: ReportPair) =>
  "wb_delivery_check:" +
  uid +
  ":" +
  JSON.stringify([pair.artifact, pair.version]);
function readLast(uid: string, pair: ReportPair) {
  try {
    const raw = localStorage.getItem(lastKey(uid, pair));
    const at = raw ? Number(raw) : 0;
    return Number.isFinite(at) && at > 0 ? at : 0;
  } catch {
    return 0;
  }
}
function writeLast(uid: string, pair: ReportPair, at: number) {
  try {
    localStorage.setItem(lastKey(uid, pair), String(at));
  } catch {
    // 隐私模式或存储受限时仅本次会话可见，不影响检查结果。
  }
}
// 复制文本只用固定模板与授权内链接：不含正文、限制、任务标题、发放记录编号、纠错举证或任何令牌。
export function buildCheckList(result: DeliveryCheck) {
  const lines: string[] = ["交付前引用检查清单"];
  lines.push("检查时间：" + deliveryStamp(result.checkedAt));
  lines.push("报告编号：" + (result.report?.artifact ?? ""));
  lines.push("报告版本：" + (result.report?.version ?? ""));
  lines.push("覆盖范围：只覆盖当前可查的已登记引用");
  lines.push(
    "检查结论：" + (result.allUsable ? "全部可继续使用" : "未通过检查"),
  );
  if (result.truncated || result.items.some((x) => x.state === "unknown"))
    lines.push("提示：未全部核对，不能视为通过");
  for (const item of result.items)
    lines.push(
      "[" +
        STATE_LABEL[item.state] +
        "] " +
        item.claim +
        " — " +
        item.reason +
        "；下一步：" +
        item.next +
        "；" +
        item.link,
    );
  return lines.join("\n");
}

export function DeliveryCheckPanel({
  home,
  read,
  openClaim,
  copyText,
  onLocateCorrection,
}: {
  home: Desk["home"];
  read: Desk["read"];
  openClaim: Desk["openClaim"];
  copyText: Desk["copyText"];
  onLocateCorrection: (effectId: string) => void;
}) {
  const uid = home.user.id;
  const readRef = useRef(read);
  readRef.current = read;
  const catalogSeq = useRef(0);
  const checkSeq = useRef(0);
  const [catalog, setCatalog] = useState<DeliveryCheck | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [catalogLoading, setCatalogLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [manualMode, setManualMode] = useState(false);
  const [manualArtifact, setManualArtifact] = useState("");
  const [manualVersion, setManualVersion] = useState("");
  const [selected, setSelected] = useState<ReportPair | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState("");
  const [result, setResult] = useState<DeliveryCheck | null>(null);
  const [rechecking, setRechecking] = useState("");
  const [recheckError, setRecheckError] = useState<Record<string, string>>({});

  useEffect(() => {
    let alive = true;
    const turn = ++catalogSeq.current;
    setCatalogLoading(true);
    setCatalogError("");
    readRef
      .current("delivery_check", {})
      .then((res) => {
        if (!alive || turn !== catalogSeq.current) return;
        setCatalog(res);
        setCatalogLoading(false);
      })
      .catch((e: unknown) => {
        if (!alive || turn !== catalogSeq.current) return;
        setCatalog(null);
        setCatalogError(e instanceof Error ? e.message : "连接中断");
        setCatalogLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [reloadTick]);

  const manualPair: ReportPair | null =
    manualMode && manualArtifact.trim() && manualVersion.trim()
      ? { artifact: manualArtifact.trim(), version: manualVersion.trim() }
      : null;
  const current: ReportPair | null = manualMode ? manualPair : selected;
  const catalogEntry = current
    ? catalog?.reports.find(
        (r) => r.artifact === current.artifact && r.version === current.version,
      )
    : undefined;
  const shown =
    result &&
    result.report &&
    current &&
    result.report.artifact === current.artifact &&
    result.report.version === current.version
      ? result
      : null;
  const lastAt = current ? readLast(uid, current) : 0;

  const choose = (pair: ReportPair) => {
    checkSeq.current += 1;
    setSelected(pair);
    setResult(null);
    setCheckError("");
    setChecking(false);
    setRechecking("");
    setRecheckError({});
  };
  const runCheck = async (pair: ReportPair) => {
    const turn = ++checkSeq.current;
    setSelected(pair);
    setChecking(true);
    setCheckError("");
    setResult(null);
    setRechecking("");
    setRecheckError({});
    try {
      const res = await readRef.current("delivery_check", {
        artifact: pair.artifact,
        version: pair.version,
      });
      if (turn !== checkSeq.current) return;
      setResult(res);
      writeLast(uid, pair, res.checkedAt);
      setCatalog((prev) =>
        prev
          ? {
              ...prev,
              reports: prev.reports.map((r) =>
                r.artifact === pair.artifact && r.version === pair.version
                  ? {
                      ...r,
                      registered: res.registered,
                      needsAction: res.needsAction,
                    }
                  : r,
              ),
            }
          : prev,
      );
    } catch (e: unknown) {
      if (turn !== checkSeq.current) return;
      setResult(null);
      setCheckError(e instanceof Error ? e.message : "连接中断");
    } finally {
      if (turn === checkSeq.current) setChecking(false);
    }
  };
  const recheck = async (item: DeliveryCheckItem) => {
    if (!result?.report) return;
    const pair = result.report;
    const turn = checkSeq.current;
    setRechecking(item.issue);
    setRecheckError((prev) => {
      const next = { ...prev };
      delete next[item.issue];
      return next;
    });
    try {
      const res = await readRef.current("delivery_check", {
        artifact: pair.artifact,
        version: pair.version,
        issue: item.issue,
      });
      if (turn !== checkSeq.current) return;
      const updated = res.items[0];
      if (!updated) {
        setRecheckError((prev) => ({
          ...prev,
          [item.issue]: "未返回该条结果",
        }));
        return;
      }
      // 只替换被重查的那一条；整体是否通过仍以服务端整体检查结论为准。
      setResult((prev) =>
        prev && prev.report
          ? {
              ...prev,
              items: prev.items.map((x) =>
                x.issue === item.issue ? updated : x,
              ),
            }
          : prev,
      );
    } catch (e: unknown) {
      if (turn !== checkSeq.current) return;
      setRecheckError((prev) => ({
        ...prev,
        [item.issue]: e instanceof Error ? e.message : "连接中断",
      }));
    } finally {
      setRechecking((cur) => (cur === item.issue ? "" : cur));
    }
  };

  const counts = { usable: 0, verify: 0, invalid: 0, unknown: 0 };
  for (const item of result?.items ?? []) counts[item.state] += 1;
  const localNeeds = (result?.items ?? []).filter(
    (x) => x.state !== "usable",
  ).length;
  const registeredShown = shown
    ? shown.registered
    : catalogEntry
      ? catalogEntry.registered
      : undefined;
  const needsShown = shown
    ? shown.needsAction
    : catalogEntry
      ? catalogEntry.needsAction
      : undefined;

  return (
    <section className="sheet pad dcPanel" aria-label="按交付物检查">
      <h2>按交付物检查</h2>
      <p>
        只覆盖当前可查的已登记引用；只读检查，不修改报告、引用、纠错或通知。
      </p>
      {catalogLoading && <p role="status">正在读取已登记的报告版本…</p>}
      {catalogError && (
        <div className="warn" role="alert">
          <p>无法读取已登记的报告：{catalogError}</p>
          <button type="button" onClick={() => setReloadTick((n) => n + 1)}>
            重新读取报告
          </button>
        </div>
      )}
      {catalog && !catalogLoading && (
        <div className="dcReports" role="group" aria-label="已登记的报告版本">
          {catalog.reports.length === 0 ? (
            <p>尚未找到已登记的报告版本，可手动填写其他报告。</p>
          ) : (
            catalog.reports.map((r) => {
              const active =
                !manualMode &&
                selected?.artifact === r.artifact &&
                selected?.version === r.version;
              return (
                <button
                  key={JSON.stringify([r.artifact, r.version])}
                  type="button"
                  className={"dcReport" + (active ? " active" : "")}
                  aria-pressed={active}
                  data-report-artifact={r.artifact}
                  data-report-version={r.version}
                  onClick={() => {
                    setManualMode(false);
                    choose({ artifact: r.artifact, version: r.version });
                  }}
                >
                  <span>
                    编号：<bdi>{r.artifact}</bdi>
                  </span>
                  <span>
                    版本：<bdi>{r.version}</bdi>
                  </span>
                  <small>
                    已登记 {r.registered} · 需处理 {r.needsAction}
                  </small>
                </button>
              );
            })
          )}
          {catalog.truncated && (
            <p className="warn">
              只列出最近 50 组报告，其余请手动填写编号与版本。
            </p>
          )}
        </div>
      )}
      <div className="actions">
        <button
          type="button"
          aria-expanded={manualMode}
          onClick={() => {
            setManualMode((v) => !v);
            checkSeq.current += 1;
            setResult(null);
            setCheckError("");
            setChecking(false);
          }}
        >
          手动填写其他报告
        </button>
      </div>
      {manualMode && (
        <div className="dcManual">
          <label>
            报告编号
            <input
              name="artifact"
              aria-label="报告编号"
              maxLength={400}
              value={manualArtifact}
              onChange={(e) => {
                setManualArtifact(e.target.value);
                checkSeq.current += 1;
                setResult(null);
                setCheckError("");
              }}
            />
          </label>
          <label>
            版本
            <input
              name="version"
              aria-label="版本"
              maxLength={110}
              value={manualVersion}
              onChange={(e) => {
                setManualVersion(e.target.value);
                checkSeq.current += 1;
                setResult(null);
                setCheckError("");
              }}
            />
          </label>
        </div>
      )}
      {current && (
        <div className="dcTarget" data-testid="delivery-target">
          <p>
            报告编号：<bdi>{current.artifact}</bdi>
            <br />
            报告版本：<bdi>{current.version}</bdi>
          </p>
          <p data-testid="delivery-counts">
            已登记的关联数 {registeredShown ?? "—"} · 需处理数{" "}
            {needsShown ?? "—"}
          </p>
          <p>
            上次检查时间：
            {lastAt ? deliveryStamp(lastAt) : "尚未检查"}
          </p>
          <div className="actions">
            <button
              type="button"
              disabled={checking}
              onClick={() => runCheck(current)}
            >
              {checking ? "检查中…" : "检查"}
            </button>
          </div>
        </div>
      )}
      {manualMode && !manualPair && <p>请分别填写报告编号与版本后再检查。</p>}
      {checking && <p role="status">正在只读核对已登记引用的现时可用性…</p>}
      {checkError && (
        <div className="warn" role="alert" data-testid="delivery-error">
          <p>检查失败：{checkError}。未完成核对，不能视为通过。</p>
          <button
            type="button"
            disabled={checking || !current}
            onClick={() => current && runCheck(current)}
          >
            重新检查
          </button>
        </div>
      )}
      {result && !checking && (
        <div className="dcResult" data-testid="delivery-result">
          <p>本次检查时间：{deliveryStamp(result.checkedAt)}</p>
          <p data-testid="delivery-states">
            可继续使用 {counts.usable} · 需核对 {counts.verify} · 已失效{" "}
            {counts.invalid} · 无法确认 {counts.unknown}
          </p>
          <p
            className={result.allUsable ? "dcPass" : "warn"}
            data-testid="delivery-verdict"
          >
            {result.allUsable
              ? "全部可继续使用"
              : localNeeds > 0
                ? `有 ${localNeeds} 条需处理/核对，未通过检查`
                : "整体尚未确认通过，请重新检查"}
          </p>
          {(result.truncated || counts.unknown > 0) && (
            <p className="warn">未全部核对，不能视为通过</p>
          )}
          {result.truncated && (
            <p className="warn">
              本次只检查前 {result.items.length} 条，还有记录未核对。
            </p>
          )}
          <div className="actions">
            <button
              type="button"
              onClick={() => copyText(buildCheckList(result), "清单已复制")}
            >
              复制清单
            </button>
          </div>
          {result.items.length === 0 ? (
            <p data-testid="delivery-empty">
              没有查到可检查的已登记引用，或相关资料当前不可查看。
            </p>
          ) : (
            <div className="dcItems">
              {result.items.map((item) => (
                <article
                  key={item.issue}
                  className="dcItem"
                  data-check-issue={item.claim}
                  data-check-state={item.state}
                >
                  <div className="line">
                    <span className={"chip " + STATE_TONE[item.state]}>
                      {STATE_LABEL[item.state]}
                    </span>
                    <b>
                      {item.product} · {item.release}
                    </b>
                  </div>
                  <details>
                    <summary>完整版本编号</summary>
                    <code>{item.claim}</code>
                  </details>
                  <p>{item.reason}</p>
                  <small>下一步：{item.next}</small>
                  <div className="actions">
                    <button
                      type="button"
                      onClick={() => {
                        const parsed = parseClaimId(item.claim);
                        openClaim(parsed.series, parsed.rev);
                      }}
                    >
                      打开固化版
                    </button>
                    {item.correction && (
                      <button
                        type="button"
                        onClick={() => onLocateCorrection(item.correction!.id)}
                      >
                        进入已有纠错事项
                      </button>
                    )}
                    {item.correctionPending && (
                      <span className="dcOwner">
                        由{" "}
                        {item.correction?.ownerName ??
                          item.correctionOwnerName ??
                          "责任岗位"}{" "}
                        处理中
                      </span>
                    )}
                    {item.state === "unknown" && (
                      <button
                        type="button"
                        disabled={rechecking === item.issue}
                        onClick={() => recheck(item)}
                      >
                        {rechecking === item.issue ? "重查中…" : "重查"}
                      </button>
                    )}
                  </div>
                  {recheckError[item.issue] && (
                    <p className="warn" role="status">
                      重查失败：{recheckError[item.issue]}，该条仍为无法确认。
                    </p>
                  )}
                </article>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
