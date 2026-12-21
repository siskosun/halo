import { pinyin } from "pinyin-pro";

// 仅用于找候选。词表中的相关说法不能作为同因、同口径或可直接引用的证明。
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
const data = readFileSync(
  new URL("./dictionary.json", import.meta.url),
  "utf8",
);
const builtInRows: string[][] = JSON.parse(data);
export const DEFAULT_EXTRA_DICTIONARY_PATH = fileURLToPath(
  new URL("../../config/dictionary.local.json", import.meta.url),
);
export function loadDictionary(rows: string[][]) {
  const table = new Map<string, string>();
  for (const group of rows) {
    if (!Array.isArray(group) || !group.length) throw Error("空词条");
    const [canonical, ...aliases] = group.map((t) => {
      if (typeof t !== "string") throw Error("词条必须为字符串");
      return t.normalize("NFKC").trim().toLowerCase();
    });
    for (const word of [canonical, ...aliases]) {
      if (!word || word.length > 64 || table.has(word))
        throw Error("词条重复或格式错误 " + word);
      table.set(word, canonical);
    }
  }
  return table;
}
export function loadExtraDictionary(extraPath?: string): string[][] {
  const explicit =
    extraPath !== undefined ? extraPath : process.env.WB_DICTIONARY_EXTRA;
  const trimmed = explicit?.trim();
  if (trimmed && /^(?:none|-)$/i.test(trimmed)) return [];
  const isExplicit = Boolean(trimmed);
  const filePath = isExplicit
    ? resolve(trimmed!)
    : DEFAULT_EXTRA_DICTIONARY_PATH;
  if (!existsSync(filePath)) {
    if (isExplicit) throw Error("外置业务词典不存在: " + filePath);
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw Error("外置业务词典 JSON 解析失败: " + filePath);
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === "object" &&
        Array.isArray((parsed as { groups?: unknown }).groups)
      ? (parsed as { groups: unknown[] }).groups
      : null;
  if (!rows) throw Error("外置业务词典格式错误（需包含 groups 数组）: " + filePath);
  if (rows.length > 1000) throw Error("外置业务词典分组超过上限 1000");
  return rows.map((g) => {
    if (!Array.isArray(g) || !g.length || g.length > 64)
      throw Error("外置业务词典分组格式错误");
    return g.map((w) => {
      if (typeof w !== "string") throw Error("外置业务词典词条必须为字符串");
      return w;
    });
  });
}
export function mergeDictionaries(baseRows: string[][], extraRows: string[][]) {
  const table = loadDictionary(baseRows);
  const extraSeen = new Set<string>();
  for (const group of extraRows) {
    if (!Array.isArray(group) || !group.length) throw Error("空词条");
    const [canonical, ...aliases] = group.map((t) =>
      t.normalize("NFKC").trim().toLowerCase(),
    );
    if (!canonical || canonical.length > 64)
      throw Error("外置词典规范词格式错误 " + canonical);
    const existing = table.get(canonical);
    if (existing !== undefined && existing !== canonical)
      throw Error("外置词典规范词与已有别名冲突 " + canonical);
    if (existing === undefined) {
      if (extraSeen.has(canonical))
        throw Error("外置词典词条重复 " + canonical);
      table.set(canonical, canonical);
      extraSeen.add(canonical);
    }
    for (const alias of aliases) {
      if (!alias || alias.length > 64 || table.has(alias) || extraSeen.has(alias))
        throw Error("外置词典词条重复或冲突 " + alias);
      table.set(alias, canonical);
      extraSeen.add(alias);
      // Support snake_case / kebab-case table & field names after compact() strips punctuation.
      const folded = alias.replace(/[\p{P}\p{Z}]+/gu, (m) => (m === "%" ? "%" : ""));
      if (folded && folded !== alias && !table.has(folded) && !extraSeen.has(folded)) {
        table.set(folded, canonical);
        extraSeen.add(folded);
      }
    }
  }
  return table;
}
const escapeTerm = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const longest = (a: string, b: string) => b.length - a.length;
let normal: Map<string, string>;
let dictionary: RegExp;
let canonicalKeys: RegExp;
export let dictionaryVersion = "";
export function reloadDictionary(extraPath?: string) {
  const extraRows = loadExtraDictionary(extraPath);
  const nextTable = mergeDictionaries(builtInRows, extraRows);
  const nextTerms = [...nextTable.keys()].sort(longest);
  // 英文缩写必须有字母边界，避免普通英文单词的中段被替换为业务指标。
  const nextDict = new RegExp(
    nextTerms
      .map((t) =>
        /^[a-z]+$/u.test(t)
          ? "(?<![a-z])" + escapeTerm(t) + "(?![a-z])"
          : escapeTerm(t),
      )
      .join("|"),
    "gu",
  );
  const nextCanonical = new RegExp(
    [...new Set(nextTable.values())].sort(longest).map(escapeTerm).join("|"),
    "gu",
  );
  normal = nextTable;
  dictionary = nextDict;
  canonicalKeys = nextCanonical;
  dictionaryVersion = createHash("sha256")
    .update(
      extraRows.length
        ? "v4:" + data + "|extra:" + JSON.stringify(extraRows)
        : "v4:" + data,
    )
    .digest("hex");
  return {
    dictionaryVersion,
    builtInGroups: builtInRows.length,
    extraGroups: extraRows.length,
    totalTerms: normal.size,
  };
}
reloadDictionary();
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
export const clean = (s: string) =>
  s
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。？!?·、]/gu, "");
const compact = (s: string) =>
  clean(s).replace(/[\p{P}\p{Z}]+/gu, (m) => (m === "%" ? "%" : ""));
