import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import {
  collabRequest,
  expectedTurns,
  limits,
  payloadDigest,
  type CollabMode,
} from "../contracts/room-collab.ts";
import type { RoomInput } from "../contracts/room.ts";
import {
  parseIntent,
  type IntentCandidate,
  type IntentMissingItem,
  type IntentSelection,
} from "../domain/room-intent.ts";
import { parseRoom } from "../domain/room.ts";
import { hash } from "../domain/model.ts";
import { submitCollabTx } from "./room.ts";
import { defaultTopicId } from "./room-topics.ts";

// B08 (#157): deterministic "一起看看" entry for an existing Feishu group.
// Pure parser + fixed texts + the propose/confirm transactions. Zero model
// calls: only parseRoom/parseIntent (pure) and PostgreSQL. Every user facing
// string is a fixed template; nothing private (drafts, answer bodies, invite
// ids, room ids, tokens, links) is ever written into an outbound row.

// ---------- Entry syntax (pure) ----------

export const GROUP_ENTRY_PREFIX = "一起看看";
export const GROUP_ENTRY_WORDS = {
  confirm: ["确认", "开始"],
  cancel: ["取消", "算了"],
  progress: ["进度", "状态"],
} as const;
export const GROUP_ENTRY_WHOLE = {
  confirm: "确认一起看看",
  cancel: "取消一起看看",
} as const;

export type GroupEntryCommand =
  | { kind: "propose"; instruction: string }
  | { kind: "confirm" }
  | { kind: "cancel" }
  | { kind: "progress" }
  | { kind: "none" };

// The prefix must be the whole start of the sentence (followed by whitespace,
// punctuation or the end), so ordinary chat that merely contains the words is
// never treated as an entry. Legacy commands always win: parseRoom first.
const ENTRY_HEAD = /^一起看看(?=$|[\s\p{P}])/u;

export function parseGroupEntry(text: string): GroupEntryCommand {
  const raw = typeof text === "string" ? text : "";
  if (parseRoom(raw).kind !== "help") return { kind: "none" };
  const trimmed = raw.trim();
  if (trimmed === GROUP_ENTRY_WHOLE.confirm) return { kind: "confirm" };
  if (trimmed === GROUP_ENTRY_WHOLE.cancel) return { kind: "cancel" };
  if (!ENTRY_HEAD.test(trimmed)) return { kind: "none" };
  const tail = trimmed
    .slice(GROUP_ENTRY_PREFIX.length)
    .replace(/^[\s\u3000\p{P}]+/u, "")
    .trim();
  const word = tail.replace(/[\s\p{P}]+$/u, "");
  if ((GROUP_ENTRY_WORDS.confirm as readonly string[]).includes(word))
    return { kind: "confirm" };
  if ((GROUP_ENTRY_WORDS.cancel as readonly string[]).includes(word))
    return { kind: "cancel" };
  if ((GROUP_ENTRY_WORDS.progress as readonly string[]).includes(word))
    return { kind: "progress" };
  return { kind: "propose", instruction: tail };
}

// ---------- Fixed texts ----------

export const GROUP_ENTRY_QUESTION =
  "请各自看完这份材料后回答一次：你的判断、依据与建议。";

export const GROUP_ENTRY_PRIVATE_TEXT =
  "【星环】你有 1 条本群协作留给你的本人待办，请到星环桌面端（或已登录的星环网页端）「待办」查看并自行处理；本条请不要转发。";

export const groupEntryPrompts: Record<IntentMissingItem, string> = {
  ambiguous_name:
    "有重名成员，请点名时写明是哪一位，或只保留一位参与者后重试。",
  unauthorized_target: "点名的成员不在本群或未通过核验，请只点名本群成员。",
  missing_target:
    "请点名两位参与者，例如：@我 一起看看 各答一次 青禾、林澄 材料：…",
  invalid_target_count:
    "本入口只支持一位或两位参与者，请点名两位，例如：@我 一起看看 各答一次 青禾、林澄 材料：…",
  ambiguous_mode:
    "一次只支持一种给法，请直接写：@我 一起看看 青禾、林澄 各自看看 换行 材料：〈原文〉",
  rounds_exceeded: "回答次数超出限制：每人只答一次。",
  paste_material:
    "无法核验你引用的来源，请把原文粘贴成本条：@我 一起看看 材料：〈原文〉",
  empty_question: "请补充要一起看的内容：@我 一起看看 材料：〈原文〉",
  ambiguous_topic: "请补充要一起看的内容：@我 一起看看 材料：〈原文〉",
  empty_text: "请补充内容后再试。",
  text_too_long: "内容过长，请精简后再试。",
  question_too_long: "问题过长，请控制在 800 字以内。",
  invalid_question: "内容无法识别，请去掉特殊字符后重试。",
  material_too_long: "材料过长（最多 4000 字），请粘贴缩略版后再试。",
  material_invalid: "材料无法识别，请检查是否有异常字符后重试。",
};

