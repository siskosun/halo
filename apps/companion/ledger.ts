import { readFileSync } from "node:fs";
import { z } from "zod";
import { key } from "../../packages/contracts/actions.ts";
import {
  cooldown,
  indexReceipts,
  expireReceipts,
  eventSchema,
  fresh,
  historyLimit,
  type State,
} from "./policy.ts";
import { replaceJSON, storage } from "./storage.ts";

type ClientState = State & {
  banned?: Record<string, { reason: string; at: number }>;
  gaps?: Record<string, number>;
  bansOverflow?: boolean;
  plateauOverflow?: boolean;
};
const timestamp = z.number().int().nonnegative();
// transact() generates both identifiers with the same SHA-256 hex encoder.
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const receipt = z.object({
  hash: digest,
  // The persisted operation set is independent of today's grant.
  action: z.enum([
    ...eventSchema.shape.operation.unwrap().options,
    "record_check",
    "acknowledge",
  ]),
  state: key,
  id: z.string().optional(),
  message: z.string().optional(),
  applied: z.boolean().optional(),
  at: timestamp.optional(),
});
const object = z.looseObject({});
const ttl = 30 * 86400000;

export function prune(state: ClientState, now = Date.now()) {
  // Only diagnostics and expired observations can be dropped freely.
  const local = Object.keys(state.local);
  for (const id of local.slice(0, Math.max(0, local.length - historyLimit)))
    delete state.local[id];
  if (state.softGaps) {
    const active = Object.entries(state.softGaps)
      .filter(([, until]) => until > now)
      .sort((a, b) => a[1] - b[1]);
    state.softGaps = Object.fromEntries(active.slice(-historyLimit));
  }
  // An oversized legacy ledger may already have more active stops than
  // fit. Fail closed for untracked claims/queries instead of lifting them.
  if (state.banned && Object.keys(state.banned).length > historyLimit) {
    const hard = Object.entries(state.banned).filter(
      ([, v]) => !["partial", "soft_gap"].includes(v.reason),
    );
    if (hard.length > historyLimit) state.bansOverflow = true;
    state.banned = Object.fromEntries(hard.slice(-historyLimit));
  }
  if (state.gaps && Object.keys(state.gaps).length > historyLimit) {
    const counters = Object.entries(state.gaps)
      .reverse()
      .sort((a, b) => b[1] - a[1]);
    if (counters[historyLimit][1] >= 2) state.plateauOverflow = true;
    state.gaps = Object.fromEntries(counters.slice(0, historyLimit));
  }
  const { active, expired } = indexReceipts(state);
  expireReceipts(state, now);
  // Old versions protected every unknown, even beyond capacity. Keep
  // the latest ones and fence the lost slots until their own deadlines.
  const oldest = (a: string, b: string) =>
    state.receipts[a].at! - state.receipts[b].at!;
  if (active.size > historyLimit) {
    for (const id of [...active]
      .sort(oldest)
      .slice(0, active.size - historyLimit)) {
      state.overflowUntil = Math.max(
        state.overflowUntil ?? 0,
        state.receipts[id].at! + cooldown,
      );
      state.verifyFirst = true;
      active.delete(id);
      delete state.receipts[id];
    }
  }
  const settled = Object.keys(state.receipts)
    .filter((id) => {
      const r = state.receipts[id];
      if (r.at === undefined || r.at > now) r.at = now;
      return !active.has(id);
    })
    .sort(oldest);
  const excess = settled.length + active.size - historyLimit;
  settled.forEach((id, i) => {
    if (i < excess || state.receipts[id].at! <= now - ttl) {
      if (expired.delete(id)) state.verifyFirst = true;
      delete state.receipts[id];
    }
  });
  const seen = new Map<string, number>();
  for (const id of state.done) {
    const at =
      state.doneAt && Object.hasOwn(state.doneAt, id) ? state.doneAt[id] : now;
    if (at > now - ttl) seen.set(id, at);
  }
  const recent = [...seen].sort((a, b) => a[1] - b[1]).slice(-historyLimit);
  state.done = recent.map(([id]) => id);
  state.doneAt = Object.fromEntries(recent);
}

export function loadLedger(file: string) {
  const text = storage(() => {
    try {
      return readFileSync(file, "utf8");
    } catch (err: any) {
      if (err.code !== "ENOENT") throw err;
    }
  });
  const state: ClientState = fresh();
  const save = () => {
    prune(state);
    replaceJSON(file, state);
  };
  if (text === undefined) return { state, save };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const raw = object.safeParse(parsed).data ?? {};
  let repaired = false;
  function map<T>(
    input: unknown,
    schema: z.ZodType<T>,
    idSchema: z.ZodType<string> = key,
  ): Record<string, T> {
    const result: Record<string, T> = Object.create(null);
    const rows = object.safeParse(input);
    if (!rows.success) {
      repaired = true;
      return result;
    }
    for (const [id, item] of Object.entries(rows.data)) {
      const value = schema.safeParse(item);
      if (idSchema.safeParse(id).data === id && value.success)
        result[id] = value.data;
      else repaired = true;
    }
    return result;
  }
  state.receipts = map(raw.receipts, receipt, digest);
  // After loss, probe even on subsequent events and restarts. A status
  // lookup needs only the deterministic slot, never the original payload.
  if (repaired || raw.verifyFirst === true) state.verifyFirst = true;
  if (timestamp.safeParse(raw.overflowUntil).success) {
    state.overflowUntil = Math.min(
      raw.overflowUntil as number,
      Date.now() + cooldown,
    );
    state.verifyFirst = true;
  }
  for (const field of ["reconcileNext", "automaticNext"] as const) {
    const cursor = digest.safeParse(raw[field]);
    if (cursor.success) state[field] = cursor.data;
  }
  state.local = map(raw.local, z.string());
  if (!Array.isArray(raw.done)) repaired = true;
  else
    for (const id of raw.done) {
      const found = key.safeParse(id);
      if (found.success) state.done.push(found.data);
      else repaired = true;
    }
  if (raw.doneAt !== undefined) state.doneAt = map(raw.doneAt, timestamp);
  if (raw.bansOverflow === true) state.bansOverflow = true;
  if (raw.plateauOverflow === true) state.plateauOverflow = true;
  if (raw.banned !== undefined)
    state.banned = map(raw.banned, z.object({ reason: key, at: timestamp }));
  if (raw.gaps !== undefined) state.gaps = map(raw.gaps, timestamp);
  if (raw.softGaps !== undefined) state.softGaps = map(raw.softGaps, timestamp);
  prune(state);
  if (repaired || JSON.stringify(state) !== JSON.stringify(parsed))
    replaceJSON(file, state);
  if (repaired)
    console.error(JSON.stringify({ event: "companion_state_repaired" }));
  return { state, save };
}
