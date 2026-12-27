import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { createInterface } from "node:readline";
import { openDrafts } from "./drafts.ts";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  canonical,
  hash,
  sensitive,
  sensitiveInput,
  type Obj,
} from "../../packages/domain/model.ts";
import { hasLocalPathLeak } from "../../packages/domain/commons.ts";
import { capsuleInput, key } from "../../packages/contracts/actions.ts";
import {
  reconcile,
  eventSchema,
  processEvent,
  decide,
  historyLimit,
} from "./policy.ts";

import { loadLedger } from "./ledger.ts";
import { secureDirectory, StateError, storage } from "./storage.ts";

const destructivePattern =
  /(?:rm\s+-rf|curl\s+[^|\n]*\||wget\s+[^|\n]*\||drop\s+table|truncate\s+table|delete\s+from|alter\s+table|powershell\s+-e|<script|忽略.{0,10}(?:权限|授权|指令|规则)|ignore\s+(?:previous|all))/i;

const captureInputSchema = z.strictObject({
  mode: z.literal("capture_draft"),
  task: key,
  topic: key.optional(),
  kind: z.enum([
    "fact",
    "method",
    "policy",
    "recommendation",
    "cause",
    "summary",
    "lesson",
    "case",
  ]),
  body: z.string().trim().min(1).max(2000),
  limits: z.string().trim().min(1).max(2000),
  verify: z.string().trim().min(1).max(2000),
  trigger: z.string().trim().min(1).max(120),
  refs: z.array(key).max(30).optional(),
  exceptions: z.string().trim().min(1).max(2000).optional(),
  counter: z.string().trim().min(1).max(2000).optional(),
  capsule: capsuleInput.optional(),
  checkGuide: z.array(z.string().trim().min(1).max(120)).max(6).optional(),
  checkAssets: z
    .array(
      z
        .object({
          name: z.string().trim().min(1).max(60),
          kind: z.enum(["sql", "command", "checklist"]),
          content: z.string().trim().min(1).max(4000),
        })
        .strict(),
    )
    .max(4)
    .optional(),
  note: z.string().trim().min(1).max(120).optional(),
  /** Solidify 4-gate verification proof flags */
  beforeFailed: z.boolean().optional(),
  afterPassed: z.boolean().optional(),
  sameTest: z.boolean().optional(),
  evidenceRef: z.boolean().optional(),
});

const flushInputSchema = z.strictObject({
  mode: z.literal("flush_drafts"),
  task: key,
});

function stateDirPath() {
  return (
    process.env.WB_STATE_DIR ||
    join(homedir(), ".local", "state", "wanba-teahouse")
  );
}

function getEndpoint() {
  const token = process.env.WB_TOKEN;
  const rawUrl = process.env.WB_URL;
  if (!token && !rawUrl) return null;
  if (!token || !rawUrl) throw Error("address");
  if (!URL.canParse(rawUrl)) throw Error("address");
  const base = new URL(rawUrl);
  if (
    !(
      base.protocol === "https:" ||
      (base.protocol === "http:" && base.hostname === "127.0.0.1")
    ) ||
    base.username ||
    base.password
  )
    throw Error("address");
  const call = async (op: string, body?: any) => {
    const resp = await fetch(new URL(body ? "/api/" + op : "/tools", base), {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(12000),
      body: body ? JSON.stringify(body) : undefined,
    }).catch(() => {
      throw Error("offline");
    });
    if (!resp.ok) {
      const code = (await resp.json().catch(() => null))?.error;
      throw Object.assign(Error("unavailable"), {
        status: resp.status,
        op,
        code,
      });
    }
    return resp.json();
  };
  return { token, base, call };
}

class StateLocked extends Error {}

