import type { PoolClient } from "pg";
import type { Store } from "../../packages/db/store.ts";
import { BridgeQueue } from "../../packages/db/room-bridge.ts";
import {
  roomFeishu,
  RoomFeishuError,
  type RoomOptions,
} from "../../packages/adapters/room-feishu.ts";

async function bounded<T>(work: Promise<T>, ms: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function roomBridge(
  db: Store,
  origin: string,
  mode: string,
  options: RoomOptions = {},
) {
  const env = options.env ?? process.env;
  if (
    env.WB_ROOM_ENABLED !== "true" ||
    env.WB_DUET_DISABLED === "true" ||
    !origin.startsWith("https://")
  )
    return;
  if (mode !== "feishu" || env.WB_ROOM_EXCLUSIVE !== "true")
    throw new RoomFeishuError("config");
  const app = env.FEISHU_APP_ID!;
  let leader: PoolClient | undefined,
    stopped = false,
    lastCleanup = 0;
  const adapter = roomFeishu(
    async (input) => {
      if (!leader) throw new Error("standby");
      if (input.text.length > 4096 || input.text.includes("\0")) return;
      await bounded(queue.queue.enqueue(input), 2400);
    },
    { ...options, onFailure: () => lose() },
  );
  const queue = new BridgeQueue(db, env.WB_ROOM_TENANT_KEY!);
  const chats = [
    ...new Set(env.WB_ROOM_CHAT_IDS!.split(",").map((s) => s.trim())),
  ];
  function lose() {
    const session = leader;
    leader = undefined;
    if (session) {
      adapter.stop();
      session.release(true);
    }
  }
  async function alive(session: PoolClient) {
    if (leader !== session) throw new Error("lost");
    try {
      const {
        rows: [row],
      } = await bounded(
        session.query(
          `SELECT EXISTS(SELECT FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='advisory' AND granted AND objsubid=1) AS held`,
        ),
        1500,
      );
      if (!row.held || leader !== session) throw new Error("lost");
    } catch (error) {
      if (leader === session) lose();
      throw error;
    }
  }
  async function elect() {
    if (stopped || leader) return;
    const session = await db.pool.connect();
    const fail = () => {
      if (leader === session) lose();
    };
    session.once("error", fail);
    session.once("end", fail);
    try {
      const {
        rows: [row],
      } = await bounded(
        session.query(
          "SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS elected",
          ["room:" + app],
        ),
        2000,
      );
      if (!row.elected || stopped || leader) {
        session.release(true);
        return;
      }
    } catch (error) {
      session.release(true);
      throw error;
    }
    leader = session;
    void adapter.start().catch(fail);
  }
  async function processChat(session: PoolClient, chat: string) {
    const members = () => adapter.listMembers(chat).catch(() => [] as string[]);
    const head = await queue.head(chat);
    if (head) {
      const ids = await members();
      await alive(session);
      const result = await queue.consume(head.input, ids);
      console.info("room inbox", result, head.delay);
      if (await queue.head(chat)) return;
    }
    const next = await queue.next(chat);
    if (!next) return;
    const ids = await members();
    await alive(session);
    const item = await queue.transition(chat, next, ids, "claim");
    if (!item) return;
    let yielded = false;
    let outcome: string | RoomFeishuError;
    try {
      outcome = await adapter.sendText(chat, item.text, item.uuid, async () => {
        const current = await members();
        await alive(session);
        if (
          !(await queue.transition(
            chat,
            next,
            current,
            "check",
            item.attempts,
          )) ||
          leader !== session
        ) {
          yielded = true;
          throw new Error("cancelled");
        }
        console.info("room attempt", item.attempts);
      });
    } catch (error) {
      if (yielded) return;
      outcome =
        error instanceof RoomFeishuError
          ? error
          : new RoomFeishuError("unavailable");
      console.warn("room reject", outcome.kind);
    }
    await alive(session);
    await queue.transition(chat, next, ids, "finish", item.attempts, outcome);
  }
  let running: Promise<void> | undefined;
  async function pump() {
    await elect();
    const session = leader;
    if (!session) return;
    await alive(session);
    if (Date.now() - lastCleanup >= 60000) {
      await queue.queue.cleanup();
      lastCleanup = Date.now();
    }
    for (const chat of chats) {
      if (session !== leader) return;
      try {
        await processChat(session, chat);
      } catch {
        console.warn("room queue unavailable");
      }
    }
  }
  function tick() {
    return (running ??= pump().finally(() => {
      running = undefined;
    }));
  }
  async function stop() {
    stopped = true;
    lose();
    await running?.catch(() => {});
  }
  return {
    tick,
    stop,
    heartbeat: async () => {
      if (leader) await alive(leader);
    },
  };
}

export function startRoomBridge(db: Store, origin: string, mode: string) {
  const bridge = roomBridge(db, origin, mode);
  if (!bridge) return async () => {};
  const run = () =>
    void bridge.tick().catch(() => console.warn("room bridge unavailable"));
  run();
  const loop = setInterval(run, 500);
  const heartbeat = setInterval(
    () => void bridge.heartbeat().catch(() => {}),
    2000,
  );
  return async () => {
    clearInterval(loop);
    clearInterval(heartbeat);
    await bridge.stop();
  };
}
