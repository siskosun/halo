import type { PublicEvent, Slot } from "../contracts/room.ts";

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
