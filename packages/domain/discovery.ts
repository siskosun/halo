import {
  check,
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
import { search, isBlindIsolated } from "./knowledge.ts";
import { active, available, rules } from "./routing.ts";
import { canRead, blind } from "./community.ts";
import { compileQuery } from "./chinese.ts";

function publicScope(s: State, c: Ctx) {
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
function publicCards(s: State, c: Ctx, b: Obj) {
  const { spaces, allowed } = publicScope(s, c);
  const hits = spaces.flatMap((product) =>
    search(s, c, { id: "", product, release: "通用" },
      { query: b.query, subtopic: b.subtopic }, true, true)
  );
  return hits
    .filter(({ x, usable }) => usable && allowed(x) && !isBlindIsolated(s, c, x)
      // Legacy discovery must stay within inspect_knowledge visibility.
      && (!c.legacyPublicRead || isVisibleShareClaim(s, x))
      && (SAFE_COMMONS_KINDS as readonly string[]).includes(x.kind))
    .map((hit) => {
      const { x } = hit;
      const products = new Set<string>([x.product]);
      if (!c.task) {
        for (const id of x.relatedSpaces ?? []) {
          if (spaces.includes(id) && (x.state === "active" ||
            (isLightShare(s, id) && !s.policies[id].moderate))) products.add(id);
        }
      }
      return { ...hit, products };
    });
}

export function publicCounts(s: State, c: Ctx) {
  const counts = new Map<string, number>();
  for (const { products } of publicCards(s, c, {})) {
    for (const id of products) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

// Discovery is a read-only public summary. It never creates a task, an invitation or a citation.
export function discover(s: State, c: Ctx, op: string, b: Obj) {
  check(!hasLocalPathLeak(b), "公共查询请先移除本机路径和仓库地址");
  if (op === "search_commons") {
    return publicCards(s, c, b)
      .filter(({ products }) => !b.product || products.has(b.product))
      .sort((a, b) => b.score - a.score || b.x.at - a.x.at)
      .slice(0, b.limit)
      .map(({ x, hasDispute }) => {
        const direct = isLightShare(s, x.product);
        return {
          id: x.id,
          series: x.series,
          product: x.product,
          release: x.release,
          subtopic: x.subtopic,
          title: x.neutralTitle || (direct ? x.body : x.subtopic),
          shareTier: x.state === "active" ? "verified" : "shared",
          hasDispute,
          can_cite: false,
          url: "/k/" + x.series,
          ...(direct
            ? { body: x.body, limits: x.limits, verify: x.verify }
            : {}),
        };
      });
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
