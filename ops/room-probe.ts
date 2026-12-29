import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  RoomFeishuError,
  roomFeishu,
  type RoomInput,
  type RoomOptions,
} from "../packages/adapters/room-feishu.ts";

const reply = "【星环自检】已收到测试指令，回群正常。";

function offline(): RoomOptions {
  const env = {
    FEISHU_APP_ID: "cli_0000000000000000",
    FEISHU_APP_SECRET: "offline",
    FEISHU_ID_FIELD: "user_id",
    WB_ROOM_TENANT_KEY: "offline",
    WB_ROOM_CHAT_IDS: "oc_offline",
    WB_ROOM_BOT_OPEN_ID: "ou_offline",
  };
  const event = {
    schema: "2.0",
    header: {
      app_id: env.FEISHU_APP_ID,
      tenant_key: env.WB_ROOM_TENANT_KEY,
      event_type: "im.message.receive_v1",
      event_id: "offline-event",
    },
    event: {
      sender: { sender_type: "user", sender_id: { user_id: "offline-user" } },
      message: {
        message_id: "offline-message",
        chat_id: env.WB_ROOM_CHAT_IDS,
        chat_type: "group",
        message_type: "text",
        create_time: String(Date.now()),
        content: JSON.stringify({ text: "@_user_1 自检" }),
        mentions: [
          { key: "@_user_1", id: { open_id: env.WB_ROOM_BOT_OPEN_ID } },
        ],
      },
    },
  };
  return {
    env,
    makeWS: ({ onReady }) => ({
      async start({ eventDispatcher }) {
        onReady?.();
        await eventDispatcher.invoke(event, { needCheck: false });
      },
      close() {},
    }),
    async call(_path, body) {
      const data = body
        ? { message_id: "offline-reply" }
        : {
            items: [{ member_id_type: "user_id", member_id: "offline-user" }],
            has_more: false,
          };
      return Response.json({ code: 0, data });
    },
  };
}

// Explicit confirmation is an operator assertion. The probe cannot detect
// consumers running on other hosts or determine whether a group is isolated.
export async function runProbe(
  args: string[],
  options: RoomOptions = {},
  signal = AbortSignal.timeout(120_000),
) {
  const live = args.length > 0;
  if (live) {
    const env = options.env ?? process.env;
    if (
      args.length !== 3 ||
      args.join(" ") !== "--live-test --confirm-isolated --confirm-exclusive" ||
      env.WB_ROOM_CHAT_IDS?.includes(",") ||
      env.WB_ROOM_ENABLED?.trim().toLowerCase() === "true"
    )
      throw new RoomFeishuError("config");
  }

  let accept!: (input: RoomInput) => void;
  let fail!: (error: RoomFeishuError) => void;
  const command = new Promise<RoomInput>((resolve, reject) => {
    accept = resolve;
    fail = reject;
  });
  // The promise settles only once. Member lookup and sending stay outside
  // the WS callback even if the same command arrives again while sending.
  let disconnected = false;
  const room = roomFeishu(
    async (input) => {
      if (input.text === "自检") accept(input);
    },
    {
      ...(live ? options : offline()),
      onFailure: () => {
        disconnected = true;
        fail(new RoomFeishuError("connection"));
      },
    },
  );
  const abort = () => {
    fail(new RoomFeishuError("timeout"));
    room.stop();
  };
  signal.throwIfAborted();
  signal.addEventListener("abort", abort, { once: true });
  try {
    const [input] = await Promise.all([command, room.start()]);
    signal.throwIfAborted();
    const members = await room.listMembers(input.chatId);
    if (disconnected) throw new RoomFeishuError("connection");
    if (!members.includes(input.senderId)) throw new RoomFeishuError("denied");
    signal.throwIfAborted();
    await room.sendText(input.chatId, reply, randomUUID());
    return live ? "实群自检已取得发送回执" : "离线自检通过，未连接飞书";
  } finally {
    signal.removeEventListener("abort", abort);
    room.stop();
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = setTimeout(abort, 120_000);
  process.once("SIGINT", abort);
  process.once("SIGTERM", abort);
  try {
    console.log(await runProbe(process.argv.slice(2), {}, controller.signal));
  } catch (error) {
    console.error(
      "自检未完成",
      error instanceof RoomFeishuError ? error.kind : "interrupted",
    );
    process.exitCode = 1;
  } finally {
    clearTimeout(timer);
    process.removeListener("SIGINT", abort);
    process.removeListener("SIGTERM", abort);
  }
}
