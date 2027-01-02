import {
  limits,
  type CollabMode,
  type ControlAction,
} from "../contracts/room-collab.ts";
// C04 (#162)：C01 分类器经 ./room.ts 转出（本文件只允许依赖合同与 ./room.ts，
// 见 tests/room-intent.ts 的源码约束），仍然是唯一事实源，不复制策略表。
import { classifyReportInstruction, isLegacyRoomCommand } from "./room.ts";

// 自然语言讨论意图解析器：纯函数、确定性、无副作用。
// 只接收入口已完成鉴权的输入，不认证、不写授权、不读群历史、不发任何请求。
// 结果只描述「本人明确指令」的意图；材料、引用与角色描述均为惰性文本。

export const trustedIntentSources = [
  "member_mention",
  "web_member",
  "owner_direct",
] as const;
export type TrustedIntentSource = (typeof trustedIntentSources)[number];
export type IntentSource =
  | TrustedIntentSource
  | "chat"
  | "agent_reply"
  | "forward"
  | "quote"
  | "system"
  | "unknown";

export type IntentActor = {
  uid: string;
  verified: boolean;
  authorized: boolean;
  role?: string;
};

export type IntentSelection = {
  messageId: string;
  text?: string;
  readable: boolean;
};

export type IntentCandidate = {
  uid: string;
  agentId?: string;
  name?: string;
  aliases?: string[];
  role?: string;
  authorized: boolean;
};

export type IntentInput = {
  source: IntentSource;
  actor: IntentActor;
  utterance: string;
  selection?: IntentSelection;
  candidates?: IntentCandidate[];
};

export type IntentTarget = { uid: string; agentId?: string };
export type IntentRole = { uid: string; role: string };
export type IntentRef = { messageId: string };
export type IntentMaterial = { text: string };

export type IntentDiscussRequest = {
  type: "discuss";
  mode: CollabMode;
  targets: IntentTarget[];
  rounds: 1 | 2 | 3;
  question: string;
  material?: IntentMaterial;
  sourceRef?: IntentRef;
  roles: IntentRole[];
};

export type IntentControlRequest = {
  type: "control";
  action: ControlAction;
  text?: string;
  sourceRef?: IntentRef;
};

export type IntentRequest = IntentDiscussRequest | IntentControlRequest;

export type IntentDraft = {
  utterance: string;
  selection?: IntentRef;
  targets?: IntentTarget[];
  mode?: CollabMode;
  rounds?: number;
};

export type IntentNoneReason =
  | "untrusted_source"
  | "unverified_actor"
  | "unauthorized_actor"
  | "inactive_actor"
  | "legacy_command"
  | "no_intent";

export type IntentMissingItem =
  | "ambiguous_name"
  | "unauthorized_target"
  | "missing_target"
  | "invalid_target_count"
  | "ambiguous_mode"
  | "rounds_exceeded"
  | "paste_material"
  | "empty_question"
  | "ambiguous_topic"
  | "empty_text"
  | "text_too_long"
  | "question_too_long"
  | "invalid_question"
  | "material_too_long"
  | "material_invalid";

export type IntentTransition = "relay_execution" | "reporting";

export type IntentResult =
  | { kind: "none"; reason: IntentNoneReason }
  | { kind: "materials_only"; material: IntentMaterial; refs: IntentRef[] }
  | { kind: "request"; request: IntentRequest }
  | { kind: "missing"; items: IntentMissingItem[]; draft: IntentDraft }
  | {
      kind: "candidate";
      transition: IntentTransition;
      candidate: IntentTarget | null;
      notice: string;
    };

export const intentNotices: Record<IntentTransition, string> = {
  relay_execution:
    "暂不能自动接力执行：当前只有讨论能力，尚不能执行修改、重试或发群，需本人确认授权后另行发起。",
  reporting:
    "暂不能自动按此汇报：当前只有讨论能力，尚不能执行自动汇报或发群，需本人确认授权后另行发起。",
};

const MISSING_ORDER: IntentMissingItem[] = [
  "ambiguous_name",
  "unauthorized_target",
  "missing_target",
  "invalid_target_count",
  "ambiguous_mode",
  "rounds_exceeded",
  "paste_material",
  "empty_question",
  "ambiguous_topic",
  "empty_text",
  "text_too_long",
  "question_too_long",
  "invalid_question",
  "material_too_long",
  "material_invalid",
];

function sortMissing(items: IntentMissingItem[]): IntentMissingItem[] {
  const set = new Set(items);
  return MISSING_ORDER.filter((item) => set.has(item));
}

function codePointCount(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return -1;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return -1;
    }
    count++;
  }
  return count;
}

function cleanText(value: string): boolean {
  return !value.includes("\0") && codePointCount(value) > 0;
}

const normalizeInstruction = (value: string) =>
  value.replace(/\s+/gu, " ").trim();

// 只剥离显式的材料块（围栏代码块，或行首「材料：/引用：/原文：」标记）；
// 材料正文永不参与意图与授权解析。标记行之后全部视为材料，指令写在标记之前。
function splitMaterial(raw: string): {
  instructionRaw: string;
  pasted?: string;
} {
  const fence = /```[^\n]*\n?([\s\S]*?)```/u.exec(raw);
  if (fence) {
    const pasted = fence[1].trim();
    if (pasted) {
      const instructionRaw = (
        raw.slice(0, fence.index) +
        " " +
        raw.slice(fence.index + fence[0].length)
      ).trim();
      return { instructionRaw, pasted };
    }
  }
  const lines = raw.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*(?:材料|引用|原文)\s*[:：]\s*([\s\S]*)$/u.exec(lines[i]);
    if (!match) continue;
    const pasted = [match[1], ...lines.slice(i + 1)].join("\n").trim();
    const instructionRaw = lines.slice(0, i).join("\n").trim();
    return pasted ? { instructionRaw, pasted } : { instructionRaw };
  }
  return { instructionRaw: raw };
}

// 轮数短语（仅在已识别的职责/独立指令内提取 rounds 参数）。是否构成多轮讨论
// 请求由下方 matchRounds 的整句模板判定，不做整句任意位置的子串命中。
const ROUNDS_MENTION =
  /(?:再|多|又)?(?:聊|来|讨论|说|答|走|过|进行)\s*([0-9０-９一二两三四五六七八九十]+)\s*轮/u;

function parseRoundCount(token: string): number | undefined {
  const ascii = token.replace(/[０-９]/gu, (digit) =>
    String.fromCharCode(digit.charCodeAt(0) - 0xfee0),
  );
  if (/^\d+$/u.test(ascii)) return Number(ascii);
  const digits: Record<string, number> = {
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9,
  };
  if (token === "十") return 10;
  if (token.length === 1 && digits[token] !== undefined) return digits[token];
  if (token.length === 2 && token[0] === "十" && digits[token[1]] !== undefined)
    return 10 + digits[token[1]];
  if (token.length === 2 && token[1] === "十" && digits[token[0]] !== undefined)
    return digits[token[0]] * 10;
  return undefined;
}

type NameEntry = { name: string; candidates: IntentCandidate[] };

function buildNameTable(candidates: IntentCandidate[]): NameEntry[] {
  const map = new Map<string, IntentCandidate[]>();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate.uid !== "string" || !candidate.uid)
      continue;
    for (const raw of [candidate.name, ...(candidate.aliases ?? [])]) {
      if (typeof raw !== "string") continue;
      const name = raw.trim();
      if (!name) continue;
      const list = map.get(name) ?? [];
      if (!list.some((item) => item.uid === candidate.uid))
        list.push(candidate);
      map.set(name, list);
    }
  }
  return [...map.entries()]
    .map(([name, list]) => ({ name, candidates: list }))
    .sort(
      (a, b) =>
        b.name.length - a.name.length ||
        (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    );
}

type NameHit = {
  candidate?: IntentCandidate;
  name: string;
  index: number;
  ambiguous: boolean;
};

// 只按候选的完整姓名/别名精确匹配，最长优先并遮蔽已占用位置，不做部分子串猜测。
function findNameHits(text: string, table: NameEntry[]): NameHit[] {
  const claimed = new Array<boolean>(text.length).fill(false);
  const hits: NameHit[] = [];
  for (const entry of table) {
    let from = 0;
    for (;;) {
      const at = text.indexOf(entry.name, from);
      if (at === -1) break;
      from = at + 1;
      let overlap = false;
      for (let i = at; i < at + entry.name.length; i++)
        if (claimed[i]) {
          overlap = true;
          break;
        }
      if (overlap) continue;
      for (let i = at; i < at + entry.name.length; i++) claimed[i] = true;
      hits.push({
        candidate:
          entry.candidates.length === 1 ? entry.candidates[0] : undefined,
        name: entry.name,
        index: at,
        ambiguous: entry.candidates.length > 1,
      });
    }
  }
  return hits.sort((a, b) => a.index - b.index);
}

