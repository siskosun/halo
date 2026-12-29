export type TrafficInfo = {
  uid: string;
  level: keyof typeof import("./traffic.ts").levelNames;
  until?: number;
  appeal?: { at: number; reason: string };
  review?: { at: number; reason: string };
  history: {
    at: number;
    level: keyof typeof import("./traffic.ts").levelNames;
    reason: string;
  }[];
  summary: { count: number; byReason: Record<string, number> };
  sent: number;
  auto: number;
  urgent: number;
  received: number;
};
export type SpaceKind = "business" | "commons";
export type CapsuleData = import("../domain/commons.ts").CapsuleData;
export type DirectoryStatus =
  import("../domain/directory-status.ts").DirectoryStatus;
export type SpaceSummary = {
  id: string;
  spaceKind: SpaceKind;
  name: string;
  description: string;
  aliases: string[];
  releases: string[];
  subtopics: string[];
  allowedKinds: string[];
  templates?: import("./commons-templates.ts").Template[];
  agentPublish?: boolean;
  canDirect?: boolean;
  canShareDirectly?: boolean;
  shareMode?: "strict" | "light";
  requireCapsule: boolean;
  openToAll: boolean;
  archived: boolean;
  reviewers: string[];
  canWrite: boolean;
  canReview: boolean;
  stats: {
    activeClaims: number;
    /** list_spaces only. Includes cross-listed public cards. Null when source checks are unavailable. */
    discoverableClaims?: number | null;
    openNeeds: number;
  };
};
export type Address = { id: string; product: string; release: string };
export type Task = Address & {
  stage?: string;
  purpose?: string;
  workState?: string | null;
  at?: number;
  title: string;
  group?: string;
  spaceKind?: SpaceKind;
};
export type Topic = Address & {
  title: string;
  depts: string[];
  functions: string[];
  subtopic?: string;
  spaceKind?: SpaceKind;
  state: string;
  at: number;
  owner: string;
  important: boolean;
  blind: boolean;
  group?: string;
  visibility?: string;
  need?: string;
  mergedInto?: string;
};
export type Notice = {
  round?: number;
  conditionRevision?: number;
  claimRevision?: number;
  cursor?: number;
  object?: string;
  id: string;
  kind: string;
  topic?: string;
  state: string;
  at: number;
  summary: string;
  release?: string;
  product?: string;
  linkedState?: string;
  recipientAgentProfileId?: string;
  need?: string;
  note?: string;
  myState?: string;
  domainMismatch?: boolean;
};
export type Evidence = {
  id: string;
  source: string;
  locator: string;
  body: string;
  revision: string;
  live: boolean;
  canWithdraw: boolean;
  root: string;
  voucherStatus?: import("../domain/vouchers.ts").VoucherStatus;
  vouchers?: import("../domain/vouchers.ts").VoucherResult[];
};
export type Thread = Topic & {
  evidence: Evidence[];
  warning: boolean;
  accepted?: string;
  messages: {
    id: string;
    body: string;
    owner: string;
    at: number;
    agent?: string;
    agentProfileId?: string;
    kind: string;
    hasAttachment: boolean;
  }[];
};
export type Candidate = Address & {
  series?: string;
  version?: number;
  linkedFrom?: string;
  kind: string;
  subject: string;
  scenario?: string;
  neutralTitle?: string;
  spaceKind?: SpaceKind;
  subtopic?: string;
  stack?: string;
  depts: string[];
  functions: string[];
  reason: string;
  relation?: string;
  state?: string;
  usable?: boolean;
  taskFit?: string;
  reviewedAt?: number;
  hasDispute?: boolean;
  hasCounter?: boolean;
  blockedReason?: string;
  channel?: string;
  metric?: string;
  cohort?: string;
  shareTier?: "verified" | "shared";
  directRead?: boolean;
  body?: string;
  limits?: string;
  verify?: string;
  exceptions?: string;
  counter?: string;
  owner?: string;
  ownerName?: string;
  sharedAt?: number;
  disputeCount?: number;
  latestDispute?: string;
};
export type CommonsSearchItem = {
  id: string;
  series: string;
  product: string;
  release: string;
  subtopic?: string;
  title: string;
  shareTier: "verified" | "shared";
  hasDispute: boolean;
  can_cite: false;
  url: string;
  body?: string;
  limits?: string;
  verify?: string;
};
export type CommonsCardItem = {
  id: string;
  series: string;
  version: number;
  product: string;
  release: string;
  subtopic?: string;
  kind: string;
  shareTier: "verified" | "shared";
  hasDispute: boolean;
  hasCounter?: boolean;
  body?: string;
  limits?: string;
  verify?: string;
  title?: string;
  stack?: string;
  scenario?: string;
};
export type CommonsDeepItem = {
  id: string;
  series: string;
  version: number;
  product: string;
  subtopic?: string;
  state: string;
  shareTier: "verified" | "shared";
  hasDispute: boolean;
  directRead: boolean;
  verify?: string;
  trigger?: string;
  exceptions?: string;
  counter?: string;
  checkGuide?: string[];
  checkAssets?: {
    name: string;
    kind: "sql" | "command" | "checklist";
    content: string;
  }[];
  capsule?: CapsuleData;
  sources?: { id: string; source: string; revision: string; live: boolean }[];
};
export type CommonsBrowsePage<
  T = CommonsSearchItem | CommonsCardItem | CommonsDeepItem,
