import type { PoolClient } from "pg";
import type { Store } from "../../packages/db/store.ts";
import { sweepDispatchTx, tasksEnabled } from "../../packages/db/room-task.ts";
import { sweepRelayTx } from "../../packages/db/room-relay.ts";

// T04 (#136): single-instance dispatch sweeper. Reuses the M06 lifetime
// skeleton of apps/worker/room-bridge.ts (dedicated session holding
// pg_try_advisory_lock, alive() checking pg_locks, error/end release, 2 s
// heartbeat, idempotent tick, stop()). Correctness never depends on this
// leader election: every sweep runs in a room-locked transaction and only
// touches state='active' leases, so a second instance or a repeated tick
// never writes a second block/action row. The sweeper is gated by
// WB_ROOM_ENABLED and WB_DUET_DISABLED only: turning the collab/task switches
// off does not stop it, so existing active leases still expire (<=120 s) into
// blocked(lease_expired) instead of hanging forever. No network calls.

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

export function roomTasksEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.WB_ROOM_ENABLED === "true" && env.WB_DUET_DISABLED !== "true";
}

// D01 (#163): relay consumer switch. Same intersection as tasks/artifacts/
// reports (no new environment variable); off stops the relay consumer and the
// five device ops answer 400 协议不匹配, while existing relay rows stay as-is.
export function relayEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return tasksEnabled(env);
}

// One relay sweep pass: every room holding a non-terminal relay, each in its
// own short transaction under the same lock order as the dispatch sweeper
// (chat advisory lock -> room FOR UPDATE -> sweepRelayTx). Correctness never
// depends on leadership: the room lock, the relay row lock, the event keys
// and the unique round/task keys make repeated ticks idempotent.
export async function relayTick(
  db: Store,
  nowMs: number = Date.now(),
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  if (!relayEnabled(env)) return 0;
  const tenant = db.tenant;
  const { rows } = await db.pool.query<{ room: string }>(
    `SELECT DISTINCT room FROM room_relay
     WHERE tenant=$1 AND phase NOT IN ('passed','not_reproduced','limit_reached','stopped')
     ORDER BY room LIMIT 50`,
    [tenant],
  );
  let handled = 0;
  for (const item of rows) {
    const tx = await db.pool.connect();
    try {
      await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      const {
        rows: [pre],
      } = await tx.query<{ chat_id: string | null }>(
        "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
        [tenant, item.room],
      );
      if (pre) {
        await tx.query(
          "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
          [tenant, pre.chat_id ?? "web:" + item.room],
        );
        const locked = await tx.query(
          `SELECT 1 FROM room WHERE tenant=$1 AND id=$2
             AND (($3::text IS NOT NULL AND chat_id=$3)
               OR ($3::text IS NULL AND origin='web' AND chat_id IS NULL))
           FOR UPDATE`,
          [tenant, item.room, pre.chat_id],
        );
        if (locked.rowCount)
          handled += await sweepRelayTx(tx, tenant, item.room, nowMs);
      }
      await tx.query("COMMIT");
    } catch (error) {
      await tx.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      tx.release();
    }
  }
  return handled;
}

export function roomTasksSweeper(
  db: Store,
  env: Record<string, string | undefined> = process.env,
) {
  const tenant = db.tenant;
  let leader: PoolClient | undefined,
    stopped = false,
    running: Promise<void> | undefined;
  function lose() {
    const session = leader;
    leader = undefined;
    if (session) session.release(true);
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
      if (!row?.held || leader !== session) throw new Error("lost");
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
          ["room-tasks:" + tenant],
        ),
        2000,
      );
      if (!row?.elected || stopped || leader) {
        session.release(true);
        return;
      }
    } catch (error) {
      session.release(true);
      throw error;
    }
    leader = session;
  }
  // One room at a time (batch of 50): room advisory lock -> room FOR UPDATE ->
  // sweepDispatchTx. Each room has its own short transaction on the pool so a
  // slow room never holds a lock across the whole pass.
  async function sweep(nowMs: number) {
    await elect();
    const session = leader;
    if (!session) return;
    await alive(session);
    const { rows } = await session.query<{ room: string }>(
      `SELECT DISTINCT room FROM room_task_lease
       WHERE tenant=$1 AND state='active' ORDER BY room LIMIT 50`,
      [tenant],
    );
    for (const item of rows) {
      if (leader !== session) return;
      await alive(session);
      const tx = await db.pool.connect();
      try {
        await tx.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const {
          rows: [pre],
        } = await tx.query<{ chat_id: string | null }>(
          "SELECT chat_id FROM room WHERE tenant=$1 AND id=$2",
          [tenant, item.room],
        );
        if (pre) {
          await tx.query(
            "SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))",
            [tenant, pre.chat_id ?? "web:" + item.room],
          );
          const locked = await tx.query(
            `SELECT 1 FROM room WHERE tenant=$1 AND id=$2
               AND (($3::text IS NOT NULL AND chat_id=$3)
                 OR ($3::text IS NULL AND origin='web' AND chat_id IS NULL))
             FOR UPDATE`,
            [tenant, item.room, pre.chat_id],
          );
          if (locked.rowCount)
            await sweepDispatchTx(tx, tenant, item.room, nowMs);
        }
        await tx.query("COMMIT");
      } catch (error) {
        await tx.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        tx.release();
      }
    }
    // D01 (#163): the relay consumer runs only while the shared relay switch
    // is on; it never shares the lease sweep transaction and never touches
    // room_task_lease.
    if (relayEnabled(env)) await relayTick(db, nowMs, env);
  }
  function tick(nowMs: number = Date.now()) {
    return (running ??= sweep(nowMs).finally(() => {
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

export function startRoomTasks(
  db: Store,
  env: Record<string, string | undefined> = process.env,
) {
  if (!roomTasksEnabled(env)) return async () => {};
  const sweeper = roomTasksSweeper(db, env);
  const run = () =>
    void sweeper
      .tick()
      .catch(() => console.warn("room task sweeper unavailable"));
  run();
  const loop = setInterval(run, 2000);
  const heartbeat = setInterval(
    () => void sweeper.heartbeat().catch(() => {}),
    2000,
  );
  return async () => {
    clearInterval(loop);
    clearInterval(heartbeat);
    await sweeper.stop();
  };
}
