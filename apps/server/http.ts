import { roomFeishu } from "../../packages/adapters/room-feishu.ts";
import { registerDuet } from "./duet.ts";
import { legacyPublicRead } from "../../packages/adapters/legacy-public-read.ts";
import Fastify, { type FastifyRequest, type FastifyReply } from "fastify";
import cookies from "@fastify/cookie";
import serveStatic from "@fastify/static";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import {
  auditHookFailures,
  observe,
  measuresText,
  report,
} from "../../packages/db/telemetry.ts";
import { z } from "zod";
const equal = (a: unknown, b: string) =>
  typeof a === "string" &&
  Buffer.byteLength(a) === Buffer.byteLength(b) &&
  timingSafeEqual(Buffer.from(a), Buffer.from(b));
const dist = fileURLToPath(new URL("../../dist/", import.meta.url));
import { existsSync } from "node:fs";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  type Auth,
  Problem,
  need,
  hash,
  values,
  get,
  check,
} from "../../packages/domain/model.ts";
import {
  agentOps,
  JSON_BODY_LIMIT_BYTES,
} from "../../packages/contracts/actions.ts";
import { Service } from "../../packages/domain/service.ts";
import { Store } from "../../packages/db/store.ts";
import {
  type IdentityProvider,
  adminIdSet,
  randomKey,
  safeReturnTo,
  syncLoginIdentity,
} from "../../packages/adapters/identity.ts";
import {
  DIRECTORY_REFRESH_MS,
  directoryStatus,
  type DirectoryStatus,
} from "../../packages/domain/directory-status.ts";
import {
  OAuthError,
  oauthBroker,
} from "../../packages/adapters/oauth-broker.ts";
import { tools } from "./mcp.ts";
import { mountKnowledgePages } from "./pages.ts";
import { registerRoomWeb, type RoomSource } from "./room-web.ts";
import { privateIPv4, productionOrigin } from "./listener.ts";
import {
  envRateLimitMode,
  envShareMode,
  envUiMode,
  type RateLimitMode,
} from "../../packages/domain/share-mode.ts";
type Options = {
  db: Store;
  roomSource?: RoomSource;
  origin: string;
  demo?: boolean;
  allowLanHttp?: boolean;
  jit?: boolean;
  adminIds?: string[];
  tokens?: Map<string, Auth>;
  provider?: IdentityProvider;
  rateLimitMode?: RateLimitMode;
  rateLimitMax?: number;
  oauth?: {
    internalClients?: string[];
    redirectAllowlist?: string[];
    accessTtlMs?: number;
  };
};
export async function application({
  db,
  roomSource,
  origin,
  demo = false,
  allowLanHttp = false,
  jit = false,
  adminIds,
  tokens,
  provider,
  rateLimitMode,
  rateLimitMax,
  oauth,
}: Options) {
  const effectiveRateMode = rateLimitMode ?? envRateLimitMode();
  envShareMode();
  envUiMode();
  const maxPerMinute = rateLimitMax ?? (demo ? 10000 : 900);
  const base = demo ? new URL(origin) : productionOrigin(origin, allowLanHttp);
  const lan = !demo && base.protocol === "http:";
  if (demo) {
    check(base.hostname === "127.0.0.1" && !provider, "演示仅允许回环地址");
  } else
    check(
      provider &&
        !tokens &&
        (db.flags.sourceCheck || db.flags.localAcl) &&
        (!lan || provider.mode === "feishu"),
      "生产配置缺失",
    );
  const proxies = demo
    ? []
    : (process.env.WB_TRUSTED_PROXIES || "")
        .split(",")
        .map((k) => k.trim())
        .filter(Boolean);
  check(
    !lan || (!proxies.length && effectiveRateMode !== "gateway"),
    "内网 HTTP 仅支持直连",
  );
  check(
    proxies.every((p) => {
      const [ip, width, ...rest] = p.split("/");
      return (
        !rest.length &&
        isIP(ip) &&
        (!width ||
          (/^\d+$/.test(width) &&
            Number(width) > 0 &&
            Number(width) <= (isIP(ip) === 6 ? 128 : 32)))
      );
    }),
    "反代只接受具体 IP 或非全网 CIDR",
  );
  const app = Fastify({
    trustProxy: proxies.length ? proxies : false,
    logger: false,
    bodyLimit: JSON_BODY_LIMIT_BYTES,
    requestTimeout: 15000,
  });
  const service = new Service(db);
  const broker = oauthBroker({
    db,
    origin,
    demo,
    externalIssuer: provider?.issuer,
    ...oauth,
  });
  await app.register(cookies);
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(String(body || ""))));
      } catch (err) {
        done(err as Error);
      }
    },
  );
  const sessionName = lan ? "wb_lan_" + (base.port || 80) : "wb_session";
  const stateName = lan ? "oidc_lan_" + (base.port || 80) : "oidc_state";
  // Keep LAN credentials out of the HTTPS session namespace, including after a switch.
  const storeKey = (token: string) => (lan ? `lan|${origin}|${token}` : token);
  const sessionKey = (r: FastifyRequest) => {
    const token = r.cookies[sessionName];
    return token && /^[A-Za-z0-9_-]+$/.test(token)
      ? storeKey(token)
      : undefined;
  };
  const cookie = {
    path: "/",
    secure: !demo && !lan,
    httpOnly: true,
    sameSite: "strict" as const,
  };
  const stateCookie = {
    ...cookie,
    path: lan ? "/auth/callback" : "/",
    sameSite: "lax" as const,
  };
  const csrf = (token: string) => hash("csrf|" + token);
  const touchSessionCookie = (
    r: FastifyRequest,
    reply: FastifyReply | undefined,
    user: Auth | undefined,
  ) => {
    const rawToken = r.cookies?.[sessionName];
    if (!reply || typeof rawToken !== "string" || !rawToken) return;
    if (!user || !user.exp) {
      reply.clearCookie(sessionName, cookie);
      return;
    }
    const now = db.flags.now?.() ?? Date.now();
    const maxAge = Math.max(0, Math.floor((user.exp - now) / 1000));
    if (maxAge > 0) {
      reply.setCookie(sessionName, rawToken, {
        ...cookie,
        maxAge,
      });
    } else {
      reply.clearCookie(sessionName, cookie);
    }
  };
  async function login(
    reply: FastifyReply,
    uid: string,
    exp = (db.flags.now?.() ?? Date.now()) + db.sessionTtlMs,
  ) {
    const token = randomKey(),
      p: Auth = { uid, client: "browser", web: true, exp, verified: true };
    const u = await db.profile(p);
    p.epoch = u.epoch;
    const session = await db.saveSession(storeKey(token), p, exp);
    const maxAge = Math.max(
      0,
      Math.floor((session.exp! - (db.flags.now?.() ?? Date.now())) / 1000),
    );
    if (maxAge > 0) reply.setCookie(sessionName, token, { ...cookie, maxAge });
    else reply.clearCookie(sessionName, cookie);
    return { name: u.name, uid, csrf: csrf(storeKey(token)) };
  }
  const loginErrorPage = (reply: FastifyReply, status?: DirectoryStatus) => {
    const last = status?.lastResult;
    const formatTime = (at: number) =>
      new Date(at).toLocaleString("zh-CN", {
        month: "numeric",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
    const checked = status?.lastSyncAt
      ? formatTime(status.lastSyncAt)
      : "尚未成功读取";
    const result = last
      ? last.state === "ok"
        ? `成功（${formatTime(last.at)}）`
        : `失败（${formatTime(last.at)}）`
      : "尚无同步结果";
    const refreshSeconds = Math.round(DIRECTORY_REFRESH_MS / 1000);
    return reply
      .code(200)
      .type("text/html; charset=utf-8")
      .send(
        `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" type="image/png" href="/brand/favicon-64.png"><title>账号尚未进入人员范围 · 星环茶室</title><style>body{font-family:"Inter","Plus Jakarta Sans","PingFang SC","Microsoft YaHei UI",sans-serif;background:#F7F8FC;color:#231B52;margin:0;padding:48px 20px}.box{max-width:560px;margin:0 auto;background:#FFF;border:1px solid #ECEEF6;border-radius:16px;padding:28px;box-shadow:0 2px 10px rgba(35,27,82,.03)}h1{font-size:20px;margin:0 0 12px}.brand{font-size:16px;font-weight:700;margin-bottom:16px}p{color:#3A3D52;line-height:1.7;margin:8px 0}.facts{background:#F7F8FC;border-radius:10px;padding:12px 14px;margin:16px 0}a{color:#523EE8;font-weight:600;text-decoration:none}.btn{display:inline-block;background:#523EE8;color:#fff;padding:10px 18px;border-radius:10px;margin-top:10px}small{color:#6D7190}</style></head><body><main class="box"><div class="brand">星环茶室 · HALO COMMONS</div><h1>你的账号还没进入本站人员范围</h1><p>登录提供商已完成身份验证，但本人尚未被目录同步纳入本站人员表，因此不会创建会话。请等待下一次目录同步，或联系管理员确认人员范围。后台通常每 ${refreshSeconds} 秒同步一次，建议等待 1 分钟；若届时仍无变化，请联系管理员。</p><div class="facts" data-testid="unprovisioned-status"><p><b>目录状态：</b>${status?.sourceLabel || "尚未读取"}</p><p><b>最近一次成功同步：</b>${checked}</p><p><b>最近一次同步结果：</b>${result}</p></div><small>同步完成后返回登录页重新登录即可正常使用，无需管理员手工建人。</small><p><a class="btn" href="/auth/login">返回登录</a></p></main></body></html>`,
      );
  };
  const reqIds = new WeakMap<FastifyRequest, string>();
  const getRequestId = (req: FastifyRequest) => {
    const existing = reqIds.get(req);
    if (existing) return existing;
    const raw = req.headers["x-request-id"];
    const incoming = Array.isArray(raw) ? raw[0] : raw;
    const idVal =
      typeof incoming === "string" &&
      !/xd_[A-Za-z0-9_-]{43}/.test(incoming) &&
      /^[A-Za-z0-9._-]{4,64}$/.test(incoming.trim())
        ? incoming.trim()
        : "req_" + randomKey().slice(0, 12);
    reqIds.set(req, idVal);
    return idVal;
  };
  const scrubText = (input: unknown) =>
    String(input || "")
      .replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]")
      .replace(
        /\b(?:wb|wbo_at|wbo_rt|wbc|oar|xd)_[A-Za-z0-9_-]{6,}/g,
        "[redacted_token]",
      )
      .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgresql://[redacted]")
      .replace(
        /(?:password|secret|token|cookie|authorization)\s*[:=]\s*[^\s,;]+/gi,
        "[redacted_kv]",
      )
      .replace(/[A-Za-z]:\\[^\s:)]+[/\\]/g, "")
      .replace(/\/(?:Users|home)\/[^\s:)]+\//g, "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 160);
  const topFrame = (e: any) => {
    const stack = typeof e?.stack === "string" ? e.stack.split("\n") : [];
    const hit =
      stack.slice(1).find((line: string) => !line.includes("node:internal")) ||
      stack[1] ||
      "";
    return scrubText(hit);
  };
  const rates = new Map<string, { at: number; n: number }>();
  const sweep = setInterval(() => {
    for (const [ip, v] of rates)
      if (v.at <= Date.now() - 60000) rates.delete(ip);
  }, 60000);
  sweep.unref();
  app.addHook("onClose", async () => {
    clearInterval(sweep);
  });
  app.addHook("onResponse", async (req, rep) => {
    observe("request_ms", rep.elapsedTime);
    observe("status_" + Math.floor(rep.statusCode / 100) + "xx");
    if (!demo) {
      const rawPath = req.url.split("?")[0];
      const opName = rawPath.startsWith("/api/")
        ? rawPath
            .slice(5)
            .replace(/[^a-zA-Z0-9_]/g, "")
            .slice(0, 48)
        : "";
      report("request", {
        requestId: getRequestId(req),
        method: req.method,
        route: req.routeOptions.url || "unknown",
        ...(opName ? { op: opName } : {}),
        status: rep.statusCode,
        ms: Math.round(rep.elapsedTime),
      });
    }
  });
  app.addHook("onRequest", async (req, reply) => {
    const requestId = getRequestId(req);
    reply.headers({
      "X-Request-Id": requestId,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy":
        "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
    });
    const path = (lan && req.routeOptions.url) || req.url.split("?")[0];
    const duetRoute = req.routeOptions.url?.startsWith("/duet/")
      ? req.routeOptions.url
      : undefined;
    if (lan) {
      need(privateIPv4(req.raw.socket.remoteAddress), "仅限内网访问", 403);
      // No bearer credentials or agent authorization over plaintext. Existing
      // connections may still be viewed and revoked through the web session.
      need(
        req.headers.authorization === undefined &&
          !path.startsWith("/skills/bitan/") &&
          !path.startsWith("/.well-known/") &&
          (!path.startsWith("/oauth/") ||
            [
              "/oauth/connections",
              "/oauth/connections/update",
              "/oauth/connections/revoke",
              "/oauth/connections/revoke_all",
            ].includes(path)) &&
          !["/tools", "/mcp", "/metrics", "/skill.md"].includes(path),
        "此功能需要 HTTPS",
        403,
      );
    }
    const oauthPublicPost =
      path === "/mcp" ||
      path === "/oauth/register" ||
      path === "/oauth/token" ||
      path === "/oauth/revoke";
    need(req.headers.host === base.host, "入口不可用", 403);
    if (req.headers.origin)
      need(req.headers.origin === origin, "来源不允许", 403);
    if (req.method === "POST" && !req.headers.authorization && !oauthPublicPost)
      need(req.headers.origin === origin, "来源不允许", 403);
    // Desktop heartbeat traffic has a separate per-IP bucket from the web and MCP.
    const k = duetRoute === "/duet/rpc" ? "duet:rpc:" + req.ip : req.ip;
    if (effectiveRateMode === "memory") {
      let x = rates.get(k);
      if (!x || Date.now() - x.at > 60000) {
        x = { n: 0, at: Date.now() };
        need(rates.size < 50000 || rates.has(k), "请求繁忙", 429);
        rates.set(k, x);
      }
      need(++x.n <= maxPerMinute, "稍后再试", 429);
    } else if (effectiveRateMode === "postgres") {
      const ok = await db.checkRateLimit(k, maxPerMinute, 60000);
      need(ok, "稍后再试", 429);
    }
    // effectiveRateMode === "gateway": delegate IP rate limiting to trusted reverse proxy/WAF.
    if (
      !demo &&
      db.flags.sourceCheck &&
      (duetRoute ||
        ["/mcp", "/tools", "/api/", "/admin/"].some((p) => path.startsWith(p)))
    ) {
      const sync = (await db.point("policies", "system"))?.lastSync;
      need(sync > Date.now() - 60000, "目录状态不可核实", 503);
    }
  });
  app.setErrorHandler((e: any, req, reply) => {
    const requestId = getRequestId(req);
    reply.header("X-Request-Id", requestId);
    if (e instanceof OAuthError) {
      reply.header("Pragma", "no-cache");
      return reply
        .code(e.status)
        .send({ error: e.error, error_description: e.description });
    }
    const p = e instanceof Problem;
    if (!p && !e.statusCode)
      report("error", {
        requestId,
        method: req.method,
        route: req.routeOptions?.url || req.url.split("?")[0] || "unknown",
        code: String(e?.code ?? e?.constructor?.name ?? "Error"),
        summary: scrubText(e?.message || e?.name || "unexpected error"),
        frame: topFrame(e),
      });
    if (!lan && p && e.status === 401)
      reply.header(
        "WWW-Authenticate",
        'Bearer resource_metadata="' +
          origin +
          "/.well-known/oauth-protected-resource" +
          (req.url.split("?")[0] === "/mcp" ? "/mcp" : "/api") +
          '"',
      );
    if (!p && e.statusCode === 413)
      return reply.code(413).send({
        error: "body_too_large",
        message: `请求内容超过 ${JSON_BODY_LIMIT_BYTES} 字节，请精简正文或改用附件`,
        requestId,
      });
    if (!p && e.statusCode === 415)
      return reply.code(415).send({
        error: "unsupported_media_type",
        message: "不支持的请求内容类型，请检查 Content-Type",
        requestId,
      });
    if (!p && e.statusCode === 400)
      return reply.code(400).send({
        error: "bad_request",
        message: "请求格式有误，请检查请求内容",
        requestId,
      });
    return reply.code(p ? e.status : 503).send({
      error: p ? e.code : "unavailable",
      message: p ? e.message : "请求未完成，请核对状态后再试",
      requestId,
    });
  });
  async function authenticate(
    r: FastifyRequest,
    remote = false,
    reply?: FastifyReply,
  ): Promise<Auth> {
    const value = r.headers.authorization;
    if (value) {
      need(/^Bearer [^\s]+$/.test(value), "请重新授权", 401);
      const raw = value.slice(7);
      // A desktop token is local to Duet. Never forward it to an identity provider.
      need(!raw.startsWith("xd_"), "请重新授权", 401);
      if (tokens?.has(raw)) return tokens.get(raw)!;
      if (raw.startsWith("wb_") && !remote) {
        const digest = hash(raw);
        const g = await db.point("grants", digest, true);
        need(
          g && equal(g.digest, digest) && g.exp > Date.now(),
          "请重新授权",
          401,
        );
        return {
          uid: g.owner,
          agent: g.agent,
          ...(g.agentProfileId ? { agentProfileId: g.agentProfileId } : {}),
          autonomous: g.autonomous === true,
          ...(g.commonsOnly === true ? { commonsOnly: true } : {}),
          publishSpaces: g.publishSpaces,
          ...(g.includeCommons === true ? { includeCommons: true } : {}),
          actions: g.actions,
          client: "grant:" + g.id,
          task: g.task,
          web: false,
          epoch: g.epoch,
          exp: g.exp,
          verified: true,
          external: true,
        } satisfies Auth;
      }
      if (raw.startsWith("wbo_at_")) {
        const oauthUser = await broker.authenticate(raw);
        if (oauthUser) return oauthUser;
      }
      if (provider?.token)
        try {
          return await provider.token(raw, remote ? "/mcp" : "/api");
        } catch {}
      throw new Problem(401, "请重新授权", "unauthorized");
    }
    need(!remote, "请重新授权", 401);
    const key = sessionKey(r);
    need(key && equal(r.headers["x-wb-csrf"], csrf(key)), "请登录", 401);
    const user = await db.loadSession(key);
    touchSessionCookie(r, reply, user);
    need(user, "请登录", 401);
    return user;
  }
  async function sessionUser(
    r: FastifyRequest,
    requireCsrf = false,
    reply?: FastifyReply,
    role?: "admin",
  ) {
    const key = sessionKey(r);
    need(key, "请登录", 401);
    if (requireCsrf)
      need(equal(r.headers["x-wb-csrf"], csrf(key)), "请登录", 401);
    const user = await db.loadSession(key);
    touchSessionCookie(r, reply, user);
    need(user, "请登录", 401);
    const profile = await db.profile(user);
    if (role === "admin")
      need(
        user.web && !user.agent && profile.admin && !r.headers.authorization,
        "仅管理员本人可查看",
        403,
      );
    return user;
  }
  function oauthBody(r: FastifyRequest): Record<string, unknown> {
    const body =
      r.body && typeof r.body === "object"
        ? ({ ...(r.body as Record<string, unknown>) } as Record<
            string,
            unknown
          >)
        : {};
    if (!body.client_id && typeof r.headers.authorization === "string") {
      const m = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(r.headers.authorization);
      if (m) {
        const decoded = Buffer.from(m[1], "base64").toString("utf8");
        const sep = decoded.indexOf(":");
        const cid = sep === -1 ? decoded : decoded.slice(0, sep);
        if (cid) body.client_id = cid;
      }
    }
    return body;
  }
  app.get("/healthz", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    let ready = false;
    try {
      ready = await db.ready();
    } catch {
      ready = false;
    }
    let writeOk = false;
    if (ready) {
      try {
        writeOk = await db.writeProbe();
      } catch {
        writeOk = false;
      }
    }
    const ok = ready && writeOk;
    return reply.code(ok ? 200 : 503).send({ ok, ready, writeOk });
  });
  app.get("/metrics", async (req, reply) => {
    const expected = process.env.WB_METRICS_TOKEN;
    need(
      expected &&
        expected.length >= 24 &&
        equal(req.headers.authorization, "Bearer " + expected),
    );
    return reply.type("text/plain; version=0.0.4").send(measuresText());
  });
  const auditFilter = z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[^\u0000-\u001f]+$/);
  const auditQuery = z.strictObject({
    uid: auditFilter.optional(),
    target: auditFilter.optional(),
    cursor: z
      .string()
      .regex(/^\d{1,15}:sa-[0-9a-f]{64}$/)
      .optional(),
  });
  app.get("/admin/sensitive-audit", async (r, reply) => {
    await sessionUser(r, false, reply, "admin");
    const query = auditQuery.safeParse(r.query);
    need(query.success, "操作轨迹筛选参数有误", 400);
    return {
      ...(await db.sensitiveActions(query.data)),
      failures: auditHookFailures(db.tenant),
    };
  });
  const source =
    process.env.WB_ROOM_ENABLED === "true" &&
    process.env.WB_DUET_DISABLED !== "true"
      ? demo
        ? roomSource
        : base.protocol === "https:" &&
            provider?.mode === "feishu" &&
            process.env.WB_ROOM_EXCLUSIVE === "true"
          ? {
              tenantKey: process.env.WB_ROOM_TENANT_KEY!,
              listMembers: roomFeishu(async () => {}).listMembers,
            }
          : undefined
      : undefined;
  if (
    (demo || base.protocol === "https:") &&
    process.env.WB_DUET_DISABLED !== "true"
  )
    registerDuet(app, db, sessionUser, source);
  if (source)
    registerRoomWeb(
      app,
      db,
      async (r, reply, write) => {
        if (r.headers.authorization !== undefined) return;
        const user = await sessionUser(r, write, reply);
        if (
          user.web &&
          user.verified &&
          !user.agent &&
          user.epoch !== undefined
        )
          return {
            uid: user.uid,
            epoch: user.epoch,
            sessionHash: hash(sessionKey(r)!),
          };
      },
      source,
    );
  app.get("/auth/session", async (r, reply) => {
    const key = sessionKey(r),
      u = key ? await db.loadSession(key) : undefined;
    touchSessionCookie(r, reply, u);
    let identity;
    if (u)
      try {
        const person = await db.profile(u);
        identity = { uid: u.uid, name: person.name, csrf: csrf(key!) };
      } catch {}
    const accounts = demo
      ? await db.tx(
          "accounts",
          (s) =>
            values(s.people)
              .filter((x) => x.active)
              .map((u) => ({ id: u.id, name: u.name, role: u.role })),
          true,
        )
      : [];
    return {
      demo,
      ...(lan ? { webOnly: true } : {}),
      accounts,
      identity,
      authMode: provider?.mode,
      authLabel: provider?.label,
    };
  });
  if (demo)
    app.post("/auth/demo", async (r, reply) => {
      const user = (r.body as any)?.uid;
      need(typeof user === "string");
      return login(reply, user);
    });
  if (provider) {
    app.get("/auth/login", async (r, reply) => {
      const limit =
        db.flags.rateLimitOverrides?.loginPer5Min ?? (demo ? 200 : 30);
      need(
        await db.checkRateLimit("login-ip:" + r.ip, limit, 300000),
        "登录尝试过于频繁，请稍后再试",
        429,
        "rate_limited",
      );
      const next = safeReturnTo((r.query as any)?.next);
      const p = await provider.login(next, { source: r.ip });
      reply.setCookie(stateName, p.state, { ...stateCookie, maxAge: 300 });
      return reply.redirect(p.url);
    });
    app.get("/auth/callback", async (r, reply) => {
      const state = r.cookies[stateName];
      need(state, "登录已失效", 401);
      const result = await provider.finish(new URL(r.url, origin), state);
      const synced = await syncLoginIdentity(db, result, {
        jit,
        adminIds: adminIdSet(adminIds),
      });
      if (synced?.status === "unprovisioned") {
        reply.clearCookie(stateName, stateCookie);
        return reply.redirect("/login?error=unprovisioned");
      }
      await login(reply, result.uid, result.exp);
      reply.clearCookie(stateName, stateCookie);
      return reply.redirect(safeReturnTo(result.returnTo) || "/");
    });
  }
  app.get("/login", async (r, reply) => {
    if ((r.query as any)?.error !== "unprovisioned") return reply.redirect("/");
    const status = await db.tx(
      "login_directory_status",
      (s) => directoryStatus(s, Date.now()),
      true,
    );
    return loginErrorPage(reply, status);
  });
  app.get("/.well-known/oauth-authorization-server", async () =>
    broker.authorizationServerMetadata(),
  );
  app.get("/.well-known/oauth-protected-resource", async () =>
    broker.protectedResourceMetadata("/mcp"),
  );
  for (const path of ["/mcp", "/api"] as const)
    app.get("/.well-known/oauth-protected-resource" + path, async () =>
      broker.protectedResourceMetadata(path),
    );
  app.post("/oauth/register", async (r, reply) => {
    const limit =
      db.flags.rateLimitOverrides?.oauthRegisterPerHour ?? (demo ? 200 : 30);
    if (!(await db.checkRateLimit("oauth-reg-ip:" + r.ip, limit, 3600000)))
      throw new OAuthError(
        429,
        "temporarily_unavailable",
        "该来源客户端注册过于频繁，请稍后再试",
      );
    const client = await broker.registerClient(oauthBody(r));
    reply.header("Pragma", "no-cache");
    return reply.code(201).send(client);
  });
  app.get("/oauth/authorize", async (r, reply) => {
    const { reqId } = await broker.beginAuthorize(
      (r.query || {}) as Record<string, unknown>,
      { source: r.ip },
    );
    const target = "/#authorize?req=" + encodeURIComponent(reqId);
    const key = sessionKey(r);
    const u = key ? await db.loadSession(key) : undefined;
    let active = false;
    if (u)
      try {
        await db.profile(u);
        active = true;
      } catch {}
    if (!active && provider)
      return reply.redirect("/auth/login?next=" + encodeURIComponent(target));
    return reply.redirect(target);
  });
  app.get("/oauth/request", async (r) => {
    await sessionUser(r, false);
    return broker.inspectAuthorize(String((r.query as any)?.req || ""));
  });
  app.post("/oauth/authorize", async (r) => {
    const user = await sessionUser(r, true);
    const b = (r.body || {}) as any;
    return broker.decideAuthorize(user, {
      req: b.req,
      decision: b.decision === "approve" ? "approve" : "deny",
      abilities: Array.isArray(b.abilities) ? b.abilities : undefined,
      feedbackConsent: b.feedbackConsent,
      task: typeof b.task === "string" ? b.task : undefined,
      autonomous: b.autonomous === true,
      commonsOnly: b.commonsOnly === true,
      publishSpaces: b.publishSpaces,
      includeCommons: b.includeCommons === true,
      durationHours:
        b.durationHours !== undefined ? Number(b.durationHours) : undefined,
      agentProfileId:
        typeof b.agentProfileId === "string" ? b.agentProfileId : undefined,
    });
  });
  app.post("/oauth/token", async (r, reply) => {
    const issued = await broker.exchangeToken(oauthBody(r));
    reply.header("Pragma", "no-cache");
    return issued;
  });
  app.post("/oauth/revoke", async (r, reply) => {
    reply.header("Pragma", "no-cache");
    return broker.revokeToken(oauthBody(r));
  });
  app.get("/oauth/connections", async (r, reply) => {
    const user = await sessionUser(r, false, reply);
    return (await db.listOAuthConnections(user.uid)).map((row) =>
      legacyPublicRead(row) ? { ...row, legacyPublicRead: true } : row,
    );
  });
  app.post("/oauth/connections/update", async (r, reply) => {
    const user = await sessionUser(r, true, reply);
    return broker.updateConnection(user, (r.body || {}) as any);
  });
  app.post("/oauth/connections/revoke", async (r, reply) => {
    const user = await sessionUser(r, true, reply);
    const tokenId = String((r.body as any)?.id || "");
    need(tokenId, "缺少连接标识", 400);
    const revoked = await db.revokeOAuthConnection(user.uid, tokenId);
    if (revoked)
      await db.recordAuthAudit({
        op: "oauth_revoke",
        uid: user.uid,
        client: "browser",
        target: tokenId,
        reason: "员工在接入与设置手动断开连接",
      });
    return { revoked };
  });
  app.post("/oauth/connections/revoke_all", async (r) => {
    const user = await sessionUser(r, true);
    const count = await db.revokeAllUserOAuthTokens(user.uid);
    if (count > 0)
      await db.recordAuthAudit({
        op: "oauth_revoke_all",
        uid: user.uid,
        client: "browser",
        reason: `员工一键断开全部 ${count} 个远程 MCP 客户端`,
      });
    return { count };
  });
  app.post("/auth/logout", async (r, reply) => {
    const key = sessionKey(r);
    if (key) {
      if ((r.body as any)?.revokeOAuth === true) {
        const u = await db.loadSession(key);
        if (u) {
          const count = await db.revokeAllUserOAuthTokens(u.uid);
          if (count > 0)
            await db.recordAuthAudit({
              op: "oauth_revoke_all",
              uid: u.uid,
              client: "browser",
              reason: `退出登录联动断开 ${count} 个远程 MCP 客户端`,
            });
        }
      }
      await db.logout(key);
    }
    reply.clearCookie(sessionName, cookie);
    return { ok: true };
  });
  app.post("/api/:op", async (r, reply) => {
    const auth = await authenticate(r, false, reply);
    const op = (r.params as any).op as string;
    need(!lan || op !== "delegate", "签发委托需要 HTTPS", 403);
    const out = await service.execute(auth, op, r.body);
    if (
      op === "traffic_decide" &&
      out?.state === "disabled" &&
      typeof (r.body as any)?.employee === "string"
    ) {
      const targetUid = String((r.body as any).employee);
      const count = await db.revokeAllUserOAuthTokens(targetUid);
      if (count > 0)
        await db.recordAuthAudit({
          op: "oauth_revoke_disabled",
          uid: auth.uid,
          client: auth.client,
          target: targetUid,
          reason: `流控停用联动断开 ${count} 个远程 MCP 客户端`,
        });
    }
    return out;
  });
  app.get("/tools", async (r) => {
    const u = await authenticate(r);
    await db.profile(u);
    return agentOps.filter((o) => !u.actions || u.actions.includes(o));
  });
  app.post("/mcp", async (r, reply) => {
    const u = await authenticate(r, true);
    await db.profile(u);
    const srv = tools(
      (op, input, transport) => service.execute(u, op, input, transport),
      u.actions,
    );
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    await srv.connect(transport);
    for (const [k, v] of Object.entries(reply.getHeaders()))
      if (v !== undefined) reply.raw.setHeader(k, v);
    reply.hijack();
    reply.raw.setHeader("Cache-Control", "no-store");
    reply.raw.once("close", () => {
      void srv.close();
    });
    await transport.handleRequest(r.raw, reply.raw, r.body);
  });
  for (const method of ["GET", "DELETE"] as const)
    app.route({
      method,
      url: "/mcp",
      handler: (_, rep) => rep.code(405).send(),
    });
  mountKnowledgePages(app, {
    db,
    service,
    origin,
    sessionKey,
    lan,
    demo,
    authenticateBearer: (r) => authenticate(r, false),
  });
  if (existsSync(dist + "/index.html"))
    await app.register(serveStatic, {
      root: dist,
      setHeaders: (res, path) => {
        if (
          /[\\/]assets[\\/][^/\\]+-[a-zA-Z0-9_-]{8,}\.(js|css|woff2|svg|png)$/.test(
            path,
          )
        )
          res.header("Cache-Control", "public, max-age=31536000, immutable");
        else if (/[\\/]brand[\\/][^/\\]+\.png$/.test(path))
          res.header("Cache-Control", "public, max-age=86400");
      },
      wildcard: true,
      cacheControl: false,
    });
  return app;
}