const standardize = (s: string) => s.replace(dictionary, (t) => normal.get(t)!);
const ignore = new Set(
  "我 我们 的 了 过 啊 呀 吗 呢 吧 么 有 没 有个 一下 和 与 或 及 以及 时 是否 能否 需要 不必 要不要 不要 应该 还要 能 可以 可否 必须 什么 怎么 为什么 如何 怎样 为何 怎么办 咋 到底 请 请问 麻烦 想 问问 帮忙 查 找 看 了解 看看 哪个 怎么样 是 不是 是不是 要 要是 只 就 是否是 对于 那个 这个 已经 可以吗 情况 相关 关于 能不能 可不可以 直接 真 真的 如果 判断 说明 意味着 代表 证明 意思 意味 算 做 该 用 使用 在 对 跟 把 从 也 就是 不 还 先 再 有关 还是 里面 有没有 同一个 之间 到 时候 问题 记录 解释 方案 结果 一个 表示 应 怎么看 能够 看到 具体 处理 帮我 我想 咱们 咱 这次 这边 现在 看下 能说 等于 就能 能算 是说 同事 拿来 是啥 再看 对吗 有人 知道 还能 我想问 大家 该不该 要看 那么 为啥 有没有人 到底是 怎么说 请教 咨询 想知道 帮忙看下 算不算 来说 还用 真的能 专门 说一下".split(
    " ",
  ),
);
type Unit = { text: string; weight: number };
function units(input: string) {
  const result = new Map<string, Unit>();
  function push(raw: string, known = false) {
    if (ignore.has(raw) || !raw) return;
    const hard = /[0-9a-z]/u.test(raw);
    if (raw.length < 2 && !hard) return;
    const weight =
      (known ? 1.18 : 1) * Math.min(1.7, Math.max(1, raw.length / 2));
    result.set(raw, { text: raw, weight });
  }
  function free(s: string) {
    for (const part of segmenter.segment(s))
      if (part.isWordLike) push(part.segment);
  }
  let offset = 0;
  for (const m of input.matchAll(canonicalKeys)) {
    free(input.slice(offset, m.index));
    push(m[0], true);
    offset = m.index + m[0].length;
  }
  free(input.slice(offset));
  return [...result.values()];
}
// 常驻缓存只有单个汉字的无声调读音，绝不缓存用户查询、资料或权限结果。
const soundCache = new Map<string, string>();
function sound(ch: string) {
  let value = soundCache.get(ch);
  if (!value) {
    value = pinyin(ch, { toneType: "none", type: "array" })[0] || ch;
    if (soundCache.size < 8192) soundCache.set(ch, value);
  }
  return value;
}
// 短中文词要求位置对应的字至少一半相同。仅接受全音节相等、单字替换或相邻换位。
function nearWord(query: string, texts: string[]) {
  if (!/^[\u4e00-\u9fff]{4,10}$/u.test(query) || /[否无未非不没]/u.test(query))
    return false;
  const size = query.length;
  for (const text of texts)
    for (let start = 0; start <= text.length - size; start++) {
      let diff = 0,
        first = -1,
        second = -1;
      for (let i = 0; i < size; i++)
        if (query[i] !== text[i + start]) {
          if (++diff === 1) first = i;
          else if (diff === 2) second = i;
          if (diff * 2 > size) break;
        }
      if (diff * 2 > size) continue;
      const window = text.slice(start, start + size);
      if (!/^[\u4e00-\u9fff]+$/u.test(window) || /[否无未非不没]/u.test(window))
        continue;
      if (
        diff === 1 ||
        (diff === 2 &&
          first + 1 === second &&
          query[first] === window[second] &&
          query[second] === window[first])
      )
        return true;
      if (
        [...query].every(
          (ch, i) => ch === window[i] || sound(ch) === sound(window[i]),
        )
      )
        return true;
    }
  return false;
}
function overlap(phrase: string, texts: string[]) {
  // 以相邻两字找出分词边界不同、术语在长句中的情况。
  if (phrase.length < 3 || !/\p{Script=Han}/u.test(phrase)) return 0;
  let count = 0;
  for (let i = 1; i < phrase.length; i++)
    if (texts.some((t) => t.includes(phrase.slice(i - 1, i + 1)))) count++;
  return count / (phrase.length - 1);
}
// 口语改写往往只保留几个分散的名词。分别计相邻字对和其它有信息量的汉字。
// 每个字只计一次，拒绝仅有语气词、一个普通词或重复字符的长问句。不能横跨两个字段拼出字对。
const commonChars = new Set(
  Array.from(
    "我你他她咱们和或与吗呢谁啊有人无是非否在不没的地得了过会要能呀把让为什么怎做哪给这那还就下里可以也好到个只都想来去用说再时前后天真一应当同多被需很从跟才请问算超次几等按着对二三四五六七八九十零又先最该更并之看事情久办少够种已经直接样如何",
  ),
);
function fragmentProbe(q: string, phonetic: boolean) {
  if (q.length < 6 || q.length > 120) return undefined;
  const han = [
    ...new Set(
      Array.from(q).filter(
        (ch) => /\p{Script=Han}/u.test(ch) && !commonChars.has(ch),
      ),
    ),
  ];
  if (han.length < 3) return undefined;
  const pairs = new Set<string>();
  for (let i = 1; i < q.length; i++) {
    const pair = q.slice(i - 1, i + 1);
    if (
      /^\p{Script=Han}{2}$/u.test(pair) &&
      !commonChars.has(pair[0]) &&
      !commonChars.has(pair[1])
    )
      pairs.add(pair);
  }
  if (!pairs.size) return undefined;
  return (texts: string[]) => {
    const seen = han.filter((ch) => texts.some((t) => t.includes(ch)));
    if (seen.length < 3) return 0;
    const matched = [...pairs].filter((p) => texts.some((t) => t.includes(p)));
    if (matched.length === 0) return 0;
    const anchored = new Set(matched.join(""));
    // 已有独立字面锚点后，才允许额外一处同音字为长问句提供排序依据。
    let soundHit = false;
    if (phonetic && seen.length >= 3 && matched.length < 4) {
      outer: for (const p of pairs) {
        if (matched.includes(p)) continue;
        for (const f of texts) {
          for (let direction = 0; direction < 2; direction++) {
            let at = f.indexOf(p[direction]);
            while (at !== -1) {
              const other = f[at + (direction === 0 ? 1 : -1)];
              if (
                other &&
                /[\u4e00-\u9fff]/u.test(other) &&
                other !== p[1 - direction] &&
                sound(other) === sound(p[1 - direction])
              ) {
                soundHit = true;
                break outer;
              }
              at = f.indexOf(p[direction], at + 1);
            }
          }
        }
      }
    }
    const support =
      anchored.size +
      Number(soundHit) * 1.75 +
      (seen.length - anchored.size) * 0.64;
    const share = seen.length / han.length;
    if (
      support < 3.2 &&
      !(anchored.size >= 3 && share >= 0.36) &&
      !(support >= 2.64 && share >= 0.5)
    )
      return 0;
    if (share < 0.23 && anchored.size < 4) return 0;
    return Math.round(
      Math.min(
        68,
        29 + support * 3.5 + share * 15 + Math.min(matched.length, 5) * 1.5,
      ),
    );
  };
}
export type MatchKind =
  | "browse"
  | "exact"
  | "literal"
  | "variant"
  | "coverage"
  | "fragments"
  | "typo"
  | "none";