function candidateEligible(candidate: IntentCandidate): boolean {
  if (candidate.authorized !== true) return false;
  return (
    candidate.role === undefined ||
    candidate.role === "host" ||
    candidate.role === "member"
  );
}

function targetOf(candidate: IntentCandidate): IntentTarget {
  return typeof candidate.agentId === "string" && candidate.agentId.length > 0
    ? { uid: candidate.uid, agentId: candidate.agentId }
    : { uid: candidate.uid };
}

type Clause = { text: string; hits: NameHit[] };

function splitClauses(instruction: string): string[] {
  return instruction
    .split(/[，,；;：:。!！?？]/u)
    .map((text) => text.trim())
    .filter((text) => text.length > 0);
}

// 只有称呼位置的候选名才成为目标：分句开头（可带请/让/叫等前缀）、
// 紧跟在请/让/叫/找/问/给/@之后，或紧接已称呼目标的列举分隔符（、和与及/）。
function addressedHits(clause: Clause): NameHit[] {
  const out: NameHit[] = [];
  let lastEnd = -1;
  for (const hit of clause.hits) {
    const before = clause.text.slice(0, hit.index);
    const between = lastEnd >= 0 ? clause.text.slice(lastEnd, hit.index) : "";
    const atStart =
      /^(?:(?:请|让|叫|麻烦|先|再|然后|另外|还有|@|找|问|给|帮我|帮忙)\s*)*$/u.test(
        before.trim(),
      );
    const directAddress = /(?:请|让|叫|找|问|给|@)\s*@?\s*$/u.test(before);
    const listContinue =
      lastEnd >= 0 &&
      /^\s*@?\s*(?:、|和|与|及|以及|跟|\/|,)\s*@?\s*$/u.test(between);
    if (atStart || directAddress || listContinue) {
      out.push(hit);
      lastEnd = hit.index + hit.name.length;
    }
  }
  return out;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// —— 整句模板识别 ——
// 指令识别只接受「整句模板」：规范化后的整句（可先剥离开头称呼「青禾，」「@青禾 」）
// 必须从第一个字符起就是某个显式请求脚手架，脚手架之后只允许是话题正文，且脚手架
// 边界须通过完成体/评价边界检查。句中任意位置出现的「帮我看」「聊两轮」等子串
//（「刚才谢谢你帮我看了一下日志」「青禾和星火聊两轮了，还没结论」）不构成指令，
// 只能落入 none / missing / 仅材料。

const REQUEST_IMPERATIVE_VERB_LIST = [
  "回答一下",
  "答一下",
  "分析一下",
  "核对一下",
  "检查一下",
  "评审一下",
  "点评一下",
  "评估一下",
  "复核一下",
  "判断一下",
  "解释一下",
  "确认一下",
  "总结一下",
  "看一下",
  "看下",
  "看看",
  "说说",
  "说一下",
  "讲讲",
  "讲一下",
  "评一下",
  "查一下",
  "查查",
  "给点意见",
  "提意见",
];
// 基础动词是中性描述（「青禾分析很到位」「星火点评很犀利」），只在显式指令标记
//（请/让/叫/麻烦/帮/只问/找）之后才算请求；带「一下」等祈使形态时不需标记。
const REQUEST_BASE_VERB_LIST = [
  "回答",
  "分析",
  "核对",
  "检查",
  "评审",
  "点评",
  "评估",
  "复核",
  "判断",
  "说说",
];
const REQUEST_WEAK_VERB_LIST = ["看", "答"];
const byLengthDesc = (list: string[]): string[] =>
  [...list].sort((a, b) => b.length - a.length || (a < b ? -1 : 1));
const IMPERATIVE_VERBS = byLengthDesc(REQUEST_IMPERATIVE_VERB_LIST);
const ANY_VERBS = byLengthDesc([
  ...REQUEST_IMPERATIVE_VERB_LIST,
  ...REQUEST_BASE_VERB_LIST,
  ...REQUEST_WEAK_VERB_LIST,
]);

const NAME_LIST_SEPARATOR = "(?:\\s*(?:、|和|与|及|以及|跟|\\/)\\s*)";

function nameListSource(names: string[]): string {
  if (names.length === 0) return "";
  const name = "(?:" + names.map(escapeRegExp).join("|") + ")";
  return "@?" + name + "(?:" + NAME_LIST_SEPARATOR + "@?" + name + ")*";
}

// 按字面最长优先匹配动词，避免正则回溯把「分析一下」退成「分析」。
function matchLeadingVerb(text: string, verbs: string[]): string | undefined {
  for (const verb of verbs) if (text.startsWith(verb)) return verb;
  return undefined;
}

// 动词后紧跟完成/结果补语（了/过/完/得/到/错/出/着/的）、语气尾（而/罢）或程度副词
//（很/挺/真）时视为陈述或评价（「青禾分析很到位」「看了一下」「看完了」），不作请求。
// 第二段覆盖「一下 + 了」这类需要回溯的补语（「分析了一下」）。
function verbTailOk(after: string): boolean {
  const rest = after.replace(/^\s+/u, "");
  if (/^[了过完得到错出着而罢很挺真]/u.test(rest)) return false;
  if (/^[一下]*(?:了|过|完|得|到|错|出|着|而|罢)/u.test(rest)) return false;
  return true;
}

// 评价/描述形态（用于职责指派短句）：程度副词（很/挺/真/太/比较…）、补语「得」、
// 评价性形容词或评价性收尾（「分析很到位」「点评很犀利」「回答得很专业」「做得
// 很好」「不错」「比较快」）。单字「超/过/了」不再整字拦截（「超时」「过滤」
// 「了解」是常见主题词），完成体由 roleOf 检查动作动词后紧跟的「了/过/的」。
const EVALUATIVE_DEGREE =
  /(?:很|挺|真|太|非常|特别|十分|相当|蛮|颇|比较|超级|超乎)/u;
const EVALUATIVE_MARKERS =
  /(?:得|而已|罢了|不错|到位|犀利|专业|仔细|细心|认真|清楚|充分|全面|透彻|准确|精准|保守|合理|严谨|靠谱|厉害|优秀|出色|精彩|漂亮|完美|及时|高效|迅速|流畅|清晰|深入|扎实|稳妥|正确|有道理|没问题|没错|中肯|客观|耐心|细致|周到)/u;
const EVALUATIVE_ENDING =
  /(?:好|棒|强|准|对|赞|差|烂|弱|快|慢|可以|不行|一般|通过|成功|顺利|满意|合格|达标|完成|搞定)$/u;

function isEvaluative(text: string): boolean {
  return (
    EVALUATIVE_DEGREE.test(text) ||
    EVALUATIVE_MARKERS.test(text) ||
    EVALUATIVE_ENDING.test(text)
  );
}

const NAMED_MARKER = "(?:请问|请|让|叫|麻烦|帮我|帮忙|帮|只问|只让|找)";
const BARE_MARKER = "(?:请问|请|让|叫|麻烦|只问|只让|找)";

// 显式点名请求模板（整句锚定）：
// T1a 请求标记 + 候选名单 + 动词；T1b 请求标记（不含「帮」）+ 动词（目标来自称呼）；
// T2 @候选名单 + 祈使动词；T3 （给）候选名单 + 祈使动词；
// T4 已剥离开头称呼后的裸祈使动词（「@青禾 看看…」「青禾，看看…」）。
// 致谢/叙述/评价前缀（「谢谢帮我看一下」「刚才谢谢你…」「你帮我看的…」「@青禾 分析
// 问题很到位」）不以模板开头或动词后紧跟完成/评价补语，均不命中。
function matchNamedTemplate(
  core: string,
  names: string[],
  stripped: boolean,
): boolean {
  const list = nameListSource(names);
  if (list) {
    const markerWithName = new RegExp(
      "^" + NAMED_MARKER + "\\s*@?\\s*(?:" + list + ")\\s*",
      "u",
    ).exec(core);
    if (markerWithName) {
      const rest = core.slice(markerWithName[0].length);
      const verb = matchLeadingVerb(rest, ANY_VERBS);
      if (verb !== undefined && verbTailOk(rest.slice(verb.length)))
        return true;
    }
    const atName = new RegExp("^@\\s*(?:" + list + ")\\s*", "u").exec(core);
    if (atName) {
      const rest = core.slice(atName[0].length);
      const verb = matchLeadingVerb(rest, IMPERATIVE_VERBS);
      if (verb !== undefined && verbTailOk(rest.slice(verb.length)))
        return true;
    }
    const nameFirst = new RegExp("^(?:给\\s*)?(?:" + list + ")\\s*", "u").exec(
      core,
    );
    if (nameFirst) {
      const rest = core.slice(nameFirst[0].length);
      const verb = matchLeadingVerb(rest, IMPERATIVE_VERBS);
      if (verb !== undefined && verbTailOk(rest.slice(verb.length)))
        return true;
    }
  }
  const bareMarker = new RegExp("^" + BARE_MARKER + "\\s*", "u").exec(core);
  if (bareMarker) {
    const rest = core.slice(bareMarker[0].length);
    const verb = matchLeadingVerb(rest, ANY_VERBS);
    if (verb !== undefined && verbTailOk(rest.slice(verb.length))) return true;
  }
  if (stripped) {
    const verb = matchLeadingVerb(core, IMPERATIVE_VERBS);
    if (verb !== undefined && verbTailOk(core.slice(verb.length))) return true;
  }
  return false;
}

function resolveTargets(addressed: NameHit[]): {
  targets: IntentTarget[];
  ambiguous: boolean;
  unauthorized: boolean;
} {
  const targets: IntentTarget[] = [];
  const seen = new Set<string>();
  let ambiguous = false;
  let unauthorized = false;
  for (const hit of addressed) {
    if (hit.ambiguous || !hit.candidate) {
      ambiguous = true;
      continue;
    }
    if (seen.has(hit.candidate.uid)) continue;
    seen.add(hit.candidate.uid);
    if (!candidateEligible(hit.candidate)) {
      unauthorized = true;
      continue;
    }
    targets.push(targetOf(hit.candidate));
  }
  return { targets, ambiguous, unauthorized };
}

// 去除指令脚手架后仅剩标点/语气词时视为缺少正文。
const SCAFFOLD_WORDS = [
  "只问我",
  "先问我",
  "问我就",
  "问我即可",
  "问我可以",
  "问我行",
  "帮我看一下",
  "帮我看下",
  "帮我看看",
  "帮我看",
  "我自己看",
  "我自己答",
  "我自己来",
  "让我自己看",
  "让我自己答",
  "让我看",
  "让我来",
  "我来看看",
  "我来答",
  "我来看",
  "我先看",
  "我先说",
  "只让我看",
  "只让我答",
  "只让我来",
  "各自看看",
  "各自看",
  "各看一次",
  "各答一次",
  "各自答",
  "独立作答",
  "独立回答",
  "独立看",
  "独立答",
  "独立",
  "看一下",
  "看看",
  "看下",
  "回答",
  "答一下",
  "说说",
  "说一下",
  "分析一下",
  "检查一下",
  "核对一下",
  "可以",
  "帮我",
  "帮忙",
  "麻烦",
  "大家",
  "各位",
  "我们",
  "一起",
  "分别",
  "各自",
  "每人",
  "请",
  "让",
  "叫",
  "先",
  "再",
  "然后",
  "另外",
  "还有",
  "最后",
  "都",
  "看",
  "答",
  "说",
  "分析",
  "检查",
  "核对",
  "一下",
  "下",
  "谢谢",
  "感谢",
  "辛苦",
  "吧",
  "呢",
  "了",
  "的",
  "就",
  "行",
  "好",
  "吗",
  "啊",
  "呀",
];

const CHAIN_WORDS = [
  "先提案再点评",
  "先提方案再点评",
  "先给方案再点评",
  "提办法",
  "提方案",
  "给方案",
  "出方案",
  "提思路",
  "挑问题",
  "挑毛病",
  "挑刺",
  "提案",
  "点评",
  "评审",
  "评",
];

function residualOf(
  instruction: string,
  names: string[],
  extra: string[] = [],
): string {
  let text = instruction;
  for (const word of [...extra, ...names].sort((a, b) => b.length - a.length))
    if (word) text = text.split(word).join("");
  text = text.replace(ROUNDS_MENTION, "");
  for (const word of [...SCAFFOLD_WORDS].sort((a, b) => b.length - a.length))
    text = text.split(word).join("");
  return text.replace(/[\s\p{P}\p{S}]/gu, "");
}

const NEEDS_MATERIAL =
  /(?:这条|这段|这条消息|这条引用|这个引用|引用|原文|上面这条|上面那段)/u;

const CONTROL_PREFIX =
  "(?:(?:请|帮我|帮忙|麻烦|先|那就|那|就|可以|能够|好吧|好|我们|咱们)\\s*)*";
const CONTROL_SUFFIX =
  "(?:(?:一下|下|这个讨论|当前讨论|讨论|任务|会议|房间|本房间|生成|回答|当前|正在|它|掉)\\s*)*(?:吧|啊|呀)?";
const CONTROL_TAIL = "[。.!！]?$";

const CONTROL_PAUSE = new RegExp(
  "^" + CONTROL_PREFIX + "暂停" + CONTROL_SUFFIX + CONTROL_TAIL,
  "u",
);
const CONTROL_RESUME = new RegExp(
  "^" +
    CONTROL_PREFIX +
    "(?:继续|接着|恢复)" +
    CONTROL_SUFFIX +
    "了?" +
    CONTROL_TAIL,
  "u",
);
const CONTROL_END = new RegExp(
  "^" + CONTROL_PREFIX + "(?:结束|终止)" + CONTROL_SUFFIX + CONTROL_TAIL,
  "u",
);
const CONTROL_INTERRUPT = new RegExp(
  "^" +
    CONTROL_PREFIX +
    "(?:打断|停止|中止|取消)" +
    CONTROL_SUFFIX +
    CONTROL_TAIL,
  "u",
);

const APPEND_PATTERN =
  /^(?:(?:再|另外|顺便)\s*)?(?:补充(?:一下|一条|一句|说明|一点)?|追加(?:一下|一条|一句|说明)?)[：:，,\s]\s*([\s\S]+)$/u;
const APPEND_EMPTY =
  /^(?:(?:再|另外|顺便)\s*)?(?:补充(?:一下|一条|一句|说明|一点)?|追加(?:一下|一条|一句|说明)?)[：:，,\s]*$/u;

const REPLACE_BODY =
  "(?:替换(?:一下|一条|一句|说明)?|换成|改成|改为|改写为|换为)";
const REPLACE_PREFIX = "(?:把\\s*[^，,：:\\s]{1,10}\\s*)?";
const REPLACE_PATTERN = new RegExp(
  "^" + REPLACE_PREFIX + REPLACE_BODY + "[：:，,\\s]\\s*([\\s\\S]+)$",
  "u",
);
const REPLACE_EMPTY = new RegExp(
  "^" + REPLACE_PREFIX + REPLACE_BODY + "[：:，,\\s]*$",
  "u",
);

type ControlParse =
  | { action: ControlAction; text?: string }
  | { action: ControlAction; missing: IntentMissingItem[] };

function controlTextResult(
  action: "append" | "replace",
  match: RegExpExecArray | null,
  empty: boolean,
): ControlParse | undefined {
  if (!match && !empty) return undefined;
  if (!match) return { action, missing: ["empty_text"] };
  const text = match[1].trim();
  if (!text) return { action, missing: ["empty_text"] };
  if (!cleanText(text)) return { action, missing: ["invalid_question"] };
  if (codePointCount(text) > limits.controlText)
    return { action, missing: ["text_too_long"] };
  return { action, text };
}

// 整句显式控制指令；裸「暂停/继续/结束/补充」已由旧命令优先拦截。
function parseControl(instruction: string): ControlParse | undefined {
  if (CONTROL_PAUSE.test(instruction)) return { action: "pause" };
  if (CONTROL_RESUME.test(instruction)) return { action: "resume" };
  if (CONTROL_END.test(instruction)) return { action: "end" };
  if (CONTROL_INTERRUPT.test(instruction)) return { action: "interrupt" };
  const append = controlTextResult(
    "append",
    APPEND_PATTERN.exec(instruction),
    APPEND_EMPTY.test(instruction),
  );
  if (append) return append;
  return controlTextResult(
    "replace",
    REPLACE_PATTERN.exec(instruction),
    REPLACE_EMPTY.test(instruction),
  );
}

// 接力执行与汇报只产出候选意图，不派发；同样整句起头匹配，不做句内子串命中。
const RELAY_PATTERN =
  /^(?:失败|出错|报错|挂了|异常|跑不通).*(?:交给|让|给).*(?:修|处理|接手|重试|排查|兜底)/u;
const REPORT_PATTERN =
  /^(?:(?:只|仅)(?:发|汇报|同步|报)(?:一下)?(?:最后|最终)的?(?:结论|结果|总结)|(?:只|仅)(?:把|将)?(?:最后|最终)的?(?:结论|结果)(?:发|汇报|同步|报)(?:到)?(?:群里|群内)?|(?:群里|群内)(?:只|仅)发(?:最后|最终)?的?(?:结论|结果))/u;

// 链式动作必须是「动作短句」本身：动作动词后只允许语气/范围收尾（一下/这个方案/
// 吧），不接受评价补语（「青禾提方案很好」「星火点评很到位」是评价，不是指派）。
const CHAIN_ACTION_TAIL =
  "(?:一下)?(?:这个方案|方案|这个回答|回答|他的方案|它的方案)?(?:吧|啊|呀)?";
const CHAIN_PROPOSE = new RegExp(
  "^(?:先|来|再|然后)?(?:提(?:出|供)?(?:办法|方案|提案|思路|建议)|提案|给(?:出)?(?:方案|办法|提案)|出(?:方案|办法))" +
    CHAIN_ACTION_TAIL +
    "$",
  "u",
);
const CHAIN_REVIEW = new RegExp(
  "^(?:再|来|最后|然后|先|也)?(?:点评|评审|评|挑(?:问题|毛病|刺)|找问题)" +
    CHAIN_ACTION_TAIL +
    "$",
  "u",
);
const CHAIN_MARKER_CLAUSE =
  /^(?:(?:请|先|来)?先?)(?:提案|提方案|给方案|提办法|给办法|出方案)[，,、\s]*再?点评(?:一下)?$/u;

// 轮数/链式话题余部里的叙事、评价、完成体、致谢与过去时标记：命中即不是本次请求
// 的话题，而是陈述/回顾句的收尾（「讨论三轮，最后选了方案A」「聊两轮也没用」
// 「再聊两轮都很有收获」）。「没」只拦否定（「没用/还没结论」），不拦正例疑问
// 「有没有风险」；「不」不整字拦截（「好不好」「能不能上线」是正常话题）。
const NARRATIVE_TAIL =
  /(?:了|没(?!有)|最后|刚才|昨天|上周|上次|之前|以前|已经|曾|谢谢|感谢|辛苦|而已|罢了|收获|不错|到位|犀利|很|挺|真(?!正)|太(?!阳)|非常|特别|相当|比较)/u;

// 话题余部里点到的候选名，只有在「候选名单 +（都）请求动词」的指向短句里才算目标
//（「青禾和星火都说说这个超时问题」「青禾、星火看看这个方案」）；叙事句里的第三
// 人（「白鸦记录」）不是目标，也不能把整条当成请求。
function isTargetRequestClause(text: string, names: string[]): boolean {
  const list = nameListSource(names);
  if (!list) return false;
  const lead = new RegExp(
    "^(?:" + list + ")\\s*(?:都|也|先|再)?\\s*",
    "u",
  ).exec(text);
  if (!lead) return false;
  const rest = text.slice(lead[0].length);
  const verb = matchLeadingVerb(rest, IMPERATIVE_VERBS);
  return verb !== undefined && verbTailOk(rest.slice(verb.length));
}

// 话题余部须是干净的话题：不得以否定词起头、不得含叙事/评价/完成/致谢标记，
// 余部内含候选名的分句必须是指向请求短句。
function topicTailOk(
  tail: string,
  table: NameEntry[],
  names: string[],
): boolean {
  if (!tail) return true;
  if (/^(?:不|别|算了)/u.test(tail)) return false;
  if (NARRATIVE_TAIL.test(tail)) return false;
  for (const clauseText of splitClauses(tail)) {
    if (
      findNameHits(clauseText, table).length > 0 &&
      !isTargetRequestClause(clauseText, names)
    )
      return false;
  }
  return true;
}

type ChainParse =
  | { kind: "complete"; proposer: NameHit; reviewer: NameHit }
  | { kind: "marker"; ambiguous: boolean };

// 链式头模板（逐分句整句锚定）：「[请/让/@] A 评 B（一下）（这个方案）」或
// 「[请/让/@] A 提方案，B 点评（一下）」整句，或分句列表「A 提办法」「B 挑问题」
// 「A 先提案」「B 再点评」。链头必须从整句第一个分句起连续出现；其余分句只能是
// 干净话题（topicTailOk），否则整条不作链式识别（「…，最后选了方案A」→ none）。
function parseChain(
  clauses: Clause[],
  table: NameEntry[],
  names: string[],
): ChainParse | undefined {
  let proposer: NameHit | undefined;
  let reviewer: NameHit | undefined;
  let marker = false;
  let ambiguous = false;
  const used = new Set<number>();
  for (let index = 0; index < clauses.length; index++) {
    const clause = clauses[index];
    const hits = clause.hits;
    if (hits.length >= 2) {
      const [first, second] = hits;
      const before = clause.text.slice(0, first.index).trim();
      const between = clause.text
        .slice(first.index + first.name.length, second.index)
        .trim();
      const after = clause.text.slice(second.index + second.name.length).trim();
      if (
        /^(?:(?:请|让|叫|@|麻烦)\s*)*$/u.test(before) &&
        /^(?:来|先|再)?(?:点评|评审|评)(?:一下)?$/u.test(between) &&
        /^(?:一下)?(?:这个方案|方案|这个回答|回答|吧|啊|呀)?$/u.test(after)
      ) {
        if (first.ambiguous || second.ambiguous) ambiguous = true;
        else {
          reviewer = reviewer ?? first;
          proposer = proposer ?? second;
        }
        used.add(index);
        continue;
      }
      const betweenCompact = between.replace(/\s+/gu, "");
      if (
        /^(?:(?:请|让|叫|@|麻烦)\s*)*$/u.test(before) &&
        /^(?:先|来|再|然后)?(?:提案|提(?:出|供)?(?:方案|办法|提案)|给(?:出)?(?:方案|办法)|出(?:方案|办法))(?:一下)?[，,、]?(?:先|再|然后)?$/u.test(
          betweenCompact,
        ) &&
        /^(?:来|先|再|然后)?(?:点评|评审|评)(?:一下)?(?:这个方案|方案|这个回答|回答)?(?:吧|啊|呀)?$/u.test(
          after,
        )
      ) {
        if (first.ambiguous || second.ambiguous) ambiguous = true;
        else {
          proposer = proposer ?? first;
          reviewer = reviewer ?? second;
        }
        used.add(index);
        continue;
      }
    }
    if (hits.length === 1) {
      const hit = hits[0];
      const before = clause.text.slice(0, hit.index).trim();
      const rest = clause.text.slice(hit.index + hit.name.length).trim();
      if (!/^(?:(?:请|让|叫|麻烦|@|先|再|然后)\s*)*$/u.test(before)) continue;
      if (CHAIN_PROPOSE.test(rest)) {
        if (hit.ambiguous) ambiguous = true;
        else proposer = proposer ?? hit;
        used.add(index);
        continue;
      }
      if (CHAIN_REVIEW.test(rest) && !/提案|提办法|提方案/.test(rest)) {
        if (hit.ambiguous) ambiguous = true;
        else reviewer = reviewer ?? hit;
        used.add(index);
        continue;
      }
    }
    if (hits.length === 0 && CHAIN_MARKER_CLAUSE.test(clause.text)) {
      marker = true;
    }
  }
  if (proposer && reviewer) {
    const headEnd = Math.max(...used);
    for (let i = 0; i <= headEnd; i++) if (!used.has(i)) return undefined;
    const tail = clauses
      .slice(headEnd + 1)
      .map((clause) => clause.text)
      .join("，");
    if (!topicTailOk(tail, table, names)) return undefined;
    return { kind: "complete", proposer, reviewer };
  }
  if (marker) return { kind: "marker", ambiguous };
  return undefined;
}

// 独立作答模板（整句锚定）：[候选名单] + 独立 / 每人（都）/ 各自、分别、各（都）
// + 祈使动词。动词后紧跟完成体（「各自看了」「各自看完了」「各自都看了一下」）或
// 叙述前缀（「昨天各自看看」）均不命中。
function matchIndependent(core: string, names: string[]): boolean {
  // 可带礼貌请求标记（「请青禾和星火各自看看…」「请各自看看…」）。
  let rest = core.replace(/^(?:请(?!问)|让|叫|麻烦)\s*/u, "");
  const list = nameListSource(names);
  if (list) {
    const lead = new RegExp("^(?:" + list + ")\\s*", "u").exec(rest);
    if (lead) rest = rest.slice(lead[0].length);
  }
  if (rest.startsWith("独立")) {
    const after = rest.slice(2);
    const verb = matchLeadingVerb(after, ["作答", "回答", "看", "答"]);
    return verb !== undefined && verbTailOk(after.slice(verb.length));
  }
  if (rest.startsWith("每人")) {
    const after = rest.slice(2).replace(/^都/u, "");
    const verb = matchLeadingVerb(after, ["看一次", "答一次", "看", "答"]);
    return verb !== undefined && verbTailOk(after.slice(verb.length));
  }
  const lead = /^(?:各自|分别|各)/u.exec(rest);
  if (!lead) return false;
  const after = rest.slice(lead[0].length).replace(/^都/u, "");
  if (after.startsWith("看一次")) return verbTailOk(after.slice(3));
  if (after.startsWith("答一次")) return verbTailOk(after.slice(3));
  const verb = matchLeadingVerb(after, [
    "看看",
    "看一下",
    "看",
    "答一次",
    "回答",
    "答",
    "分析",
    "读",
    "聊聊",
  ]);
  return verb !== undefined && verbTailOk(after.slice(verb.length));
}

const ROLE_VERB =
  /^(?:负责|梳理|看看|看一下|看|查查|查一下|查|找找|找|复现|修复|修一下|修|检查|核对|整理|总结|分析|点评|评审|评|提案|提方案|提办法|测试|验证|确认|排查|定位|跟进|补充|回答|答|说说|讲|挑问题|挑刺|给方案|出方案|设计|评估|审|盯|管|跟|写|改|做)/u;
const ROLE_QUESTION =
  /(?:吗|呢|？|\?|是否|有没有|怎么|为什么|哪|什么|能不能|可否|多少|如何|是不是)/u;
const ROLE_PREFIX =
  /^(?:换(?:一下)?(?:职责|分工|角色)|职责|分工|角色)\s*[：:，,\s]*/u;

type RoleClause = { candidate: IntentCandidate; role: string };

// 临时职责必须是指派形态「动作动词 + 对象/范围」（「看客户端」「梳理触发路径」
// 「找复现条件」）：去掉动作动词后要有实际对象，且整段不得是评价/完成体描述
// （「分析很到位」「点评很犀利」「回答得很专业」「做得很好」「看了客户端」）。
// 仅当用户显式写了「换职责/职责/分工」前缀时才允许省略对象的裸动词。
function roleOf(rest: string, allowBareVerb: boolean): string | undefined {
  if (!rest || rest.length > 120) return undefined;
  if (ROLE_QUESTION.test(rest)) return undefined;
  const verb = ROLE_VERB.exec(rest);
  if (!verb) return undefined;
  const target = rest.slice(verb[0].length).trim();
  if (!target) return allowBareVerb ? rest : undefined;
  // 「分析的方案」「完的日志」「看了客户端」「确认过了」是名词化/完成体描述，
  // 不是「动词 + 对象」指派；「过滤条件」这类以「过」开头的对象不受影响。
  if (/^[的地了]/u.test(target) || /^完[的了]/u.test(target)) return undefined;
  if (/^过了/u.test(target)) return undefined;
  if (isEvaluative(rest)) return undefined;
  return rest;
}

function parseRoleClauses(
  clauses: Clause[],
  allowBareVerb: boolean,
): {
  roles: RoleClause[];
  ambiguous: boolean;
  unauthorized: boolean;
} {
  const roles: RoleClause[] = [];
  let ambiguous = false;
  let unauthorized = false;
  for (const clause of clauses) {
    const first = clause.hits.find((hit) => hit.index === 0);
    if (!first) continue;
    const rest = clause.text.slice(first.index + first.name.length).trim();
    const role = roleOf(rest, allowBareVerb);
    if (role === undefined) continue;
    if (first.ambiguous || !first.candidate) {
      ambiguous = true;
      continue;
    }
    if (!candidateEligible(first.candidate)) {
      unauthorized = true;
      continue;
    }
    if (!roles.some((item) => item.candidate.uid === first.candidate!.uid))
      roles.push({ candidate: first.candidate, role });
  }
  return { roles, ambiguous, unauthorized };
}

// 开头称呼名单：候选名（可多个，用、/和等并列）+ 分隔符（空白或 ，,：:）。
// 「@青禾 」「青禾，」「青禾、星火，」「青禾和星火 」都算称呼；「青禾和星火各自…」
// 不是称呼（名字后无分隔符），「青禾和星火的方案」也不是（后接「的」）。
function leadingVocative(
  text: string,
  table: NameEntry[],
): { end: number } | undefined {
  const list = nameListSource(table.map((entry) => entry.name));
  if (!list) return undefined;
  const match = new RegExp("^" + list + "[\\s，,：:]+", "u").exec(text);
  return match ? { end: match[0].length } : undefined;
}

// 剥离开头称呼；剥出的称呼仍由 addressedHits 计入目标，其余部分用整句模板判定。
function stripVocatives(
  instruction: string,
  table: NameEntry[],
): { core: string; stripped: boolean } {
  let core = instruction;
  let stripped = false;
  for (let round = 0; round < 3; round++) {
    const hit = leadingVocative(core, table);
    if (!hit) break;
    const rest = core.slice(hit.end);
    if (!rest) break;
    core = rest;
    stripped = true;
  }
  return { core, stripped };
}

// 多轮讨论整句模板（以整句开头 / 可选开头目标名单 + 「再」为锚）：
//   R-a 轮数起头：「再聊两轮：…」「聊 2 轮：…」「讨论 3 轮，…」
//   R-b 名单起头：「青禾、星火再聊两轮：…」「青禾再聊两轮这个方案」
// 名单起头必须带「再/多/又」：不带请求标记的「青禾和星火聊两轮…」是叙述。
// 轮数后紧跟 了/过/完/得/到/着 视为完成体；余部须过 topicTailOk（叙事/评价/
// 完成/否定/致谢、第三人「白鸦记录」均拒绝，落入 none）。
const ROUNDS_COUNT_TOKEN = "([0-9０-９一二两三四五六七八九十]+)";
const ROUNDS_VERB_SOURCE = "(?:聊|来|讨论|说|答|走|过|进行)";
const ROUNDS_FIRST_TEMPLATE = new RegExp(
  "^(?:再|多|又)?\\s*" +
    ROUNDS_VERB_SOURCE +
    "\\s*" +
    ROUNDS_COUNT_TOKEN +
    "\\s*轮",
  "u",
);

function matchRounds(
  core: string,
  table: NameEntry[],
  names: string[],
): RegExpExecArray | undefined {
  const templates: RegExp[] = [ROUNDS_FIRST_TEMPLATE];
  const list = nameListSource(names);
  if (list)
    templates.push(
      new RegExp(
        "^(?:(?:请(?!问)|让|叫|麻烦)\\s*)?(?:" +
          list +
          ")\\s*(?:再|多|又)\\s*" +
          ROUNDS_VERB_SOURCE +
          "\\s*" +
          ROUNDS_COUNT_TOKEN +
          "\\s*轮",
        "u",
      ),
    );
  for (const template of templates) {
    const match = template.exec(core);
    if (!match) continue;
    const after = core.slice(match[0].length).replace(/^\s+/u, "");
    if (/^[了过完得到着的]/u.test(after)) continue;
    const tail = after.replace(/^[\s，,：:；;、]+/u, "");
    if (!topicTailOk(tail, table, names)) continue;
    return match;
  }
  return undefined;
}

// 自指请求脚手架（按字面最长优先，避免「帮我看」回溯命中「帮我看了一下」）。
const SELF_PREFIXES = byLengthDesc([
  "只问我就",
  "只问我即可",
  "只问我行",
  "只问我可以",
  "问我就",
  "问我即可",
  "问我行",
  "问我可以",
  "只让我看",
  "只让我答",
  "只让我来",
  "只让我",
  "先问我",
  "只问我",
  "帮我看一下",
  "帮我看下",
  "帮我看看",
  "帮我看",
  "我自己看",
  "我自己答",
  "我自己来",
  "让我自己看",
  "让我自己答",
  "让我看",
  "让我来",
  "我来看看",
  "我来答",
  "我来看",
  "我先看",
  "我先说",
]);

// 「帮我看…」类脚手架在句中另有被称呼的候选目标时（「青禾，帮我看一下这个日志」
// 「@青禾 帮我看看这个方案」），目标是该候选而不是本人；其余自指脚手架始终是本人。
const HELP_SELF_PREFIXES = ["帮我看一下", "帮我看下", "帮我看看", "帮我看"];

// 只接受「脚手架 + 话题」：脚手架必须位于整句开头（致谢/复述「谢谢帮我看一下」
// 「刚才谢谢你帮我看了一下日志」「你帮我看的…」不以脚手架起头），脚手架后不得
// 紧跟完成体/名词化标记（「我自己看了一下」「我自己看完了」「帮我看的」）。
function matchSelf(core: string): { help: boolean } | undefined {
  const polite = /^(?:请(?!问)|麻烦你?)\s*/u.exec(core);
  const body = polite ? core.slice(polite[0].length) : core;
  const prefix = SELF_PREFIXES.find((item) => body.startsWith(item));
  if (prefix === undefined) return undefined;
  const after = body.slice(prefix.length).replace(/^[\s，,：:]+/u, "");
  if (after && /^[了过完得到错出着的]/u.test(after)) return undefined;
  return { help: HELP_SELF_PREFIXES.includes(prefix) };
}

// 统一指令门：任何可派发结果（控制/讨论请求，以及由请求推出的缺项）都必须先
// 被这里按整句模板识别为一种「显式请求」。识别顺序即优先级；每个识别器都要求
// 脚手架位于整句开头（可剥离开头称呼）并与整句闭合，只接受请求形态、拒绝评价/
// 陈述/完成体形态。返回 null 表示普通聊天、评价或陈述：只能落为仅材料或 none。
type Directive =
  | { kind: "control"; control: ControlParse }
  | { kind: "relay" }
  | { kind: "report" }
  | { kind: "chain"; chain: ChainParse }
  | { kind: "independent" }
  | {
      kind: "roles";
      roles: RoleClause[];
      ambiguous: boolean;
      unauthorized: boolean;
    }
  | { kind: "rounds"; match: RegExpExecArray }
  | { kind: "named" }
  | { kind: "self" };

function detectDirective(
  instruction: string,
  table: NameEntry[],
  names: string[],
  clauses: Clause[],
  hasAddressed: boolean,
): Directive | null {
  const control = parseControl(instruction);
  if (control) return { kind: "control", control };
  if (RELAY_PATTERN.test(instruction)) return { kind: "relay" };
  if (REPORT_PATTERN.test(instruction)) return { kind: "report" };
  const chain = parseChain(clauses, table, names);
  if (chain) return { kind: "chain", chain };
  const { core, stripped } = stripVocatives(instruction, table);
  if (matchIndependent(core, names)) return { kind: "independent" };
  const explicitRoles = ROLE_PREFIX.test(instruction);
  const roleParsed = parseRoleClauses(clauses, explicitRoles);
  if (
    roleParsed.roles.length >= 2 ||
    (explicitRoles && roleParsed.roles.length >= 1)
  )
    return { kind: "roles", ...roleParsed };
  const rounds = matchRounds(core, table, names);
  if (rounds) return { kind: "rounds", match: rounds };
  if (matchNamedTemplate(core, names, stripped)) return { kind: "named" };
  const self = matchSelf(core);
  if (self) {
    if (self.help && hasAddressed) return { kind: "named" };
    return { kind: "self" };
  }
  return null;
}

export function parseIntent(input: IntentInput): IntentResult {
  if (!input || typeof input !== "object")
    return { kind: "none", reason: "no_intent" };
  const source = input.source;
  if (
    typeof source !== "string" ||
    !(trustedIntentSources as readonly string[]).includes(source)
  )
    return { kind: "none", reason: "untrusted_source" };
  const actor = input.actor;
  if (!actor || actor.verified !== true)
    return { kind: "none", reason: "unverified_actor" };
  if (actor.authorized !== true)
    return { kind: "none", reason: "unauthorized_actor" };
  if (
    actor.role !== undefined &&
    actor.role !== "host" &&
    actor.role !== "member"
  )
    return { kind: "none", reason: "inactive_actor" };
  if (typeof actor.uid !== "string" || actor.uid.length === 0)
    return { kind: "none", reason: "unverified_actor" };

  const raw = typeof input.utterance === "string" ? input.utterance : "";
  // 旧命令优先：parseRoom 能识别的任何结果（含 invalid）都交回旧逻辑。
  if (isLegacyRoomCommand(raw))
    return { kind: "none", reason: "legacy_command" };

  const selection = input.selection;
  const selectionText =
    selection !== undefined &&
    selection.readable === true &&
    typeof selection.text === "string" &&
    selection.text.trim().length > 0
      ? selection.text.trim()
      : undefined;
  const selectionUnreadable =
    selection !== undefined && selectionText === undefined;
  const selectionRef: IntentRef | undefined =
    selection !== undefined && selectionText !== undefined
      ? { messageId: selection.messageId }
      : undefined;

  const { instructionRaw, pasted } = splitMaterial(raw);
  const instruction = normalizeInstruction(instructionRaw);
  const materialText =
    [pasted, selectionText]
      .filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      )
      .join("\n") || undefined;
  let materialIssue: IntentMissingItem | undefined;
  if (materialText !== undefined) {
    if (!cleanText(materialText)) materialIssue = "material_invalid";
    else if (codePointCount(materialText) > limits.material)
      materialIssue = "material_too_long";
  }

  const table = buildNameTable(
    Array.isArray(input.candidates) ? input.candidates : [],
  );
  const candidateNames = table.map((entry) => entry.name);
  const clauses: Clause[] = splitClauses(instruction).map((text) => ({
    text,
    hits: findNameHits(text, table),
  }));
  const addressed = clauses.flatMap(addressedHits);
  const allHitNames = clauses.flatMap((clause) =>
    clause.hits.map((hit) => hit.name),
  );
  const resolved = resolveTargets(addressed);

  type DraftExtra = {
    targets?: IntentTarget[];
    mode?: CollabMode;
    rounds?: number;
  };
  const draftOf = (extra?: DraftExtra): IntentDraft => ({
    utterance: raw,
    ...(selection !== undefined
      ? { selection: { messageId: selection.messageId } }
      : {}),
    ...(extra?.targets && extra.targets.length
      ? { targets: extra.targets }
      : {}),
    ...(extra?.mode !== undefined ? { mode: extra.mode } : {}),
    ...(extra?.rounds !== undefined ? { rounds: extra.rounds } : {}),
  });
  const missingResult = (
    items: IntentMissingItem[],
    extra?: DraftExtra,
  ): IntentResult => ({
    kind: "missing",
    items: sortMissing(items),
    draft: draftOf(extra),
  });

  const finishDiscuss = (args: {
    mode: CollabMode;
    targets: IntentTarget[];
    rounds: 1 | 2 | 3;
    roles: IntentRole[];
    items: IntentMissingItem[];
    residual: string;
    topicItem: "empty_question" | "ambiguous_topic";
    checkResidual: boolean;
  }): IntentResult => {
    const items = [...args.items];
    if (args.mode === "solo") {
      if (args.targets.length === 0) items.push("missing_target");
      else if (args.targets.length > 1) items.push("invalid_target_count");
    } else if (args.mode === "independent" || args.mode === "chain") {
      if (args.targets.length < 2) items.push("missing_target");
      else if (args.targets.length > 2) items.push("invalid_target_count");
    } else {
      if (args.targets.length === 0) items.push("missing_target");
      else if (args.targets.length > limits.targets)
        items.push("invalid_target_count");
      if (args.targets.length * args.rounds > limits.turns)
        items.push("rounds_exceeded");
    }
    if (args.rounds < 1 || args.rounds > limits.rounds)
      items.push("rounds_exceeded");
    if (
      args.checkResidual &&
      args.residual.length === 0 &&
      materialText === undefined
    )
      items.push(args.topicItem);
    if (
      (selectionUnreadable || NEEDS_MATERIAL.test(instruction)) &&
      materialText === undefined
    )
      items.push("paste_material");
    if (materialIssue !== undefined && materialText !== undefined)
      items.push(materialIssue);
    if (!instruction.trim()) items.push("empty_question");
    else if (!cleanText(instruction)) items.push("invalid_question");
    else if (codePointCount(instruction) > limits.question)
      items.push("question_too_long");
    const extra: DraftExtra = {
      targets: args.targets,
      mode: args.mode,
      rounds: args.rounds,
    };
    if (items.length) return missingResult(items, extra);
    const request: IntentDiscussRequest = {
      type: "discuss",
      mode: args.mode,
      targets: args.targets,
      rounds: args.rounds,
      question: instruction,
      ...(materialText !== undefined
        ? { material: { text: materialText } }
        : {}),
      ...(selectionRef !== undefined ? { sourceRef: selectionRef } : {}),
      roles: args.roles,
    };
    return { kind: "request", request };
  };

  // 统一指令门：整句话在这里一次性判定是否属于「显式请求」。下面所有可派发
  // 结果（控制/讨论请求，以及由请求推出的缺项）都只能来自这个判定；未被识别
  // 的普通聊天、评价与陈述直接走非派发出口（仅材料/引用或 none）。
  const directive = detectDirective(
    instruction,
    table,
    candidateNames,
    clauses,
    addressed.length > 0,
  );
  const nonDirectiveResult = (): IntentResult => {
    if (materialText !== undefined) {
      if (materialIssue !== undefined) return missingResult([materialIssue]);
      return {
        kind: "materials_only",
        material: { text: materialText },
        refs: selectionRef !== undefined ? [selectionRef] : [],
      };
    }
    if (selectionUnreadable) return missingResult(["paste_material"]);
    return { kind: "none", reason: "no_intent" };
  };
  if (directive === null) return nonDirectiveResult();

  const selfSolo = (): IntentResult =>
    finishDiscuss({
      mode: "solo",
      targets: [{ uid: actor.uid }],
      rounds: 1,
      roles: [],
      items: [],
      residual: residualOf(instruction, allHitNames),
      topicItem: "empty_question",
      checkResidual: true,
    });

  switch (directive.kind) {
    // 1. 非旧命令的整句控制指令（暂停/继续/结束/打断/补充/替换）。
    case "control": {
      const control = directive.control;
      if ("missing" in control) return missingResult(control.missing);
      const request: IntentControlRequest = {
        type: "control",
        action: control.action,
        ...(control.text !== undefined ? { text: control.text } : {}),
        ...(selectionRef !== undefined &&
        (control.action === "append" || control.action === "replace")
          ? { sourceRef: selectionRef }
          : {}),
      };
      return { kind: "request", request };
    }

    // 2. 接力执行与汇报：只返回候选意图与固定能力提示，不改授权。
    case "relay":
    case "report": {
      const transition: IntentTransition =
        directive.kind === "relay" ? "relay_execution" : "reporting";
      const items: IntentMissingItem[] = [];
      if (resolved.ambiguous) items.push("ambiguous_name");
      if (resolved.unauthorized) items.push("unauthorized_target");
      if (resolved.targets.length > 1) items.push("invalid_target_count");
      if (items.length)
        return missingResult(items, { targets: resolved.targets });
      return {
        kind: "candidate",
        transition,
        candidate: resolved.targets[0] ?? null,
        notice: intentNotices[transition],
      };
    }

    // 3. 链式：先提案再点评 / A 提办法 B 挑问题 / X 评 Y（按 [提案者, 点评者] 排序）。
    case "chain": {
      const chain = directive.chain;
      if (chain.kind === "marker")
        return missingResult(
          chain.ambiguous
            ? ["ambiguous_name", "missing_target"]
            : ["missing_target"],
          { mode: "chain" },
        );
      const { proposer, reviewer } = chain;
      const items: IntentMissingItem[] = [];
      if (proposer.ambiguous || reviewer.ambiguous)
        items.push("ambiguous_name");
      const p = proposer.candidate;
      const r = reviewer.candidate;
      if (!proposer.ambiguous && p && !candidateEligible(p))
        items.push("unauthorized_target");
      if (!reviewer.ambiguous && r && !candidateEligible(r))
        items.push("unauthorized_target");
      const targets: IntentTarget[] = [];
      if (!proposer.ambiguous && p && candidateEligible(p))
        targets.push(targetOf(p));
      if (
        !reviewer.ambiguous &&
        r &&
        candidateEligible(r) &&
        !targets.some((target) => target.uid === r.uid)
      )
        targets.push(targetOf(r));
      if (
        !proposer.ambiguous &&
        !reviewer.ambiguous &&
        p &&
        r &&
        p.uid === r.uid
      )
        items.push("missing_target");
      if (targets.length < 2 && items.length === 0)
        items.push("missing_target");
      return finishDiscuss({
        mode: "chain",
        targets,
        rounds: 1,
        roles: [],
        items,
        residual: residualOf(instruction, allHitNames, CHAIN_WORDS),
        topicItem: "ambiguous_topic",
        checkResidual: true,
      });
    }

    // 4. 独立作答：各自看看 / 各看一次 / 各答一次，恰好 2 个目标、同一冻结输入。
    case "independent": {
      const items: IntentMissingItem[] = [];
      if (resolved.ambiguous) items.push("ambiguous_name");
      if (resolved.unauthorized) items.push("unauthorized_target");
      if (ROUNDS_MENTION.test(instruction)) items.push("ambiguous_mode");
      return finishDiscuss({
        mode: "independent",
        targets: resolved.targets,
        rounds: 1,
        roles: [],
        items,
        residual: residualOf(instruction, allHitNames),
        topicItem: "ambiguous_topic",
        checkResidual: true,
      });
    }

    // 5. 临时职责：至少两个「候选 + 指派」短句，或显式「换职责」前缀。
    //    与「再来 N 轮」同时出现时按字面取轮数；职责只是本次话题的惰性文本。
    case "roles": {
      const items: IntentMissingItem[] = [];
      if (resolved.ambiguous || directive.ambiguous)
        items.push("ambiguous_name");
      if (resolved.unauthorized || directive.unauthorized)
        items.push("unauthorized_target");
      const targets = [...resolved.targets];
      const roles: IntentRole[] = [];
      for (const roleClause of directive.roles) {
        const { candidate, role } = roleClause;
        if (!targets.some((target) => target.uid === candidate.uid))
          targets.push(targetOf(candidate));
        roles.push({ uid: candidate.uid, role });
      }
      let rounds: 1 | 2 | 3 = 1;
      const roundsMatch = ROUNDS_MENTION.exec(instruction);
      if (roundsMatch) {
        const count = parseRoundCount(roundsMatch[1]);
        if (count === undefined || count < 1 || count > limits.rounds) {
          items.push("rounds_exceeded");
          return missingResult(items, {
            targets,
            mode: "discuss",
            rounds: count ?? 0,
          });
        }
        rounds = count as 1 | 2 | 3;
      }
      return finishDiscuss({
        mode: "discuss",
        targets,
        rounds,
        roles,
        items,
        residual: "",
        topicItem: "ambiguous_topic",
        checkResidual: false,
      });
    }

    // 6. 多轮讨论：再聊 N 轮 / 聊 N 轮 / 讨论 N 轮（中文数字与阿拉伯数字）。
    case "rounds": {
      const count = parseRoundCount(directive.match[1]);
      const items: IntentMissingItem[] = [];
      if (resolved.ambiguous) items.push("ambiguous_name");
      if (resolved.unauthorized) items.push("unauthorized_target");
      if (count === undefined || count < 1 || count > limits.rounds) {
        items.push("rounds_exceeded");
        return missingResult(items, {
          targets: resolved.targets,
          mode: "discuss",
          rounds: count ?? 0,
        });
      }
      return finishDiscuss({
        mode: "discuss",
        targets: resolved.targets,
        rounds: count as 1 | 2 | 3,
        roles: [],
        items,
        residual: residualOf(instruction, allHitNames),
        topicItem: "ambiguous_topic",
        checkResidual: true,
      });
    }

    // 7. 单人/多人显式请求：只有前置请求标记、@/名单+祈使动词时才成为请求；
    //    普通聊天、陈述与提及即使含候选名也只返回 none，不猜测派发。
    case "named": {
      if (resolved.targets.length > 1) {
        const items: IntentMissingItem[] = ["ambiguous_mode"];
        if (resolved.ambiguous) items.push("ambiguous_name");
        if (resolved.unauthorized) items.push("unauthorized_target");
        return missingResult(items, { targets: resolved.targets });
      }
      if (resolved.targets.length === 1) {
        return finishDiscuss({
          mode: "solo",
          targets: resolved.targets,
          rounds: 1,
          roles: [],
          items: resolved.ambiguous ? ["ambiguous_name"] : [],
          residual: residualOf(instruction, allHitNames),
          topicItem: "empty_question",
          checkResidual: true,
        });
      }
      if (resolved.ambiguous || resolved.unauthorized) {
        const items: IntentMissingItem[] = [];
        if (resolved.ambiguous) items.push("ambiguous_name");
        if (resolved.unauthorized) items.push("unauthorized_target");
        return missingResult(items);
      }
      // 有显式请求标记但未称呼到候选名（如「请看看这个方案」）：不猜测派发。
      return nonDirectiveResult();
    }

    case "self":
      return selfSolo();
  }
  // 指令门已覆盖全部 Directive 分支；此出口仅在类型扩展未同步时兜底（fail-closed）。
  return nonDirectiveResult();
}

