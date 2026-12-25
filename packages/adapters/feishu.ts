import { readFileSync } from "node:fs";
import { z } from "zod";
import { check, hash } from "../domain/model.ts";
import {
  adminIdSet,
  env,
  matchesAdmin,
  normalizePersonName,
} from "./identity.ts";
import type { Store } from "../db/store.ts";

const policySchema = z.object({
  products: z
    .array(
      z.object({
        id: z.string().min(1),
        releases: z.array(z.string().min(1)).min(1),
        name: z.string().optional(),
        aliases: z.array(z.string()).optional(),
      }),
    )
    .min(1),
  defaultRole: z.string().default("成员"),
  defaultProducts: z.array(z.string()).default([]),
  defaultGroups: z.array(z.string()).default([]),
  defaultExpert: z.array(z.string()).default(["通用"]),
  departments: z
    .record(
      z.string(),
      z.object({
        products: z.array(z.string()).optional(),
        groups: z.array(z.string()).optional(),
        expert: z.array(z.string()).optional(),
        review: z.array(z.string()).optional(),
      }),
    )
    .default({}),
  members: z
    .record(
      z.string(),
      z.object({
        role: z.string().optional(),
        products: z.array(z.string()).optional(),
        groups: z.array(z.string()).optional(),
        expert: z.array(z.string()).optional(),
        review: z.array(z.string()).optional(),
        admin: z.boolean().optional(),
        validator: z.boolean().optional(),
      }),
    )
    .default({}),
  revocations: z
    .array(z.object({ source: z.string().min(1), revision: z.string().min(1) }))
    .default([]),
});

export type FeishuDirectoryPolicy = z.infer<typeof policySchema>;

export type FeishuApiOptions = {
  appId?: string;
  appSecret?: string;
  apiBase?: string;
  idField?: "user_id" | "union_id" | "open_id";
  allowLoopback?: boolean;
};

function resolveApiBase(raw?: string, allowLoopback = false) {
  const url = new URL(raw || process.env.FEISHU_API_BASE || "https://open.feishu.cn");
  if (
    url.protocol !== "https:" &&
    !(allowLoopback && url.protocol === "http:" && url.hostname === "127.0.0.1")
  )
    throw Error("FEISHU_API_BASE 需 HTTPS");
  return url;
}

