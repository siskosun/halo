import type { CoreRecords, PublicationScope } from "./records.ts";
import { createHash, randomUUID } from "node:crypto";
export type Obj = Record<string, any>;
export type Member = {
  id: string;
  name: string;
  role: string;
  dept: string;
  products: string[];
  groups: string[];
  expert: string[];
  review: string[];
  active: boolean;
  epoch: number;
  admin?: boolean;
  validator?: boolean;
};
export type Auth = PublicationScope & {
  uid: string;
  client: string;
  agent?: string;
  agentProfileId?: string;
  web: boolean;
  external?: boolean;
  epoch?: number;
  exp?: number;
  /** Fixed login time for step-up checks; sliding renewal never changes it. */
  authenticatedAt?: number;
  actions?: string[];
  legacyPublicRead?: boolean;
  task?: string;
  products?: string[];
  verified?: boolean;
  autonomous?: boolean;
  commonsOnly?: boolean;
  includeCommons?: boolean;
};
export type Ctx = Auth & {
  user: Member;
  now: number;
  taskRelease?: string;
  taskIsCommons?: boolean;
  countsUnavailable?: boolean;
  commonsSpaces?: Set<string>;
  commonsReview?: Set<string>;
  tenant?: string;
  trust?: Flags["trustedReview"];
  audience?: Map<string, Set<string>>;
  directRefChecks?: Record<string, string[]>;
  assessmentGrants?: { owner: string; granted: Map<string, string> };
};
export type Item = { id: string; [k: string]: any };
export const kinds = [
  "people",
  "tasks",
  "topics",
  "messages",
  "invites",
  "evidence",
  "claims",
  "issues",
  "disputes",
  "effects",
  "notices",
  "audit",
  "ops",
  "events",
  "subscriptions",
  "aliases",
  "drafts",
  "policies",
  "feedback",
  "suggestions",
  "outbox",
  "grants",
  "needs",
  "helpers",
  "attempts",
  "signals",
  "matches",
  "capabilities",
  "links",
  "visits",
  "followups",
  "automation",
  "reviewRules",
  "reviewPrefs",
  "packets",
  "leases",
  "opinions",
  "jobs",
  "proofs",
  "licenses",
  "limitedUses",
  "rulings",
  "lineage",
  "govEvents",
  "traffic",
  "agentProfiles",
  "favorites",
] as const;
export type Kind = (typeof kinds)[number];
export type RecordFor<K extends Kind> = K extends keyof CoreRecords
  ? CoreRecords[K]
  : Item;
export type State = { [K in Kind]: Record<string, RecordFor<K>> };
export const blank = () =>
  Object.fromEntries(kinds.map((k) => [k, Object.create(null)])) as State;
export const values = <T extends Item>(v: Record<string, T>): T[] =>
  Object.values(v);
export const id = (prefix: string) => prefix + "-" + randomUUID();
export const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const normReasonText = (s: unknown) =>
  String(s ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\p{Cf}\s]/gu, "");
