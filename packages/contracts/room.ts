export type { RoomInput } from "../adapters/room-feishu.ts";
export type Slot = "A" | "B";
export type PublicEvent = { seq: number; actor: string; text: string };
export type VerifiedSender = { tenant: string; uid: string; epoch: number };
export type VerifiedMembers = {
  tenantKey: string;
  chatId: string;
  uids: readonly string[];
};
export type RoomResult = { code: string; roomId?: string; seq?: number };
