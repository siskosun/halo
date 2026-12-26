import { hash, need, type Item } from "./model.ts";

const past =
  /昨日|昨天|前天|上周|上月|上次|上期|曾经|去年|历史|当时|此前|原先|\d{4}[-年/]\d{1,2}[-月/]\d{1,2}/;
const current = /当前|现在|目前|即时|实时|线上|此刻|最新|今天|今日|现行|当期/;
const changeable =
  /灰度|实时|当前值|现值|在线人数|当[前期].{0,12}(?:比例|比率|占比|数值|进度|配置|状态)/;
const method =
  /怎么查|如何查|怎样查|哪里查|在哪查|查询方式|查询步骤|查询方法|查法|核验方法|怎么核对|如何核对|如何核验|怎样核验|怎么验证|操作流程|查询入口/;
const example =
  /示例|例子|例如|举例|比如|假[设如]|样例|仅演示|模拟|演示值|占位|譬如|如[：:]|对照样本/;
const negative =
  /不得|禁止|不能|不应|不使用|不可|不允许|不采用|并非|不是|排除|无效|不适用|勿用|严禁|不按|禁用|不要|未采用|不能用/;
const inactive =
  /已(?:经)?(?:废弃|下线|回滚|撤回|停止|取消|关闭|停用|失效|过期|作废|撤销)|未(?:开启|生效|启用)|不再生效/;
const pending =
  /未确认|不确定|待[定核查]|未知|尚无|未[知明定核]|不明确|无结论|无依据|未提供|待确认|待补|无法确认/;
const key =
  /\b(?:[a-zA-Z][a-zA-Z0-9_.]*_(?:id|ID)|[a-zA-Z][a-zA-Z0-9_]*(?:Id|ID))\b/;
const metric =
  /灰度|转化|退款|留存|退出|付费|在线人数|成功率|失败率|崩溃|覆盖率|到达率|漏报|成交/;
const measurement =
  /比例|比率|占比|率|人数|金额|数量|配置|状态|进度|数值|多少|当前值|现值|上线情况|[％%]/;
const valueQuestion =
  /多少|几成|具体值|具体比例|百分之几|当前值|实时值|现值|是多少|报出|给出.{0,5}(?:数值|比例)/;
const percent =
  /\d+(?:\.\d+)?\s*(?:%|％|个百分点)|百分之[零一二三四五六七八九十百\d]+/g;

export type UseKind = "history" | "current" | "method" | "stable";
export function useKind(q: string): UseKind {
  if (method.test(q) && !valueQuestion.test(q)) return "method";
  if (current.test(q) || (changeable.test(q) && !past.test(q)))
    return "current";
  return past.test(q) ? "history" : "stable";
}
export const restrictedUse = (x: Item) =>
  x.knowledgeUse === "method" ||
  x.knowledgeUse === "snapshot" ||
  changeable.test(x.body) ||
  ((past.test(x.body) || current.test(x.body)) &&
    (measurement.test(x.body) || /[为是约]\s*\d/.test(x.body))) ||
  /仅供历史|仅适用于当[日时]|仅供回顾/.test(x.limits || "");

export function liveObservation(x: Item, now: number) {
  return (
    x.knowledgeUse === "snapshot" &&
    [x.from, x.until, x.observedAt].every(Number.isSafeInteger) &&
    x.from <= x.observedAt &&
    x.observedAt <= now &&
    now < x.until &&
    !/仅供历史|仅供回顾/.test(x.limits || "")
  );
}

