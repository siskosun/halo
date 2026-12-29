import { publicationTitle, personalTitle } from "../domain/community.ts";
import { chain } from "../domain/traffic.ts";
import type { QueryResult } from "pg";
import type { Scope } from "./projection.ts";
import { type Kind, type State, type Item, values } from "../domain/model.ts";
import { memberCanReviewSpace, isCommons } from "../domain/commons.ts";
import { shareKey } from "../domain/access.ts";

const sharing = ["quick_share", "promote_draft", "share_experience"];
export const cardOperations = new Set([
  ...sharing,
  "review",
  "review_queue",
  "list_drafts",
  "update_draft",
]);
type Loaders = {
  read: (where: string, args?: unknown[]) => Promise<void>;
  journal: (where: string, args: unknown[]) => Promise<void>;
  getIds: (kind: Kind, ids: (string | undefined)[]) => Promise<void>;
  byClaim: (kind: Kind, ids: string[]) => Promise<void>;
  loadBlindContext: () => Promise<void>;
  query: (sql: string, args: unknown[]) => Promise<QueryResult>;
  tenant: string;
};

// Retain every reachable link, including cycles. For exceptional depth, switch
// to one complete kind rather than silently cutting off a permission check.
async function follow(
  s: State,
  kind: "claims" | "evidence",
  links: (x: Item) => string[],
  io: Loaders,
) {
  let front = values(s[kind]);
  for (let depth = 0; front.length; depth++) {
    const ids = [
      ...new Set(front.flatMap(links).filter((id) => id && !s[kind][id])),
    ];
    if (!ids.length) return;
    if (depth >= 12) {
      await io.read("kind=$2", [kind]);
      return;
    }
    await io.getIds(kind, ids);
    front = ids.map((id) => s[kind][id]).filter(Boolean);
  }
}

// walk() follows parents and evidence references in reverse. Keep the same
// edges across products and through inactive intermediates, even in a cycle.
async function dependents(s: State, root: string, io: Loaders) {
  const seen = new Set<string>();
  let ids = [root];
  for (let depth = 0; ids.length; depth++) {
    if (depth >= 12) {
      await io.read("kind='claims'");
      return;
    }
    ids.forEach((id) => seen.add(id));
    const result = await io.query(
      `select id,body from record where tenant=$1 and kind='claims'
    and ((body->'parents') ?| $2::text[] or (body->'refs') ?| $2::text[])`,
      [io.tenant, ids],
    );
    ids = [];
    for (const row of result.rows) {
      s.claims[row.id] = row.body;
      if (!seen.has(row.id)) ids.push(row.id);
    }
  }
}

