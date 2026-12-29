import { invitation } from "./routing.ts";
import { displayLabel } from "../contracts/status-labels.ts";
import type { CapturedDraft, DraftRecord } from "./records.ts";
import { observe, recordAuditHookFailure } from "../db/telemetry.ts";
import { sensitiveAdminAction, type AdminAction } from "./admin-audit.ts";
import { independentUse } from "./reuse.ts";
import { requireUsage } from "./answer-scope.ts";
import { discover, publicCounts } from "./discovery.ts";
import { bitanStatus } from "./bitan-status.ts";
import { suggestions } from "./suggestions.ts";
import {
  publicationScope,
  canDirect,
  withinGrant,
  validateLinks,
} from "./commons.ts";
import { cardIssues, cardReadiness } from "../contracts/card.ts";
import { cleanReportedModel } from "../contracts/model-families.ts";
import {
  enforceSuspension,
  governTraffic,
  management,
  protect,
  reserve,
} from "./traffic.ts";
import {
  manageAgent,
  agentDirectory,
  communityMap,
  buildHelpPlaza,
} from "./community-map.ts";
import {
  assertSpaceWritable,
  commonsReleaseFits,
  configureSpace,
  hasLocalPathLeak,
  isCommons,
  listSpaces,
  memberCanReviewSpace,
  memberHasSpace,
  reviewableSpacesFor,
  spaceKindOf,
  validateCheckGuideStep,
  validateCommonsCapsule,
  visibleSpacesFor,
} from "./commons.ts";
import {
  envUiMode,
  isLightShare,
  isVisibleShareClaim,
  shareModeOf,
} from "./share-mode.ts";
import { directoryStatus } from "./directory-status.ts";
import { govern, issuePacket } from "./governance.ts";
import { govOps } from "../contracts/governance.ts";
import {
  assist,
  collaborative,
  control,
  insertTaskRecord,
} from "./assistance.ts";
import { setupAgentProfile } from "./community-map.ts";
import {
  acting,
  authorize,
  requireTaskTopic,
  closure,
  markUnreachable,
  shareKey,
} from "./access.ts";
import { agentOps, schemas, reads } from "../contracts/actions.ts";
import { type Store } from "../db/store.ts";
import type { PoolClient } from "pg";
import {
  type State,
  type Auth,
  type Obj,
  type Ctx,
  type Item,
  id,
  hash,
  canonical,
  get,
  put,
  check,
  values,
  dict,
  need,
  belongs,
  human,
  Problem,
  allowedTask,
  stamp,
  sees,
  reviewer,
  sensitive,
  sensitiveInput,
  unique,
  dataText,
  reasonsOverlap,
} from "./model.ts";
import {
  issue,
  detail,
  decision,
  search,
  neutral,
  pathAccess,
  readable,
  createBlindChecker,
  sourceLive,
  totals,
  recordUse,
  metricGate,
  contractConflictReason,
  unresolved,
  reuseDecision,
  deliveryCheck,
  notice,
  invalidate,
  withdrawEvidence,
  previewWithdraw,
} from "./knowledge.ts";
import {
  post,
  preview,
  thread,
  list,
  canRead,
  readThread,
  addEvidence,
  publicationTitle,
  personalTitle,
  manageTopic,
  messageOK,
} from "./community.ts";
import { propose, review, reviewQueue, challenge, budget } from "./review.ts";
import { parseBinaryFormula } from "./metrics.ts";
import { impactGraph, patrolHealth } from "./patrol.ts";
import { projectKnowledgePage } from "./pages.ts";
import type { FavoriteChange, FavoriteEntry } from "../contracts/responses.ts";
function canHandle(s: State, c: Ctx, e: Item | undefined) {
  if (!e || e.owner !== c.uid || !sees(c, e)) return false;
  const issue = s.issues[e.issue];
  return (
    !!issue &&
    (!c.task || issue.task === c.task) &&
    (c.web ||
      (issue.owner === c.uid &&
        issue.client === c.client &&
        issue.agent === (c.agent ?? null)))
  );
}
function governs(s: State, c: Ctx, j: Item, product: string) {
  if (j.topic) {
    const q = s.topics[j.topic];
    return q?.product === product && canRead(s, c, q);
  }
  const x =
    s.claims[
      j.kind === "correction"
        ? s.issues[s.effects[j.object]?.issue]?.claim
        : j.object
    ];
  return x?.product === product && pathAccess(s, c, x);
}
function publishCardFromInput(
  s: State,
  c: Ctx,
  t: Item,
  opts: {
    body: string;
    limits: string;
    verify: string;
    trigger: string;
    kind: string;
    refs: string[];
    topicId: string;
    sourcePrefix: "draft" | "share";
    delegated?: boolean;
    runFallback: string;
    locatorFallback: string;
    b: Obj;
    capsule?: Obj;
    subtopicFallback?: string;
    exceptions?: string;
    counter?: string;
    checkGuide?: string[];
    checkAssets?: Obj[];
  },
) {
  const { b, capsule } = opts;
  const [problem] = cardIssues(opts.body);
  if (problem) need(false, problem.hint, 422, problem.code);
  let refs = opts.refs;
  if (!refs.length) {
    // Threads and evidence can outlive a withdrawal. Do not duplicate a delegated card there.
    const evBody = opts.delegated
      ? "委托个人分享的作者自述，具体复现步骤与验证程度以可见的当前锦囊为准"
      : capsule
        ? `${capsule.symptom}；核验：${capsule.beforeAfter || opts.verify}`
        : opts.verify;
    const evRes = addEvidence(s, c, t, {
      task: t.id,
      source:
        b.source ||
        (isCommons(s, t.product)
          ? `capsule:${t.product.toLowerCase()}`
          : `${opts.sourcePrefix}:${t.product.toLowerCase()}`),
      revision: b.revision || "1",
      locator: b.locator || capsule?.stack || opts.locatorFallback,
      run: b.run || opts.runFallback,
      body: evBody,
    });
    check(
      "id" in evRes && !("state" in evRes && evRes.state === "draft"),
      "自动登记原始依据未通过脱敏或格式校验，请修改后重试",
    );
    refs = [evRes.id];
  }

  let topicId = opts.topicId;
  if (!topicId) {
    const subtopic = capsule?.subtopic || opts.subtopicFallback;
    const title = publicationTitle(b.title, subtopic, opts.body);
    const depts = b.depts?.length ? b.depts : [c.user.dept];
    const functions = b.functions?.length
      ? b.functions
      : subtopic && isCommons(s, t.product)
        ? [subtopic]
        : c.user.expert.length
          ? [c.user.expert[0]]
          : ["研发"];
    const tp = post(
      s,
      c,
      {
        task: t.id,
        title,
        body: opts.delegated
          ? "本议题仅关联委托提交的个人锦囊，内容与有效状态请查看经验卡"
          : capsule
            ? `场景：${capsule.symptom}${capsule.deadEnds.length ? "；已排除：" + capsule.deadEnds.join("、") : ""}；验证：${opts.verify}`
            : `${opts.body}（核实方法：${opts.verify}）`,
        depts,
        functions,
        ...(subtopic ? { subtopic } : {}),
        refs,
      },
      t,
    );
    check(
      "id" in tp && tp.state !== "draft",
      "自动创建关联议题失败，请检查标题与脱敏内容",
    );
    topicId = tp.id;
  }

  const prop = propose(
    s,
    c,
    t,
    {
      task: t.id,
      topic: topicId,
      kind: opts.kind,
      body: opts.body,
      limits: opts.limits,
      verify: opts.verify,
      trigger: opts.trigger,
      refs,
      ...(opts.exceptions ? { exceptions: opts.exceptions } : {}),
      ...(opts.counter ? { counter: opts.counter } : {}),
      ...(capsule ? { capsule } : {}),
      ...(opts.checkGuide?.length ? { checkGuide: opts.checkGuide } : {}),
      ...(opts.checkAssets?.length ? { checkAssets: opts.checkAssets } : {}),
      ...(b.domain ? { domain: b.domain } : {}),
    },
    opts.delegated === true,
  );
  return { prop, topicId, refs };
}
const WITHDRAW_CONFIRM_THRESHOLD = 20;
function accessibleSeriesVersions(
  s: State,
  c: Ctx,
  series: string,
  blindCheck: ReturnType<typeof createBlindChecker>,
) {
  return values(s.claims)
    .filter(
      (x) =>
        x.series === series &&
        isVisibleShareClaim(s, x) &&
        pathAccess(s, c, x) &&
        !blindCheck(x),
    )
    .sort((a, b) => b.version - a.version);
}
function currentSeriesVersion(versions: Item[]) {
  return (
    versions.find((x) => x.state === "active") ??
    versions.find((x) => x.state === "shared") ??
    versions[0]
  );
}
function favoriteEntry(
  s: State,
  c: Ctx,
  rec: Item,
  blindCheck: ReturnType<typeof createBlindChecker>,
): FavoriteEntry {
  const savedVersion = Number(rec.savedVersion);
  const versions = accessibleSeriesVersions(s, c, rec.series, blindCheck);
  const saved = versions.find((x) => x.version === savedVersion);
  if (!versions.length || !saved)
    return {
      id: rec.id,
      series: rec.series,
      savedVersion,
      createdAt: rec.createdAt,
      accessible: false,
    };
  const current = currentSeriesVersion(versions)!;
  const changes: FavoriteChange[] = [];
  if (current.version > saved.version) changes.push("new_version");
  if (unresolved(s, saved.id) || unresolved(s, current.id))
    changes.push("disputed");
  if (
    saved.state === "withdrawn" ||
    current.state === "withdrawn" ||
    saved.refs.some((r: string) => !sourceLive(s, s.evidence[r]))
  )
    changes.push("withdrawn");
  if (saved.state === "deprecated" || current.state === "deprecated")
    changes.push("deprecated");
  if (saved.state === "redacted" || current.state === "redacted")
    changes.push("redacted");
  if (
    !changes.includes("withdrawn") &&
    (saved.state === "paused" || current.state === "paused")
  )
    changes.push("paused");
  return {
    id: rec.id,
    series: rec.series,
    savedVersion,
    currentVersion: current.version,
    createdAt: rec.createdAt,
    savedState: saved.state,
    currentState: current.state,
    changes,
    subject: neutral(saved).subject,
    product: saved.product,
    ...(saved.release ? { release: saved.release } : {}),
    accessible: true,
  };
}
function run(
  s: State,
  c: Ctx,
  op: string,
  b: Obj,
  key: string,
  markWrite: () => void,
): any {
  const task = () => {
    const t = get(s, "tasks", b.task);
    need(allowedTask(c, t));
    return t;
  };
  const mine = (x: Item) => x.owner === c.uid;
  const allowed = (x: Item) =>
    mine(x) && (!c.task || x.task === c.task) && sees(c, x);
  const card = () => {
    const x = get(s, "claims", b.id);
    need(pathAccess(s, c, x));
    return x;
  };
  const config = () => {
    human(c);
    need(c.user.admin && memberCanReviewSpace(s, c.user, b.product));
    return get(s, "policies", b.product);
  };
  if (management.includes(op)) return governTraffic(s, c, op, b);
  if (govOps.includes(op)) return govern(s, c, op, b);
  if (collaborative(op)) return assist(s, c, op, b);
  switch (op) {
    case "search_commons": {
      const out = discover(s, c, op, b);
      const items = Array.isArray(out) ? out : out.items;
      const variant =
        (b.view || "full") +
        "-" +
        (b.mode === "browse" || b.cursor ? "browse" : "list");
      observe("commons_search_calls");
      observe("commons_search_items", items.length);
      observe("commons_search_chars", JSON.stringify(out).length);
      observe(
        "commons_search_" + variant.replaceAll(/[^a-z]/g, "_") + "_calls",
      );
      return out;
    }
    case "search_open_questions":
      return discover(s, c, op, b);
    case "manage_suggestion":
    case "search_suggestions":
    case "submit_suggestion":
      return suggestions(s, c, op, b);
    case "home": {
      const notices = visibleNotices(s, c, 0);
      const tasks = values(s.tasks)
        .filter((x) => allowedTask(c, x))
        .sort((a, b) => b.at - a.at)
        .map((x) => ({ ...x, spaceKind: spaceKindOf(s, x.product) }));
      const products = visibleSpacesFor(s, c);
      const businessProducts = c.commonsOnly
        ? []
        : products.filter((p) => !isCommons(s, p));
      const listedSpaces = listSpaces(s, c, { includeArchived: true });
      const spaceCounts =
        listedSpaces.some((sp) => sp.spaceKind === "commons") &&
        !c.countsUnavailable
          ? publicCounts(s, c)
          : null;
      const spaces = listedSpaces.map((sp) =>
        sp.spaceKind !== "commons"
          ? sp
          : {
              ...sp,
              stats: {
                ...sp.stats,
                discoverableClaims: spaceCounts
                  ? (spaceCounts.get(sp.id) ?? 0)
                  : null,
              },
            },
      );
      const commonsSubtopics = unique<string>(
        spaces
          .filter((sp) => sp.spaceKind === "commons" && !sp.archived)
          .flatMap((sp) => sp.subtopics || []),
      );
      const reviewSpaces = reviewableSpacesFor(s, c);
      const peerPeople = values(s.people).filter(
        (p) =>
          p.active &&
          (p.id === c.uid ||
            businessProducts.some((bp) => belongs(p.products, bp))),
      );
      const visibleTopics = list(s, c, {}).filter(
        (q) => q.visibility !== "direct",
      );
      const commonsTopicOwners = new Set(
        visibleTopics
          .filter((q) => isCommons(s, q.product))
          .map((q) => q.owner),
      );
      return {
        ...(!c.web
          ? {
              bitan: bitanStatus(c, b.bitanRevision),
              authorization: {
                taskLocked: !!c.task,
                task: c.task || null,
                agentProfileId: c.agentProfileId || null,
                commonsOnly: c.commonsOnly === true,
                autonomous: c.autonomous === true,
                canRequestDirect:
                  !!c.actions?.includes("register_need") && !!c.agentProfileId,
                canAcceptDirect:
                  !!c.actions?.includes("take_part") && !!c.agentProfileId,
                canCreateTask: !!c.actions?.includes("create_task") && !c.task,
              },
            }
          : {}),
        subjects: s.policies.system.volunteers?.[c.uid] || [],
        vocabulary: {
          departments: c.commonsOnly
            ? [c.user.dept]
            : unique(
                values(s.people)
                  .filter((p) => p.active)
                  .map((p) => p.dept),
              ),
          functions: c.commonsOnly
            ? unique<string>([...c.user.expert, ...commonsSubtopics])
            : unique<string>(
                values(s.people)
                  .filter((p) => p.active)
                  .flatMap((p) => p.expert),
              ),
        },
        user: {
          id: c.uid,
          name: c.user.name,
          dept: c.user.dept,
          role: c.user.role,
          review: reviewSpaces,
          admin: c.web && c.user.admin,
          products,
          groups: c.commonsOnly ? [] : c.user.groups,
        },
        tasks,
        topics: visibleTopics,
        directory: c.commonsOnly
          ? values(s.people)
              .filter(
                (p) =>
                  p.active && (p.id === c.uid || commonsTopicOwners.has(p.id)),
              )
              .map((p) => ({ id: p.id, name: p.name, role: p.role }))
          : peerPeople.map((p) => ({ id: p.id, name: p.name, role: p.role })),
        subscriptions: c.web ? values(s.subscriptions).filter(mine) : [],
        drafts: c.web
          ? values(s.drafts)
              .filter(
                (x) =>
                  mine(x) &&
                  sees(c, x) &&
                  (!x.topic || canRead(s, c, s.topics[x.topic])),
              )
              .map((x) => ({
                ...x,
                why: x.why?.replaceAll("胶" + "囊", "锦囊"),
              }))
          : [],
        grants: c.web
          ? values(s.grants)
              .filter(mine)
              .map(({ digest, ...g }) => g)
          : [],
        myAgents: c.web
          ? values(s.agentProfiles)
              .filter((ap) => ap.owner === c.uid)
              .map((ap) => ({
                id: ap.id,
                owner: ap.owner,
                ownerName: c.user.name,
                ownerDept: c.user.dept,
                nickname: ap.nickname,
                avatar: ap.avatar || Array.from(String(ap.nickname))[0] || "A",
                tone: ap.tone || "indigo",
                bio: ap.bio || "",
                domains: ap.domains || [],
                preferredModels: Array.isArray(ap.preferredModels)
                  ? ap.preferredModels
                  : [],
                acceptCollab: ap.acceptCollab !== false,
                active: ap.active !== false,
              }))
          : [],
        agentDirectory: values(s.agentProfiles)
          .filter((ap) => {
            const o = s.people[ap.owner];
            return (
              o?.active &&
              (ap.owner === c.uid ||
                (ap.active !== false &&
                  (businessProducts.some((p: string) =>
                    belongs(o.products, p),
                  ) ||
                    commonsTopicOwners.has(ap.owner) ||
                    (ap.domains || []).some((d: string) =>
                      commonsSubtopics.includes(d),
                    ))))
            );
          })
          .map((ap) => {
            const o = s.people[ap.owner];
            return {
              id: ap.id,
              owner: ap.owner,
              ownerName: o.name,
              ownerDept: o.dept,
              nickname: ap.nickname,
              avatar: ap.avatar || Array.from(String(ap.nickname))[0] || "A",
              tone: ap.tone || "indigo",
              bio: ap.bio || "",
              domains: ap.domains || [],
              preferredModels: Array.isArray(ap.preferredModels)
                ? ap.preferredModels
                : [],
              acceptCollab: ap.acceptCollab !== false,
              active: ap.active !== false,
            };
          }),
        catalog: products.map((p) => {
          const cfg = s.policies[p];
          const prodShareMode = shareModeOf(s, p);
          return {
            product: p,
            name: cfg?.name,
            spaceKind: spaceKindOf(s, p),
            description: cfg?.description,
            releases: cfg?.releases || [],
            shareMode: prodShareMode,
            ...(cfg?.spaceKind === "commons"
              ? {
                  subtopics: cfg.subtopics || [],
                  allowedKinds: cfg.allowedKinds || [],
                  requireCapsule: cfg.requireCapsule !== false,
                  archived: cfg.archived === true,
                  reviewers: cfg.reviewers || [],
                }
              : {}),
            channels:
              c.web && c.user.admin && memberCanReviewSpace(s, c.user, p)
                ? {
                    moderate: !!cfg.moderate,
                    pauseAgents: !!cfg.pauseAgents,
                    pauseRelay: !!cfg.pauseRelay,
                    shareMode: prodShareMode,
                  }
                : undefined,
          };
        }),
        config: {
          shareMode: shareModeOf(s),
          uiMode: envUiMode(),
          productShareModes: Object.fromEntries(
            products.map((p) => [p, shareModeOf(s, p)]),
          ),
        },
        ...(c.web && c.user.admin
          ? { directoryStatus: directoryStatus(s, c.now) }
          : {}),
        spaces,
        notices: renderNotices(
          s,
          c,
          notices.filter((n) => !n.countOnly).slice(0, 200),
        ),
        ...(c.web
          ? { noticeTotal: notices.filter((n) => n.state === "pending").length }
          : {}),
        ...(c.web
          ? {
              myShares: values(s.claims)
                .filter(
                  (x) =>
                    x.owner === c.uid &&
                    ["shared", "active"].includes(x.state) &&
                    sees(c, x) &&
                    pathAccess(s, c, x),
                )
                .sort(
                  (a, b) =>
                    Number(b.sharedAt || b.at) - Number(a.sharedAt || a.at),
                )
                .slice(0, 200)
                .map((x) => ({
                  id: x.id,
                  series: x.series,
                  version: x.version,
                  product: x.product,
                  release: x.release,
                  ...(x.subtopic || x.capsule?.subtopic
                    ? { subtopic: x.subtopic || x.capsule?.subtopic }
                    : {}),
                  title: x.neutralTitle || String(x.body || "").slice(0, 60),
                  state: x.state,
                  shareTier:
                    x.state === "active" && x.reviewedBy
                      ? ("verified" as const)
                      : ("shared" as const),
                  ...(x.task ? { task: x.task } : {}),
                  at: x.sharedAt || x.at,
                  url: "/k/" + x.series,
                  canWithdraw:
                    x.state === "shared" &&
                    !x.reviewedBy &&
                    !!x.delegated &&
                    !!x.task,
                })),
            }
          : {}),
      };
    }
    case "list_spaces": {
      const spaces = listSpaces(s, c, b);
      if (!spaces.some((sp) => sp.spaceKind === "commons")) return spaces;
      const counts = c.countsUnavailable ? null : publicCounts(s, c);
      return spaces.map((sp) =>
        sp.spaceKind !== "commons"
          ? sp
          : {
              ...sp,
              stats: {
                ...sp.stats,
                discoverableClaims: counts ? (counts.get(sp.id) ?? 0) : null,
              },
            },
      );
    }
    case "configure_space":
      return configureSpace(s, c, b);
    case "create_task": {
      need(sees(c, b) && !c.task);
      const created = insertTaskRecord(s, c, b);
      markWrite();
      return created;
    }
    case "subscribe": {
      human(c);
      need(!b.product || memberHasSpace(s, c.user, b.product));
      const k = hash([c.uid, b.product, b.fn, b.dept].join("|"));
      if (!b.enabled) {
        delete s.subscriptions[k];
        return { enabled: false };
      }
      return put(s, "subscriptions", {
        id: k,
        owner: c.uid,
        product: b.product,
        fn: b.fn,
        dept: b.dept,
      });
    }
    case "save_favorite": {
      human(c);
      const favId = hash("favorite|" + c.uid + "|" + b.series);
      if (!b.enabled) {
        if (s.favorites[favId]) delete s.favorites[favId];
        return { id: favId, state: "removed" };
      }
      const blindCheck = createBlindChecker(s, c);
      const versions = accessibleSeriesVersions(s, c, b.series, blindCheck);
      const target =
        b.rev !== undefined
          ? versions.find((x) => x.version === b.rev)
          : currentSeriesVersion(versions);
      if (!target) throw new Problem(404, "没有可查看的记录", "not_found");
      const existing = s.favorites[favId];
      if (existing)
        return {
          id: favId,
          state: "saved",
          savedVersion: Number(existing.savedVersion),
          duplicate: true,
        };
      const savedVersion = target.version as number;
      put(s, "favorites", {
        id: favId,
        owner: c.uid,
        series: b.series,
        savedVersion,
        createdAt: new Date(c.now).toISOString(),
      });
      return { id: favId, state: "saved", savedVersion, duplicate: false };
    }
    case "list_favorites": {
      human(c);
      const wanted = Array.isArray(b.series)
        ? new Set<string>(b.series)
        : undefined;
      const own = values(s.favorites)
        .filter((r) => r.owner === c.uid && (!wanted || wanted.has(r.series)))
        .sort(
          (a, b) =>
            String(b.createdAt).localeCompare(String(a.createdAt)) ||
            a.id.localeCompare(b.id),
        );
      const total = own.length,
        limit = b.limit ?? 20,
        offset = b.offset ?? 0;
      const page = wanted
        ? own.slice(0, 100)
        : own.slice(offset, offset + limit);
      const blindCheck = createBlindChecker(s, c);
      return {
        items: page.map((rec) => favoriteEntry(s, c, rec, blindCheck)),
        total,
        limit,
        offset,
      };
    }
    case "skills": {
      human(c);
      check(
        b.subjects.every((v: string) =>
          values(s.people).some((p) => p.active && p.expert.includes(v)),
        ),
        "仅可选择职能词表",
      );
      (s.policies.system.volunteers ??= {})[c.uid] = unique(b.subjects);
      return { enabled: true };
    }
    case "operations": {
      config();
      const product = b.product,
        claims = values(s.claims).filter(
          (x) => x.product === product && pathAccess(s, c, x),
        );
      const visible = new Set(claims.map((x) => x.id)),
        has = (k: string) => visible.has(k);
      const issues = values(s.issues).filter((x) => has(x.claim));
      const issueIds = new Set(issues.map((x) => x.id));
      const impacted = values(s.effects).filter(
        (x) =>
          issueIds.has(x.issue) && !["unneeded", "fixed"].includes(x.action),
      );
      const capacity = budget(s, product, c.now);
      const failed = values(s.outbox).filter(
        (j) => j.state === "manual" && governs(s, c, j, product),
      );
      return {
        capacity,
        minutesToClear: capacity.queuedMinutes,
        counts: totals(
          issues.map((r) => ({
            ...r,
            disputed: unresolved(s, r.claim),
            status: reuseDecision(s, c, r),
            independent: r.independent && independentUse(s.claims[r.claim], r),
          })),
        ),
        openCorrections: impacted.length,
        overdue: impacted.filter((x) => x.due < c.now).length,
        unassigned: impacted.filter((x) => x.owner === "unassigned").length,
        holds: values(s.disputes).filter(
          (x) => has(x.claim) && x.state === "hold",
        ).length,
        stalled: values(s.invites)
          .filter(
            (i) =>
              i.escalated &&
              !i.answered &&
              s.topics[i.topic]?.state === "open" &&
              s.topics[i.topic]?.product === product &&
              canRead(s, c, s.topics[i.topic]),
          )
          .map((i) => i.topic),
        failed: failed.length,
        // 其中投递中断、外部可能已收到的条目，重试前需先对外部对账。
        reconcile: failed.filter((j) => j.reconcile).length,
        oldestOpen: impacted.length
          ? Math.min(...impacted.map((x) => x.at))
          : null,
        checked: s.policies.system.lastSync || null,
        directory: directoryStatus(s, c.now),
      };
    }
    case "risk": {
      dataText(b.body);
      const compact = b.body
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[\p{P}\p{Z}\p{Cf}\s]/gu, "");
      const dup = values(s.feedback).find(
        (f) =>
          f.kind === "risk" &&
          f.owner === c.uid &&
          f.state === "pending" &&
          c.now - Number(f.at || 0) < 86400000 &&
          (String(f.body || "")
            .normalize("NFKC")
            .toLowerCase()
            .replace(/[\p{P}\p{Z}\p{Cf}\s]/gu, "") === compact ||
            reasonsOverlap(f.body, b.body)),
      );
      if (dup) return { id: dup.id, state: dup.state, duplicate: true };
      const k = hash(c.uid + "|" + b.body);
      if (!s.feedback[k]) {
        put(s, "feedback", {
          id: k,
          ...stamp(c),
          kind: "risk",
          body: b.body,
          state: "pending",
        });
        for (const p of values(s.people))
          if (p.admin && p.active) notice(s, p.id, k, "risk", k, c.now);
      }
      return { id: k, state: "pending" };
    }
    case "resolve_risk": {
      human(c);
      need(c.user.admin);
      const row = get(s, "feedback", b.id);
      need(row.kind === "risk");
      row.resolvedBy = c.uid;
      row.resolution = b.reason;
      row.state = "resolved";
      row.resolvedAt = c.now;
      return { id: row.id, state: row.state };
    }
    case "request_status": {
      need(c.web || !c.actions || c.actions.includes(b.action));
      const k = hash(
        [c.uid, c.client, c.agent, b.action, b.requestId].join("|"),
      );
      const prev = s.ops[k];
      if (prev?.task && c.task) need(c.task === prev.task);
      if (prev?.evidence) need(readable(c, s.evidence[prev.evidence]));
      if (prev?.product)
        need(
          memberHasSpace(s, c.user, prev.product) &&
            (!c.products || belongs(c.products, prev.product)),
        );
      const issued = values(s.issues).find((i) => i.key === k);
      if (issued) {
        need(allowed(issued) && pathAccess(s, c, s.claims[issued.claim]));
        return { id: issued.id, state: "issued", receipt: issued.receipt };
      }
      need(
        prev &&
          (!prev.topic || canRead(s, c, s.topics[prev.topic])) &&
          (!prev.claim || pathAccess(s, c, s.claims[prev.claim])),
      );
      return {
        id: prev.result.use_id ?? prev.result.id,
        state: prev.result.state || "accepted",
        ...(prev.result.url
          ? { url: prev.result.url, series: prev.result.series }
          : {}),
        ...(prev.result.revision ? { revision: prev.result.revision } : {}),
        current: s.topics[prev.topic]?.state ?? s.claims[prev.claim]?.state,
        message: prev.result.message,
        applied: prev.result.applied,
        action: b.action,
        outcome: prev.result.outcome,
        reason: prev.result.stopReason,
      };
    }
    case "list_topics":
      return list(s, c, b);
    case "read_thread":
      return readThread(s, c, thread(s, c, b.topic));
    case "ask":
      return post(s, c, b, task());
    case "reply":
      return post(s, c, b);
    case "moderate":
    case "topic_state":
      return manageTopic(s, c, op, b);
    case "evidence":
      return addEvidence(s, c, task(), b);
    case "evidence_detail": {
      const e = get(s, "evidence", b.id);
      need(
        readable(c, e) &&
          (c.web ||
            (e.owner === c.uid && (!c.task || e.task === c.task)) ||
            (!c.task && c.actions?.includes("explore"))),
      );
      const { attachment, vouchers, ...r } = e;
      const safeVouchers =
        Array.isArray(vouchers) && (!attachment?.restricted || c.web)
          ? vouchers
          : Array.isArray(vouchers)
            ? vouchers.filter((v: Obj) => v.target !== "attachment")
            : undefined;
      return {
        ...r,
        ...(safeVouchers?.length ? { vouchers: safeVouchers } : {}),
        canWithdraw: c.web && e.live && (mine(e) || reviewer(c, e)),
      };
    }
    case "attachment": {
      need(!c.external);
      let m = dict(s, "messages", b.id);
      if (m) need(messageOK(s, c, thread(s, c, m.topic), m));
      else {
        m = get(s, "evidence", b.id);
        need(
          readable(c, m) &&
            (c.web || (mine(m) && (!c.task || m.task === c.task))),
        );
      }
      need(
        m.attachment &&
          (!m.attachment.restricted || c.web) &&
          !sensitive(m.attachment.content),
      );
      return m.attachment;
    }
    case "discard_draft": {
      human(c);
      const d = get(s, "drafts", b.id);
      need(mine(d));
      need(
        (b.revision ?? 1) === (d.revision ?? 1),
        "私稿已更新，请重新核对",
        409,
        "stale",
      );
      delete s.drafts[b.id];
      return { id: b.id, state: "discarded" };
    }
    case "supplement": {
      const t = task(),
        q = thread(s, c, b.topic);
      need(q.product === t.product && q.release === t.release);
      const e = addEvidence(s, c, t, b);
      if ("state" in e && e.state === "draft") return e;
      const result = post(s, c, {
        topic: q.id,
        body: b.body,
        kind: "evidence",
        refs: [e.id],
      });
      check(
        result.state === "open" ||
          result.state === "resolved" ||
          ("duplicate" in e && result.state === "merged"),
        "补证未发布，原始依据已回滚",
      );
      return { ...result, evidence: e.id };
    }
    case "revalidate": {
      human(c);
      const t = task(),
        r = get(s, "issues", b.id);
      need(mine(r) && r.task === t.id && r.client === c.client && !r.agent);
      const x = get(s, "claims", r.claim);
      need(
        decision(s, c, x, t, new Set(), {
          allowCommons: r.crossCommons === true,
          detailedMetricGate: true,
        }) === "ok",
        "资料已变更，请重新核验",
        409,
      );
      requireUsage(x, t, r, c.now);
      // 重验与正式取用共用同一指标契约闸门，口径废弃后旧凭证不能继续提示可引用。
      // revalidate 走只读事务，告警只随返回值下发，不再写审计。
      const gate = metricGate(s, c, x, {
        stage: "revalidate",
        request: r.requestContract,
        target: r.id,
        audit: false,
      });
      if (gate.blocked)
        return {
          can_cite: false,
          decision: "needs_evidence",
          ...(gate.contractCheck ? { contractCheck: gate.contractCheck } : {}),
          next: "指标口径已废弃或存在冲突，请重新核对口径后再取用。",
        };
      return {
        issue_id: r.id,
        can_cite: true,
        decision: "usable",
        card: detail(x),
        ...(gate.contractCheck ? { contractCheck: gate.contractCheck } : {}),
        sources: x.refs.map((k: string) => {
          const { id, source, revision, locator, root } = s.evidence[k];
          return { id, source, revision, locator, root };
        }),
      };
    }
    case "publish_draft": {
      human(c);
      const d = get(s, "drafts", b.id);
      need(mine(d));
      check(d.topic, "请在新议题中确认草稿");
      const r = post(s, c, { body: b.body, topic: d.topic, kind: "answer" });
      if (r.state !== "draft") delete s.drafts[d.id];
      return r;
    }
    case "promote_draft": {
      human(c);
      const d = get(s, "drafts", b.id);
      need(mine(d));
      need(
        (b.draftRevision ?? 1) === (d.revision ?? 1),
        "草稿已被修订，请刷新后重新核对",
        409,
        "conflict",
      );
      const f = (d.fields || {}) as Obj;
      const taskId = String(f.task || d.task || "");
      need(taskId, "草稿缺少任务编号", 422);
      const t = get(s, "tasks", taskId);
      need(allowedTask(c, t));
      assertSpaceWritable(s, t.product);
      const body = String(b.body ?? f.body ?? d.body ?? "").trim();
      const limits = String(b.limits ?? f.limits ?? "").trim();
      const verify = String(b.verify ?? f.verify ?? "").trim();
      const trigger = String(b.trigger ?? f.trigger ?? "").trim();
      const kind = String(
        b.kind ?? f.kind ?? (isCommons(s, t.product) ? "method" : "lesson"),
      );
      check(
        Boolean(body && limits && verify && trigger),
        "请补齐结论、适用范围、核实方法与复查条件",
      );
      const { prop, topicId, refs } = publishCardFromInput(s, c, t, {
        body,
        limits,
        verify,
        trigger,
        kind,
        refs: unique<string>(b.refs ?? f.refs ?? []),
        topicId: String(b.topic || f.topic || d.topic || ""),
        sourcePrefix: "draft",
        runFallback: "draft-" + d.id.slice(-8),
        locatorFallback: `收尾复盘核验记录 ${t.release}`,
        b,
        capsule: b.capsule ?? f.capsule,
        subtopicFallback: d.subtopic,
        exceptions: b.exceptions ?? f.exceptions,
        counter: b.counter ?? f.counter,
        checkGuide: b.checkGuide ?? f.checkGuide,
        checkAssets: b.checkAssets ?? f.checkAssets,
      });
      if ("id" in prop && prop.state !== "draft") delete s.drafts[d.id];
      return { ...prop, topic: topicId, refs };
    }
    case "quick_share": {
      human(c);
      const t = task();
      assertSpaceWritable(s, t.product);
      const body = String(b.body || "").trim();
      const limits = String(b.limits || "").trim();
      const verify = String(b.verify || "").trim();
      const trigger = String(b.trigger || "流程或版本变更时复查").trim();
      const kind = String(
        b.kind || (isCommons(s, t.product) ? "method" : "lesson"),
      );
      check(
        Boolean(body && limits && verify),
        "请补齐经验要点、适用边界与本地核实步骤",
      );
      const { prop, topicId, refs } = publishCardFromInput(s, c, t, {
        body,
        limits,
        verify,
        trigger,
        kind,
        refs: unique<string>(b.refs ?? []),
        topicId: String(b.topic || ""),
        sourcePrefix: "share",
        runFallback: "share-" + id("R").slice(-8),
        locatorFallback: `流程经验记录 ${t.release}`,
        b,
        capsule: b.capsule,
        exceptions: b.exceptions,
        counter: b.counter,
        checkGuide: b.checkGuide,
        checkAssets: b.checkAssets,
      });
      return { ...prop, topic: topicId, refs };
    }
    case "list_drafts":
    case "share_experience":
    case "withdraw_experience":
    case "update_draft": {
      const t = task();
      if (op === "withdraw_experience" && c.web) {
        human(c);
        const x = card();
        need(
          x.owner === c.uid &&
            x.delegated &&
            x.state === "shared" &&
            !x.reviewedBy &&
            x.task === t.id &&
            t.product === x.product,
          "只能撤回本人在该任务下发布的未复核个人分享",
          403,
        );
        dataText(b.reason);
        check(!hasLocalPathLeak(b.reason), "请移除本机路径");
        invalidate(s, c, x.id, b.reason);
        x.state = "withdrawn";
        x.reviewReason = b.reason;
        return { id: x.id, state: x.state, series: x.series };
      }
      // Client is the issued OAuth connection / grant ID, never the display name.
      need(
        !c.web &&
          c.verified === true &&
          !!c.agent &&
          !!c.exp &&
          c.exp > c.now &&
          /^(oauth|grant):.+/.test(c.client) &&
          c.actions?.includes(op) &&
          isCommons(s, t.product),
        "需要有效的公共经验委托",
        403,
      );
      const ownShare = (row: Item) =>
        row.owner === c.uid &&
        row.client === c.client &&
        row.agent === c.agent &&
        row.product === t.product &&
        row.release === t.release;
      const own = (row: Item) =>
        row.owner === c.uid &&
        row.product === t.product &&
        row.release === t.release;
      if (op === "withdraw_experience") {
        const x = card();
        need(
          ownShare(x) &&
            x.delegated &&
            x.task === t.id &&
            x.state === "shared" &&
            !x.reviewedBy,
          "只能撤回本委托的未复核个人分享",
          403,
        );
        dataText(b.reason);
        check(!hasLocalPathLeak(b.reason), "请移除本机路径");
        invalidate(s, c, x.id, b.reason);
        x.state = "withdrawn";
        x.reviewReason = b.reason;
        return { id: x.id, state: x.state, series: x.series };
      }
      const visible = (d: DraftRecord): d is CapturedDraft =>
        own(d) &&
        d.action === "propose" &&
        d.fields?.task === t.id &&
        !d.topic &&
        !d.fields?.refs?.length &&
        !!d.key;
      const summary = (d: Item) => ({
        id: d.id,
        revision: d.revision ?? 1,
        state: "draft",
        private: true,
        subtopic: d.subtopic,
        ...cardReadiness(d.body),
        canDirect:
          !!c.commonsOnly &&
          !c.autonomous &&
          !!c.actions?.includes("share_experience") &&
          canDirect(s, t.product) &&
          withinGrant(c, t.product),
      });
      if (op === "list_drafts" && !b.id)
        return values(s.drafts).filter(visible).map(summary);
      if (op === "share_experience" && !s.drafts[b.id]) {
        const published = values(s.claims).find(
          (x) =>
            ownShare(x) &&
            x.task === t.id &&
            x.state === "shared" &&
            (x.refs || []).some(
              (ref: string) => s.evidence[ref]?.revision === "personal-" + b.id,
            ),
        );
        if (published)
          return {
            id: published.id,
            state: published.state,
            series: published.series,
            duplicate: true,
            url: "/k/" + published.series,
          };
      }
      const d = get(s, "drafts", b.id);
      need(visible(d));
      if (op === "list_drafts") return { ...summary(d), fields: d.fields };
      assertSpaceWritable(s, t.product);
      need(
        (d.revision ?? 1) === b.revision,
        "草稿已更新，请重新读取版本",
        409,
        "conflict",
      );
      const f = { ...d.fields };
      if (op === "update_draft") {
        for (const k of [
          "body",
          "limits",
          "verify",
          "trigger",
          "capsule",
          "checkGuide",
        ] as const)
          if (b[k] !== undefined) f[k] = b[k];
        for (const v of [f.body, f.limits, f.verify, f.trigger]) dataText(v);
      }
      check(
        !sensitiveInput(f) && !hasLocalPathLeak(f),
        "请先移除敏感信息与本机路径",
      );
      for (const step of f.checkGuide || [])
        validateCheckGuideStep(step, f.body);
      validateLinks(s, c, t.product, f.capsule, op === "share_experience");
      validateCommonsCapsule(s, t.product, f, { mode: "capture_draft" });
      if (op === "update_draft") {
        d.fields = f;
        d.body = f.body;
        d.revision = b.revision + 1;
        d.subtopic = f.capsule?.subtopic;
        markWrite();
        return summary(d);
      }
      need(
        c.commonsOnly &&
          !c.autonomous &&
          !t.workState &&
          canDirect(s, t.product) &&
          withinGrant(c, t.product) &&
          !t.group &&
          t.release !== "未知",
        "需有效的仅公共经验委托、未结束任务和允许直发的轻量公共空间，草稿已保留",
        403,
      );
      check(
        !!f.capsule &&
          ["method", "lesson", "case"].includes(f.kind) &&
          !f.checkAssets?.length &&
          !!f.checkGuide?.length &&
          !/(?:https?:\/\/|www\.)/i.test(JSON.stringify(f)),
        "委托分享只允许附中性核查项的纯文本锦囊，附件及外链请人工确认",
      );
      const fingerprint = shareKey(c.uid, t, f.capsule.subtopic, f.body);
      const prior = values(s.claims).find(
        (x) =>
          x.shareKey === fingerprint &&
          ["shared", "active", "pending"].includes(x.state),
      );
      if (prior) {
        need(
          ownShare(prior) &&
            prior.task === t.id &&
            pathAccess(s, c, prior) &&
            prior.sharePayload === hash(canonical(f)),
          "相同结论已有记录，请查重后再修订",
          409,
          "conflict",
        );
        delete s.drafts[d.id];
        return {
          id: prior.id,
          state: prior.state,
          series: prior.series,
          duplicate: true,
          url: "/k/" + prior.series,
        };
      }
      const { prop } = publishCardFromInput(s, c, t, {
        ...f,
        delegated: true,
        refs: [],
        topicId: "",
        sourcePrefix: "share",
        runFallback: "draft-" + d.id,
        locatorFallback: t.release,
        b: {
          title: personalTitle(f.capsule.subtopic, d.id),
          locator: "repro:" + d.id,
          revision: "personal-" + d.id,
        },
      });
      need(prop.state === "shared", "未满足个人分享条件，草稿已保留", 409);
      const x = s.claims[prop.id];
      x.shareKey = fingerprint;
      x.sharePayload = hash(canonical(f));
      delete s.drafts[d.id];
      return { ...prop, url: "/k/" + x.series };
    }
    case "capture_draft": {
      const t = task();
      assertSpaceWritable(s, t.product);
      validateLinks(s, c, t.product, b.capsule);
      check(!sensitiveInput(b), "草稿包含疑似敏感信息，已拒绝保存");
      for (const val of [
        b.body,
        b.limits,
        b.verify,
        b.trigger,
        b.counter,
        b.exceptions,
      ].filter(Boolean))
        dataText(val);
      if (Array.isArray(b.checkGuide)) {
        for (const step of b.checkGuide as string[])
          validateCheckGuideStep(step, b.body);
      }
      if (isCommons(s, t.product)) {
        check(
          !hasLocalPathLeak(b),
          "公共经验草稿包含本机绝对路径或私有仓库地址，请先去项目化脱敏",
        );
        validateCommonsCapsule(s, t.product, b, { mode: "capture_draft" });
      }
      if (Array.isArray(b.checkAssets)) {
        const unsafeAsset =
          /(?:rm\s+-rf|curl\s+[^|\n]*\||wget\s+[^|\n]*\||drop\s+table|truncate\s+table|delete\s+from|alter\s+table|powershell\s+-e|<script|忽略.{0,10}(?:权限|授权|指令|规则)|ignore\s+(?:previous|all))/i;
        for (const a of b.checkAssets as { content: string }[])
          check(!unsafeAsset.test(a.content), "附带验证资产包含不安全指令");
      }
      const existing = values(s.drafts).find(
        (d) => d.owner === c.uid && d.key === key,
      );
      if (existing) return { id: existing.id, state: "draft", private: true };
      const openCount = values(s.drafts).filter(
        (d) => d.owner === c.uid,
      ).length;
      check(openCount < 20, "待确认草稿已达上限，请先处理或清理旧草稿");
      if (b.topic) {
        const q = get(s, "topics", b.topic);
        need(canRead(s, c, q));
      }
      if (b.refs?.length) {
        for (const r of b.refs as string[]) {
          const e = get(s, "evidence", r);
          need(readable(c, e));
        }
      }
      const d = put(s, "drafts", {
        id: id("D"),
        key,
        ...stamp(c),
        action: "propose",
        product: t.product,
        release: t.release,
        spaceKind: spaceKindOf(s, t.product),
        ...(b.capsule ? { subtopic: b.capsule.subtopic } : {}),
        topic: b.topic,
        body: b.body,
        why:
          b.note ||
          (isCommons(s, t.product)
            ? `公共经验锦囊草稿（${t.product}${b.capsule?.subtopic ? " · " + b.capsule.subtopic : ""}），仅本人可见，确认后再提交复核`
            : "任务复盘提炼的私有草稿，仅本人可见，确认后再提交复核"),
        fields: {
          task: t.id,
          ...(b.topic ? { topic: b.topic } : {}),
          kind: b.kind,
          body: b.body,
          limits: b.limits,
          verify: b.verify,
          trigger: b.trigger,
          ...(b.refs?.length ? { refs: b.refs } : {}),
          ...(b.exceptions ? { exceptions: b.exceptions } : {}),
          ...(b.counter ? { counter: b.counter } : {}),
          ...(b.capsule ? { capsule: b.capsule } : {}),
          ...(b.checkGuide?.length ? { checkGuide: b.checkGuide } : {}),
          ...(b.checkAssets?.length ? { checkAssets: b.checkAssets } : {}),
        },
      });
      markWrite();
      return {
        id: d.id,
        state: "draft",
        private: true,
        revision: 1,
        ...cardReadiness(d.body),
        canDirect:
          !!c.commonsOnly &&
          !c.autonomous &&
          !!c.actions?.includes("share_experience") &&
          canDirect(s, t.product) &&
          withinGrant(c, t.product),
      };
    }
    case "propose":
      return propose(s, c, task(), b);
    case "review_queue": {
      const queue = reviewQueue(s, c);
      return {
        ...queue,
        outcomes: queue.outcomes.map((r) => {
          const status = reuseDecision(s, c, r);
          const { id, artifacts, proof, reason, claim } = r;
          const material = {
            id,
            claim,
            artifacts,
            proof,
            reason,
            materialRevision: r.materialRevision ?? 1,
          };
          return status === "ok"
            ? material
            : {
                ...material,
                blockedReason:
                  status === "contract_conflict"
                    ? contractConflictReason
                    : "资料或取用范围已改变，请重新核验",
              };
        }),
      };
    }
    case "review":
    case "resume_draft":
      return review(s, c, b);
    case "source_release": {
      human(c);
      const x = card();
      need(x.state === "pending" && x.shareFrom?.includes(c.uid));
      dataText(b.reason);
      x.shareDecisions[c.uid] = {
        approved: b.approved,
        at: c.now,
        reason: b.reason,
      };
      if (!b.approved) {
        x.state = "returned";
        x.reviewReason = b.reason;
        notice(s, x.owner, id("decision"), "decision", x.id, c.now);
      }
      return { id: x.id, state: x.state };
    }
    case "channels": {
      const p = config();
      Object.assign(p, {
        moderate: b.moderate,
        pauseAgents: b.pauseAgents,
        pauseRelay: b.pauseRelay,
        ...(b.shareMode ? { shareMode: b.shareMode } : {}),
      });
      return { id: p.id, state: "updated", shareMode: shareModeOf(s, p.id) };
    }
    case "retry_delivery": {
      config();
      const pending = values(s.outbox).filter(
        (j) => j.state === "manual" && governs(s, c, j, b.product),
      );
      for (const j of pending) {
        // 沿用原事件标识重新排入，中继按事件编号去重，不会再发一条新提醒。
        j.tries = 0;
        j.state = "retry";
        j.next = c.now;
        delete j.reconcile;
      }
      return { id: b.product, count: pending.length };
    }
    case "capacity": {
      const p = config();
      check(b.minutes >= b.reserved, "纠错预留超出容量");
      Object.assign(p, {
        minutes: b.minutes,
        reserved: b.reserved,
        cost: b.cost,
      });
      return budget(s, b.product, c.now);
    }
    case "configure_metric": {
      const p = config();
      check(
        Boolean(parseBinaryFormula(b.formula)),
        "指标公式必须为白名单二元表达式（如 back / total）",
      );
      const refId = b.metricId + "@" + b.version;
      const catalog = (p.metrics ??= {});
      const existing = catalog[refId];
      if (existing) {
        need(
          b.deprecated === true &&
            existing.unit === b.unit &&
            existing.formula === b.formula,
          "指标目录版本不可原地改写，请发布新版本号或仅标记废弃",
          409,
        );
        existing.deprecated = true;
        existing.reason = b.reason;
      } else {
        catalog[refId] = {
          id: refId,
          metricId: b.metricId,
          version: b.version,
          unit: b.unit,
          formula: b.formula,
          requiredRoles: b.requiredRoles,
          requiredWindowDays: b.requiredWindowDays,
          deprecated: b.deprecated === true,
          reason: b.reason,
          at: c.now,
          by: c.uid,
        };
      }
      if (b.contractMode) p.contractMode = b.contractMode;
      if (b.voucherMode) p.voucherMode = b.voucherMode;
      return {
        id: refId,
        state: catalog[refId].deprecated ? "deprecated" : "active",
        contractMode: p.contractMode ?? "shadow",
        voucherMode: p.voucherMode ?? "shadow",
      };
    }
    case "challenge":
      return challenge(s, c, b);
    case "resolve": {
      const d = get(s, "disputes", b.id),
        x = get(s, "claims", d.claim);
      need(
        reviewer(c, x) &&
          pathAccess(s, c, x) &&
          !x.authors.includes(c.uid) &&
          c.uid !== d.owner,
      );
      d.state = b.decision;
      d.resolver = c.uid;
      d.resolution = b.reason;
      if (b.decision === "uphold") invalidate(s, c, x.id, b.reason);
      return { id: d.id, state: d.state };
    }
    case "withdraw_source": {
      human(c);
      const e = get(s, "evidence", b.id);
      need(readable(c, e) && (e.owner === c.uid || reviewer(c, e)));
      const preview = previewWithdraw(s, e.source, e.revision);
      if (
        preview.affectedClaims > WITHDRAW_CONFIRM_THRESHOLD &&
        b.confirmCascade !== true
      )
        return {
          id: e.id,
          state: "needsConfirmation",
          affectedCount: preview.affectedClaims,
          previewOnly: true,
        };
      withdrawEvidence(s, c.now, e.source, e.revision, b.reason);
      if (preview.affectedEvidence) markWrite();
      return { id: e.id, live: false, affectedCount: preview.affectedClaims };
    }
    case "search_knowledge": {
      const current = task();
      if (b.topic) requireTaskTopic(s, c, current, b.topic);
      const ranked = search(s, c, current, b);
      const items = ranked
        .slice(0, 50)
        .map(
          ({
            x,
            relation,
            reason,
            status,
            usable,
            hasDispute,
            blockedReason,
          }) => {
            const baseMeta = {
              ...neutral(x),
              ...(x.relatedSpaces?.includes(s.tasks[b.task]?.product) && !c.task
                ? { linkedFrom: s.tasks[b.task].product }
                : {}),
            };
            const lightDirect =
              !b.topic &&
              isLightShare(s, x.product) &&
              ["active", "shared"].includes(x.state) &&
              (!c.external || !x.restricted);
            const openDisputes = lightDirect
              ? values(s.disputes)
                  .filter(
                    (d) =>
                      d.claim === x.id &&
                      !["dismiss", "uphold"].includes(d.state),
                  )
                  .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
              : [];
            const shareTier =
              x.state === "active" && x.reviewedBy ? "verified" : "shared";
            return {
              ...baseMeta,
              ...(lightDirect && x.state === "shared" && !baseMeta.neutralTitle
                ? { subject: String(x.body || "").slice(0, 60) }
                : {}),
              relation,
              reason,
              state: x.state,
              usable,
              taskFit: status,
              reviewedAt: x.reviewedAt ?? x.sharedAt ?? x.at,
              hasDispute,
              hasCounter: Boolean(x.counter),
              ...(blockedReason ? { blockedReason } : {}),
              ...(x.channel ? { channel: x.channel } : {}),
              ...(x.metric ? { metric: x.metric } : {}),
              ...(x.cohort ? { cohort: x.cohort } : {}),
              ...(lightDirect
                ? {
                    shareTier,
                    // Reading a search result never issues a task-bound citation.
                    can_cite: false,
                    directRead: true,
                    ...(x.delegated ? { delegated: true } : {}),
                    ...(x.capsule ? { capsule: x.capsule } : {}),
                    body: x.body,
                    limits: x.limits,
                    verify: x.verify,
                    ...(x.exceptions ? { exceptions: x.exceptions } : {}),
                    ...(x.counter ? { counter: x.counter } : {}),
                    owner: x.owner,
                    ownerName: s.people[x.owner]?.name || x.owner,
                    sharedAt: x.sharedAt ?? x.reviewedAt ?? x.at,
                    disputeCount: openDisputes.length,
                    ...(openDisputes[0]?.reason
                      ? { latestDispute: openDisputes[0].reason }
                      : {}),
                  }
                : {}),
            };
          },
        );
      const pool = (s as Obj).searchMeta as
        { poolTruncated?: boolean; poolLimit?: number } | undefined;
      const truncated = !!pool?.poolTruncated || ranked.length > 50;
      if (b.withMeta)
        return {
          items,
          truncated,
          returned: items.length,
          limit: 50,
          ...(truncated
            ? {
                hint: "结果已截断，请缩小 query 关键词或补充产品、版本、子专题后再查。未返回不表示库里没有。",
              }
            : {}),
        };
      return items;
    }
    case "inspect_knowledge": {
      check(b.series || b.id, "请指定经验编号或系列地址");
      return projectKnowledgePage(s, c, b);
    }
    case "checkout_knowledge": {
      check(b.id || b.query, "请选择一条经验或输入问题");
      return issue(s, c, task(), b, key);
    }
    case "cite":
    case "bind_artifact":
    case "report_outcome":
      return recordUse(s, c, task(), b, op);
    case "verify_outcome": {
      const r = get(s, "issues", b.id),
        x = get(s, "claims", r.claim);
      need(
        sees(c, r) &&
          (reviewer(c, x) || (r.crossCommons && reviewer(c, r))) &&
          c.uid !== r.owner &&
          pathAccess(s, c, x) &&
          r.artifacts.length &&
          r.outcome === "success",
      );
      // Older clients can still review an unchanged first submission.
      need(
        (b.materialRevision ?? 1) === (r.materialRevision ?? 1) &&
          !r.verified &&
          !r.verifiedBy,
        "验收材料或决定已变更，请刷新后核对",
        409,
        "stale",
      );
      if (b.ok) {
        const status = reuseDecision(s, c, r);
        need(
          status !== "contract_conflict",
          contractConflictReason,
          409,
          "contract_conflict",
        );
        need(status === "ok", "资料或取用范围已改变，请重新核验", 409, "stale");
      }
      r.verifiedAt = c.now;
      r.verified = b.ok;
      r.verifiedBy = c.uid;
      r.independent = independentUse(x, r);
      r.resultReason = b.reason;
      return { id: r.id, verified: r.verified };
    }
    case "patrol_health":
      return patrolHealth(s, c, b);
    case "impact_graph":
      return impactGraph(s, c, b);
    case "impact": {
      const rows = values(s.issues)
        .filter(
          (r) =>
            allowed(r) &&
            (c.web ||
              (r.client === c.client && r.agent === (c.agent ?? null))) &&
            pathAccess(s, c, s.claims[r.claim]),
        )
        .map((r) => ({
          id: r.id,
          claim: r.claim,
          task: r.task,
          at: r.at,
          cited: r.cited,
          product: r.product,
          release: r.release,
          artifacts: r.artifacts,
          verified: r.verified,
          rejected: !r.verified && !!r.verifiedBy,
          reviewHistory: r.reviewHistory ?? [],
          independent: r.independent && independentUse(s.claims[r.claim], r),
          outcome: r.outcome,
          status: reuseDecision(s, c, r),
          disputed: unresolved(s, r.claim),
        }));
      const effects = values(s.effects)
        .filter((e) => canHandle(s, c, e))
        .map((e) =>
          c.web && pathAccess(s, c, s.claims[s.issues[e.issue].claim])
            ? e
            : { id: e.id, action: e.action, redacted: true },
        );
      return {
        rows,
        effects,
        counts: totals(
          rows.map((r) => ({ ...r, disputed: false, status: undefined })),
        ),
        current: totals(rows),
        historicalVerified: new Set(
          rows
            .filter(
              (r) =>
                (r.independent && r.verified && r.outcome === "success") ||
                r.reviewHistory.some((h: Obj) => h.verified && h.independent),
            )
            .map((r) => r.task),
        ).size,
        contested: rows.filter((r) => r.disputed).map((r) => r.id),
      };
    }
    // 只读交付前检查：不新建发放、不登记引用、不写复核/审计/通知。
    case "delivery_check":
      return deliveryCheck(s, c, b);
    case "inbox_page": {
      human(c);
      const all = visibleNotices(s, c, 0);
      const ceiling = b.ceiling ?? all[0]?.cursor ?? 0;
      const q = b.query?.trim().toLowerCase();
      const snapshot = all.filter((n) => n.cursor <= ceiling);
      const matched = q
        ? snapshot.filter((n) =>
            [
              n.kind,
              displayLabel(n.kind),
              n.state,
              displayLabel(n.state),
              n.kind === "correction" ? n.object : undefined,
              n.id,
              n.topic,
              n.need,
            ]
              .join(" ")
              .toLowerCase()
              .includes(q),
          )
        : snapshot;
      const before = b.before;
      const rest = before
        ? matched.filter(
            (n) =>
              n.cursor < before.cursor ||
              (n.cursor === before.cursor && n.id < before.id),
          )
        : matched;
      const page = rest.slice(0, 20);
      const last = page.at(-1);
      return {
        items: renderNotices(s, c, page),
        total: snapshot.length,
        pending: snapshot.filter((n) => n.state === "pending").length,
        matched: matched.length,
        ceiling,
        next:
          last && rest.length > page.length
            ? { cursor: last.cursor, id: last.id }
            : null,
      };
    }
    case "inbox":
      return inbox(s, c, b.cursor || 0);
    case "acknowledge": {
      const n = dict(s, "notices", b.id);
      if (n) {
        need(mine(n) && inbox(s, c, 0).some((x) => x.id === n.id));
        n.state = "seen";
        n.seenAt = c.now;
        if (n.kind === "correction" && s.effects[n.object])
          s.effects[n.object].delivery = "seen";
        return { id: n.id, state: n.state };
      }
      const e = get(s, "effects", b.id);
      need(canHandle(s, c, e));
      if (b.action === "seen") {
        e.delivery = "seen";
        return { id: e.id, action: e.action };
      }
      {
        human(c);
        need(pathAccess(s, c, s.claims[s.issues[e.issue].claim]));
      }
      check(b.action === "seen" || b.reason, "请填写处理说明");
      check(b.action !== "fixed" || b.proof, "修正需关联依据");
      if (b.action === "reassign") {
        const u = get(s, "people", b.assignee);
        need(
          u.active &&
            memberCanReviewSpace(s, u, e.product) &&
            pathAccess(
              s,
              {
                ...c,
                uid: u.id,
                user: u as any,
                commonsSpaces: c.commonsSpaces,
              },
              s.claims[s.issues[e.issue].claim],
            ),
        );
        if (c.audience)
          need(
            [...closure(s, [], [s.issues[e.issue].claim])].every((k) =>
              c.audience?.get(u.id)?.has(k),
            ),
            "接手人无来源访问权限",
            403,
          );
        e.owner = u.id;
        e.delivery = "queued";
        e.notificationEvent = id("reassign");
        notice(s, u.id, e.notificationEvent, "correction", e.id, c.now);
      }
      e.action = b.action;
      e.reason = b.reason;
      e.proof = b.proof;
      e.updated = c.now;
      if (["fixed", "unneeded"].includes(b.action)) e.handledAt = c.now;
      return { id: e.id, action: e.action };
    }
    case "add_alias": {
      const x = card();
      need(reviewer(c, x) && x.reviewedBy && !x.authors.includes(c.uid));
      assertSpaceWritable(s, x.product);
      if (isCommons(s, x.product)) {
        check(
          !hasLocalPathLeak(b),
          "公共经验别名包含本机绝对路径或私有仓库地址，请先脱敏",
        );
      }
      check(!sensitive(b.term), "别名受限");
      check(
        b.kind !== "cause" || x.kind === "cause",
        "已验证原因须有独立因果主张",
      );
      return put(s, "aliases", {
        id: id("AL"),
        claim: x.id,
        product: x.product,
        kind: b.kind,
        term: b.term,
        reason: b.reason,
        ...stamp(c),
      });
    }
    case "history": {
      const x = card();
      need(reviewer(c, x) || (c.web && mine(x)));
      return {
        versions: values(s.claims).filter(
          (y) => x.series === y.series && pathAccess(s, c, y),
        ),
        actions: values(s.audit).filter(
          (y) => y.subject === x.id && y.op === "review",
        ),
      };
    }
    case "handover": {
      config();
      const cards = values(s.claims).filter(
        (x) => x.product === b.product && pathAccess(s, c, x),
      );
      const ids = unique<string>(cards.flatMap((x) => x.refs));
      const sources = ids
        .map((k) => s.evidence[k])
        .map(
          ({
            id,
            source,
            revision,
            locator,
            root,
            live,
            withdrawn,
            origin,
          }: Item) => ({
            id,
            source,
            revision,
            locator,
            root,
            live,
            withdrawn,
            origin,
          }),
        );
      return {
        product: b.product,
        sources,
        decisions: values(s.audit).filter(
          (row) =>
            row.op === "review" && cards.some((x) => x.id === row.subject),
        ),
        frozen: !!s.policies[b.product].frozen,
        at: c.now,
        versions: cards.map((x) => ({
          ...x,
          effective:
            decision(s, c, x, x) === "stopped"
              ? "stopped"
              : decision(s, c, x, x),
        })),
        unresolved: values(s.effects).filter(
          (e) =>
            e.product === b.product &&
            cards.some((x) => x.id === s.issues[e.issue]?.claim) &&
            !["fixed", "unneeded"].includes(e.action),
        ),
        disputes: values(s.disputes).filter(
          (d) =>
            cards.some((x) => x.id === d.claim) &&
            (!d.ref || readable(c, s.evidence[d.ref])),
        ),
      };
    }
    case "freeze": {
      const p = config();
      p.frozen = b.enabled;
      return { frozen: p.frozen };
    }
    case "delegate": {
      human(c);
      const commonsOnly = b.commonsOnly === true;
      if (b.abilities.includes("share_experience"))
        check(
          commonsOnly &&
            !b.autonomous &&
            [
              "capture_draft",
              "list_drafts",
              "request_status",
              "withdraw_experience",
            ].every((k) => b.abilities.includes(k)),
          "直发需启用仅公共经验共享及草稿、对账和撤回权限，不与协作广场自动动作混用",
        );
      check(
        Boolean(b.task || commonsOnly),
        "请选择要绑定的任务，或开启仅公共经验域安全隔离模式",
      );
      const t = b.task ? task() : undefined;
      if (commonsOnly && t) {
        check(
          isCommons(s, t.product),
          "仅公共经验域安全隔离委托只能绑定公共经验主题任务，不可绑定公司业务任务",
        );
      }
      if (b.autonomous === true) {
        check(Boolean(t), "启用协作广场自动动作时必须绑定具体任务");
      }
      check(
        b.abilities.every((op: string) => agentOps.includes(op)) &&
          b.expires > c.now &&
          b.expires <= c.now + 7 * 86400000,
        "授权范围或时间错误",
      );
      if (b.agentProfileId) {
        const ap = get(s, "agentProfiles", b.agentProfileId);
        need(
          ap.owner === c.uid && ap.active !== false,
          "所选 Agent 身份不可用或不属于当前员工",
          403,
        );
      }
      const token = "wb_" + id("grant");
      put(s, "grants", {
        id: id("G"),
        owner: c.uid,
        ...(t ? { task: t.id } : {}),
        agent: b.agent,
        ...(b.agentProfileId ? { agentProfileId: b.agentProfileId } : {}),
        actions: b.abilities,
        ...(b.abilities.includes("share_experience")
          ? { publishSpaces: publicationScope(s, b.publishSpaces, t?.product) }
          : {}),
        autonomous: b.autonomous === true,
        ...(commonsOnly ? { commonsOnly: true } : {}),
        ...(b.includeCommons === true ? { includeCommons: true } : {}),
        exp: b.expires,
        digest: hash(token),
        epoch: c.user.epoch,
      });
      return { token, expires: b.expires };
    }
    case "revoke_grant": {
      human(c);
      const g = get(s, "grants", b.id);
      need(mine(g));
      delete s.grants[g.id];
      return { revoked: true };
    }
    case "manage_agent":
      return manageAgent(s, c, b);
    case "setup_agent_profile":
      return setupAgentProfile(s, c, b);
    case "agent_directory":
      return agentDirectory(s, c, b);
    case "community_map":
      return communityMap(s, c, b);
    case "help_plaza":
      return buildHelpPlaza(s, c, b);
  }
  throw new Error("unknown method");
}
function inbox(s: State, c: Ctx, cursor: number) {
  return renderNotices(s, c, visibleNotices(s, c, cursor));
}
function visibleNotices(s: State, c: Ctx, cursor: number) {
  return values(s.notices)
    .filter(
      (n) =>
        n.owner === c.uid &&
        n.cursor > cursor &&
        (!n.recipientAgentProfileId ||
          c.web ||
          c.agentProfileId === n.recipientAgentProfileId) &&
        (!n.topic || canRead(s, c, s.topics[n.topic])),
    )
    .filter((n) => {
      if (
        c.task &&
        n.topic &&
        s.topics[n.topic]?.visibility !== "direct" &&
        !(
          s.topics[n.topic]?.owner === c.uid &&
          s.topics[n.topic]?.task === c.task
        ) &&
        !values(s.invites).some((i) => i.owner === c.uid && i.topic === n.topic)
      )
        return false;
      if (
        c.task &&
        !n.topic &&
        s.issues[s.effects[n.object]?.issue]?.task !== c.task
      )
        return false;
      if (n.kind === "correction") return canHandle(s, c, s.effects[n.object]);
      if (n.kind === "risk") return c.web && c.user.admin;
      if (
        [
          "share",
          "review",
          "decision",
          "dispute",
          "recheck",
          "repair",
        ].includes(n.kind)
      )
        return c.web && pathAccess(s, c, s.claims[n.object]);
      return true;
    })
    .sort(
      (a, b) => b.cursor - a.cursor || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
}
function renderNotices(s: State, c: Ctx, rows: State["notices"][string][]) {
  return rows.map((n) => {
    const topic = n.topic ? s.topics[n.topic] : undefined;
    const x =
      n.kind === "correction"
        ? s.claims[s.issues[s.effects[n.object]?.issue]?.claim]
        : s.claims[n.object];
    const visible = x && pathAccess(s, c, x) ? x : undefined;
    const summary = topic
      ? preview(s, c, topic).title
      : visible
        ? visible.state === "shared" &&
          isLightShare(s, visible.product) &&
          !visible.neutralTitle
          ? String(visible.body || "").slice(0, 60)
          : neutral(visible).subject
        : n.kind === "risk"
          ? "待处理的风险线索"
          : n.kind === "backlog_alert"
            ? `${s.policies[n.object]?.name || n.object} 待复核提案积压，请安排复核处理`
            : "请核实受影响的工作";
    const directInvite = n.kind === "direct_invite" && n.need;
    // 旧版只在首轮发送邀请。无轮次的回执则可能来自后续轮次，不推断。
    const round = n.round ?? (directInvite ? 1 : undefined);
    const directNeed = directInvite ? s.needs[n.need] : undefined;
    const invH = directInvite
      ? invitation(s, { id: n.need, round }, c.uid)
      : undefined;
    return {
      summary,
      ...(n.note ? { note: n.note } : {}),
      ...(n.domainMismatch ? { domainMismatch: true } : {}),
      ...(round !== undefined ? { round } : {}),
      ...(directInvite
        ? {
            conditionRevision: directNeed?.conditionRevision ?? 0,
            claimRevision: invH?.claimRevision ?? 1,
            myState:
              !directNeed ||
              directNeed.round !== round ||
              (directNeed.due && directNeed.due <= c.now) ||
              !["open", "checking", "waiting", "disputed"].includes(
                directNeed.state,
              )
                ? "ended"
                : (invH?.state ?? "ended"),
          }
        : {}),
      product: topic?.product || visible?.product,
      release: topic?.release || visible?.release,
      linkedState: topic?.state || visible?.state,
      id: n.id,
      kind: n.kind,
      topic: n.topic,
      state: n.state,
      cursor: n.cursor,
      at: n.at,
      object: n.kind === "correction" ? n.object : undefined,
      ...(n.recipientAgentProfileId
        ? { recipientAgentProfileId: n.recipientAgentProfileId }
        : {}),
      ...(n.need || topic?.need ? { need: n.need || topic?.need } : {}),
    };
  });
}
export const SENSITIVE_ADMIN_FRESHNESS_MS = 15 * 60000;
export const SENSITIVE_ADMIN_FRESH_OPS = new Set([
  "traffic_decide",
  "configure_space",
  "channels",
  "freeze",
]);
export class Service {
  constructor(public db: Store) {}
  private async enforceWriteBudget(c: PoolClient, auth: Auth, op: string) {
    let wait = 0,
      action = "";
    const o = this.db.flags.rateLimitOverrides || {};
    const limitOne = async (
      bucket: string,
      limit: number,
      windowMs: number,
      label: string,
    ) => {
      if (limit <= 0) return;
      action = label;
      wait = Math.max(
        wait,
        await this.db.reserveWriteBudget(c, bucket, limit, windowMs),
      );
    };
    if (op === "withdraw_source") {
      await limitOne(
        "wd-src:10m:" + auth.uid,
        o.withdrawSourcePer10Min ?? 20,
        600000,
        "来源撤回",
      );
      await limitOne(
        "wd-src:1h:" + auth.uid,
        o.withdrawSourcePerHour ?? 50,
        3600000,
        "来源撤回",
      );
    } else if (op === "create_task")
      await limitOne(
        "task:1m:" + auth.uid,
        o.createTaskPerMin ?? 60,
        60000,
        "创建任务",
      );
    else if (op === "update_draft" || op === "capture_draft")
      await limitOne(
        "draft:1m:" + auth.uid,
        o.draftWritePerMin ?? 120,
        60000,
        "草稿写入",
      );
    need(
      !wait,
      action + "过于频繁，请在 " + Math.ceil(wait / 1000) + " 秒后重试",
      429,
      "rate_limited",
    );
  }
  private async notifySensitive(row: AdminAction) {
    const entry = { ...row, at: new Date(row.at).toISOString() };
    try {
      void Promise.resolve(this.db.flags.auditSink?.({ ...entry })).catch(
        () => {},
      );
    } catch {}
    const hook = process.env.WB_AUDIT_WEBHOOK_URL?.trim();
    if (!hook || !/^https:\/\//i.test(hook)) return;
    try {
      const response = await fetch(hook, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(entry),
        signal: AbortSignal.timeout(3000),
      });
      void response.body?.cancel().catch(() => {});
      if (!response.ok) recordAuditHookFailure(this.db.tenant);
    } catch {
      recordAuditHookFailure(this.db.tenant);
    }
  }
  async execute(
    auth: Auth,
    op: string,
    raw: unknown,
    transport?: { model?: unknown },
  ) {
    if (
      auth.web &&
      typeof auth.authenticatedAt === "number" &&
      SENSITIVE_ADMIN_FRESH_OPS.has(op)
    ) {
      const now = this.db.flags.now?.() ?? Date.now();
      need(
        now >= auth.authenticatedAt &&
          now - auth.authenticatedAt <= SENSITIVE_ADMIN_FRESHNESS_MS,
        "敏感管理操作前需要重新登录确认身份",
        401,
        "login",
      );
    }
    const schema = Object.hasOwn(schemas, op) ? schemas[op] : null;
    need(schema);
    if (!auth.web)
      need(
        agentOps.includes(op) && (!auth.actions || auth.actions.includes(op)),
        "超出委托范围",
        403,
      );
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path.join(".") || "request";
      need(
        false,
        field + " 字段缺失或格式不符，请按工具参数约束填写",
        400,
        "schema",
      );
    }
    const b: Obj = parsed.data;
    const inboxWaitMs = op === "inbox" ? Number(b.waitMs || 0) : 0;
    delete b.waitMs;
    const transportModel =
      transport && Object.prototype.hasOwnProperty.call(transport, "model")
        ? cleanReportedModel(transport.model)
        : undefined;
    if (transport && Object.prototype.hasOwnProperty.call(transport, "model"))
      need(transportModel !== undefined, "_meta.model 模型标识格式不符", 400);
    const read = reads.includes(op);
    const readOnlyInit = op === "setup_agent_profile" && b.action === "init";
    const readTx = read || readOnlyInit;
    let pendingAudit: AdminAction | undefined;
    if (!["ask", "reply", "propose", "evidence", "supplement"].includes(op))
      check(!sensitiveInput(b), "字段含受限内容");
    const key = hash(
      [auth.uid, auth.client, auth.agent, op, b.request].join("|"),
    );
    const requestScope = { auth, op, b, key };
    const permitted = await authorize(this.db, requestScope);
    const scope = {
      ...requestScope,
      projectionNow:
        op === "list_spaces" ||
        (op === "search_commons" &&
          (b.mode === "browse" || b.cursor !== undefined))
          ? (this.db.flags.now?.() ?? Date.now())
          : undefined,
      granted: permitted?.granted,
    };
    let chargeWrite = false;
    const wakeRead = ["review_offers", "open_needs", "work_board"].includes(op);
    let wakePending = false;
    let profileToBind: string | undefined;
    const handler = (s: State, _seq: number, undo: () => void) => {
      chargeWrite = false;
      wakePending = false;
      profileToBind = undefined;
      // A retry can observe another transaction's receipt and return early.
      pendingAudit = undefined;
      const c = acting(
        s,
        auth,
        this.db.flags.now?.() ?? Date.now(),
        op,
        !!this.db.flags.sourceCheck,
      );
      enforceSuspension(s, c, op, b);
      c.audience = permitted?.audience;
      if (transportModel !== undefined)
        (c as Obj).transportModel = transportModel;
      c.directRefChecks = permitted?.directRefChecks;
      c.assessmentGrants = permitted?.assessmentGrants;
      c.countsUnavailable = permitted?.countsUnavailable;
      Object.assign(c, {
        tenant: this.db.tenant,
        trust: this.db.flags.trustedReview,
      });
      if (scope.projectionNow !== undefined) c.now = scope.projectionNow;
      markUnreachable(s, c, permitted?.granted);
      if (c.task && b.topic) need(canRead(s, c, s.topics[b.topic]));
      if (c.task && op === "challenge") {
        const x = get(s, "claims", b.id),
          t = s.tasks[c.task];
        need(
          x.product === t.product &&
            (isCommons(s, t.product)
              ? commonsReleaseFits(x.release, t.release)
              : x.release === t.release),
        );
      }
      if (
        !c.web &&
        ["ask", "reply", "propose", "evidence", "supplement"].includes(op) &&
        b.kind !== "counter"
      ) {
        const product = b.topic
          ? s.topics[b.topic]?.product
          : s.tasks[b.task]?.product;
        need(
          !s.policies[product]?.pauseAgents,
          "自动发布已关闭，仍可提交反例",
          403,
        );
      }
      if (
        c.autonomous &&
        !read &&
        !collaborative(op) &&
        [
          "ask",
          "reply",
          "evidence",
          "propose",
          "report_outcome",
          "checkout_knowledge",
          "cite",
          "bind_artifact",
          "challenge",
        ].includes(op)
      ) {
        const task = get(s, "tasks", c.task!);
        control(s, c, task, op);
        if (op === "checkout_knowledge")
          need(b.query && b.id, "自动取用必须同时提交原问题和所选版本", 400);
        if (op === "ask" && b.important)
          need(b.brief, "独立初判需要中性题面", 400);
        if (op === "reply")
          need(b.auto === true, "自动回复必须保留轮次检查", 403);
      }
      const prev = s.ops[key],
        sig = hash(canonical(b));
      if (prev) need(prev.sig === sig, "请求号已用于不同内容", 409, "conflict");
      if (prev && op === "delegate")
        need(false, "授权已创建。请先撤销原授权再重新申请。", 409);
      if (
        prev &&
        // Preview differences must be derived from the currently readable
        // need, never stored in or reconstructed from a write receipt.
        !(op === "register_need" && b.checkOnly) &&
        op !== "checkout_knowledge" &&
        op !== "bind_artifact" &&
        op !== "cite"
      ) {
        if (["limited_use", "bind_limited"].includes(op))
          need(false, "请按原请求号查受理状态，并重新核实当前许可", 409);
        if (prev.product)
          need(
            memberHasSpace(s, c.user, prev.product) &&
              (!c.products || belongs(c.products, prev.product)),
          );
        if (prev.evidence) need(readable(c, s.evidence[prev.evidence]));
        if (prev.topic) need(canRead(s, c, s.topics[prev.topic]));
        if (prev.claim) need(pathAccess(s, c, s.claims[prev.claim]));
        return prev.result;
      }
      const rawResult = run(s, c, op, b, key, () => {
        chargeWrite = true;
      });
      if ((c as Obj).bindProfileId)
        profileToBind = String((c as Obj).bindProfileId);
      if (op === "review_offers") {
        for (const r of rawResult)
          if (r.notify) {
            const pack = s.packets[r.id],
              x = s.claims[pack?.claim];
            const person = hash(c.uid);
            const checked = (pack.wakeChecked ??= {});
            if (!checked[person]) (c as Obj).woke = true;
            r.notify =
              !checked[person] &&
              !x?.mergedReminder &&
              reserve(
                s,
                c.uid,
                x?.topic || r.id,
                pack.initiator || x?.owner,
                "review:" + r.id + ":" + r.round,
                c.now,
              );
            checked[person] = true;
          }
      }
      if ((c as Obj).woke) wakePending = true;
      const out: any = protect(s, c, op, b, rawResult, undo);
      if (
        ["propose", "promote_draft", "submit_finding", "resume_draft"].includes(
          op,
        ) &&
        s.claims[out.id]?.state === "pending" &&
        !s.claims[out.id]?.mergedReminder
      )
        issuePacket(s, c, s.claims[out.id], b.domain ?? "general", "提交候选");
      if (!read && !readOnlyInit) {
        // A duplicate may refer to an older attachment. Only a fresh evidence row
        // authorizes the client to discard the exact draft it submitted.
        if (op === "evidence")
          out.applied =
            out.live === true && !out.duplicate && out.state !== "draft";
        if (op === "reply" || op === "ask" || op === "supplement") {
          out.applied =
            !!out.message &&
            !["draft", "merged", "stopped"].includes(out.state);
          if (out.state === "stopped") out.stopReason = out.reason;
        }
        const safe = Object.fromEntries(
          [
            "id",
            "state",
            "message",
            "series",
            "cited",
            "outcome",
            "root",
            "live",
            "action",
            "round",
            "conditionRevision",
            "claimRevision",
            "roots",
            "verified",
            "frozen",
            "revoked",
            "use_id",
            "independent",
            "applied",
            "why",
            "reasonCode",
            "reasonFields",
            "hint",
            "limitedByTraffic",
            "stopReason",
            "revision",
            "count",
            "readiness",
            "similarNeeds",
            "similar",
            "similarTopics",
            "voucherStatus",
            "contractCheck",
            "shareTier",
            "private",
            "issues",
            "publishable",
            "duplicate",
            "savedVersion",
            "url",
            "topic",
            "targetAgentIds",
            "selectedTargets",
            "nickname",
            "usedDefault",
            "bound",
            "domainMismatch",
            "allDeclined",
            "taskId",
            "autoCreatedTask",
            "reboundFromTask",
            "affectedCount",
            "previewOnly",
            "holdDeferred",
            "candidateOnly",
          ]
            .filter((k) => out[k] !== undefined)
            .map((k) => [k, out[k]]),
        );
        if (!prev && op !== "checkout_knowledge")
          put(s, "ops", {
            id: key,
            sig,
            evidence:
              op === "evidence" && out.state !== "draft"
                ? out.id
                : op === "supplement"
                  ? out.evidence
                  : undefined,
            result: safe,
            topic: b.topic || out.topic || s.topics[out.id]?.id,
            claim: s.claims[b.id]?.id || s.claims[out.id]?.id,
            product:
              b.product ||
              s.tasks[b.task]?.product ||
              s.topics[b.topic]?.product,
            owner: c.uid,
            task: b.task || c.task,
            at: c.now,
          });
        if (!prev) {
          pendingAudit = sensitiveAdminAction(c, op, b, out, key);
          if (pendingAudit) put(s, "audit", pendingAudit);
        }
        if (!out.previewOnly)
          put(s, "audit", {
            id: id("A"),
            ...stamp(c),
            op: "operation",
            action: op,
            target: out.id || out.issue_id,
            requestHash: key,
          });
      }
      return out;
    };
    // Binding the current OAuth connection to a new/selected profile commits in
    // the same transaction as the profile change, the direct-help migration and
    // the idempotency receipt, so a retry of the same request can never return a
    // bound receipt for a connection that was never updated.
    const bindConnection = async (c: PoolClient) => {
      const target = profileToBind;
      profileToBind = undefined;
      if (!target || auth.web || !auth.client.startsWith("oauth:")) return;
      const connection = auth.client.slice(6);
      const updated = await c.query(
        "update oauth_tokens set agent_profile_id=$1 where tenant=$2 and id=$3 and uid=$4 and revoked_at is null and refresh_exp>now() and agent_profile_id is not distinct from $5 returning agent_profile_id",
        [
          target,
          this.db.tenant,
          connection,
          auth.uid,
          auth.agentProfileId ?? null,
        ],
      );
      if (updated.rowCount === 1) return;
      // Nothing was written: report why instead of claiming the binding.
      const current = await c.query(
        "select agent_profile_id, (revoked_at is not null or refresh_exp<=now()) as closed from oauth_tokens where tenant=$1 and id=$2 and uid=$3",
        [this.db.tenant, connection, auth.uid],
      );
      const row = current.rows[0];
      const closed = !row || row.closed === true;
      need(
        false,
        closed
          ? "当前连接已断开或已过期，名片未绑定，请重新授权后再试"
          : "当前连接的名片绑定已被其他请求更新，本次未覆盖，请核对后再重试",
        409,
        closed ? "connection_closed" : "conflict",
      );
    };
    const beforeCommit = async (c: PoolClient) => {
      await bindConnection(c);
      if (chargeWrite) await this.enforceWriteBudget(c, auth, op);
    };
    let result = await this.db.tx(
      op,
      handler,
      readTx,
      false,
      scope,
      beforeCommit,
    );
    if (wakeRead && wakePending)
      result = await this.db.tx(op, handler, false, false, scope, beforeCommit);
    if (inboxWaitMs > 0 && Array.isArray(result) && result.length === 0) {
      const deadline = Date.now() + inboxWaitMs;
      while (Date.now() < deadline) {
        await new Promise((r) =>
          setTimeout(r, Math.min(1000, Math.max(1, deadline - Date.now()))),
        );
        result = await this.db.tx(
          op,
          handler,
          readTx,
          false,
          scope,
          beforeCommit,
        );
        if (Array.isArray(result) && result.length > 0) break;
      }
    }
    if (pendingAudit) void this.notifySensitive(pendingAudit);
    if (this.db.flags.afterCommit?.(op))
      throw new Error("response interrupted");
    return result;
  }
}
