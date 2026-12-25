import { sweepSuggestions } from "../../packages/domain/suggestions.ts";
import {
  backlogged as backloggedLocal,
  mayRelay,
  muted,
  vital,
} from "../../packages/domain/traffic.ts";
import { schedule } from "../../packages/domain/routing.ts";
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
  reconcile,
  pathAccess,
  notice,
} from "../../packages/domain/knowledge.ts";
import {
  check,
  id,
  values,
  put,
  get,
  need,
  type Obj,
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
// 领取即计次，八次后不再自动重发。人工重试沿用原事件标识，由中继按事件编号去重。
export const MAX_ATTEMPTS = 8;
export async function tick(
  db: Store,
  send?: (
    recipient: string,
    event: string,
    meta?: DirectRelayMeta,
  ) => Promise<void>,
) {
  const metas: Record<string, DirectRelayMeta> = {};
  const now = Date.now();
  if (!(await db.workDue(now, !!send))) return;
  const jobs = await db.tx(
    "reconcile",
    (s) => {
      schedule(s, now);
      const full = !!(s as Obj).sweep;
      if (full) sweepSuggestions(s, now);
      observe("effects_added", reconcile(s, now, full));
      if (full)
        for (const n of values(s.notices))
          if (!s.outbox[n.id] && n.state === "pending")
            put(s, "outbox", { ...n, tries: 0, next: now });
      if (full)
        for (const x of values(s.claims).filter((x) => x.state === "active")) {
          function bad(k: string, trail: string[]): boolean {
            const y = s.claims[k];
            return (
              !y ||
              trail.includes(k) ||
              trail.length > 128 ||
              y.refs.some((r: string) => !s.evidence[r]) ||
              y.parents.some((p: string) => bad(p, [...trail, k]))
            );
          }
          if (bad(x.id, []))
            notice(s, x.owner, "broken-" + x.id, "repair", x.id, now);
        }
      const backlogMap = (s as Obj).backlog as Record<string, Obj> | undefined;
      if (backlogMap) {
        const admins = values(s.people).filter((p) => p.active && p.admin);
        for (const [product] of Object.entries(backlogMap)) {
          if (!backloggedLocal(s, product)) continue;
          const event =
            "backlog-alert:" + product + ":" + Math.floor(now / 3600000);
          for (const a of admins)
            notice(s, a.id, event, "backlog_alert", product, now);
        }
      }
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
      if (!send) return [];
      // 领取后未写结算结果就中断（发送前重启，或外部已收但结算提交失败）的记录，
      // 只有租约过期才回收：外部可能已经收到，不自动重发，转为人工并标明结果待核对。
      for (const j of values(s.outbox))
        if (j.state === "sending" && j.next <= now && j.tries >= MAX_ATTEMPTS) {
          delete j.lease;
          j.state = "manual";
          j.reconcile = true;
          observe("delivery_unsettled");
        }
      const jobs = values(s.outbox)
        .filter(
          (j) =>
            j.next <= now &&
            !["done", "manual"].includes(j.state) &&
            j.tries < MAX_ATTEMPTS &&
            s.people[j.owner]?.active,
        )
        .filter((j) => {
          const person = s.people[j.owner];
          const c = {
            web: true,
            user: person,
            uid: j.owner,
            commonsSpaces: new Set(
              commonsSpaceIdsForMember(s, person, { includeArchived: true }),
            ),
          } as any;
          if (j.kind === "risk" || j.kind === "backlog_alert")
            return c.user.admin;
          const product = j.topic
            ? s.topics[j.topic]?.product
            : j.kind === "correction"
              ? s.effects[j.object]?.product
              : s.claims[j.object]?.product;
          if (!product || s.policies[product]?.pauseRelay) return false;
          if (j.topic) return canRead(s, c, s.topics[j.topic]);
          if (j.kind === "correction") {
            const e = s.effects[j.object];
            return (
              e?.owner === j.owner &&
              pathAccess(s, c, s.claims[s.issues[e.issue]?.claim])
            );
          }
          return pathAccess(s, c, s.claims[j.object]);
        })
        .filter((j) => {
          if (mayRelay(s, j, now)) return true;
          j.state = "done";
          j.silent = true;
          return false;
        })
        .slice(0, 20);
      for (const j of jobs) {
        j.lease = id("job");
        j.next = now + 60000;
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
      return jobs;
    },
    false,
    false,
    scope("worker", { now, send: !!send }),
  );
  if (!jobs.length) return;
  const outcomes = new Map<string, string>();
  for (let offset = 0; offset < jobs.length; offset += 5)
    await Promise.all(
      jobs.slice(offset, offset + 5).map(async (j) => {
        let stage = "access";
        try {
          if (db.flags.sourceCheck) {
            const refs = await db.tx(
              "notification_acl",
              (s) => {
                need(
                  s.policies.system.lastSync > Date.now() - 60000 &&
                    s.people[j.owner]?.active &&
                    s.outbox[j.id]?.lease === j.lease,
                );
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
          if (!vital(j.kind)) {
            await db.tx(
              "notification_acl",
              (s) =>
                need(
                  s.outbox[j.id]?.lease === j.lease &&
                    !muted(s, j.chain || j.topic, j.sender, Date.now()),
                ),
              true,
              false,
              scope("relay", { id: j.id }),
            );
          }
          stage = "relay";
          await send!(j.owner, j.id, metas[j.id]);
          outcomes.set(j.id, "");
        } catch {
          observe("delivery_error");
          outcomes.set(j.id, stage);
          report("delivery_failure", { stage, attempt: j.tries });
        }
      }),
    );
  await db.tx(
    "delivery",
    (s) => {
      for (const j of jobs) {
        const x = s.outbox[j.id];
        if (!x || x.lease !== j.lease || x.state === "done") continue;
        x.lastError = outcomes.get(j.id) || null;
        const ok = !x.lastError;
        delete x.lease;
        x.state = ok ? "done" : x.tries >= MAX_ATTEMPTS ? "manual" : "retry";
        x.next = Date.now() + Math.min(3600000, 5000 * 2 ** x.tries);
        if (
          ok &&
          x.kind === "correction" &&
          s.effects[x.object]?.owner === x.owner &&
          s.effects[x.object]?.delivery === "queued"
        )
          s.effects[x.object].delivery = "delivered";
      }
    },
    false,
    false,
    scope("settle", { ids: jobs.map((j) => j.id) }),
  );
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
  const timer = setInterval(
    cycle,
    refresh ? DIRECTORY_REFRESH_MS : 3500,
  );
  timer.unref();
  return () => clearInterval(timer);
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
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