> = {
  items: T[];
  nextCursor: string | null;
  total: number;
};
export type SearchMetaPage<T> = {
  items: T[];
  truncated: boolean;
  returned: number;
  limit: number;
  hint?: string;
};
export type SearchCommonsResult =
  | CommonsSearchItem[]
  | CommonsCardItem[]
  | CommonsDeepItem[]
  | CommonsBrowsePage
  | SearchMetaPage<CommonsSearchItem | CommonsCardItem | CommonsDeepItem>;
export type Version = Address & {
  knowledgeUse?: "rule" | "snapshot" | "method";
  stage?: string;
  scopeLevel?: "personal" | "task" | "project" | "company";
  observedAt?: number;
  neutralTitle?: string;
  scenario?: string;
  spaceKind?: SpaceKind;
  subtopic?: string;
  capsule?: CapsuleData;
  body: string;
  limits: string;
  verify: string;
  trigger: string;
  counter?: string;
  exceptions?: string;
  maintainer?: string;
  reviewedBy: string;
  reviewedAt: number;
  version: number;
  state: string;
  voucherStatus?: import("../domain/vouchers.ts").VoucherStatus;
  contractCheck?: import("../domain/metrics.ts").ContractCheckResult;
};
export type Checkout =
  | {
      can_cite: true;
      issue_id: string;
      card: Version;
      voucherStatus?: import("../domain/vouchers.ts").VoucherStatus;
      contractCheck?: import("../domain/metrics.ts").ContractCheckResult;
      sources: Pick<Evidence, "source" | "locator" | "id" | "voucherStatus">[];
    }
  | {
      can_cite: false;
      next: string;
      contractCheck?: import("../domain/metrics.ts").ContractCheckResult;
    };
export type Draft = {
  revision?: number;
  id: string;
  body: string;
  topic?: string;
  why: string;
  reasonCode?: string;
  reasonFields?: string[];
  action?: string;
  fields?: Record<string, unknown>;
};
export type BitanStatus = {
  serverVersion: string;
  skillVersion: string;
  skillRevision: number;
  reportedRevision: number | null;
  publicSearchAccess: "explicit" | "legacy" | "missing";
  directHelpAccess: "explicit" | "missing";
  skillStatus: "unknown" | "current" | "update" | "ahead";
  manifest: string;
  taskLocked: boolean;
  /** For public search only, after the same grant is confirmed on a fresh connection. */
  userNotice?: string;
  missingReadTools: string[];
  reauthorizeFor: string[];
  feedbackAuthorized: boolean;
  guidance: string[];
};