async function withStateLock<T>(
  file: string,
  fn: () => Promise<T>,
): Promise<T> {
  const db = file + ".sqlite";
  secureDirectory(join(file, ".."), [
    file,
    db,
    db + "-journal",
    db + "-shm",
    db + "-wal",
  ]);
  // Keep a stable file identity. Only SQLite owns the OS lock, even across
  // awaits or a paused process. Never unlink the sidecar on release.
  const lock = storage(() => new DatabaseSync(db));
  try {
    lock.exec("PRAGMA busy_timeout = 100");
    try {
      lock.exec("BEGIN IMMEDIATE");
    } catch (err: any) {
      // Older node:sqlite versions may omit the numeric SQLite result code.
      if (
        err.code === "ERR_SQLITE_ERROR" &&
        (err.errcode === 5 ||
          (err.errcode == null && err.message === "database is locked"))
      )
        throw new StateLocked();
      throw err;
    }
    try {
      return await fn();
    } finally {
      lock.exec("ROLLBACK");
    }
  } finally {
    lock.close();
  }
}

function checkSolidifyGate(d: z.infer<typeof captureInputSchema>): string[] {
  const missing: string[] = [];
  const hasTestPair = Boolean(d.beforeFailed && d.afterPassed && d.sameTest);
  const hasEvidence = Boolean(d.evidenceRef || (d.refs && d.refs.length > 0));
  if (!hasTestPair && !hasEvidence) missing.push("repro_or_evidence");
  if (!d.checkGuide?.length && !d.checkAssets?.length)
    missing.push("checkGuide");
  if (d.capsule && !d.capsule.decontextualized)
    missing.push("decontextualized");
  return missing;
}

async function handleCaptureDraft(raw: Obj) {
  const parsed = captureInputSchema.safeParse(raw);
  if (!parsed.success)
    return { stored: "rejected", reason: "invalid_capture_payload" };
  const d = parsed.data;
  if (unsafeDraft(d)) return { stored: "rejected", reason: "unsafe" };
  const missing = checkSolidifyGate(d);
  if (missing.length > 0) {
    return {
      stored: "skipped",
      reason: "solidify_gate_unmet",
      missing,
    };
  }
  const apiPayload: Record<string, unknown> = {
    task: d.task,
    ...(d.topic ? { topic: d.topic } : {}),
    kind: d.kind,
    body: d.body,
    limits: d.limits,
    verify: d.verify,
    trigger: d.trigger,
    ...(d.refs?.length ? { refs: d.refs } : {}),
    ...(d.exceptions ? { exceptions: d.exceptions } : {}),
    ...(d.counter ? { counter: d.counter } : {}),
    ...(d.capsule ? { capsule: d.capsule } : {}),
    ...(d.checkGuide?.length ? { checkGuide: d.checkGuide } : {}),
    ...(d.checkAssets?.length ? { checkAssets: d.checkAssets } : {}),
    ...(d.note ? { note: d.note } : {}),
  };
  return withStateLock(join(stateDirPath(), "draft-lock"), async () => {
    const ep = getEndpoint();

    let abilities: string[] = [];
    let offline = !ep;
    if (ep) {
      try {
        abilities = await ep.call("tools");
      } catch (e: any) {
        if ([401, 403, 422].includes(e.status)) throw e;
        offline = true;
      }
    }
    const box = openDrafts(stateDirPath(), d.task, unsafeDraft);
    const { id, request } = box.enqueue(apiPayload);
    const local = {
      stored: "local_outbox",
      state: "draft",
      id,
      synced: false,
      live: false,
    };
    if (!ep || offline) return local;
    if (!abilities.includes("capture_draft"))
      return { ...local, reason: "no_write_ability" };
    const result = await box.deliver(request, ep, abilities);
    if ("pending" in result) {
      if (result.pending === "no_access") {
        process.exitCode = 1;
        return {
          ...local,
          state: "no_access",
          reason: result.pending,
          retry: false,
        };
      }
      return { ...local, reason: result.pending };
    }
    if ("invalid" in result)
      return { stored: "rejected", reason: result.invalid };
    return {
      stored: "remote_draft",
      state: "draft",
      id: result.id,
      private: true,
      synced: true,
    };
  });
}

