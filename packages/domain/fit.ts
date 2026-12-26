import { type Item, type State } from "./model.ts";
import { compileQuery, queryFitsContext } from "./chinese.ts";
import { answerScope } from "./answer-scope.ts";
import { unresolved } from "./knowledge.ts";
import { evaluateMetricContract, type ContractCheckResult } from "./metrics.ts";
// A topic hit is insufficient when the question requests a particular measurement.
// Inspect only authorized claim text. Titles, aliases and unrelated numbers cannot supply an answer.
const requests: [RegExp, RegExp, string][] = [
  [
    /多久|多长时间|几(分|秒|天|日|周|个月|小时)|多少(分|秒|天|日|周|个月|小时)|有效期|保留时间/,
    /([零一二两三四五六七八九十百半\d]+(\.\d+)?\s*(分钟|个月|小时|秒|毫秒|天|日|周|年)|永久|无限期|不过期|当日|当天|次日)/,
    "时长",
  ],
  [
    /哪天|哪日|几月|几号|何时|什么时候|日期|几点/,
    /([\d一二三四五六七八九十]+[年月日点]|\d{1,2}[-/]\d{1,2}|次日|当天|即时|周[一二三四五六日])/,
    "日期",
  ],
  [
    /时区|切天|按哪个时区|结算时区/,
    /((?:UTC|GMT)(?:[+-]\d{1,2}(?::?\d{2})?)?|东[一二三四五六七八九十\d]+区|西[一二三四五六七八九十\d]+区|北京时间|太平洋时间|美东时间|Asia\/Shanghai|美国东部时间)/i,
    "时区",
  ],
  [
    /去重键|去重字段|唯一键|按什么去重|如何去重|哪个键|哪个字段去重|去重用什么/,
    /(去重键|去重字段|唯一键|主键|按\s*[a-zA-Z0-9_.-]+\s*去重|按[^，。；]{1,12}去重|order_id|transaction_id|user_id|device_id|receipt_id|distinct)/i,
    "去重键",
  ],
  [
    /(工单|修复单|单号|编号|票号|链接|网址|地址)(号|编号|是|在哪|$|[？?])|哪[张个]工单/,
    /(https?:\/\/|[\w-]*(单号|工单|编号|地址|链接)[^。]{0,15}[a-z0-9]{2})/i,
    "定位信息",
  ],
  [
    /多少(次|个|笔|人|枚|份|件|积分|碎片|条|张)|几(笔|次|人|个|张|份|条)|数量上限/,
    /[\d一二两三四五六七八九十百]+\s*(次|位|个|笔|人|枚|份|积分|碎片|条|张|件)|不限次数/,
    "数量",
  ],
  [
    /(多少钱|金额|价格|单价|几元)/,
    /[\d一二两三四五六七八九十百]+(\.\d+)?\s*(元|块|万)|免费/,
    "金额",
  ],
  [
    /(百分之几|多少个百分点|比例是多少|比率是多少)/,
    /\d+(\.\d+)?\s*(%|％|个百分点)|百分之/,
    "具体比率",
  ],
  [
    /谁负责|负责人|找谁|哪位|哪个团队/,
    /负责人|责任人|[团队部]负责|由.{2,12}处理/,
    "负责人",
  ],
];
const anchorFiller = new Set(
  Array.from(
    "什么怎么怎样如何哪个哪些多少是否能否可以以及还有并且同时请问需要应该还是或者的了着过在有是按与和为对",
  ),
);
function hasSubjectAnchor(query: string, fields: string[]): boolean {
  const joined = fields.join(" ").toLowerCase();
  const hits = new Set<string>();
  const chars = Array.from(query);
  for (let i = 0; i < chars.length - 1; i++) {
    const a = chars[i],
      b = chars[i + 1];
    if (
      /\p{Script=Han}/u.test(a) &&
      /\p{Script=Han}/u.test(b) &&
      !anchorFiller.has(a) &&
      !anchorFiller.has(b)
    ) {
      const pair = a + b;
      if (joined.includes(pair)) hits.add(pair);
    }
  }
  for (const m of query.toLowerCase().matchAll(/[a-z0-9][a-z0-9._-]{2,}/g)) {
    if (joined.includes(m[0])) hits.add(m[0]);
  }
  return hits.size >= 2;
}
export type Answerability = "inspect" | "partial" | "gap";
export function assess(query: string, x: Item, s: State, now = Date.now()) {
  const scope = answerScope(query, x, now);
  const covered: string[] = [];
  const missing = scope.missing;
  let requestedMatched = 0;
  for (const [q, a, label] of requests) {
    if (
      !q.test(query) &&
      !(label === "去重键" && scope.asksPermission) &&
      !(label === "具体比率" && scope.needsRatio)
    )
      continue;
    if (scope.answer(label, a)) {
      covered.push(label);
      requestedMatched++;
    } else {
      missing.push(label);
    }
  }
  const contextOk = queryFitsContext(query, x.product, x.release, s.policies);
  if (contextOk) covered.push("产品与版本");
  else missing.push("产品或版本");
  const disputed = unresolved(s, x.id);
  if (disputed) missing.push("争议待复核");
  const capsuleFields = x.capsule
    ? [
        x.capsule.subtopic,
        x.capsule.stack,
        x.capsule.symptom,
        ...(x.capsule.deadEnds || []),
        x.capsule.beforeAfter || "",
      ]
    : [];
  const fields = [
    x.body,
    x.limits || "",
    x.exceptions || "",
    x.verify || "",
    x.neutralTitle || "",
    x.scenario || "",
    x.subtopic || "",
    ...capsuleFields,
    ...x.aliases,
  ];
  const fullTopicOk = compileQuery(query)(fields).score > 0;
  const topicOk =
    fullTopicOk || (requestedMatched > 0 && hasSubjectAnchor(query, fields));
  if (topicOk) covered.push("主题依据");
  else missing.push("主题依据");

  let contractCheck: ContractCheckResult | undefined;
  if (x.metricContract) {
    const policy = s.policies[x.product];
    contractCheck = evaluateMetricContract(
      x.metricContract,
      policy?.metrics,
      policy?.contractMode ?? "shadow",
    );
  }

  const hardGap = !contextOk || disputed || !topicOk;
  const answerability: Answerability = !missing.length
    ? "inspect"
    : !hardGap && requestedMatched > 0
      ? "partial"
      : "gap";

  return {
    id: x.id,
    version: x.version,
    usageKind: scope.kind,
    fit: missing.length ? ("gap" as const) : ("inspect" as const),
    answerability,
    covered,
    missing,
    ...(contractCheck ? { contractCheck } : {}),
    reason: !missing.length
      ? "请对照原文、限制和例外确认能否直接作答，尚未核实适用性"
      : answerability === "partial"
        ? "已覆盖" +
          covered.join("、") +
          "，但缺少" +
          missing.join("、") +
          "，可保留已核实部分并仅对缺口补证"
        : "缺少" + missing.join("、") + "，请先补证",
  };
}
