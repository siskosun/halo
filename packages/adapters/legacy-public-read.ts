// Frozen pre-discovery presets. Never infer access from a writable space,
// a client version, or a partial match against today's changing presets.
const daily = [
  "home",
  "list_spaces",
  "create_task",
  "request_status",
  "list_drafts",
  "update_draft",
  "search_knowledge",
  "inspect_knowledge",
  "capture_draft",
  "ask",
  "reply",
  "challenge",
  "inbox",
];
const sharing = [...daily, "checkout_knowledge"];
const reading = [
  "home",
  "list_spaces",
  "search_knowledge",
  "inspect_knowledge",
  "review_fit",
  "list_topics",
  "read_thread",
  "evidence_detail",
  "attachment",
  "work_board",
  "open_needs",
  "inbox",
  "impact",
  "request_status",
];
const presets = [
  reading,
  daily,
  sharing,
  [...sharing, "share_experience", "withdraw_experience"],
];

type OAuthScope = {
  createdAt: number;
  actions: string[];
  commonsOnly: boolean;
  task?: string;
  autonomous: boolean;
  includeCommons: boolean;
};

// An operator must attest the first deployment time. created_at is the
// original DB issuance time, unchanged by access-token rotation.
export function legacyPublicRead(row: OAuthScope) {
  const cutoff = Number(process.env.WB_LEGACY_COMMONS_BEFORE_MS);
  if (
    !Number.isSafeInteger(cutoff) ||
    cutoff <= 0 ||
    cutoff > Date.now() ||
    !Number.isSafeInteger(row.createdAt) ||
    row.createdAt <= 0 ||
    row.createdAt >= cutoff ||
    !row.commonsOnly ||
    row.task ||
    row.autonomous ||
    row.includeCommons
  )
    return false;
  return presets.some(
    (preset) =>
      preset.length === row.actions.length &&
      preset.every((a) => row.actions.includes(a)),
  );
}
