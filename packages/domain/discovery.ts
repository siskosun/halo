import {
  check,
  Problem,
  type Ctx,
  type Item,
  type Obj,
  type State,
  values,
  sees,
  sensitive,
} from "./model.ts";
import {
  hasLocalPathLeak,
  isOpenCommons,
  visibleSpacesFor,
  SAFE_COMMONS_KINDS,
} from "./commons.ts";
import { isLightShare, isVisibleShareClaim } from "./share-mode.ts";
import { search, readable, createSearchShared } from "./knowledge.ts";
import { active, available, rules } from "./routing.ts";
import { canRead, blind } from "./community.ts";
import { compileQuery } from "./chinese.ts";

export function publicScope(s: State, c: Ctx) {
  const spaces = visibleSpacesFor(s, c, {
    includeBusiness: false,
    includeArchived: false,
  }).filter((k) => isOpenCommons(s, k) && !s.policies[k].frozen);
  const allowed = (x: Item) =>
    spaces.includes(x.product) &&
    sees(c, x) &&
    !x.group &&
    !x.privateTo &&
    !x.restricted &&
    !x.limitedInputs?.length;
  return { spaces, allowed };
}

// A cross-listed card can be found in several spaces, but only once in each.
// Keep the visibility and cross-listing rules identical for counts and searches.
export function publicCards(s: State, c: Ctx, b: Obj) {
  const { spaces, allowed } = publicScope(s, c);
  const shared = createSearchShared(s, c);
  const hits = spaces.flatMap((product) =>
    search(s, c, { id: "", product, release: "通用" },
      { query: b.query, subtopic: b.subtopic }, true, true, shared)
  );
  const byId = new Map<string, { hit: (typeof hits)[number]; products: Set<string> }>();
  for (const hit of hits) {
    const { x, usable } = hit;
    if (!usable || !allowed(x) || shared.blind(x)) continue;
    // Legacy discovery must stay within inspect_knowledge visibility.
    if (c.legacyPublicRead && !isVisibleShareClaim(s, x)) continue;
    if (!(SAFE_COMMONS_KINDS as readonly string[]).includes(x.kind)) continue;
    const products = new Set<string>([x.product]);
    if (!c.task) {
      for (const id of x.relatedSpaces ?? []) {
        if (spaces.includes(id) && (x.state === "active" ||
          (isLightShare(s, id) && !s.policies[id].moderate))) products.add(id);
      }
    }
    const prev = byId.get(x.id);
    if (prev) {
      for (const id of products) prev.products.add(id);
    } else {
      byId.set(x.id, { hit, products });
    }
  }
  return [...byId.values()].map(({ hit, products }) => ({ ...hit, products }));
}

type CommonsView = "card" | "deep" | undefined;

function shareTierOf(x: Item): "verified" | "shared" {
  return x.state === "active" ? "verified" : "shared";
}

function legacyCard(s: State, x: Item, hasDispute: boolean) {
  const direct = isLightShare(s, x.product);
  return {
    id: x.id,
    series: x.series,
    product: x.product,
    release: x.release,
    subtopic: x.subtopic,
    title: x.neutralTitle || (direct ? x.body : x.subtopic),
    shareTier: shareTierOf(x),
    hasDispute,
    can_cite: false,
    url: "/k/" + x.series,
    ...(direct ? { body: x.body, limits: x.limits, verify: x.verify } : {}),
  };
}

function commonsCardView(s: State, x: Item, hasDispute: boolean) {
  const base = {
    id: x.id,
    series: x.series,
    version: x.version,
    product: x.product,
    release: x.release,
    ...(x.subtopic ? { subtopic: x.subtopic } : {}),
    kind: x.kind,
    shareTier: shareTierOf(x),
    hasDispute,
    ...(x.counter ? { hasCounter: true } : {}),
  };
  if (isLightShare(s, x.product)) {
    return {
      ...base,
      body: x.body,
      limits: x.limits,
      ...(x.neutralTitle && x.neutralTitle !== x.body ? { title: x.neutralTitle } : {}),
      ...(x.capsule?.stack ? { stack: x.capsule.stack } : {}),
    };
  }
  return {
    ...base,
    title: x.neutralTitle || x.subtopic,
    ...(x.scenario ? { scenario: x.scenario } : {}),
  };
}