export type Home = {
  bitan?: BitanStatus;
  authorization?: {
    taskLocked: boolean;
    task: string | null;
    agentProfileId: string | null;
    commonsOnly: boolean;
    autonomous: boolean;
    canRequestDirect: boolean;
    canAcceptDirect: boolean;
    canCreateTask: boolean;
  };
  subjects: string[];
  user: {
    id: string;
    name: string;
    role: string;
    products: string[];
    groups: string[];
    review: string[];
    admin: boolean;
    dept: string;
  };
  vocabulary: { functions: string[]; departments: string[] };
  catalog: {
    product: string;
    name?: string;
    spaceKind?: SpaceKind;
    description?: string;
    releases: string[];
    subtopics?: string[];
    allowedKinds?: string[];
    requireCapsule?: boolean;
    archived?: boolean;
    reviewers?: string[];
    shareMode?: "strict" | "light";
    channels?: {
      moderate: boolean;
      pauseAgents: boolean;
      pauseRelay: boolean;
      shareMode?: "strict" | "light";
    };
  }[];
  config?: {
    shareMode: "strict" | "light";
    uiMode: "full" | "pilot";
    productShareModes: Record<string, "strict" | "light">;
  };
  directoryStatus?: DirectoryStatus;
  spaces?: SpaceSummary[];
  topics: Topic[];
  directory: { id: string; name: string; role: string }[];
  tasks: Task[];
  notices: Notice[];
  noticeTotal?: number;
  grants: {
    id: string;
    actions?: string[];
    autonomous?: boolean;
    agent: string;
    agentProfileId?: string;
    publishSpaces?: string[];
    commonsOnly?: boolean;
    includeCommons?: boolean;
    task?: string;
    exp: number;
  }[];
  drafts: Draft[];
  subscriptions: { id: string; product?: string; dept?: string; fn?: string }[];
  myAgents?: AgentProfileSummary[];
  agentDirectory?: AgentProfileSummary[];
  myShares?: MyShareSummary[];
};
export type MyShareSummary = {
  id: string;
  series: string;
  version: number;
  product: string;
  release: string;
  subtopic?: string;
  title: string;
  state: string;
  shareTier: "verified" | "shared";
  task?: string;
  at: number;
  url: string;
  canWithdraw: boolean;
};
export type AgentProfileSummary = {
  id: string;
  owner: string;
  ownerName: string;
  ownerDept: string;
  nickname: string;
  avatar: string;
  tone: string;
  bio: string;
  domains: string[];
  preferredModels?: string[];
  acceptCollab: boolean;
  active: boolean;
};
export type AgentCard = AgentProfileSummary & {
  ownerRole: string;
  clients: string[];
  metrics: {
    approvedClaims: number;
    helpedPeople: number;
    reusedTasks: number;
    counterFixes: number;
    verifications: number;
    commonsCapsules?: number;
    commonsReuses?: number;
  };
  at: number;
  updatedAt: number;
  canRequestDirect?: boolean;
  requestBlockReason?: string;
  selfDomains?: string[];
  verifiedDomains?: string[];
  matchTier?: "verified_fit" | "domain_fit" | "broad_fit";
  availability?: "accepting" | "busy" | "unavailable";
  envMatch?: "exact" | "scope" | "different";
  reasons?: string[];
  gaps?: string[];
  recentAssigned?: number;
  trackRecord?: {
    verifiedTasks: number;
    reversedCount: number;
    sampleState: "none" | "thin" | "enough";
    attribution: "agent" | "employee";
  };
};
export type RecentDelta = {
  approved: number;
  reused: number;
  /** @deprecated 旧聚合（新增求助 + 未被求助引用的新增开放议题）；新代码读取 newTopics / newPendingNeeds */
  newNeeds: number;
  newTopics: number;
  newPendingNeeds: number;
  alerts: number;
};
export type ImpactGraphNodeDetail = {
  id: string;
  kind: "claim" | "evidence" | "issue";
  label: string;
  sublabel?: string;
  state?: string;
  live?: boolean;
  product?: string;
  release?: string;
  series?: string;
  version?: number;
};
export type CommunityGalaxy = {
  id: string;
  label: string;
  spaceKind?: SpaceKind;
  dimension: "product" | "dept" | "function";
  knowledgeCount: number;
  totalClaimsCount: number;
  reuseCount: number;
  /** @deprecated 旧聚合计数；请分别读取 openTopicsCount / pendingNeedsCount */
  openNeedsCount: number;
  openTopicsCount: number;
  pendingNeedsCount: number;
  alertCount: number;
  recent7d: RecentDelta;
  activeAgents: {
    id: string;
    nickname: string;
    ownerName: string;
    tone: string;
    acceptCollab: boolean;
  }[];
  planets: {
    id: string;
    label: string;
    product?: string;
    dept?: string;
    fn?: string;
    knowledgeCount: number;
    reuseCount: number;
    /** @deprecated 旧聚合计数；请分别读取 openTopicsCount / pendingNeedsCount */
    openNeedsCount: number;
    openTopicsCount: number;
    pendingNeedsCount: number;
    alertCount: number;
    recent7d: RecentDelta;
  }[];
};
export type CommunityLink = {
  from: string;
  to: string;
  weight: number;
  kind: "reuse" | "collab";
  active: boolean;
};
export type CommunityFeedItem = {
  id: string;
  kind: "approved" | "reused" | "alert" | "solved";
  at: number;
  actor: string;
  summary: string;
  product: string;
  release: string;
  series?: string;
  rev?: number;
  topicId?: string;
};
export type HelpPlazaGap = {
  id: string;
  sourceType: "need" | "topic";
  spaceKind?: SpaceKind;
  subtopic?: string;
  brief: string;
  decision: string;
  missingSummary: string;
  product: string;
  release: string;
  subject: string;
  depts: string[];
  functions: string[];
  confirmedConditions: string[];
  missingConditions: string[];
  evidenceCount: number;
  helperCount: number;
  due?: number;
  at: number;
  state: string;
  bucket: "open" | "recurring" | "partial" | "stalled" | "recentlySolved";
  recurring: boolean;
  partial: boolean;
  stalled: boolean;
  needsAsset: boolean;
  topicId?: string;
  task?: string;
  ownerName: string;
};
// 深链定位：传 need 时返回目标求助单在当前可见范围内的状态与页码，供前端定位高亮。
export type HelpPlazaFocus = {
  id: string;
  status: "open" | "solved" | "cancelled" | "hidden" | "missing" | "filtered";
  state?: string;
  bucket?: HelpPlazaGap["bucket"];
  tab?: "open" | "recentlySolved";
  index?: number;
  page?: number;
  brief?: string;
  product?: string;
};
export type HelpPlazaView = {
  counts: {
    all: number;
    open: number;
    recurring: number;
    partial: number;
    stalled: number;
    recentlySolved: number;
  };
  items: HelpPlazaGap[];
  total?: number;
  nextOffset?: number | null;
  nextCursor?: string | null;
  focus?: HelpPlazaFocus;
};
export type CommunityOpenTopic = {
  id: string;
  title: string;
  product: string;
  release: string;
  depts: string[];
  functions: string[];
  at: number;
};
export type CommunityMapView = {
  dimension: "product" | "dept" | "function";
  windowDays: number;
  stats: {
    activeAgents: number;
    validKnowledge: number;
    reusedTasks: number;
    resolvedCount: number;
    /** @deprecated 旧聚合计数；请分别读取 openTopicsCount / pendingNeedsCount */
    openGapsCount: number;
    openTopicsCount: number;
    pendingNeedsCount: number;
    alertsCount: number;
    recent7d: RecentDelta;
  };
  galaxies: CommunityGalaxy[];
  links: CommunityLink[];
  feed: CommunityFeedItem[];
  topKnowledge: {
    id: string;
    series: string;
    version: number;
    subject: string;
    scenario?: string;
    kind: string;
    product: string;
    release: string;
    reviewedAt: number;
    hasDispute: boolean;
    reuseCount: number;
  }[];
  openGaps: HelpPlazaGap[];
  openTopics: CommunityOpenTopic[];
  catalog?: {
    knowledge?: {
      id: string;
      series: string;
      version: number;
      subject: string;
      kind: string;
      product: string;
      release: string;
      depts: string[];
      functions: string[];
      subtopic?: string;
      reviewedAt: number;
      reuseCount: number;
    }[];
    reuse?: {
      task: string;
      title: string;
      claim: string;
      series?: string;
      version?: number;
      subject: string;
      product: string;
      release: string;
      at: number;
    }[];
    resolved?: {
      id: string;
      sourceType: "need" | "topic";
      brief: string;
      product: string;
      release: string;
      topicId?: string;
      at: number;
    }[];
  };
};
export type BaseSnapshot = {
  id: string;
  version: number;
  state: string;
  body: string;
  limits: string;
  verify: string;
  trigger: string;
  exceptions?: string;
  counter?: string;
  from?: number;
  until?: number;
  promote?: boolean;
  product: string;
  release: string;
  channel?: string;
  metric?: string;
  cohort?: string;
  capsule?: CapsuleData;
  refs: string[];
  sources: {
    id: string;
    source: string;
    revision: string;
    locator: string;
    live: boolean;
  }[];
};
export type ReviewItem = Version & {
  kind: string;
  topic: string;
  task: string;
  owner: string;
  refs: string[];
  checkGuide?: string[];
  baseSnapshot?: BaseSnapshot;
  authors: string[];
  parents: string[];
  mentions: string[];
  rebuts: string[];
  aliases: string[];
  from?: number;
  until?: number;
  previous?: string;
  roots: string[];
  uses?: number;
  promote: boolean;
  shareFrom: string[];
  shareDecisions: Record<string, { approved: boolean }>;
  reviewReason?: string;
  editable: boolean;
  sources: Evidence[];
};
export type ReviewQueue = {
  items: ReviewItem[];
  budgets: {
    product: string;
    minutes: number;
    reserved: number;
    remaining: number;
    queuedMinutes: number;
    waiting: number;
    used: number;
    oldest: number | null;
  }[];
  shares: (Address & {
    body: string;
    depts: string[];
    sources: string[];
    limits: string;
  })[];
  risks: { id: string; body: string; at: number }[];
  moderation: Topic[];
  disputes: {
    id: string;
    state: string;
    claim: string;
    reason: string;
    locator: string;
    ref?: string;
  }[];
  outcomes: {
    id: string;
    materialRevision: number;
    artifacts: { artifact: string; version: string }[];
    reason: string;
    proof: string;
    blockedReason?: string;
  }[];
};
export type Impact = {
  current: Record<string, number>;
  historicalVerified: number;
  contested: string[];
  counts: Record<string, number>;
  rows: (Address & {
    status: string;
    at: number;
    claim: string;
    task: string;
    cited: boolean;
    verified?: boolean;
    rejected?: boolean;
    reviewHistory?: {
      revision: number;
      verified: boolean;
      resultReason: string;
      artifacts: { artifact: string; version: string }[];
    }[];
    outcome: string;
    artifacts: { artifact: string; version: string }[];
  })[];
  effects: {
    id: string;
    action: string;
    delivery?: string;
    due: number;
    redacted?: boolean;
    target?: string;
    targetDetails?:
      | { kind: "task"; task: string }
      | { kind: "artifact"; artifact: string; version: string };
    ambiguousTarget?: boolean;
    proof?: string;
  }[];
};
export type DeliveryCheckItem = {
  issue: string;
  claim: string;
  product: string;
  release: string;
  state: "usable" | "verify" | "invalid" | "unknown";
  reason: string;
  next: string;
  link: string;
  correction?: {
    id: string;
    action: string;
    delivery?: string;
    handled: boolean;
    ownerName: string;
  };
  correctionPending: boolean;
  correctionOwnerName?: string;
};
export type DeliveryCheck = {
  checkedAt: number;
  report: { artifact: string; version: string } | null;
  reports: {
    artifact: string;
    version: string;
    registered: number;
    needsAction: number;
  }[];
  registered: number;
  needsAction: number;
  allUsable: boolean;
  truncated: boolean;
  coverage: "visible_registered_only";
  items: DeliveryCheckItem[];
};
export type Operations = {
  minutesToClear: number;
  capacity: { waiting: number };
  openCorrections: number;
  overdue: number;
  unassigned: number;
  holds: number;
  stalled: string[];
  failed: number;
  reconcile: number;
  counts: Impact["counts"];
  checked?: number | null;
  directory?: DirectoryStatus;
};
export type HistoryData = {
  versions: Version[];
  actions: { id: string; at: number; decision: string; reason: string }[];
};
export type KnowledgePageView = import("./pages.ts").KnowledgePageView;
export type FavoriteChange =
  | "new_version"
  | "disputed"
  | "withdrawn"
  | "deprecated"
  | "redacted"
  | "paused";
