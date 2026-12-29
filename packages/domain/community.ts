import { sourceWithdrawn } from "./source-key.ts";
import {
  check,
  need,
  belongs,
  get,
  put,
  unique,
  sees,
  reviewer,
  directParticipant,
  ownerOrReviewer,
  values,
  stamp,
  hash,
  id,
  sensitive,
  sensitiveInput,
  opaque,
  human,
  type Ctx,
  type State,
  type Obj,
  type Item,
} from "./model.ts";
import {
  rankedPage,
  topicRank,
  topicTitleRank,
  type TopicRank,
} from "./ranked-page.ts";
import { matches, notice, readable, entityMatch } from "./knowledge.ts";
import { compileQuery, queryFitsContext } from "./chinese.ts";
import {
  sha256Bytes,
  summarizeVoucherStatus,
  verifyVoucher,
  type VoucherInput,
} from "./vouchers.ts";
import {
  assertSpaceWritable,
  commonsAllowedSubjects,
  commonsReleaseFits,
  hasLocalPathLeak,
  isCommons,
  memberHasSpace,
  spaceKindOf,
  validateCommonsSubtopic,
} from "./commons.ts";
export function canReadDirect(s: State, c: Ctx, q: Item) {
  if (!directParticipant(c, q)) return false;
  if (!c.web && c.uid !== q.owner && q.helperStates) {
    const st = q.helperStates[c.uid];
    if (st && ["decline", "withdraw", "ended"].includes(st)) return false;
  }
  if (q.state === "pending" || q.rejected) return ownerOrReviewer(c, q);
  if (c.task) {
    const t = s.tasks[c.task];
    if (!t || t.owner !== c.uid || t.product !== q.product) return false;
    const relOk = isCommons(s, q.product)
      ? commonsReleaseFits(q.release, t.release)
      : t.release === q.release;
    if (!relOk) return false;
  }
  return true;
}
export function canRead(s: State, c: Ctx, q: Item) {
  if (q?.visibility === "direct") return canReadDirect(s, c, q);
  if (
    !q ||
    !sees(c, q) ||
    !refsOK(s, c, q) ||
    ((q.state === "pending" || q.rejected) && !ownerOrReviewer(c, q))
  )
    return false;
  if (c.task) {
    const t = s.tasks[c.task];
    const relOk = isCommons(s, q.product)
      ? commonsReleaseFits(q.release, t?.release)
      : t?.release === q.release;
    if (
      !t ||
      t.owner !== c.uid ||
      t.product !== q.product ||
      !relOk ||
      (q.task !== c.task &&
        !values(s.invites).some((i) => i.topic === q.id && i.owner === c.uid))
    )
      return false;
  }
  if (c.web || c.actions?.includes("explore")) return true;
  return (
    q.owner === c.uid ||
    values(s.invites).some((i) => i.topic === q.id && i.owner === c.uid)
  );
}
export function thread(s: State, c: Ctx, key: string) {
  const q = get(s, "topics", key);
  need(canRead(s, c, q));
  return q;
}
export function blind(s: State, c: Ctx, q: Item) {
  return (
    q.important &&
    values(s.invites).some(
      (i) => i.topic === q.id && i.owner === c.uid && !i.answered,
    )
  );
}
function refsOK(s: State, c: Ctx, x: Obj) {
  return (x.refs || []).every((k: string) => readable(c, s.evidence[k]));
}
export function preview(s: State, c: Ctx, q: Item) {
  const hidden = blind(s, c, q) || !refsOK(s, c, q);
  const {
    id,
    product,
    release,
    functions,
    depts,
    subtopic,
    spaceKind,
    state,
    important,
    at,
    owner,
    group,
  } = q;
  return {
    id,
    product,
    release,
    functions,
    depts,
    ...(subtopic ? { subtopic } : {}),
    ...(spaceKind ? { spaceKind } : {}),
    state,
    important,
    at,
    owner,
    group,
    blind: !!hidden,
    title: hidden ? q.brief || product + " · 独立核实任务" : q.title,
    ...(q.visibility === "direct"
      ? { visibility: "direct", need: q.need }
      : {}),
    ...(q.mergedInto ? { mergedInto: q.mergedInto } : {}),
  };
}
export function messageOK(s: State, c: Ctx, q: Item, m: Item) {
  if (
    !canRead(s, c, q) ||
    (c.external && m.attachment?.restricted) ||
    !refsOK(s, c, m) ||
    (m.state === "pending" && !ownerOrReviewer(c, m)) ||
    m.state === "rejected"
  )
    return false;
  if (blind(s, c, q) && m.owner !== c.uid) return false;
  return true;
}
export function readThread(s: State, c: Ctx, q: Item) {
  const rows = values(s.messages).filter((m) => m.topic === q.id);
  const warning = rows.some(
    (m) => m.kind === "counter" && m.state === "published" && refsOK(s, c, m),
  );
  const visible = rows
    .filter((m) => messageOK(s, c, q, m))
    .sort((a, b) => a.at - b.at);
  const refs = unique(
    rows
      .filter((m) => m.state === "published" || visible.includes(m))
      .flatMap((m) => m.refs),
  ).filter((k) => readable(c, s.evidence[k]));
  const hide = blind(s, c, q);
  return {
    ...preview(s, c, q),
    warning: hide && q.brief ? false : warning,
    task: q.owner === c.uid ? q.task : undefined,
    accepted: hide ? null : q.accepted,
    messages: visible.map((m) => {
      const { attachment, ...rest } = m;
      return {
        ...rest,
        hasAttachment: Boolean(attachment) && !c.external,
        verified: false,
      };
    }),
    evidence: (hide && q.brief
      ? refs.filter((k) => q.initialRefs?.includes(k))
      : refs
    ).map((k) => {
      let e = s.evidence[k];
      return {
        id: k,
        source: e.source,
        body: e.body,
        locator: e.locator,
        live: e.live,
        canWithdraw: c.web && e.live && (e.owner === c.uid || reviewer(c, e)),
        root: e.root,
        revision: e.revision,
      };
    }),
  };
}
// 公开议题可见性：与 list_topics(paged) 保持一致，排除归并、定向与个人锦囊占位帖。
export function publicTopicVisible(s: State, c: Ctx, q: Item) {
  return (
    !q.mergedInto &&
    q.visibility !== "direct" &&
    !q.title?.startsWith("个人锦囊 · ") &&
    canRead(s, c, q)
  );
}
export function list(
  s: State,
  c: Ctx,
  b: Obj & { paged: true },
): {
  items: Item[];
  total: number;
  nextOffset: number | null;
  nextCursor: string | null;
};
export function list(s: State, c: Ctx, b?: Obj): Item[];
export function list(s: State, c: Ctx, b: Obj = {}): any {
  const match = compileQuery(b.query);
  const byTitle = b.sort === "title";
  const compare = (
    a: TopicRank & { title?: string },
    b: TopicRank & { title?: string },
  ) =>
    byTitle
      ? String(a.title).localeCompare(String(b.title), "zh-CN") ||
        a.id.localeCompare(b.id)
      : b.score - a.score || b.at - a.at || a.id.localeCompare(b.id);
  const rows = values(s.topics)
    .filter(
      (q) =>
        (b.paged
          ? publicTopicVisible(s, c, q)
          : !q.mergedInto &&
            !q.title?.startsWith("个人锦囊 · ") &&
            canRead(s, c, q)) &&
        matches(q, b) &&
        (!b.status || b.status === q.state) &&
        queryFitsContext(b.query, q.product, q.release, s.policies),
    )
    .map((q) => preview(s, c, q))
    .map((x) => {
      const score = entityMatch(s, b.query, x)
        ? 110
        : match([x.title, x.release, ...x.functions, ...x.depts]).score;
      const rank: TopicRank & { title?: string } = {
        score,
        at: x.at,
        id: x.id,
      };
      if (byTitle) rank.title = x.title;
      return { x, rank };
    })
    .filter((item) => item.rank.score > 0)
    .sort((a, b) => compare(a.rank, b.rank));
  if (b.paged === true) {
    const page = rankedPage(
      rows,
      b,
      (row) => row.rank,
      compare,
      byTitle ? topicTitleRank : topicRank,
    );
    return { ...page, items: page.items.map((row) => row.x) };
  }
  return rows.map((row) => row.x);
}