export function feishuClient(options: FeishuApiOptions = {}) {
  const allowLoopback = options.allowLoopback === true;
  const appId = options.appId ?? env("FEISHU_APP_ID");
  const appSecret = options.appSecret ?? env("FEISHU_APP_SECRET");
  const apiBase = resolveApiBase(options.apiBase, allowLoopback);
  const idField = (options.idField ??
    process.env.FEISHU_ID_FIELD ??
    "user_id") as "user_id" | "union_id" | "open_id";
  check(
    ["user_id", "union_id", "open_id"].includes(idField),
    "FEISHU_ID_FIELD 仅支持 user_id、union_id 或 open_id",
  );

  let cachedToken = "";
  let cachedUntil = 0;
  let inflight: Promise<string> | null = null;

  async function tenantToken() {
    if (cachedToken && cachedUntil > Date.now() + 300000) return cachedToken;
    if (inflight) return inflight;
    inflight = (async () => {
      const res = await fetch(
        new URL("/open-apis/auth/v3/tenant_access_token/internal", apiBase),
        {
          method: "POST",
          headers: { "Content-Type": "application/json; charset=utf-8" },
          body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
          redirect: "error",
          signal: AbortSignal.timeout(6000),
        },
      );
      if (!res.ok) throw Error("飞书 tenant_access_token 获取失败");
      const body = (await res.json()) as {
        code?: number;
        tenant_access_token?: string;
        expire?: number;
      };
      if (body.code !== 0 || !body.tenant_access_token)
        throw Error("飞书应用凭据校验失败");
      cachedToken = body.tenant_access_token;
      cachedUntil = Date.now() + Math.max(600, Number(body.expire || 7200)) * 1000;
      return cachedToken;
    })().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  async function call<T = any>(
    path: string,
    init?: { method?: string; body?: unknown; timeoutMs?: number },
  ): Promise<T> {
    const token = await tenantToken();
    const res = await fetch(new URL(path, apiBase), {
      method: init?.method || "GET",
      headers: {
        Authorization: "Bearer " + token,
        ...(init?.body ? { "Content-Type": "application/json; charset=utf-8" } : {}),
      },
      body: init?.body ? JSON.stringify(init.body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(init?.timeoutMs ?? 8000),
    });
    if (!res.ok) throw Error("飞书接口调用失败 " + res.status);
    const json = (await res.json()) as { code?: number; msg?: string; data?: T };
    if (json.code !== 0) throw Error("飞书接口拒绝 " + (json.msg || json.code));
    return json.data as T;
  }

  return { appId, apiBase, idField, tenantToken, call };
}

function loadPolicy(policy?: FeishuDirectoryPolicy): FeishuDirectoryPolicy {
  if (policy) return policySchema.parse(policy);
  if (process.env.FEISHU_DIRECTORY_POLICY_JSON)
    return policySchema.parse(JSON.parse(process.env.FEISHU_DIRECTORY_POLICY_JSON));
  const file = env("FEISHU_DIRECTORY_POLICY");
  return policySchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

type FeishuDept = {
  open_department_id?: string;
  department_id?: string;
  name?: string;
};

type FeishuUser = {
  user_id?: string;
  union_id?: string;
  open_id?: string;
  name?: string;
  job_title?: string;
  department_ids?: string[];
  status?: { is_activated?: boolean; is_resigned?: boolean; is_frozen?: boolean };
};

export function feishuDirectoryPull(
  db: Store,
  options: FeishuApiOptions & { policy?: FeishuDirectoryPolicy } = {},
) {
  const client = feishuClient(options);
  let lastDigest = "";
  let lastSeq = 0;

  async function listDepartments() {
    const map = new Map<string, string>();
    map.set("0", "公司");
    let pageToken = "";
    for (let page = 0; page < 50; page++) {
      const qs = new URLSearchParams({
        department_id_type: "open_department_id",
        fetch_child: "true",
        page_size: "50",
      });
      if (pageToken) qs.set("page_token", pageToken);
      const data = await client.call<{
        items?: FeishuDept[];
        has_more?: boolean;
        page_token?: string;
      }>("/open-apis/contact/v3/departments/0/children?" + qs.toString());
      for (const d of data?.items || []) {
        const key = d.open_department_id || d.department_id;
        if (key && d.name) map.set(key, d.name);
      }
      if (!data?.has_more || !data.page_token) break;
      pageToken = data.page_token;
    }
    return map;
  }

  async function listUsers(deptIds: string[]) {
    const users = new Map<string, FeishuUser>();
    for (const deptId of deptIds) {
      let pageToken = "";
      for (let page = 0; page < 50; page++) {
        const qs = new URLSearchParams({
          department_id: deptId,
          department_id_type: "open_department_id",
          user_id_type: client.idField,
          page_size: "50",
        });
        if (pageToken) qs.set("page_token", pageToken);
        const data = await client.call<{
          items?: FeishuUser[];
          has_more?: boolean;
          page_token?: string;
        }>("/open-apis/contact/v3/users/find_by_department?" + qs.toString());
        for (const u of data?.items || []) {
          const uid = u[client.idField];
          if (uid) users.set(uid, u);
        }
        if (!data?.has_more || !data.page_token) break;
        pageToken = data.page_token;
      }
    }
    return [...users.values()];
  }

  return async function pull() {
    const policy = loadPolicy(options.policy);
    const depts = await listDepartments();
    const rawUsers = await listUsers([...depts.keys()]);
    const uniq = (xs: string[]) => [...new Set(xs.filter(Boolean))];
    const admins = adminIdSet();
    const members = rawUsers
      .map((u) => {
        const uid = String(u[client.idField] || "").trim();
        if (!uid) return null;
        const primaryDeptId = u.department_ids?.[0] || "0";
        const deptName = depts.get(primaryDeptId) || "未分组";
        const deptCfg =
          policy.departments[deptName] || policy.departments[primaryDeptId] || {};
        const userCfg =
          policy.members[uid] ||
          (u.user_id ? policy.members[u.user_id] : undefined) ||
          (u.union_id ? policy.members[u.union_id] : undefined) ||
          (u.open_id ? policy.members[u.open_id] : undefined) ||
          {};
        const isAdmin =
          Boolean(userCfg.admin) ||
          matchesAdmin([uid, u.user_id, u.union_id, u.open_id], admins);
        const allProductIds = policy.products.map((p) => p.id);
        const products = uniq([
          ...policy.defaultProducts,
          ...(deptCfg.products || []),
          ...(userCfg.products || []),
          ...(isAdmin ? allProductIds : []),
        ]);
        const review = uniq([
          ...(deptCfg.review || []),
          ...(userCfg.review || []),
          ...(isAdmin ? products : []),
        ]).filter((p) => products.includes(p));
        const groups = uniq([
          ...policy.defaultGroups,
          ...(deptCfg.groups || []),
          ...(userCfg.groups || []),
        ]);
        const expert = uniq([
          ...(deptCfg.expert || []),
          ...(userCfg.expert || []),
        ]);
        const active =
          u.status?.is_resigned !== true && u.status?.is_frozen !== true;
        return {
          id: uid,
          name: normalizePersonName(u.name, uid),
          role: normalizePersonName(
            userCfg.role || u.job_title || policy.defaultRole,
            "成员",
          ),
          dept: normalizePersonName(deptName, "未分组"),
          groups,
          products,
          expert: expert.length ? expert : policy.defaultExpert,
          review,
          active,
          ...(isAdmin ? { admin: true } : {}),
          ...(userCfg.validator ? { validator: true } : {}),
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x))
      .sort((a, b) => a.id.localeCompare(b.id));

    const payload = {
      members,
      products: policy.products,
      revocations: policy.revocations,
    };
    const digest = hash(JSON.stringify(payload));
    const currentSeq = Number(
      (await db.point("policies", "system"))?.directorySeq || 0,
    );
    if (!lastSeq) lastSeq = currentSeq;
    if (digest !== lastDigest || lastSeq === 0) {
      lastSeq = Math.max(lastSeq + 1, currentSeq + 1);
      lastDigest = digest;
    }
    return { seq: lastSeq, ...payload };
  };
}

export type DirectRelayMeta = {
  kind?: string;
  senderName?: string;
  brief?: string;
  domainMismatch?: boolean;
};

const cleanCardText = (s: string, max: number) =>
  s
    .replace(/(?:https?|ftp):\/\/[^\s)\]>]+|www\.[^\s)\]>]+/gi, "")
    .replace(/[[\]()<>*`~\\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

export function feishuDirectSender(
  publicUrl: string,
  options: FeishuApiOptions = {},
) {
  const client = feishuClient(options);
  const explicitField = Boolean(options.idField || process.env.FEISHU_ID_FIELD);
  const inboxUrl = publicUrl + "/#inbox";
  return async (recipient: string, event: string, meta?: DirectRelayMeta) => {
    const receiveIdType = explicitField
      ? client.idField
      : recipient.startsWith("ou_")
        ? "open_id"
        : recipient.startsWith("on_")
          ? "union_id"
          : client.idField;
    const isInvite = meta?.kind === "direct_invite";
    const senderLabel = cleanCardText(String(meta?.senderName || ""), 40);
    const briefText = cleanCardText(String(meta?.brief || ""), 80);
    const cardContent = isInvite
      ? `${senderLabel ? `**${senderLabel}**` : "一位同事"} 向你发起定向求助${briefText ? `：\n**${briefText}**` : "，请登录后查看求助详情。"}${meta?.domainMismatch ? "\n\n领域提示：你的名片领域与该求助不完全匹配，可接受或婉拒。" : ""}`
      : "你在**星环茶室**有新的待办或引用纠错事项。为保护业务资料边界，请点击下方按钮登录后查看详情。";
    const card = {
      config: { wide_screen_mode: true },
      header: {
        title: {
          tag: "plain_text",
          content: isInvite ? "星环茶室 · 定向求助邀请" : "星环茶室 · 待办与纠错提醒",
        },
        template: "indigo",
      },
      elements: [
        {
          tag: "div",
          text: {
            tag: "lark_md",
            content: cardContent,
          },
        },
        {
          tag: "action",
          actions: [
            {
              tag: "button",
              text: { tag: "plain_text", content: "前往星环茶室处理" },
              type: "primary",
              url: inboxUrl,
            },
          ],
        },
      ],
    };
    await client.call(
      "/open-apis/im/v1/messages?receive_id_type=" +
        encodeURIComponent(receiveIdType),
      {
        method: "POST",
        timeoutMs: 5000,
        body: {
          receive_id: recipient,
          msg_type: "interactive",
          content: JSON.stringify(card),
          uuid: event.slice(0, 50),
        },
      },
    );
  };
}
