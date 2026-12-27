import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { join } from "node:path";
import { canonical, hash, type Obj } from "../../packages/domain/model.ts";
import { key } from "../../packages/contracts/actions.ts";
import {
  replaceJSON,
  secureDirectory,
  storage,
  StateError,
} from "./storage.ts";
import { historyLimit } from "./policy.ts";

type Endpoint = {
  base: URL;
  token: string;
  call: (op: string, body?: Obj) => Promise<any>;
};
type RecordFile = { file: string; record: Obj };
type Result =
  { id: string; fresh: boolean } | { pending: string } | { invalid: string };

function draftRequest(payload: Obj) {
  return hash("capture|" + canonical(payload));
}

// Caller holds the directory-wide SQLite lock across all reads, sends and
// cleanup. Old records with no phase were queued before claims existed.
export function openDrafts(
  root: string,
  task: string,
  unsafe: (p: Obj) => boolean,
) {
  const dir = join(root, "draft-outbox");
  const history = join(root, "draft-receipts.json");
  secureDirectory(root, [history]);
  secureDirectory(dir, []);
  const files = storage(() => readdirSync(dir))
    .filter((n) => n.endsWith(".json"))
    .map((n) => join(dir, n));
  secureDirectory(dir, files);

  const receipts = storage(
    () =>
      new Map(
        existsSync(history)
          ? z
              .array(z.tuple([z.string().regex(/^[a-f0-9]{64}$/), key]))
              .max(historyLimit)
              .parse(JSON.parse(readFileSync(history, "utf8")))
          : [],
      ),
  );
  const groups = new Map<string, RecordFile[]>();
  let unreadable = 0;
  for (const file of files) {
    const raw = storage(() => readFileSync(file, "utf8"));
    let record: Obj;
    try {
      record = JSON.parse(raw);
    } catch {
      unreadable++;
      continue;
    }
    if (record?.payload?.task !== task) continue;
    const request = record.request;
    if (!key.safeParse(request).success) {
      unreadable++;
      continue;
    }
    const group = groups.get(request) ?? [];
    group.push({ file, record });
    groups.set(request, group);
  }

  function enqueue(payload: Obj) {
    const request = draftRequest(payload);
    const id = "outbox-" + request.slice(0, 16);
    if (!groups.has(request)) {
      const file = join(dir, "outbox-" + request + ".json");
      if (existsSync(file)) throw new StateError("storage");
      const record = { id, request, at: Date.now(), payload };
      replaceJSON(file, record);
      groups.set(request, [{ file, record }]);
    }
    return { request, id };
  }

  let uncleaned = 0;
  function cleanup(group: RecordFile[]) {
    // Remove the terminal marker last so even an interrupted cleanup cannot
    // leave an old queued duplicate as the only surviving copy.
    for (const { file } of group.toReversed()) {
      try {
        unlinkSync(file);
      } catch (e: any) {
        if (e.code === "ENOENT") continue;
        uncleaned++;
        break;
      }
    }
  }

  async function deliver(
    request: string,
    ep: Endpoint,
    abilities: string[],
  ): Promise<Result> {
    const group = groups.get(request)!;
    const priority = (r: Obj) =>
      r.phase === "sent" || r.phase === "rejected"
        ? 3
        : r.phase === "retry"
          ? 1
          : r.phase
            ? 2
            : 0;
    group.sort((a, b) => priority(b.record) - priority(a.record));
    const { file, record } = group[0];
    const { payload, phase } = record;
    const owner = hash(ep.base.origin + "|" + ep.token);
    const cacheKey = hash(owner + "|" + request + "|" + canonical(payload));
    function reject(reason: string): Result {
      replaceJSON(file, {
        request,
        payload: { task },
        phase: "rejected",
        reason,
      });
      cleanup(group);
      return { invalid: reason };
    }
    function confirm(id: string, fresh: boolean): Result {
      if (fresh) {
        receipts.set(cacheKey, id);
        if (receipts.size > historyLimit)
          receipts.delete(receipts.keys().next().value!);
        replaceJSON(history, [...receipts]);
      }
      replaceJSON(file, {
        request,
        payload: { task },
        phase: "sent",
        owner,
        id,
      });
      cleanup(group);
      return { id, fresh };
    }
    if (phase === "sent" || phase === "rejected") {
      cleanup(group);
      if (phase === "rejected") return { invalid: "already_rejected" };
      return record.owner === owner
        ? { id: record.id, fresh: false }
        : { invalid: "other_identity" };
    }
    if (
      group.some(
        (g) =>
          canonical(g.record.payload) !== canonical(payload) ||
          (g.record.phase && g.record.owner !== record.owner),
      )
    )
      return { pending: "conflict" };
    if (
      phase &&
      (!["inflight", "retry"].includes(phase) || record.owner !== owner)
    )
      return { pending: "check_identity" };
    if (phase && (unsafe(payload) || request !== draftRequest(payload)))
      return { pending: "conflict" };
    if (unsafe(payload)) return reject("unsafe");
    if (request !== draftRequest(payload)) return reject("request_mismatch");
    const cached = receipts.get(cacheKey);
    if (cached) return confirm(cached, false);
    if (phase === "inflight") {
      if (!abilities.includes("request_status"))
        return { pending: "check_access" };
      try {
        const result = await ep.call("request_status", {
          action: "capture_draft",
          requestId: request,
        });
        if (
          ["draft", "accepted"].includes(result?.state) &&
          (!result.action || result.action === "capture_draft") &&
          key.safeParse(result.id).success
        )
          return confirm(result.id, true);
      } catch (e: any) {
        if (e instanceof StateError) throw e;
        if ([401, 403].includes(e.status)) return { pending: "check_access" };
      }
      return { pending: "check_receipt" };
    }

    replaceJSON(file, { ...record, phase: "inflight", owner });
    let result;
    try {
      result = await ep.call("capture_draft", { ...payload, request });
    } catch (e: any) {
      if (e.status === 400 || e.status === 422)
        return reject("http_" + e.status);
      if ([401, 403, 429].includes(e.status)) {
        // A refused attempt can be retried, but only by its original owner.
        replaceJSON(file, { ...record, phase: "retry", owner });
        return { pending: e.status === 429 ? "retry" : "no_access" };
      }
      return { pending: "check_receipt" };
    }
    if (
      !key.safeParse(result?.id).success ||
      (result.state && result.state !== "draft")
    )
      return { pending: "check_receipt" };
    return confirm(result.id, true);
  }

  async function flush(ep: Endpoint, abilities: string[]) {
    const ids: string[] = [],
      invalid: string[] = [],
      pending: string[] = [];
    for (const request of groups.keys()) {
      const result = await deliver(request, ep, abilities);
      if ("pending" in result) pending.push(result.pending);
      else if ("invalid" in result) {
        if (
          result.invalid !== "already_rejected" &&
          result.invalid !== "other_identity"
        )
          invalid.push(result.invalid);
      } else if (result.fresh) ids.push(result.id);
    }
    return {
      flushed: ids.length,
      remaining: pending.length + unreadable,
      ids,
      uncleaned,
      invalid,
      pending,
      unreadable,
    };
  }
  return { enqueue, deliver, flush };
}
