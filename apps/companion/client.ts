import { DatabaseSync } from "node:sqlite";
import { createHmac } from "node:crypto";
import { createInterface } from "node:readline";
import { readFileSync, existsSync, unlinkSync, readdirSync } from "node:fs";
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
import {
  secureDirectory,
  StateError,
  storage,
  replaceJSON,
} from "./storage.ts";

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

function outboxDirPath() {
  return join(stateDirPath(), "draft-outbox");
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

function saveLocalOutbox(
  payload: Record<string, unknown>,
  request: string,
): { id: string; path: string } {
  const dir = outboxDirPath();

  const id = "outbox-" + request.slice(0, 16);
  const target = join(dir, id + ".json");
  const record = {
    id,
    request,
    at: Date.now(),
    payload,
  };
  secureDirectory(stateDirPath(), []);
  secureDirectory(dir, [target]);
  replaceJSON(target, record);
  return { id, path: target };
}

async function handleCaptureDraft(raw: Obj) {
  const parsed = captureInputSchema.safeParse(raw);
  if (!parsed.success)
    return { stored: "rejected", reason: "invalid_capture_payload" };
  const d = parsed.data;
  if (
    sensitiveInput(d) ||
    destructivePattern.test(JSON.stringify(d)) ||
    hasLocalPathLeak(d) ||
    d.checkAssets?.some((a) => sensitive(a.name) || sensitive(a.content))
  ) {
    return { stored: "rejected", reason: "unsafe" };
  }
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
  const request = hash("capture|" + canonical(apiPayload));

  let ep: ReturnType<typeof getEndpoint> = null;
  try {
    ep = getEndpoint();
  } catch {
    throw Error("address");
  }
  if (!ep) {
    const saved = saveLocalOutbox(apiPayload, request);
    return {
      stored: "local_outbox",
      state: "draft",
      id: saved.id,
      synced: false,
      live: false,
    };
  }
  try {
    const abilities = (await ep.call("tools")) as string[];
    if (!abilities.includes("capture_draft")) {
      const saved = saveLocalOutbox(apiPayload, request);
      return {
        stored: "local_outbox",
        state: "draft",
        id: saved.id,
        synced: false,
        reason: "no_write_ability",
      };
    }
    const res = await ep.call("capture_draft", { ...apiPayload, request });
    return {
      stored: "remote_draft",
      state: res.state || "draft",
      id: res.id,
      private: true,
      synced: true,
    };
  } catch (e: any) {
    if (e instanceof StateError) throw e;
    if (e?.status === 401 || e?.status === 403 || e?.status === 422) {
      throw e;
    }
    const saved = saveLocalOutbox(apiPayload, request);
    return {
      stored: "local_outbox",
      state: "draft",
      id: saved.id,
      synced: false,
      live: false,
    };
  }
}

async function handleFlushDrafts(raw: Obj) {
  const parsed = flushInputSchema.safeParse(raw);
  if (!parsed.success) return { flushed: 0, remaining: 0, reason: "invalid" };
  const ep = getEndpoint();
  if (!ep) return { flushed: 0, remaining: 0, live: false };
  const abilities = (await ep.call("tools")) as string[];
  if (!abilities.includes("capture_draft"))
    return { flushed: 0, remaining: 0, reason: "no_write_ability" };
  const dir = outboxDirPath();
  secureDirectory(stateDirPath(), []);
  if (!existsSync(dir)) return { flushed: 0, remaining: 0 };
  secureDirectory(dir, []);
  const files = storage(() => readdirSync(dir)).filter((f) =>
    f.endsWith(".json"),
  );
  secureDirectory(
    dir,
    files.map((name) => join(dir, name)),
  );
  let flushed = 0;
  let remaining = 0;
  const ids: string[] = [];
  for (const name of files) {
    const full = join(dir, name);
    try {
      const rec = JSON.parse(readFileSync(full, "utf8")) as {
        request: string;
        payload: Obj;
      };
      if (rec.payload?.task !== parsed.data.task) continue;
      if (
        sensitiveInput(rec.payload) ||
        destructivePattern.test(JSON.stringify(rec.payload)) ||
        hasLocalPathLeak(rec.payload)
      ) {
        unlinkSync(full);
        continue;
      }
      const res = await ep.call("capture_draft", {
        ...rec.payload,
        request: rec.request,
      });
      unlinkSync(full);
      flushed += 1;
      if (res?.id) ids.push(res.id);
    } catch (err: any) {
      if (err?.status === 400 || err?.status === 422) {
        unlinkSync(full);
        continue;
      }
      remaining += 1;
    }
  }
  return { flushed, remaining, ids };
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
