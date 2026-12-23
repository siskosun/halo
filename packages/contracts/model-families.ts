export const modelFamilyIds = [
  "gpt-6",
  "gpt-5",
  "claude-sonnet",
  "claude-opus",
  "gemini",
  "deepseek",
  "qwen",
  "kimi",
  "glm",
  "minimax",
  "hy4",
  "other",
] as const;

export type ModelFamilyId = (typeof modelFamilyIds)[number];

export const modelFamilyLabels: Record<ModelFamilyId, string> = {
  "gpt-6": "GPT-6 系列",
  "gpt-5": "GPT-5 系列",
  "claude-sonnet": "Claude Sonnet 系列",
  "claude-opus": "Claude Opus 系列",
  gemini: "Gemini 系列",
  deepseek: "DeepSeek 系列",
  qwen: "通义千问 Qwen 系列",
  kimi: "Kimi 系列",
  glm: "智谱 GLM 系列",
  minimax: "MiniMax 系列",
  hy4: "Hy4 系列",
  other: "其他模型",
};

const legacyModelFamilyLabels: Record<string, string> = {
  "gpt-4o": "GPT-4o 系列",
};

export const modelFamilyChoices: [string, string][] = modelFamilyIds.map(
  (id) => [id, modelFamilyLabels[id]],
);

export function modelFamilyLabel(id: string): string {
  return (
    modelFamilyLabels[id as ModelFamilyId] ||
    legacyModelFamilyLabels[id] ||
    id
  );
}

export function normalizeModelFamily(raw: unknown): ModelFamilyId {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/^[a-z0-9_-]+\//, "");
  if (/gpt-6/.test(s)) return "gpt-6";
  if (/gpt-5/.test(s)) return "gpt-5";
  if (/claude/.test(s) && /opus/.test(s)) return "claude-opus";
  if (/claude/.test(s) || /sonnet/.test(s)) return "claude-sonnet";
  if (/gemini/.test(s)) return "gemini";
  if (/deepseek/.test(s)) return "deepseek";
  if (/qwen|通义/.test(s)) return "qwen";
  if (/kimi|moonshot/.test(s)) return "kimi";
  if (/\bglm\b|chatglm/.test(s)) return "glm";
  if (/minimax|abab/.test(s)) return "minimax";
  if (/hy-?4/.test(s)) return "hy4";
  return "other";
}

export function cleanReportedModel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  if (
    !s ||
    s.length > 60 ||
    !/^[\p{L}\p{N}._/ -]+$/u.test(s) ||
    /(wb_|wbo_|sk-|token|secret|password|密码|密钥)/i.test(s)
  )
    return undefined;
  return s;
}
