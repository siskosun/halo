import { management, alias } from "../../packages/domain/room-agents.ts";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import type { Store } from "../../packages/db/store.ts";
import { BridgeQueue } from "../../packages/db/room-bridge.ts";
import {
  RoomTopics,
  topicCreate,
  topicsEnabled,
} from "../../packages/db/room-topics.ts";
import { RoomSync } from "../../packages/db/room-sync.ts";
import {
  RoomProfiles,
  profileBindingsEnabled,
} from "../../packages/db/room-profiles.ts";
import {
  summaryAction,
  syncAction,
  syncEnabled,
} from "../../packages/domain/room-sync.ts";
import { roomFeishu } from "../../packages/adapters/room-feishu.ts";
import { parseRoom } from "../../packages/domain/room.ts";
import {
  collabRequest,
  negotiate,
  controlRequest,
} from "../../packages/contracts/room-collab.ts";
import { collabSchedulingEnabled } from "../../packages/db/room.ts";
import {
  RoomReports,
  reportAct,
  reportCodeStatus,
  reportCreate,
  reportListQuery,
  reportsEnabled,
} from "../../packages/db/room-report.ts";
import {
  RoomInvitations,
  invitationAction,
  invitationCodeStatus,
  invitationsEnabled,
} from "../../packages/db/room-invitations.ts";
import { RoomOrigins } from "../../packages/db/room-origin.ts";
import {
  RoomReturns,
  installUrl,
  returnEnabled,
  returnRefPattern,
} from "../../packages/db/room-return.ts";
import {
  RoomTasks,
  taskAction,
  taskCodeStatus,
  taskCreate,
  taskListQuery,
  tasksEnabled,
} from "../../packages/db/room-task.ts";
import {
  artifactsEnabled,
  artifactCodeStatus,
  artifactCreate,
  artifactListQuery,
  artifactShare,
} from "../../packages/db/room-artifact.ts";
import { RoomRelayWeb } from "../../packages/db/room-relay-web.ts";
import { relayEnabled } from "../../packages/db/room-relay.ts";
import {
  relayCodeStatus,
  relayWebAction,
  relayWebPropose,
} from "../../packages/domain/room-relay.ts";

