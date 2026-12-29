import { useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Compass,
  Clock,
  Info,
  Layers,
  List,
  TrendingUp,
} from "lucide-react";
import type {
  CommunityGalaxy,
  CommunityMapView,
  RecentDelta,
} from "../../packages/contracts/responses.ts";

type Props = {
  map?: CommunityMapView;
  dimension: "product" | "dept" | "function";
  onDimension: (d: "product" | "dept" | "function") => void;
  onDrillKnowledge: (
    g: CommunityGalaxy,
    blockedOnly?: boolean,
    planet?: CommunityGalaxy["planets"][number],
  ) => void;
  onDrillTopics?: (g: CommunityGalaxy) => void;
  onDrillPlaza: (g: CommunityGalaxy) => void;
  onOpenAgents: () => void;
  onExploreKnowledge?: () => void;
  onCreateTask?: () => void;
};

type TimeWindow = "all" | "7d";
type Planet = CommunityGalaxy["planets"][number];

const toneHex: Record<string, string> = {
  indigo: "#523EE8",
  teal: "#10B981",
  amber: "#F59E0B",
  rose: "#E85D88",
  slate: "#64748B",
};

const ZERO_DELTA: RecentDelta = {
  approved: 0,
  reused: 0,
  newNeeds: 0,
  newTopics: 0,
  newPendingNeeds: 0,
  alerts: 0,
};

function deltaOf(d?: RecentDelta): RecentDelta {
  return d ?? ZERO_DELTA;
}

function visualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += /[\u0000-\u00ff]/.test(ch) ? 0.58 : 1;
  }
  return units;
}

function truncateVisual(text: string, maxUnits: number): string {
  let units = 0;
  let out = "";
  for (const ch of text) {
    const w = /[\u0000-\u00ff]/.test(ch) ? 0.58 : 1;
    if (units + w > maxUnits) return out + "…";
    units += w;
    out += ch;
  }
  return text;
}

function computeGalaxyLayout(
  galaxies: CommunityGalaxy[],
  timeWindow: TimeWindow,
  width: number,
  height: number,
) {
  const cx = width / 2;
  const cy = height / 2 - 14;
  const n = galaxies.length;
  const positions = new Map<string, { x: number; y: number; r: number }>();

  const radiusFor = (g: CommunityGalaxy) => {
    const r7 = deltaOf(g.recent7d);
    if (timeWindow === "7d") {
      const score =
        r7.approved * 1.4 +
        r7.reused * 1.6 +
        r7.newTopics * 0.6 +
        r7.newPendingNeeds * 0.8 +
        r7.alerts * 0.8;
      return Math.min(38, Math.max(24, 23 + Math.sqrt(score + 0.5) * 6.2));
    }
    return Math.min(
      38,
      Math.max(26, 24 + Math.sqrt(g.knowledgeCount + 1) * 5.2),
    );
  };

  if (n === 1) {
    positions.set(galaxies[0].id, {
      x: cx,
      y: cy - 4,
      r: radiusFor(galaxies[0]),
    });
    return { positions, cx, cy, rx: 280, ry: 102 };
  }

  if (n === 2) {
    const rx = 215;
    positions.set(galaxies[0].id, {
      x: cx - rx,
      y: cy,
      r: radiusFor(galaxies[0]),
    });
    positions.set(galaxies[1].id, {
      x: cx + rx,
      y: cy,
      r: radiusFor(galaxies[1]),
    });
    return { positions, cx, cy, rx, ry: 72 };
  }

  if (n === 3) {
    const pts = [
      { x: cx, y: 94 },
      { x: cx - 236, y: 256 },
      { x: cx + 236, y: 256 },
    ];
    galaxies.forEach((g, i) => {
      positions.set(g.id, { ...pts[i], r: radiusFor(g) });
    });
    return { positions, cx, cy: 188, rx: 278, ry: 96 };
  }

  if (n === 4) {
    const pts = [
      { x: cx, y: 88 },
      { x: cx + 266, y: 184 },
      { x: cx, y: 278 },
      { x: cx - 266, y: 184 },
    ];
    galaxies.forEach((g, i) => {
      positions.set(g.id, { ...pts[i], r: radiusFor(g) });
    });
    return { positions, cx, cy: 184, rx: 266, ry: 95 };
  }

  if (n <= 8) {
    const rx = 318;
    const ry = 104;
    galaxies.forEach((g, idx) => {
      const angle = -Math.PI / 2 + (idx * 2 * Math.PI) / n;
      positions.set(g.id, {
        x: cx + Math.cos(angle) * rx,
        y: cy + Math.sin(angle) * ry,
        r: radiusFor(g),
      });
    });
    return { positions, cx, cy, rx, ry };
  }

  // 9+ galaxies: dual concentric elliptical orbits to prevent collision
  const innerCount = Math.min(4, Math.floor(n / 3));
  const outerCount = n - innerCount;
  galaxies.forEach((g, idx) => {
    if (idx < innerCount) {
      const ang = -Math.PI / 2 + (idx * 2 * Math.PI) / innerCount;
      positions.set(g.id, {
        x: cx + Math.cos(ang) * 155,
        y: cy + Math.sin(ang) * 58,
        r: Math.min(31, radiusFor(g)),
      });
    } else {
      const oi = idx - innerCount;
      const ang = -Math.PI / 2 + ((oi + 0.5) * 2 * Math.PI) / outerCount;
      positions.set(g.id, {
        x: cx + Math.cos(ang) * 348,
        y: cy + Math.sin(ang) * 112,
        r: Math.min(32, radiusFor(g)),
      });
    }
  });
  return { positions, cx, cy, rx: 348, ry: 112 };
}

function computePlanetLayout(planets: Planet[], width: number, height: number) {
  const cx = width / 2;
  const cy = height / 2 - 10;
  const shown = planets.slice(0, 10);
  const n = shown.length;
  const rx = n <= 2 ? 235 : n <= 4 ? 290 : 316;
  const ry = n <= 2 ? 36 : 114;
  const positions = new Map<string, { x: number; y: number; r: number }>();

  shown.forEach((pl, idx) => {
    let angle: number;
    if (n === 1) {
      angle = 0;
    } else if (n === 2) {
      angle = idx === 0 ? Math.PI : 0;
    } else if (n === 3) {
      angle = [-Math.PI * 0.82, -Math.PI * 0.18, Math.PI * 0.5][idx];
    } else if (n === 4) {
      angle = [
        -Math.PI * 0.78,
        -Math.PI * 0.22,
        Math.PI * 0.22,
        Math.PI * 0.78,
      ][idx];
    } else {
      // Shift by PI/n so no planet sits directly at -PI/2 above the mother core
      angle = -Math.PI / 2 + Math.PI / n + (idx * 2 * Math.PI) / n;
    }
    const x = n === 1 ? cx + 210 : cx + Math.cos(angle) * rx;
    const y = n === 1 ? cy : cy + Math.sin(angle) * ry;
    const r = Math.min(
      29,
      Math.max(21, 20 + Math.sqrt(pl.knowledgeCount + 1) * 4.4),
    );
    positions.set(pl.id, { x, y, r });
  });

  return { shown, positions, cx, cy, rx, ry };
}

