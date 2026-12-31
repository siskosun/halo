import type { Responses } from "../../packages/contracts/responses.ts";
export type Session = {
  demo: boolean;
  webOnly?: boolean;
  accounts?: { id: string; name: string; role: string }[];
  identity?: { uid: string; csrf: string; name: string };
  authMode?: "oidc" | "feishu";
  authLabel?: string;
};
export type OAuthRequestInfo = {
  req: string;
  clientId: string;
  clientName: string;
  external: boolean;
  redirectHost: string;
  scope: string;
  expiresAt: number;
};
export type OAuthConnection = {
  legacyPublicRead?: boolean;
  id: string;
  clientId: string;
  clientName: string;
  actions: string[];
  task?: string;
  autonomous: boolean;
  external: boolean;
  commonsOnly?: boolean;
  includeCommons?: boolean;
  publishSpaces?: string[];
  agentProfileId?: string;
  createdAt: number;
  lastUsedAt: number;
  expires: number;
};
export type Result = {
  applied?: boolean;
  id: string;
  state?: string;
  token?: string;
  expires?: number;
  why?: string;
  reason?: string;
  count?: number;
};
export type Payload = Record<string, unknown>;
export type ApiOptions = { request?: string };
export function isUnprovisionedAuthError(error: unknown): boolean {
  return /尚未进入本站人员范围|unprovisioned/i.test(
    error instanceof Error ? error.message : String(error || ""),
  );
}
export function newId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Intranet HTTP exposes getRandomValues, but not randomUUID.
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}
let webCsrfHooks:
  { getCsrf: () => string; refresh: () => Promise<string | null> } | undefined;
export function configureWebCsrf(hooks: {
  getCsrf: () => string;
  refresh: () => Promise<string | null>;
}) {
  webCsrfHooks = hooks;
}

