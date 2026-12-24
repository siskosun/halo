import { useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  GitBranch,
  List,
  ShieldAlert,
} from "lucide-react";
import type {
  ImpactGraphNodeDetail,
  Responses,
} from "../../packages/contracts/responses.ts";
import { defaultSpaceName, sourceName, topicName } from "./presentation.tsx";
import { label } from "./shared.tsx";

type ImpactGraphData = Responses["impact_graph"];
type FlowEdge = ImpactGraphData["edges"][number];

type Props = {
  data: ImpactGraphData;
  onOpenClaim?: (series: string, rev?: number) => void;
};

const relationMeta: Record<
  string,
  {
    name: string;
    color: string;
    labelVar: string;
    dash?: string;
    adoption: boolean;
  }
> = {
  evidence: {
    name: "原始依据",
    color: "#10B981",
    labelVar: "var(--edge-label-evidence, #0F766E)",
    adoption: true,
  },
  depends: {
    name: "明确依赖",
    color: "#523EE8",
    labelVar: "var(--edge-label-depends, #4338CA)",
    adoption: true,
  },
  issue: {
    name: "发放引用",
    color: "#F59E0B",
    labelVar: "var(--edge-label-issue, #92400E)",
    dash: "5 4",
    adoption: true,
  },
  rebut: {
    name: "反例反驳",
    color: "#DC2626",
    labelVar: "var(--edge-label-rebut, #B91C1C)",
    dash: "4 3",
    adoption: false,
  },
  mention: {
    name: "普通提及",
    color: "#94A3B8",
    labelVar: "var(--edge-label-mention, #475569)",
    dash: "2 4",
    adoption: false,
  },
};

const stateText: Record<string, string> = {
  active: "现行有效",
  paused: "已暂停",
  withdrawn: "已撤回",
  superseded: "已替代",
  deprecated: "已废弃",
  redacted: "已擦除",
  pending: "待复核",
  live: "来源有效",
  success: "验证有效",
  failed: "失败",
  counter: "反例",
  unknown: "待反馈",
  unused: "未使用",
  na: "不适用",
};

function clipText(s: string, maxChars: number): string {
  if (s.length <= maxChars) return s;
  return s.slice(0, maxChars - 1) + "…";
}

function inferNodeMeta(
  id: string,
  details?: Record<string, ImpactGraphNodeDetail>,
): ImpactGraphNodeDetail {
  const node = details?.[id];
  if (node) {
    if (node.kind === "evidence") {
      const [source, revision] = node.label.split(" · v");
      return { ...node, label: sourceName({source, revision, locator: node.sublabel}), sublabel: "原始依据" };
    }
    const scope = (text: string) => node.product && text.startsWith(node.product + " · ")
      ? defaultSpaceName(node.product) + text.slice(node.product.length)
      : text;
    return {...node, label: scope(topicName(node.label)), sublabel: scope(node.sublabel || "")};
  }
  if (id.startsWith("E-")) {
    return { id, kind: "evidence", label: "原始依据", sublabel: "" };
  }
  if (id.startsWith("IS-") || id.startsWith("I-")) {
    return { id, kind: "issue", label: "发放记录", sublabel: "" };
  }
  return { id, kind: "claim", label: "经验主张", sublabel: "" };
}