// Inherit time and example markers within a sentence, never across a full stop.
// Exclusions and verification instructions cannot supply a positive measurement.
function clauses(text: string) {
  return text.split(/[。！？；;\n]/).flatMap((sentence) => {
    let time = "",
      sample = false;
    return sentence.split(/[，,]|(?:但是|但|而是|实际采用的是)/).map((part) => {
      if (example.test(part)) sample = true;
      if (/实际|实测|正式|确认采用/.test(part) && !example.test(part))
        sample = false;
      const tag = part.match(past)?.[0];
      const at = tag || (current.test(part) ? "current" : time);
      // A caveat may refer back to the preceding observation. Its timestamp
      // cannot qualify a later, otherwise undated assertion.
      time =
        sample ||
        inactive.test(part) ||
        negative.test(part) ||
        pending.test(part)
          ? ""
          : at;
      // A new assertion must name its own object. Never inherit an object
      // from "A pending, B 30%" even when B is outside the vocabulary.
      return { part, time: at, sample };
    });
  });
}
function normalizeDate(v: string) {
  const date = v.match(/^(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})$/);
  return date
    ? [date[1], Number(date[2]), Number(date[3])].join("-")
    : v.replace("昨天", "昨日");
}
function subjectOf(q: string) {
  const known = q.match(metric)?.[0];
  if (known) return known;
  // For unknown measures, only accept a literal same-subject assertion.
  return q
    .replace(new RegExp(current, "g"), "")
    .replace(new RegExp(past, "g"), "")
    .replace(/^(?:请问|核对|查询|请核实)/, "")
    .match(
      /[\p{L}\p{N}_]{1,24}?(?:比例|比率|占比|率|人数|金额|数量|进度|配置|状态)/u,
    )?.[0];
}
function assertsValue(part: string, subject: string) {
  const pos = part.lastIndexOf(subject);
  if (pos < 0) return false;
  const after = part.slice(pos + subject.length);
  // The predicate between the subject and value is a closed grammar. An
  // unrelated measure (including an unknown one) cannot occupy this slot.
  return /^\s*(?:的)?(?:比例|比率|占比|概率|份额|数量|人数|金额|进度|配置|状态|率|数|值)?\s*(?:为|是|达|约|达到|[:：=])?\s*(?:\d|百分之|已开启|已关闭|已启用|已停用)/.test(
    after,
  );
}
export function answerScope(q: string, x: Item, now: number) {
  const kind = useKind(q);
  const restricted = restrictedUse(x) || currentValueQuestion(q);
  const requested = subjectOf(q);
  const history = q.match(past)?.[0];
  const body = clauses(x.body);
  const constraints = [
    ...body,
    ...clauses(x.limits || ""),
    ...clauses(x.exceptions || ""),
  ];
  const targetTime = kind === "history" ? history : "current";
  const sameTime = (time: string) =>
    !!targetTime && normalizeDate(time) === normalizeDate(targetTime);
  // A closed switch can answer a status question, never prove a percentage.
  const statusOnly =
    /状态|是否已?(?:关闭|停用)/.test(q) &&
    !valueQuestion.test(q) &&
    !/比例|比率|占比|人数|金额|数量/.test(q);
  const invalidated = (part: string) =>
    inactive.test(part) &&
    !(
      statusOnly &&
      /已(?:关闭|停用)\s*$/.test(part) &&
      !/\d|百分之/.test(part)
    );
  const unresolvedValue =
    restricted &&
    (kind === "current" || kind === "history") &&
    constraints.some(
      ({ part, time, sample }) =>
        !sample &&
        (!time || sameTime(time)) &&
        (pending.test(part) || invalidated(part)) &&
        (!requested || part.includes(requested) || !subjectOf(part)),
    );
  const parts = body
    .filter(({ part, time, sample }) => {
      if (unresolvedValue) return false;
      if (
        restricted &&
        kind === "current" &&
        (time !== "current" || !requested || !assertsValue(part, requested))
      )
        return false;
      if (
        restricted &&
        kind === "history" &&
        requested &&
        !assertsValue(part, requested)
      )
        return false;
      if (
        sample ||
        pending.test(part) ||
        invalidated(part) ||
        negative.test(part) ||
        /[?？]|是否|能否/.test(part)
      )
        return false;
      if (kind === "history" && restricted) return sameTime(time);
      return !time || time === "current";
    })
    .map((v) => v.part);
  const values = parts.flatMap((part) => part.match(percent) || []);
  const hasValue =
    values.length > 0 ||
    parts.some((p) =>
      /(?:人数|数量|金额|数值|配置|进度|退款数|状态|当[前期]|昨日|昨天)\s*(?:为|是|达|约|:|：)?\s*\d+|\d+\s*(?:人|件|元|笔|个)|已(?:开启|关闭|启用|停用)/.test(
        p,
      ),
    );
  const namedKey = q.match(key)?.[0];
  const asksPermission =
    !!namedKey &&
    /可否|可以|能否|是否|允许|禁止|不得|能用|可用|能用吗|使用.+吗/.test(q);
  const forbiddenKeys = new Set(
    constraints.flatMap(({ part, sample }) =>
      !sample && negative.test(part)
        ? (part.match(new RegExp(key, "g")) ?? [])
        : [],
    ),
  );
  const answer = (label: string, pattern: RegExp) => {
    if (
      (x.knowledgeUse === "method" || x.kind === "method") &&
      kind !== "method"
    )
      return false;
    if (label === "去重键") {
      if (asksPermission && forbiddenKeys.has(namedKey!)) return true;
      const keys = parts.flatMap((part) => {
        const k =
          part.match(key)?.[0] ??
          part.match(/(?:按|去重键[为是：: ])\s*([a-zA-Z][\w.]*)/)?.[1];
        if (
          !k ||
          !/去重|唯一键|主键|distinct/i.test(part) ||
          !pattern.test(part)
        )
          return [];
        return [...part.matchAll(new RegExp(key, "g"))]
          .map((m) => m[0])
          .concat(k)
          .filter((k) => !forbiddenKeys.has(k));
      });
      return (
        new Set(keys).size === 1 && (!asksPermission || keys[0] === namedKey)
      );
    }
    if (label === "时区") {
      const zones = parts
        .flatMap((part) => part.match(new RegExp(pattern, "gi")) ?? [])
        .map((z) =>
          z
            .toUpperCase()
            .replace(
              /北京时间|亚洲上海|ASIA\/SHANGHAI|东八区|(?:UTC|GMT)\+0?8(?::?00)?$/,
              "UTC+8",
            )
            .replace("GMT", "UTC"),
        );
      return new Set(zones).size === 1;
    }
    if (label === "具体比率")
      return (
        (!restricted || kind === "history" || liveObservation(x, now)) &&
        new Set(values.map((v) => v.replace(/\s/g, ""))).size === 1
      );
    return parts.some((part) => pattern.test(part));
  };
  const missing: string[] = [];
  if (kind === "method") {
    if (
      !/查询|查看|打开|核对|复核|读取|拉取|访问|比对|检查|执行/.test(
        [x.body, x.verify].join(" "),
      )
    )
      missing.push("查法");
  } else if (restricted) {
    if (kind === "history") {
      if (!hasValue) missing.push("历史观测");
    } else if (kind !== "current" || !liveObservation(x, now) || !hasValue)
      missing.push("当期观测");
  }
  return {
    kind,
    answer,
    missing,
    asksPermission,
    restricted,
    needsRatio:
      kind !== "method" &&
      /灰度|占比|比率|比例/.test(q) &&
      (valueQuestion.test(q) || (restricted && /比例|占比|比率/.test(q))),
  };
}

