export type { RoomInput } from "../adapters/room-feishu.ts";
export type Slot = "A" | "B" | "C" | "D" | "E" | "F";
export type PublicEvent = { seq: number; actor: string; text: string };
export type VerifiedSender = { tenant: string; uid: string; epoch: number };
export type VerifiedMembers = {
  tenantKey: string;
  chatId: string;
  uids: readonly string[];
};
export type RoomResult = { code: string; roomId?: string; seq?: number };
export * from "./room-collab.ts";
