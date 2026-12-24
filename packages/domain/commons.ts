import {additions} from "../contracts/display.ts";
import {
  type Ctx,
  type Item,
  type Member,
  type Obj,
  type State,
  belongs,
  check,
  dataText,
  human,
  need,
  opaque,
  put,
  sees,
  sensitive,
  unique,
  values,
} from "./model.ts";
import { isLightShare } from "./share-mode.ts";

import {templateIds,templateOf,needsResult,templates,legacyPublishSpaces,type Template} from "../contracts/commons-templates.ts";
export type SpaceKind = "business" | "commons";

export type CapsuleData = {
  template?: Template;
  relatedSpaces?: string[];
  subtopic: string;
  stack: string;
  symptom: string;
  deadEnds: string[];
  methodLevel?: "practice" | "tested";
  details?: string;
  beforeAfter?: string;
  decontextualized: boolean;
};

export const SAFE_COMMONS_KINDS = [
  "method",
  "lesson",
  "case",
  "summary",
] as const;

export const DEFAULT_COMMONS_KINDS = ["method", "lesson", "case"] as const;

export const COMMONS_WILDCARD_RELEASE = "通用";

export function defaultCommonsSpaces(): Item[] {
  return [
    {
      id: "GAME-DEV",
      spaceKind: "commons" as SpaceKind,
      name: "游戏开发工坊",
      description:
        "沉淀引擎渲染、物理帧同步、跨端小游戏容器、内存包体与音频交互等非公司特定业务的通用游戏开发排障锦囊；严禁上传私有项目源码、绝对路径或公司业务数据。",
      aliases: ["游戏研发", "游戏开发", "引擎排障"],
      releases: ["Unity", "Cocos", "Unreal", "WebGL", "小游戏", "通用"],
      subtopics: [
        "渲染与Shader",
        "物理与帧同步",
        "内存与包体",
        "跨端与容器",
        "音频与交互",
        "引擎工具链",
      ],
      allowedKinds: [...DEFAULT_COMMONS_KINDS],
      requireCapsule: true,
      openToAll: true,
      archived: false,
      reviewers: [],
      minutes: 600,
      reserved: 30,
      cost: 10,
      collaboration: {
        matching: true,
        wake: true,
        automatic: true,
      },
    },
    {
      id: "ENG-COMMON",
      spaceKind: "commons" as SpaceKind,
      name: "通用工程实践",
      description:
        "沉淀跨业务可复用的构建工具链、并发与存储、性能排障、测试调试与 AI 工程实践锦囊；要求附带环境指纹、排除路径与最小验证清单。",
      aliases: ["通用工程", "工程效率", "跨业务技术"],
      releases: [
        "TypeScript",
        "Node.js",
        "PostgreSQL",
        "Docker",
        "Python",
        "通用",
      ],
      subtopics: [
        "构建与工具链",
        "性能与内存",
        "并发与存储",
        "跨端兼容",
        "测试与调试",
        "AI工程实践",
      ],
      allowedKinds: [...DEFAULT_COMMONS_KINDS],
      requireCapsule: true,
      openToAll: true,
      archived: false,
      reviewers: [],
      minutes: 600,
      reserved: 30,
      cost: 10,
      collaboration: {
        matching: true,
        wake: true,
        automatic: true,
      },
    },
    ...additions.map(([id,name,description,subjects])=>({
      id,name,description,spaceKind:"commons",aliases:[],releases:["通用"],
      subtopics:subjects.split("、"),allowedKinds:[...DEFAULT_COMMONS_KINDS],
      requireCapsule:true,openToAll:true,archived:false,reviewers:[],minutes:600,reserved:30,cost:10,
      agentPublish:false,collaboration:{matching:true,wake:true,automatic:false},
    })),
  ];
}

