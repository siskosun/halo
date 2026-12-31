import { EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import { z } from "zod";
import { feishuClient } from "./feishu.ts";

// B12 (#165): audited Feishu private-operation capabilities. None of the
// three has been verified against a real tenant, so all of them stay off in
// this adapter with no enable switch: group-private card visibility (a card
// or message only one member can see in the group), the trusted identity of a
// callback operator (mapping a callback sender to a Halo employee uid across
// user_id/union_id/open_id), and reading the body of a quoted message. The
// adapter only sends plain text (the fixed group receipt and one fixed minimal
// direct notice), lists chat members and checks whether the bot is still in
// the chat: it never builds a card message, never registers a callback and
// never reads group history or quoted bodies (parent_id/root_id are used only
// as a locator id). The trustworthy owner paths are the signed-in web and the
// desktop todo; the group carries no consumable private token. Enabling any
// capability needs its own issue and a real-group authorisation review.
export const FEISHU_PRIVATE_CAPABILITIES = Object.freeze({
  groupCardPrivate: false,
  cardCallbackIdentity: false,
  quotedBodyRead: false,
});

const receiveEvent = "im.message.receive_v1";
const id = z.string().regex(/^\S+$/);
const idField = z.enum(["user_id", "open_id", "union_id"]);
const config = z.object({
  // The pinned WSClient silently skips start() if this pattern doesn't match.
  FEISHU_APP_ID: z.string().regex(/^cli_[0-9a-fA-F]{16}$/),
  FEISHU_APP_SECRET: id,
  FEISHU_API_BASE: z.preprocess(
    (value) => (value === "" ? undefined : value),
    z.url({ protocol: /^https$/ }).default("https://open.feishu.cn"),
  ),
  FEISHU_ID_FIELD: idField,
  WB_ROOM_TENANT_KEY: id,
  WB_ROOM_CHAT_IDS: z
    .string()
    .transform((value) => value.split(",").map((s) => s.trim()))
    .pipe(z.array(z.string().regex(/^oc_[\w-]+$/)).min(1)),
  WB_ROOM_BOT_OPEN_ID: z.string().regex(/^ou_[\w-]+$/),
});
type Config = z.infer<typeof config>;

export type RoomInput = {
  tenantKey: string;
  chatId: string;
  messageId: string;
  eventId: string;
  senderId: string;
  text: string;
  createdAtMs: number;
  selection?: { messageId: string; text?: string };
};

export class RoomFeishuError extends Error {
  constructor(
    readonly kind:
      | "config"
      | "denied"
      | "rate_limit"
      | "timeout"
      | "unavailable"
      | "invalid_response"
      | "connection"
      | "receive"
      | "in_progress",
    readonly retryMs = 0,
  ) {
    super("room-feishu " + kind);
  }
}

// SDK 1.78 flattens the v2 header and event into the handler argument.
const incoming = z.object({
  app_id: id,
  event_type: z.literal(receiveEvent),
  event_id: id,
  tenant_key: id,
  sender: z.object({
    sender_type: z.literal("user"),
    tenant_key: z.string().optional(),
    sender_id: z.object({
      user_id: z.string().optional(),
      union_id: z.string().optional(),
      open_id: z.string().optional(),
    }),
  }),
  message: z.object({
    chat_id: id,
    chat_type: z.literal("group"),
    message_type: z.literal("text"),
    message_id: id,
    // 飞书事件体同时带 parent_id/root_id，非回复消息为空串；只宽松读取，
    // 是否可用由 input() 按 id 规则判定，绝不因可选定位字段丢弃整条消息。
    parent_id: z.unknown().optional(),
    root_id: z.unknown().optional(),
    create_time: z.string().regex(/^[1-9]\d{12}$/),
    content: z.string().max(16384),
    mentions: z.array(
      z.object({
        key: id,
        id: z.object({ open_id: z.string().optional() }).optional(),
      }),
    ),
  }),
});

// 可选定位字段：空串、null、缺失或畸形值都视为「无该定位」，不拒绝整条消息。
function locatorId(value: unknown): string | undefined {
  const parsed = id.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

function input(data: unknown, cfg: Config): RoomInput | undefined {
  const parsed = incoming.safeParse(data);
  if (!parsed.success) return;
  const { app_id, event_id, tenant_key, sender, message } = parsed.data;
  const senderId = sender.sender_id[cfg.FEISHU_ID_FIELD];
  if (
    app_id !== cfg.FEISHU_APP_ID ||
    tenant_key !== cfg.WB_ROOM_TENANT_KEY ||
    (sender.tenant_key !== undefined && sender.tenant_key !== tenant_key) ||
    !cfg.WB_ROOM_CHAT_IDS.includes(message.chat_id) ||
    sender.sender_id.open_id === cfg.WB_ROOM_BOT_OPEN_ID ||
    !senderId ||
    !id.safeParse(senderId).success
  )
    return;

  const botKeys = new Set<string>();
  const seen = new Set<string>();
  for (const mention of message.mentions) {
    if (seen.has(mention.key)) return;
    seen.add(mention.key);
    if (mention.id?.open_id === cfg.WB_ROOM_BOT_OPEN_ID)
      botKeys.add(mention.key);
  }
  if (!botKeys.size) return;
  let raw: unknown;
  try {
    raw = JSON.parse(message.content)?.text;
  } catch {
    return;
  }
  if (typeof raw !== "string") return;
  // Match the whole numeric key so removing @_user_1 never damages @_user_10.
  let mentioned = false;
  const text = raw
    .replace(/@_user_\d+/g, (key) => {
      if (!botKeys.has(key)) return key;
      mentioned = true;
      return "";
    })
    .trim();
  if (!mentioned || !text) return;
  // 只带引用定位（被回复消息或话题根消息），不带正文，不额外读取群历史。
  const selectionId =
    locatorId(message.parent_id) ?? locatorId(message.root_id);
  return {
    tenantKey: tenant_key,
    chatId: message.chat_id,
    messageId: message.message_id,
    eventId: event_id,
    senderId,
    text,
    createdAtMs: Number(message.create_time),
    ...(selectionId !== undefined
      ? { selection: { messageId: selectionId } }
      : {}),
  };
}

const membersPage = z.object({
  items: z.array(
    z.object({
      member_id: id,
      member_id_type: idField,
      tenant_key: z.string().optional(),
    }),
  ),
  has_more: z.boolean(),
  page_token: z.string().optional(),
  trigger_security_conf_limit: z.boolean().optional(),
});
const receipt = z.object({ message_id: id });
const inChatResult = z.object({ is_in_chat: z.boolean() });

type Socket = Pick<WSClient, "start" | "close">;
export type RoomOptions = {
  env?: NodeJS.ProcessEnv;
  makeWS?: (options: ConstructorParameters<typeof WSClient>[0]) => Socket;
  makeDispatcher?: (
    options: ConstructorParameters<typeof EventDispatcher>[0],
  ) => EventDispatcher;
  call?: (path: string, body?: object) => Promise<Response>;
  onReconnecting?: () => void;
  onReconnected?: () => void;
  onFailure?: () => void;
};

// SDK debug and error messages can contain the event, the connection URL or IDs.
const silent = () => {};
const logger = {
  error: silent,
  warn: silent,
  info: silent,
  debug: silent,
  trace: silent,
};

export function roomFeishu(
  receive: (input: RoomInput) => Promise<void>,
  options: RoomOptions = {},
) {
  const parsed = config.safeParse(options.env ?? process.env);
  if (!parsed.success) throw new RoomFeishuError("config");
  const cfg = parsed.data;
  const client = feishuClient({
    appId: cfg.FEISHU_APP_ID,
    appSecret: cfg.FEISHU_APP_SECRET,
    apiBase: cfg.FEISHU_API_BASE,
    idField: cfg.FEISHU_ID_FIELD,
  });

  // Keep the existing token cache. Read the raw envelope here because
  // feishuClient.call() drops the business code and can expose server text.
  async function authenticated(
    path: string,
    body?: object,
    guard?: () => Promise<void>,
  ) {
    const token = await client.tenantToken();
    await guard?.();
    return fetch(new URL(path, client.apiBase), {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: body && JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    });
  }
  async function api<T>(
    schema: z.ZodType<T>,
    path: string,
    body?: object,
    guard?: () => Promise<void>,
  ): Promise<T> {
    try {
      if (options.call) await guard?.();
      const response = options.call
        ? await options.call(path, body)
        : await authenticated(path, body, guard);
      const retry =
        response.headers.get("retry-after") ??
        response.headers.get("x-ogw-ratelimit-reset") ??
        "0";
      const retryMs = /^\d+$/.test(retry)
        ? Number(retry) * 1000
        : Math.max(0, (Date.parse(retry) || 0) - Date.now());
      if (response.status === 429)
        throw new RoomFeishuError("rate_limit", retryMs);
      if ([408, 504].includes(response.status))
        throw new RoomFeishuError("timeout");
      if (response.status >= 500) throw new RoomFeishuError("unavailable");
      const envelope = await response.json().catch((error) => {
        if (error instanceof SyntaxError) return null;
        throw error;
      });
      if (envelope?.code === 99991400 || envelope?.code === 230020)
        throw new RoomFeishuError("rate_limit", retryMs);
      if (envelope?.code === 230049)
        throw new RoomFeishuError("in_progress", retryMs);
      if (
        !response.ok ||
        (typeof envelope?.code === "number" && envelope.code !== 0)
      )
        throw new RoomFeishuError("denied");
      const data = schema.safeParse(envelope?.data);
      if (envelope?.code !== 0 || !data.success)
        throw new RoomFeishuError("invalid_response");
      return data.data;
    } catch (error) {
      if (error instanceof RoomFeishuError) throw error;
      if (
        error instanceof Error &&
        ["TimeoutError", "AbortError"].includes(error.name)
      )
        throw new RoomFeishuError("timeout");
      throw new RoomFeishuError("unavailable");
    }
  }

  function checkChat(chatId: string) {
    if (!cfg.WB_ROOM_CHAT_IDS.includes(chatId))
      throw new RoomFeishuError("denied");
  }

  async function listMembers(chatId: string) {
    checkChat(chatId);
    const query = new URLSearchParams({
      member_id_type: client.idField,
      page_size: "100",
      check_security_conf: "true",
    });
    const members = new Set<string>();
    const cursors = new Set<string>();
    for (;;) {
      const page = await api(
        membersPage,
        "/open-apis/im/v1/chats/" + chatId + "/members?" + query,
      );
      if (page.trigger_security_conf_limit) throw new RoomFeishuError("denied");
      for (const member of page.items) {
        if (
          member.member_id_type !== client.idField ||
          (member.tenant_key !== undefined &&
            member.tenant_key !== cfg.WB_ROOM_TENANT_KEY) ||
          members.has(member.member_id)
        )
          throw new RoomFeishuError("invalid_response");
        members.add(member.member_id);
      }
      if (!page.has_more) return [...members];
      const cursor = page.page_token;
      if (!cursor?.trim() || cursors.has(cursor))
        throw new RoomFeishuError("invalid_response");
      cursors.add(cursor);
      query.set("page_token", cursor);
    }
  }

  // Replace characters that could form mention tags; same escaping for every
  // plain-text send (group reply and the minimal direct notice).
  const plainText = (text: string) =>
    text
      .replaceAll("@", "＠")
      .replaceAll("<", "＜")
      .replaceAll(">", "＞")
      .replaceAll("&", "＆");

  async function sendText(
    chatId: string,
    text: string,
    uuid: string,
    guard?: () => Promise<void>,
  ) {
    checkChat(chatId);
    if (!text.trim() || !id.safeParse(uuid).success || uuid.length > 50)
      throw new RoomFeishuError("denied");
    const sent = await api(
      receipt,
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
      {
        receive_id: chatId,
        msg_type: "text",
        content: JSON.stringify({ text: plainText(text) }),
        uuid,
      },
      guard,
    );
    return sent.message_id;
  }

  // Minimal one-to-one notice (private todo pointer). Never retried here; the
  // caller keeps the same uuid for its own retries within the dedupe window.
  async function sendDirect(
    uid: string,
    text: string,
    uuid: string,
    guard?: () => Promise<void>,
  ) {
    if (
      !id.safeParse(uid).success ||
      !text.trim() ||
      !id.safeParse(uuid).success ||
      uuid.length > 50
    )
      throw new RoomFeishuError("denied");
    const sent = await api(
      receipt,
      "/open-apis/im/v1/messages?receive_id_type=" + cfg.FEISHU_ID_FIELD,
      {
        receive_id: uid,
        msg_type: "text",
        content: JSON.stringify({ text: plainText(text) }),
        uuid,
      },
      guard,
    );
    return sent.message_id;
  }

  // Whether the bot itself is still a member of the (whitelisted) chat.
  async function inChat(chatId: string) {
    checkChat(chatId);
    const query = new URLSearchParams({
      member_id_type: "open_id",
      member_id: cfg.WB_ROOM_BOT_OPEN_ID,
    });
    const data = await api(
      inChatResult,
      "/open-apis/im/v1/chats/" + chatId + "/members/is_in_chat?" + query,
    );
    return data.is_in_chat;
  }

  let active:
    { socket: Socket; ready: Promise<void>; cancel: () => void } | undefined;

  function stop() {
    const session = active;
    active = undefined;
    if (session) {
      session.cancel();
      session.socket.close({ force: true });
    }
  }

  function start() {
    if (active) return active.ready;
    const dispatcher =
      options.makeDispatcher?.({ logger }) ?? new EventDispatcher({ logger });
    let connected!: () => void;
    let cancel!: () => void;
    const ready = new Promise<void>((resolve, reject) => {
      connected = resolve;
      cancel = () => reject(new RoomFeishuError("connection"));
    });
    const fail = () => {
      if (active !== session) return;
      stop();
      options.onFailure?.();
    };
    const makeWS = options.makeWS ?? ((params) => new WSClient(params));
    const socket = makeWS({
      appId: client.appId,
      appSecret: cfg.FEISHU_APP_SECRET,
      domain: client.apiBase.origin,
      autoReconnect: true,
      handshakeTimeoutMs: 15000,
      logger,
      onReady: connected,
      onReconnecting: () => {
        if (active === session) options.onReconnecting?.();
      },
      onReconnected: () => {
        if (active === session) options.onReconnected?.();
      },
      onError: fail,
    });
    const session = { socket, ready, cancel };
    active = session;
    dispatcher.register({
      [receiveEvent]: async (data) => {
        if (active !== session) return;
        const event = input(data, cfg);
        if (!event) return;
        try {
          await receive(event);
        } catch {
          // A rejected handler makes WSClient return a failure acknowledgement.
          throw new RoomFeishuError("receive");
        }
      },
    });
    void socket.start({ eventDispatcher: dispatcher }).catch(fail);
    return ready;
  }

  return { start, stop, listMembers, sendText, inChat, sendDirect };
}