export async function go<T>(
  path: string,
  data?: unknown,
  csrf = "",
  signal?: AbortSignal,
): Promise<T> {
  const send = (token: string) =>
    fetch(path, {
      signal,
      method: data ? "POST" : "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        ...(data ? { "Content-Type": "application/json" } : {}),
        "x-wb-csrf": token,
      },
      body: data ? JSON.stringify(data) : undefined,
    });
  const ambiguous = (error: unknown, status?: number) => {
    const next =
      error instanceof Error ? error : Error("连接中断，请核对原请求是否生效");
    return Object.assign(next, {
      ...(status !== undefined ? { status } : {}),
      ambiguous: true,
    });
  };
  let response: Response;
  try {
    response = await send(webCsrfHooks?.getCsrf() || csrf);
  } catch (error) {
    throw ambiguous(error);
  }
  if (
    response.status === 401 &&
    data &&
    webCsrfHooks &&
    (path.startsWith("/api/") || path.startsWith("/oauth/"))
  ) {
    const fresh = await webCsrfHooks.refresh().catch(() => null);
    if (fresh)
      try {
        response = await send(fresh);
      } catch (error) {
        throw ambiguous(error);
      }
  }
  let result: any;
  try {
    result = await response.json();
  } catch (error) {
    throw ambiguous(error, response.status);
  }
  if (!response.ok) {
    const code = result.code || result.error;
    const unprovisioned =
      code === "unprovisioned" || result.error === "unprovisioned";
    const message = unprovisioned
      ? "账号尚未进入本站人员范围，重新登录无法解决；请等待目录同步或联系管理员"
      : result.message ||
        (response.status === 401
          ? code === "login"
            ? "会话已过期，请重新登录"
            : "请登录"
          : "请求没有成功");
    throw Object.assign(Error(message), {
      status: response.status,
      code,
      // B09 (#158): 409 业务响应体（{result,receipt} / {result,invitation}）
      // 必须随错误对象返回，调用方据此展示回执阶段与待办终态；原有字段与
      // 抛出语义不变。
      body: result,
      ambiguous: response.status === 408 || response.status >= 500,
    });
  }
  if (result?.limitedByTraffic)
    throw Object.assign(Error(result.stopReason), {
      status: response.status,
      ambiguous: false,
    });
  return result;
}
export function client(csrf: string) {
  function api<K extends string>(
    op: K,
    b: Payload = {},
    options: ApiOptions = {},
  ) {
    const request = options.request || b.request || newId();
    return go<K extends keyof Responses ? Responses[K] : Result>(
      "/api/" + op,
      { ...b, request },
      csrf,
    );
  }
  function read<K extends Exclude<keyof Responses, "checkout_knowledge">>(
    op: K,
    b: Payload = {},
  ) {
    return go<Responses[K]>("/api/" + op, b, csrf);
  }
  return { api, read };
}
export type WebRead = ReturnType<typeof client>["read"];
export type Filters = Record<string, string[]>;
export type ClaimRef = { series: string; rev?: number };
// 经验列表路由只承载三类可分享信息：来源、公开议题标识与已提交条件。
// 任务定位仅用于把列表固定到指定任务；定向/非公开议题只写本地标记，不写议题 id。
export type KnowledgeRoute = {
  source: "task" | "commons" | "favorites";
  topic?: string;
  localTopic: boolean;
  task?: string;
};
export const KNOWLEDGE_FILTER_KEYS = [
  "products",
  "releases",
  "depts",
  "functions",
  "kinds",
  "status",
  "subtopic",
  "includeCommons",
] as const;
const ROUTE_ID = /^[\p{L}\p{N}._@:-]{1,110}$/u;
function routeId(raw: string | null): string | undefined {
  const value = (raw || "").trim();
  return ROUTE_ID.test(value) ? value : undefined;
}
export function knowledgeHash(input: {
  source: "task" | "commons" | "favorites";
  topic?: string;
  localTopic?: boolean;
  task?: string;
  q?: string;
  filters?: Filters;
}): string {
  const p = new URLSearchParams();
  if (input.source !== "task") p.set("source", input.source);
  if (input.topic) p.set("ktopic", input.topic);
  else if (input.localTopic) p.set("ktopic", "local");
  if (input.task && ROUTE_ID.test(input.task)) p.set("task", input.task);
  const query = (input.q || "").slice(0, 120);
  if (query) p.set("q", query);
  for (const key of KNOWLEDGE_FILTER_KEYS) {
    for (const raw of input.filters?.[key] || []) {
      const value = typeof raw === "string" ? raw.slice(0, 110) : "";
      if (value) p.append(key, value);
    }
  }
  const queryString = p.toString();
  return "#knowledge" + (queryString ? "?" + queryString : "");
}
export function parseClaimId(id: string): ClaimRef {
  const m = /^(.+)@v(\d+)$/.exec(id);
  return m ? { series: m[1], rev: Number(m[2]) } : { series: id };
}
export function route() {
  const raw = location.hash.slice(1);
  const [where, query] = raw.split("?"),
    p = new URLSearchParams(query);
  const kRev = /^k\/([^/]+)\/revisions\/([1-9]\d{0,4})$/.exec(where);
  const kCur = !kRev ? /^k\/([^/@]+)$/.exec(where) : null;
  if (kRev || kCur) {
    return {
      page: "knowledge",
      claimRef: kRev
        ? { series: decodeURIComponent(kRev[1]), rev: Number(kRev[2]) }
        : { series: decodeURIComponent(kCur![1]) },
      req: undefined,
      topic: undefined,
      q: "",
      panel: "pending",
      focus: "",
      tab: "",
      filters: {},
      knowledge: {
        source: "task",
        localTopic: false,
      } as KnowledgeRoute,
    };
  }
  const page = [
    "home",
    "knowledge",
    "plaza",
    "topics",
    "inbox",
    "coop",
    "rooms",
    "agents",
    "verify",
    "review",
    "impact",
    "settings",
    "authorize",
  ].includes(where)
    ? where
    : "home";
  const ktopicRaw = p.get("ktopic") || "";
  return {
    page,
    claimRef: undefined as ClaimRef | undefined,
    req: page === "authorize" ? p.get("req") || undefined : undefined,
    topic: page === "topics" ? p.get("topic") || undefined : undefined,
    q: (p.get("q") || "").slice(0, 120),
    panel: p.get("panel") || "pending",
    focus: (p.get("focus") || "").slice(0, 20),
    tab: (p.get("tab") || "").slice(0, 30),
    filters: Object.fromEntries(
      KNOWLEDGE_FILTER_KEYS.map((k) => [
        k,
        p
          .getAll(k)
          .slice(0, 30)
          .map((v) => v.slice(0, 110)),
      ]),
    ),
    knowledge: {
      source:
        p.get("source") === "commons"
          ? "commons"
          : p.get("source") === "favorites"
            ? "favorites"
            : "task",
      topic:
        ktopicRaw && ktopicRaw !== "local" ? routeId(ktopicRaw) : undefined,
      localTopic: ktopicRaw === "local",
      task: routeId(p.get("task")),
    } as KnowledgeRoute,
  };
}
export function navigateKnowledge(
  series: string,
  rev?: number,
  returnHash?: string,
) {
  const next =
    rev !== undefined
      ? `#k/${encodeURIComponent(series)}/revisions/${rev}`
      : `#k/${encodeURIComponent(series)}`;
  if (location.hash === next) return;
  // 从列表进入详情时记下返回位置与层数，页面返回按钮据此回到原列表而不重复压栈。
  const prev = (history.state || {}) as {
    wbReturnHash?: unknown;
    wbDepth?: unknown;
  };
  const keep =
    returnHash ??
    (typeof prev.wbReturnHash === "string" ? prev.wbReturnHash : undefined);
  const depth =
    typeof prev.wbDepth === "number" && prev.wbDepth > 0 ? prev.wbDepth : 0;
  const state = keep
    ? { wbReturnHash: keep, wbDepth: returnHash ? 1 : depth + 1 }
    : null;
  history.pushState(state, "", next);
}
// 从经验列表进入已有议题/求助后，记录的原查询位置；仅站内历史可恢复。
export function knowledgeReturn(): { hash: string; depth: number } | undefined {
  const state = history.state as {
    wbReturnHash?: unknown;
    wbDepth?: unknown;
  } | null;
  if (
    state &&
    typeof state.wbReturnHash === "string" &&
    (state.wbReturnHash.startsWith("#knowledge") ||
      state.wbReturnHash.startsWith("#knowledge?")) &&
    typeof state.wbDepth === "number" &&
    state.wbDepth > 0
  )
    return { hash: state.wbReturnHash, depth: state.wbDepth };
  return undefined;
}
export function returnToKnowledge(): boolean {
  const target = knowledgeReturn();
  if (!target) return false;
  history.go(-target.depth);
  return true;
}
export function navigate(
  page: string,
  topic: string | undefined,
  q: string,
  filters: Filters,
  panel: string,
  focus = "",
  tab = "",
) {
  const p = new URLSearchParams();
  if (topic) p.set("topic", topic);
  if (q) p.set("q", q);
  if (page === "review") p.set("panel", panel);
  if (focus) p.set("focus", focus);
  if (tab) p.set("tab", tab);
  for (const [k, vs] of Object.entries(filters))
    for (const v of vs) p.append(k, v);
  const next = "#" + page + (p.size ? "?" + p.toString() : "");
  if (location.hash !== next) history.pushState(null, "", next);
}
export function safeReturnPath(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.startsWith("/")) return undefined;
  if (value.length > 256 || value.startsWith("//")) return undefined;
  if (/[\x00-\x20\x7f\\]|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value))
    return undefined;
  try {
    const u = new URL(value, "https://wb.internal.invalid");
    if (u.origin !== "https://wb.internal.invalid") return undefined;
    if (!u.pathname.startsWith("/") || u.pathname.startsWith("//"))
      return undefined;
    return u.pathname + u.search + u.hash;
  } catch {
    return undefined;
  }
}
const RETURN_PATH_MAX = 240;
// 超长回跳只保留页面级落点（路径 + 页面片段，不含查询条件），避免截断成另一组筛选。
function returnPathBase(target: string): string | undefined {
  const hashAt = target.indexOf("#");
  const beforeHash = hashAt >= 0 ? target.slice(0, hashAt) : target;
  const hash = hashAt >= 0 ? target.slice(hashAt) : "";
  const base = beforeHash.split("?")[0] + (hash ? hash.split("?")[0] : "");
  if (!base || base.length > RETURN_PATH_MAX) return undefined;
  return safeReturnPath(base);
}
// 站内页面只从地址片段解析，登录回跳必须保留 # 与其后的页面参数。
export function hashReturnPath(hash: unknown): string | undefined {
  if (typeof hash !== "string") return undefined;
  const fragment = hash.startsWith("#") ? hash.slice(1) : hash;
  return fragment ? safeReturnPath("/#" + fragment) : undefined;
}
// 主登录、会话过期重登与快捷入口共用的站内回跳目标：先当前页面片段，再已有 next；非站内目标一律丢弃。
export function loginReturnPath(current: {
  hash?: unknown;
  next?: unknown;
}): string | undefined {
  const target = hashReturnPath(current.hash) ?? safeReturnPath(current.next);
  if (!target) return undefined;
  if (target.length <= RETURN_PATH_MAX) return target;
  return returnPathBase(target);
}
export function loginEntryUrl(target?: string): string {
  return "/auth/login" + (target ? "?next=" + encodeURIComponent(target) : "");
}
// ---------- 协作室（B09 #158）：身份命名空间的缓存与邀约动作幂等 id ----------
// 所有房间相关的浏览器缓存键都以 uid 命名空间开头，身份切换或撤权时按 uid
// 清理；localStorage 只保存随机 requestId 与过期时间，不保存正文。
const ROOM_INTENT_TTL_MS = 30 * 60 * 1000;
const ROOM_INTENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
function roomStore(kind: "local" | "session"): Storage | undefined {
  try {
    return kind === "local" ? window.localStorage : window.sessionStorage;
  } catch {
    return undefined;
  }
}
export function readSession(key: string): string | null {
  try {
    return roomStore("session")?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
export function writeSession(key: string, value: string | null): void {
  try {
    const store = roomStore("session");
    if (!store) return;
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
  } catch {}
}
export function readLocal(key: string): string | null {
  try {
    return roomStore("local")?.getItem(key) ?? null;
  } catch {
    return null;
  }
}
export function writeLocal(key: string, value: string | null): void {
  try {
    const store = roomStore("local");
    if (!store) return;
    if (value === null) store.removeItem(key);
    else store.setItem(key, value);
  } catch {}
}
function roomStoreKeys(kind: "local" | "session"): string[] {
  try {
    const store = roomStore(kind);
    if (!store) return [];
    const keys: string[] = [];
    for (let index = 0; index < store.length; index++) {
      const key = store.key(index);
      if (key) keys.push(key);
    }
    return keys;
  } catch {
    return [];
  }
}
export function roomDraftKey(uid: string, roomId: string, scope: string) {
  return "wb-room-draft:v1:" + uid + ":" + roomId + ":" + scope;
}
export function roomTopicKey(uid: string, roomId: string) {
  return "wb-room-topic:v1:" + uid + ":" + roomId;
}
export function roomTargetKey(uid: string) {
  return "wb-room-target:" + uid;
}
export function roomControlKey(uid: string, roomId: string, topicId: string) {
  return "wb-room-ctl:v1:" + uid + ":" + roomId + ":" + topicId;
}
// 仅用于区分同一待办的不同载荷（文本/agentId），不可逆且不落原文。
function roomTextDigest(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ code, 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}
// 待办动作幂等 id：同一浏览器标签页/多个标签页对同一待办、同一动作、同一载荷
// 得到同一个随机 requestId，服务端按 requestId 重放，只发布一次。返回前稍等
// 再读，避免两个标签同时读到空值各写一个 id。
export async function intentId(
  uid: string,
  roomId: string,
  inviteId: string,
  action: string,
  text = "",
): Promise<string> {
  const key =
    "wb-room-intent:v1:" +
    [uid, roomId, inviteId, action, roomTextDigest(text)].join(":");
  const now = Date.now();
  const current = () => {
    const raw = readLocal(key);
    if (!raw) return undefined;
    try {
      const value = JSON.parse(raw) as { id?: unknown; exp?: unknown };
      if (
        typeof value?.id === "string" &&
        ROOM_INTENT_ID.test(value.id) &&
        typeof value.exp === "number" &&
        value.exp > now
      )
        return value.id;
    } catch {}
    return undefined;
  };
  const existing = current();
  if (existing) return existing;
  const created = { id: newId(), exp: now + ROOM_INTENT_TTL_MS };
  writeLocal(key, JSON.stringify(created));
  await new Promise((resolve) => setTimeout(resolve, 60));
  return current() ?? created.id;
}
export function forgetIntent(uid: string, roomId: string, inviteId?: string) {
  const prefix =
    "wb-room-intent:v1:" +
    uid +
    ":" +
    roomId +
    ":" +
    (inviteId === undefined ? "" : inviteId + ":");
  for (const key of roomStoreKeys("local"))
    if (key.startsWith(prefix)) writeLocal(key, null);
}
// 撤权或身份切换：清除该房草稿、选中话题、未决控制 id 与待办幂等键。
export function clearRoomCaches(uid: string, roomId: string) {
  const draft = "wb-room-draft:v1:" + uid + ":" + roomId + ":";
  const control = "wb-room-ctl:v1:" + uid + ":" + roomId + ":";
  const topic = roomTopicKey(uid, roomId);
  for (const key of roomStoreKeys("session"))
    if (key.startsWith(draft) || key.startsWith(control) || key === topic)
      writeSession(key, null);
  forgetIntent(uid, roomId);
}
// 身份切换：移除 wb-room-* 中不属于当前 uid 的键（draft / intent / target /
// topic / ctl）。
export function pruneRoomStorage(uid: string) {
  const stale = (key: string) => {
    if (!key.startsWith("wb-room-")) return false;
    const parts = key.split(":");
    let owner: string | undefined;
    if (parts[0] === "wb-room-target") owner = parts[1];
    else if (parts[1] === "v1") owner = parts[2];
    return owner !== undefined && owner !== uid;
  };
  for (const kind of ["local", "session"] as const)
    for (const key of roomStoreKeys(kind))
      if (stale(key)) {
        if (kind === "local") writeLocal(key, null);
        else writeSession(key, null);
      }
}