export type Match = { score: number; kind: MatchKind };
const miss: Match = { score: 0, kind: "none" };
// 对带有清晰独立条件的问题，不能靠同一主题中的其他词补偿缺项。
// 仅检查候选，不授予权限。R7、R70 必须是不同版本，数字条件也不能因去标点而消失。
const metricPattern =
  /激活|召回率|申诉|赔偿|补偿|短信|验证码|申报|密码|申领|删除|发票|合同|签约|封号|注销|英文名|次日留存|留存|复玩|复购|销售额|金额|提现|利润|收入|营收|流水|成本|绩效|奖金|薪资|佣金|分成|预算|单价|定价|价格|税率|税额|毛利|回本|退款|充值|支付|点击率|转化率|进入率|曝光|日活|月活|订单|崩溃|广告收入|邮费|运费|违约金|赔付|罚金|折扣|优惠券|积分比例|补贴|供应商|归因模型|断线|重连|泄漏|人脸识别|封禁|申诉期|处罚|扣款|银行卡|手机号|发票抬头|邮编|地址变更|(?<![a-z])(?:arppu|arpu|roi|ltv|ctr|cpm|cpa)(?![a-z])|(?<![a-z])[a-z]{1,4}\d+(?:\.\d+)?(?:%|天)?|\d+(?:\.\d+)?(?:%|天|日|元|小时|分钟|秒|人|次|个月|倍)/gu;