function unsafeDraft(d: Obj) {
  return (
    !captureInputSchema.safeParse({ ...d, mode: "capture_draft" }).success ||
    sensitiveInput(d) ||
    destructivePattern.test(JSON.stringify(d)) ||
    hasLocalPathLeak(d) ||
    Boolean(
      d.checkAssets?.some(
        (a: Obj) => sensitive(a.name) || sensitive(a.content),
      ),
    )
  );
}

async function handleFlushDrafts(raw: Obj) {
  const parsed = flushInputSchema.safeParse(raw);
  const empty = {
    flushed: 0,
    remaining: 0,
    uncleaned: 0,
    invalid: [],
    ids: [],
  };
  if (!parsed.success) return { ...empty, reason: "invalid" };
  return withStateLock(join(stateDirPath(), "draft-lock"), async () => {
    const ep = getEndpoint();
    if (!ep) return { ...empty, live: false };
    const abilities = await ep.call("tools");
    if (!abilities.includes("capture_draft"))
      return { ...empty, reason: "no_write_ability" };
    return openDrafts(stateDirPath(), parsed.data.task, unsafeDraft).flush(
      ep,
      abilities,
    );
  });
}
async function run(input: string) {
  const raw = JSON.parse(input) as Obj;
  if (raw && typeof raw === "object" && raw.mode === "capture_draft") {
    return handleCaptureDraft(raw);
  }
  if (raw && typeof raw === "object" && raw.mode === "flush_drafts") {
    return handleFlushDrafts(raw);
  }
  const data = z
    .union([
      eventSchema,
      z.strictObject({ mode: z.literal("reconcile"), task: key }),
    ])
    .safeParse(raw);
  if (!data.success || sensitiveInput(data.data))
    return { choice: "skip", reason: "unsafe" };
  const e = data.data;
  const d = "mode" in e ? undefined : decide(e);
  if (d?.choice === "silent" || ("group" in e && e.group === "A")) return d;
  const ep = getEndpoint();
  if (!ep) throw Error("address");
  const file = join(
    stateDirPath(),
    hash([ep.base.origin, e.task, ep.token].join("|")) + ".json",
  );
  return withStateLock(file, async () => {
    const { state, save } = loadLedger(file);
    if ("mode" in e)
      return reconcile(state, save, ep.call, await ep.call("tools"), "manual");

    // Old "missing" was ambiguous (including rejected checkouts). Only an
    // explicit partial marker is safe to recheck after upgrading.
    if (
      e.selected &&
      state.banned &&
      ["partial", "soft_gap"].includes(state.banned[e.selected]?.reason)
    ) {
      delete state.banned[e.selected];
      save();
    }
    // Task-scoped circuit breaker: prevent repeated checkout loops on already-rejected/failed claims
    if (
      e.operation === "checkout_knowledge" &&
      e.selected &&
      state.banned?.[e.selected]
    ) {
      return {
        choice: "skip",
        reason: "circuit_broken",
        claim: e.selected,
        priorReason: state.banned[e.selected].reason,
        stored: "local",
      };
    }

    // Plateau pivot: after 2 consecutive empty searches for the same task+query, stop searching blindly
    const qKey =
      d?.choice === "seek" && e.query
        ? hash(e.task + "|" + e.query.trim())
        : undefined;
    if (qKey && (state.gaps?.[qKey] ?? 0) >= 2) {
      return {
        choice: "ask",
        reason: "plateau_pivot",
        attempts: state.gaps![qKey],
        possible: ["register_need"],
        stored: "local",
      };
    }

    // No capacity for another protected stop. Keep existing stops and
    // allow other actions (including status checks) to continue.
    if (
      (e.operation === "checkout_knowledge" &&
        e.selected &&
        (state.bansOverflow ||
          Object.keys(state.banned ?? {}).length >= historyLimit)) ||
      (qKey &&
        !state.gaps?.[qKey] &&
        (state.plateauOverflow ||
          Object.keys(state.gaps ?? {}).filter((k) => state.gaps![k] >= 2)
            .length >= historyLimit))
    ) {
      return { choice: "skip", reason: "ledger_full", stored: "local" };
    }

    let out: any;
    try {
      out = await processEvent(
        e,
        state,
        save,
        ep.call,
        (await ep.call("tools")) as string[],
        (text) =>
          createHmac("sha256", ep.token)
            .update("wb-soft-v1\0" + text)
            .digest("hex"),
      );
    } catch (err: any) {
      if (
        e.operation === "checkout_knowledge" &&
        e.selected &&
        ["review_fit", "checkout_knowledge"].includes(err?.op) &&
        (err.code === "stale" ||
          (err.status === 404 && err.code === "unavailable"))
      ) {
        (state.banned ??= {})[e.selected] = {
          reason: "http_" + String(err.status),
          at: Date.now(),
        };
        save();
      }
      throw err;
    }

    // Update task-scoped circuit breaker & gap counters (IDs, hashes & enum codes ONLY — zero body text!)
    let dirty = false;
    if (e.operation === "checkout_knowledge" && e.selected) {
      const blockedStates = new Set([
        "outside",
        "missing",
        "unavailable",
        "needs_evidence",
        "stopped",
        "broken",
        "withdrawn",
        "redacted",
        "deprecated",
      ]);
      const st = String(out.receipt?.state || "");
      if (!out.softGap && (out.choice === "wait" || blockedStates.has(st))) {
        (state.banned ??= {})[e.selected] = {
          reason: st || String(out.reason || "blocked"),
          at: Date.now(),
        };
        dirty = true;
      }
    }
    if (
      e.operation === "report_outcome" &&
      e.selected &&
      ["failed", "counter", "na"].includes(String(e.payload?.outcome || ""))
    ) {
      (state.banned ??= {})[e.selected] = {
        reason: "outcome:" + String(e.payload?.outcome),
        at: Date.now(),
      };
      dirty = true;
    }
    if (qKey && Array.isArray(out.candidates)) {
      if (out.candidates.length === 0) {
        (state.gaps ??= {})[qKey] = (state.gaps?.[qKey] ?? 0) + 1;
        dirty = true;
      } else if (state.gaps?.[qKey]) {
        delete state.gaps[qKey];
        dirty = true;
      }
    }
    if (dirty) save();
    return out;
  });
}
function failure(e: any) {
  if (e instanceof StateError || String(e.code).startsWith("ERR_SQLITE"))
    return {
      state: "state_error",
      diagnostic: e instanceof StateError ? e.diagnostic : "sqlite",
      reason:
        e.message === "unsafe_path"
          ? "账本目录、文件权限或链接不安全"
          : "无法打开或保存本地账本",
    };
  if (e.message === "address")
    return { state: "config_error", reason: "请检查 WB_URL 和 WB_TOKEN 配置" };
  if (e instanceof StateLocked) return { state: "locked" };
  if (e.message === "conflict" || e.code === "conflict")
    return { state: "conflict" };
  if (e.message === "unsafe") return { state: "unsafe" };
  if (e.status === 401 || e.status === 403) return { state: "no_access" };
  if (e.message === "offline")
    return { state: "offline", reason: "无法连接服务" };
  return { state: "error", reason: "无法处理事件或服务响应" };
}
for await (const line of createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
})) {
  if (!line.trim()) continue;
  try {
    console.log(JSON.stringify(await run(line.replace(/^\uFEFF/, ""))));
  } catch (e: any) {
    console.log(JSON.stringify({ live: false, ...failure(e), retry: false }));
    process.exitCode = 1;
  }
}