// ---------- C04 (#162): 自然语言汇报切换（确定性、无 IO、不改输入） ----------
// 整句锚定模板：只把整句话映射为 C01 既有的 stop / update / instruction 动作，
// 真正的裁决仍全部交给 decideReport。有歧义只回缺项（不转发、不静默冻结），
// 任何扩大只经 C01 产出 pending 方案，这里永远不产出 confirm。

export type ReportSwitchSource = "member_mention" | "web_member";
export type ReportSwitchMissing = "ambiguous_switch" | "text_too_long";

export type ReportSwitchRequest =
  | { type: "report"; action: "stop" }
  | {
      type: "report";
      action: "update";
      mode: "final" | "milestone";
      trigger: "on_result" | "on_milestone";
    }
  | { type: "report"; action: "instruction"; text: string };

export type ReportSwitchAction = ReportSwitchRequest;

export type ReportSwitchParse =
  | { kind: "none" }
  | { kind: "request"; request: ReportSwitchRequest; normalized: string }
  | { kind: "missing"; items: ReportSwitchMissing[]; utterance: string };

// 飞书固定回执与网页面板提示共用同一文案常量（飞书侧只加【星环】前缀）。
export const reportSwitchPrompts: Record<ReportSwitchMissing, string> = {
  ambiguous_switch:
    "请说清楚要切换成哪一种：先给我看 / 做完只发结果 / 今天同步进度 / 先别发了，继续做。",
  text_too_long: "内容过长，请精简到一句话内再说一次。",
};