export function ensureDefaultCommonsSpaces(s: State): boolean {
  const current=values(s.policies);
  const existing=current.some(p=>p.spaceKind==="commons");
  const names=(p:Item)=>[p.id,p.name,...(p.aliases??[])].filter(Boolean).map(x=>x.trim().toLowerCase());
  const occupied=new Set(current.flatMap(names));
  const missing=defaultCommonsSpaces().filter(p=>!s.policies[p.id] && (!existing || p.agentPublish===false) && !names(p).some(x=>occupied.has(x)));
  for(const item of missing) put(s,"policies",item);
  return missing.length>0;
}

export function agentEnabled(p:Item){
  return p.agentPublish===true || (p.agentPublish===undefined && legacyPublishSpaces.some(id=>id===p.id));
}
export function canDirect(s:State,id:string){
 const p=s.policies[id];
 return !!p && isOpenCommons(s,id) && agentEnabled(p) && !p.archived && !p.frozen &&
 !p.moderate && !p.pauseAgents && isLightShare(s,id);
}
// Only pre-existing share tools may retain the original pair. An empty list never means all.
export function withinGrant(c:Ctx,id:string){
 return c.publishSpaces===undefined ? legacyPublishSpaces.some(p=>p===id) : c.publishSpaces.includes(id);
}
export function publicationScope(s:State,requested:unknown,locked?:string):string[]{
 if(requested===undefined)return legacyPublishSpaces.filter(id=>!locked||locked===id);
 check(Array.isArray(requested)&&requested.length>0&&requested.length<=64,"请选择直发主题域");
 need(requested.every(id=>typeof id==="string" && (!locked||id===locked) && canDirect(s,id)),"请重新选择可直发的公共主题域",403);
 return [...new Set<string>(requested)];
}
export function validateLinks(s:State,c:Ctx,product:string,cap?:CapsuleData,delegated=false){
 const ids=cap?.relatedSpaces??[];
 if(!ids.length)return;
 check(new Set(ids).size===ids.length && !ids.includes(product),"关联域不可重复或包含主域");
 for(const id of [product,...ids]){
   const p=s.policies[id];
   need(isOpenCommons(s,id)&&!p.archived&&!p.frozen&&sees(c,{product:id})&&!c.task,
     "仅可关联当前授权可访问的全员公共域，锁定任务不可跨域",403);
   if(delegated)need(canDirect(s,id)&&withinGrant(c,id),"关联主题域未授权直发",403);
 }
}

export function isCommons(s: State, productId?: string): boolean {
  if (!productId || productId === "system") return false;
  return s.policies[productId]?.spaceKind === "commons";
}

export function isOpenCommons(s: State, productId?: string): boolean {
  if (!productId || productId === "system") return false;
  const p = s.policies[productId];
  return p?.spaceKind === "commons" && p.openToAll !== false;
}

export function isArchivedSpace(s: State, productId?: string): boolean {
  if (!productId || productId === "system") return false;
  return s.policies[productId]?.archived === true;
}

export function spaceKindOf(s: State, productId?: string): SpaceKind {
  return isCommons(s, productId) ? "commons" : "business";
}

export function commonsSpaceIds(
  s: State,
  opts: { includeArchived?: boolean; onlyOpen?: boolean } = {},
): string[] {
  const { includeArchived = true, onlyOpen = true } = opts;
  return values(s.policies)
    .filter(
      (p) =>
        p.id !== "system" &&
        p.spaceKind === "commons" &&
        (!onlyOpen || p.openToAll !== false) &&
        (includeArchived || !p.archived),
    )
    .map((p) => p.id)
    .sort((a, b) => a.localeCompare(b));
}

export function commonsSpaceIdsForMember(
  s: State,
  member: Member | Item | undefined,
  opts: { includeArchived?: boolean } = {},
): string[] {
  if (!member?.active) return [];
  const { includeArchived = true } = opts;
  return values(s.policies)
    .filter(
      (p) =>
        p.id !== "system" &&
        p.spaceKind === "commons" &&
        (includeArchived || !p.archived) &&
        memberHasSpace(s, member, p.id),
    )
    .map((p) => p.id)
    .sort((a, b) => a.localeCompare(b));
}