export const groupEntryNotices = {
  unverified: "暂时无法核验群成员或目录，请稍后再试。",
  noIntent:
    "请给出要一起看的材料：@我 一起看看 材料：〈原文〉，或回复引用本群已公开的消息。",
  control: "暂停/继续/结束/补充请在星环网页房间或桌面端操作。",
  agentTarget: "本入口只为本人建待办，不代绑 Agent；请只点名本人后再试。",
  otherPending: "本群已有待确认的发起，请由发起人确认或取消。",
  noProposal: "没有待确认的发起，请先 @我 一起看看 …",
  cancelled: "已取消本次发起。",
  failed: "本次发起未通过校验，已取消；请稍后重新发起。",
  progressNone: "本群还没有可查看的协作。",
} as const;

export function groupEntryExistingRoom(label: string): string {
  return `本群已有进行中的协作房间（短码 ${label}），请继续使用原房间或在网页查看；如需新建请由房主先结束。`;
}

export function groupEntryProposalText(input: {
  material?: string | null;
  people: number;
  turns: number;
  mode: CollabMode;
  roles: boolean;
}): string {
  const lines: string[] = [];
  if (input.material) {
    const chars = Array.from(input.material);
    const preview =
      chars.length > 300
        ? chars.slice(0, 300).join("") +
          `…（共 ${chars.length} 字，全文确认后冻结共享）`
        : input.material;
    lines.push("【一起看看】将共享的材料：" + preview);
  } else {
    lines.push("【一起看看】本次将共享问题与说明（无材料）。");
  }
  const how =
    input.mode === "independent" ? "（每人 1 次，各答一次后自动停止）" : "";
  lines.push(`参与者：${input.people} 人；回答次数：${input.turns} 次${how}`);
  if (input.roles) lines.push("本次不设置临时分工。");
  lines.push(
    "材料与回答全群可见。确认后才会建房间并发起，仅向本人发送待办入口。",
  );
  lines.push(
    "请在 10 分钟内 @我 回复「一起看看 确认」开始；回复「一起看看 取消」放弃。",
  );
  return lines.join("\n");
}

export function groupEntryConfirmText(input: {
  people: number;
  turns: number;
  mode: CollabMode;
}): string {
  const scope =
    input.mode === "independent"
      ? `${input.people} 人各答一次，共 ${input.turns} 次回答`
      : `${input.people} 人，共 ${input.turns} 次回答`;
  return [
    `【一起看看】已在本群发起协作：${scope}；材料与回答全群可见。`,
    "已为相关同事保留本人待办，请本人到星环桌面端（或已登录的星环网页端）「待办」查看并自行处理；他人不能代看、代答。",
    "查看进度：@我 回复「一起看看 进度」。",
  ].join("\n");
}

// Deterministic requestId: keep submitCollabTx's idempotency scope reachable
// from the inbound message id (non [A-Za-z0-9_-] replaced by "_").
export function entryRequestId(messageId: string): string {
  const cleaned = "ge_" + messageId.replace(/[^A-Za-z0-9_-]/g, "_");
  if (cleaned.length <= limits.requestId) return cleaned;
  return "ge_" + hash(messageId).slice(0, 32);
}

// ---------- Small pure helpers ----------

const PLACEHOLDER = "00000000-0000-4000-8000-000000000000";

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
  return (
    typeof value === "string" &&
    !value.includes("\0") &&
    codePointCount(value) > 0
  );
}

// Mirrors the material-block boundary of B07's splitMaterial (fenced block or
// a line starting with 材料：/引用：/原文：). Used only to keep the original
// question of a saved draft; no intent rule is duplicated here.
function stripMaterialBlock(raw: string): string {
  const fence = /```[^\n]*\n?([\s\S]*?)```/u.exec(raw);
  if (fence) {
    const pasted = fence[1].trim();
    if (pasted)
      return (
        raw.slice(0, fence.index) +
        " " +
        raw.slice(fence.index + fence[0].length)
      ).trim();
  }
  const lines = raw.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(?:材料|引用|原文)\s*[:：]/u.test(lines[i])) continue;
    return lines.slice(0, i).join("\n").trim();
  }
  return raw;
}

const normalize = (value: string) => value.replace(/\s+/gu, " ").trim();

function promptsFor(items: IntentMissingItem[]): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const item of items) {
    const text = groupEntryPrompts[item];
    if (!text || seen.has(text)) continue;
    seen.add(text);
    lines.push(text);
  }
  return lines.join("\n");
}

// Expected turns come from the frozen B02 pure function, never hard-coded.
export function entryTurns(input: {
  mode: CollabMode;
  rounds: number;
  targets: string[];
}): number {
  const parsed = collabRequest.safeParse({
    roomId: PLACEHOLDER,
    topicId: PLACEHOLDER,
    requestId: "ge_placeholder",
    expectedRevision: 1,
    mode: input.mode,
    rounds: input.rounds,
    question: "占位问题",
    targets: input.targets.map((uid) => ({ uid })),
  });
  return parsed.success ? expectedTurns(parsed.data).totalTurns : 0;
}

// ---------- Database helpers ----------

