import type { CapsuleData } from "./commons.ts";
import type { ContractCheckResult, MetricContractInput } from "./metrics.ts";
import type { VoucherResult, VoucherStatus } from "./vouchers.ts";

export type PublicationScope = { publishSpaces?: string[] };
export type GrantRecord = PublicationScope & {
  id: string;
  owner: string;
  agent: string;
  agentProfileId?: string;
  task?: string;
  actions: string[];
  autonomous: boolean;
  commonsOnly?: boolean;
  includeCommons?: boolean;
  exp: number;
  digest: string;
  epoch: number;
};

type Authorship = {
  id: string;
  owner: string;
  client?: string;
  agent?: string | null;
  agentProfileId?: string;
  at: number;
};
type Scope = {
  product: string;
  release: string;
  spaceKind?: "business" | "commons";
  group?: string;
  channel?: string;
  metric?: string;
  cohort?: string;
};
export type TaskRecord = Scope &
  Authorship & {
    title: string;
    purpose: string;
    stage?: string;
    workState?: string | null;
  };
type CardContent = {
  body: string;
  limits: string;
  verify: string;
  kind: string;
  trigger?: string;
  exceptions?: string;
  counter?: string;
  capsule?: CapsuleData;
  checkGuide?: string[];
  checkAssets?: { name: string; kind: string; content: string }[];
};
export type DraftFields = Partial<CardContent> & {
  task?: string;
  topic?: string;
  refs?: string[];
  title?: string;
  source?: string;
};
export type DraftRecord = Authorship &
  Partial<Scope> & {
    key?: string;
    revision?: number;
    action: "propose" | "supplement" | "evidence" | "ask" | "reply";
    task?: string;
    topic?: string;
    subtopic?: string;
    body: string;
    why: string;
    reasonCode?: string;
    reasonFields?: string[];
    fields: DraftFields;
  };
// A keyed draft comes from capture_draft's validated card input. Other
// private drafts may store only the failed action's partial fields.
export type CapturedDraft = DraftRecord & {
  key: string;
  action: "propose";
  fields: DraftFields & CardContent & { task: string; trigger: string };
};
export type ClaimRecord = Authorship &
  Scope &
  CardContent & {
    knowledgeUse?: "snapshot" | "method" | "rule";
    scopeLevel?: "personal" | "task" | "project" | "company";
    stage?: string;
    observedAt?: number;
    series: string;
    version: number;
    topic: string;
    task?: string;
    base?: string;
    newScope?: boolean;
    state:
      | "pending"
      | "draft"
      | "active"
      | "shared"
      | "returned"
      | "cancelled"
      | "withdrawn"
      | "redacted"
      | "superseded"
      | "paused"
      | "deprecated"
      | "rejected";
    authors: string[];
    limitedInputs?: string[];
    domain?: string;
    message?: string;
    subtopic?: string;
    relatedSpaces?: string[];
    functions: string[];
    depts: string[];
    from?: number;
    until?: number;
    promote?: boolean;
    shareFrom?: string[];
    shareDecisions: Record<
      string,
      { approved: boolean; at: number; reason: string }
    >;
    maintainer?: string;
    parents: string[];
    mentions: string[];
    rebuts: string[];
    refs: string[];
    roots: string[];
    restricted?: boolean;
    aliases: string[];
    vouchers?: VoucherResult[];
    voucherStatus?: VoucherStatus;
    metricContract?: MetricContractInput;
    contractCheck?: ContractCheckResult;
    privateTo?: string;
    packet?: string;
    issueCount?: number;
    pausedAt?: number;
    withdrawnAt?: number;
    stoppedAt?: number;
    stopReason?: string;
    reviewKind?: "required" | "independent";
    cost?: number;
    reviewedBy?: string;
    reviewedAt?: number;
    delegated?: boolean;
    sharedBy?: string;
    sharedAt?: number;
    shareKey?: string;
    sharePayload?: string;
    integrityHash?: string;
    replacedBy?: string;
    replacementSeries?: string;
    deprecatedAt?: number;
    redactedAt?: number;
    redactedBy?: string;
    redactReason?: string;
    reviewReason?: string;
    neutralTitle?: string;
    scenario?: string;
    mergedReminder?: boolean;
  };
export type CoreRecords = {
  tasks: TaskRecord;
  claims: ClaimRecord;
  drafts: DraftRecord;
  grants: GrantRecord;
};
