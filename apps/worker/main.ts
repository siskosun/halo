import { requireProductionConfig } from "../../packages/adapters/production-config.ts";
import { brokenClaims } from "./claim-health.ts";
import { sweepSuggestions } from "../../packages/domain/suggestions.ts";
import { mayRelay, muted, vital } from "../../packages/domain/traffic.ts";
import { active, invitation, schedule } from "../../packages/domain/routing.ts";
import { observe, report } from "../../packages/db/telemetry.ts";
const scope = (op: string, b: Record<string, unknown>) => ({
  op,
  b,
  auth: { uid: "service", web: false, client: "worker" },
  key: "",
});
import { canRead } from "../../packages/domain/community.ts";
import {
  commonsSpaceIdsForMember,
  memberCanReviewSpace,
} from "../../packages/domain/commons.ts";
import {
  backlogAlerts,
  reconcile,
  pathAccess,
  notice,
} from "../../packages/domain/knowledge.ts";
import {
  check,
  context,
  id,
  values,
  put,
  get,
  need,
  type Item,
  type Obj,
  type State,
} from "../../packages/domain/model.ts";
import { Store } from "../../packages/db/store.ts";
import {
  env,
  refreshDirectory,
  sourceConnector,
} from "../../packages/adapters/identity.ts";
import { DIRECTORY_REFRESH_MS } from "../../packages/domain/directory-status.ts";
import {
  feishuDirectSender,
  type DirectRelayMeta,
} from "../../packages/adapters/feishu.ts";
import { pathToFileURL } from "node:url";
// 领取即计次，只有确定未发的目录过期才退还本次计数。人工重试沿用原事件标识。
export const MAX_ATTEMPTS = 8;
type AccessReason = "directory_stale" | "recipient_inactive" | "access_denied";
type FailureReason = AccessReason | "relay_error";

function retry(j: Item, reason: FailureReason, now: number) {
  const stage = reason === "relay_error" ? "relay" : "access";
  delete j.lease;
  j.lastError = stage;
  j.state = j.tries >= MAX_ATTEMPTS ? "manual" : "retry";
  j.next =
    now +
    (reason === "directory_stale"
      ? DIRECTORY_REFRESH_MS
      : Math.min(3600000, 5000 * 2 ** j.tries));
  return { stage, reason, attempt: j.tries };
}

// 事务可能重试，提交后再按最终结算结果计数。
function reportFailure(failure: ReturnType<typeof retry>) {
  if (failure.reason !== "directory_stale") observe("delivery_error");
  observe("delivery_" + failure.reason);
  report("delivery_failure", failure);
}

function paused(s: State, j: Item) {
  if (j.kind === "risk" || j.kind === "backlog_alert") return false;
  const product = j.topic
    ? s.topics[j.topic]?.product
    : j.kind === "correction"
      ? s.effects[j.object]?.product
      : s.claims[j.object]?.product;
  return !product || s.policies[product]?.pauseRelay;
}

function localAccess(s: State, j: Item) {
  if (j.kind === "risk" || j.kind === "backlog_alert")
    return s.people[j.owner]?.admin;
  const c = context(
    s,
    { web: true, uid: j.owner, client: "relay" },
    Date.now(),
  );
  c.commonsSpaces = new Set(
    commonsSpaceIdsForMember(s, c.user, { includeArchived: true }),
  );
  if (j.topic) return canRead(s, c, s.topics[j.topic]);
  if (j.kind === "correction") {
    const e = s.effects[j.object];
    return (
      e?.owner === j.owner &&
      pathAccess(s, c, s.claims[s.issues[e.issue]?.claim])
    );
  }
  return pathAccess(s, c, s.claims[j.object]);
}

function accessFailure(s: State, j: Item, db: Store): AccessReason | undefined {
  const lastSync = s.policies.system?.lastSync;
  if (
    db.flags.sourceCheck &&
    !(Number.isFinite(lastSync) && lastSync > Date.now() - 60000)
  )
    return "directory_stale";
  if (!s.people[j.owner]?.active) return "recipient_inactive";
  if (!localAccess(s, j)) return "access_denied";
}

