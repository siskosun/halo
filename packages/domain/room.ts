import type { PublicEvent, Slot } from "../contracts/room.ts";

// C04 (#162): parseReportSwitch（room-intent.ts）需直接复用 C01 的唯一分类器，
// 而 room-intent.ts 的运行时依赖被约束为合同与本文件（tests/room-intent.ts）。
// 这里只转出 C01 的分类入口，不复制任何句式或策略。
export { classifyReportInstruction } from "./room-report.ts";

export function parseRoom(text: string) {
  const command = text.trim();
  switch (command) {
    case "开房":
    case "加入":
    case "状态":
    case "暂停":
    case "继续":
    case "结束":
    case "退出":
      return { kind: command } as const;
  }
  const instruction = /^(讨论|补充)(?:\s+([\s\S]*))?$/.exec(command);
  if (instruction) {
    const discussion = instruction[1] === "讨论";
    let question = instruction[2]?.trim() ?? "";
    const count = discussion && /^([+-]?[\d.]+)轮(?=\s|$)/.exec(question);
    if (count) {
      if (!/^[123]$/.test(count[1])) return { kind: "invalid" } as const;
      question = question.slice(count[0].length).trim();
    }
    if (!question || Array.from(question).length > 800)
      return { kind: "invalid" } as const;
    return discussion
      ? ({
          kind: "discussion",
          question,
          rounds: count ? Number(count[1]) : 1,
        } as const)
      : ({ kind: "supplement", question } as const);
  }
  const match = /^([A-F])(?:[ \t　]+([\s\S]*))?$/.exec(command);
  if (!match) return { kind: "help" } as const;
  const question = match[2]?.trim();
  if (!question || Array.from(question).length > 800)
    return { kind: "invalid" } as const;
  return { kind: "question", slot: match[1] as Slot, question } as const;
}

// 供自然语言意图解析保留旧命令优先：parseRoom 只要不是 help 就仍是旧命令。
export function isLegacyRoomCommand(text: string): boolean {
  return parseRoom(text).kind !== "help";
}

export type RoomHintKind =
  | "missing_separator"
  | "empty_question"
  | "wrong_mention"
  | "invalid_rounds"
  | "too_long";
export type RoomHint = { kind: RoomHintKind; example: string };

export const ROOM_HELP_MENU =
  "可用：加入、状态、A 问题、B 问题、讨论 [N轮] 主题、补充 内容、暂停、继续、结束、退出";
export const ROOM_MENTION_GUIDE = "用飞书提及菜单选机器人，A/B 是普通文本";
export const ROOM_HINT_EXAMPLE = "A 请只回答蓝色";

// 只解释 parseRoom 无法执行的命令（help/invalid），不改动 parseRoom 的结果形状。
// 命中时返回固定示例；其他输入返回 undefined，由调用方回退通用帮助或兜底文案。
export function roomHint(text: string): RoomHint | undefined {
  const parsed = parseRoom(text);
  if (parsed.kind !== "help" && parsed.kind !== "invalid") return undefined;
  const command = text.trim();
  if (/^@_user_\d+/.test(command) || /^@[A-F](?![A-Za-z0-9_])/.test(command))
    return { kind: "wrong_mention", example: ROOM_HINT_EXAMPLE };
  // 槽位或讨论/补充命令后直接跟内容，缺空格；普通英文（如 About）不匹配。
  if (/^[A-F](?:[：:、，,]|[.．)）]\s*[^\s]|[^\x00-\x7F\s])/.test(command))
    return { kind: "missing_separator", example: ROOM_HINT_EXAMPLE };
  if (/^(讨论|补充)[^\s]/.test(command))
    return {
      kind: "missing_separator",
      example: command.startsWith("讨论")
        ? "讨论 给虚构活动起名"
        : "补充 名称必须包含海字",
    };
  if (parsed.kind !== "invalid") return undefined;
  if (
    /^[A-F][ \t　]*$/.test(command) ||
    /^(讨论|补充)[ \t　]*$/.test(command) ||
    /^讨论\s*[+-]?[\d.]+轮[ \t　]*$/.test(command)
  )
    return {
      kind: "empty_question",
      example: command.startsWith("讨论")
        ? "讨论 给虚构活动起名"
        : command.startsWith("补充")
          ? "补充 名称必须包含海字"
          : ROOM_HINT_EXAMPLE,
    };
  const rounds = /^讨论\s+([+-]?[\d.]+)轮(?=\s|$)/.exec(command);
  if (rounds && !/^[123]$/.test(rounds[1]))
    return { kind: "invalid_rounds", example: "讨论 2轮 给虚构活动起名" };
  return { kind: "too_long", example: "请控制在 1–800 字" };
}

export type RoomEntry = "single" | "relay";
export type RoomEvent = PublicEvent & { kind: string };
export type RoomCursor = {
  slot: string;
  topicSeq: number | null;
  instructionSeq: number | null;
  floorSeq: number;
};

// Single questions only carry the current instruction. Relay turns keep the
// public topic, effective supplements/redirects, and the latest public answer
// from another participant. Unpublished, withdrawn and pre-join events never
// qualify; the result still passes through roomContext's 8-item/4000 budget.
export function roomMaterial(
  events: RoomEvent[],
  entry: RoomEntry,
  cursor: RoomCursor,
): PublicEvent[] {
  const visible = events.filter(
    (e) =>
      (e.kind === "question" || e.kind === "answer") &&
      e.seq >= cursor.floorSeq,
  );
  const instruction = visible.find(
    (e) => e.seq === cursor.instructionSeq && e.kind === "question",
  );
  if (!instruction) return [];
  if (entry === "single")
    return [
      {
        seq: instruction.seq,
        actor: instruction.actor,
        text: instruction.text,
      },
    ];
  const topic = visible.find(
    (e) => e.seq === cursor.topicSeq && e.kind === "question",
  );
  if (!topic) return [];
  const recent = [...visible].sort((a, b) => b.seq - a.seq);
  const latestAnswer = recent.find(
    (e) => e.kind === "answer" && e.seq > topic.seq && e.actor !== cursor.slot,
  );
  const followups = recent.filter(
    (e) =>
      e.kind === "question" && e.seq > topic.seq && e.seq <= instruction.seq,
  );
  const priority: PublicEvent[] = [topic, instruction];
  if (latestAnswer) priority.push(latestAnswer);
  priority.push(...followups, ...recent);
  return roomContext(priority);
}

// Pinned public events come first in the budget, then recent history.
export function roomContext(priority: PublicEvent[]) {
  let remaining = 4000;
  const events = new Map<number, PublicEvent>();
  for (const { seq, actor, text } of priority) {
    if (events.size === 8 || !remaining) break;
    if (events.has(seq)) continue;
    const excerpt = Array.from(text).slice(0, remaining);
    if (!excerpt.join("").trim()) continue;
    remaining -= excerpt.length;
    events.set(seq, { seq, actor, text: excerpt.join("") });
  }
  return [...events.values()].sort((a, b) => a.seq - b.seq);
}
