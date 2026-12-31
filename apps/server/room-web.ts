import { management, alias } from "../../packages/domain/room-agents.ts";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import type { Store } from "../../packages/db/store.ts";
import { BridgeQueue } from "../../packages/db/room-bridge.ts";
import { roomFeishu } from "../../packages/adapters/room-feishu.ts";
import { parseRoom } from "../../packages/domain/room.ts";

export type RoomSource = {
  tenantKey: string;
  listMembers: (chat: string) => Promise<string[]>;
};
const integer = z.string().regex(/^\d+$/).transform(Number);
const page = z.strictObject({
  after: integer.pipe(z.int().min(0).max(2147483647)).default(0),
  limit: integer.pipe(z.int().min(1).max(100)).default(50),
});
const clientMessageId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const text = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .refine((s) => !s.includes("\0") && Buffer.from(s).toString() === s);
const message = z
  .discriminatedUnion("kind", [
    z.strictObject({
      clientMessageId,
      kind: z.literal("ask"),
      target: alias,
      text,
    }),
    z.strictObject({ clientMessageId, kind: z.enum(["say", "discuss"]), text }),
    z.strictObject({
      clientMessageId,
      kind: z.enum(["pause", "resume", "end"]),
    }),
  ])
  .transform((m) => ({
    clientMessageId: m.clientMessageId,
    text:
      m.kind === "ask"
        ? m.target + " " + m.text
        : "text" in m
          ? (m.kind === "say" ? "补充 " : "讨论 ") + m.text
          : { pause: "暂停", resume: "继续", end: "结束" }[m.kind],
  }))
  .refine((m) => parseRoom(m.text).kind !== "invalid");
export function registerRoomWeb(
  app: FastifyInstance,
  db: Store,
  session: (
    r: FastifyRequest,
    reply: FastifyReply,
    write: boolean,
  ) => Promise<Parameters<BridgeQueue["web"]>[0] | undefined>,
  source: RoomSource = {
    tenantKey: process.env.WB_ROOM_TENANT_KEY!,
    listMembers: roomFeishu(async () => {}).listMembers,
  },
) {
  const queue = new BridgeQueue(db, source.tenantKey);
  async function route(r: FastifyRequest, reply: FastifyReply) {
    const write = r.method === "POST";
    const user = await session(r, reply, write).catch(() => undefined);
    const deny = () => reply.code(404).send();
    if (!user) return deny();
    const { id } = r.params as { id?: string };
    if (id === undefined) return queue.web(user, source.listMembers);
    if (!z.uuid().safeParse(id).success) return deny();
    const parsed =
      r.routeOptions.url === "/rooms/:id/members"
        ? management.safeParse(r.body)
        : write
          ? message.safeParse(r.body)
          : page.safeParse(r.query);
    if (!parsed.success) return reply.code(400).send();
    const result = await queue.web(user, source.listMembers, id, parsed.data);
    if (!result) return deny();
    if (write && ["conflict", "closed", "wait", "denied"].includes(result.code))
      reply.code(409);
    return result;
  }
  app.post("/rooms/:id/members", route);
  app.get("/rooms", route);
  app.get("/rooms/:id/events", route);
  app.post("/rooms/:id/messages", route);
}