export type RoomSource = {
  tenantKey: string;
  listMembers: (chat: string) => Promise<string[]>;
};
const integer = z.string().regex(/^\d+$/).transform(Number);
const page = z.strictObject({
  after: integer.pipe(z.int().min(0).max(2147483647)).default(0),
  limit: integer.pipe(z.int().min(1).max(100)).default(50),
});
// Topic ids (including the deterministic default topic) are RFC 9562 UUIDs;
// the same rule as the frozen collab contracts accepts them.
const topicEventsPage = z.strictObject({
  after: integer.pipe(z.int().min(0).max(2147483647)).default(0),
  limit: integer.pipe(z.int().min(1).max(100)).default(50),
  topicId: z.uuid().optional(),
});
const emptyQuery = z.strictObject({});
// B12 (#165): GET /rooms/return takes exactly one opaque reference and
// GET /rooms/return/entry takes no query at all; anything else is a 400.
const returnQuery = z.strictObject({
  ref: z.string().regex(returnRefPattern),
});
// B11 (#159): POST /rooms takes a strict empty object; unknown keys are 400.
const emptyBody = z.strictObject({});
// B11 (#159): POST /rooms/:id/link-group is a strict discriminated union on
// `action`: any extra key (roomId, policy, ...) is rejected with 400.
const linkGroupBody = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview") }),
  z.strictObject({
    action: z.literal("link"),
    chatId: z.string().trim().min(1).max(200),
    expectedRevision: z.int().min(1),
    expectedDigest: z.string().regex(/^[0-9a-f]{64}$/),
  }),
  z.strictObject({
    action: z.literal("unlink"),
    expectedRevision: z.int().min(1),
  }),
]);
// CTRL (#149): strict opt-in envelope for control requests; legacy clients do
// not know the route and old negotiation keeps it hidden.
const controlBody = z.strictObject({
  agentsV2: z.literal(true),
  collabV1: z.literal(true),
  control: controlRequest,
});
// B03 public roster query: only an optional topic filter, strict object.
const publicAgentsQuery = z.strictObject({ topicId: z.uuid().optional() });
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
  const topics = new RoomTopics(db);
  const sync = new RoomSync(db);
  const profiles = new RoomProfiles(db);
  const reports = new RoomReports(db);
  const invitations = new RoomInvitations(db);
  const origins = new RoomOrigins(db, source.tenantKey);
  const returns = new RoomReturns(db);
  const tasks = new RoomTasks(db);
  const relays = new RoomRelayWeb(db);
  async function route(r: FastifyRequest, reply: FastifyReply) {
    const write = r.method === "POST";
    const user = await session(r, reply, write).catch(() => undefined);
    const deny = () => reply.code(404).send();
    if (!user) return deny();
    const { id } = r.params as { id?: string };
    const path = r.routeOptions.url;
    // B11 (#159): a signed-in employee opens a web-origin room without any
    // Feishu group. Off by default: with the switch off this answers the same
    // empty 404 as every other denied path.
    if (path === "/rooms" && write) {
      if (!emptyBody.safeParse(r.body ?? {}).success)
        return reply.code(400).send();
      const result = await origins.create(user);
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/profile-bindings") {
      if (!profileBindingsEnabled() || write) return deny();
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const result = await profiles.myProfileBindings(user, source.listMembers);
      if (!result) return deny();
      return result;
    }
    // B12 (#165): resolve one short-lived opaque return reference of the
    // caller's own todo, or read the single optional install entry. Same
    // switch intersection as B06; off, signed out or any miss is an empty 404.
    if (path === "/rooms/return") {
      if (!returnEnabled() || write) return deny();
      const parsed = returnQuery.safeParse(r.query);
      if (!parsed.success) return reply.code(400).send();
      const result = await returns.locate(
        user,
        source.listMembers,
        parsed.data.ref,
      );
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/return/entry") {
      if (!returnEnabled() || write) return deny();
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const url = installUrl();
      return url === undefined ? {} : { install: url };
    }
    if (id === undefined) return queue.web(user, source.listMembers);
    if (!z.uuid().safeParse(id).success) return deny();
    // B11 (#159): bind a web room to an admitted group, preview the member
    // difference first, or detach a web-linked room. Every decision lives in
    // RoomOrigins; invalid bodies are 400, unauthorised / invisible rooms are
    // an empty 404 and business conflicts are 409 with a `code`.
    if (path === "/rooms/:id/link-group") {
      if (!write) return deny();
      const parsed = linkGroupBody.safeParse(r.body);
      if (!parsed.success) return reply.code(400).send();
      const body = parsed.data;
      if (body.action === "preview") {
        const result = await origins.preview(user, id, source);
        if (!result) return deny();
        return result;
      }
      const result =
        body.action === "link"
          ? await origins.link(user, id, body, source)
          : await origins.unlink(user, id, body);
      if (!result) return deny();
      if (result.code !== "ok") reply.code(409);
      return result;
    }
    if (path === "/rooms/:id/agents") {
      if (!profileBindingsEnabled() || write) return deny();
      const parsed = publicAgentsQuery.safeParse(r.query);
      if (!parsed.success) return reply.code(400).send();
      const result = await profiles.publicAgents(
        user,
        source.listMembers,
        id,
        parsed.data.topicId,
      );
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/controls") {
      const collab =
        negotiate(process.env, { agentsV2: true, collabV1: true }).pushCollab &&
        collabSchedulingEnabled();
      if (!collab || !write) return deny();
      const parsed = controlBody.safeParse(r.body);
      if (!parsed.success) return reply.code(400).send();
      const value = await queue.web(user, source.listMembers, id, {
        collabControl: parsed.data.control,
      });
      if (!value || typeof value !== "object" || !("collabControl" in value))
        return deny();
      const outcome = value.collabControl;
      if (!outcome.result)
        return outcome.code === "invalid" ? reply.code(400).send() : deny();
      if (outcome.result.code !== "ok" && outcome.result.code !== "replayed")
        reply.code(409);
      return outcome.receipt
        ? { result: outcome.result, receipt: outcome.receipt }
        : { result: outcome.result };
    }
    // C01 (#160): report conventions. Same switch intersection as topics;
    // every decision goes through RoomReports -> decideReport.
    if (path === "/rooms/:id/reports") {
      if (!reportsEnabled()) return deny();
      if (write) {
        const parsed = reportCreate.safeParse(r.body);
        if (!parsed.success) return reply.code(400).send();
        const result = await reports.create(
          user,
          source.listMembers,
          id,
          parsed.data,
        );
        if (!result) return deny();
        if (result.code !== "ok") reply.code(reportCodeStatus(result.code));
        return result;
      }
      const parsed = reportListQuery.safeParse(r.query);
      if (!parsed.success) return reply.code(400).send();
      const result = await reports.list(
        user,
        source.listMembers,
        id,
        parsed.data,
      );
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/reports/:reportId") {
      if (!reportsEnabled()) return deny();
      const { reportId } = r.params as { reportId?: string };
      if (
        !write ||
        reportId === undefined ||
        !z.uuid().safeParse(reportId).success
      )
        return deny();
      const parsed = reportAct.safeParse(r.body);
      if (!parsed.success) return reply.code(400).send();
      const result = await reports.act(
        user,
        source.listMembers,
        id,
        reportId,
        parsed.data,
      );
      if (!result) return deny();
      if (result.code !== "ok") reply.code(reportCodeStatus(result.code));
      return result;
    }
    // C04 (#162): read-only report views. Same switch intersection as
    // /reports; off, signed out, non-member, invited, cross-origin or a
    // missing row is an empty 404. Bad query is a 400, never a 500.
    if (path === "/rooms/:id/reports/public") {
      if (!reportsEnabled() || write) return deny();
      const parsed = reportListQuery.safeParse(r.query);
      if (!parsed.success) return reply.code(400).send();
      const result = await reports.publicSnapshots(
        user,
        source.listMembers,
        id,
        parsed.data.topicId,
      );
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/reports/:reportId/delivery") {
      if (!reportsEnabled() || write) return deny();
      const { reportId } = r.params as { reportId?: string };
      if (reportId === undefined || !z.uuid().safeParse(reportId).success)
        return deny();
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const result = await reports.delivery(
        user,
        source.listMembers,
        id,
        reportId,
      );
      if (!result) return deny();
      return result;
    }
    // T01 (#134): room tasks (work items). Same switch intersection as
    // topics/reports; off, signed out, non-member, invited, stale roster or a
    // missing room all answer an empty 404. Bad body/query is 400; accepted
    // results are 200; business rejections are 409 with a `code`. Creating or
    // acting on a task never writes the public timeline or starts a tool.
    if (path === "/rooms/:id/tasks") {
      if (!tasksEnabled()) return deny();
      if (write) {
        const parsed = taskCreate.safeParse(r.body);
        if (!parsed.success) return reply.code(400).send();
        const result = await tasks.create(
          user,
          source.listMembers,
          id,
          parsed.data,
        );
        if (!result) return deny();
        if (result.code !== "ok" && result.code !== "replayed")
          reply.code(taskCodeStatus(result.code));
        return result;
      }
      const parsed = taskListQuery.safeParse(r.query);
      if (!parsed.success) return reply.code(400).send();
      const result = await tasks.list(
        user,
        source.listMembers,
        id,
        parsed.data,
      );
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/tasks/:taskId/actions") {
      if (!tasksEnabled()) return deny();
      const { taskId } = r.params as { taskId?: string };
      if (!write || taskId === undefined || !z.uuid().safeParse(taskId).success)
        return deny();
      const parsed = taskAction.safeParse(r.body);
      if (!parsed.success) return reply.code(400).send();
      const result = await tasks.act(
        user,
        source.listMembers,
        id,
        taskId,
        parsed.data,
      );
      if (!result) return deny();
      if (result.code !== "ok" && result.code !== "replayed")
        reply.code(taskCodeStatus(result.code));
      return result;
    }
    // T03 (#135): immutable task artifacts and handoff notes. Same switch
    // intersection as tasks; off, signed out, non-member, invited, stale
    // roster or a missing room all answer an empty 404. Non-UUID taskId or
    // artifactId is an empty 404; bad body/query is 400; accepted results are
    // 200 and business rejections follow artifactCodeStatus (409).
    if (path === "/rooms/:id/tasks/:taskId/artifacts") {
      if (!artifactsEnabled()) return deny();
      const { taskId } = r.params as { taskId?: string };
      if (taskId === undefined || !z.uuid().safeParse(taskId).success)
        return deny();
      if (write) {
        const parsed = artifactCreate.safeParse(r.body);
        if (!parsed.success) return reply.code(400).send();
        const result = await tasks.createArtifact(
          user,
          source.listMembers,
          id,
          taskId,
          parsed.data,
        );
        if (!result) return deny();
        if (result.code !== "ok" && result.code !== "replayed")
          reply.code(artifactCodeStatus(result.code));
        return result;
      }
      const parsed = artifactListQuery.safeParse(r.query);
      if (!parsed.success) return reply.code(400).send();
      const result = await tasks.listArtifacts(
        user,
        source.listMembers,
        id,
        taskId,
        parsed.data,
      );
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/tasks/:taskId/artifacts/:artifactId/share") {
      if (!artifactsEnabled() || !write) return deny();
      const { taskId, artifactId } = r.params as {
        taskId?: string;
        artifactId?: string;
      };
      if (
        taskId === undefined ||
        artifactId === undefined ||
        !z.uuid().safeParse(taskId).success ||
        !z.uuid().safeParse(artifactId).success
      )
        return deny();
      const parsed = artifactShare.safeParse(r.body);
      if (!parsed.success) return reply.code(400).send();
      const result = await tasks.shareArtifact(
        user,
        source.listMembers,
        id,
        taskId,
        artifactId,
        parsed.data,
      );
      if (!result) return deny();
      if (result.code !== "ok" && result.code !== "replayed")
        reply.code(artifactCodeStatus(result.code));
      return result;
    }
    // D03 (#164): bounded relay web entry. GET is read-only evidence while the
    // shared relay switch is on; POST propose and actions are a new capability
    // that defaults off (WB_ROOM_RELAY_CREATE === "true") and answers an empty
    // 404 otherwise. Bad body is 400; business codes follow relayCodeStatus.
    if (path === "/rooms/:id/relays") {
      if (!relayEnabled()) return deny();
      if (write) {
        const parsed = relayWebPropose.safeParse(r.body);
        if (!parsed.success) return reply.code(400).send();
        const result = await relays.propose(
          user,
          source.listMembers,
          id,
          parsed.data,
        );
        if (!result) return deny();
        if (result.code !== "ok" && result.code !== "replayed")
          reply.code(relayCodeStatus(result.code));
        return result;
      }
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const result = await relays.list(user, source.listMembers, id);
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/relays/:relayId/actions") {
      if (!relayEnabled() || !write) return deny();
      const { relayId } = r.params as { relayId?: string };
      if (relayId === undefined || !z.uuid().safeParse(relayId).success)
        return deny();
      const parsed = relayWebAction.safeParse(r.body);
      if (!parsed.success) return reply.code(400).send();
      const result = await relays.act(
        user,
        source.listMembers,
        id,
        relayId.toLowerCase(),
        parsed.data,
      );
      if (!result) return deny();
      if (result.code !== "ok" && result.code !== "replayed")
        reply.code(relayCodeStatus(result.code));
      return result;
    }
    // B09 (#158): the web entry for a collab request. Same switch intersection
    // as /invitations; the frozen collabRequest minus roomId (taken from the
    // path, a body that carries roomId is a 400) is a strict object, so any
    // extra key (tid, draft, agentsV2, collabV1, ...) is a 400. The request is
    // handed to the single shared submit service through the BridgeQueue web
    // path; there is no new table, migration or environment variable.
    if (path === "/rooms/:id/requests") {
      if (!invitationsEnabled() || !write) return deny();
      const body = r.body;
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        Object.prototype.hasOwnProperty.call(body, "roomId")
      )
        return reply.code(400).send();
      const parsed = collabRequest.safeParse({ ...body, roomId: id });
      if (!parsed.success) return reply.code(400).send();
      const value = await queue.web(user, source.listMembers, id, {
        collab: parsed.data,
      });
      if (!value || typeof value !== "object" || !("collab" in value))
        return deny();
      const outcome = value.collab;
      if (!outcome.result)
        return outcome.code === "invalid" ? reply.code(400).send() : deny();
      if (outcome.result.code !== "ok" && outcome.result.code !== "replayed")
        reply.code(409);
      return {
        result: outcome.result,
        queued: outcome.occupant !== undefined,
        ...(outcome.gaps ? { gaps: outcome.gaps } : {}),
      };
    }
    // B06 (#155): own private invitations / todos. Same switch intersection as
    // topics/agents; every failure is an empty 404.
    if (path === "/rooms/:id/invitations") {
      if (!invitationsEnabled() || write) return deny();
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const result = await invitations.list(user, source.listMembers, id);
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/invitations/:inviteId/actions") {
      if (!invitationsEnabled()) return deny();
      const { inviteId } = r.params as { inviteId?: string };
      if (
        !write ||
        inviteId === undefined ||
        !z.uuid().safeParse(inviteId).success
      )
        return deny();
      const parsed = invitationAction.safeParse(r.body);
      if (!parsed.success) return reply.code(400).send();
      const result = await invitations.act(
        user,
        source.listMembers,
        id,
        inviteId,
        parsed.data,
      );
      if (!result) return deny();
      if (invitationCodeStatus(result.result.code) !== 200)
        reply.code(invitationCodeStatus(result.result.code));
      return result;
    }
    // B12 (#165): issue a short-lived opaque reference for the caller's own
    // invitation. The invitation must exist and belong to the caller (both
    // map to an empty 404); the query must be empty and the body absent or
    // exactly {}. Only {ref, expiresAtMs} is returned.
    if (path === "/rooms/:id/invitations/:inviteId/ref") {
      if (!returnEnabled()) return deny();
      const { inviteId } = r.params as { inviteId?: string };
      if (
        !write ||
        inviteId === undefined ||
        !z.uuid().safeParse(inviteId).success
      )
        return deny();
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      if (
        r.body !== undefined &&
        r.body !== null &&
        !emptyBody.safeParse(r.body).success
      )
        return reply.code(400).send();
      const result = await returns.issue(
        user,
        source.listMembers,
        id,
        inviteId,
      );
      if (!result) return deny();
      return result;
    }
    const enabled = topicsEnabled();
    if (path === "/rooms/:id/topics") {
      if (!enabled) return deny();
      if (write) {
        const parsed = topicCreate.safeParse(r.body);
        if (!parsed.success) return reply.code(400).send();
        const result = await topics.create(
          user,
          source.listMembers,
          id,
          parsed.data,
        );
        if (!result) return deny();
        if (result.code !== "ok") reply.code(409);
        return result;
      }
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const result = await topics.list(user, source.listMembers, id);
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/sync") {
      if (!syncEnabled()) return deny();
      if (write) {
        const parsed = syncAction.safeParse(r.body);
        if (!parsed.success) return reply.code(400).send();
        const result = await sync.act(
          user,
          source.listMembers,
          id,
          parsed.data,
        );
        if (!result) return deny();
        if (result.code !== "ok") reply.code(409);
        return result;
      }
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const result = await sync.state(user, source.listMembers, id);
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/summaries") {
      if (!syncEnabled()) return deny();
      if (write) {
        const parsed = summaryAction.safeParse(r.body);
        if (!parsed.success) return reply.code(400).send();
        const result = await sync.summariesAct(
          user,
          source.listMembers,
          id,
          parsed.data,
        );
        if (!result) return deny();
        if (result.code !== "ok") reply.code(409);
        return result;
      }
      if (!emptyQuery.safeParse(r.query).success) return reply.code(400).send();
      const result = await sync.summaries(user, source.listMembers, id);
      if (!result) return deny();
      return result;
    }
    if (path === "/rooms/:id/events" && !write && enabled) {
      const parsed = topicEventsPage.safeParse(r.query);
      if (!parsed.success) return reply.code(400).send();
      const { after, limit, topicId } = parsed.data;
      const result =
        topicId === undefined
          ? await queue.web(user, source.listMembers, id, { after, limit })
          : await topics.readEvents(user, source.listMembers, id, {
              after,
              limit,
              topicId,
            });
      if (!result) return deny();
      return result;
    }
    const parsed =
      path === "/rooms/:id/members"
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
  app.post("/rooms", route);
  app.post("/rooms/:id/link-group", route);
  app.post("/rooms/:id/members", route);
  app.get("/rooms", route);
  app.get("/rooms/return", route);
  app.get("/rooms/return/entry", route);
  app.get("/rooms/profile-bindings", route);
  app.get("/rooms/:id/agents", route);
  app.get("/rooms/:id/events", route);
  app.post("/rooms/:id/messages", route);
  app.get("/rooms/:id/topics", route);
  app.post("/rooms/:id/topics", route);
  app.get("/rooms/:id/sync", route);
  app.post("/rooms/:id/sync", route);
  app.get("/rooms/:id/summaries", route);
  app.post("/rooms/:id/summaries", route);
  app.post("/rooms/:id/controls", route);
  app.post("/rooms/:id/requests", route);
  app.get("/rooms/:id/reports", route);
  app.post("/rooms/:id/reports", route);
  app.post("/rooms/:id/reports/:reportId", route);
  app.get("/rooms/:id/reports/public", route);
  app.get("/rooms/:id/reports/:reportId/delivery", route);
  app.get("/rooms/:id/invitations", route);
  app.post("/rooms/:id/invitations/:inviteId/actions", route);
  app.post("/rooms/:id/invitations/:inviteId/ref", route);
  app.get("/rooms/:id/tasks", route);
  app.post("/rooms/:id/tasks", route);
  app.post("/rooms/:id/tasks/:taskId/actions", route);
  app.get("/rooms/:id/tasks/:taskId/artifacts", route);
  app.post("/rooms/:id/tasks/:taskId/artifacts", route);
  app.post("/rooms/:id/tasks/:taskId/artifacts/:artifactId/share", route);
  app.get("/rooms/:id/relays", route);
  app.post("/rooms/:id/relays", route);
  app.post("/rooms/:id/relays/:relayId/actions", route);
  // B11 (#159): expired web-origin rooms have no group bridge to clean them
  // up. A single unref'd 60-second sweep reuses the shared, idempotent room
  // cleanup; concurrent ticks and the worker bridge are safe because every
  // step is fenced by the room / chat advisory lock.
  let sweeping = false;
  const sweep = setInterval(() => {
    if (sweeping) return;
    sweeping = true;
    void queue.queue
      .cleanup()
      .catch(() => console.error("room cleanup pending"))
      .finally(() => {
        sweeping = false;
      });
  }, 60000);
  sweep.unref();
  app.addHook("onClose", async () => {
    clearInterval(sweep);
  });
}