function commonsDeepView(s: State, c: Ctx, x: Item, hasDispute: boolean) {
  const base = {
    id: x.id,
    series: x.series,
    version: x.version,
    product: x.product,
    ...(x.subtopic ? { subtopic: x.subtopic } : {}),
    state: x.state,
    shareTier: shareTierOf(x),
    hasDispute,
  };
  if (!isLightShare(s, x.product)) return { ...base, directRead: false };
  const sources = (x.refs || [])
    .map((r: string) => s.evidence[r])
    .filter((e: Item | undefined): e is Item => !!e && readable(c, e))
    .map((e: Item) => ({ id: e.id, source: e.source, revision: e.revision, live: e.live !== false }));
  return {
    ...base,
    directRead: true,
    verify: x.verify,
    ...(x.trigger ? { trigger: x.trigger } : {}),
    ...(x.exceptions ? { exceptions: x.exceptions } : {}),
    ...(x.counter ? { counter: x.counter } : {}),
    ...(x.checkGuide?.length ? { checkGuide: x.checkGuide } : {}),
    ...(x.checkAssets?.length ? { checkAssets: x.checkAssets } : {}),
    ...(x.capsule ? { capsule: x.capsule } : {}),
    sources,
  };
}

function encodeCursor(x: Item): string {
  return Buffer.from(JSON.stringify({ at: Number(x.at || 0), id: x.id }), "utf8").toString("base64url");
}

export function decodeCursor(raw: string): { at: number; id: string } {
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      parsed &&
      typeof parsed === "object" &&
      Number.isFinite(parsed.at) &&
      parsed.at >= 0 &&
      typeof parsed.id === "string" &&
      parsed.id.length > 0 &&
      parsed.id.length <= 200
    ) {
      return { at: parsed.at, id: parsed.id };
    }
  } catch {}
  throw new Problem(400, "无效的分页游标", "invalid_cursor");
}