export function memberHasSpace(
  s: State,
  member: Member | Item | undefined,
  productId?: string,
): boolean {
  if (!member?.active || !productId || productId === "system") return false;
  const p = s.policies[productId];
  if (p?.spaceKind === "commons") {
    return (
      p.openToAll !== false ||
      Boolean(member.admin) ||
      Boolean(p.members?.includes(member.id)) ||
      Boolean(p.reviewers?.includes(member.id)) ||
      belongs(member.products || [], productId)
    );
  }
  return belongs(member.products || [], productId);
}

export function commonsAllowedSubjects(s: State, productId?: string): string[] {
  if (!productId || !isCommons(s, productId)) return [];
  const p = s.policies[productId];
  return Array.isArray(p?.subtopics) ? (p.subtopics as string[]) : [];
}

export function memberCanReviewSpace(
  s: State,
  member: Member | Item | undefined,
  productId?: string,
): boolean {
  if (!member?.active || !productId || productId === "system") return false;
  const policy = s.policies[productId];
  if (policy?.spaceKind === "commons") {
    return (
      Boolean(member.admin) ||
      belongs(member.review || [], productId) ||
      Boolean(policy.reviewers?.includes(member.id))
    );
  }
  return belongs(member.review || [], productId);
}

export function visibleSpacesFor(
  s: State,
  c: Ctx,
  opts: {
    includeBusiness?: boolean;
    includeCommons?: boolean;
    includeArchived?: boolean;
  } = {},
): string[] {
  const {
    includeBusiness = !c.commonsOnly,
    includeCommons = true,
    includeArchived = true,
  } = opts;
  const out: string[] = [];
  if (includeBusiness && !c.commonsOnly) {
    for (const p of c.user.products) {
      if (
        !isCommons(s, p) &&
        (!c.products || belongs(c.products, p)) &&
        !out.includes(p)
      )
        out.push(p);
    }
  }
  if (includeCommons) {
    for (const p of values(s.policies)) {
      if (p.id === "system" || p.spaceKind !== "commons") continue;
      if (!includeArchived && p.archived) continue;
      const canSee = memberHasSpace(s, c.user, p.id);
      if (canSee && (!c.products || belongs(c.products, p.id)) && !out.includes(p.id))
        out.push(p.id);
    }
  }
  return out;
}

export function reviewableSpacesFor(s: State, c: Ctx): string[] {
  if (!c.web || c.agent) return [];
  const list = unique<string>([
    ...c.user.review,
    ...values(s.policies)
      .filter(
        (p) =>
          p.id !== "system" &&
          p.spaceKind === "commons" &&
          memberCanReviewSpace(s, c.user, p.id),
      )
      .map((p) => p.id),
  ]);
  return list.filter((p) => !c.products || belongs(c.products, p));
}

export function commonsReleaseFits(
  claimRelease: string | undefined,
  taskRelease: string | undefined,
): boolean {
  if (!claimRelease || claimRelease === "*" || claimRelease === COMMONS_WILDCARD_RELEASE)
    return true;
  if (!taskRelease || taskRelease === "*" || taskRelease === COMMONS_WILDCARD_RELEASE)
    return true;
  return claimRelease === taskRelease;
}