const asksForNumber =
  /(?:具体多少|多少(?:个|人|元|次|笔|天|万|条|秒|小时|算力|毫秒|分钟|台|张|单|点)|几个点|几秒|百分之多少|有几条|哪一天|哪天|几号|哪一年|何时上线|多少[％%]|有几个|是多少|有多少|多少钱|几分钟|多少秒|哪一周|几秒钟|具体数值|实际数值|是多少钱|具体日期|具体时间)/u;
// 这些问题需要实际字段或依据。单靠业务对象相似不能证明存在这些信息。
const factRequirements: [RegExp, RegExp][] = [
  [
    /(?:分母|分子|除以|计算公式|公式是什么|计算公式是什么|如何计算百分比)/u,
    /(?:分母|分子|公式|除以|相除|计算方法|计算口径|[÷/])/u,
  ],
  [
    /(?:计时起点|开始计时|计时终点|计时到哪|从何时开始|开始算起|从哪一刻)/u,
    /(?:开始计时|计时|起点|算起|起算|时刻|截止|时间戳)/u,
  ],
  [
    /(?:像素|分辨率|长宽比|尺寸要求|宽高比)/u,
    /(?:像素|分辨率|宽高|长宽|尺寸|\dpx|\d\s*[x×:]\s*\d)/iu,
  ],
  [
    /(?:压缩|文件多大|多大才|最大体积|文件大小)/u,
    /(?:压缩|大小|文件体积|\d\s*(?:kb|mb|gb|兆|字节))/iu,
  ],
  [
    /(?:费用由谁|谁付钱|谁出钱|谁承担|谁来付|谁垫付|谁报销)/u,
    /(?:承担|垫付|支付方|报销|自费|包邮|免费|费用)/u,
  ],
  [
    /(?:返还|退还|退给|返给|发还)/u,
    /(?:返还|退回|退还|退给|返给|发还|退款|退费|补发|赔付|归还)/u,
  ],
  [
    /(?<!非)(?:排位赛|双人排位|排位局)(?!外)/u,
    /(?<!非)(?:排位赛|排位局|排位|双排)/u,
  ],
  [
    /(?:名单|清单|列表|支持哪些|接了哪些|哪些平台|哪些渠道|哪些部门)/u,
    /(?:清单|名单|列表|支持|适用范围|包括|涵盖|列出|、)/u,
  ],
  [
    /(?:具体填什么|枚举值|默认值|缺省值|编码格式)/u,
    /(?:赋值|填写|默认|置为|编码|枚举|缺省|取值)/u,
  ],
  [
    /(?:多少|几)(?:条|台|张|笔|单|份|人|元|万)/u,
    /(?:\d+|[一二三四五六七八九十百千万两]+)(?:条|台|张|笔|单|件|份|人|元|万)|总数|数量|计数/u,
  ],
  [
    /(?:多久|几天|小时|时限).{0,8}(?:答复|响应|处理完|办结|审核完|完成审批)/u,
    /(?:处理时限|时效|答复|响应|办结|处理完|审核完|完成审批)/u,
  ],
  [
    /(?:撤销|退回|扣除|追回|冲减|扣掉|回收|取消).{0,4}(?:分|奖励|名次|资格|积分)|(?:分|奖励|名次|资格|积分).{0,5}(?:追回|扣掉|撤销|冲减|回收|扣除)/u,
    /(?:扣减|回收|撤销|退回|扣除|追回|冲减|扣掉|取消)/u,
  ],
  [
    /(?:上限|下限|封顶|限额|最大额度|最多几|最高限额)/u,
    /(?:上限|下限|封顶|限额|最高|最大|最低|不超过|最多|不得超过|至少)/u,
  ],
  [/(?:例外名单|黑名单|白名单)/u, /(?:例外名单|黑名单|白名单)/u],
  [
    /(?:英文|代码名|事件名|字段名|叫什么|命名)/u,
    /(?:英文|名称|名字|字段名|事件名|命名|代码名)/u,
  ],
  [
    /(?:一键|全量(?:发放|操作|推送|更新|开放)|批量|全员|所有人|一起全部)/u,
    /(?:一键|全量|批量|全员|所有人|全部|全体)/u,
  ],
  [
    /(?:几号|哪天|哪一天|哪一年|日期|几月|起止日|开始时间|结束时间|上线时间)/u,
    /(?:[0-9年月号]{3,}|日期|哪天|周[一二三四五六日天]|时间表|起止)/u,
  ],
  [
    /(?:负责人|谁来负责|负责人是|找谁|联系谁|谁负责|谁审批|谁来审批|归谁管)/u,
    /(?:负责|联系|专员|值班|管理员|审批人|归属部门)/u,
  ],
  [
    /(?:百分之几|百分之多少|几个点|比例是多少|具体占比|占多少|占比多少)/u,
    /(?:\d+[.%]|百分之|千分之|成比例|具体占比)/u,
  ],
  [
    /(?:多少钱|几块钱|多少元|多少块|金额是多少)/u,
    /(?:元|块钱|金额|人民币|cny|美元)/u,
  ],
  [
    /(?:几点|哪一刻|具体时间)/u,
    /(?:点钟|时刻|点[半整]|[零一二三四五六七八九十\d]点|\d{1,2}:\d{2})/u,
  ],
  [
    /(?:多久到账|什么时候到账|发到银行卡|打到银行卡)/u,
    /(?:到账|入账|打款|汇款|银行卡)/u,
  ],
  [
    /(?:从哪儿|入口在哪|去哪里|哪里找|哪个页面|在哪一页|怎么打开)/u,
    /(?:入口|页面|路径|菜单|导航|位置|设置页)/u,
  ],
  [
    /(?:几秒|多少秒|几分钟|多久|多长时间|多长的时间|多少小时|几小时|多少天|几天)/u,
    /(?:等待|时长|耗时|超时|[0-9一二三四五六七八九十百半两]+(?:个)?(?:自然|工作|交易|日历)?(?:秒|分钟|小时|天|日|周|月|年)|期限|多久|周期|有效期|次日|时间窗)/u,
  ],
];
const wordSyntax = (s: string) =>
  clean(
    s.normalize("NFKC").replace(/(?<=[a-z0-9])[\s,，、/]+(?=[a-z0-9])/giu, "|"),
  ).replace(/(?<!\d)[.．]|[.．](?!\d)|[^\p{L}\p{N}.%|]/gu, "");