type EntryRow = {
  tenant: string;
  chat_id: string;
  message_id: string;
  proposer_uid: string;
  epoch: number;
  state: string;
  digest: string;
  mode: CollabMode;
  rounds: number;
  question: string;
  material: string | null;
  source_seq: number | null;
  targets: string[];
  request_id: string;
  room_id: string | null;
  expires: Date;
};

type RoomRow = {
  id: string;
  owner: string;
  state: string;
  revision: number;
  reopen_required: boolean;
  members_snapshot: string[];
  live: boolean;
};

type Candidate = {
  mode: CollabMode;
  rounds: number;
  question: string;
  material?: string;
  sourceSeq?: number;
  targets: string[];
  roles: boolean;
};

type Facts = {
  ids: string[];
  epochs: Map<string, number>;
  names: Map<string, string>;
  ok: boolean;
};

export type EntryOutcome = { code: string; roomId?: string };

function chatAllowed(chatId: string): boolean {
  const configured = (process.env.WB_ROOM_CHAT_IDS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return configured.length === 0 || configured.includes(chatId);
}

async function verifyMembers(
  tx: PoolClient,
  tenant: string,
  ids: string[],
): Promise<Facts> {
  const epochs = new Map<string, number>();
  const names = new Map<string, string>();
  if (!ids.length) return { ids, epochs, names, ok: false };
  const directory = await tx.query(
    `SELECT 1 FROM record WHERE tenant=$1 AND kind='policies' AND id='system'
     AND (body->>'lastSync')::bigint > extract(epoch from clock_timestamp()-interval '60 seconds')*1000
     AND (body#>>'{directorySync,state}') IS DISTINCT FROM 'failed' FOR SHARE`,
    [tenant],
  );
  if (!directory.rowCount) return { ids, epochs, names, ok: false };
  const { rows } = await tx.query<{
    id: string;
    epoch: number;
    name: string | null;
  }>(
    `SELECT p.id,(p.body->>'epoch')::int AS epoch,p.body->>'name' AS name
     FROM record p JOIN workspace w ON w.tenant=p.tenant AND w.ready
     WHERE p.tenant=$1 AND p.kind='people' AND p.id=ANY($2::text[]) AND p.body->>'active'='true'
     ORDER BY p.id FOR SHARE OF p,w`,
    [tenant, ids],
  );
  for (const row of rows) {
    if (!Number.isInteger(row.epoch)) continue;
    epochs.set(row.id, row.epoch);
    if (typeof row.name === "string" && row.name.trim())
      names.set(row.id, row.name.trim());
  }
  return { ids, epochs, names, ok: epochs.size === ids.length };
}

// Only the fixed kind/category is ever logged.
function logEntry(event: string, detail: string) {
  console.info("room entry", event, detail);
}

export async function entryReply(
  tx: PoolClient,
  tenant: string,
  chatId: string,
  inboundMessageId: string,
  kind: string,
  text: string,
  targetUid?: string,
) {
  await tx.query(
    `INSERT INTO room_entry_outbox(tenant,chat_id,inbound_message_id,kind,target_uid,uuid,text)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [
      tenant,
      chatId,
      inboundMessageId,
      kind,
      targetUid ?? null,
      randomUUID(),
      text,
    ],
  );
}

async function expireOpen(
  tx: PoolClient,
  tenant: string,
  chatId: string,
): Promise<void> {
  await tx.query(
    `UPDATE room_entry SET state='expired',updated_at=clock_timestamp()
     WHERE tenant=$1 AND chat_id=$2 AND state IN ('draft','proposed') AND expires<=clock_timestamp()`,
    [tenant, chatId],
  );
}

async function openEntry(
  tx: PoolClient,
  tenant: string,
  chatId: string,
): Promise<EntryRow | undefined> {
  await expireOpen(tx, tenant, chatId);
  const {
    rows: [row],
  } = await tx.query<EntryRow>(
    `SELECT * FROM room_entry WHERE tenant=$1 AND chat_id=$2 AND state IN ('draft','proposed') FOR UPDATE`,
    [tenant, chatId],
  );
  return row;
}

function proposalDigest(candidate: Candidate): string {
  return hash(
    payloadDigest({
      mode: candidate.mode,
      rounds: candidate.rounds,
      question: candidate.question,
      material: candidate.material ?? null,
      sourceSeq: candidate.sourceSeq ?? null,
      targets: candidate.targets,
    }),
  );
}

// Validates the candidate with the same rules the frozen request schema and
// submitCollabTx enforce, so a confirmation can only fail on a real race.
function checkCandidate(
  candidate: Candidate,
  ids: string[],
): string | undefined {
  const targets = [...new Set(candidate.targets)];
  if (!targets.length || targets.some((uid) => !ids.includes(uid)))
    return groupEntryPrompts.missing_target;
  if (targets.length > limits.targets)
    return groupEntryPrompts.invalid_target_count;
  if (candidate.mode === "solo" && targets.length !== 1)
    return groupEntryPrompts.invalid_target_count;
  if (
    (candidate.mode === "independent" || candidate.mode === "chain") &&
    targets.length !== 2
  )
    return groupEntryPrompts.invalid_target_count;
  if (candidate.mode !== "discuss" && candidate.rounds !== 1)
    return groupEntryPrompts.ambiguous_mode;
  if (
    !Number.isInteger(candidate.rounds) ||
    candidate.rounds < 1 ||
    candidate.rounds > limits.rounds
  )
    return groupEntryPrompts.rounds_exceeded;
  if (
    candidate.mode === "discuss" &&
    targets.length * candidate.rounds > limits.turns
  )
    return groupEntryPrompts.rounds_exceeded;
  if (!cleanText(candidate.question)) return groupEntryPrompts.invalid_question;
  if (codePointCount(candidate.question) > limits.question)
    return groupEntryPrompts.question_too_long;
  if (candidate.material !== undefined) {
    if (!cleanText(candidate.material))
      return groupEntryPrompts.material_invalid;
    if (codePointCount(candidate.material) > limits.material)
      return groupEntryPrompts.material_too_long;
  }
  const parsed = collabRequest.safeParse({
    roomId: PLACEHOLDER,
    topicId: PLACEHOLDER,
    requestId: "ge_placeholder",
    expectedRevision: 1,
    mode: candidate.mode,
    rounds: candidate.rounds,
    question: candidate.question,
    ...(candidate.material !== undefined
      ? { material: { text: candidate.material } }
      : {}),
    ...(candidate.sourceSeq !== undefined
      ? { sourceSeq: candidate.sourceSeq }
      : {}),
    targets: targets.map((uid) => ({ uid })),
  });
  if (!parsed.success) return groupEntryPrompts.ambiguous_mode;
  return undefined;
}

type PersistKind = "written" | "replay" | "other";

async function persistEntry(
  tx: PoolClient,
  tenant: string,
  input: RoomInput,
  epoch: number,
  state: "draft" | "proposed",
  candidate: Candidate,
  open: EntryRow | undefined,
): Promise<PersistKind> {
  const chat = input.chatId;
  const sender = input.senderId;
  const digest = proposalDigest(candidate);
  if (open && open.proposer_uid !== sender) return "other";
  if (
    open &&
    open.proposer_uid === sender &&
    open.state === state &&
    open.digest === digest
  )
    return "replay";
  if (open)
    await tx.query(
      `UPDATE room_entry SET state='cancelled',updated_at=clock_timestamp()
       WHERE tenant=$1 AND chat_id=$2 AND message_id=$3`,
      [tenant, chat, open.message_id],
    );
  await tx.query(
    `INSERT INTO room_entry(tenant,chat_id,message_id,proposer_uid,epoch,state,digest,mode,rounds,question,material,source_seq,targets,request_id,expires)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp()+interval '10 minutes')`,
    [
      tenant,
      chat,
      input.messageId,
      sender,
      epoch,
      state,
      digest,
      candidate.mode,
      candidate.rounds,
      candidate.question,
      candidate.material ?? null,
      candidate.sourceSeq ?? null,
      JSON.stringify(candidate.targets),
      entryRequestId(input.messageId),
    ],
  );
  logEntry("persist", state);
  return "written";
}

async function resolveQuoted(
  tx: PoolClient,
  tenant: string,
  chat: string,
  sender: string,
  messageId: string,
): Promise<{ seq: number; text: string } | undefined> {
  const {
    rows: [row],
  } = await tx.query<{
    seq: number;
    room: string;
    text: string | null;
    topic_id: string | null;
    visible_from: number;
  }>(
    `SELECT o.seq,o.room,coalesce(e.public_text,e.text) AS text,
            e.topic_id::text AS topic_id,m.visible_from
     FROM room_outbox o
     JOIN room r ON r.tenant=o.tenant AND r.id=o.room
     JOIN room_member m ON m.tenant=r.tenant AND m.room=r.id AND m.uid=$4 AND NOT m.withdrawn
     LEFT JOIN room_event e ON e.tenant=o.tenant AND e.room=o.room AND e.seq=o.seq
     WHERE o.tenant=$1 AND o.remote_id=$2 AND o.channel='feishu'
       AND r.chat_id=$3 AND r.state<>'ended'
       AND coalesce(o.needs_check,false)=false AND o.state='delivered'
     ORDER BY o.seq DESC LIMIT 1`,
    [tenant, messageId, chat, sender],
  );
  if (!row || typeof row.text !== "string" || !row.text.trim())
    return undefined;
  if (row.seq < row.visible_from) return undefined;
  if (row.topic_id !== defaultTopicId(tenant, row.room)) return undefined;
  return { seq: row.seq, text: row.text };
}

// The draft keeps the already parsed question/mode/rounds/targets while the
// pasted material is missing (B07 "保持问题"); a following material-only entry
// from the same proposer fills the material and turns it into a proposal.
function draftFromMissing(
  input: RoomInput,
  instruction: string,
  draft: {
    targets?: { uid: string }[];
    mode?: CollabMode;
    rounds?: number;
  },
  facts: Facts,
): Candidate | undefined {
  const declared = [
    ...new Set((draft.targets ?? []).map((target) => target.uid)),
  ].filter((uid) => facts.ids.includes(uid));
  let targets = declared.length ? declared : [...facts.ids].sort();
  let mode: CollabMode = draft.mode ?? "independent";
  if (!declared.length && !draft.mode) {
    if (targets.length === 2) mode = "independent";
    else if (targets.length === 1) mode = "solo";
    else if (targets.length > 2) mode = "independent";
  }
  if (mode === "independent" && targets.length !== 2) {
    if (targets.length === 1) mode = "solo";
    else return undefined;
  }
  const rounds =
    mode === "discuss"
      ? draft.rounds !== undefined && [1, 2, 3].includes(draft.rounds)
        ? draft.rounds
        : 1
      : 1;
  const question =
    normalize(stripMaterialBlock(instruction)) || GROUP_ENTRY_QUESTION;
  const candidate: Candidate = {
    mode,
    rounds,
    question,
    targets,
    roles: false,
  };
  if (checkCandidate(candidate, facts.ids)) return undefined;
  return candidate;
}

// ---------- propose ----------

async function proposeTx(
  tx: PoolClient,
  tenant: string,
  input: RoomInput,
  instruction: string,
  facts: Facts,
  epoch: number,
): Promise<EntryOutcome> {
  const chat = input.chatId;
  const sender = input.senderId;
  const reply = (kind: string, text: string) =>
    entryReply(tx, tenant, chat, input.messageId, kind, text);

  let selection: IntentSelection | undefined;
  let sourceSeq: number | undefined;
  const quoted = input.selection?.messageId;
  if (typeof quoted === "string" && quoted.length > 0) {
    const resolved = await resolveQuoted(tx, tenant, chat, sender, quoted);
    selection = resolved
      ? { messageId: quoted, text: resolved.text, readable: true }
      : { messageId: quoted, readable: false };
    if (resolved) sourceSeq = resolved.seq;
  }
  const candidates: IntentCandidate[] = facts.ids.map((uid) => {
    const name = facts.names.get(uid);
    return name ? { uid, name, authorized: true } : { uid, authorized: true };
  });
  const intent = parseIntent({
    source: "member_mention",
    actor: { uid: sender, verified: true, authorized: true },
    utterance: instruction,
    ...(selection ? { selection } : {}),
    candidates,
  });
  logEntry("intent", intent.kind);

  if (intent.kind === "none") {
    await reply("notice", groupEntryNotices.noIntent);
    return { code: "ok" };
  }
  if (intent.kind === "candidate") {
    await reply("notice", intent.notice);
    return { code: "ok" };
  }
  if (intent.kind === "missing") {
    const text = promptsFor(intent.items);
    if (intent.items.includes("paste_material")) {
      const draft = draftFromMissing(input, instruction, intent.draft, facts);
      if (draft) {
        const open = await openEntry(tx, tenant, chat);
        const outcome = await persistEntry(
          tx,
          tenant,
          input,
          epoch,
          "draft",
          draft,
          open,
        );
        if (outcome === "other") {
          await reply("notice", groupEntryNotices.otherPending);
          return { code: "denied" };
        }
      }
    }
    await reply("notice", text);
    return { code: "ok" };
  }
  if (intent.kind === "request" && intent.request.type === "control") {
    await reply("notice", groupEntryNotices.control);
    return { code: "ok" };
  }

  let candidate: Candidate;
  if (intent.kind === "materials_only") {
    const material = intent.material.text;
    const open = await openEntry(tx, tenant, chat);
    if (
      open &&
      open.proposer_uid === sender &&
      open.state === "draft" &&
      Array.isArray(open.targets) &&
      open.targets.length > 0
    ) {
      // Continuation of this proposer's draft: only the material was missing.
      candidate = {
        mode: open.mode,
        rounds: open.rounds,
        question: open.question,
        material,
        ...(open.source_seq !== null && open.source_seq !== undefined
          ? { sourceSeq: open.source_seq }
          : {}),
        targets: open.targets.filter((uid) => facts.ids.includes(uid)),
        roles: false,
      };
      if (!candidate.targets.length) {
        await reply("notice", groupEntryPrompts.missing_target);
        return { code: "denied" };
      }
    } else {
      const targets = [...facts.ids].sort();
      if (targets.length !== 2 && targets.length !== 1) {
        await reply("notice", groupEntryPrompts.missing_target);
        return { code: "denied" };
      }
      candidate = {
        mode: targets.length === 2 ? "independent" : "solo",
        rounds: 1,
        question: GROUP_ENTRY_QUESTION,
        material,
        ...(intent.refs.length > 0 && sourceSeq !== undefined
          ? { sourceSeq }
          : {}),
        targets,
        roles: false,
      };
    }
  } else {
    // intent.kind === "request" (discuss); control/candidate handled above.
    const request = intent.request;
    if (
      request.type !== "discuss" ||
      request.targets.some((target) => target.agentId !== undefined)
    ) {
      await reply("notice", groupEntryNotices.agentTarget);
      return { code: "denied" };
    }
    candidate = {
      mode: request.mode,
      rounds: request.rounds,
      question: request.question,
      ...(request.material ? { material: request.material.text } : {}),
      ...(request.sourceRef && sourceSeq !== undefined ? { sourceSeq } : {}),
      targets: [...new Set(request.targets.map((target) => target.uid))],
      roles: request.roles.length > 0,
    };
  }

  const problem = checkCandidate(candidate, facts.ids);
  if (problem) {
    await reply("notice", problem);
    return { code: "denied" };
  }
  const open = await openEntry(tx, tenant, chat);
  const outcome = await persistEntry(
    tx,
    tenant,
    input,
    epoch,
    "proposed",
    candidate,
    open,
  );
  if (outcome === "other") {
    await reply("notice", groupEntryNotices.otherPending);
    return { code: "denied" };
  }
  if (outcome === "replay") return { code: "replayed" };
  await reply(
    "propose",
    groupEntryProposalText({
      material: candidate.material,
      people: candidate.targets.length,
      turns: entryTurns(candidate),
      mode: candidate.mode,
      roles: candidate.roles,
    }),
  );
  return { code: "ok" };
}

// ---------- confirm ----------

async function roomReusable(
  tx: PoolClient,
  tenant: string,
  chat: string,
  room: RoomRow,
  ids: string[],
  sender: string,
  epochs: Map<string, number>,
): Promise<boolean> {
  if (room.owner !== sender) return false;
  if (!room.live || room.state !== "active" || room.reopen_required)
    return false;
  const snapshot = Array.isArray(room.members_snapshot)
    ? room.members_snapshot
    : [];
  if (JSON.stringify([...snapshot].sort()) !== JSON.stringify(ids))
    return false;
  const owned = await tx.query(
    `SELECT 1 FROM room_entry WHERE tenant=$1 AND chat_id=$2 AND room_id=$3 AND proposer_uid=$4 LIMIT 1`,
    [tenant, chat, room.id, sender],
  );
  if (!owned.rowCount) return false;
  const topic = await tx.query(
    `SELECT 1 FROM room_topic WHERE tenant=$1 AND room=$2 AND id=$3 AND state='active'`,
    [tenant, room.id, defaultTopicId(tenant, room.id)],
  );
  if (!topic.rowCount) return false;
  const { rows: members } = await tx.query<{
    uid: string;
    epoch: number;
    role: string;
    withdrawn: boolean;
    invited: boolean;
  }>(
    `SELECT uid,epoch,role,withdrawn,invited FROM room_member WHERE tenant=$1 AND room=$2`,
    [tenant, room.id],
  );
  return !members.some(
    (member) =>
      member.withdrawn ||
      member.invited ||
      (member.role !== "host" && member.role !== "member") ||
      !ids.includes(member.uid) ||
      epochs.get(member.uid) !== member.epoch,
  );
}

async function confirmTx(
  tx: PoolClient,
  tenant: string,
  input: RoomInput,
  facts: Facts,
  epoch: number,
  direct: boolean,
): Promise<EntryOutcome> {
  const chat = input.chatId;
  const sender = input.senderId;
  const reply = (kind: string, text: string) =>
    entryReply(tx, tenant, chat, input.messageId, kind, text);
  const proposal = await openEntry(tx, tenant, chat);
  if (
    !proposal ||
    proposal.proposer_uid !== sender ||
    proposal.state !== "proposed"
  ) {
    await reply("notice", groupEntryNotices.noProposal);
    return { code: "closed" };
  }
  const targets = Array.isArray(proposal.targets)
    ? [...new Set(proposal.targets)]
    : [];
  const cancelProposal = () =>
    tx.query(
      `UPDATE room_entry SET state='cancelled',updated_at=clock_timestamp()
       WHERE tenant=$1 AND chat_id=$2 AND message_id=$3`,
      [tenant, chat, proposal.message_id],
    );
  const fail = async (text: string) => {
    await cancelProposal();
    await reply("notice", text);
    return { code: "denied" };
  };
  if (!targets.length || targets.some((uid) => !facts.ids.includes(uid)))
    return fail(groupEntryPrompts.unauthorized_target);
  if (targets.some((uid) => facts.epochs.get(uid) === undefined))
    return fail(groupEntryPrompts.unauthorized_target);
  if (facts.epochs.get(sender) !== proposal.epoch || epoch !== proposal.epoch)
    return fail(groupEntryNotices.unverified);

  const {
    rows: [room],
  } = await tx.query<RoomRow>(
    `SELECT *,expires>clock_timestamp() AS live FROM room
     WHERE tenant=$1 AND chat_id=$2 AND state<>'ended' FOR UPDATE`,
    [tenant, chat],
  );
  let roomId: string;
  let revision: number;
  let created = false;
  if (room) {
    if (
      !(await roomReusable(
        tx,
        tenant,
        chat,
        room,
        facts.ids,
        sender,
        facts.epochs,
      ))
    )
      return fail(groupEntryExistingRoom(room.id.slice(0, 8)));
    roomId = room.id;
    revision = room.revision;
  } else {
    const inserted = await tx.query<RoomRow>(
      `INSERT INTO room(tenant,chat_id,id,owner,members_snapshot)
       VALUES($1,$2,$3,$4,$5) RETURNING *`,
      [
        tenant,
        chat,
        randomUUID(),
        sender,
        JSON.stringify([...facts.ids].sort()),
      ],
    );
    roomId = inserted.rows[0].id;
    revision = inserted.rows[0].revision;
    created = true;
    // Host first (slot A), then the other targets in proposal order. The
    // legacy slot column only accepts A/B (or NULL), so a third member keeps
    // NULL; the collab roster never needs a slot.
    const roster: { uid: string; slot: string | null; role: string }[] = [
      { uid: sender, slot: "A", role: "host" },
    ];
    for (const uid of targets) {
      if (uid === sender) continue;
      roster.push({
        uid,
        slot: roster.length === 1 ? "B" : null,
        role: "member",
      });
    }
    for (const member of roster) {
      await tx.query(
        `INSERT INTO room_member(tenant,room,uid,epoch,slot,role,invited,visible_from)
         VALUES($1,$2,$3,$4,$5,$6,false,1)`,
        [
          tenant,
          roomId,
          member.uid,
          facts.epochs.get(member.uid),
          member.slot,
          member.role,
        ],
      );
    }
    await tx.query(
      `INSERT INTO room_topic(tenant,room,id,title,owner,revision,state,created_at,expires)
       VALUES($1,$2,$3,'默认话题',$4,1,'active',clock_timestamp(),(SELECT expires FROM room WHERE tenant=$1 AND id=$2))
       ON CONFLICT (tenant,room,id) DO NOTHING`,
      [tenant, roomId, defaultTopicId(tenant, roomId), sender],
    );
  }
  const topicId = defaultTopicId(tenant, roomId);
  const request = {
    roomId,
    topicId,
    requestId: proposal.request_id,
    expectedRevision: revision,
    mode: proposal.mode,
    rounds: proposal.rounds,
    question: proposal.question,
    ...(proposal.material ? { material: { text: proposal.material } } : {}),
    ...(proposal.source_seq !== null && proposal.source_seq !== undefined
      ? { sourceSeq: proposal.source_seq }
      : {}),
    targets: targets.map((uid) => ({ uid })),
  };
  const outcome = await submitCollabTx(tx, tenant, {
    request,
    actorUid: sender,
    actorEpoch: epoch,
    source: "feishu",
    roster: facts.ids,
  });
  logEntry("confirm", outcome.code);
  if (outcome.code === "ok" || outcome.code === "replayed") {
    await tx.query(
      `UPDATE room_entry SET state='confirmed',room_id=$4,updated_at=clock_timestamp()
       WHERE tenant=$1 AND chat_id=$2 AND message_id=$3`,
      [tenant, chat, proposal.message_id, roomId],
    );
    if (outcome.code === "replayed") return { code: "replayed", roomId };
    const people = targets.length;
    const turns = entryTurns({
      mode: proposal.mode,
      rounds: proposal.rounds,
      targets,
    });
    await reply(
      "confirm",
      groupEntryConfirmText({ people, turns, mode: proposal.mode }),
    );
    if (direct) {
      const { rows } = await tx.query<{ owner_uid: string }>(
        `SELECT i.owner_uid FROM room_invitation i
         JOIN room_request r ON r.tenant=i.tenant AND r.room=i.room AND r.id=i.request
         WHERE i.tenant=$1 AND i.room=$2 AND r.request_id=$3 AND r.requester_uid=$4
           AND i.state IN ('pending','later','accepted')
         ORDER BY i.owner_uid`,
        [tenant, roomId, proposal.request_id, sender],
      );
      for (const row of rows)
        await entryReply(
          tx,
          tenant,
          chat,
          input.messageId,
          "private",
          GROUP_ENTRY_PRIVATE_TEXT,
          row.owner_uid,
        );
    }
    return { code: "ok", roomId };
  }
  if (created) {
    // A brand new room must never exist without the accepted request: roll
    // the whole transaction back so the pending inbound can be retried.
    throw new Error("entry confirm rejected on a fresh room");
  }
  return fail(groupEntryNotices.failed);
}

// ---------- cancel ----------

async function cancelTx(
  tx: PoolClient,
  tenant: string,
  input: RoomInput,
): Promise<EntryOutcome> {
  const reply = (kind: string, text: string) =>
    entryReply(tx, tenant, input.chatId, input.messageId, kind, text);
  const open = await openEntry(tx, tenant, input.chatId);
  if (!open || open.proposer_uid !== input.senderId) {
    await reply("notice", groupEntryNotices.noProposal);
    return { code: "closed" };
  }
  await tx.query(
    `UPDATE room_entry SET state='cancelled',updated_at=clock_timestamp()
     WHERE tenant=$1 AND chat_id=$2 AND message_id=$3`,
    [tenant, input.chatId, open.message_id],
  );
  await reply("cancel", groupEntryNotices.cancelled);
  return { code: "ok" };
}

// ---------- progress (read-only, zero model calls) ----------

async function progressTx(
  tx: PoolClient,
  tenant: string,
  input: RoomInput,
  facts: Facts,
  epoch: number,
): Promise<EntryOutcome> {
  const reply = (text: string) =>
    entryReply(tx, tenant, input.chatId, input.messageId, "progress", text);
  const {
    rows: [room],
  } = await tx.query<RoomRow>(
    `SELECT *,expires>clock_timestamp() AS live FROM room
     WHERE tenant=$1 AND chat_id=$2 AND state<>'ended'
     ORDER BY expires DESC LIMIT 1`,
    [tenant, input.chatId],
  );
  if (!room || !room.live) {
    await reply(groupEntryNotices.progressNone);
    return { code: "ok" };
  }
  const member = await tx.query(
    `SELECT 1 FROM room_member WHERE tenant=$1 AND room=$2 AND uid=$3 AND NOT withdrawn AND epoch=$4`,
    [tenant, room.id, input.senderId, epoch],
  );
  if (!member.rowCount) {
    await reply(groupEntryNotices.progressNone);
    return { code: "ok" };
  }
  const label = room.id.slice(0, 8);
  const {
    rows: [request],
  } = await tx.query<{
    id: string;
    mode: string;
    state: string;
    total_turns: number;
  }>(
    `SELECT id::text AS id,mode,state,total_turns FROM room_request
     WHERE tenant=$1 AND room=$2
     ORDER BY (state='active') DESC, created_at DESC, id DESC LIMIT 1`,
    [tenant, room.id],
  );
  if (!request) {
    await reply(
      `【一起看看】房间 ${label}，状态 ${room.state}；还没有发起协作。`,
    );
    return { code: "ok" };
  }
  const {
    rows: [counts],
  } = await tx.query<{
    delivered: number;
    people: number;
    waiting: number;
    expired: number;
  }>(
    `SELECT
       (SELECT count(*)::int FROM room_request_turn
         WHERE tenant=$1 AND room=$2 AND request=$3 AND state='delivered') AS delivered,
       (SELECT count(*)::int FROM room_request_target
         WHERE tenant=$1 AND room=$2 AND request=$3) AS people,
       (SELECT count(*)::int FROM room_invitation
         WHERE tenant=$1 AND room=$2 AND request=$3 AND state IN ('pending','later','accepted')
           AND expires>clock_timestamp()) AS waiting,
       (SELECT count(*)::int FROM room_invitation
         WHERE tenant=$1 AND room=$2 AND request=$3
           AND (state='expired' OR (state IN ('pending','later','accepted') AND expires<=clock_timestamp()))) AS expired`,
    [tenant, room.id, request.id],
  );
  if (request.state === "completed") {
    await reply(
      `【一起看看】房间 ${label}，已完成（${counts.delivered}/${request.total_turns}），已停止，不再派发。`,
    );
    return { code: "ok" };
  }
  const expired = counts.expired > 0 ? `，${counts.expired} 人邀请已过期` : "";
  await reply(
    `【一起看看】房间 ${label}，状态 ${room.state}；${counts.people} 人各答一次：已回答 ${counts.delivered}/${request.total_turns} 次，等待 ${counts.waiting} 人处理本人待办${expired}。`,
  );
  return { code: "ok" };
}

// ---------- entry transaction ----------

export async function entryTx(
  tx: PoolClient,
  tenant: string,
  input: RoomInput,
  command: GroupEntryCommand,
  ctx: { ids: string[]; direct?: boolean },
): Promise<EntryOutcome> {
  if (!command || command.kind === "none") return { code: "invalid" };
  if (!chatAllowed(input.chatId)) return { code: "denied" };
  const ids = [
    ...new Set(
      (Array.isArray(ctx.ids) ? ctx.ids : []).filter(
        (uid): uid is string => typeof uid === "string" && uid.length > 0,
      ),
    ),
  ].sort();
  const facts = await verifyMembers(tx, tenant, ids);
  const epoch = facts.epochs.get(input.senderId);
  if (!facts.ok || epoch === undefined) {
    await entryReply(
      tx,
      tenant,
      input.chatId,
      input.messageId,
      "notice",
      groupEntryNotices.unverified,
    );
    return { code: "denied" };
  }
  switch (command.kind) {
    case "progress":
      return progressTx(tx, tenant, input, facts, epoch);
    case "cancel":
      return cancelTx(tx, tenant, input);
    case "confirm":
      return confirmTx(tx, tenant, input, facts, epoch, ctx.direct !== false);
    case "propose":
      return proposeTx(tx, tenant, input, command.instruction, facts, epoch);
  }
  return { code: "invalid" };
}

// Exported for the fixture/test surface only (pure helpers).
export const groupEntryInternals = { stripMaterialBlock, normalize };