export function reasonsOverlap(a: unknown, b: unknown) {
  const x = normReasonText(a),
    y = normReasonText(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [shortS, longS] = x.length <= y.length ? [x, y] : [y, x];
  return shortS.length >= 8 && longS.includes(shortS);
}
export function canonical(data: any): string {
  if (data === null || typeof data !== "object") return JSON.stringify(data);
  if (Array.isArray(data)) return "[" + data.map(canonical).join(",") + "]";
  return (
    "{" +
    Object.keys(data)
      .sort()
      .map((k) => JSON.stringify(k) + ":" + canonical(data[k]))
      .join(",") +
    "}"
  );
}
export const unique = <T>(xs: T[]) => Array.from(new Set(xs));
export class Problem extends Error {
  constructor(
    public status: number,
    message: string,
    public code = "invalid",
  ) {
    super(message);
  }
}
export function need(
  condition: unknown,
  msg = "资料不可用",
  status = 404,
  code = status === 403 ? "forbidden" : "unavailable",
): asserts condition {
  if (!condition) throw new Problem(status, msg, code);
}
export function check(condition: unknown, msg: string): asserts condition {
  need(condition, msg, 422, "validation");
}
export const belongs = (s: string[], k: string) =>
  s.includes(k) || s.includes("*");
export const dict = <K extends Kind>(
  s: State,
  k: K,
  key: string,
): RecordFor<K> | undefined =>
  Object.hasOwn(s[k], key) ? (s[k][key] as RecordFor<K>) : undefined;
export function get<K extends Kind>(s: State, k: K, key: string): RecordFor<K> {
  let r = dict(s, k, key);
  need(r);
  return r;
}
export function put<K extends Kind>(
  s: State,
  k: K,
  r: RecordFor<NoInfer<K>>,
): RecordFor<K> {
  const table: Record<string, Item> = s[k];
  table[r.id] = r;
  return r;
}
export function context(s: State, a: Auth, now: number): Ctx {
  let user = dict(s, "people", a.uid) as Member | undefined;
  if (!user)
    throw new Problem(
      401,
      "账号尚未进入本站人员范围，请等待目录同步或联系管理员",
      "unprovisioned",
    );
  need(
    user?.active &&
      (!a.exp || a.exp > now) &&
      (a.epoch === undefined || a.epoch === user.epoch),
    "请重新登录",
    401,
    "login",
  );
  return { ...a, user, now };
}
export function sees(c: Ctx, x: Obj) {
  const isCommonsItem = Boolean(x.product && c.commonsSpaces?.has(x.product));
  const releaseOk =
    !c.taskRelease ||
    !x.release ||
    x.release === c.taskRelease ||
    (isCommonsItem &&
      (c.taskRelease === "通用" ||
        c.taskRelease === "*" ||
        x.release === "通用" ||
        x.release === "*" ||
        (!c.taskIsCommons && c.includeCommons === true)));
  const productOk =
    !x.product ||
    (isCommonsItem
      ? !c.products || belongs(c.products, x.product)
      : !c.commonsOnly &&
        belongs(c.user.products, x.product) &&
        (!c.products || belongs(c.products, x.product)));
  return (
    releaseOk &&
    productOk &&
    (!x.group || belongs(c.user.groups, x.group)) &&
    (!x.privateTo || x.privateTo === c.uid) &&
    (!x.restricted || !c.external)
  );
}
export const reviewer = (c: Ctx, x: Obj) =>
  c.web &&
  !c.agent &&
  (belongs(c.user.review, x.product) ||
    Boolean(x.product && c.commonsReview?.has(x.product))) &&
  sees(c, x);
export function directParticipant(c: Ctx, x?: Obj) {
  if (!x || !Array.isArray(x.participantOwners) || !sees(c, x)) return false;
  if (c.web) return x.participantOwners.includes(c.uid) || reviewer(c, x);
  if (!c.agentProfileId || !x.participantOwners.includes(c.uid)) return false;
  const targets: string[] = Array.isArray(x.targetAgentIds)
    ? x.targetAgentIds
    : Array.isArray(x.participantAgents)
      ? x.participantAgents
      : [];
  if (targets.includes(c.agentProfileId)) return true;
  if (c.uid === x.owner)
    return !x.agentProfileId || x.agentProfileId === c.agentProfileId;
  return false;
}
export const human = (c: Ctx) =>
  need(c.web && !c.agent, "仅限员工本人操作", 403, "human_only");
export const ownerOrReviewer = (c: Ctx, x: Obj) =>
  c.uid === x.owner || reviewer(c, x);
export function redactSensitiveText(input: string) {
  const key = String.raw`\\*["']?(?:password|secret|token|cookie|authorization)\\*["']?`;
  const quoted = String.raw`(?:\\*"(?:[^"\\]|\\.)*\\*"|\\*'(?:[^'\\]|\\.)*\\*')`;
  const bare = String.raw`[^\s,;}\])"'\\]+`;
  return input
    .replace(
      /(?<![A-Za-z0-9_])\\*["']?authorization\\*["']?\s*[:=]\s*(?:(?:basic|bearer|digest)\s+)?(?:\\*["'][^"']*\\*["']|[^\s,;}\])"'\\]+)/gi,
      "[redacted]",
    )
    .replace(
      /Bearer\s+(?:\\*["'][^"']*\\*["']|[A-Za-z0-9._~+/=-]+)/gi,
      "Bearer [redacted]",
    )
    .replace(
      /\b(?:wb|wbo_at|wbo_rt|wbc|oar)_[A-Za-z0-9_-]{6,}\b/g,
      "[redacted_token]",
    )
    .replace(/postgres(?:ql)?:\/\/[^\s"'\\]+/gi, "postgresql://[redacted]")
    .replace(new RegExp(`${key}\\s*[:=]\\s*${quoted}`, "gi"), "[redacted]")
    .replace(new RegExp(`${key}\\s*[:=]\\s*${bare}`, "gi"), "[redacted]")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
}
export const sensitivePattern =
  /(?:wb_grant-[a-zA-Z0-9_-]{12,}|wbo_(?:at|rt)_[a-zA-Z0-9_-]{12,}|(?<![A-Za-z0-9_-])sk-[a-zA-Z0-9_-]{12,}|(?:api[_-]?key|secret|password|密码|密钥)\s*[=:：]\s*\S+|员工明细|用户明细|身份证号|(?<!\d)1[3-9]\d{9}(?!\d)|(?:保密金额|内部合同价|限制披露)\s*[:：]?\s*\d+)/iu;
export const sensitive = (text: string) => sensitivePattern.test(text);
// 内部对象编号可能偶然包含 11 位数字。仅忽略标识字段中的完整结构，正文、附件、链接及备注仍逐字检查。
const internalKeys = new Set([
  "id",
  "task",
  "topic",
  "request",
  "requestId",
  "ref",
  "refs",
  "base",
  "message",
  "parents",
  "mentions",
  "rebuts",
  "origin",
  "accepted",
  "need",
  "signal",
  "attempt",
  "issue",
  "match",
  "candidate",
  "milestone",
  "helper",
  "actionKey",
  "link",
  "claim",
  "nextTask",
  "parent",
  "target",
  "proof",
  "inputs",
  "uses",
  "owner",
  "deputy",
  "delegate",
  "employee",
  "snapshotHash",
  "quoteHash",
  "agentProfileId",
  "metricRef",
  "metricId",
  "dedupKey",
  "evidenceId",
  "series",
  "replacementSeries",
  "integrityHash",
]);
const identifier =
  /^(?:(?:u-|c-)?[a-f0-9]{64}|(?:limited-V-|WB-K-|E-|T-|I-|M-|Q-|INC-|A-|G-|AL-|D-|N-|H-|S-|V-|F-|P-|B-|L-|req-|request-|rq-)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}(?:@v\d+)?|task-[0-9a-f]{12,64})$/i;
export function sensitiveInput(b: Obj) {
  const inspect = (k: string, v: unknown): boolean => {
    if (Array.isArray(v)) return v.some((t) => inspect(k, t));
    if (typeof v === "object" && v !== null)
      return Object.entries(v).some(([key, value]) => inspect(key, value));
    if (typeof v !== "string") return false;
    if (internalKeys.has(k) && identifier.test(v)) return false;
    return sensitive(v);
  };
  return inspect("", b);
}
const technical = new Set(
  "HTTP HTTPS GET POST PUT PATCH DELETE HEAD JSON API SDK IOS CDN SQL CSV TCP TLS DNS HTML CSS XML URL URI RPC JWT CLI SSH UI UX GPU CPU UTF MCP KPI ROI DAU QPS GRPC CORS OIDC RBAC UUID YAML TOML SAML HMAC CIDR DOM SSR ORM WAL DDL GIN TTL ACL LLM RAG OAUTH PKCE CSRF XSS CSP SHA AES RSA ECDSA SMTP IMAP SFTP UDP QUIC NAT VPN VPC IAM KMS HSM PDF PNG JPG SVG WEBP GZIP ZSTD CRON LRU CI CD DB ID IP OS PR MR QA SLA SLO SLI TPS RPS MAU ARPU LTV CAC CTR CVR GMV ETL CDC OLAP OLTP BGE MRR NDCG SSE WS WSS URP HDRP SRP PBR GLSL HLSL WGSL FPS LOD MSAA FXAA TAA SSAO VFX SFX BGM FBX GLTF ASTC ETC PVRTC DOTS ECS AABB OBB RHI WASM SIMD OOM ANR JNI NDK ABI ARM VSYNC KCP RTT MTU OTA DLC IAP UGC NPC IDE TDD BDD APM RUM NPU A2A GDPR CCPA PIPL SOC2 ISO WCAG ARIA LCP CLS INP FCP TTFB OKR PRD RFC ADR NPS CSAT".split(
    " ",
  ),
);
export function opaque(text: string) {
  if (/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(text))
    return true;
  const plain = text
    .replace(/https:\/\/[^\s，。！？、；）]+/giu, (raw) => {
      try {
        const url = new URL(raw);
        if (
          url.username ||
          url.password ||
          (url.hash && !/^#[A-Za-z0-9/_.:-]{1,64}$/u.test(url.hash)) ||
          !url.hostname.includes(".") ||
          /[A-Za-z0-9+_=-]{65,}|(?:%[a-f\d]{2}){16,}/iu.test(raw) ||
          raw.length > 512
        )
          return "X".repeat(65);
        return " ";
      } catch {
        return raw;
      }
    })
    .replace(/\b[A-Z]{2,7}\b/g, (w) => (technical.has(w) ? " " : w));
  return (
    /[A-Za-z0-9+/=_-]{60,}|(?:\b[A-Z]{3,}\b[\s,]+){2,}\b[A-Z]{3,}\b/u.test(
      plain,
    ) || !/\p{Script=Han}/u.test(plain)
  );
}
export const dataText = (text: string) => {
  check(!sensitive(text), "请先移除敏感字段");
  check(!opaque(text), "请补充可读中文说明并移除不透明编码");
};
export const stamp = (c: Ctx) => ({
  owner: c.uid,
  client: c.client,
  agent: c.agent ?? null,
  ...(c.agentProfileId ? { agentProfileId: c.agentProfileId } : {}),
  at: c.now,
});
export const allowedTask = (c: Ctx, x: Obj) =>
  x.owner === c.uid && (!c.task || c.task === x.id) && sees(c, x);
export type Flags = {
  trustedReview?: {
    issuer: string;
    keyVersion: string;
    publicKey: string;
    tenant: string;
    testOnly: true;
  };
  now?: () => number;
  beforeLock?: () => Promise<void>;
  afterLock?: (op: string) => Promise<void>;
  fail?: (op: string) => boolean;
  afterCommit?: (op: string) => boolean;
  sourceCheck?: (auth: Auth, refs: Item[]) => Promise<Record<string, boolean>>;
  localAcl?: boolean;
  rateLimitOverrides?: Record<string, number>;
  auditSink?: (entry: Record<string, unknown>) => void;
};