// 只信任本轮本地检查产生的分类，不从中继或来源服务抛出的错误文本推断。
class AccessFailure extends Error {
  constructor(readonly reason: AccessReason) {
    super(reason);
  }
}

class ObsoleteInvite extends Error {}
function obsoleteInvite(s: State, j: Item, at: number) {
  if (j.kind !== "direct_invite") return false;
  const n = s.needs[j.need];
  const h = n && invitation(s, n, j.owner);
  return (
    !n ||
    n.visibility !== "direct" ||
    n.round !== (j.round ?? 1) ||
    n.topic !== j.topic ||
    !active(s, n, at) ||
    !n.targetOwners?.includes(j.owner) ||
    !h?.direct ||
    h.owner !== j.owner ||
    h.round !== n.round ||
    h.state !== "offered" ||
    h.agentProfileId !== j.recipientAgentProfileId
  );
}
function finishInvite(j: Item) {
  delete j.lease;
  j.state = "done";
  j.silent = true;
  j.skipReason = "invitation_inactive";
}
function checkDelivery(s: State, j: Item, db: Store) {
  const current = s.outbox[j.id];
  need(
    current?.lease === j.lease && current.state === "sending",
    "通知租约已变更",
  );
  if (obsoleteInvite(s, current, Date.now())) throw new ObsoleteInvite();
  need(!paused(s, j), "通知投递已暂停");
  const reason = accessFailure(s, j, db);
  if (reason) throw new AccessFailure(reason);
}