export async function projectCards(
  s: State,
  p: Scope,
  prev: Item | undefined,
  io: Loaders,
) {
  const { auth, op, b } = p;
  const { read, getIds, journal, byClaim, loadBlindContext } = io;
  const publish = sharing.includes(op);
  const queue = op === "review_queue";
  const review = op === "review";
  const uid = auth.uid;
  await read(
    "kind='policies' or (kind='people' and ($2::boolean or id=$3)) or (kind='grants' and body->>'owner'=$3)",
    [publish, uid],
  );
  const user = s.people[uid];
  if (publish) await read("kind='agentProfiles'");
  else
    await getIds("agentProfiles", [
      auth.agentProfileId,
      ...values(s.grants).map((g) => g.agentProfileId),
    ]);
  if (op === "list_drafts" && !b.id)
    await read("kind='drafts' and body->>'owner'=$2", [uid]);
  else if (!queue && !review) await getIds("drafts", [b.id]);
  const draft = s.drafts[b.id],
    fields = draft?.fields;
  const taskId = op === "promote_draft" ? fields?.task || draft?.task : b.task;
  await getIds("tasks", [taskId, auth.task, prev?.task]);
  const task = s.tasks[taskId];
  await getIds("topics", [b.topic, fields?.topic, draft?.topic, prev?.topic]);
  await getIds("claims", [prev?.claim, review ? b.id : undefined]);

  if (queue) {
    // Include the user's own history, moderation and countersignature requests,
    // plus independent outcomes that may refer to a different product.
    const products = values(s.policies)
      .filter((x) => memberCanReviewSpace(s, user, x.id))
      .map((x) => x.id);
    await read(
      "kind='issues' and body->>'outcome'='success' and coalesce(body->>'verified','false')<>'true'",
    );
    await read(
      `kind='claims' and (body->>'owner'=$2 or body->>'state'='pending'
     or $3::boolean or body->>'product'=any($4::text[]))`,
      [
        uid,
        user?.review?.includes("*") ?? false,
        [...products, ...(user?.review ?? [])],
      ],
    );
    await getIds(
      "tasks",
      values(s.issues).map((r) => r.task),
    );
    await getIds(
      "claims",
      values(s.issues).map((x) => x.claim),
    );
    await read(
      "(kind='topics' and body->>'state'='pending') or (kind='feedback' and body->>'kind'='risk' and body->>'state'='pending')",
    );
    const counts = await io.query(
      "select body->>'claim' cid,count(*)::int n from record where tenant=$1 and kind='issues' and body->>'claim'=any($2::text[]) group by 1",
      [io.tenant, Object.keys(s.claims)],
    );
    for (const row of counts.rows)
      if (s.claims[row.cid])
        Object.defineProperty(s.claims[row.cid], "issueCount", {
          value: row.n,
        });
  }
  if (review) {
    const x = s.claims[b.id];
    // Invalidation walks the reverse graph, including dependencies across products.
    const cascades =
      ["withdraw", "pause", "deprecate", "redact"].includes(b.decision) ||
      (b.decision === "approve" && x?.base && !x.newScope);
    if (x && cascades)
      await dependents(s, b.decision === "approve" ? x.base! : x.id, io);
    if (x && ["approve", "resume"].includes(b.decision)) {
      await read(
        `kind='claims' and body->>'state'='active' and
       (body->>'series'=$2 or ($3::boolean and body->>'product'=$4))`,
        [x.series, !!x.metricContract?.metricRef, x.product],
      );
    }
    if (b.decision === "deprecate" && b.replacementSeries)
      await read(
        "kind='claims' and body->>'series'=$2 and body->>'state'='active'",
        [b.replacementSeries],
      );
    if (b.decision === "redact") await byClaim("aliases", [b.id]);
    await loadBlindContext();
  }
  if (publish && task) {
    await read(
      "kind='subscriptions' and (coalesce(body->>'product','')='' or body->>'product'=$2)",
      [task.product],
    );
    // Queue limits are global; prior personal shares match across tasks and clients.
    const delegated = op === "share_experience";
    const fingerprint =
      delegated && fields?.capsule && typeof draft.body === "string"
        ? shareKey(uid, task, fields.capsule.subtopic, draft.body)
        : null;
    await read(
      "kind='claims' and (body->>'state'='pending' or body->>'shareKey'=$2)",
      [fingerprint],
    );
    if ((!b.topic && !fields?.topic && !draft?.topic) || delegated) {
      // publishCardFromInput consumes post's merge decision, never its similar-topic hints.
      const subtopic =
        (b.capsule ?? fields?.capsule)?.subtopic || draft?.subtopic;
      const title = publicationTitle(
        delegated ? personalTitle(subtopic, b.id) : b.title,
        subtopic,
        String(b.body ?? fields?.body ?? draft?.body ?? "").trim(),
      );
      await read(
        "kind='topics' and body->>'product'=$2 and body->>'release'=$3 and body->>'title'=$4",
        [task.product, task.release, title],
      );
      // post() only tests whether the author's last hour contains at least
      // 30 messages. Keep the newest 30 plus any matching original questions.
      const topics = Object.keys(s.topics);
      if (topics.length || auth.agent) {
        await read(
          `kind='messages' and ((body->>'kind'='question' and body->>'topic'=any($2::text[]))
            or id in (select id from record where tenant=$1 and kind='messages'
              and $3::boolean and body->>'owner'=$4
              order by (body->>'at')::bigint desc nulls last limit 30))`,
          [topics, !!auth.agent, uid],
        );
      }
    }
    if (!(b.refs ?? fields?.refs)?.length || delegated) {
      const prefix = isCommons(s, task.product)
        ? "capsule"
        : op === "promote_draft"
          ? "draft"
          : "share";
      const source = b.source || prefix + ":" + task.product.toLowerCase();
      const revision = delegated ? "personal-" + b.id : b.revision || "1";
      await read(
        "kind='evidence' and body->>'source'=$2 and body->>'revision'=$3",
        [source, revision],
      );
    }
  }
  if (publish || queue)
    await journal(
      "kind='audit' and body->>'op'='review' and body->>'slot'=$2",
      [String(Math.floor(((b._clock ?? Date.now()) + 259200000) / 604800000))],
    );
  if (publish || prev?.topic)
    await read("kind='invites' and body->>'owner'=$2", [uid]);

  await follow(
    s,
    "claims",
    (x) => [
      x.base,
      ...(x.parents ?? []),
      ...(x.mentions ?? []),
      ...(x.rebuts ?? []),
    ],
    io,
  );
  if (publish || review)
    await getIds("traffic", [
      ...Object.keys(s.topics).map(chain),
      ...values(s.claims).map((x) => chain(x.topic || x.id)),
    ]);
  if (queue || review) await byClaim("disputes", Object.keys(s.claims));
  await getIds("evidence", [
    prev?.evidence,
    ...(b.refs ?? []),
    ...(fields?.refs ?? []),
    ...values(s.claims).flatMap((x) => x.refs),
    ...values(s.topics).flatMap((x) => x.refs ?? []),
    ...values(s.disputes).map((x) => x.ref),
  ]);
  await follow(s, "evidence", (e) => [e.origin], io);
}
