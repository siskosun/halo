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
): Promise<T> {
  const send = (token: string) =>
    fetch(path, {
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
export type Filters = Record<string, string[]>;
export type ClaimRef = { series: string; rev?: number };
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
    };
  }
  const page = [
    "home",
    "knowledge",
    "plaza",
    "topics",
    "inbox",
    "coop",
    "agents",
    "verify",
    "review",
    "impact",
    "settings",
    "authorize",
  ].includes(where)
    ? where
    : "home";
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
      [
        "products",
        "releases",
        "depts",
        "functions",
        "kinds",
        "status",
        "subtopic",
        "includeCommons",
      ].map((k) => [k, p.getAll(k).slice(0, 30)]),
    ),
  };
}
export function navigateKnowledge(series: string, rev?: number) {
  const next =
    rev !== undefined
      ? `#k/${encodeURIComponent(series)}/revisions/${rev}`
      : `#k/${encodeURIComponent(series)}`;
  if (location.hash !== next) history.pushState(null, "", next);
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
  return target.length <= RETURN_PATH_MAX
    ? target
    : safeReturnPath(target.slice(0, RETURN_PATH_MAX));
}
export function loginEntryUrl(target?: string): string {
  return "/auth/login" + (target ? "?next=" + encodeURIComponent(target) : "");
}