// 与 reportInstructionText 的上限一致（1–800 个 Unicode 码点）。
const REPORT_SWITCH_TEXT_LIMIT = 800;
const SWITCH_TRAILING = /[。！!～~.]+$/u;
const SWITCH_POLITE_HEAD = /^(?:麻烦你|麻烦|请(?!问))\s*/u;
// 致谢/回顾/疑问等叙述性开头或疑问收尾不是本人指令。
const SWITCH_NOISE_HEAD =
  /^(?:谢谢|感谢|辛苦|刚才|刚刚|昨天|上周|上次|之前|以前|已经|听说|据说|如果|要是|是否|能不能|可不可以|为什么|怎么)/u;
const SWITCH_QUESTION_TAIL = /(?:吗|呢|么|[?？])$/u;
const SWITCH_MATERIAL_MARK = /(?:^|\n)\s*(?:材料|引用|原文)\s*[:：]/u;

function normalizeReportSwitch(raw: string): string {
  let text = raw.replace(/\s+/gu, " ").trim();
  text = text.replace(SWITCH_TRAILING, "").trim();
  const polite = SWITCH_POLITE_HEAD.exec(text);
  if (polite) text = text.slice(polite[0].length).trim();
  return text.replace(SWITCH_TRAILING, "").trim();
}