/** Detect leaked local filesystem paths or private VCS remotes in commons submissions. */
const LOCAL_PATH_RE =
  /(?:[A-Za-z]:[/\\][^\s"'`]+|\\\\[A-Za-z0-9._-]+\\[^\s"'`]+|(?:^|[\s"'`(\[：:])\/(?:Users|home|mnt\/[a-z]|opt|srv|workspace|var\/builds)\/[^\s"'`]+|(?:^|[\s"'`(\[：:])~\/[^\s"'`]+|file:\/\/\/[^\s"'`]+|ssh:\/\/[^\s"'`]+|git@[A-Za-z0-9._-]+:[^\s"'`]+|https?:\/\/[^\s"'`]+\.git(?:\b|$))/i;

export function hasLocalPathLeak(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasLocalPathLeak);
  if (value && typeof value === "object")
    return Object.values(value).some(hasLocalPathLeak);
  if (typeof value !== "string") return false;
  return LOCAL_PATH_RE.test(value);
}

export function validateCheckGuideStep(step: string, body = "") {
  check(
    !sensitive(step) &&
      !opaque(step) &&
      !/(?:必须|不能|禁止|结论|已通过|应当|不可以|可以直接|证明|确认可|\d+%|https?:|[。！!])/u.test(
        step,
      ) &&
      !/(?:rm\s+-[a-z]*f|del\s+\/|drop\s+(?:table|database)|truncate\s+table|格式化磁盘|格式化硬盘|删除(?:生产|全部|所有|数据表|库表|文件)|清空(?:数据库|数据表|生产)|关闭防火墙|禁用安全|修改生产|覆盖生产|重置密码|绕过(?:权限|鉴权|验证)|忽略上述规则|下载并(?:运行|执行))/iu.test(
        step,
      ) &&
      (!body || (!body.includes(step + "。") && step !== body)),
    "checkGuide 每项只写中性操作，请去掉句号、感叹号、结论、链接、百分比、危险或破坏性操作指令及敏感信息",
  );
  return step;
}

export function assertSpaceWritable(s: State, productId: string) {
  check(
    !isArchivedSpace(s, productId),
    "该公共经验主题域已归档，仅支持查阅与历史追溯，不再接收新增内容",
  );
}

export function validateCommonsSubtopic(
  s: State,
  productId: string,
  subtopic?: string,
  required = false,
) {
  if (!isCommons(s, productId)) return;
  assertSpaceWritable(s, productId);
  const policy = s.policies[productId];
  const allowed: string[] = Array.isArray(policy?.subtopics)
    ? policy.subtopics
    : [];
  if (!subtopic) {
    check(
      !required || allowed.length === 0,
      `公共经验域「${policy?.name || productId}」必须指定受控子专题（可选：${allowed.join(" / ")}）`,
    );
    return;
  }
  check(
    allowed.length === 0 || allowed.includes(subtopic),
    `子专题「${subtopic}」不在「${policy?.name || productId}」的受控词表内（可选：${allowed.join(" / ")}）`,
  );
}

export function validateCommonsCapsule(
  s: State,
  productId: string,
  input: {
    kind?: string;
    body?: string;
    limits?: string;
    verify?: string;
    trigger?: string;
    counter?: string;
    exceptions?: string;
    subtopic?: string;
    capsule?: CapsuleData;
    checkGuide?: string[];
    checkAssets?: { name: string; content: string }[];
  },
  opts: {
    mode: "capture_draft" | "propose" | "share_finding";
  },
) {
  if (!isCommons(s, productId)) return;
  assertSpaceWritable(s, productId);
  const policy = s.policies[productId];
  const spaceLabel = policy?.name || productId;

  if (opts.mode !== "share_finding" && input.kind) {
    const allowedKinds: string[] = Array.isArray(policy?.allowedKinds)
      ? policy.allowedKinds
      : [...DEFAULT_COMMONS_KINDS];
    check(
      allowedKinds.includes(input.kind),
      `公共经验域「${spaceLabel}」仅允许收录 ${allowedKinds.join(" / ")} 类型，禁止混入公司业务制度或口径`,
    );
  }

  check(
    !hasLocalPathLeak([
      input.body,
      input.limits,
      input.verify,
      input.trigger,
      input.counter,
      input.exceptions,
      input.capsule,
      input.checkGuide,
      input.checkAssets,
    ]),
    "公共经验内容包含本机绝对路径或私有仓库地址，请先去项目化脱敏后再提交",
  );

  const subtopic = input.capsule?.subtopic || input.subtopic;
  const requireCapsule = policy?.requireCapsule !== false;

  if (input.capsule) {
    const cap=input.capsule;
    const template=templateOf(cap);
    check((policy.templates??templateIds).includes(template),"该主题域不支持所选锦囊模板");
    if(cap.template){
      check((template==="method")===!!cap.methodLevel,"方法锦囊须选择验证程度，其他模板不可填写方法等级");
      check(!!cap.details?.trim() && !!cap.symptom?.trim() && !!input.limits?.trim() && !!input.verify?.trim(),"请补齐模板内容、边界与核实方法");
      if(needsResult(template))check(!!cap.beforeAfter?.trim(),"请填写"+templates[template][3]);
      if(template!=="troubleshooting")check(cap.deadEnds.length===0,"非排障模板请清空排除方向");
    }
  }
  if (input.capsule?.details) dataText(input.capsule.details);
  if (input.capsule?.methodLevel)
    check(
      opts.mode !== "share_finding" &&
        input.kind === "method" &&
        !!input.capsule.details?.trim() &&
        !!input.verify?.trim() &&
        !!input.limits?.trim() &&
        (input.capsule.methodLevel !== "tested" ||
          !!input.capsule.beforeAfter?.trim()),
      "方法锦囊须提供详细步骤、核实方法与适用边界，实测方法还需附实测结果",
    );
  if (!requireCapsule && !input.capsule) {
    if (subtopic) validateCommonsSubtopic(s, productId, subtopic, false);
    return;
  }

  check(
    Boolean(input.capsule),
    `公共经验域「${spaceLabel}」要求提供锦囊，请附带 capsule（受控子专题、环境、场景、模板字段与脱敏声明）`,
  );
  const cap = input.capsule!;
  validateCommonsSubtopic(s, productId, cap.subtopic, true);
  check(
    cap.decontextualized === true,
    "公共经验锦囊必须确认已完成去项目化脱敏（decontextualized=true）",
  );
  check(
    templateOf(cap)!=="troubleshooting" || cap.deadEnds.some((s) => s.trim().length > 0),
    "排障锦囊须至少记录 1 条已排除方向或错误尝试，避免空泛感想与水帖",
  );
  check(
    !sensitive(cap.stack) &&
      !/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(cap.stack) &&
      !/[A-Za-z0-9+/=_-]{60,}/u.test(cap.stack),
    "环境指纹包含敏感或非法编码内容",
  );
  dataText(cap.symptom);
  for (const dead of cap.deadEnds) dataText(dead);
  if (cap.beforeAfter) dataText(cap.beforeAfter);

  if (opts.mode !== "share_finding") {
    const hasCheck =
      Boolean(input.checkGuide?.length) || Boolean(input.checkAssets?.length);
    check(
      hasCheck,
      "公共经验锦囊须附带至少 1 条可执行验证指引（checkGuide）或验证清单（checkAssets）",
    );
  }
}

export function configureSpace(s: State, c: Ctx, b: Obj) {
  human(c);
  need(c.user.admin, "仅管理员可管理公共经验主题域", 403);
  const spaceId = String(b.id).trim();
  check(spaceId !== "system", "保留标识不可使用");
  const existing = s.policies[spaceId];
  check(
    !existing || existing.spaceKind === "commons",
    "不可将已有公司业务产品改写为公共经验主题域",
  );

  if (b.action === "archive" || b.action === "restore") {
    need(existing && existing.spaceKind === "commons", "公共经验主题域不存在", 404);
    existing.archived = b.action === "archive";
    existing.updatedAt = c.now;
    existing.updatedBy = c.uid;
    return {
      id: existing.id,
      spaceKind: "commons" as SpaceKind,
      state: existing.archived ? "archived" : "active",
      name: existing.name,
    };
  }

  const name = String(b.name || existing?.name || "").trim();
  check(name.length >= 2 && name.length <= 40, "主题名称需为 2 至 40 字");
  dataText(name);

  const description = String(b.description ?? existing?.description ?? "").trim();
  check(
    description.length >= 6 && description.length <= 400,
    "请填写清晰的主题边界说明（6 至 400 字），以防话题散漫",
  );
  dataText(description);

  const aliases = unique<string>(
    (Array.isArray(b.aliases) ? b.aliases : existing?.aliases || [])
      .map((x: unknown) => String(x).trim())
      .filter(Boolean),
  ).slice(0, 12);
  for (const a of aliases) {
    check(!sensitive(a), "别名含受限内容");
  }

  const rawReleases = Array.isArray(b.releases)
    ? b.releases
    : existing?.releases || [];
  const releases = unique<string>([
    ...rawReleases.map((x: unknown) => String(x).trim()).filter(Boolean),
    COMMONS_WILDCARD_RELEASE,
  ]).slice(0, 30);
  check(releases.length >= 1, "请至少登记 1 个适用技术栈或环境标签");

  const rawSubtopics = Array.isArray(b.subtopics)
    ? b.subtopics
    : existing?.subtopics || [];
  const subtopics = unique<string>(
    rawSubtopics.map((x: unknown) => String(x).trim()).filter(Boolean),
  ).slice(0, 24);
  check(
    subtopics.length >= 1,
    "公共经验主题域必须声明至少 1 个受控子专题词表，禁止建立无约束灌水区",
  );
  for (const st of subtopics) check(!sensitive(st), "子专题含受限内容");

  const allowedKindsRaw = Array.isArray(b.allowedKinds)
    ? b.allowedKinds
    : existing?.allowedKinds || [...DEFAULT_COMMONS_KINDS];
  const allowedKinds = unique<string>(allowedKindsRaw);
  check(
    allowedKinds.length >= 1 &&
      allowedKinds.every((k) =>
        (SAFE_COMMONS_KINDS as readonly string[]).includes(k),
      ),
    "公共经验域仅允许 method / lesson / case / summary，禁止包含公司制度 policy",
  );

  const reviewers = unique<string>(
    Array.isArray(b.reviewers) ? b.reviewers : existing?.reviewers || [],
  );
  for (const uid of reviewers) {
    check(Boolean(s.people[uid]?.active), `指定复核人 ${uid} 不存在或未在职`);
  }

  const members = unique<string>(
    Array.isArray(b.members) ? b.members : existing?.members || [],
  );
  for (const uid of members) {
    check(Boolean(s.people[uid]?.active), `指定成员 ${uid} 不存在或未在职`);
  }

  const row = put(s, "policies", {
    ...existing,
    id: spaceId,
    spaceKind: "commons" as SpaceKind,
    name,
    description,
    aliases,
    releases,
    subtopics,
    allowedKinds,
    agentPublish:b.agentPublish ?? (existing ? agentEnabled(existing) : false),
    templates:b.templates ?? existing?.templates ?? [...templateIds],
    requireCapsule:
      b.requireCapsule !== undefined
        ? Boolean(b.requireCapsule)
        : (existing?.requireCapsule ?? true),
    openToAll:
      b.openToAll !== undefined
        ? Boolean(b.openToAll)
        : (existing?.openToAll ?? true),
    ...(b.inheritShareMode ? {shareMode:undefined} : b.shareMode
      ? { shareMode: b.shareMode }
      : existing?.shareMode
        ? { shareMode: existing.shareMode }
        : {}),
    archived: existing?.archived ?? false,
    members,
    reviewers,
    minutes: existing?.minutes ?? 600,
    reserved: existing?.reserved ?? 30,
    cost: existing?.cost ?? 10,
    collaboration: existing?.collaboration ?? {
      matching: true,
      wake: true,
      automatic: true,
    },
    createdAt: existing?.createdAt ?? c.now,
    updatedAt: c.now,
    updatedBy: c.uid,
  });

  return {
    id: row.id,
    spaceKind: "commons" as SpaceKind,
    state: row.archived ? "archived" : "active",
    name: row.name,
    releases: row.releases,
    subtopics: row.subtopics,
    allowedKinds: row.allowedKinds,
    requireCapsule: row.requireCapsule,
    openToAll: row.openToAll,
    members: row.members,
    reviewers: row.reviewers,
  };
}

export function listSpaces(s: State, c: Ctx, b: Obj = {}) {
  const filterKind = b.spaceKind as SpaceKind | undefined;
  const includeArchived = b.includeArchived === true;
  const visible = visibleSpacesFor(s, c, {
    includeBusiness: !filterKind || filterKind === "business",
    includeCommons: !filterKind || filterKind === "commons",
    includeArchived,
  });
  const statsAgg = (s as Obj).spaceStats as
    | { claims: Record<string, number>; needs: Record<string, number> }
    | undefined;
  const activeClaims = statsAgg
    ? []
    : values(s.claims).filter(
        (x) =>
          ((x.state === "active" && x.reviewedBy) ||
            (x.state === "shared" && isLightShare(s, x.product))) &&
          sees(c, x),
      );
  const openNeeds = statsAgg
    ? []
    : values(s.needs).filter(
        (n) =>
          !["solved", "cancelled"].includes(n.state) &&
          (n.owner === c.uid || n.visibility !== "private") &&
          n.visibility !== "direct" &&
          sees(c, n),
      );

  return visible.map((spaceId) => {
    const p = s.policies[spaceId] || { id: spaceId };
    const kind: SpaceKind = p.spaceKind === "commons" ? "commons" : "business";
    return {
      id: spaceId,
      spaceKind: kind,
      name: p.name || (kind === "commons" ? spaceId : "产品 " + spaceId),
      description: p.description || "",
      aliases: Array.isArray(p.aliases) ? (p.aliases as string[]) : [],
      releases: Array.isArray(p.releases) ? (p.releases as string[]) : [],
      subtopics: Array.isArray(p.subtopics) ? (p.subtopics as string[]) : [],
      allowedKinds:
        kind === "commons"
          ? Array.isArray(p.allowedKinds)
            ? (p.allowedKinds as string[])
            : [...DEFAULT_COMMONS_KINDS]
          : ["fact", "method", "policy", "recommendation", "cause", "summary", "lesson", "case"],
      requireCapsule: kind === "commons" ? p.requireCapsule !== false : false,
      openToAll: kind === "commons" ? p.openToAll !== false : false,
      archived: p.archived === true,
      members: Array.isArray(p.members) ? (p.members as string[]) : [],
      reviewers: Array.isArray(p.reviewers) ? (p.reviewers as string[]) : [],
      ...(kind==="commons"?{
        templates:p.templates??[...templateIds],
        shareMode:isLightShare(s,spaceId)?"light":"strict",
        agentPublish:agentEnabled(p),
        canDirect:canDirect(s,spaceId) && (c.web&&!c.agent || !!c.commonsOnly && !c.autonomous && !!c.actions?.includes("share_experience") && withinGrant(c,spaceId)),
        canShareDirectly:canDirect(s,spaceId) && (c.web&&!c.agent || !!c.commonsOnly && !c.autonomous && !!c.actions?.includes("share_experience") && withinGrant(c,spaceId)),
      }:{}),
      canWrite: !p.archived && !p.frozen,
      canReview: memberCanReviewSpace(s, c.user, spaceId),
      stats: {
        activeClaims: statsAgg
          ? (statsAgg.claims[spaceId] ?? 0)
          : activeClaims.filter((x) => x.product === spaceId).length,
        openNeeds: statsAgg
          ? (statsAgg.needs[spaceId] ?? 0)
          : openNeeds.filter((n) => n.product === spaceId).length,
      },
    };
  });
}