const conditions = (s: string) =>
  [...s.matchAll(metricPattern)].map((m) => m[0]);
// 自然语言里明确指定的任务范围也要与当前任务一致。禁止以句子中的另一个产品或版本替换任务。
export function queryFitsContext(
  input: string | undefined,
  product: string,
  release?: string,
  policies?: Record<
    string,
    {
      id: string;
      name?: string;
      aliases?: string[];
      releases?: string[];
      spaceKind?: string;
    }
  >,
) {
  if (!input) return true;
  const q = input
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/([rv])\s+(?=\d)/gu, "$1");
  if (/^wb-k-[0-9a-f-]{36}@v\d+$/u.test(q)) return true;
  const targetIsCommons = policies?.[product]?.spaceKind === "commons";
  const versions =
    q.match(/(?<![a-z0-9])(?:r|v)\d+(?:\.\d+)*(?![a-z0-9])/gu) ?? [];
  const catalog = Object.values(policies ?? {}).filter(
    (x) =>
      x.id !== "system" &&
      (targetIsCommons
        ? x.spaceKind === "commons"
        : x.spaceKind !== "commons"),
  );
  const registered = new Set(
    catalog
      .flatMap((x) => x.releases ?? [])
      .map(clean)
      .filter((v) => !targetIsCommons || (v !== "通用" && v !== "*")),
  );
  const explicit = (word: string) =>
    new RegExp("(?<![a-z0-9])" + escapeTerm(word) + "(?![a-z0-9])", "u").test(
      q,
    );
  if (
    !targetIsCommons &&
    release &&
    versions.some(
      (v) =>
        v !== clean(release) &&
        (registered.has(v) ||
          !policies ||
          (v.startsWith("r") && clean(release).startsWith("r"))),
    )
  )
    return false;
  if (
    !targetIsCommons &&
    release &&
    [...registered].some(
      (v) => v !== clean(release) && !/^([rv])?\d/u.test(v) && explicit(v),
    )
  )
    return false;
  const products = catalog
    .flatMap((x) =>
      [x.id, x.name, ...(x.aliases ?? [])]
        .filter((v): v is string => !!v)
        .map((v) => ({ id: x.id, v: clean(v) })),
    )
    .filter((x) => x.v.length > 1)
    .sort((a, b) => b.v.length - a.v.length);
  const name = q.replace(/\s+/gu, " ");
  for (const { id, v } of products) {
    if (id === product || !explicit(v)) continue;
    if (
      products.some(
        (p) =>
          p.id === product &&
          p.v.includes(v) &&
          explicit(p.v) &&
          !name.replaceAll(p.v, "").includes(v),
      )
    )
      continue;
    return false;
  }
  if (/^[a-z]$/iu.test(product)) {
    for (const m of q.matchAll(
      /产品\s*([a-z])(?![a-z0-9])|(?<![a-z0-9])([a-z])\s*(?:产品|端)/gu,
    ))
      if ((m[1] || m[2]) !== clean(product)) return false;
  }
  return true;
}
export type Ablation =
  | "all"
  | "no-terms"
  | "no-fragments"
  | "no-coverage"
  | "no-typo"
  | "no-conditions";