export type TopicMergeGroup = {
  key: string;
  product: string;
  subtopic: string;
  canonicalId: string;
  memberIds: string[];
  allIds: string[];
  claimIds: string[];
  title: string;
};

export function planSimilarTopicMerges(s: State): TopicMergeGroup[] {
  const buckets = new Map<string, Item[]>();
  for (const q of values(s.topics)) {
    if (
      q.mergedInto ||
      q.rejected ||
      q.state === "archived" ||
      q.visibility === "direct"
    )
      continue;
    if (!q.title?.startsWith("个人锦囊 · ") || !q.subtopic) continue;
    const key = [q.product, q.spaceKind || "", q.subtopic].join("|");
    const arr = buckets.get(key) || [];
    arr.push(q);
    buckets.set(key, arr);
  }
  const plans: TopicMergeGroup[] = [];
  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    list.sort(
      (a, b) =>
        Number(a.at || 0) - Number(b.at || 0) ||
        String(a.id).localeCompare(String(b.id)),
    );
    const canonical = list[0];
    const allIds = list.map((q) => q.id as string);
    const idSet = new Set(allIds);
    const claimIds = values(s.claims)
      .filter((x) => x.topic && idSet.has(x.topic))
      .map((x) => x.id as string);
    plans.push({
      key: [
        canonical.product,
        canonical.spaceKind || "",
        canonical.subtopic,
      ].join("|"),
      product: canonical.product,
      subtopic: canonical.subtopic,
      canonicalId: canonical.id,
      memberIds: list.slice(1).map((q) => q.id as string),
      allIds,
      claimIds,
      title: canonical.subtopic + "：经验汇总与讨论",
    });
  }
  return plans.sort((a, b) => a.subtopic.localeCompare(b.subtopic, "zh-CN"));
}

