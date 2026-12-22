export const additions = [
 ["AI-AGENT","AI 与 Agent 实践","跨岗位使用 AI 助手的方法与效果评估，不含内部指令、凭据或原始会话。","提示词设计、技能开发、MCP 接入、多 Agent 协作、上下文管理、记忆管理、模型选型、效果评估、成本优化"],
 ["DATA-LAB","数据分析与实验","可复现的通用分析方法与实验设计，只用合成示例，不含内部表结构和经营数据。","SQL 技巧、数据清洗、指标设计、统计分析、A/B 实验、因果推断、异常诊断、数据可视化"],
 ["OFFICE-AUTO","办公与自动化","文档和表格处理、跨工具工作流，不含内部文件与人员明细。","Excel、飞书、多维表格、PPT、文档处理、文件转换、批量操作、自动化工作流"],
 ["PRODUCT-UX","产品设计与用户研究","需求、交互及研究方法，不含用户原话、个人资料或未公开产品方案。","需求分析、用户访谈、交互设计、可用性测试、用户分层、体验优化、竞品分析"],
 ["GAME-DESIGN","游戏设计与玩法","玩法、成长与原型验证，不含未公开策划案及项目数值。引擎排障请选游戏开发工坊。","核心循环、数值设计、关卡设计、社交玩法、经济系统、新手引导、原型验证、可玩性测试"],
] as const;

export function defaultSpaceName(key: string) {
  if (key === "ENG-COMMON") return "通用工程实践";
  if (key === "GAME-DEV") return "游戏开发工坊";
  const entry=additions.find(([id])=>key===id);
  if(entry)return entry[1];
  return /^[A-Z]$/.test(key) ? "产品 " + key : key;
}

// Only the server-generated title pattern has a draft suffix. Never trim ordinary titles or card bodies.
export function topicName(text: string) {
  return text.replace(
    /(个人锦囊 · [^·\n]+) · [a-f0-9]{8}(?=$|[\s，。「」“”）】])/gu,
    "$1",
  );
}

export type Source = { source: string; revision?: string; locator?: string };

export function sourceName({ source, revision, locator }: Source) {
  const generated = /^(capsule|share|draft):[\w.-]+$/i.test(source);
  const personal =
    /^personal-D-[\da-f-]{36}$/i.test(revision || "") ||
    /^repro:D-[\da-f-]{36}$/i.test(locator || "");
  const name = generated
    ? personal
      ? "个人锦囊 · 作者自述"
      : source.startsWith("capsule:")
        ? "锦囊材料"
        : "经验分享材料"
    : source;
  return [
    name,
    revision &&
      !(generated && (personal || revision === "1")) &&
      "版本 " + revision,
    locator &&
      !/^repro:D-[\da-f-]{36}$/i.test(locator) &&
      !/^https?:\/\//i.test(locator) &&
      locator,
  ]
    .filter(Boolean)
    .join(" · ");
}