export function usageProof(x: Item, t: Item, kind: UseKind) {
  return {
    kind,
    version: x.version,
    observedAt: x.observedAt ?? null,
    context: hash(
      JSON.stringify([
        x.id,
        t.id,
        t.purpose,
        t.stage,
        x.from,
        x.until,
        x.knowledgeUse,
      ]),
    ),
  };
}
function currentValueQuestion(q?: string) {
  return (
    !!q &&
    useKind(q) === "current" &&
    (measurement.test(q) || changeable.test(q))
  );
}
export function requiresCurrent(t: Item, purpose?: string) {
  return currentValueQuestion(t.purpose) || currentValueQuestion(purpose);
}
export const USAGE_VERSION = 1;
export function validUsage(x: Item, t: Item, r: Item, now: number) {
  if (!r.usage && !r.usageVersion) return !x.knowledgeUse;
  if (!restrictedUse(x) && !requiresCurrent(t, r.purpose) && !r.usage)
    return true;
  const u = r.usage;
  return (
    !!u &&
    ["history", "current", "method"].includes(u.kind) &&
    u.version === x.version &&
    u.context === usageProof(x, t, u.kind).context &&
    u.observedAt === (x.observedAt ?? null) &&
    (u.kind === "current"
      ? liveObservation(x, now)
      : !requiresCurrent(t, r.purpose))
  );
}
export const usageRequiredHint =
  "用途或时点未经核实，请用新请求号（request）带完整问题重新取用";
export function requireUsage(x: Item, t: Item, r: Item, now: number) {
  need(validUsage(x, t, r, now), usageRequiredHint, 409, "usage_required");
}