// 停发/收紧到「先给我看」的全部整句模板（停止类）。句尾多出成分（如「到群」）
// 一律不命中，交由 C01 归为含混并只回缺项，绝不猜测。
const SWITCH_STOP =
  /^(?:先|暂时|暂)?(?:别|不要|不用|不|停止|停)(?:再)?(?:自动)?(?:发|汇报|报告|同步|外发)(?:了|吧|啦)?(?:[，,、]?\s*(?:继续做|继续干|继续吧|继续|接着做|接着干))?$/u;
// 最终结果（C01 未识别的两类目标之一）：整句只允许这些词。
const SWITCH_FINAL =
  /^(?:做完|完成后|结束)?(?:只|仅)(?:发|给我|同步|报|汇报)(?:最后|最终)?的?(?:结果|结论)(?:就行|就好)?$/u;
// 阶段进度：时间词只作语义提示，绝不改写到期时间。
const SWITCH_PROGRESS =
  /^(?:今天|现在|之后|以后)?(?:同步|发|报|汇报)(?:一下|下)?(?:进度|阶段进度)(?:给我看)?$/u;

export function parseReportSwitch(input: {
  text: string;
  source: ReportSwitchSource;
}): ReportSwitchParse {
  if (!input || typeof input !== "object") return { kind: "none" };
  if (input.source !== "member_mention" && input.source !== "web_member")
    return { kind: "none" };
  const raw = typeof input.text === "string" ? input.text : "";
  if (!raw.trim()) return { kind: "none" };
  // 旧命令（暂停/继续/结束/补充/替换等）与含材料/引用的消息永不参与汇报切换。
  if (isLegacyRoomCommand(raw.trim())) return { kind: "none" };
  if (raw.includes("```") || SWITCH_MATERIAL_MARK.test(raw))
    return { kind: "none" };
  const { pasted } = splitMaterial(raw);
  if (pasted !== undefined) return { kind: "none" };
  const normalized = normalizeReportSwitch(raw);
  const length = codePointCount(normalized);
  if (length <= 0) return { kind: "none" };
  if (length > REPORT_SWITCH_TEXT_LIMIT)
    return { kind: "missing", items: ["text_too_long"], utterance: raw };
  if (SWITCH_NOISE_HEAD.test(normalized)) return { kind: "none" };
  if (SWITCH_QUESTION_TAIL.test(normalized)) return { kind: "none" };
  // C01 是唯一事实源：widen/负向/收紧句式一律原样以 instruction 转发，由
  // decideReport 的 classifyReportInstruction 再判一次，绝不复制第二份策略表。
  const classified = classifyReportInstruction(normalized, "control");
  if (
    classified.kind === "widen" ||
    classified.kind === "negate" ||
    classified.kind === "require_review" ||
    classified.kind === "replace_require_review"
  )
    return {
      kind: "request",
      request: { type: "report", action: "instruction", text: normalized },
      normalized,
    };
  if (SWITCH_STOP.test(normalized))
    return {
      kind: "request",
      request: { type: "report", action: "stop" },
      normalized,
    };
  // 含汇报意图关键词但未命中任何整句模板：只回缺项，不转发、不冻结。
  if (classified.kind === "ambiguous")
    return { kind: "missing", items: ["ambiguous_switch"], utterance: raw };
  if (SWITCH_FINAL.test(normalized))
    return {
      kind: "request",
      request: {
        type: "report",
        action: "update",
        mode: "final",
        trigger: "on_result",
      },
      normalized,
    };
  if (SWITCH_PROGRESS.test(normalized))
    return {
      kind: "request",
      request: {
        type: "report",
        action: "update",
        mode: "milestone",
        trigger: "on_milestone",
      },
      normalized,
    };
  return { kind: "none" };
}