export async function tick(
  db: Store,
  send?: (
    recipient: string,
    event: string,
    meta?: DirectRelayMeta,
  ) => Promise<void>,
) {
  const now = Date.now();
  if (!(await db.workDue(now, !!send))) return;
  const started = performance.now();
  const { jobs, blocked, metas, effects, unsettled } = await db
    .tx(
      "reconcile",
      (s) => {
        const metas: Record<string, DirectRelayMeta> = {};
        let unsettled = 0;
        schedule(s, now);
        const full = !!(s as Obj).sweep;
        if (full) sweepSuggestions(s, now);
        const effects = reconcile(s, now, full);
        if (full)
          for (const n of values(s.notices))
            if (!s.outbox[n.id] && n.state === "pending")
              put(s, "outbox", { ...n, tries: 0, next: now });
        if (full)
          for (const x of brokenClaims(s))
            notice(s, x.owner, "broken-" + x.id, "repair", x.id, now);
        for (const { id, owner, event, product } of backlogAlerts(s, now))
          if (!s.outbox[id])
            notice(s, owner, event, "backlog_alert", product, now);
        for (const a of values(s.invites))
          if (!a.answered && !a.escalated && a.at < now - 86400000) {
            a.escalated = true;
            const q = s.topics[a.topic];
            if (q?.state === "open" && !muted(s, q.id, q.owner, now))
              for (const p of values(s.people).filter(
                (p) =>
                  p.active &&
                  memberCanReviewSpace(s, p, q.product) &&
                  (!q.group || p.groups.includes(q.group)),
              ))
                notice(s, p.id, "late-" + q.id, "followup", q.id, now, q.id);
          }
        const jobs: Item[] = [];
        const blocked: ReturnType<typeof retry>[] = [];
        if (!send) return { jobs, blocked, metas, effects, unsettled };
        // 领取后未写结算结果就中断（发送前重启，或外部已收但结算提交失败）的记录，
        // 只有租约过期才回收：外部可能已经收到，不自动重发，转为人工并标明结果待核对。
        for (const j of values(s.outbox))
          if (
            j.state === "sending" &&
            j.next <= now &&
            j.tries >= MAX_ATTEMPTS
          ) {
            delete j.lease;
            j.state = "manual";
            j.reconcile = true;
            unsettled++;
          }
        for (const j of values(s.outbox))
          if (
            j.next <= now &&
            !["manual", "done"].includes(j.state) &&
            obsoleteInvite(s, j, now)
          )
            finishInvite(j);
        for (const j of values(s.outbox)) {
          if (jobs.length + blocked.length >= 20) break;
          if (
            !(j.next <= now && j.tries < MAX_ATTEMPTS) ||
            ["done", "manual"].includes(j.state) ||
            paused(s, j)
          )
            continue;
          // 目录不可核实时不能信任 active，也不能让 mayRelay 消耗接收配额。
          const reason = accessFailure(s, j, db);
          if (reason) {
            if (reason !== "directory_stale") j.tries++;
            blocked.push(retry(j, reason, Date.now()));
            continue;
          }
          if (!mayRelay(s, j, now)) {
            j.state = "done";
            j.silent = true;
            continue;
          }
          jobs.push(j);
          j.lease = id("job");
          j.next = Date.now() + 60000;
          j.state = "sending";
          j.tries++;
          if (j.kind === "direct_invite") {
            const n = j.need ? s.needs[j.need] : undefined;
            const ap = n?.agentProfileId
              ? s.agentProfiles[n.agentProfileId]
              : undefined;
            const person = n?.owner ? s.people[n.owner] : undefined;
            metas[j.id] = {
              kind: j.kind,
              senderName: person
                ? `${person.name}${ap?.nickname ? `（${ap.nickname}）` : ""}`
                : ap?.nickname,
              brief: n?.brief,
              domainMismatch: !!j.domainMismatch,
            };
          } else {
            metas[j.id] = { kind: j.kind };
          }
        }
        return { jobs, blocked, metas, effects, unsettled };
      },
      false,
      false,
      scope("worker", { now, send: !!send }),
    )
    .finally(() => observe("worker_claim_ms", performance.now() - started));
  observe("effects_added", effects);
  for (let i = 0; i < unsettled; i++) observe("delivery_unsettled");
  blocked.forEach(reportFailure);
  if (!jobs.length) return;
  const obsolete = new Set<string>();
  const failures = new Map<string, FailureReason>();
  for (let offset = 0; offset < jobs.length; offset += 5)
    await Promise.all(
      jobs.slice(offset, offset + 5).map(async (j) => {
        let stage = "access";
        try {
          if (db.flags.sourceCheck) {
            const refs = await db.tx(
              "notification_acl",
              (s) => {
                checkDelivery(s, j, db);
                const x =
                  s.claims[
                    j.kind === "correction"
                      ? s.issues[s.effects[j.object]?.issue]?.claim
                      : j.object
                  ];
                const queue = j.topic
                  ? [...(s.topics[j.topic]?.refs || [])]
                  : [...(x?.refs || [])];
                const claims = new Set<string>(x ? [x.id] : []);
                for (const k of claims) {
                  const r = s.claims[k];
                  if (!r) throw Error("依赖丢失");
                  queue.push(...r.refs);
                  for (const link of [...r.parents, ...r.mentions, ...r.rebuts])
                    claims.add(link);
                }
                const ids = new Set<string>(queue);
                for (const k of ids) {
                  const e = get(s, "evidence", k);
                  if (e.origin) ids.add(e.origin);
                }
                return [...ids].map((k) => {
                  const { id, source, revision } = s.evidence[k];
                  return { id, source, revision };
                });
              },
              true,
              false,
              scope("relay", { id: j.id }),
            );
            if (refs.length) {
              const allowed = await db.flags.sourceCheck(
                { uid: j.owner, web: false, external: true, client: "relay" },
                refs,
              );
              need(refs.every((r) => allowed[r.id]));
            }
          }
          // 外部来源核对可能跨过目录有效期，紧急提醒也要在外发前复查。
          await db.tx(
            "notification_acl",
            (s) => {
              checkDelivery(s, j, db);
              if (!vital(j.kind))
                need(!muted(s, j.chain || j.topic, j.sender, Date.now()));
            },
            true,
            false,
            scope("relay", { id: j.id }),
          );
          stage = "relay";
          await send!(j.owner, j.id, metas[j.id]);
        } catch (error) {
          if (error instanceof ObsoleteInvite) {
            obsolete.add(j.id);
            return;
          }
          failures.set(
            j.id,
            stage === "relay"
              ? "relay_error"
              : error instanceof AccessFailure
                ? error.reason
                : "access_denied",
          );
        }
      }),
    );
  const failed = await db.tx(
    "delivery",
    (s) => {
      const failed: ReturnType<typeof retry>[] = [];
      for (const j of jobs) {
        const x = s.outbox[j.id];
        if (!x || x.lease !== j.lease || x.state !== "sending") continue;
        if (obsolete.has(j.id)) {
          finishInvite(x);
          x.tries--;
          delete x.reservedAt;
          continue;
        }
        const reason = failures.get(j.id);
        if (reason) {
          if (reason === "directory_stale") x.tries--;
          failed.push(retry(x, reason, Date.now()));
          continue;
        }
        x.lastError = null;
        delete x.lease;
        x.state = "done";
        x.next = Date.now() + Math.min(3600000, 5000 * 2 ** x.tries);
        if (
          x.kind === "correction" &&
          s.effects[x.object]?.owner === x.owner &&
          s.effects[x.object]?.delivery === "queued"
        )
          s.effects[x.object].delivery = "delivered";
      }
      return failed;
    },
    false,
    false,
    scope("settle", { ids: jobs.map((j) => j.id) }),
  );
  failed.forEach(reportFailure);
}
export function feishu() {
  const endpoint = process.env.WB_FEISHU_RELAY;
  if (!endpoint) {
    if (
      (process.env.WB_FEISHU_NOTIFY || "").trim().toLowerCase() === "direct" &&
      process.env.FEISHU_APP_ID
    )
      return feishuDirectSender(env("WB_PUBLIC_URL"));
    return;
  }
  check(new URL(endpoint).protocol === "https:", "通知地址必须为 HTTPS");
  const auth = env("WB_FEISHU_TOKEN"),
    base = env("WB_PUBLIC_URL");
  return async (recipient: string, event: string, meta?: DirectRelayMeta) => {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + auth,
        "Idempotency-Key": event,
      },
      body: JSON.stringify({
        recipient,
        event,
        kind: meta?.kind,
        text:
          meta?.kind === "direct_invite"
            ? `${meta.senderName || "一位同事"} 向你发起定向求助：${meta.brief || "请登录后查看求助详情"}`
            : "经验社区有新的待办，请登录后查看。",
        url: base + "/#inbox",
      }),
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) throw Error("通知失败");
  };
}
export async function cycles(
  db: Store,
  refresh?: () => Promise<unknown>,
  send?: ReturnType<typeof feishu>,
) {
  let busy = false;
  const cycle = async () => {
    if (busy) return;
    busy = true;
    try {
      if (refresh) {
        try {
          await refreshDirectory(db, refresh);
        } catch {
          observe("directory_error");
          report("cycle_failure", { stage: "directory" });
        }
      }
      await tick(db, send);
    } catch {
      observe("cycle_error");
      report("cycle_failure", { stage: "worker" });
    } finally {
      busy = false;
    }
  };
  await cycle();
  const timer = setInterval(cycle, refresh ? DIRECTORY_REFRESH_MS : 3500);
  timer.unref();
  return () => clearInterval(timer);
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  requireProductionConfig("worker");
  const db = new Store(env("DATABASE_URL"), env("WB_TENANT"));
  await db.migrate();
  const connector = sourceConnector(db);
  if (connector.externalAcl) db.flags.sourceCheck = connector.check;
  const cancel = await cycles(db, connector.pull, feishu());
  const keep = setInterval(() => {}, 60000);
  process.once("SIGINT", async () => {
    cancel();
    clearInterval(keep);
    await db.close();
  });
}