export function compileQuery(query?: string, mode: Ablation = "all") {
  const convert = mode === "no-terms" ? (s: string) => s : standardize;
  const raw = compact(query ?? ""),
    canonical = convert(raw);
  const gates =
    mode === "no-conditions"
      ? []
      : conditions(convert(wordSyntax(query ?? "")));
  const numeric = mode !== "no-conditions" && asksForNumber.test(raw);
  const requirements =
    mode === "no-conditions"
      ? []
      : factRequirements.filter(([q]) => q.test(raw)).map(([, test]) => test);
  const fragments =
    mode === "no-coverage" || mode === "no-fragments"
      ? undefined
      : fragmentProbe(canonical, mode !== "no-typo");
  const tokens = units(canonical),
    total = tokens.reduce((n, t) => n + t.weight, 0);
  const typo = raw
    .replace(/^(?:请问|帮我查|如何|怎么|查下|查询|有关|关于)/u, "")
    .replace(/(?:怎么办|怎么查|相关|吗|呢|吧)$/u, "");
  return (fields: string[]): Match => {
    if (!query) return { score: 1, kind: "browse" };
    if (!raw || !/[\p{L}\p{N}]/u.test(raw)) return miss;
    const valid = fields.filter(Boolean);
    if (
      requirements.some(
        (test) =>
          !valid.some((text) =>
            test.test(text.normalize("NFKC").toLowerCase()),
          ),
      )
    )
      return miss;
    if (gates.length || numeric) {
      const qualified = valid.map((x) => convert(wordSyntax(x)));
      if (gates.length) {
        const present = new Set(qualified.flatMap(conditions));
        if (
          gates.some(
            (t) =>
              !present.has(t) &&
              !(
                /^[\p{Script=Han}]+$/u.test(t) &&
                qualified.some((f) => f.includes(t))
              ),
          )
        )
          return miss;
      }
      if (
        numeric &&
        !qualified.some(
          (t) =>
            /(?:\d+|[一二三四五六七八九十零两百]+)(?:[.%]|元|次|人|天|小时|秒|日|分|万|笔|年|月|号)/u.test(
              t,
            ) || asksForNumber.test(t),
        )
      )
        return miss;
    }
    const texts = valid.map(compact).filter(Boolean);
    if (texts.includes(raw)) return { score: 100, kind: "exact" };
    if (texts.some((text) => text.includes(raw)))
      return { score: 92, kind: "literal" };
    const forms = texts.map(convert);
    // 长句仅容许一个两至四字词同音替换，至少另有一个实词命中。数字与口径条件已在上方严格校验。
    if (
      mode !== "no-typo" &&
      raw.length >= 7 &&
      tokens.some((t) => forms.some((f) => f.includes(t.text)))
    ) {
      const adjacent = tokens.find(
        (t) =>
          /^[\p{Script=Han}]{2,4}$/u.test(t.text) &&
          !forms.some((f) => f.includes(t.text)) &&
          forms.some((f) => homophone(t.text, f)),
      );
      if (
        adjacent &&
        tokens.length >= 2 &&
        tokens.filter(
          (t) => t === adjacent || forms.some((f) => f.includes(t.text)),
        ).length /
          tokens.length >=
          0.6
      )
        return { score: 48, kind: "typo" };
    }
    if (canonical.length >= 2 && forms.some((t) => t.includes(canonical)))
      return { score: 85, kind: "variant" };
    const partial = fragments?.(forms) ?? 0;
    let matched = 0,
      weight = 0,
      length = 0;
    for (const t of tokens) {
      if (forms.some((line) => line.includes(t.text))) {
        matched++;
        weight += t.weight;
        length += t.text.length;
      } else if (t.text.length >= 3)
        weight += 0.45 * overlap(t.text, forms) * t.weight;
    }
    if (mode !== "no-coverage" && total > 0 && matched > 0) {
      const coverage = weight / total;
      const threshold =
        matched >= 3 ? 0.49 : matched === 2 ? (length >= 5 ? 0.5 : 0.57) : 0.77;
      const lexical = overlap(canonical, forms);
      // 只有一个短词匹配时，分词丢弃的单字可能恰好是错别字。不要把这种弱命中排到完整证据前。
      if (
        matched === 1 &&
        length <= 2 &&
        mode !== "no-typo" &&
        nearWord(typo, texts)
      )
        return { score: 32, kind: "typo" };
      if (
        (coverage >= threshold ||
          (coverage >= 0.38 &&
            length >= 3 &&
            canonical.length >= 6 &&
            lexical >= 0.5)) &&
        (matched > 1 ||
          length >= 3 ||
          lexical > 0.18 ||
          (tokens.length === 1 && raw.length <= 6))
      ) {
        return {
          score: Math.min(
            82,
            Math.round(
              32 +
                coverage * 25 +
                lexical * 9 +
                Math.min(matched, 3) * 2 +
                partial * 0.21,
            ),
          ),
          kind: "coverage",
        };
      }
    }
    if (partial > 0)
      return {
        score: Math.min(72, partial + Math.min(matched, 3) * 2),
        kind: "fragments",
      };
    if (mode !== "no-typo" && nearWord(typo, texts))
      return { score: 32, kind: "typo" };
    return miss;
  };
}
export const rank = (query: string | undefined, fields: string[]) =>
  compileQuery(query)(fields).score;