export function mergeSimilarIndexTopics(s: State, now = Date.now()) {
  const plans = planSimilarTopicMerges(s);
  let mergedTopics = 0,
    relinkedClaims = 0;
  for (const p of plans) {
    const canonical = get(s, "topics", p.canonicalId);
    canonical.title = p.title;
    canonical.state = "open";
    canonical.functions = unique<string>(
      p.allIds.flatMap((tid) => (s.topics[tid]?.functions || []) as string[]),
    );
    canonical.depts = unique<string>(
      p.allIds.flatMap((tid) => (s.topics[tid]?.depts || []) as string[]),
    );
    const opening = values(s.messages)
      .filter((m) => m.topic === canonical.id)
      .sort((a, b) => Number(a.at || 0) - Number(b.at || 0))[0];
    if (opening)
      opening.body = `本议题汇总「${p.subtopic}」子专题的 ${p.claimIds.length} 条相关个人分享经验，可点击上方「查看关联经验」集中查看，也欢迎在此补充实践踩坑与核实方法。`;
    canonical.mergedFrom = unique([
      ...((canonical.mergedFrom as string[]) || []),
      ...p.memberIds,
    ]);
    canonical.mergedAt = now;
    for (const cid of p.claimIds) {
      const x = s.claims[cid];
      if (x && x.topic !== canonical.id) {
        x.topic = canonical.id;
        relinkedClaims++;
      }
    }
    for (const mid of p.memberIds) {
      const q = s.topics[mid];
      if (!q) continue;
      q.mergedInto = canonical.id;
      q.mergedAt = now;
      q.state = "archived";
      mergedTopics++;
    }
  }
  return {
    groups: plans.length,
    mergedTopics,
    relinkedClaims,
    canonicalIds: plans.map((p) => p.canonicalId),
  };
}

export function draftHint(reasonCode?: string): string | undefined {
  if (reasonCode === "sensitive_request_id")
    return "正文未触发敏感检查，是 request 请求号命中了密钥样式（如英文单词末尾 sk- 紧跟长串）。请换用新的 UUID 或 req- 开头的 request 重新调用原工具即可公开，不要传 existing 或草稿编号。旧私稿未公开也不会进议题列表，可提示本人到网页「待确认私有草稿」或「未发布的私稿」中删除。";
  if (reasonCode === "sensitive_content")
    return "reasonFields 对应字段含密钥、密码或手机号等敏感样式，请先脱敏改写并换用新 request 重试，或由本人到网页「待确认私有草稿」核对改写后提交。传 existing 不会更新旧草稿，只会新建私稿。";
  if (reasonCode === "opaque_text")
    return "reasonFields 对应字段需补充可读中文说明，并移除零宽字符、超长无空格编码或可疑链接参数后换用新 request 重试；也可由本人到网页「待确认私有草稿」核对提交。";
  return undefined;
}