// D03 (#164): 自然语言指定接力临时分工。纯函数、无时钟、无 I/O、无新依赖：
// 只把已鉴权的发言里「名字 + 角色词」的短句映射到候选成员，不猜未知名、
// 不替他人同意，也不产生任何授权写入。目的与验收仍由发起人在表单里确认。
export type RelayDraftRole = "tester" | "fixer" | "acceptor";
export type RelayDraftCandidate = {
  uid: string;
  name: string;
  aliases?: string[];
};
export type RelayDraftRoleParse = {
  uid?: string;
  ambiguous: boolean;
  unknown: string[];
};
export type RelayInstructionResult =
  | { kind: "none" }
  | {
      kind: "parsed";
      assignments: Partial<Record<RelayDraftRole, string>>;
      roles: Record<RelayDraftRole, RelayDraftRoleParse>;
      goal: string;
      ignored: string[];
    };

const RELAY_ROLE_WORDS: readonly [RelayDraftRole, RegExp][] = [
  ["acceptor", /验收|核对|审核|把关/u],
  ["fixer", /修订|修复|修改|整改|改正|修正/u],
  ["tester", /首测|初测|测试|复现|复核|验证/u],
];

export function parseRelayInstruction(
  text: string,
  candidates: readonly RelayDraftCandidate[],
): RelayInstructionResult {
  if (typeof text !== "string") return { kind: "none" };
  const raw = text.slice(0, 4000);
  const named: { name: string; uid: string }[] = [];
  for (const candidate of candidates ?? []) {
    if (
      !candidate ||
      typeof candidate.uid !== "string" ||
      !candidate.uid ||
      typeof candidate.name !== "string"
    )
      continue;
    for (const name of [candidate.name, ...(candidate.aliases ?? [])]) {
      if (typeof name !== "string") continue;
      const trimmed = name.trim();
      if (trimmed) named.push({ name: trimmed, uid: candidate.uid });
    }
  }
  named.sort((a, b) => b.name.length - a.name.length);
  const emptyRole = (): RelayDraftRoleParse => ({
    ambiguous: false,
    unknown: [],
  });
  const roles: Record<RelayDraftRole, RelayDraftRoleParse> = {
    tester: emptyRole(),
    fixer: emptyRole(),
    acceptor: emptyRole(),
  };
  const seenNames: Partial<Record<RelayDraftRole, Set<string>>> = {};
  const clauses = raw
    .split(/[，,、;；\n。.!！?？]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
  let sawRoleClause = false;
  const ignored: string[] = [];
  const goalMatch = /目标[:：]\s*([^\n]{1,2000})/u.exec(raw);
  const goal = goalMatch ? goalMatch[1].trim() : "";
  for (const clause of clauses) {
    let role: RelayDraftRole | undefined;
    for (const [key, pattern] of RELAY_ROLE_WORDS) {
      if (pattern.test(clause)) {
        role = key;
        break;
      }
    }
    if (!role) {
      if (clause !== goalMatch?.[0]) ignored.push(clause.slice(0, 120));
      continue;
    }
    sawRoleClause = true;
    const covered: { start: number; end: number }[] = [];
    const uids = new Set<string>();
    for (const item of named) {
      let from = 0;
      while (from <= clause.length) {
        const index = clause.indexOf(item.name, from);
        if (index < 0) break;
        const end = index + item.name.length;
        const overlaps = covered.some(
          (span) => index < span.end && end > span.start,
        );
        if (!overlaps) {
          covered.push({ start: index, end });
          uids.add(item.uid);
        }
        from = index + 1;
      }
    }
    const parse = roles[role];
    if (!uids.size) {
      parse.unknown.push(clause.slice(0, 120));
      continue;
    }
    if (uids.size > 1) {
      parse.ambiguous = true;
      delete parse.uid;
      delete seenNames[role];
      continue;
    }
    const uid = [...uids][0];
    if (parse.ambiguous) continue;
    const seen = (seenNames[role] ??= new Set());
    if (parse.uid !== undefined && parse.uid !== uid) {
      parse.ambiguous = true;
      delete parse.uid;
      continue;
    }
    seen.add(uid);
    parse.uid = uid;
  }
  if (!sawRoleClause) return { kind: "none" };
  const assignments: Partial<Record<RelayDraftRole, string>> = {};
  for (const role of ["tester", "fixer", "acceptor"] as const)
    if (roles[role].uid !== undefined) assignments[role] = roles[role].uid;
  return {
    kind: "parsed",
    assignments,
    roles,
    goal: goal.slice(0, 2000),
    ignored,
  };
}