export function ImpactGraphCanvas({ data, onOpenClaim }: Props) {
  const [viewMode, setViewMode] = useState<"graph" | "list">("graph");
  const [onlyAdoption, setOnlyAdoption] = useState(false);
  const [pickedId, setPickedId] = useState<string>(data.root);
  const [hoveredId, setHoveredId] = useState<string>("");

  const adoptionSet = useMemo(
    () => new Set(data.adoptionImpacted),
    [data.adoptionImpacted],
  );

  const rawFlowEdges: FlowEdge[] = useMemo(() => {
    if ("flowEdges" in data && Array.isArray(data.flowEdges)) {
      return data.flowEdges;
    }
    return data.edges;
  }, [data]);

  // Detect genuine directed dependency cycles on normalized one-way flow edges
  // (avoids false positives from `both`-direction upstream/downstream roundtrips).
  const trueCycleCount = useMemo(() => {
    const adj = new Map<string, string[]>();
    for (const e of rawFlowEdges) {
      if (!adj.has(e.from)) adj.set(e.from, []);
      adj.get(e.from)!.push(e.to);
    }
    const color = new Map<string, 0 | 1 | 2>();
    let backEdges = 0;
    const dfs = (u: string) => {
      color.set(u, 1);
      for (const v of adj.get(u) ?? []) {
        const c = color.get(v) ?? 0;
        if (c === 1) backEdges++;
        else if (c === 0) dfs(v);
      }
      color.set(u, 2);
    };
    for (const id of data.nodes) {
      if ((color.get(id) ?? 0) === 0) dfs(id);
    }
    return backEdges;
  }, [data.nodes, rawFlowEdges]);

  const activeEdges = useMemo(() => {
    if (!onlyAdoption) return rawFlowEdges;
    return rawFlowEdges.filter((e) => relationMeta[e.relation]?.adoption);
  }, [rawFlowEdges, onlyAdoption]);

  const activeNodes = useMemo(() => {
    if (!onlyAdoption) return data.nodes;
    const keep = new Set<string>([data.root]);
    for (const id of data.adoptionImpacted) keep.add(id);
    for (const e of activeEdges) {
      keep.add(e.from);
      keep.add(e.to);
    }
    return data.nodes.filter((id) => keep.has(id));
  }, [data.nodes, data.root, data.adoptionImpacted, activeEdges, onlyAdoption]);

  // Layered DAG layout anchored at root (layer = 0): upstream negative, downstream positive
  const layout = useMemo(() => {
    const layers = new Map<string, number>();
    layers.set(data.root, 0);

    const outMap = new Map<string, string[]>();
    const inMap = new Map<string, string[]>();
    for (const e of activeEdges) {
      if (!outMap.has(e.from)) outMap.set(e.from, []);
      outMap.get(e.from)!.push(e.to);
      if (!inMap.has(e.to)) inMap.set(e.to, []);
      inMap.get(e.to)!.push(e.from);
    }

    // Forward BFS from root (downstream)
    const fQueue: string[] = [data.root];
    const fSeen = new Set<string>([data.root]);
    while (fQueue.length) {
      const cur = fQueue.shift()!;
      const curL = layers.get(cur) ?? 0;
      for (const nxt of outMap.get(cur) ?? []) {
        if (fSeen.has(nxt)) continue;
        fSeen.add(nxt);
        layers.set(nxt, curL + 1);
        fQueue.push(nxt);
      }
    }

    // Backward BFS from root (upstream)
    const bQueue: string[] = [data.root];
    const bSeen = new Set<string>([data.root]);
    while (bQueue.length) {
      const cur = bQueue.shift()!;
      const curL = layers.get(cur) ?? 0;
      for (const prev of inMap.get(cur) ?? []) {
        if (bSeen.has(prev) || layers.has(prev)) continue;
        bSeen.add(prev);
        layers.set(prev, curL - 1);
        bQueue.push(prev);
      }
    }

    // Fallback for any disconnected or indirect visible nodes
    for (let pass = 0; pass < 3; pass++) {
      for (const e of activeEdges) {
        if (layers.has(e.from) && !layers.has(e.to)) {
          layers.set(e.to, layers.get(e.from)! + 1);
        } else if (layers.has(e.to) && !layers.has(e.from)) {
          layers.set(e.from, layers.get(e.to)! - 1);
        }
      }
    }
    for (const id of activeNodes) {
      if (!layers.has(id)) {
        const meta = inferNodeMeta(id, data.nodeDetails);
        layers.set(
          id,
          meta.kind === "evidence" ? -1 : meta.kind === "issue" ? 1 : 0,
        );
      }
    }

    const colBuckets = new Map<number, string[]>();
    for (const id of activeNodes) {
      const l = layers.get(id) ?? 0;
      if (!colBuckets.has(l)) colBuckets.set(l, []);
      colBuckets.get(l)!.push(id);
    }

    const sortedCols = [...colBuckets.keys()].sort((a, b) => a - b);
    const nodeW = 166;
    const nodeH = 58;
    const colGap = 72;
    const rowGap = 20;
    const padX = 22;
    const padY = 44;

    const maxRows = Math.max(
      1,
      ...sortedCols.map((c) => colBuckets.get(c)!.length),
    );
    const svgW = Math.max(
      460,
      padX * 2 + sortedCols.length * nodeW + Math.max(0, sortedCols.length - 1) * colGap,
    );
    const svgH = Math.max(
      180,
      padY + 22 + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap,
    );

    const pos = new Map<string, { x: number; y: number; col: number }>();
    const colHeaders: { x: number; text: string }[] = [];

    sortedCols.forEach((colKey, ci) => {
      const items = colBuckets.get(colKey)!;
      items.sort((a, b) => {
        if (a === data.root) return -1;
        if (b === data.root) return 1;
        const impDiff = Number(adoptionSet.has(b)) - Number(adoptionSet.has(a));
        if (impDiff !== 0) return impDiff;
        return a.localeCompare(b);
      });
      const colX = padX + ci * (nodeW + colGap);
      const totalH = items.length * nodeH + Math.max(0, items.length - 1) * rowGap;
      const startY = padY + (svgH - padY - 22 - totalH) / 2;
      colHeaders.push({
        x: colX + nodeW / 2,
        text:
          colKey < 0
            ? `上游依据/前提 (L${colKey})`
            : colKey === 0
              ? "当前焦点节点"
              : `下游影响/引用 (+${colKey})`,
      });
      items.forEach((id, ri) => {
        pos.set(id, {
          x: colX,
          y: startY + ri * (nodeH + rowGap),
          col: colKey,
        });
      });
    });

    return { pos, colHeaders, svgW, svgH, nodeW, nodeH };
  }, [activeNodes, activeEdges, data.root, data.nodeDetails, adoptionSet]);

  const pickedMeta = inferNodeMeta(
    activeNodes.includes(pickedId) ? pickedId : data.root,
    data.nodeDetails,
  );
  const pickedIsImpacted = adoptionSet.has(pickedMeta.id);

  return (
    <div className="igraphWrap" data-testid="impact-graph-view">
      <div className="igraphHead">
        <div>
          <h2>血缘与影响链图谱</h2>
          <small>
            仅展示当前权限可见的证据来源、上下游依赖与发放记录（不含未授权正文）
          </small>
        </div>
        <div className="line">
          <button
            type="button"
            className={onlyAdoption ? "starBtn active" : "starBtn"}
            aria-pressed={onlyAdoption}
            onClick={() => setOnlyAdoption((v) => !v)}
          >
            <ShieldAlert size={13} />
            {onlyAdoption ? "仅看明确依赖链" : "全部关联边"}
          </button>
          <button
            type="button"
            className="starBtn"
            onClick={() =>
              setViewMode((m) => (m === "graph" ? "list" : "graph"))
            }
          >
            {viewMode === "graph" ? <List size={13} /> : <GitBranch size={13} />}
            {viewMode === "graph" ? "明细列表" : "图谱视图"}
          </button>
        </div>
      </div>

      <div className="metrics">
        <div>
          <small>可见节点</small>
          <b>{data.visitedCount}</b>
        </div>
        <div>
          <small>明确依赖受影响</small>
          <b>{data.adoptionImpacted.length}</b>
        </div>
        <div>
          <small>检测到环路</small>
          <b>{trueCycleCount}</b>
        </div>
        <div>
          <small>遍历状态</small>
          <b>{data.truncated ? "已达上限待续" : "完整"}</b>
        </div>
      </div>

      {trueCycleCount > 0 && (
        <div className="warn">
          <AlertTriangle size={14} /> 检测到 {trueCycleCount} 条循环依赖边，请由领域复核人排查上游关系。
        </div>
      )}

      {viewMode === "graph" ? (
        <div className="igraphCanvasCard">
          {activeNodes.length <= 1 && activeEdges.length === 0 ? (
            <div className="igraphEmpty">
              当前节点在可见权限范围内暂无上下游依据、依赖或发放记录。
            </div>
          ) : (
            <div className="igraphScroll">
              <svg
                viewBox={`0 0 ${layout.svgW} ${layout.svgH}`}
                width={layout.svgW}
                height={layout.svgH}
                className="igraphSvg"
                role="img"
                aria-label={`上下游血缘影响图`}
              >
                <defs>
                  {Object.entries(relationMeta).map(([rel, cfg]) => (
                    <marker
                      key={rel}
                      id={`ig-arrow-${rel}`}
                      viewBox="0 0 10 10"
                      refX="8.5"
                      refY="5"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto-start-reverse"
                    >
                      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill={cfg.color} />
                    </marker>
                  ))}
                </defs>

                {/* Column layer headers */}
                {layout.colHeaders.map((h, i) => (
                  <text
                    key={i}
                    x={h.x}
                    y={22}
                    textAnchor="middle"
                    className="igraphColTitle"
                  >
                    {h.text}
                  </text>
                ))}

                {/* Directed flow edges */}
                {activeEdges.map((e, idx) => {
                  const a = layout.pos.get(e.from);
                  const b = layout.pos.get(e.to);
                  if (!a || !b) return null;
                  const cfg = relationMeta[e.relation] || relationMeta.mention;
                  const sameCol = a.col === b.col;
                  const forward = a.col < b.col;
                  const x1 = forward ? a.x + layout.nodeW : a.x;
                  const y1 = a.y + layout.nodeH / 2;
                  const x2 = forward ? b.x : b.x + layout.nodeW;
                  const y2 = b.y + layout.nodeH / 2;

                  let d: string;
                  let lx: number;
                  let ly: number;
                  if (sameCol) {
                    const arcX = a.x + layout.nodeW + 30;
                    d = `M ${a.x + layout.nodeW} ${y1} C ${arcX} ${y1}, ${arcX} ${y2}, ${b.x + layout.nodeW} ${y2}`;
                    lx = arcX - 4;
                    ly = (y1 + y2) / 2;
                  } else {
                    const cpx = (x1 + x2) / 2;
                    d = `M ${x1} ${y1} C ${cpx} ${y1}, ${cpx} ${y2}, ${x2} ${y2}`;
                    lx = cpx;
                    ly = (y1 + y2) / 2 - 7;
                  }

                  const related =
                    !hoveredId || hoveredId === e.from || hoveredId === e.to;
                  const isImpactEdge =
                    cfg.adoption &&
                    (e.from === data.root ||
                      adoptionSet.has(e.to) ||
                      adoptionSet.has(e.from));

                  return (
                    <g
                      key={`${e.from}-${e.to}-${e.relation}-${idx}`}
                      opacity={related ? (cfg.adoption ? 0.92 : 0.65) : 0.16}
                    >
                      <path
                        d={d}
                        fill="none"
                        stroke={cfg.color}
                        strokeWidth={isImpactEdge ? 2.1 : 1.5}
                        strokeDasharray={cfg.dash}
                        markerEnd={`url(#ig-arrow-${e.relation})`}
                      />
                      <rect
                        x={lx - 24}
                        y={ly - 8}
                        width={48}
                        height={15}
                        rx={7.5}
                        className="igraphEdgeTagBg"
                      />
                      <text
                        x={lx}
                        y={ly + 2.5}
                        textAnchor="middle"
                        style={{ fill: cfg.labelVar }}
                        fontSize="9.5"
                        fontWeight="650"
                      >
                        {cfg.name}
                      </text>
                    </g>
                  );
                })}

                {/* Nodes */}
                {activeNodes.map((id) => {
                  const p = layout.pos.get(id);
                  if (!p) return null;
                  const meta = inferNodeMeta(id, data.nodeDetails);
                  const isRoot = id === data.root;
                  const isImpacted = adoptionSet.has(id);
                  const isPicked = pickedMeta.id === id;
                  const isWarn =
                    meta.live === false ||
                    ["paused", "withdrawn", "failed", "counter"].includes(
                      meta.state || "",
                    );

                  const accent = isWarn
                    ? "#DC2626"
                    : meta.kind === "evidence"
                      ? "#10B981"
                      : meta.kind === "issue"
                        ? "#F59E0B"
                        : "#523EE8";
                  const accentText = isWarn
                    ? "var(--accent-warn, #B91C1C)"
                    : meta.kind === "evidence"
                      ? "var(--accent-evidence, #0F766E)"
                      : meta.kind === "issue"
                        ? "var(--accent-issue, #92400E)"
                        : "var(--accent-default, #4338CA)";

                  const kindBadge =
                    meta.kind === "evidence"
                      ? "原始依据"
                      : meta.kind === "issue"
                        ? "任务发放"
                        : isRoot
                          ? "当前焦点"
                          : "经验主张";

                  const stLabel = meta.state
                    ? stateText[meta.state] || label(meta.state)
                    : "";

                  return (
                    <g
                      key={id}
                      className={
                        "igraphNode" +
                        (isRoot ? " isRoot" : "") +
                        (isImpacted ? " isImpacted" : "") +
                        (isPicked ? " isPicked" : "")
                      }
                      tabIndex={0}
                      role="button"
                      aria-pressed={isPicked}
                      aria-label={`${kindBadge} ${meta.label}`}
                      onClick={() => setPickedId(id)}
                      onMouseEnter={() => setHoveredId(id)}
                      onMouseLeave={() => setHoveredId("")}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setPickedId(id);
                        }
                      }}
                    >
                      <title>
                        {meta.label}
                        {meta.sublabel ? ` · ${meta.sublabel}` : ""}
                      </title>
                      {isRoot && (
                        <rect
                          x={p.x - 4}
                          y={p.y - 4}
                          width={layout.nodeW + 8}
                          height={layout.nodeH + 8}
                          rx={15}
                          fill="none"
                          stroke="#523EE8"
                          strokeWidth="1.6"
                          strokeOpacity="0.38"
                        />
                      )}
                      <rect
                        x={p.x}
                        y={p.y}
                        width={layout.nodeW}
                        height={layout.nodeH}
                        rx={11}
                        className="igraphNodeBox"
                        stroke={
                          isPicked
                            ? "#F59E0B"
                            : isImpacted
                              ? "#F59E0B"
                              : isRoot
                                ? "#523EE8"
                                : undefined
                        }
                        strokeWidth={isPicked || isRoot ? 2 : isImpacted ? 1.6 : 1}
                      />
                      <rect
                        x={p.x + 1}
                        y={p.y + 8}
                        width={4}
                        height={layout.nodeH - 16}
                        rx={2}
                        fill={accent}
                      />
                      <text
                        x={p.x + 12}
                        y={p.y + 16}
                        className="igraphNodeEyebrow"
                        style={{ fill: accentText }}
                      >
                        {kindBadge}
                        {stLabel ? ` · ${stLabel}` : ""}
                      </text>
                      {isImpacted && (
                        <g transform={`translate(${p.x + layout.nodeW - 38}, ${p.y + 6})`}>
                          <rect
                            width={32}
                            height={14}
                            rx={7}
                            fill="#FEF3C7"
                            stroke="#F59E0B"
                            strokeWidth="0.8"
                          />
                          <text
                            x={16}
                            y={10}
                            textAnchor="middle"
                            fontSize="8.5"
                            fontWeight="700"
                            fill="#8C4A08"
                          >
                            受影响
                          </text>
                        </g>
                      )}
                      <text
                        x={p.x + 12}
                        y={p.y + 34}
                        className="igraphNodeTitle"
                      >
                        {clipText(meta.label, 12)}
                      </text>
                      <text
                        x={p.x + 12}
                        y={p.y + 49}
                        className="igraphNodeSub"
                      >
                        {clipText(meta.sublabel || kindBadge, 18)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            </div>
          )}

          <div className="igraphLegend">
            {Object.entries(relationMeta).map(([k, cfg]) => (
              <span key={k}>
                <i
                  className="igraphLineSample"
                  style={{
                    borderTopColor: cfg.color,
                    borderTopStyle: cfg.dash ? "dashed" : "solid",
                  }}
                />
                {cfg.name}
                {!cfg.adoption && <small>（不级联撤销）</small>}
              </span>
            ))}
          </div>
        </div>
      ) : (
        <div className="ev">
          <b>可见关联边（按节点与边逐一鉴权）</b>
          {activeEdges.length > 0 ? (
            activeEdges.map((e, i) => {
              const fm = inferNodeMeta(e.from, data.nodeDetails);
              const tm = inferNodeMeta(e.to, data.nodeDetails);
              const cfg = relationMeta[e.relation] || relationMeta.mention;
              return (
                <p key={i}>
                  {fm.label} →{" "}
                  <span className="chip">{cfg.name}</span> →{" "}
                  {tm.label}
                </p>
              );
            })
          ) : (
            <p>当前节点暂无可见的上下游关联边。</p>
          )}
        </div>
      )}

      {/* Selected Node Inspector */}
      <div className="igraphNodeDetail">
        <div className="between">
          <div className="line">
            <span className="chip">
              {pickedMeta.kind === "evidence"
                ? "原始依据"
                : pickedMeta.kind === "issue"
                  ? "发放记录"
                  : "经验主张"}
            </span>
            <strong>{pickedMeta.label}</strong>
            {pickedIsImpacted && (
              <span className="chip paused">上游失效时须重核</span>
            )}
          </div>
          {pickedMeta.kind === "claim" &&
            pickedMeta.series &&
            onOpenClaim && (
              <button
                type="button"
                className="starAction primary"
                onClick={() =>
                  onOpenClaim(pickedMeta.series!, pickedMeta.version)
                }
              >
                打开固化版 <ArrowUpRight size={14} />
              </button>
            )}
        </div>
        <small>{pickedMeta.sublabel}</small>
        <details className="technicalDetails">
          <summary>节点详情</summary>
          <code>{pickedMeta.id}</code>
          {pickedMeta.kind === "evidence" && <p>{data.nodeDetails?.[pickedMeta.id]?.label} · {data.nodeDetails?.[pickedMeta.id]?.sublabel}</p>}
        </details>
      </div>
    </div>
  );
}
