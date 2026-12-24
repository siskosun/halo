export const COLLAB_PRESETS = {
  standard: {
    label: "标准协作（推荐）",
    hint: "会推荐与你专长匹配的公开求助，正常节奏提醒（每天最多 6 次）；点名给你的定向邀请照常单独提醒。",
    discover: true,
    digest: false,
    daily: 6,
  },
  lightDigest: {
    label: "轻量提醒 · 少打扰",
    hint: "仍会推荐匹配的公开求助，但普通线索合并为摘要、每天最多提醒 3 次；定向邀请照常单独提醒。",
    discover: true,
    digest: true,
    daily: 3,
  },
  directOnly: {
    label: "只接点名求助",
    hint: "关闭普通撮合线索推荐，不再被泛泛的公开求助打扰；点名找你的定向邀请照常进待办并提醒。",
    discover: false,
    digest: false,
    daily: 6,
  },
} as const;

export type CollabPresetKey = keyof typeof COLLAB_PRESETS;

export const DEFAULT_COLLAB_ENABLED = [
  "register_need",
  "take_part",
  "share_finding",
  "follow_up",
  "ask",
  "reply",
];

export function matchCollabPreset(p?: {
  discover?: boolean;
  digest?: boolean;
  daily?: number;
  muted?: boolean;
}): CollabPresetKey | undefined {
  if (!p) return "standard";
  const digest = p.digest === true;
  const muted = p.muted === true;
  if (muted) return undefined;
  for (const key of Object.keys(COLLAB_PRESETS) as CollabPresetKey[]) {
    const c = COLLAB_PRESETS[key];
    if (c.discover === (p.discover !== false) && c.digest === digest && c.daily === (p.daily ?? c.daily))
      return key;
  }
  return undefined;
}

export function collabProfilePayload(
  key: CollabPresetKey,
  base: {
    task: string;
    subjects: string[];
    enabled?: string[];
    agent?: string;
    model?: string;
    tools?: string[];
  },
) {
  const preset = COLLAB_PRESETS[key] || COLLAB_PRESETS.standard;
  return {
    task: base.task,
    discover: preset.discover,
    digest: preset.digest,
    muted: false,
    daily: preset.daily,
    subjects: base.subjects.slice(0, 12),
    enabled: (base.enabled?.length ? base.enabled : DEFAULT_COLLAB_ENABLED).slice(0, 20),
    tools: (base.tools || []).slice(0, 12),
    ...(base.agent ? { agent: base.agent } : {}),
    ...(base.model ? { model: base.model } : {}),
  };
}
