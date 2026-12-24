import type { PublicationScope } from "../domain/records.ts";
import { legacyPublicRead } from "./legacy-public-read.ts";
import {publicationScope} from "../domain/commons.ts";
import { timingSafeEqual } from "node:crypto";
import {
  type Auth,
  Problem,
  allowedTask,
  check,
  get,
  hash,
  id,
  need,
  unique,
} from "../domain/model.ts";
import { agentOps } from "../contracts/actions.ts";
import { acting } from "../domain/access.ts";
import { isCommons } from "../domain/commons.ts";
import type { Store } from "../db/store.ts";
import { pkceChallenge, randomKey } from "./identity.ts";

const ACCESS_TTL_MS = 2 * 3600 * 1000;
const MAX_REFRESH_HOURS = 168;
const CODE_TTL_MS = 120 * 1000;
const REQUEST_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SCHEMES = ["cursor://anysphere.cursor-mcp/"];

export class OAuthError extends Error {
  constructor(
    public status: number,
    public error: string,
    public description: string,
  ) {
    super(description);
  }
}

function equalText(a: string, b: string) {
  return (
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}

function csv(raw?: string) {
  return (raw || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

function isLoopbackHost(host: string) {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

export function allowedRedirectUri(uri: string, allowlist: string[]): boolean {
  if (
    typeof uri !== "string" ||
    !uri ||
    uri.length > 512 ||
    /[\s#]/.test(uri)
  )
    return false;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  const proto = parsed.protocol.toLowerCase();
  if (["javascript:", "data:", "file:", "blob:"].includes(proto)) return false;
  if (proto === "http:" && isLoopbackHost(parsed.hostname.toLowerCase()))
    return true;
  for (const rule of [...DEFAULT_SCHEMES, ...allowlist]) {
    if (!rule) continue;
    if (rule.startsWith("https://*.")) {
      const rest = rule.slice("https://*.".length);
      const slash = rest.indexOf("/");
      const suffix = (slash === -1 ? rest : rest.slice(0, slash)).toLowerCase();
      const pathPrefix = slash === -1 ? "/" : rest.slice(slash);
      if (!suffix.includes(".") || suffix.startsWith(".")) continue;
      const host = parsed.hostname.toLowerCase();
      if (
        proto === "https:" &&
        host.endsWith("." + suffix) &&
        host.length > suffix.length + 1 &&
        parsed.pathname.startsWith(pathPrefix)
      )
        return true;
      continue;
    }
    if (rule.startsWith("https://")) {
      try {
        const target = new URL(rule);
        if (
          proto === "https:" &&
          parsed.origin === target.origin &&
          parsed.pathname.startsWith(target.pathname)
        )
          return true;
      } catch {}
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/.+$/i.test(rule)) {
      if (uri.toLowerCase().startsWith(rule.toLowerCase())) return true;
      continue;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\/$/i.test(rule)) {
      if (proto === rule.slice(0, -2).toLowerCase() && uri.length > rule.length)
        return true;
    }
  }
  return false;
}

export type PendingAuthorize = {
  clientId: string;
  clientName: string;
  internal: boolean;
  redirectUri: string;
  state?: string;
  challenge: string;
  resource?: string;
  scope?: string;
  _src?: string;
};

type CodePayload = PublicationScope & {
  uid: string;
  epoch: number;
  clientId: string;
  clientName: string;
  redirectUri: string;
  challenge: string;
  resource?: string;
  actions: string[];
  task?: string;
  autonomous: boolean;
  external: boolean;
  commonsOnly?: boolean;
  includeCommons?: boolean;
  agentProfileId?: string;
  refreshMs: number;
};

export type BrokerOptions = {
  db: Store;
  origin: string;
  demo?: boolean;
  internalClients?: string[];
  redirectAllowlist?: string[];
  externalIssuer?: string;
  accessTtlMs?: number;
};

export function oauthBroker({
  db,
  origin,
  demo = false,
  internalClients,
  redirectAllowlist,
  externalIssuer,
  accessTtlMs = ACCESS_TTL_MS,
}: BrokerOptions) {
  // All remote MCP clients default to external unless explicitly listed in WB_INTERNAL_CLIENTS.
  const trusted = new Set(
    internalClients ?? csv(process.env.WB_INTERNAL_CLIENTS),
  );
  const allowlist =
    redirectAllowlist ?? csv(process.env.WB_MCP_REDIRECT_ALLOWLIST);
  const validResources = new Set([
    origin,
    origin + "/",
    origin + "/mcp",
    origin + "/mcp/",
    origin + "/api",
    origin + "/api/",
  ]);

  function checkResource(resource?: string) {
    if (!resource) return;
    if (!validResources.has(resource))
      throw new OAuthError(400, "invalid_target", "目标资源地址不匹配");
  }

  function redirectHost(uri: string) {
    try {
      const u = new URL(uri);
      return u.protocol === "http:" || u.protocol === "https:"
        ? u.host
        : u.protocol + "//" + (u.host || u.pathname.slice(0, 32));
    } catch {
      return uri;
    }
  }

  return {
    protectedResourceMetadata(path: "/mcp" | "/api") {
      const servers = [origin];
      if (externalIssuer && process.env.WB_OAUTH_INCLUDE_EXTERNAL === "true")
        servers.push(externalIssuer);
      return {
        resource: origin + path,
        authorization_servers: servers,
        scopes_supported: ["mcp", ...agentOps.map((x) => "community:" + x)],
        bearer_methods_supported: ["header"],
        resource_name: "星环茶室 · 玩吧 Agent 经验社区",
      };
    },

    authorizationServerMetadata() {
      return {
        issuer: origin,
        authorization_endpoint: origin + "/oauth/authorize",
        token_endpoint: origin + "/oauth/token",
        registration_endpoint: origin + "/oauth/register",
        revocation_endpoint: origin + "/oauth/revoke",
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: ["mcp", ...agentOps.map((x) => "community:" + x)],
      };
    },

    async registerClient(body: Record<string, unknown>) {
      const rawUris = body?.redirect_uris;
      if (
        !Array.isArray(rawUris) ||
        rawUris.length === 0 ||
        rawUris.length > 8
      )
        throw new OAuthError(
          400,
          "invalid_redirect_uri",
          "必须提供 1 至 8 个合法回调地址",
        );
      const uris = unique(
        rawUris.map((u) => (typeof u === "string" ? u.trim() : "")),
      );
      if (!uris.every((u) => allowedRedirectUri(u, allowlist)))
        throw new OAuthError(
          400,
          "invalid_redirect_uri",
          "回调地址不在允许列表（仅支持本机回环或管理员白名单）",
        );
      const authMethod =
        body.token_endpoint_auth_method === undefined
          ? "none"
          : String(body.token_endpoint_auth_method);
      if (authMethod !== "none")
        throw new OAuthError(
          400,
          "invalid_client_metadata",
          "仅支持公开客户端 PKCE（token_endpoint_auth_method=none）",
        );
      const nameRaw =
        typeof body.client_name === "string" ? body.client_name.trim() : "";
      const name = (nameRaw || "MCP 客户端").slice(0, 80);
      if (/[<>]/.test(name))
        throw new OAuthError(400, "invalid_client_metadata", "客户端名称非法");
      if (
        /(?:星环|halo|bitan|笔谈)\s*(?:官方|安全中心|系统通知|平台管理员|运维中心)|星环官方|halo\s*官方/iu.test(
          name,
        )
      )
        throw new OAuthError(
          400,
          "invalid_client_metadata",
          "客户端名称不得冒充平台官方或系统通知",
        );
      const recent = await db.countRecentOAuthClients(Date.now() - 3600000);
      if (recent >= (demo ? 1000 : 300))
        throw new OAuthError(429, "temporarily_unavailable", "客户端注册繁忙");
      const clientId = "wbc_" + randomKey().slice(0, 24);
      // Public dynamic client registration is unauthenticated and MUST NEVER be trusted as internal.
      await db.saveOAuthClient({
        clientId,
        name,
        redirectUris: uris,
        internal: false,
      });
      return {
        client_id: clientId,
        client_name: name,
        redirect_uris: uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        client_id_issued_at: Math.floor(Date.now() / 1000),
      };
    },

    async beginAuthorize(
      query: Record<string, unknown>,
      meta?: { source?: string },
    ) {
      const src = String(meta?.source || "unknown").slice(0, 64);
      if (
        (await db.countPending("authorize", src)) >= 30 ||
        (await db.countPending("authorize")) >= 5000
      )
        throw new OAuthError(
          429,
          "temporarily_unavailable",
          "授权请求过于频繁，请稍后再试",
        );
      const responseType = String(query.response_type || "");
      const clientId = String(query.client_id || "");
      const redirectUri = String(query.redirect_uri || "");
      const challenge = String(query.code_challenge || "");
      const method = String(query.code_challenge_method || "");
      const state =
        typeof query.state === "string" && query.state.length <= 256
          ? query.state
          : undefined;
      const resource =
        typeof query.resource === "string" && query.resource
          ? query.resource
          : undefined;
      const scope =
        typeof query.scope === "string" && query.scope.length <= 1024
          ? query.scope
          : undefined;
      if (!clientId || !redirectUri)
        throw new OAuthError(400, "invalid_request", "缺少 client_id 或 redirect_uri");
      const client = await db.loadOAuthClient(clientId);
      if (!client || !client.redirectUris.includes(redirectUri))
        throw new OAuthError(
          400,
          "invalid_request",
          "未登记的客户端或回调地址不匹配",
        );
      if (responseType !== "code")
        throw new OAuthError(
          400,
          "unsupported_response_type",
          "仅支持 authorization_code 授权模式",
        );
      if (method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge))
        throw new OAuthError(
          400,
          "invalid_request",
          "必须使用 PKCE S256 校验（code_challenge_method=S256）",
        );
      checkResource(resource);
      const reqId = "oar_" + randomKey();
      // Only admin pre-provisioned clients whose client_id is in WB_INTERNAL_CLIENTS may be internal.
      const internal = client.internal === true && trusted.has(client.clientId);
      const pending: PendingAuthorize = {
        clientId: client.clientId,
        clientName: client.name,
        internal,
        redirectUri,
        state,
        challenge,
        resource,
        scope,
      };
      await db.savePending(
        "auth:" + reqId,
        "authorize",
        { ...pending, _src: src },
        Date.now() + REQUEST_TTL_MS,
      );
      return { reqId, pending };
    },

    async inspectAuthorize(reqId: string) {
      need(typeof reqId === "string" && reqId.startsWith("oar_"), "授权请求无效", 404);
      const row = await db.peekPending<PendingAuthorize>(
        "auth:" + reqId,
        "authorize",
      );
      need(row, "授权请求已过期，请从客户端重新发起连接", 404);
      return {
        req: reqId,
        clientId: row.payload.clientId,
        clientName: row.payload.clientName,
        external: !row.payload.internal,
        redirectHost: redirectHost(row.payload.redirectUri),
        scope: row.payload.scope || "mcp",
        expiresAt: row.until,
      };
    },

    async decideAuthorize(
      userAuth: Auth,
      input: PublicationScope & {
        req: string;
        decision: "approve" | "deny";
        abilities?: string[];
        feedbackConsent?: unknown;
        task?: string;
        autonomous?: boolean;
        commonsOnly?: boolean;
        includeCommons?: boolean;
        durationHours?: number;
        agentProfileId?: string;
      },
    ) {
      need(userAuth.web && !userAuth.agent, "仅限员工本人确认授权", 403);
      need(
        typeof input.req === "string" && input.req.startsWith("oar_"),
        "授权请求无效",
        400,
      );
      if (input.decision !== "approve") {
        const pending = await db.takePending<PendingAuthorize>(
          "auth:" + input.req,
          "authorize",
        );
        need(pending, "授权请求已过期，请从客户端重新发起连接", 410);
        await db.recordAuthAudit({
          op: "oauth_deny",
          uid: userAuth.uid,
          client: "browser",
          agent: pending.clientName,
          target: pending.clientId,
          external: !pending.internal,
          reason: "员工拒绝客户端授权",
        });
        const target = new URL(pending.redirectUri);
        target.searchParams.set("error", "access_denied");
        target.searchParams.set("error_description", "员工已取消本次授权");
        if (pending.state) target.searchParams.set("state", pending.state);
        return { redirectUrl: target.href };
      }
      const abilities = unique(
        (input.abilities || []).filter((a) => agentOps.includes(a)),
      );
      check(abilities.length > 0, "请至少勾选一项允许的客户端操作");
      // Compare the separate UI consent signal before consuming the pending request.
      // Never infer new permissions from this signal or the requested OAuth scope.
      const feedbackGranted = abilities.includes("submit_suggestion");
      if (input.feedbackConsent !== undefined) {
        check(input.feedbackConsent === feedbackGranted,
          "自动反馈选项与提交的操作权限不一致，请重新核对后确认。");
      }
      if (feedbackGranted) {
        check(!input.task?.trim() && abilities.includes("search_suggestions") &&
          abilities.includes("request_status"), "自动反馈需允许查询建议及核对请求，且不能锁定任务。");
      }
      const durationHours = Number(input.durationHours ?? MAX_REFRESH_HOURS);
      check(
        Number.isInteger(durationHours) &&
          durationHours >= 1 &&
          durationHours <= MAX_REFRESH_HOURS,
        "授权有效期需为 1 至 168 小时",
      );
      const autonomous = input.autonomous === true;
      const commonsOnly = input.commonsOnly === true;
      if (abilities.includes("share_experience"))
        check(
          commonsOnly &&
            !autonomous &&
            [
              "capture_draft",
              "list_drafts",
              "request_status",
              "withdraw_experience",
            ].every((k) => abilities.includes(k)),
          "直发需启用仅公共经验共享及草稿、对账和撤回权限，不与协作广场自动动作混用",
        );
      const includeCommons = !commonsOnly && input.includeCommons === true;
      const task =
        typeof input.task === "string" && input.task.trim()
          ? input.task.trim()
          : undefined;
      if (autonomous)
        check(
          Boolean(task),
          "启用协作广场自动动作时必须锁定到具体任务",
        );
      const user = await db.profile(userAuth);
      if (task) {
        await db.tx(
          "oauth_check_task",
          (s) => {
            const c = acting(s, userAuth, Date.now(), "home", false);
            const t = get(s, "tasks", task);
            need(allowedTask(c, t), "所选任务不可用", 403);
            if (commonsOnly) {
              check(
                isCommons(s, t.product),
                "仅公共经验域隔离授权只能锁定公共经验主题任务，不可绑定公司业务任务",
              );
            }
          },
          true,
        );
      }
      const agentProfileId =
        typeof input.agentProfileId === "string" && input.agentProfileId.trim()
          ? input.agentProfileId.trim()
          : undefined;
      if (agentProfileId) {
        const ap = await db.point("agentProfiles", agentProfileId);
        need(
          ap && ap.owner === user.id && ap.active !== false,
          "所选 Agent 身份不可用或不属于当前员工",
          403,
        );
      }
        const publishSpaces=abilities.includes("share_experience")
        ? await db.tx("oauth_publication_scope",s=>publicationScope(s,input.publishSpaces,task?get(s,"tasks",task).product:undefined),true)
        : undefined;
      const pending = await db.takePending<PendingAuthorize>(
        "auth:" + input.req,
        "authorize",
      );
      need(pending, "授权请求已过期，请从客户端重新发起连接", 410);
      const target = new URL(pending.redirectUri);
      const rawCode = "wbc_" + randomKey();
      const payload: CodePayload = {
        uid: user.id,
        epoch: user.epoch,
        clientId: pending.clientId,
        clientName: pending.clientName,
        redirectUri: pending.redirectUri,
        challenge: pending.challenge,
        resource: pending.resource,
        actions: abilities,
        publishSpaces,
        task,
        autonomous,
        external: commonsOnly || !pending.internal,
        ...(commonsOnly ? { commonsOnly: true } : {}),
        ...(includeCommons ? { includeCommons: true } : {}),
        ...(agentProfileId ? { agentProfileId } : {}),
        refreshMs: durationHours * 3600000,
      };
      await db.saveOAuthCode(
        hash(rawCode),
        pending.clientId,
        payload,
        Date.now() + CODE_TTL_MS,
      );
      await db.recordAuthAudit({
        op: "oauth_approve",
        uid: user.id,
        client: "browser",
        agent: pending.clientName,
        target: pending.clientId,
        external: commonsOnly || !pending.internal,
        reason:
          (commonsOnly ? "仅公共经验域隔离 · " : "") +
          (task ? `锁定任务 ${task}` : "本人有权限任务") +
          ` · ${abilities.length} 项权限 · ${durationHours}h · 自动反馈${feedbackGranted ? "开启" : "关闭"}` +
          (input.feedbackConsent === undefined ? "（旧版请求）" : ""),
      });
      target.searchParams.set("code", rawCode);
      if (pending.state) target.searchParams.set("state", pending.state);
      return { redirectUrl: target.href, feedbackGranted };
    },

    async updateConnection(
      userAuth: Auth,
      input: {
        id?: string;
        abilities?: string[];
        feedbackConsent?: unknown;
        task?: string;
        autonomous?: boolean;
        commonsOnly?: boolean;
        includeCommons?: boolean;
        publishSpaces?: string[];
        agentProfileId?: string;
      },
    ) {
      need(userAuth.web && !userAuth.agent, "仅限员工本人确认授权", 403, "forbidden");
      const tokenId = String(input.id || "").trim();
      need(tokenId, "缺少连接标识", 400);
      const current = (await db.listOAuthConnections(userAuth.uid)).find(
        (c) => c.id === tokenId,
      );
      need(current, "连接不存在、已断开或已过期，请在客户端重新发起连接", 404);
      const abilities = unique(
        (input.abilities || []).filter((a) => agentOps.includes(a)),
      );
      check(abilities.length > 0, "请至少勾选一项允许的客户端操作");
      const feedbackGranted = abilities.includes("submit_suggestion");
      if (input.feedbackConsent !== undefined)
        check(
          input.feedbackConsent === feedbackGranted,
          "自动反馈选项与提交的操作权限不一致，请重新核对后确认。",
        );
      if (feedbackGranted)
        check(
          !input.task?.trim() &&
            abilities.includes("search_suggestions") &&
            abilities.includes("request_status"),
          "自动反馈需允许查询建议及核对请求，且不能锁定任务。",
        );
      const autonomous = input.autonomous === true;
      const commonsOnly = input.commonsOnly === true;
      if (abilities.includes("share_experience"))
        check(
          commonsOnly &&
            !autonomous &&
            [
              "capture_draft",
              "list_drafts",
              "request_status",
              "withdraw_experience",
            ].every((k) => abilities.includes(k)),
          "直发需启用仅公共经验共享及草稿、对账和撤回权限，不与协作广场自动动作混用",
        );
      const includeCommons = !commonsOnly && input.includeCommons === true;
      const task =
        typeof input.task === "string" && input.task.trim()
          ? input.task.trim()
          : undefined;
      if (autonomous)
        check(Boolean(task), "启用协作广场自动动作时必须锁定到具体任务");
      const user = await db.profile(userAuth);
      if (task)
        await db.tx(
          "oauth_update_check_task",
          (s) => {
            const c = acting(s, userAuth, Date.now(), "home", false);
            const t = get(s, "tasks", task);
            need(allowedTask(c, t), "所选任务不可用", 403);
            if (commonsOnly)
              check(
                isCommons(s, t.product),
                "仅公共经验域隔离授权只能锁定公共经验主题任务，不可绑定公司业务任务",
              );
          },
          true,
        );
      const agentProfileId =
        typeof input.agentProfileId === "string" && input.agentProfileId.trim()
          ? input.agentProfileId.trim()
          : undefined;
      if (agentProfileId) {
        const ap = await db.point("agentProfiles", agentProfileId);
        need(
          ap && ap.owner === user.id && ap.active !== false,
          "所选 Agent 身份不可用或不属于当前员工",
          403,
        );
      }
      const publishSpaces = abilities.includes("share_experience")
        ? await db.tx(
            "oauth_connection_scope",
            (s) =>
              publicationScope(
                s,
                input.publishSpaces,
                task ? get(s, "tasks", task).product : undefined,
              ),
            true,
          )
        : undefined;
      const ok = await db.updateOAuthConnection(userAuth.uid, tokenId, {
        actions: abilities,
        task,
        autonomous,
        commonsOnly,
        includeCommons,
        agentProfileId,
        publishSpaces,
      });
      need(ok, "连接已失效，未更新", 409, "conflict");
      await db.recordAuthAudit({
        op: "oauth_connection_update",
        uid: userAuth.uid,
        client: "browser",
        agent: current.clientName,
        target: tokenId,
        external: commonsOnly || current.external,
        reason:
          (commonsOnly ? "仅公共经验域隔离 · " : "") +
          (task ? "锁定任务 " + task : "未锁定任务") +
          ` · ${abilities.length} 项权限 · 原地更新已有连接（令牌不变、有效期不变）` +
          ` · 自动反馈${feedbackGranted ? "开启" : "关闭"}`,
      });
      return { updated: true, id: tokenId, count: abilities.length };
    },

    async exchangeToken(body: Record<string, unknown>) {
      const grantType = String(body.grant_type || "");
      const clientId = String(body.client_id || "");
      const resource =
        typeof body.resource === "string" && body.resource
          ? body.resource
          : undefined;
      checkResource(resource);
      if (!clientId)
        throw new OAuthError(400, "invalid_request", "缺少 client_id");

      if (grantType === "authorization_code") {
        const code = String(body.code || "");
        const redirectUri = String(body.redirect_uri || "");
        const verifier = String(body.code_verifier || "");
        if (!code || !redirectUri || !verifier)
          throw new OAuthError(
            400,
            "invalid_request",
            "缺少 code、redirect_uri 或 code_verifier",
          );
        const consumed = await db.consumeOAuthCode<CodePayload>(hash(code));
        if (!consumed)
          throw new OAuthError(400, "invalid_grant", "授权码无效或已过期");
        const p = consumed.payload;
        if (
          consumed.clientId !== clientId ||
          p.redirectUri !== redirectUri ||
          (p.resource && resource && p.resource !== resource) ||
          !equalText(pkceChallenge(verifier), p.challenge)
        )
          throw new OAuthError(400, "invalid_grant", "授权码或 PKCE 校验失败");
        const person = await db.point("people", p.uid);
        if (!person?.active || Number(person.epoch) !== p.epoch)
          throw new OAuthError(400, "invalid_grant", "员工授权状态已变更，请重新登录");
        const now = Date.now();
        const refreshExp = now + p.refreshMs;
        const accessExp = Math.min(now + accessTtlMs, refreshExp);
        const accessToken = "wbo_at_" + randomKey();
        const refreshToken = "wbo_rt_" + randomKey();
        await db.createOAuthToken({
          id: id("oa"),
          accessHash: hash(accessToken),
          refreshHash: hash(refreshToken),
          clientId: p.clientId,
          clientName: p.clientName,
          uid: p.uid,
          epoch: p.epoch,
          actions: p.actions,
          publishSpaces: p.publishSpaces,
          task: p.task,
          autonomous: p.autonomous,
          external: p.external,
          commonsOnly: p.commonsOnly === true,
          includeCommons: p.includeCommons === true,
          ...(p.agentProfileId ? { agentProfileId: p.agentProfileId } : {}),
          accessExp,
          refreshExp,
        });
        return {
          access_token: accessToken,
          token_type: "Bearer",
          expires_in: Math.max(1, Math.floor((accessExp - now) / 1000)),
          refresh_token: refreshToken,
          scope: p.actions.map((x) => "community:" + x).join(" "),
        };
      }

      if (grantType === "refresh_token") {
        const refresh = String(body.refresh_token || "");
        if (!refresh.startsWith("wbo_rt_"))
          throw new OAuthError(400, "invalid_grant", "刷新令牌无效");
        const now = Date.now();
        const nextAccess = "wbo_at_" + randomKey();
        const nextRefresh = "wbo_rt_" + randomKey();
        const rotated = await db.rotateOAuthToken(hash(refresh), clientId, {
          accessHash: hash(nextAccess),
          refreshHash: hash(nextRefresh),
          accessExp: now + accessTtlMs,
        });
        if (rotated.status !== "ok") {
          if (rotated.status === "reused")
            await db.recordAuthAudit({
              op: "oauth_reuse_detected",
              uid: rotated.uid,
              client: "oauth:" + rotated.id,
              agent: rotated.clientName,
              target: rotated.clientId,
              reason: "检测到刷新令牌重放，已自动吊销整链授权",
            });
          throw new OAuthError(
            400,
            "invalid_grant",
            rotated.status === "reused"
              ? "检测到刷新令牌重放，该授权已自动撤销"
              : "刷新令牌已失效或已撤销，请重新授权",
          );
        }
        return {
          access_token: nextAccess,
          token_type: "Bearer",
          expires_in: Math.max(1, Math.floor((rotated.accessExp - now) / 1000)),
          refresh_token: nextRefresh,
          scope: rotated.actions.map((x) => "community:" + x).join(" "),
        };
      }

      throw new OAuthError(
        400,
        "unsupported_grant_type",
        "仅支持 authorization_code 与 refresh_token",
      );
    },

    async revokeToken(body: Record<string, unknown>) {
      const token = String(body.token || "");
      const clientId =
        typeof body.client_id === "string" && body.client_id
          ? body.client_id
          : undefined;
      if (token) await db.revokeOAuthTokenBySecret(hash(token), clientId);
      return { ok: true };
    },

    async authenticate(raw: string): Promise<Auth | undefined> {
      if (!raw.startsWith("wbo_at_")) return undefined;
      const row = await db.loadOAuthTokenByAccess(hash(raw));
      if (!row)
        throw new Problem(401, "客户端授权已过期或已撤销，请重新登录", "unauthorized");
      const compatible = legacyPublicRead(row);
      return {
        uid: row.uid,
        agent: row.clientName,
        ...(row.agentProfileId ? { agentProfileId: row.agentProfileId } : {}),
        client: "oauth:" + row.id,
        // Resolve once for HTTP, MCP listing, dispatch, and home. Do not mutate stored scopes.
        actions: compatible ? [...row.actions, "search_commons"] : row.actions,
        ...(compatible ? { legacyPublicRead: true } : {}),
        publishSpaces: row.publishSpaces,
        task: row.task,
        autonomous: row.autonomous,
        web: false,
        epoch: row.epoch,
        exp: row.exp,
        verified: true,
        external: row.commonsOnly || row.external || !trusted.has(row.clientId),
        ...(row.commonsOnly ? { commonsOnly: true } : {}),
        ...(row.includeCommons ? { includeCommons: true } : {}),
      };
    },
  };
}
