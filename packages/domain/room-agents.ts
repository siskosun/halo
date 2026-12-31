import { z } from "zod";
export const agentsEnabled = () => process.env.WB_ROOM_AGENTS_V2 !== "false";
export const alias = z.enum(["A", "B", "C", "D", "E", "F"]);
export const roleText = z
  .string()
  .trim()
  .max(240)
  .refine((s) => !s.includes("\0") && Buffer.from(s).toString() === s);
const uid = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !s.includes("\0"));
export const management = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("invite"),
    uid,
    role: z.enum(["member", "observer"]),
  }),
  z.strictObject({ action: z.enum(["accept", "leave", "shareHistory"]) }),
  z.strictObject({ action: z.literal("remove"), uid }),
  z.strictObject({ action: z.literal("removeAgent"), agentId: z.uuid() }),
  z.strictObject({
    action: z.literal("configure"),
    agentId: z.uuid(),
    position: z.int().min(1).max(6),
    state: z.enum(["active", "paused"]),
  }),
]);
export type Management = z.infer<typeof management>;