function homophone(q: string, f: string) {
  for (let i = 0; i + q.length <= f.length; i++) {
    let idx = -1;
    for (let j = 0; j < q.length; j++)
      if (q[j] !== f[i + j]) {
        if (idx !== -1) {
          idx = -2;
          break;
        }
        idx = j;
      }
    if (
      idx >= 0 &&
      /\p{Script=Han}/u.test(f[i + idx]) &&
      sound(q[idx]) === sound(f[i + idx])
    )
      return true;
  }
  return false;
}
export function features(fields: string[]) {
  const tokens: string[] = [];
  for (const field of fields.filter(Boolean)) {
    const t = compact(field),
      norm = standardize(t);
    for (const word of [t, ...(t === norm ? [] : [norm])]) {
      for (let i = 0; i < word.length - 1; i++) {
        const gram = word.slice(i, i + 2);
        tokens.push(gram);
        if (/^[\p{Script=Han}]{2}$/u.test(gram))
          tokens.push("p:" + sound(gram[0]) + "." + sound(gram[1]));
      }
      if (word.length === 1) tokens.push(word);
    }
    for (const unit of units(norm)) tokens.push("w:" + unit.text);
    for (const word of norm.matchAll(canonicalKeys))
      tokens.push("c:" + word[0]);
  }
  return tokens.filter((t) => t.length <= 70 && !/[\ud800-\udfff]/u.test(t));
}
export function prepare(fields: string[]) {
  const normalized = fields.filter(Boolean).map(compact).map(standardize);
  return {
    normalized,
    terms: [...new Set(features(fields))],
    conditions: [
      ...new Set(
        fields
          .filter(Boolean)
          .flatMap((x) => conditions(standardize(wordSyntax(x)))),
      ),
    ],
  };
}