export function privateDraft(
  s: State,
  c: Ctx,
  b: Obj,
  why: string,
  detail?: { reasonCode: string; reasonFields: string[] },
) {
  const action = b.source
    ? b.topic
      ? "supplement"
      : "evidence"
    : b.verify
      ? "propose"
      : b.title
        ? "ask"
        : "reply";
  const { request, ...fields } = b;
  const sanitize = (value: unknown): unknown =>
    typeof value === "string"
      ? sensitive(value)
        ? ""
        : value
      : Array.isArray(value)
        ? value.map(sanitize)
        : value && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value).map(([k, v]) => [k, sanitize(v)]),
            )
          : value;
  const row = put(s, "drafts", {
    action,
    fields: sanitize(fields) as import("./records.ts").DraftFields,
    task: b.task,
    product: s.tasks[b.task]?.product || s.topics[b.topic]?.product,
    group: s.tasks[b.task]?.group || s.topics[b.topic]?.group,
    id: id("D"),
    ...stamp(c),
    body: sensitive(b.body || "") ? "已拦截敏感内容，请在原处脱敏。" : b.body,
    topic: b.topic,
    why,
    ...(detail
      ? { reasonCode: detail.reasonCode, reasonFields: detail.reasonFields }
      : {}),
  });
  const hint = draftHint(detail?.reasonCode);
  return {
    id: row.id,
    state: "draft",
    why,
    ...(detail
      ? { reasonCode: detail.reasonCode, reasonFields: detail.reasonFields }
      : {}),
    ...(hint ? { hint } : {}),
  };
}
export function publicationTitle(
  title: string | undefined,
  subtopic: string | undefined,
  body: string,
) {
  return String(title || (subtopic ? `${subtopic}：${body}` : body)).slice(
    0,
    120,
  );
}
export function personalTitle(subtopic: string, draftId: string) {
  return "个人锦囊 · " + subtopic + " · " + draftId.slice(-8);
}
export function addEvidence(s: State, c: Ctx, t: Item, b: Obj) {
  assertSpaceWritable(s, t.product);
  if (isCommons(s, t.product)) {
    check(
      !hasLocalPathLeak(b),
      "公共经验依据包含本机绝对路径或私有仓库地址，请先去项目化脱敏",
    );
  }
  if (
    sensitiveInput(b) ||
    opaque(b.body) ||
    (b.attachment && opaque(b.attachment.content))
  )
    return privateDraft(s, c, b, "需脱敏或补充中文说明");
  if (b.group) need(belongs(c.user.groups, b.group));
  if (t.group) need(!b.group || b.group === t.group);
  check(
    !sourceWithdrawn(s.policies.system, b.source, b.revision),
    "原来源版本已撤回",
  );
  const parent = b.origin ? get(s, "evidence", b.origin) : null;
  const existingSource = values(s.evidence).find(
    (e) => e.source === b.source && e.revision === b.revision,
  );
  if (existingSource)
    need(
      existingSource.owner === c.uid &&
        existingSource.origin === b.origin &&
        readable(c, existingSource),
      "请引用已有记录，勿重复登记来源",
      403,
    );
  if (parent)
    need(
      (!parent.group || !t.group || parent.group === t.group) &&
        readable(c, parent) &&
        parent.live &&
        parent.product === t.product &&
        parent.release === t.release &&
        (!c.task || parent.task === t.id),
    );
  const root = parent?.root || hash([t.product, t.release, b.run].join("/"));
  const key = hash(
    [b.source, b.revision, b.locator, t.product, t.release, b.run, c.uid].join(
      "/",
    ),
  );
  const duplicate = values(s.evidence).find(
    (e) =>
      e.key === key ||
      ((!c.web || !!c.agent || !!b.topic) &&
        e.owner === c.uid &&
        e.product === t.product &&
        e.release === t.release &&
        e.source === b.source &&
        e.revision === b.revision &&
        e.locator.normalize("NFKC").trim() ===
          b.locator.normalize("NFKC").trim()),
  );
  if (duplicate) {
    need(readable(c, duplicate));
    check(duplicate.body === b.body, "原始记录已存在，修订须换版本");
    return { id: duplicate.id, root: duplicate.root, duplicate: true };
  }
  const rawBody = typeof b.rawBody === "string" ? b.rawBody : b.body;
  const snapshotHash = sha256Bytes(rawBody);
  const vouchers = Array.isArray(b.vouchers)
    ? (b.vouchers as VoucherInput[]).map((v) =>
        verifyVoucher(
          v.target === "attachment"
            ? (b.attachment?.rawContent ?? b.attachment?.content)
            : rawBody,
          v,
          c.now,
          c.uid,
        ),
      )
    : undefined;
  const voucherStatus = vouchers?.length
    ? summarizeVoucherStatus(vouchers)
    : undefined;
  const row = put(s, "evidence", {
    id: id("E"),
    ...stamp(c),
    task: t.id,
    product: t.product,
    release: t.release,
    group: parent?.group || b.group || t.group,
    source: b.source,
    revision: b.revision,
    locator: b.locator,
    run: b.run,
    body: b.body,
    ...(b.rawBody !== undefined ? { rawBody } : {}),
    snapshotHash,
    ...(vouchers?.length ? { vouchers, voucherStatus } : {}),
    root,
    authority: parent?.authority || key,
    key,
    live: true,
    restricted: !!(
      parent?.restricted ||
      b.restricted ||
      b.attachment?.restricted
    ),
    attachment: b.attachment,
    origin: b.origin,
  });
  return {
    id: row.id,
    root,
    live: true,
    ...(voucherStatus ? { voucherStatus, vouchers } : {}),
  };
}
export function suggested(s: State, c: Ctx, q: Item) {
  const authors = q.refs.map((k: string) => s.evidence[k]?.owner);
  return values(s.people)
    .filter(
      (p) =>
        p.active &&
        p.id !== c.uid &&
        memberHasSpace(s, p, q.product) &&
        (!q.group || belongs(p.groups, q.group)) &&
        (authors.includes(p.id) ||
          q.functions.some(
            (f: string) =>
              p.expert.includes(f) ||
              s.policies.system.volunteers?.[p.id]?.includes(f),
          ) ||
          (q.subtopic &&
            values(s.agentProfiles).some(
              (ap) =>
                ap.owner === p.id &&
                ap.active !== false &&
                ap.acceptCollab !== false &&
                ap.domains?.includes(q.subtopic),
            )) ||
          p.validator),
    )
    .sort(
      (a, b) =>
        Number(authors.includes(b.id)) - Number(authors.includes(a.id)) ||
        (s.policies[q.product]?.turns?.[a.id] ?? 0) -
          (s.policies[q.product]?.turns?.[b.id] ?? 0) ||
        hash(q.id + a.id).localeCompare(hash(q.id + b.id)),
    )
    .map((p) => p.id);
}
import { canInvite } from "./traffic.ts";
export function distribute(s: State, c: Ctx, q: Item) {
  if (q.visibility === "direct") return;
  const entitled = (p: Item) =>
    q.refs.every((key: string) => {
      const e = s.evidence[key];
      if (
        !e ||
        !e.live ||
        !readable(
          {
            uid: p.id,
            user: p,
            web: true,
            commonsSpaces: c.commonsSpaces,
          } as Ctx,
          e,
        )
      )
        return false;
      if (c.audience && !c.audience.get(p.id)?.has(key)) return false;
      return true;
    });
  const people = unique<string>(
    q.invite?.length ? q.invite : suggested(s, c, q),
  )
    .filter((uid) => {
      const p = s.people[uid];
      return (
        uid !== q.owner &&
        p?.active &&
        entitled(p) &&
        memberHasSpace(s, p, q.product) &&
        (!q.group || belongs(p.groups, q.group))
      );
    })
    .slice(0, q.important && q.brief && q.invite?.length ? 3 : 2);
  for (const uid of people) {
    const k = hash(q.id + "|" + uid);
    if (s.invites[k] || !canInvite(s, q.id, q.owner, uid, c.now)) continue;
    const turns = (s.policies[q.product].turns ??= {});
    turns[uid] = (turns[uid] ?? 0) + 1;
    put(s, "invites", {
      id: k,
      topic: q.id,
      owner: uid,
      at: c.now,
      answered: false,
    });
    notice(s, uid, k, "invitation", q.id, c.now, q.id);
  }
  for (const sub of values(s.subscriptions))
    if (
      !people.includes(sub.owner) &&
      sub.owner !== q.owner &&
      (!sub.product || sub.product === q.product) &&
      (!sub.fn || q.functions.includes(sub.fn)) &&
      (!sub.dept || q.depts.includes(sub.dept))
    ) {
      const p = s.people[sub.owner];
      if (
        p?.active &&
        entitled(p) &&
        memberHasSpace(s, p, q.product) &&
        (!q.group || belongs(p.groups, q.group))
      )
        notice(s, p.id, q.id, "following", q.id, c.now, q.id);
    }
}
export function assertDirectRefs(
  s: State,
  c: Ctx,
  refs: string[],
  participantOwners: string[],
) {
  if (!refs.length) return;
  const closureKeys = new Set<string>();
  for (const key of refs) {
    closureKeys.add(key);
    let e = s.evidence[key];
    const seen = new Set<string>();
    while (e?.origin && !seen.has(e.id) && s.evidence[e.origin]) {
      seen.add(e.id);
      e = s.evidence[e.origin];
      closureKeys.add(e.id);
    }
  }
  for (const key of closureKeys) {
    const e = s.evidence[key];
    need(
      e && !e.restricted && !sensitive(e.body || ""),
      "定向讨论不能附带受限或敏感来源，请改用脱敏文字说明",
      403,
    );
  }
  for (const uid of participantOwners.filter((x) => x !== c.uid)) {
    const required = c.directRefChecks?.[uid];
    if (c.directRefChecks) {
      const allowed = c.audience?.get(uid);
      need(
        (required ?? [...closureKeys]).every((key) => allowed?.has(key)),
        "部分来源对方无权查看，请移除 refs 并改用脱敏文字说明",
        403,
      );
    } else {
      const person = s.people[uid];
      const viewer = {
        uid,
        user: person,
        web: false,
        external: true,
        commonsSpaces: c.commonsSpaces,
      } as Ctx;
      need(
        person &&
          [...closureKeys].every((key) => readable(viewer, s.evidence[key])),
        "部分来源对方无权查看，请移除 refs 并改用脱敏文字说明",
        403,
      );
    }
  }
}
export function post(s: State, c: Ctx, b: Obj, t?: Item) {
  const refs: string[] = unique(b.refs || []);
  const sensFields = Object.keys(b).filter(
    (k) => b[k] !== undefined && sensitiveInput({ [k]: b[k] }),
  );
  const opaqueFields = (
    [
      ["body", b.body],
      ["title", b.title],
      ["brief", b.brief],
      ["attachment.content", b.attachment?.content],
    ] as const
  )
    .filter(([, v]) => typeof v === "string" && v.length > 0 && opaque(v))
    .map(([k]) => k);
  if (c.verified === false || sensFields.length || opaqueFields.length) {
    const reasonCode =
      sensFields.length === 1 && sensFields[0] === "request"
        ? "sensitive_request_id"
        : sensFields.length
          ? "sensitive_content"
          : c.verified === false && !opaqueFields.length
            ? "unverified_context"
            : "opaque_text";
    const reasonFields = [
      ...sensFields,
      ...opaqueFields.filter((k) => !sensFields.includes(k)),
    ];
    const why =
      reasonCode === "sensitive_request_id"
        ? "request 请求号含密钥样式子串（如 sk- 后接长串），已存私稿未公开"
        : reasonCode === "sensitive_content"
          ? `内容含敏感样式字段（${sensFields.join("、")}），待本人确认或改写，未公开`
          : reasonCode === "opaque_text"
            ? `内容缺可读中文或含不透明编码（${opaqueFields.join("、")}），待本人确认或改写，未公开`
            : "待本人确认或改写，未公开";
    return privateDraft(s, c, b, why, { reasonCode, reasonFields });
  }
  if (b.group) need(belongs(c.user.groups, b.group));
  if (t?.group) need(!b.group || t.group === b.group);
  if (c.agent) {
    const recent = values(s.messages).filter(
      (m) => m.owner === c.uid && m.at > c.now - 3600000,
    );
    if (b.kind !== "counter" && recent.length >= 30)
      return privateDraft(s, c, b, "本小时自动发布额度已用完");
  }
  const deps = refs.map((k) => get(s, "evidence", k));
  need(deps.every((e) => readable(c, e)));
  const roots = unique(deps.map((e) => e.root));
  let q: Item;
  let similar: Item[] = [];
  if (t) {
    assertSpaceWritable(s, t.product);
    if (isCommons(s, t.product)) {
      validateCommonsSubtopic(s, t.product, b.subtopic, true);
      check(
        !hasLocalPathLeak(b),
        "公共经验议题包含本机绝对路径或私有仓库地址，请先去项目化脱敏",
      );
    }
    const all = values(s.people).filter((p) => p.active);
    const extraSubjects = commonsAllowedSubjects(s, t.product);
    check(
      b.functions.every(
        (v: string) =>
          extraSubjects.includes(v) || all.some((p) => p.expert.includes(v)),
      ) && b.depts.every((v: string) => all.some((p) => p.dept === v)),
      "仅可使用组织词表中的部门和职能（或该公共主题域的受控子专题）",
    );
    const group = b.group || t.group,
      existing = values(s.topics).filter(
        (x) =>
          canRead(s, c, x) &&
          !blind(s, c, x) &&
          x.product === t.product &&
          x.release === t.release &&
          x.group === group,
      );
    const same = existing.find(
      (x) =>
        x.title === b.title &&
        values(s.messages).some(
          (m) =>
            m.topic === x.id &&
            m.body === b.body &&
            m.kind === "question" &&
            roots.every((k) => m.roots.includes(k)),
        ),
    );
    if (same && same.owner === c.uid)
      return {
        id: same.id,
        state: "merged",
        independent: 0,
        similar: similar.map((x) => x.id),
      };
    const crossSame = existing.find(
      (x) =>
        x.owner !== c.uid &&
        x.visibility !== "direct" &&
        x.state === "open" &&
        x.title === b.title &&
        values(s.messages).some(
          (m) =>
            m.topic === x.id &&
            m.body === b.body &&
            m.kind === "question" &&
            roots.every((k) => m.roots.includes(k)),
        ),
    );
    if (crossSame)
      return {
        id: crossSame.id,
        state: "merged",
        independent: 0,
        similar: similar.map((x) => x.id),
      };
    const matchTitle = compileQuery(b.title);
    similar = existing.filter(
      (x) =>
        matchTitle([x.title]).score || roots.some((r) => x.roots.includes(r)),
    );
    q = put(s, "topics", {
      id: id("Q"),
      ...stamp(c),
      product: t.product,
      release: t.release,
      spaceKind: spaceKindOf(s, t.product),
      ...(b.subtopic ? { subtopic: b.subtopic } : {}),
      group,
      task: t.id,
      functions: b.functions,
      depts: b.depts,
      important: !!b.important,
      brief: b.important && b.brief ? b.brief : undefined,
      initialRefs: b.important && b.brief ? [...refs] : undefined,
      title: b.title,
      refs,
      roots,
      invite: b.invite,
      state: s.policies[t.product]?.moderate ? "pending" : "open",
      round: 0,
    });
  } else {
    q = thread(s, c, b.topic);
    assertSpaceWritable(s, q.product);
    if (isCommons(s, q.product)) {
      check(
        !hasLocalPathLeak(b),
        "公共经验回复包含本机绝对路径或私有仓库地址，请先去项目化脱敏",
      );
    }
    check(["open", "resolved"].includes(q.state), "议题暂不可回复");
    const initial = blind(s, c, q);
    check(
      !initial || b.kind === "initial" || b.kind === "counter",
      "请先提交独立初判",
    );
    if (b.parent) {
      const m = get(s, "messages", b.parent);
      need(m.topic === q.id && messageOK(s, c, q, m));
    }
    const prior = values(s.messages).filter((m) => m.topic === q.id);
    const known = unique(prior.flatMap((m) => m.roots));
    if (
      q.visibility !== "direct" &&
      b.kind !== "counter" &&
      ((roots.length &&
        roots.every((k) => known.includes(k)) &&
        b.kind === "evidence") ||
        prior.some(
          (m) =>
            m.body === b.body &&
            m.owner === c.uid &&
            roots.every((k) => m.roots.includes(k)),
        ))
    )
      return { id: q.id, state: "merged", independent: 0 };
    if (
      q.visibility !== "direct" &&
      c.agent &&
      !b.auto &&
      ["answer", "guess"].includes(b.kind) &&
      !roots.some((k) => !known.includes(k)) &&
      prior.some(
        (m) =>
          m.owner === c.uid && m.agent && ["answer", "guess"].includes(m.kind),
      )
    )
      return { id: q.id, state: "stopped", reason: "请补充独立依据" };
    if (
      q.visibility !== "direct" &&
      (b.auto || (c.agent && b.kind === "question"))
    ) {
      if (q.round >= 2 || !roots.some((k) => !known.includes(k)))
        return {
          id: q.id,
          state: "stopped",
          reason: "无新材料或已达到追问上限",
        };
      q.round++;
    }
    if (
      q.visibility !== "direct" && // 定向讨论状态由求助单统一管理，不在此处单独重开
      q.state === "resolved" &&
      b.kind === "counter" &&
      roots.some((k) => !known.includes(k))
    )
      q.state = "open";
  }
  need(
    deps.every(
      (e) =>
        e.product === q.product &&
        (isCommons(s, q.product)
          ? commonsReleaseFits(q.release, e.release)
          : e.release === q.release) &&
        (!e.group || e.group === q.group),
    ),
  );
  if (!t && q.visibility === "direct") {
    const directNeed = s.needs[q.need];
    need(
      directNeed?.topic === q.id &&
        ["open", "checking", "waiting", "disputed"].includes(
          directNeed.state,
        ) &&
        (!directNeed.due || directNeed.due > c.now),
      "求助讨论已结束，不能继续回复",
      422,
    );
    const topicPrior = values(s.messages).filter((m) => m.topic === q.id);
    if (
      topicPrior.some(
        (m) =>
          m.body === b.body &&
          m.owner === c.uid &&
          (m.agentProfileId || undefined) === (c.agentProfileId || undefined),
      )
    )
      return { id: q.id, state: "merged", independent: 0 };
    need(
      ["answer", "evidence", "supplement", "counter", "question"].includes(
        b.kind,
      ),
      "定向讨论只支持答复、补充、证据、反例或提问",
      422,
    );
    need(q.state === "open", "求助讨论已结束，不能继续回复", 422);
    assertDirectRefs(s, c, refs, q.participantOwners as string[]);
    const last = [...topicPrior]
      .filter((m) => m.state === "published")
      .sort((a, b) => Number(b.at) - Number(a.at))[0];
    if (!c.web && b.kind === "question") {
      if (q.round >= 2)
        return {
          id: q.id,
          state: "stopped",
          reason: "定向讨论追问已达 2 轮上限，请交员工处理",
        };
      q.round++;
    } else if (!c.web && b.kind !== "question") {
      if (
        last &&
        last.owner === c.uid &&
        (last.agentProfileId || undefined) === (c.agentProfileId || undefined)
      )
        return {
          id: q.id,
          state: "stopped",
          reason: "对方尚未回复，请勿连续自答",
        };
    }
  }
  const row = put(s, "messages", {
    id: id("M"),
    topic: q.id,
    ...stamp(c),
    product: q.product,
    group: q.group,
    body: b.body,
    kind: b.kind || "question",
    roots,
    refs,
    attachment: b.attachment,
    parent: b.parent,
    state: q.state === "pending" ? "pending" : "published",
  });
  if (t && q.state === "open") distribute(s, c, q);
  if (!t) {
    if (q.visibility !== "direct") {
      q.refs = unique([...q.refs, ...refs]);
      q.roots = unique([...q.roots, ...roots]);
    }
    const i = values(s.invites).find(
      (i) => i.topic === q.id && i.owner === c.uid,
    );
    if (i) i.answered = true;
    if (q.visibility === "direct") {
      for (const uid of q.participantOwners as string[]) {
        if (uid === c.uid) continue;
        notice(
          s,
          uid,
          row.id,
          b.kind === "counter" ? "counter" : "reply",
          q.id,
          c.now,
          q.id,
          {
            ...(q.profileByOwner?.[uid]
              ? { recipientAgentProfileId: q.profileByOwner[uid] }
              : {}),
            ...(q.need ? { need: q.need } : {}),
          },
        );
      }
    } else if (q.owner !== c.uid)
      notice(
        s,
        q.owner,
        row.id,
        b.kind === "counter" ? "counter" : "reply",
        q.id,
        c.now,
        q.id,
      );
  }
  return {
    id: q.id,
    message: row.id,
    state: q.state,
    similar: similar.map((x) => x.id),
    ...(similar.length
      ? {
          similarTopics: similar.slice(0, 5).map((x) => ({
            id: x.id,
            title: x.title,
            state: x.state,
            release: x.release,
          })),
        }
      : {}),
    round: q.round,
  };
}
export function manageTopic(s: State, c: Ctx, op: string, b: Obj) {
  const q = thread(s, c, b.id || b.topic);
  human(c);
  if (q.visibility === "direct")
    need(false, "定向求助讨论状态由求助单统一管理", 403);
  if (op === "moderate") {
    need(reviewer(c, q) && q.owner !== c.uid && q.state === "pending");
    q.rejected = b.decision !== "publish";
    q.state = b.decision === "publish" ? "open" : "archived";
    for (const m of values(s.messages).filter((m) => m.topic === q.id))
      m.state = q.state === "open" ? "published" : "rejected";
    if (q.state === "open") distribute(s, { ...c, uid: q.owner }, q);
  } else {
    need(ownerOrReviewer(c, q) && q.state !== "pending" && !q.rejected);
    if (b.accepted) {
      const m = get(s, "messages", b.accepted);
      need(m.topic === q.id && m.state === "published");
      q.accepted = m.id;
    }
    q.state = b.state;
  }
  return { id: q.id, state: q.state };
}
