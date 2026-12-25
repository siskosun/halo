import * as oidc from "openid-client";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Auth,
  type Item,
  type State,
  need,
  check,
  get,
  values,
  put,
  belongs,
  id,
  redactSensitiveText,
} from "../domain/model.ts";
import type { Store } from "../db/store.ts";
import { withdrawEvidence, notice, pathAccess } from "../domain/knowledge.ts";
import { z } from "zod";
import { closure } from "../domain/access.ts";
import { directoryMode } from "../domain/directory-status.ts";
import {
  commonsSpaceIdsForMember,
  ensureDefaultCommonsSpaces,
  isCommons,
  memberCanReviewSpace,
  memberHasSpace,
} from "../domain/commons.ts";
import {
  displayName,
  hasUnpairedSurrogate,
  key,
} from "../contracts/actions.ts";
export const randomKey = () => randomBytes(32).toString("base64url");
export const pkceChallenge = (verifier: string) =>
  createHash("sha256").update(verifier).digest("base64url");
export function safeReturnTo(value: unknown): string | undefined {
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
export const DEFAULT_ADMIN_CONFIG_PATH = fileURLToPath(
  new URL("../../config/admins.json", import.meta.url),
);
const adminConfigSchema = z
  .object({
    description: z.string().max(300).optional(),
    adminIds: z.array(z.string().trim().min(1).max(128)).max(200),
  })
  .strict();
let adminConfigCache:
  | { path: string; mtimeMs: number; size: number; ids: string[] }
  | undefined;
export function loadAdminIdsFromConfig(configPath?: string): string[] {
  const explicit =
    configPath !== undefined ? configPath : process.env.WB_ADMIN_CONFIG;
  const trimmed = explicit?.trim();
  if (trimmed && /^(?:none|-)$/i.test(trimmed)) return [];
  const isExplicit = Boolean(trimmed);
  const filePath = isExplicit ? resolve(trimmed!) : DEFAULT_ADMIN_CONFIG_PATH;
  if (!existsSync(filePath)) {
    if (isExplicit) throw Error("管理员配置文件不存在: " + filePath);
    return [];
  }
  const st = statSync(filePath);
  if (
    adminConfigCache &&
    adminConfigCache.path === filePath &&
    adminConfigCache.mtimeMs === st.mtimeMs &&
    adminConfigCache.size === st.size
  )
    return adminConfigCache.ids;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw Error("管理员配置文件 JSON 解析失败: " + filePath);
  }
  const parsed = adminConfigSchema.safeParse(parsedJson);
  if (!parsed.success) throw Error("管理员配置文件格式错误: " + filePath);
  const ids = Array.from(new Set(parsed.data.adminIds));
  adminConfigCache = {
    path: filePath,
    mtimeMs: st.mtimeMs,
    size: st.size,
    ids,
  };
  return ids;
}
export function adminIdSet(extra?: string[], configPath?: string) {
  const fromConfig = loadAdminIdsFromConfig(configPath);
  const fromEnv = (process.env.WB_ADMIN_IDS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  return new Set<string>([
    ...fromConfig,
    ...fromEnv,
    ...(extra || []).map((x) => x.trim()).filter(Boolean),
  ]);
}
export function matchesAdmin(
  ids: (string | undefined | null)[],
  admins = adminIdSet(),
) {
  return ids.some((x) => typeof x === "string" && admins.has(x.trim()));
}
export type IdentityProvider = {
  mode: "oidc" | "feishu";
  label: string;
  issuer?: string;
  login(
    returnTo?: string,
    meta?: { source?: string },
  ): Promise<{ url: string; state: string }>;
  finish(current: URL, state: string): Promise<{
    uid: string;
    exp: number;
    returnTo?: string;
    name?: string;
    openId?: string;
    unionId?: string;
    userId?: string;
  }>;
  token?: (token: string, resource: string) => Promise<Auth>;
};
export function readSessionMinutes() {
  const sessionMinutes = Number(process.env.WB_SESSION_MINUTES || 60);
  check(
    Number.isInteger(sessionMinutes) &&
      sessionMinutes >= 5 &&
      sessionMinutes <= 10080,
    "会话时长范围 5 至 10080 分钟",
  );
  return sessionMinutes;
}
export function env(name: string) {
  let v = process.env[name];
  if (!v) throw Error("缺少配置 " + name);
  return v;
}
function endpoint(n: string, fallback?: string, allowLoopback = false) {
  const raw = process.env[n] || fallback;
  if (!raw) throw Error("缺少配置 " + n);
  let s = new URL(raw);
  if (
    s.protocol !== "https:" &&
    !(allowLoopback && s.protocol === "http:" && s.hostname === "127.0.0.1")
  )
    throw Error(n + " 需 HTTPS");
  return s;
}
export const LOGIN_SOURCE_CAP = 25;
export const LOGIN_GLOBAL_CAP = 2000;
const PERSON_NAME_MAX_UNITS = 60;
/** 展示姓名的统一规范化：修正代理项、移除控制字符、折叠空白、按完整码点截断并满足展示名契约。 */
export function normalizePersonName(name: string | undefined, fallback = "") {
  const normalize = (value: string | undefined) => {
    const cleaned = String(value || "")
      .replace(
        /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
        "\uFFFD",
      )
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    let truncated = "";
    for (const char of cleaned) {
      if (truncated.length + char.length > PERSON_NAME_MAX_UNITS) break;
      truncated += char;
    }
    return truncated.trimEnd();
  };
  for (const candidate of [normalize(name), normalize(fallback)]) {
    if (hasUnpairedSurrogate(candidate)) continue;
    const parsed = displayName.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return "";
}
function pendingStore(db?: Store) {
  const local = new Map<
    string,
    { payload: Record<string, unknown>; until: number }
  >();
  return {
    async save(
      state: string,
      payload: Record<string, unknown>,
      until: number,
      source?: string,
    ) {
      const src = String(source || "unknown").slice(0, 64);
      const body = { ...payload, _src: src };
      if (db) {
        const sourceCount = await db.countPending("login", src);
        need(
          sourceCount < LOGIN_SOURCE_CAP &&
            (await db.countPending("login")) < LOGIN_GLOBAL_CAP,
          "登录尝试过于频繁，请稍后再试",
          429,
          "rate_limited",
        );
        await db.savePending("login:" + state, "login", body, until);
        return;
      }
      for (const [k, v] of local) if (v.until < Date.now()) local.delete(k);
      let fromSource = 0;
      for (const v of local.values()) if (v.payload._src === src) fromSource++;
      need(
        fromSource < LOGIN_SOURCE_CAP && local.size < LOGIN_GLOBAL_CAP,
        "登录尝试过于频繁，请稍后再试",
        429,
        "rate_limited",
      );
      local.set(state, { payload: body, until });
    },
    async take<T extends Record<string, unknown>>(state: string) {
      if (db) return db.takePending<T>("login:" + state, "login");
      const entry = local.get(state);
      local.delete(state);
      return entry && entry.until > Date.now() ? (entry.payload as T) : undefined;
    },
  };
}
export async function oidcProvider(
  publicUrl: string,
  db?: Store,
): Promise<IdentityProvider> {
  const issuer = endpoint("WB_ISSUER");
  const config = await oidc.discovery(
    issuer,
    env("WB_CLIENT_ID"),
    env("WB_CLIENT_SECRET"),
  );
  const jwks = createRemoteJWKSet(new URL(config.serverMetadata().jwks_uri!));
  const csv = (s: string) =>
    s
      .split(",")
      .map((k) => k.trim())
      .filter(Boolean);
  const clients = new Set(csv(env("WB_ALLOWED_CLIENTS")));
  const sessionMinutes = readSessionMinutes();
  const trusted = new Set(csv(process.env.WB_INTERNAL_CLIENTS || ""));
  const pending = pendingStore(db);
  return {
    mode: "oidc",
    label: "公司账号登录",
    async login(returnTo?: string, meta?: { source?: string }) {
      const state = oidc.randomState(),
        nonce = oidc.randomNonce(),
        verifier = oidc.randomPKCECodeVerifier();
      await pending.save(
        state,
        { verifier, nonce, returnTo: safeReturnTo(returnTo) },
        Date.now() + 300000,
        meta?.source,
      );
      const url = oidc.buildAuthorizationUrl(config, {
        scope: "openid",
        redirect_uri: publicUrl + "/auth/callback",
        state,
        nonce,
        code_challenge_method: "S256",
        code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      });
      return { url: url.href, state };
    },
    async finish(current: URL, state: string) {
      const p = await pending.take<{
        verifier: string;
        nonce: string;
        returnTo?: string;
      }>(state);
      need(p, "登录已失效", 401);
      const result = await oidc.authorizationCodeGrant(config, current, {
        pkceCodeVerifier: p.verifier,
        expectedState: state,
        expectedNonce: p.nonce,
        idTokenExpected: true,
      });
      const claims = result.claims();
      need(claims?.sub, "登录失败", 401);
      return {
        uid: claims.sub,
        exp: Date.now() + sessionMinutes * 60000,
        returnTo: safeReturnTo(p.returnTo),
      };
    },
    async token(token: string, resource: string): Promise<Auth> {
      const { payload } = await jwtVerify(token, jwks, {
        issuer: config.serverMetadata().issuer,
        audience: publicUrl + resource,
        algorithms: ["RS256", "ES256"],
        requiredClaims: ["sub", "exp", "iat", "client_id", "scope"],
      });
      const client = String(payload.client_id);
      need(clients.has(client) && payload.sub, "委托不可用", 401);
      const actions = String(payload.scope)
        .split(" ")
        .filter((x) => x.startsWith("community:"))
        .map((x) => x.slice(10));
      need(actions.length && !client.startsWith("grant:"), "缺少有效权限", 403);
      let epoch: number | undefined;
      if (db) {
        const u = await db.point("people", String(payload.sub));
        need(u?.active, "账号不可用或已停用", 401);
        epoch = (u as Item).epoch;
        const epochAt = (u as Item).epochAt as number | undefined;
        if (epochAt !== undefined)
          need(
            typeof payload.iat === "number" &&
              payload.iat * 1000 >= Number(epochAt) - 2000,
            "账号权限已变更，请重新登录获取令牌",
            401,
          );
        if (
          typeof payload.epoch === "number" &&
          payload.epoch !== (u as Item).epoch
        )
          need(false, "账号权限已变更，请重新登录获取令牌", 401);
      }
      return {
        uid: payload.sub!,
        agent: client,
        client,
        actions,
        web: false,
        verified: true,
        external: !trusted.has(client),
        ...(epoch !== undefined ? { epoch } : {}),
        exp: payload.exp! * 1000,
        task: payload.task_id ? String(payload.task_id) : undefined,
      };
    },
    issuer: issuer.href,
  };
}
export type FeishuOptions = {
  appId?: string;
  appSecret?: string;
  authBase?: string;
  apiBase?: string;
  idField?: "user_id" | "union_id" | "open_id";
  allowLoopback?: boolean;
};
export function feishuProvider(
  publicUrl: string,
  db?: Store,
  options: FeishuOptions = {},
): IdentityProvider {
  const allowLoopback = options.allowLoopback === true;
  const appId = options.appId ?? env("FEISHU_APP_ID");
  const appSecret = options.appSecret ?? env("FEISHU_APP_SECRET");
  const authBase = options.authBase
    ? new URL(options.authBase)
    : endpoint("FEISHU_AUTH_BASE", "https://accounts.feishu.cn", allowLoopback);
  const apiBase = options.apiBase
    ? new URL(options.apiBase)
    : endpoint("FEISHU_API_BASE", "https://open.feishu.cn", allowLoopback);
  if (!allowLoopback) {
    if (authBase.protocol !== "https:") throw Error("FEISHU_AUTH_BASE 需 HTTPS");
    if (apiBase.protocol !== "https:") throw Error("FEISHU_API_BASE 需 HTTPS");
  }
  const explicitIdField = options.idField ?? process.env.FEISHU_ID_FIELD;
  const idField = explicitIdField as
    | "user_id"
    | "union_id"
    | "open_id"
    | undefined;
  if (idField)
    check(
      ["user_id", "union_id", "open_id"].includes(idField),
      "FEISHU_ID_FIELD 仅支持 user_id、union_id 或 open_id",
    );
  const sessionMinutes = readSessionMinutes();
  const pending = pendingStore(db);
  const redirectUri = publicUrl + "/auth/callback";
  return {
    mode: "feishu",
    label: "飞书账号登录",
    async login(returnTo?: string, meta?: { source?: string }) {
      const state = randomKey();
      const verifier = randomKey();
      await pending.save(
        state,
        { verifier, returnTo: safeReturnTo(returnTo) },
        Date.now() + 300000,
        meta?.source,
      );
      const url = new URL("/open-apis/authen/v1/authorize", authBase);
      url.searchParams.set("client_id", appId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("state", state);
      url.searchParams.set("code_challenge", pkceChallenge(verifier));
      url.searchParams.set("code_challenge_method", "S256");
      return { url: url.href, state };
    },
    async finish(current: URL, state: string) {
      const p = await pending.take<{ verifier: string; returnTo?: string }>(
        state,
      );
      need(p, "登录已失效", 401);
      const returnedState = current.searchParams.get("state");
      const code = current.searchParams.get("code");
      need(returnedState === state && code, "飞书登录未完成", 401);
      const tokenRes = await fetch(
        new URL("/open-apis/authen/v2/oauth/token", apiBase),
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({
            grant_type: "authorization_code",
            client_id: appId,
            client_secret: appSecret,
            code,
            redirect_uri: redirectUri,
            code_verifier: p.verifier,
          }),
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        },
      );
      need(tokenRes.ok, "飞书令牌换取失败", 401);
      const tokenBody = (await tokenRes.json().catch(() => null)) as {
        code?: number;
        access_token?: string;
        data?: { access_token?: string };
      } | null;
      const accessToken =
        tokenBody?.access_token || tokenBody?.data?.access_token;
      need(
        tokenBody &&
          (tokenBody.code === undefined || tokenBody.code === 0) &&
          typeof accessToken === "string" &&
          accessToken.length > 0,
        "飞书授权校验失败",
        401,
      );
      const infoRes = await fetch(
        new URL("/open-apis/authen/v1/user_info", apiBase),
        {
          headers: { Authorization: "Bearer " + accessToken },
          redirect: "error",
          signal: AbortSignal.timeout(8000),
        },
      );
      need(infoRes.ok, "飞书用户信息读取失败", 401);
      const infoBody = (await infoRes.json().catch(() => null)) as {
        code?: number;
        data?: {
          name?: string;
          en_name?: string;
          user_id?: string;
          union_id?: string;
          open_id?: string;
        };
      } | null;
      const profile = infoBody?.data;
      const uid = idField
        ? profile?.[idField]
        : profile?.user_id || profile?.union_id || profile?.open_id;
      need(
        infoBody &&
          infoBody.code === 0 &&
          typeof uid === "string" &&
          uid.trim().length > 0,
        "飞书账号缺少稳定员工标识",
        401,
      );
      return {
        uid: uid.trim(),
        name:
          normalizePersonName(profile?.name || profile?.en_name) || undefined,
        openId: profile?.open_id?.trim() || undefined,
        unionId: profile?.union_id?.trim() || undefined,
        userId: profile?.user_id?.trim() || undefined,
        exp: Date.now() + sessionMinutes * 60000,
        returnTo: safeReturnTo(p.returnTo),
      };
    },
  };
}
export async function authProvider(
  publicUrl: string,
  db?: Store,
): Promise<IdentityProvider> {
  const mode = (process.env.WB_AUTH_MODE || "").trim().toLowerCase();
  if (mode === "feishu" || (!mode && process.env.FEISHU_APP_ID && !process.env.WB_ISSUER))
    return feishuProvider(publicUrl, db);
  if (mode && mode !== "oidc") throw Error("WB_AUTH_MODE 仅支持 feishu 或 oidc");
  return oidcProvider(publicUrl, db);
}
const keys = z.array(key);
const directory = z.object({
  seq: z.number().int().positive(),
  members: z.array(
    z.object({
      id: key,
      name: displayName,
      role: displayName,
      dept: displayName,
      groups: keys,
      products: keys,
      expert: keys,
      review: keys,
      active: z.boolean(),
      admin: z.boolean().optional(),
      validator: z.boolean().optional(),
    }),
  ),
  products: z.array(
    z.object({
      id: key,
      releases: keys,
      name: displayName.optional(),
      aliases: keys.optional(),
    }),
  ),
  revocations: z.array(z.object({ source: key, revision: key })),
});
export async function syncLoginIdentity(
  db: Store,
  identity: {
    uid: string;
    name?: string;
    openId?: string;
    unionId?: string;
    userId?: string;
  },
  options: { jit?: boolean; adminIds?: Set<string> } = {},
): Promise<
  | { status: "provisioned"; uid: string }
  | { status: "unprovisioned"; uid: string }
  | undefined
> {
  const parsedUid = key.safeParse(identity.uid);
  check(
    parsedUid.success,
    "员工标识格式无效：仅支持字母、数字、点、下划线、@、冒号与连字符，且不能使用保留字",
  );
  identity = { ...identity, uid: parsedUid.data };
  const admins = options.adminIds ?? adminIdSet();
  const feishuIds = Array.from(
    new Set(
      [identity.uid, identity.openId, identity.unionId, identity.userId].filter(
        (x): x is string => typeof x === "string" && x.trim().length > 0,
      ),
    ),
  );
  const isAdmin = matchesAdmin(feishuIds, admins);
  const jit = options.jit === true;
  const status = await db.tx<
    | { status: "provisioned"; uid: string }
    | { status: "unprovisioned"; uid: string }
    | undefined
  >("login_sync", (s) => {
    ensureDefaultCommonsSpaces(s);
    const productPolicies = values(s.policies).filter(
      (p) =>
        p.id !== "system" &&
        p.spaceKind !== "commons" &&
        Array.isArray(p.releases) &&
        p.releases.length,
    );
    const defaultProducts = productPolicies.length
      ? productPolicies.map((p) => p.id)
      : ["A"];
    if (!productPolicies.length)
      put(s, "policies", {
        id: "A",
        spaceKind: "business",
        name: "产品A",
        aliases: ["A端"],
        releases: ["R7", "R8"],
        minutes: 600,
        reserved: 30,
        cost: 15,
      });
    const openCommons = values(s.policies).filter(
      (p) => p.spaceKind === "commons" && !p.archived && p.openToAll !== false,
    );
    const firstCommons = openCommons[0];
    const existing = s.people[identity.uid];
    if (!existing) {
      if (!jit) return { status: "unprovisioned" as const, uid: identity.uid };
      const now = Date.now();
      const starterProduct = isAdmin
        ? defaultProducts[0]
        : firstCommons?.id || defaultProducts[0];
      const starterRelease = isAdmin
        ? (s.policies[starterProduct]?.releases?.[0] as string | undefined) || "R7"
        : firstCommons
          ? "通用"
          : (s.policies[starterProduct]?.releases?.[0] as string | undefined) || "R7";
      const initialName =
        normalizePersonName(identity.name, identity.uid) || "未知成员";
      put(s, "people", {
        id: identity.uid,
        name: initialName,
        role: isAdmin ? "社区管理员" : "团队成员",
        dept: "玩吧",
        groups: isAdmin ? ["验收组", "测试组"] : [],
        products: isAdmin ? defaultProducts : [],
        expert: ["通用"],
        review: isAdmin ? [...defaultProducts] : [],
        active: true,
        admin: isAdmin,
        adminByConfig: isAdmin,
        feishuIds,
        epoch: 1,
        epochAt: now,
      });
      const taskId = `${identity.uid}-${starterProduct}-${starterRelease}`;
      const taskTitle = `${starterProduct} · ${starterRelease} 日常核查`;
      if (!s.tasks[taskId])
        put(s, "tasks", {
          id: taskId,
          owner: identity.uid,
          product: starterProduct,
          release: starterRelease,
          title: taskTitle,
          purpose: taskTitle,
          at: now,
        });
      const meta = get(s, "policies", "system");
      meta.lastSync = now;
      meta.heartbeatAt = now;
      return { status: "provisioned" as const, uid: identity.uid };
    }
    if (!existing.active) return undefined;
    let changed = false;
    existing.feishuIds = Array.from(
      new Set([...(existing.feishuIds || []), ...feishuIds]),
    );
    const normalizedName =
      normalizePersonName(identity.name, existing.name) ||
      normalizePersonName(undefined, identity.uid) ||
      "未知成员";
    if (jit && normalizedName && existing.name !== normalizedName)
      existing.name = normalizedName;
    if (isAdmin) {
      const nextProducts = Array.from(
        new Set([...(existing.products || []), ...defaultProducts]),
      );
      const nextReview = Array.from(
        new Set([...(existing.review || []), ...nextProducts]),
      );
      if (
        !existing.admin ||
        nextProducts.length !== (existing.products || []).length ||
        nextReview.length !== (existing.review || []).length
      ) {
        existing.admin = true;
        existing.adminByConfig = true;
        existing.products = nextProducts;
        existing.review = nextReview;
        changed = true;
      }
    } else if (jit && existing.adminByConfig) {
      existing.admin = false;
      existing.adminByConfig = false;
      existing.review = [];
      changed = true;
    }
    if (changed) {
      existing.epoch = (existing.epoch || 0) + 1;
      existing.epochAt = Date.now();
    }
    if (jit) {
      const meta = get(s, "policies", "system");
      const at = Date.now();
      meta.lastSync = at;
      meta.heartbeatAt = at;
    }
    return { status: "provisioned" as const, uid: identity.uid };
  });
  return status;
}
export async function syncDirectory(db: Store, input: unknown) {
  const data = directory.parse(input);
  for (const member of data.members)
    member.name = normalizePersonName(member.name, member.id);
  for (const product of data.products)
    if (product.name)
      product.name = normalizePersonName(product.name, product.id);
  // JIT 快照由本地成员生成，属于本地心跳，不推进外部目录同步时间。
  const local = directoryMode() === "jit";
  const admins = adminIdSet();
  for (const m of data.members) {
    if (matchesAdmin([m.id], admins)) {
      m.admin = true;
      m.review = Array.from(new Set([...m.review, ...m.products]));
    }
  }
  const scope = {
    op: "sync",
    auth: { uid: "service", web: false, client: "sync" },
    b: { seq: data.seq },
    key: "",
  };
  const eligibleSources = new Map<string, Set<string>>();
  const checkSource = db.flags.sourceCheck;
  if (checkSource) {
    // Never hold a database lock while waiting for the directory or the original source.
    const selections = await db.tx(
      "handover_refs",
      (s) => {
        const people = new Map(data.members.map((p) => [p.id, p]));
        const needed = new Map<string, Map<string, Item>>();
        for (const x of [...values(s.invites), ...values(s.effects)]) {
          const topic = s.topics[x.topic],
            claim = s.claims[s.issues[x.issue]?.claim],
            product = topic?.product || x.product;
          const keys = closure(s, topic?.refs ?? [], claim ? [claim.id] : []);
          if (!keys.size) continue;
          const current = people.get(x.owner),
            group = topic?.group || claim?.group;
          if (
            current?.active &&
            memberHasSpace(s, current, product) &&
            (!group || current.groups.includes(group)) &&
            [...keys].every(
              (k) =>
                !s.evidence[k]?.group ||
                current.groups.includes(s.evidence[k].group),
            )
          )
            continue;
          for (const p of data.members) {
            if (
              !p.active ||
              !memberCanReviewSpace(s, p, product) ||
              (group && !p.groups.includes(group))
            )
              continue;
            const bucket = needed.get(p.id) ?? new Map<string, Item>();
            for (const k of keys) {
              const e = s.evidence[k];
              if (e && (!e.group || p.groups.includes(e.group)))
                bucket.set(k, {
                  id: k,
                  source: e.source,
                  revision: e.revision,
                });
            }
            needed.set(p.id, bucket);
          }
        }
        return needed;
      },
      true,
      false,
      scope,
    );
    for (const [uid, bucket] of selections) {
      const refs = [...bucket.values()],
        permitted = new Set<string>();
      for (let i = 0; i < refs.length; i += 128) {
        const batch = refs.slice(i, i + 128);
        try {
          const reply = await checkSource(
            { uid, web: true, client: "browser" },
            batch,
          );
          for (const item of batch)
            if (reply[item.id] === true) permitted.add(item.id);
        } catch {
          break;
        }
      }
      eligibleSources.set(uid, permitted);
    }
  }
  await db.tx(
    "sync",
    (s) => {
      const meta = get(s, "policies", "system");
      if (data.seq < meta.directorySeq) return;
      if (data.seq === meta.directorySeq) {
        const at = Date.now();
        meta.lastSync = at;
        if (local) meta.heartbeatAt = at;
        else meta.externalSyncAt = at;
        if (!meta.directorySync || Number(meta.directorySync.at || 0) <= at)
          meta.directorySync = {
            at,
            state: "ok",
            seq: data.seq,
            added: 0,
            departed: 0,
            updated: 0,
          };
        return;
      }
      const provisioned = new Set(data.products.map((p) => p.id));
      for (const u of data.members)
        check(
          u.products.every((p) => provisioned.has(p)) &&
            u.review.every((p) => u.products.includes(p)),
          "目录产品范围无效",
        );
      for (const p of data.products) {
        check(p.id !== "system", "保留字");
        check(
          s.policies[p.id]?.spaceKind !== "commons",
          "企业目录不得覆盖公共经验主题域 " + p.id,
        );
        put(s, "policies", { ...s.policies[p.id], ...p });
      }
      const current = new Map(data.members.map((p) => [p.id, p]));
      let added = 0,
        departed = 0,
        updated = 0;
      for (const old of values(s.people)) {
        const next = current.get(old.id);
        if (!next && old.active) {
          old.active = false;
          old.epoch++;
          old.epochAt = Date.now();
          departed++;
        }
      }
      for (const p of data.members) {
        const old = s.people[p.id];
        const autoAdmin = matchesAdmin(
          [p.id, ...(old?.feishuIds || [])],
          admins,
        );
        const merged = autoAdmin
          ? {
              ...p,
              admin: true,
              adminByConfig: true,
              products: Array.from(
                new Set([...p.products, ...data.products.map((x) => x.id)]),
              ),
              review: Array.from(
                new Set([
                  ...p.review,
                  ...p.products,
                  ...data.products.map((x) => x.id),
                ]),
              ),
            }
          : p;
        const setChanged =
          old &&
          (["groups", "products", "review"] as const).some(
            (k) =>
              JSON.stringify([...new Set(old[k])].sort()) !==
              JSON.stringify([...new Set(merged[k])].sort()),
          );
        const changed =
          old &&
          (old.active !== merged.active ||
            !!old.admin !== !!merged.admin ||
            !!old.validator !== !!merged.validator ||
            setChanged);
        const profileChanged =
          old &&
          (old.name !== merged.name ||
            old.role !== merged.role ||
            old.dept !== merged.dept ||
            JSON.stringify([...new Set(old.expert || [])].sort()) !==
              JSON.stringify([...new Set(merged.expert || [])].sort()));
        if (!old) added++;
        else if (old.active && !merged.active) departed++;
        else if (changed || profileChanged) updated++;
        put(s, "people", {
          ...merged,
          ...(old?.feishuIds ? { feishuIds: old.feishuIds } : {}),
          epoch: (old?.epoch || 0) + (changed ? 1 : 0),
          epochAt: changed
            ? Date.now()
            : (old as Item | undefined)?.epochAt,
        });
      }
      for (const u of values(s.people)) {
        if (!u.active) {
          for (const k of ["grants", "subscriptions"] as const)
            for (const x of values(s[k]))
              if (x.owner === u.id) delete s[k][x.id];
        } else if (!u.products.length) {
          for (const x of values(s.grants))
            if (x.owner === u.id && !x.commonsOnly) delete s.grants[x.id];
          for (const x of values(s.subscriptions))
            if (x.owner === u.id && (!x.product || !isCommons(s, x.product)))
              delete s.subscriptions[x.id];
        }
        for (const x of [...values(s.invites), ...values(s.effects)].filter(
          (e) => e.owner === u.id,
        )) {
          const q = s.topics[x.topic],
            product = q?.product || x.product;
          const eligible = (p: Item) => {
            const pCommons = new Set(
              commonsSpaceIdsForMember(s, p, { includeArchived: true }),
            );
            return (
              p.active &&
              memberHasSpace(s, p, product) &&
              (!q?.group || belongs(p.groups, q.group)) &&
              (q
                ? q.refs.every(
                    (k: string) =>
                      !s.evidence[k]?.group ||
                      belongs(p.groups, s.evidence[k].group),
                  )
                : pathAccess(
                    s,
                    {
                      web: true,
                      user: p,
                      uid: p.id,
                      commonsSpaces: pCommons,
                    } as any,
                    s.claims[s.issues[x.issue]?.claim],
                  ))
            );
          };
          if (eligible(u)) continue;
          const next = values(s.people).find(
            (a) =>
              a.id !== u.id &&
              memberCanReviewSpace(s, a, product) &&
              eligible(a) &&
              (!checkSource ||
                [
                  ...closure(
                    s,
                    q?.refs ?? [],
                    q ? [] : [s.issues[x.issue]?.claim],
                  ),
                ].every((key) => eligibleSources.get(a.id)?.has(key))),
          );
          x.previous = u.id;
          x.owner = next?.id || "unassigned";
          if (!q) {
            x.delivery = "queued";
            x.notificationEvent = id("handover");
          }
          if (next)
            notice(
              s,
              next.id,
              q ? id("handover") : x.notificationEvent,
              q ? "invitation" : "correction",
              q?.id || x.id,
              Date.now(),
              q?.id,
            );
        }
      }
      for (const y of data.revocations)
        withdrawEvidence(s, Date.now(), y.source, y.revision, "原始来源已撤回");
      const at = Date.now();
      meta.directorySeq = data.seq;
      meta.lastSync = at;
      if (local) meta.heartbeatAt = at;
      else meta.externalSyncAt = at;
      if (!meta.directorySync || Number(meta.directorySync.at || 0) <= at)
        meta.directorySync = {
          at,
          state: "ok",
          seq: data.seq,
          added,
          departed,
          updated,
        };
    },
    false,
    false,
    scope,
  );
}
// 外部目录读取失败只记录结果时间，保留上次成功时间与可核实时间，管理员据此分辨短暂失败与恢复。
function diagnosticValue(value: unknown) {
  if (typeof value === "string")
    return JSON.stringify(redactSensitiveText(value).slice(0, 160));
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    value === null
  )
    return String(value);
  return Array.isArray(value) ? "数组" : "对象";
}
function offendingValue(input: unknown, path: PropertyKey[]) {
  let value = input;
  for (const part of path) {
    if (
      !value ||
      (typeof value !== "object" && typeof value !== "function") ||
      !Object.prototype.hasOwnProperty.call(value, part)
    )
      return undefined;
    value = (value as Record<PropertyKey, unknown>)[part];
  }
  return value;
}
function directoryFailure(error: unknown, input?: unknown) {
  const clean = (value: string) => redactSensitiveText(value);
  if (error instanceof z.ZodError) {
    const issue = error.issues[0];
    const path = issue?.path.length ? issue.path.join(".") : "目录快照";
    const detail = clean(String(issue?.message || "格式无效")).trim();
    const value = offendingValue(input, issue?.path || []);
    const offending =
      value === undefined ? "" : ` (${clean(diagnosticValue(value))})`;
    return `${path}: ${detail}${offending}`.slice(0, 200);
  }
  return clean(
    String((error as Error | undefined)?.message || error || "未知错误"),
  )
    .trim()
    .slice(0, 200);
}
export async function noteDirectoryFailure(
  db: Store,
  error?: unknown,
  input?: unknown,
) {
  const scope = {
    op: "directory_status",
    auth: { uid: "service", web: false, client: "directory" },
    b: {},
    key: "",
  };
  await db.tx(
    "directory_status",
    (s) => {
      const meta = get(s, "policies", "system");
      const at = Date.now();
      if (meta.directorySync && Number(meta.directorySync.at || 0) > at)
        return;
      meta.directorySync = {
        at,
        state: "failed",
        ...(error === undefined
          ? {}
          : { lastError: directoryFailure(error, input) }),
      };
    },
    false,
    false,
    scope,
  );
}
// 每轮目录刷新先取快照再落定；读取或校验失败时记录失败结果并向上抛出。
export async function refreshDirectory(
  db: Store,
  pull: () => Promise<unknown> | unknown,
) {
  let input: unknown;
  try {
    input = await pull();
    const snapshot = structuredClone(input);
    return await syncDirectory(db, snapshot);
  } catch (error) {
    try {
      await noteDirectoryFailure(
        db,
        error,
        error instanceof z.ZodError ? input : undefined,
      );
    } catch {}
    throw error;
  }
}
import { feishuDirectoryPull } from "./feishu.ts";
export function sourceConnector(db: Store) {
  const directory = directoryMode();
  const useJit = directory === "jit";
  const useFeishu = directory === "feishu";
  const useLocalAcl =
    (process.env.WB_SOURCE_ACL_MODE || "").trim().toLowerCase() === "local" ||
    (useJit && !process.env.WB_SOURCE_ACL_URL);

  async function read(url: URL, data?: unknown) {
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer " + env("WB_CONNECTOR_KEY"),
    };
    const res = await fetch(url, {
      method: data ? "POST" : "GET",
      headers,
      body: data ? JSON.stringify(data) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) throw Error("上游拒绝");
    return res.json();
  }
  // JIT 目录只有策略与人员参与，心跳不再读取业务记录与冷热日志。
  const jitProducts = (s: State) =>
    values(s.policies).filter(
      (p) =>
        p.id !== "system" &&
        p.spaceKind !== "commons" &&
        Array.isArray(p.releases),
    );
  // 首次初始化：补齐默认产品与默认公共空间，仅在目录序号尚未建立时执行。
  const initJitDirectory = (s: State) => {
    if (!jitProducts(s).length)
      put(s, "policies", {
        id: "A",
        spaceKind: "business",
        name: "产品A",
        aliases: ["A端"],
        releases: ["R7", "R8"],
        minutes: 600,
        reserved: 30,
        cost: 15,
      });
    ensureDefaultCommonsSpaces(s);
  };
  const pull = useJit
    ? async () => {
        // 日常心跳只读策略与人员；目录序号建立后的每次刷新增删行数不随归档增长。
        const system = await db.point("policies", "system");
        const initialized = Number(system?.directorySeq || 0) > 0;
        const op = initialized
          ? "jit_directory_heartbeat"
          : "jit_directory_init";
        const current = await db.tx(
          op,
          (s) => {
            const meta = get(s, "policies", "system");
            const at = Date.now();
            meta.lastSync = at;
            meta.heartbeatAt = at;
            if (!initialized) initJitDirectory(s);
            return {
              seq: Math.max(1, Number(meta.directorySeq || 0)),
              members: values(s.people).map((p) => ({
                id: p.id,
                name: normalizePersonName(p.name, p.id),
                role: normalizePersonName(p.role, "团队成员"),
                dept: normalizePersonName(p.dept, "玩吧"),
                groups: p.groups || [],
                products: p.products || [],
                expert: p.expert || [],
                review: p.review || [],
                active: Boolean(p.active),
                ...(p.admin ? { admin: true } : {}),
                ...(p.validator ? { validator: true } : {}),
              })),
              products: jitProducts(s).map((p) => ({
                id: p.id,
                releases: p.releases,
                ...(p.name ? { name: p.name } : {}),
                ...(p.aliases ? { aliases: p.aliases } : {}),
              })),
              revocations: [],
            };
          },
          false,
          false,
          {
            op,
            auth: { uid: "service", web: false, client: "directory" },
            b: {},
            key: "",
          },
        );
        return current;
      }
    : useFeishu
      ? feishuDirectoryPull(db)
      : (() => {
          const url = endpoint("WB_DIRECTORY_URL");
          return () => read(url);
        })();
  const checkSource = useLocalAcl
    ? async (_a: Auth, refs: Item[]) =>
        Object.fromEntries(refs.map((r) => [r.id, true]))
    : (() => {
        const acl = endpoint("WB_SOURCE_ACL_URL");
        return async (a: Auth, refs: Item[]) => {
          const reply = await read(acl, {
            subject: a.uid,
            client: a.client,
            refs,
          });
          return z.record(z.string(), z.boolean()).parse(reply);
        };
      })();
  return {
    mode: directory,
    jit: useJit,
    externalAcl: !useLocalAcl,
    pull,
    check: checkSource,
  };
}
export function upstream() {
  const url = endpoint("WB_DIRECTORY_URL"),
    acl = endpoint("WB_SOURCE_ACL_URL");
  const headers = {
    "Content-Type": "application/json",
    Authorization: "Bearer " + env("WB_CONNECTOR_KEY"),
  };
  async function read(url: URL, data?: unknown) {
    const res = await fetch(url, {
      method: data ? "POST" : "GET",
      headers,
      body: data ? JSON.stringify(data) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) throw Error("上游拒绝");
    return res.json();
  }
  return {
    pull: () => read(url),
    check: async (a: Auth, refs: Item[]) => {
      const reply = await read(acl, { subject: a.uid, client: a.client, refs });
      return z.record(z.string(), z.boolean()).parse(reply);
    },
  };
}