export function publicCounts(s: State, c: Ctx) {
  const projected = (s as Obj).spaceStats?.discoverableClaims as Map<string, number> | undefined;
  if (projected) return projected;
  const counts = new Map<string, number>();
  for (const { products } of publicCards(s, c, {})) {
    for (const id of products) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

export type BrowsePage = { ids: Set<string>; total: number; more: boolean };
export const commonsLimit = (b: Obj): number =>
  b.limit ?? (b.series?.length ? Math.min(30, b.series.length) : 10);
export const browseOrder = (a: Item, b: Item) =>
  Number(b.at || 0) - Number(a.at || 0) || a.id.localeCompare(b.id);

// Discovery is a read-only public summary. It never creates a task, an invitation or a citation.
export function discover(s: State, c: Ctx, op: string, b: Obj) {
  check(!hasLocalPathLeak(b), "公共查询请先移除本机路径和仓库地址");
  if (op === "search_commons") {
    const limit = commonsLimit(b);
    const view = b.view as CommonsView;
    const isBrowse = b.mode === "browse" || b.cursor !== undefined;
    const cursor = b.cursor !== undefined ? decodeCursor(String(b.cursor)) : undefined;
    const project = (x: Item, hasDispute: boolean) =>
      view === "card"
        ? commonsCardView(s, x, hasDispute)
        : view === "deep"
          ? commonsDeepView(s, c, x, hasDispute)
          : legacyCard(s, x, hasDispute);
    const topic = b.topic ? s.topics[b.topic] : undefined;
    const topicRefs = new Set<string>(topic?.refs || []);
    const pool = publicCards(s, c, b).filter(({ x, products }) =>
      (!b.product || products.has(b.product)) &&
      (!b.series?.length || b.series.includes(x.series) || b.series.includes(x.id)) &&
      (!b.topic || (
        x.topic === b.topic ||
        (topicRefs.size > 0 && (x.refs || []).some((r: string) => topicRefs.has(r)))
      ))
    );
    if (isBrowse) {
      const projected = (s as Obj).browsePage as BrowsePage | undefined;
      const sorted = pool
        .filter(({ x }) => !projected || projected.ids.has(x.id))
        .sort((a, b) => browseOrder(a.x, b.x));
      const remaining = cursor
        ? sorted.filter(({ x }) => browseOrder(x, cursor) > 0)
        : sorted;
      const windowRows = remaining.slice(0, limit + 1);
      const page = windowRows.slice(0, limit);
      const nextCursor =
        (projected?.more ?? windowRows.length > limit) && page.length
          ? encodeCursor(page[page.length - 1].x)
          : null;
      return {
        items: page.map(({ x, hasDispute }) => project(x, hasDispute)),
        nextCursor,
        total: projected?.total ?? sorted.length,
      };
    }
    const verified = (x: Item) => Number(x.state === "active");
    const ranked = [...pool].sort(
      (a, b) =>
        b.score - a.score ||
        verified(b.x) - verified(a.x) ||
        b.x.at - a.x.at ||
        a.x.id.localeCompare(b.x.id),
    );
    const items = ranked
      .slice(0, limit)
      .map(({ x, hasDispute }) => project(x, hasDispute));
    if (b.withMeta) {
      const poolTruncated = Boolean(
        (s as unknown as { searchMeta?: { poolTruncated?: boolean } }).searchMeta?.poolTruncated,
      );
      const truncated = ranked.length > limit || poolTruncated;
      return {
        items,
        truncated,
        returned: items.length,
        limit,
        hint: truncated
          ? "结果已截断，请缩小 query 关键词或补充 product/subtopic 后再查。未返回不表示库里没有。"
          : undefined,
      };
    }
    return items;
  }
  const { allowed } = publicScope(s, c);
  const target = (x: Item) =>
    allowed(x) &&
    (!b.product || b.product === x.product) &&
    (!b.subtopic || x.subtopic === b.subtopic);
  const match = compileQuery(b.query);
  const rows: Obj[] = [];
  const safe = (text: string) =>
    !!text && !sensitive(text) && !hasLocalPathLeak(text);
  const visible = (q: Item) =>
    q &&
    q.visibility !== "direct" &&
    allowed(q) &&
    q.state === "open" &&
    !q.important &&
    !q.rejected &&
    !q.invite?.length &&
    !q.refs?.length &&
    !blind(s, c, q) &&
    (!c.task || canRead(s, c, q));
  const linked = new Set<string>();
  for (const n of values(s.needs)) {
    if (
      !target(n) ||
      n.visibility !== "open" ||
      !(n.openNow || n.stage >= 3) ||
      !rules(s, n.product).matching ||
      !active(s, n, c.now) ||
      n.claim ||
      n.prior ||
      n.refs?.length ||
      !available(s, c, n) ||
      (n.topic && !visible(s.topics[n.topic])) ||
      !safe(n.brief) ||
      (c.task && n.task !== c.task)
    )
      continue;
    if (n.topic) linked.add(n.topic);
    rows.push({
      id: n.id,
      kind: "need",
      title: n.brief,
      product: n.product,
      release: n.release,
      subtopic: n.subtopic,
      at: n.at,
      topic: n.topic,
    });
  }
  for (const q of values(s.topics)) {
    if (
      !target(q) ||
      !visible(q) ||
      linked.has(q.id) ||
      q.title?.startsWith("个人锦囊 · ") ||
      !safe(q.title)
    )
      continue;
    rows.push({
      id: q.id,
      kind: "question",
      title: q.title,
      product: q.product,
      release: q.release,
      subtopic: q.subtopic,
      at: q.at,
      canReadThread:
        canRead(s, c, q) && !!(c.web || c.actions?.includes("read_thread")),
    });
  }
  return rows
    .filter((x) => !b.query || match([x.title, x.subtopic || ""]).score > 0)
    .sort((a, b) => b.at - a.at)
    .slice(0, b.limit);
}
