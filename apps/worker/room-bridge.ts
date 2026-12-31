import type { PoolClient } from "pg";
import type { Store } from "../../packages/db/store.ts";
import { BridgeQueue } from "../../packages/db/room-bridge.ts";
import { collabSchedulingEnabled } from "../../packages/db/room.ts";
import { reportDeliveryEnabled } from "../../packages/db/room-report-outbox.ts";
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
  // B08 (#157): process-local facts. `direct` starts unknown (one attempt is
  // allowed); a `denied` from the direct endpoint degrades this process to the
  // group-only form permanently. `halted` remembers chats where the bot was
  // removed or the group became unavailable until leadership changes.
  let direct: boolean | undefined;
  const halted = new Set<string>();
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
    halted.clear();
    void adapter.start().catch(fail);
  }
  // Bot presence gate: "removed" means false or denied (stop at once);
  // "retry" covers timeout / unavailable / malformed answers (fail-closed and
  // recoverable, never cancels anything).
  async function botGate(chat: string) {
    try {
      const present = await bounded(adapter.inChat(chat), 8500);
      return present ? ("present" as const) : ("removed" as const);
    } catch (error) {
      if (error instanceof RoomFeishuError && error.kind === "denied")
        return "removed" as const;
      return "retry" as const;
    }
  }
  async function processChat(session: PoolClient, chat: string) {
    if (halted.has(chat)) return;
    const members = () => adapter.listMembers(chat).catch(() => [] as string[]);
    const head = await queue.head(chat);
    if (head) {
      const ids = await members();
      await alive(session);
      const result = await queue.consume(head.input, ids, {
        direct: direct !== false,
      });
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
        if (collabSchedulingEnabled()) {
          await alive(session);
          const gate = await botGate(chat);
          if (gate === "removed") {
            await queue.stopChat(chat);
            halted.add(chat);
            yielded = true;
            throw new Error("cancelled");
          }
          if (gate === "retry") throw new RoomFeishuError("unavailable");
        }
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
  // B08 (#157): entry outbound queue (group receipts and the minimal private
  // notice). Shares alive/leader/lost semantics and the same stop conditions.
  async function processEntry(session: PoolClient, chat: string) {
    if (halted.has(chat)) return;
    if (direct === false) await queue.cancelPrivate(chat);
    const next = await queue.entryNext(chat);
    if (!next) return;
    const members = () => adapter.listMembers(chat).catch(() => [] as string[]);
    const ids = await members();
    await alive(session);
    const ready = await queue.entryReady(chat, ids);
    if (!ready.ok) {
      await queue.stopChat(chat);
      return;
    }
    const gate = await botGate(chat);
    await alive(session);
    if (gate === "removed") {
      await queue.stopChat(chat);
      halted.add(chat);
      return;
    }
    if (gate === "retry") {
      await queue.entryTransition(
        chat,
        next,
        ids,
        "finish",
        next.attempts,
        new RoomFeishuError("unavailable"),
      );
      return;
    }
    const item = await queue.entryTransition(chat, next, ids, "claim");
    if (!item) return;
    let yielded = false;
    let outcome: string | RoomFeishuError;
    const guard = async () => {
      const current = await members();
      await alive(session);
      const still = await queue.entryTransition(
        chat,
        next,
        current,
        "check",
        item.attempts,
      );
      if (!still || leader !== session) {
        yielded = true;
        throw new Error("cancelled");
      }
    };
    try {
      outcome = item.target_uid
        ? await adapter.sendDirect(item.target_uid, item.text, item.uuid, guard)
        : await adapter.sendText(chat, item.text, item.uuid, guard);
    } catch (error) {
      if (yielded) return;
      outcome =
        error instanceof RoomFeishuError
          ? error
          : new RoomFeishuError("unavailable");
      console.warn("room entry reject", outcome.kind);
    }
    if (
      item.target_uid &&
      outcome instanceof RoomFeishuError &&
      outcome.kind === "denied"
    ) {
      // §6: a permission refusal from the direct endpoint degrades this
      // process for good; no other owner is attempted.
      direct = false;
      await queue.cancelPrivate(chat);
    }
    await alive(session);
    await queue.entryTransition(
      chat,
      next,
      ids,
      "finish",
      item.attempts,
      outcome,
    );
  }
  // C02 (#161): report delivery queue. Same alive / leader / botGate / retry
  // classification as the room and entry queues. The row keeps its persisted
  // uuid across retries, restarts and reconciliation; the pre-send re-check
  // runs inside reportTransition before anything is sent.
  async function processReport(session: PoolClient, chat: string) {
    if (!reportDeliveryEnabled()) return;
    if (halted.has(chat)) return;
    const next = await queue.reportNext(chat);
    if (!next) return;
    const members = () => adapter.listMembers(chat).catch(() => [] as string[]);
    const ids = await members();
    await alive(session);
    const gate = await botGate(chat);
    await alive(session);
    if (gate === "removed") {
      await queue.stopChat(chat);
      halted.add(chat);
      return;
    }
    if (gate === "retry") {
      await queue.reportTransition(
        chat,
        next,
        ids,
        "finish",
        next.attempts,
        new RoomFeishuError("unavailable"),
      );
      return;
    }
    const item = await queue.reportTransition(chat, next, ids, "claim");
    if (!item) return;
    let yielded = false;
    let outcome: string | RoomFeishuError;
    const guard = async () => {
      const current = await members();
      await alive(session);
      const still = await queue.reportTransition(
        chat,
        next,
        current,
        "check",
        item.attempts,
      );
      if (!still || leader !== session) {
        yielded = true;
        throw new Error("cancelled");
      }
    };
    try {
      outcome = await adapter.sendText(chat, item.text, item.uuid, guard);
    } catch (error) {
      if (yielded) return;
      outcome =
        error instanceof RoomFeishuError
          ? error
          : new RoomFeishuError("unavailable");
      console.warn("room report reject", outcome.kind);
    }
    await alive(session);
    await queue.reportTransition(
      chat,
      next,
      ids,
      "finish",
      item.attempts,
      outcome,
    );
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
      if (session !== leader) return;
      try {
        await processEntry(session, chat);
      } catch {
        console.warn("room queue unavailable");
      }
      if (session !== leader) return;
      try {
        await processReport(session, chat);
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
