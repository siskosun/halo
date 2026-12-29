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
  const match = /^([AB])(?:[ \t　]+([\s\S]*))?$/.exec(command);
  if (!match) return { kind: "help" } as const;
  const question = match[2]?.trim();
  if (!question || Array.from(question).length > 800)
    return { kind: "invalid" } as const;
  return { kind: "question", slot: match[1] as Slot, question } as const;
}

// Keep a contiguous suffix. Never truncate a question or split a code point.
export function roomContext(newestFirst: PublicEvent[]) {
  let remaining = 4000;
  const events: PublicEvent[] = [];
  for (const event of newestFirst) {
    remaining -= Array.from(event.text).length;
    if (remaining < 0 || events.length === 8) break;
    events.push(event);
  }
  return events.reverse();
}