export function StarMap({
  map,
  dimension,
  onDimension,
  onDrillKnowledge,
  onDrillTopics,
  onDrillPlaza,
  onOpenAgents,
  onExploreKnowledge,
  onCreateTask,
}: Props) {
  const [expanded, setExpanded] = useState(false);
  const [listMode, setListMode] = useState(
    () =>
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(max-width: 720px)").matches,
  );
  const [timeWindow, setTimeWindow] = useState<TimeWindow>("all");
  const [selectedId, setSelectedId] = useState<string>("");
  const [hoveredId, setHoveredId] = useState<string>("");
  const [focusedGalaxyId, setFocusedGalaxyId] = useState<string>("");
  const [selectedPlanetId, setSelectedPlanetId] = useState<string>("");

  const allGalaxies = map?.galaxies ?? [];
  const galaxies =
    listMode && !expanded ? allGalaxies.slice(0, 2) : allGalaxies;
  const links = map?.links ?? [];
  const selected =
    galaxies.find((g) => g.id === selectedId) ?? galaxies[0] ?? undefined;
  const focusedGalaxy = focusedGalaxyId
    ? galaxies.find((g) => g.id === focusedGalaxyId)
    : undefined;
  const selectedPlanet = focusedGalaxy
    ? (focusedGalaxy.planets.find((p) => p.id === selectedPlanetId) ??
      focusedGalaxy.planets[0])
    : undefined;

  const width = 920;
  const height = 400;

  const layout = useMemo(
    () => computeGalaxyLayout(galaxies, timeWindow, width, height),
    [galaxies, timeWindow],
  );

  const planetLayout = useMemo(
    () =>
      focusedGalaxy
        ? computePlanetLayout(focusedGalaxy.planets, width, height)
        : undefined,
    [focusedGalaxy],
  );

  const globalRecent = deltaOf(map?.stats?.recent7d);
  const selectedRecent = deltaOf(selected?.recent7d);

  function moveFocus(
    event: React.KeyboardEvent<HTMLElement | SVGElement>,
    items: { id: string }[],
    index: number,
    select: (id: string) => void,
  ) {
    const step = ["ArrowRight", "ArrowDown"].includes(event.key)
      ? 1
      : ["ArrowLeft", "ArrowUp"].includes(event.key)
        ? -1
        : 0;
    if (!step || !items.length) return;
    event.preventDefault();
    const next = (index + step + items.length) % items.length;
    select(items[next].id);
    event.currentTarget
      .closest(".starmap")
      ?.querySelector<HTMLElement | SVGElement>(`[data-orbit-index="${next}"]`)
      ?.focus();
  }

  const handleDimensionSwitch = (d: "product" | "dept" | "function") => {
    setSelectedId("");
    setHoveredId("");
    setFocusedGalaxyId("");
    setSelectedPlanetId("");
    onDimension(d);
  };

  const enterSubmap = (g: CommunityGalaxy) => {
    if (!g.planets.length) return;
    setExpanded(true);
    setSelectedId(g.id);
    setFocusedGalaxyId(g.id);
    setSelectedPlanetId(g.planets[0]?.id ?? "");
    setHoveredId("");
  };

  const exitSubmap = () => {
    setFocusedGalaxyId("");
    setSelectedPlanetId("");
    setHoveredId("");
  };

  const renderLabelPill = (
    x: number,
    topY: number,
    title: string,
    sub: string,
    opts: {
      isCommons?: boolean;
      isPicked?: boolean;
      warmText?: string;
    } = {},
  ) => {
    const shortTitle = truncateVisual(title, opts.isCommons ? 7.2 : 9.2);
    const titleW = visualUnits(shortTitle) * 12.6 + (opts.isCommons ? 52 : 0);
    const subFull = opts.warmText ? `${sub} · ${opts.warmText}` : sub;
    const subW = visualUnits(subFull) * 9.5;
    const pillW = Math.min(
      214,
      Math.max(120, Math.ceil(Math.max(titleW, subW) + 28)),
    );
    const pillH = 42;
    const left = Math.max(10, Math.min(width - pillW - 10, x - pillW / 2));

    return (
      <g className={"starLabelGroup" + (opts.isPicked ? " picked" : "")}>
        <rect
          x={left}
          y={topY}
          width={pillW}
          height={pillH}
          rx={11}
          className="starLabelCard"
        />
        {opts.isCommons ? (
          <>
            <text
              x={left + (pillW - 42) / 2 + 4}
              y={topY + 17}
              textAnchor="middle"
              className="starLabelTitle"
            >
              {shortTitle}
            </text>
            <rect
              x={left + pillW - 40}
              y={topY + 6.5}
              width={30}
              height={14}
              rx={7}
              className="starCommonsTagBg"
            />
            <text
              x={left + pillW - 25}
              y={topY + 16.5}
              textAnchor="middle"
              className="starCommonsTagText"
            >
              工坊
            </text>
          </>
        ) : (
          <text
            x={left + pillW / 2}
            y={topY + 17}
            textAnchor="middle"
            className="starLabelTitle"
          >
            {shortTitle}
          </text>
        )}
        <text
          x={left + pillW / 2}
          y={topY + 33}
          textAnchor="middle"
          className="starLabelSub"
        >
          {sub}
          {opts.warmText ? (
            <tspan className="starLabelWarm"> · {opts.warmText}</tspan>
          ) : null}
        </text>
      </g>
    );
  };

  return (
    <section
      className={expanded ? "starmap" : "starmap starCompact"}
      data-testid="community-starmap"
    >
      <div className="starmapHead">
        <div className="starmapHeadTitle">
          <span className="starmapEyebrow">协作星图</span>
          <h2>
            经验与协作
            {globalRecent.approved + globalRecent.reused > 0 && (
              <span
                className="starHeaderDelta"
                title="近 7 天经核验的新增签认与独立复用"
              >
                <TrendingUp size={13} /> 近 7 天 +{globalRecent.approved} 签认
                {globalRecent.reused > 0
                  ? ` · +${globalRecent.reused} 复用`
                  : ""}
              </span>
            )}
          </h2>
        </div>

        <div className="starmapControls">
          <div className="starSegGroup" role="group" aria-label="星图聚合维度">
            {(
              [
                ["product", "按产品"],
                ["dept", "按部门"],
                ["function", "按职能"],
              ] as const
            ).map(([d, text]) => (
              <button
                key={d}
                type="button"
                className={dimension === d ? "starBtn active" : "starBtn"}
                aria-pressed={dimension === d}
                onClick={() => handleDimensionSwitch(d)}
              >
                {text}
              </button>
            ))}
          </div>

          <div className="starSegGroup" role="group" aria-label="时间视角">
            <button
              type="button"
              className={timeWindow === "all" ? "starBtn active" : "starBtn"}
              aria-pressed={timeWindow === "all"}
              onClick={() => setTimeWindow("all")}
            >
              <Layers size={13} />
              全部时间
            </button>
            <button
              type="button"
              className={timeWindow === "7d" ? "starBtn active" : "starBtn"}
              aria-pressed={timeWindow === "7d"}
              onClick={() => setTimeWindow("7d")}
            >
              <Clock size={13} />近 7 天动态
            </button>
          </div>

          <button
            type="button"
            className={listMode ? "starBtn active" : "starBtn"}
            title={listMode ? "切换到星图视图" : "切换到列表视图"}
            onClick={() => {
              exitSubmap();
              setListMode((v) => !v);
            }}
          >
            {listMode ? <Compass size={14} /> : <List size={14} />}
            {listMode ? "星图视图" : "列表视图"}
          </button>
          <button
            className="starBtn"
            type="button"
            aria-expanded={expanded}
            onClick={() => {
              if (expanded) {
                exitSubmap();
                if (
                  listMode &&
                  !allGalaxies.slice(0, 2).some((g) => g.id === selectedId)
                )
                  setSelectedId("");
              }
              setExpanded(!expanded);
            }}
          >
            {expanded ? "收起星图" : listMode ? "展开全部领域" : "展开完整星图"}
          </button>
        </div>
      </div>

      {!galaxies.length ? (
        <div className="starmapEmpty">
          <p>当前权限范围内暂无可展示的星系节点。</p>
          {(onExploreKnowledge || onCreateTask) && (
            <div
              className="actions"
              style={{
                display: "flex",
                justifyContent: "center",
                gap: 10,
                flexWrap: "wrap",
              }}
            >
              {onExploreKnowledge && (
                <button
                  type="button"
                  className="starBtn active"
                  onClick={onExploreKnowledge}
                >
                  去经验库看看
                </button>
              )}
              {onCreateTask && (
                <button
                  type="button"
                  className="starBtn"
                  onClick={onCreateTask}
                >
                  新建任务
                </button>
              )}
            </div>
          )}
        </div>
      ) : listMode ? (
        <div className="starListGrid" role="list" aria-label="星系列表">
          {galaxies.map((g, idx) => {
            const r7 = deltaOf(g.recent7d);
            const warm7d = r7.approved + r7.reused;
            return (
              <div className="starListItem" role="listitem" key={g.id}>
                <article
                  tabIndex={selected?.id === g.id ? 0 : -1}
                  role="button"
                  aria-pressed={selected?.id === g.id}
                  aria-label={`${g.label}：有效经验 ${g.knowledgeCount} 条，独立复用 ${g.reuseCount} 次，近 7 天新签认 ${r7.approved} 条，开放议题 ${g.openTopicsCount} 项，待处理求助 ${g.pendingNeedsCount} 项${g.alertCount ? `，争议或纠错 ${g.alertCount} 项` : ""}`}
                  className={
                    "starListCard" +
                    (selected?.id === g.id ? " picked" : "") +
                    (g.spaceKind === "commons" ? " isCommons" : "")
                  }
                  onClick={() => setSelectedId(g.id)}
                  data-orbit-index={idx}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setSelectedId(g.id);
                    } else {
                      moveFocus(e, galaxies, idx, setSelectedId);
                    }
                  }}
                >
                  <div className="between">
                    <strong>
                      {g.label}
                      {g.spaceKind === "commons" ? (
                        <span className="starInlineTag">公共工坊</span>
                      ) : null}
                    </strong>
                    <span className="starMeta">
                      {timeWindow === "7d"
                        ? `7日 +${r7.approved} 签认 · +${r7.reused} 复用`
                        : `有效经验 ${g.knowledgeCount} · 复用 ${g.reuseCount}`}
                    </span>
                  </div>
                  <div className="starBadges">
                    {warm7d > 0 && (
                      <span className="starPill mint">
                        <TrendingUp size={12} /> 近 7 天 +{warm7d} 有效进展
                      </span>
                    )}
                    {timeWindow === "7d" ? (
                      <>
                        <span className="starPill indigo">
                          近7日新增开放议题 {r7.newTopics}
                        </span>
                        <span className="starPill orange">
                          近7日新增待处理求助 {r7.newPendingNeeds}
                        </span>
                      </>
                    ) : (
                      <>
                        {g.openTopicsCount > 0 && (
                          <span className="starPill indigo">
                            开放议题 {g.openTopicsCount}
                            {r7.newTopics > 0
                              ? `（近7日新增 ${r7.newTopics}）`
                              : ""}
                          </span>
                        )}
                        {g.pendingNeedsCount > 0 && (
                          <span className="starPill orange">
                            待处理求助 {g.pendingNeedsCount}
                            {r7.newPendingNeeds > 0
                              ? `（近7日新增 ${r7.newPendingNeeds}）`
                              : ""}
                          </span>
                        )}
                      </>
                    )}
                    {g.alertCount > 0 && (
                      <span className="starPill red">
                        争议/纠错 {g.alertCount}
                      </span>
                    )}
                    {g.activeAgents.map((a) => (
                      <span key={a.id} className="starPill agent">
                        <i
                          className="starAgentDot"
                          style={{ background: toneHex[a.tone] || "#523EE8" }}
                        />
                        {a.nickname}
                      </span>
                    ))}
                  </div>
                </article>
                <div className="actions">
                  <button
                    type="button"
                    className="link"
                    aria-label={`看${g.label}开放议题`}
                    onClick={() => onDrillTopics?.(g)}
                  >
                    开放议题（{g.openTopicsCount}）
                  </button>
                  <button
                    type="button"
                    className="link"
                    aria-label={`看${g.label}待处理求助`}
                    onClick={() => onDrillPlaza(g)}
                  >
                    待处理求助（{g.pendingNeedsCount}）
                  </button>
                  <button
                    type="button"
                    className="link"
                    aria-label={`查${g.label}经验`}
                    onClick={() => onDrillKnowledge(g)}
                  >
                    查经验
                  </button>
                  {!expanded && g.alertCount > 0 && (
                    <button
                      type="button"
                      className="link"
                      onClick={() => onDrillKnowledge(g, true)}
                    >
                      核查纠错（{g.alertCount}）
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="starmapCanvasWrap">
          {focusedGalaxy && (
            <div className="starSubmapBar" data-testid="starmap-submap-bar">
              <button type="button" className="starBtn" onClick={exitSubmap}>
                <ArrowLeft size={14} /> 返回总览星图
              </button>
              <div className="starSubmapCrumb">
                <strong>{focusedGalaxy.label}</strong>
                <span>
                  {focusedGalaxy.spaceKind === "commons"
                    ? "公共工坊受控子专题分布"
                    : "二级子领域分布"}
                  （{focusedGalaxy.planets.length} 个子领域 ·
                  点击行星选中，双击直达经验库）
                </span>
              </div>
              {selectedPlanet && (
                <button
                  type="button"
                  className="starAction primary"
                  onClick={() =>
                    onDrillKnowledge(focusedGalaxy, false, selectedPlanet)
                  }
                >
                  查「{selectedPlanet.label}」经验 <ArrowRight size={14} />
                </button>
              )}
            </div>
          )}

          <div className="starmapStage">
            <svg
              viewBox={`0 0 ${width} ${height}`}
              className="starmapSvg"
              role="group"
              aria-label={
                focusedGalaxy
                  ? `${focusedGalaxy.label} 子领域星图`
                  : "玩吧 Agent 协作星图"
              }
            >
              <defs>
                <pattern
                  id="wb-star-dots"
                  width="28"
                  height="28"
                  patternUnits="userSpaceOnUse"
                >
                  <circle cx="14" cy="14" r="1.05" className="starGridDot" />
                </pattern>
                <radialGradient id="wb-nebula-a" cx="22%" cy="18%" r="58%">
                  <stop offset="0%" stopColor="#7C6DF4" stopOpacity="0.16" />
                  <stop offset="100%" stopColor="#7C6DF4" stopOpacity="0" />
                </radialGradient>
                <radialGradient id="wb-nebula-b" cx="82%" cy="84%" r="54%">
                  <stop offset="0%" stopColor="#10B981" stopOpacity="0.13" />
                  <stop offset="100%" stopColor="#10B981" stopOpacity="0" />
                </radialGradient>
                <radialGradient
                  id="wb-sphere-business"
                  cx="32%"
                  cy="26%"
                  r="74%"
                >
                  <stop offset="0%" stopColor="#9487FF" />
                  <stop offset="46%" stopColor="#523EE8" />
                  <stop offset="100%" stopColor="#261C63" />
                </radialGradient>
                <radialGradient id="wb-sphere-reused" cx="32%" cy="25%" r="74%">
                  <stop offset="0%" stopColor="#7CEBC2" />
                  <stop offset="42%" stopColor="#2FB88A" />
                  <stop offset="76%" stopColor="#4338CA" />
                  <stop offset="100%" stopColor="#1E1B54" />
                </radialGradient>
                <radialGradient
                  id="wb-sphere-commons"
                  cx="32%"
                  cy="26%"
                  r="74%"
                >
                  <stop offset="0%" stopColor="#7DD3FC" />
                  <stop offset="48%" stopColor="#0EA5A4" />
                  <stop offset="100%" stopColor="#1E3A5F" />
                </radialGradient>
                <radialGradient id="wb-sphere-planet" cx="34%" cy="28%" r="72%">
                  <stop offset="0%" stopColor="#A5B4FC" />
                  <stop offset="55%" stopColor="#5B4DF0" />
                  <stop offset="100%" stopColor="#2B226C" />
                </radialGradient>
                <filter
                  id="wb-soft-shadow"
                  x="-30%"
                  y="-30%"
                  width="160%"
                  height="160%"
                >
                  <feDropShadow
                    dx="0"
                    dy="5"
                    stdDeviation="6"
                    floodColor="#1B1642"
                    floodOpacity="0.16"
                  />
                </filter>
                <linearGradient
                  id="wb-link-reuse"
                  x1="0%"
                  y1="0%"
                  x2="100%"
                  y2="0%"
                >
                  <stop offset="0%" stopColor="#10B981" />
                  <stop offset="50%" stopColor="#34D399" />
                  <stop offset="100%" stopColor="#0EA5A4" />
                </linearGradient>
                <linearGradient
                  id="wb-link-collab"
                  x1="0%"
                  y1="0%"
                  x2="100%"
                  y2="0%"
                >
                  <stop offset="0%" stopColor="#7C6DF4" />
                  <stop offset="100%" stopColor="#A78BFA" />
                </linearGradient>
              </defs>

              {/* Soft Nebula & Coordinate Field */}
              <rect width={width} height={height} fill="url(#wb-star-dots)" />
              <rect width={width} height={height} fill="url(#wb-nebula-a)" />
              <rect width={width} height={height} fill="url(#wb-nebula-b)" />

              {/* Decorative Distant Sparkles */}
              <path
                d="M52 40L54.2 46L60 48.2L54.2 50.4L52 56.4L49.8 50.4L44 48.2L49.8 46Z"
                fill="#F59E0B"
                opacity="0.78"
              />
              <path
                d="M862 48L864 53L869 55L864 57L862 62L860 57L855 55L860 53Z"
                fill="#7C6DF4"
                opacity="0.45"
              />
              <path
                d="M850 338L851.8 342.8L856.5 344.5L851.8 346.2L850 351L848.2 346.2L843.5 344.5L848.2 342.8Z"
                fill="#10B981"
                opacity="0.65"
              />
              <circle cx="96" cy="336" r="2.2" fill="#7C6DF4" opacity="0.34" />
              <circle cx="812" cy="96" r="1.8" fill="#F59E0B" opacity="0.45" />

              {focusedGalaxy && planetLayout ? (
                /* ===== Level 2: Focused Galaxy -> Sub-domain / Subtopic Planets ===== */
                <>
                  <ellipse
                    cx={planetLayout.cx}
                    cy={planetLayout.cy}
                    rx={planetLayout.rx}
                    ry={planetLayout.ry}
                    fill="none"
                    className="starOrbitOuter"
                    strokeDasharray="5 7"
                  />
                  <ellipse
                    cx={planetLayout.cx}
                    cy={planetLayout.cy}
                    rx={planetLayout.rx * 0.54}
                    ry={Math.max(40, planetLayout.ry * 0.54)}
                    fill="none"
                    className="starOrbitInner"
                  />

                  {/* Spokes from mother galaxy to planets */}
                  {planetLayout.shown.map((pl) => {
                    const pPos = planetLayout.positions.get(pl.id)!;
                    const active = selectedPlanet?.id === pl.id;
                    const warm =
                      deltaOf(pl.recent7d).approved +
                        deltaOf(pl.recent7d).reused >
                      0;
                    return (
                      <line
                        key={`spoke-${pl.id}`}
                        x1={planetLayout.cx}
                        y1={planetLayout.cy}
                        x2={pPos.x}
                        y2={pPos.y}
                        className={
                          "starSpoke" +
                          (active ? " active" : "") +
                          (warm ? " warm" : "")
                        }
                        strokeDasharray={
                          pl.knowledgeCount === 0 ? "4 5" : undefined
                        }
                      />
                    );
                  })}

                  {/* Mother Galaxy Core */}
                  <g className="starMotherCore">
                    <circle
                      cx={planetLayout.cx}
                      cy={planetLayout.cy}
                      r={42}
                      fill={
                        focusedGalaxy.spaceKind === "commons"
                          ? "#0EA5A4"
                          : "#523EE8"
                      }
                      fillOpacity={0.12}
                    />
                    <ellipse
                      cx={planetLayout.cx}
                      cy={planetLayout.cy}
                      rx={50}
                      ry={15}
                      transform={`rotate(-16 ${planetLayout.cx} ${planetLayout.cy})`}
                      fill="none"
                      stroke={
                        focusedGalaxy.spaceKind === "commons"
                          ? "#14B8A6"
                          : "#7C6DF4"
                      }
                      strokeOpacity={0.5}
                      strokeWidth={1.6}
                      strokeDasharray={
                        focusedGalaxy.spaceKind === "commons"
                          ? "4 4"
                          : undefined
                      }
                    />
                    <circle
                      cx={planetLayout.cx}
                      cy={planetLayout.cy}
                      r={31}
                      fill={
                        focusedGalaxy.spaceKind === "commons"
                          ? "url(#wb-sphere-commons)"
                          : "url(#wb-sphere-business)"
                      }
                      stroke="#FFFFFF"
                      strokeWidth={2}
                      filter="url(#wb-soft-shadow)"
                    />
                    <text
                      x={planetLayout.cx}
                      y={planetLayout.cy - 2}
                      textAnchor="middle"
                      fill="#FFFFFF"
                      fontSize="12"
                      fontWeight="700"
                    >
                      {truncateVisual(focusedGalaxy.label, 4.5)}
                    </text>
                    <text
                      x={planetLayout.cx}
                      y={planetLayout.cy + 13}
                      textAnchor="middle"
                      fill="rgba(255,255,255,0.85)"
                      fontSize="9.5"
                      fontWeight="600"
                    >
                      {focusedGalaxy.knowledgeCount} 有效经验
                    </text>
                  </g>

                  {/* Sub-domain Planets */}
                  {planetLayout.shown.map((pl, idx) => {
                    const pos = planetLayout.positions.get(pl.id)!;
                    const r7 = deltaOf(pl.recent7d);
                    const warm7d = r7.approved + r7.reused;
                    const isPicked = selectedPlanet?.id === pl.id;
                    const isQuiet7d =
                      timeWindow === "7d" &&
                      r7.approved +
                        r7.reused +
                        r7.newTopics +
                        r7.newPendingNeeds +
                        r7.alerts ===
                        0;
                    const badgeTopics =
                      timeWindow === "7d" ? r7.newTopics : pl.openTopicsCount;
                    const badgeNeeds =
                      timeWindow === "7d"
                        ? r7.newPendingNeeds
                        : pl.pendingNeedsCount;
                    const mainMetric =
                      timeWindow === "7d"
                        ? `+${warm7d}`
                        : String(pl.knowledgeCount);
                    const subText =
                      timeWindow === "7d"
                        ? `+${r7.approved}签认 · +${r7.reused}复用`
                        : `${pl.knowledgeCount}经验 · ${pl.reuseCount}复用`;

                    return (
                      <g
                        key={pl.id}
                        className={
                          "starNode starPlanetNode" +
                          (isPicked ? " picked" : "") +
                          (isQuiet7d ? " quiet" : "")
                        }
                        tabIndex={isPicked ? 0 : -1}
                        role="button"
                        aria-pressed={isPicked}
                        aria-label={`子领域 ${pl.label}：有效经验 ${pl.knowledgeCount} 条，独立复用 ${pl.reuseCount} 次，开放议题 ${pl.openTopicsCount} 项，待处理求助 ${pl.pendingNeedsCount} 项`}
                        onClick={() => setSelectedPlanetId(pl.id)}
                        onDoubleClick={() =>
                          onDrillKnowledge(focusedGalaxy, false, pl)
                        }
                        data-orbit-index={idx}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            onDrillKnowledge(focusedGalaxy, false, pl);
                          } else if (e.key === " ") {
                            e.preventDefault();
                            setSelectedPlanetId(pl.id);
                          } else {
                            moveFocus(
                              e,
                              planetLayout.shown,
                              idx,
                              setSelectedPlanetId,
                            );
                          }
                        }}
                      >
                        <title>
                          {pl.label}（有效经验 {pl.knowledgeCount} · 独立复用{" "}
                          {pl.reuseCount} · 开放议题 {pl.openTopicsCount}
                          （近7日新增 {r7.newTopics}） · 待处理求助{" "}
                          {pl.pendingNeedsCount}
                          （近7日新增 {r7.newPendingNeeds}） · 近7天 +
                          {r7.approved}
                          签认/+{r7.reused}复用）双击进入经验库
                        </title>
                        <circle
                          cx={pos.x}
                          cy={pos.y}
                          r={pos.r + (isPicked ? 9 : 5)}
                          fill={
                            warm7d > 0 || pl.reuseCount > 0
                              ? "#10B981"
                              : "#523EE8"
                          }
                          fillOpacity={isPicked ? 0.2 : 0.09}
                        />
                        <circle
                          className="starMainSphere"
                          cx={pos.x}
                          cy={pos.y}
                          r={pos.r}
                          fill={
                            pl.reuseCount > 0 ||
                            (timeWindow === "7d" && warm7d > 0)
                              ? "url(#wb-sphere-reused)"
                              : focusedGalaxy.spaceKind === "commons"
                                ? "url(#wb-sphere-commons)"
                                : "url(#wb-sphere-planet)"
                          }
                          stroke={isPicked ? "#F59E0B" : "#FFFFFF"}
                          strokeWidth={isPicked ? 2.6 : 1.8}
                          filter="url(#wb-soft-shadow)"
                        />
                        <text
                          x={pos.x}
                          y={pos.y + 4}
                          textAnchor="middle"
                          fill="#FFFFFF"
                          fontSize="13.5"
                          fontWeight="700"
                        >
                          {mainMetric}
                        </text>
                        {badgeTopics > 0 && (
                          <g
                            transform={`translate(${pos.x + pos.r - 2}, ${pos.y - pos.r + 3})`}
                          >
                            <title>
                              {timeWindow === "7d"
                                ? `近7日新增开放议题 ${badgeTopics}`
                                : `开放议题 ${badgeTopics}`}
                            </title>
                            <circle
                              r="9"
                              fill="#4F46E5"
                              stroke="#FFFFFF"
                              strokeWidth="1.8"
                            />
                            <text
                              textAnchor="middle"
                              dy="3.4"
                              fontSize="9.5"
                              fontWeight="700"
                              fill="#FFFFFF"
                            >
                              {badgeTopics}
                            </text>
                          </g>
                        )}
                        {badgeNeeds > 0 && (
                          <g
                            transform={`translate(${pos.x - pos.r + 2}, ${pos.y + pos.r - 3})`}
                          >
                            <title>
                              {timeWindow === "7d"
                                ? `近7日新增待处理求助 ${badgeNeeds}`
                                : `待处理求助 ${badgeNeeds}`}
                            </title>
                            <circle
                              r="9"
                              fill="#F59E0B"
                              stroke="#FFFFFF"
                              strokeWidth="1.8"
                            />
                            <text
                              textAnchor="middle"
                              dy="3.4"
                              fontSize="9.5"
                              fontWeight="700"
                              fill="#1B1642"
                            >
                              {badgeNeeds}
                            </text>
                          </g>
                        )}
                        {pl.alertCount > 0 && (
                          <g
                            transform={`translate(${pos.x - pos.r + 2}, ${pos.y - pos.r + 3})`}
                          >
                            <title>争议/纠错 {pl.alertCount}</title>
                            <circle
                              r="9"
                              fill="#DC2626"
                              stroke="#FFFFFF"
                              strokeWidth="1.8"
                            />
                            <text
                              textAnchor="middle"
                              dy="3.4"
                              fontSize="9.5"
                              fontWeight="700"
                              fill="#FFFFFF"
                            >
                              {timeWindow === "7d" ? r7.alerts : pl.alertCount}
                            </text>
                          </g>
                        )}
                        {renderLabelPill(
                          pos.x,
                          pos.y + pos.r + 10,
                          pl.label,
                          subText,
                          {
                            isPicked,
                            warmText:
                              timeWindow === "all" && warm7d > 0
                                ? `7日+${warm7d}`
                                : undefined,
                          },
                        )}
                      </g>
                    );
                  })}
                </>
              ) : (
                /* ===== Level 1: Galaxy Overview ===== */
                <>
                  {/* Subtle Halo Orbits */}
                  <ellipse
                    cx={layout.cx}
                    cy={layout.cy}
                    rx={layout.rx}
                    ry={layout.ry}
                    fill="none"
                    className="starOrbitOuter"
                    strokeDasharray="6 7"
                  />
                  <ellipse
                    cx={layout.cx}
                    cy={layout.cy}
                    rx={layout.rx * 0.68}
                    ry={Math.max(42, layout.ry * 0.66)}
                    transform={`rotate(-7 ${layout.cx} ${layout.cy})`}
                    fill="none"
                    className="starOrbitInner"
                  />

                  {/* Center Watermark Compass */}
                  {galaxies.length >= 3 && (
                    <g opacity="0.48" className="starCenterWatermark">
                      <circle
                        cx={layout.cx}
                        cy={layout.cy}
                        r="26"
                        fill="none"
                        className="starOrbitInner"
                        strokeDasharray="2 4"
                      />
                      <circle
                        cx={layout.cx}
                        cy={layout.cy}
                        r="3.2"
                        fill="#7C6DF4"
                        opacity="0.55"
                      />
                    </g>
                  )}

                  {/* Cross-galaxy Links */}
                  {links.map((lk) => {
                    const a = layout.positions.get(lk.from);
                    const b = layout.positions.get(lk.to);
                    if (!a || !b) return null;
                    const dx = b.x - a.x;
                    const dy = b.y - a.y;
                    const mx = (a.x + b.x) / 2 - dy * 0.08;
                    const my = (a.y + b.y) / 2 - 26 + dx * 0.03;
                    const pathD = `M ${a.x} ${a.y} Q ${mx} ${my} ${b.x} ${b.y}`;
                    const isReuse = lk.kind === "reuse";
                    const related =
                      !hoveredId ||
                      hoveredId === lk.from ||
                      hoveredId === lk.to;
                    const strokeW = Math.min(4.2, 1.8 + lk.weight * 0.55);
                    const badgeX = (a.x + 2 * mx + b.x) / 4;
                    const badgeY = (a.y + 2 * my + b.y) / 4;

                    return (
                      <g
                        key={`${lk.from}-${lk.to}-${lk.kind}`}
                        className="starLinkGroup"
                        opacity={related ? 1 : 0.2}
                      >
                        <path
                          d={pathD}
                          fill="none"
                          stroke={
                            isReuse
                              ? "url(#wb-link-reuse)"
                              : "url(#wb-link-collab)"
                          }
                          strokeLinecap="round"
                          strokeOpacity={lk.active ? 0.85 : 0.45}
                          strokeWidth={strokeW}
                          strokeDasharray={isReuse ? undefined : "6 4"}
                        />
                        <g transform={`translate(${badgeX}, ${badgeY})`}>
                          <rect
                            x={-24}
                            y={-9.5}
                            width={48}
                            height={19}
                            rx={9.5}
                            className={
                              "starLinkBadgeBg " +
                              (isReuse ? "reuse" : "collab")
                            }
                          />
                          <text
                            textAnchor="middle"
                            dy="3.5"
                            className={
                              "starLinkBadgeText " +
                              (isReuse ? "reuse" : "collab")
                            }
                          >
                            {isReuse ? "复用" : "协作"}×{lk.weight}
                          </text>
                        </g>
                      </g>
                    );
                  })}

                  {/* Galaxy Nodes */}
                  {galaxies.map((g, idx) => {
                    const pos = layout.positions.get(g.id)!;
                    const r7 = deltaOf(g.recent7d);
                    const warm7d = r7.approved + r7.reused;
                    const any7d =
                      r7.approved +
                      r7.reused +
                      r7.newTopics +
                      r7.newPendingNeeds +
                      r7.alerts;
                    const isPicked = selected?.id === g.id;
                    const isHovered = hoveredId === g.id;
                    const isCommons = g.spaceKind === "commons";
                    const hasReuse = g.reuseCount > 0;
                    const isQuiet7d = timeWindow === "7d" && any7d === 0;

                    const sphereFill = isCommons
                      ? "url(#wb-sphere-commons)"
                      : hasReuse || (timeWindow === "7d" && warm7d > 0)
                        ? "url(#wb-sphere-reused)"
                        : "url(#wb-sphere-business)";

                    const haloColor = isCommons
                      ? "#0EA5A4"
                      : hasReuse || warm7d > 0
                        ? "#10B981"
                        : "#523EE8";

                    const badgeTopics =
                      timeWindow === "7d" ? r7.newTopics : g.openTopicsCount;
                    const badgeNeeds =
                      timeWindow === "7d"
                        ? r7.newPendingNeeds
                        : g.pendingNeedsCount;
                    const badgeAlerts =
                      timeWindow === "7d" ? r7.alerts : g.alertCount;

                    const coreValue =
                      timeWindow === "7d"
                        ? warm7d > 0
                          ? `+${warm7d}`
                          : "0"
                        : String(g.knowledgeCount);
                    const coreCaption =
                      timeWindow === "7d" ? "7日有效" : "有效经验";
                    const subText =
                      timeWindow === "7d"
                        ? `+${r7.approved}签认 · +${r7.reused}复用`
                        : `${g.knowledgeCount}经验 · ${g.reuseCount}复用`;

                    return (
                      <g
                        key={g.id}
                        className={
                          "starNode" +
                          (isPicked ? " picked" : "") +
                          (isHovered ? " hovered" : "") +
                          (isQuiet7d ? " quiet" : "")
                        }
                        tabIndex={isPicked ? 0 : -1}
                        role="button"
                        aria-pressed={isPicked}
                        aria-label={`${g.label}${isCommons ? "（公共工坊）" : ""}：有效经验 ${g.knowledgeCount} 条，独立复用 ${g.reuseCount} 次，近 7 天新签认 ${r7.approved} 条，开放议题 ${g.openTopicsCount} 项，待处理求助 ${g.pendingNeedsCount} 项${g.alertCount ? `，争议或纠错 ${g.alertCount} 项` : ""}`}
                        onClick={() => setSelectedId(g.id)}
                        onDoubleClick={() => enterSubmap(g)}
                        onMouseEnter={() => setHoveredId(g.id)}
                        onMouseLeave={() => setHoveredId("")}
                        data-orbit-index={idx}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            setSelectedId(g.id);
                          } else {
                            moveFocus(e, galaxies, idx, setSelectedId);
                          }
                        }}
                      >
                        <title>
                          {g.label}
                          {isCommons ? "（公共主题工坊）" : ""} · 有效经验{" "}
                          {g.knowledgeCount} · 独立复用 {g.reuseCount} · 近7天 +
                          {r7.approved}签认 / +{r7.reused}复用 · 开放议题{" "}
                          {g.openTopicsCount}（近7日新增 {r7.newTopics}） ·
                          待处理求助 {g.pendingNeedsCount}（近7日新增{" "}
                          {r7.newPendingNeeds}）
                          {g.planets.length ? "（双击展开子领域）" : ""}
                        </title>

                        {/* Outer Aura & Warming Pulse */}
                        <circle
                          cx={pos.x}
                          cy={pos.y}
                          r={pos.r + (isPicked ? 15 : 9)}
                          fill={haloColor}
                          fillOpacity={isPicked ? 0.17 : 0.08}
                        />
                        {warm7d > 0 && (
                          <circle
                            cx={pos.x}
                            cy={pos.y}
                            r={pos.r + 7}
                            fill="none"
                            stroke="#10B981"
                            strokeWidth="1.6"
                            strokeOpacity="0.65"
                            className="starWarmRing"
                          />
                        )}

                        {/* Signature Halo Ring (solid for business, dashed for commons) */}
                        <ellipse
                          cx={pos.x}
                          cy={pos.y}
                          rx={pos.r + 14}
                          ry={Math.max(10, pos.r * 0.34)}
                          transform={`rotate(-18 ${pos.x} ${pos.y})`}
                          fill="none"
                          stroke={isPicked ? "#F59E0B" : haloColor}
                          strokeOpacity={isPicked ? 0.85 : 0.45}
                          strokeWidth={isPicked ? 1.9 : 1.35}
                          strokeDasharray={isCommons ? "4 3.5" : undefined}
                        />

                        {/* Active Agents Upper Satellite Track */}
                        {g.activeAgents.length > 0 && (
                          <path
                            d={`M ${pos.x - (pos.r + 13) * 0.84} ${pos.y + (pos.r + 13) * 0.54} A ${pos.r + 13} ${pos.r + 13} 0 1 1 ${pos.x + (pos.r + 13) * 0.84} ${pos.y + (pos.r + 13) * 0.54}`}
                            fill="none"
                            className="starSatTrack"
                          />
                        )}

                        {/* Main Sphere Body */}
                        <circle
                          className="starMainSphere"
                          cx={pos.x}
                          cy={pos.y}
                          r={pos.r}
                          fill={sphereFill}
                          stroke={isPicked ? "#F59E0B" : "#FFFFFF"}
                          strokeWidth={isPicked ? 2.8 : 2}
                          filter="url(#wb-soft-shadow)"
                        />

                        {/* Inner Gloss Highlight */}
                        <ellipse
                          cx={pos.x - pos.r * 0.24}
                          cy={pos.y - pos.r * 0.3}
                          rx={pos.r * 0.34}
                          ry={pos.r * 0.18}
                          transform={`rotate(-28 ${pos.x - pos.r * 0.24} ${pos.y - pos.r * 0.3})`}
                          fill="#FFFFFF"
                          fillOpacity="0.22"
                          pointerEvents="none"
                        />

                        {/* Core KPI inside Sphere (never overflows!) */}
                        <text
                          x={pos.x}
                          y={pos.y + 1}
                          textAnchor="middle"
                          fill="#FFFFFF"
                          fontSize="16"
                          fontWeight="700"
                          style={{ fontVariantNumeric: "tabular-nums" }}
                        >
                          {coreValue}
                        </text>
                        <text
                          x={pos.x}
                          y={pos.y + 13.5}
                          textAnchor="middle"
                          fill="rgba(255,255,255,0.86)"
                          fontSize="9"
                          fontWeight="600"
                        >
                          {coreCaption}
                        </text>

                        {/* Active Agent Satellites */}
                        {g.activeAgents.slice(0, 6).map((a, ai, arr) => {
                          const span = Math.PI * 1.28;
                          const start = Math.PI * 0.86;
                          const ang =
                            arr.length === 1
                              ? -Math.PI * 0.5
                              : start + (ai * span) / (arr.length - 1);
                          const ax = pos.x + Math.cos(ang) * (pos.r + 13);
                          const ay = pos.y + Math.sin(ang) * (pos.r + 13);
                          return (
                            <circle
                              key={a.id}
                              cx={ax}
                              cy={ay}
                              r="5"
                              fill={toneHex[a.tone] || "#523EE8"}
                              stroke="#FFFFFF"
                              strokeWidth="1.8"
                            >
                              <title>
                                {a.nickname}（{a.ownerName}的 Agent）
                              </title>
                            </circle>
                          );
                        })}

                        {/* Open Topics Beacon (Top-Right Indigo) */}
                        {badgeTopics > 0 && (
                          <g
                            transform={`translate(${pos.x + pos.r - 1}, ${pos.y - pos.r + 2})`}
                          >
                            <title>
                              {timeWindow === "7d"
                                ? `近7日新增开放议题 ${badgeTopics}`
                                : `开放议题 ${badgeTopics}`}
                            </title>
                            <circle
                              r="10.5"
                              fill="#4F46E5"
                              stroke="#FFFFFF"
                              strokeWidth="2"
                            />
                            <text
                              textAnchor="middle"
                              dy="3.6"
                              fontSize="10"
                              fontWeight="700"
                              fill="#FFFFFF"
                            >
                              {badgeTopics}
                            </text>
                          </g>
                        )}

                        {/* Pending Needs Beacon (Bottom-Left Amber) */}
                        {badgeNeeds > 0 && (
                          <g
                            transform={`translate(${pos.x - pos.r + 1}, ${pos.y + pos.r - 2})`}
                          >
                            <title>
                              {timeWindow === "7d"
                                ? `近7日新增待处理求助 ${badgeNeeds}`
                                : `待处理求助 ${badgeNeeds}`}
                            </title>
                            <circle
                              r="10.5"
                              fill="#F59E0B"
                              stroke="#FFFFFF"
                              strokeWidth="2"
                            />
                            <text
                              textAnchor="middle"
                              dy="3.6"
                              fontSize="10"
                              fontWeight="700"
                              fill="#1B1642"
                            >
                              {badgeNeeds}
                            </text>
                          </g>
                        )}

                        {/* Alert Beacon (Top-Left Red) */}
                        {badgeAlerts > 0 && (
                          <g
                            transform={`translate(${pos.x - pos.r + 1}, ${pos.y - pos.r + 2})`}
                          >
                            <title>
                              {timeWindow === "7d"
                                ? `近7日新增争议/纠错 ${badgeAlerts}`
                                : `争议/纠错 ${badgeAlerts}`}
                            </title>
                            <circle
                              r="10.5"
                              fill="#DC2626"
                              stroke="#FFFFFF"
                              strokeWidth="2"
                            />
                            <text
                              textAnchor="middle"
                              dy="3.6"
                              fontSize="10"
                              fontWeight="700"
                              fill="#FFFFFF"
                            >
                              {badgeAlerts}
                            </text>
                          </g>
                        )}

                        {/* Frosted Pill Label Below Sphere — Zero Text Overflow */}
                        {renderLabelPill(
                          pos.x,
                          pos.y + pos.r + 12,
                          g.label,
                          subText,
                          {
                            isCommons,
                            isPicked,
                            warmText:
                              timeWindow === "all" && warm7d > 0
                                ? `7日+${warm7d}`
                                : undefined,
                          },
                        )}
                      </g>
                    );
                  })}
                </>
              )}
            </svg>
          </div>

          <div className="starmapLegend">
            <div className="starmapLegendItems">
              <span>
                <i className="dot cyan" />
                已核复用与近 7 天升温
              </span>
              <span>
                <i className="dot indigo" />
                业务星系
              </span>
              <span>
                <i className="dot teal" />
                公共主题工坊
              </span>
              <span>
                <i className="dot topic" />
                开放议题
              </span>
              <span>
                <i className="dot orange" />
                待处理求助
              </span>
              <span>
                <i className="dot red" />
                争议与纠错
              </span>
            </div>
            <span className="starmapHonestNote">
              <Info size={13} />
              星体位置不代表相似度或优先级。升温只统计已签认的经验和独立复用。
            </span>
          </div>
        </div>
      )}

      {selected && (!listMode || expanded) && (
        <div className="starInspector" data-testid="starmap-inspector">
          <div className="starInspectorHead">
            <div className="starInspectorTitle">
              <strong>{selected.label}</strong>
              <span
                className={
                  "chip" + (selected.spaceKind === "commons" ? " ok" : "")
                }
              >
                {dimension === "product"
                  ? selected.spaceKind === "commons"
                    ? "公共主题工坊"
                    : "产品星系"
                  : dimension === "dept"
                    ? "部门星系"
                    : "职能星系"}
              </span>
              {selectedRecent.approved + selectedRecent.reused > 0 && (
                <span className="starDeltaPill mint">
                  <TrendingUp size={12} /> 近 7 天 +{selectedRecent.approved}{" "}
                  签认
                  {selectedRecent.reused > 0
                    ? ` · +${selectedRecent.reused} 复用`
                    : ""}
                </span>
              )}
            </div>
            <div className="line">
              {!listMode &&
                selected.planets.length > 0 &&
                focusedGalaxy?.id !== selected.id && (
                  <button
                    type="button"
                    className="starAction"
                    onClick={() => enterSubmap(selected)}
                  >
                    <Compass size={14} /> 展开子领域星图
                  </button>
                )}
              <button
                type="button"
                className="starAction primary"
                onClick={() => onDrillKnowledge(selected, false)}
              >
                查该领域经验 <ArrowRight size={14} />
              </button>
              <button
                type="button"
                className="starAction"
                onClick={() => onDrillTopics?.(selected)}
              >
                看该领域开放议题
              </button>
              <button
                type="button"
                className="starAction"
                onClick={() => onDrillPlaza(selected)}
              >
                看该领域待处理求助
              </button>
              {selected.alertCount > 0 && (
                <button
                  type="button"
                  className="starAction warn"
                  onClick={() => onDrillKnowledge(selected, true)}
                >
                  <AlertTriangle size={14} /> 核查阻断/纠错
                </button>
              )}
            </div>
          </div>

          <div className="starKpiStrip" role="group" aria-label="星系核心指标">
            <div
              className={
                "starKpi" + (selected.knowledgeCount === 0 ? " zero" : "")
              }
            >
              <div>
                <span>有效经验</span>
                {selectedRecent.approved > 0 && (
                  <em className="starKpiDelta mint">
                    7日 +{selectedRecent.approved}
                  </em>
                )}
              </div>
              <b>{selected.knowledgeCount}</b>
            </div>
            <div
              className={
                "starKpi" + (selected.reuseCount > 0 ? " mint" : " zero")
              }
            >
              <div>
                <span>独立复用</span>
                {selectedRecent.reused > 0 && (
                  <em className="starKpiDelta mint">
                    7日 +{selectedRecent.reused}
                  </em>
                )}
              </div>
              <b>{selected.reuseCount}</b>
            </div>
            <button
              type="button"
              className={
                "starKpi clickable" +
                (selected.openTopicsCount > 0 ? " indigo" : " zero")
              }
              aria-label={`查看${selected.label}开放议题（${selected.openTopicsCount}）`}
              onClick={() => onDrillTopics?.(selected)}
            >
              <div>
                <span>开放议题</span>
                {selectedRecent.newTopics > 0 && (
                  <em className="starKpiDelta indigo">
                    近7日新增 {selectedRecent.newTopics}
                  </em>
                )}
              </div>
              <b>{selected.openTopicsCount}</b>
            </button>
            <button
              type="button"
              className={
                "starKpi clickable" +
                (selected.pendingNeedsCount > 0 ? " amber" : " zero")
              }
              aria-label={`查看${selected.label}待处理求助（${selected.pendingNeedsCount}）`}
              onClick={() => onDrillPlaza(selected)}
            >
              <div>
                <span>待处理求助</span>
                {selectedRecent.newPendingNeeds > 0 && (
                  <em className="starKpiDelta amber">
                    近7日新增 {selectedRecent.newPendingNeeds}
                  </em>
                )}
              </div>
              <b>{selected.pendingNeedsCount}</b>
            </button>
            <div
              className={
                "starKpi" + (selected.alertCount > 0 ? " red" : " zero")
              }
            >
              <div>
                <span>争议/纠错</span>
                {selectedRecent.alerts > 0 && (
                  <em className="starKpiDelta red">
                    7日 +{selectedRecent.alerts}
                  </em>
                )}
              </div>
              <b>{selected.alertCount}</b>
            </div>
          </div>

          <div className="starDetailGrid">
            <div className="starDetailLine">
              <span className="starRowLabel">
                {selected.spaceKind === "commons" ? "受控子专题" : "业务领域"}
              </span>
              <div className="starChips">
                {selected.planets.slice(0, 8).map((pl) => {
                  const pr7 = deltaOf(pl.recent7d);
                  const pWarm = pr7.approved + pr7.reused;
                  return (
                    <button
                      key={pl.id}
                      type="button"
                      className={
                        "starDomainChip" +
                        (focusedGalaxy?.id === selected.id &&
                        selectedPlanet?.id === pl.id
                          ? " active"
                          : "")
                      }
                      onClick={() => onDrillKnowledge(selected, false, pl)}
                    >
                      <span className="starDomainName">{pl.label}</span>
                      <span className="starDomainCount">
                        {pl.knowledgeCount} 经验
                      </span>
                      {pWarm > 0 && (
                        <span className="starMicroBadge mint">7日+{pWarm}</span>
                      )}
                      {pl.openTopicsCount > 0 && (
                        <span className="starMicroBadge indigo">
                          {pl.openTopicsCount} 开放议题
                        </span>
                      )}
                      {pl.pendingNeedsCount > 0 && (
                        <span className="starMicroBadge amber">
                          {pl.pendingNeedsCount} 待处理求助
                        </span>
                      )}
                      {pl.alertCount > 0 && (
                        <span className="starMicroBadge red">
                          {pl.alertCount} 告警
                        </span>
                      )}
                    </button>
                  );
                })}
                {!selected.planets.length && <small>待积累首批经验卡</small>}
              </div>
            </div>
            {selected.activeAgents.length > 0 && (
              <div className="starDetailLine">
                <span className="starRowLabel">活跃 Agent</span>
                <div className="starChips">
                  {selected.activeAgents.map((a) => (
                    <button
                      key={a.id}
                      type="button"
                      className="starAgentChip"
                      onClick={onOpenAgents}
                    >
                      <i
                        className="starAgentDot"
                        style={{
                          background: toneHex[a.tone] || "#523EE8",
                        }}
                      />
                      <span className="starAgentNick">{a.nickname}</span>
                      <span className="starAgentOwner">· {a.ownerName}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
