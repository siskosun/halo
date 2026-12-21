import { defaultSpaceName, sourceName, SourceDetails } from "./presentation.tsx";
import { useState, useEffect, useRef } from "react";
import { X } from "lucide-react";
import type {
  Evidence,
  HistoryData,
  Responses,
} from "../../packages/contracts/responses.ts";
import { date, label } from "./shared.tsx";
import { ImpactGraphCanvas } from "./ImpactGraphCanvas.tsx";
type Grant = {
  WB_URL: string;
  WB_TOKEN: string;
  created: number;
  expires: number;
};
export type Detail =
  | Grant
  | Evidence
  | HistoryData
  | Responses["patrol_health"]
  | Responses["impact_graph"]
  | { name: string; content: string; manualCopy?: boolean }
  | { 产品: string; [k: string]: string | number | string[] };
const patrolKindNames: Record<string, string> = {
  broken_source: "断源",
  stale_reference: "失效依赖",
  orphan_dependency: "孤立依赖",
  cycle: "依赖环路",
  stale_alias: "失效别名",
  expired_active: "已过期现行版",
  same_source_duplicate: "同源重复",
  validity_overlap: "有效期交叉",
};
function Copy({ text }: { text: string }) {
  const [msg, set] = useState("复制");
  return (
    <button
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          set("已复制");
        } catch {
          set("请手动复制");
        }
      }}
    >
      {msg}
    </button>
  );
}
function Credentials({ value: x }: { value: Grant }) {
  const local =
    "WB_URL=" + x.WB_URL + "\nWB_TOKEN=<从密钥管理器读取>\nnpm run mcp";
  const http =
    "POST " +
    x.WB_URL +
    "/api/search_knowledge\nAuthorization: Bearer <任务令牌>\nContent-Type: application/json";
  return (
    <>
      <h2>连接你的 Agent</h2>
      <p>
        有效至 {date(x.expires)}，令牌仅在此显示 90 秒。关闭后请撤销并重新生成。
      </p>
      <div className="line">
        <code>{x.WB_TOKEN}</code>
        <Copy text={x.WB_TOKEN} />
      </div>
      <h3>本机 stdio 环境变量与启动命令</h3>
      <code>{local}</code>
      <Copy text={local} />
      <h3>受限 HTTP 接口</h3>
      <code>{http}</code>
      <Copy text={http} />
      <p>远程 MCP 使用公司 OAuth，不能使用此令牌。</p>
    </>
  );
}
function Versions({ data }: { data: HistoryData }) {
  const versions = [...data.versions].sort((a, b) => a.version - b.version);
  return (
    <>
      <h2>版本变更</h2>
      {versions.map((x, i) => (
        <article key={x.id}>
          <h3>
            第 {x.version} 版 · {label(x.state)}
          </h3>
          {(
            [
              "body",
              "limits",
              "verify",
              "trigger",
              "counter",
              "exceptions",
            ] as const
          ).map((k, j) => {
            const prior = versions[i - 1]?.[k];
            if (prior === x[k]) return null;
            return (
              <p key={k}>
                <b>
                  {
                    [
                      "主张",
                      "适用范围",
                      "核实方法",
                      "复查条件",
                      "反例",
                      "例外",
                    ][j]
                  }
                </b>
                {prior && <del>{prior}</del>}
                <ins>{x[k] || "已移除"}</ins>
              </p>
            );
          })}
        </article>
      ))}
      <h3>签认记录</h3>
      {data.actions.map((a) => (
        <p key={a.id}>
          {date(a.at)}　{a.reason}
        </p>
      ))}
    </>
  );
}
function PatrolView({ data }: { data: Responses["patrol_health"] }) {
  return (
    <>
      <h2>
        {defaultSpaceName(data.product)} · 只读健康巡检
      </h2>
      <div className="metrics">
        <div>
          <small>已扫描主张</small>
          <b>{data.scannedClaims}</b>
        </div>
        <div>
          <small>合并告警组</small>
          <b>{data.mergedAlerts.length}</b>
        </div>
        <div>
          <small>发现总数</small>
          <b>{data.findingsCount}</b>
        </div>
        <div>
          <small>扫描状态</small>
          <b>{data.complete ? "完整" : "已截断待续"}</b>
        </div>
      </div>
      {data.suppressedReason && <div className="warn">{data.suppressedReason}</div>}
      {data.mergedAlerts.length === 0 && (
        <p>当前扫描范围内未发现断源、环路、失效别名或有效期交叉问题。</p>
      )}
      {data.mergedAlerts.map((a) => (
        <article key={a.rootCause + a.version}>
          <div className="line">
            {a.kinds.map((k) => (
              <span key={k} className="chip paused">
                {patrolKindNames[k] || k}
              </span>
            ))}
            <small>
              版本 {a.version} · 影响{" "}
              {a.impactedClaims.length} 条主张
            </small>
          </div>
          <details className="technicalDetails">
            <summary>根因与关联经验编号</summary>
            <code>{a.rootCause}</code>
            {a.findings.map((f, i) => <p key={i}>{f.claimId}</p>)}
          </details>
          {a.findings.map((f, i) => (
            <p key={i}>
              {f.detail}
            </p>
          ))}
        </article>
      ))}
    </>
  );
}
function ImpactGraphView({
  data,
  onOpenClaim,
}: {
  data: Responses["impact_graph"];
  onOpenClaim?: (series: string, rev?: number) => void;
}) {
  return <ImpactGraphCanvas data={data} onOpenClaim={onOpenClaim} />;
}
export function Details({
  value,
  close,
  onOpenClaim,
}: {
  value: Detail;
  close: () => void;
  onOpenClaim?: (series: string, rev?: number) => void;
}) {
  const box = useRef<HTMLElement>(null);
  const prevFocus = useRef<HTMLElement | null>(null);
  useEffect(() => {
    prevFocus.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    return () => {
      prevFocus.current?.focus?.();
    };
  }, []);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    if (window.matchMedia("(min-width: 1200px)").matches) {
      el.scrollTop = 0;
      el.focus({ preventScroll: true });
    } else {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [value]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return;
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      if (e.key === "Tab" && box.current) {
        const focusables = Array.from(
          box.current.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (!focusables.length) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (e.shiftKey && (document.activeElement === first || document.activeElement === box.current)) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <>
      <button
        type="button"
        className="details-backdrop"
        aria-label="关闭详细记录"
        title="关闭详细记录"
        onClick={close}
      />
      <section
        ref={box}
        tabIndex={-1}
        className={
          "sheet pad details" +
          ("adoptionImpacted" in value ? " details-wide" : "")
        }
        role="dialog"
        aria-modal="true"
        aria-label="详细记录"
      >
        <header>
          <h3>详细记录</h3>
          <button type="button" title="关闭详细记录" onClick={close}>
            <X size={15} />
            关闭记录
          </button>
        </header>
        {"产品" in value ? (
          <div className="metrics">
            {Object.entries(value).map(([k, v]) => (
              <div key={k}>
                <small>{k}</small>
                <b>{Array.isArray(v) ? v.length : v}</b>
              </div>
            ))}
          </div>
        ) : "mergedAlerts" in value ? (
          <PatrolView data={value} />
        ) : "adoptionImpacted" in value ? (
          <ImpactGraphView
            data={value}
            onOpenClaim={
              onOpenClaim
                ? (series, rev) => {
                    close();
                    onOpenClaim(series, rev);
                  }
                : undefined
            }
          />
        ) : "WB_TOKEN" in value ? (
          <Credentials value={value} />
        ) : "versions" in value ? (
          <Versions data={value} />
        ) : "content" in value ? (
          <>
            <h2>{value.name}</h2>
            {value.manualCopy ? (
              <textarea
                aria-label="手动复制内容"
                readOnly
                rows={8}
                value={value.content}
                onFocus={(event) => event.target.select()}
              />
            ) : (
              <p>{value.content}</p>
            )}
          </>
        ) : (
          <>
            <h2>{sourceName(value)}</h2>
            <small>{value.live ? "来源有效" : "已撤回"}</small>
            <blockquote>{value.body}</blockquote>
            <SourceDetails item={value} />
          </>
        )}
      </section>
    </>
  );
}