export type FavoriteEntry =
  | {
      id: string;
      series: string;
      savedVersion: number;
      createdAt: string;
      accessible: false;
    }
  | {
      id: string;
      series: string;
      savedVersion: number;
      currentVersion: number;
      createdAt: string;
      savedState: string;
      currentState: string;
      changes: FavoriteChange[];
      subject: string;
      product: string;
      release?: string;
      accessible: true;
    };
export type FavoritesListView = {
  items: FavoriteEntry[];
  total: number;
  limit: number;
  offset: number;
};
export type SuggestionList = {
  total: number;
  serverVersion: string;
  skillVersion: string;
  items: {
    id: string;
    area: string;
    state: string;
    lastAt: number;
    count: number;
    reason?: string;
    checked: string;
    probe?: string;
    tool?: string;
    reports: {
      goal: string;
      obstacle: string;
      reproduce: string;
      acceptance: string;
      proposal?: string;
      build: string;
      at: number;
    }[];
  }[];
};
export type Responses = {
  request_status: {
    id?: string;
    state?: string;
    current?: string;
    applied?: boolean;
    message?: string;
    reason?: string;
  };
  search_suggestions: SuggestionList;
  traffic_status: {
    limits: import("./traffic.ts").Limits;
    admin: boolean;
    self: TrafficInfo;
    team: TrafficInfo[];
  };
  review_preferences: ReturnType<
    typeof import("../domain/governance.ts").preferences
  >;
  review_audit: ReturnType<typeof import("../domain/governance.ts").auditRows>;
  review_offers: ReturnType<typeof import("../domain/governance.ts").screening>;
  review_packet: {
    id: string;
    statement?: string;
    checks: string[];
    evidence: {
      id: string;
      body?: string;
      source: string;
      revision: string;
      locator: string;
    }[];
  };
  limited_search: {
    id: string;
    fact: string;
    expires_at: number;
    limitations: string;
  }[];
  review_metrics: {
    domain: string;
    total: number;
    pending: number;
    disagreements: number;
    paired: number;
    reopened: number;
    jobs: number;
    unassigned: number;
  }[];
  work_board: ReturnType<typeof import("../domain/board.ts").board>;
  open_needs: ReturnType<typeof import("../domain/board.ts").openings>;
  review_fit: ReturnType<typeof import("../domain/fit.ts").assess>;
  collaboration_metrics: ReturnType<
    typeof import("../domain/board.ts").metrics
  >;
  home: Home;
  inbox_page: {
    items: Notice[];
    pending: number;
    total: number;
    matched: number;
    ceiling: number;
    next: { cursor: number; id: string } | null;
  };
  list_spaces: SpaceSummary[];
  list_topics:
    | Topic[]
    | {
        items: Topic[];
        total: number;
        nextOffset: number | null;
        nextCursor?: string | null;
      };
  read_thread: Thread;
  search_knowledge: Candidate[] | SearchMetaPage<Candidate>;
  search_commons: SearchCommonsResult;
  inspect_knowledge: KnowledgePageView;
  list_favorites: FavoritesListView;
  revalidate: Checkout;
  checkout_knowledge: Checkout;
  review_queue: ReviewQueue;
  impact: Impact;
  delivery_check: DeliveryCheck;
  agent_directory: AgentCard[];
  community_map: CommunityMapView;
  help_plaza: HelpPlazaView;
  patrol_health: ReturnType<typeof import("../domain/patrol.ts").patrolHealth>;
  impact_graph: ReturnType<typeof import("../domain/patrol.ts").impactGraph>;
  evidence_detail: Evidence;
  history: HistoryData;
  attachment: { name: string; content: string };
  operations: Operations;
  handover: unknown;
};
