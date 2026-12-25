import assert from "node:assert/strict";
import http from "node:http";
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sandbox } from "./sandbox.ts";
import { checkLanBrowser, checkListener } from "./lan-http.ts";
import {
  adminIdSet,
  feishuProvider,
  loadAdminIdsFromConfig,
  pkceChallenge,
  randomKey,
  syncDirectory,
} from "../packages/adapters/identity.ts";
import {
  feishuDirectoryPull,
  feishuDirectSender,
} from "../packages/adapters/feishu.ts";
import { allowedRedirectUri } from "../packages/adapters/oauth-broker.ts";
import { tick } from "../apps/worker/main.ts";
import { application } from "../apps/server/http.ts";
import { port } from "../ops/postgres.ts";
import { sensitive, values, type Obj } from "../packages/domain/model.ts";

const eq: typeof assert.equal = assert.equal;
mkdirSync(".artifacts", { recursive: true });
const s = await sandbox();
const { db, origin, base, read, change, flags } = s;
const tests: string[] = [];

async function check(name: string, fn: () => Promise<void>) {
  await s.reset();
  await fn();
  tests.push(name);
  console.log("OK", name);
}

async function startMockFeishu() {
  const p = await port();
  const codes = new Map<string, { challenge: string; profile: Obj }>();
  const tokens = new Map<string, Obj>();
  const messages: Obj[] = [];
  let nextUid = "ops";
  let nextProfile: Obj | null = null;
  let resignedOps = false;
  let extraTechUsers: Obj[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1:" + p);
    if (req.method === "POST" && url.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (body.app_id !== "cli_wanba_test" || body.app_secret !== "sec_wanba_test") {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 10003, msg: "bad app" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, tenant_access_token: "t_fs_mock_token", expire: 7200 }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/open-apis/contact/v3/departments/0/children") {
      if (req.headers.authorization !== "Bearer t_fs_mock_token") {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          code: 0,
          data: {
            has_more: false,
            items: [
              { open_department_id: "od_ops", name: "产品运营" },
              { open_department_id: "od_tech", name: "平台技术" },
            ],
          },
        }),
      );
      return;
    }
    if (req.method === "GET" && url.pathname === "/open-apis/contact/v3/users/find_by_department") {
      if (req.headers.authorization !== "Bearer t_fs_mock_token") {
        res.writeHead(401);
        res.end();
        return;
      }
      const dept = url.searchParams.get("department_id");
      const items =
        dept === "od_ops"
          ? [
              {
                user_id: "ops",
                union_id: "on_ops",
                open_id: "ou_ops",
                name: "许言",
                job_title: "数据分析",
                department_ids: ["od_ops"],
                status: { is_activated: true, is_resigned: resignedOps, is_frozen: false },
              },
            ]
          : dept === "od_tech"
            ? [
                {
                  user_id: "lead",
                  union_id: "on_lead",
                  open_id: "ou_lead",
                  name: "周宁",
                  job_title: "复核负责人",
                  department_ids: ["od_tech"],
                  status: { is_activated: true, is_resigned: false, is_frozen: false },
                },
                {
                  user_id: "dev",
                  union_id: "on_dev",
                  open_id: "ou_dev",
                  name: "陈屿",
                  job_title: "客户端研发",
                  department_ids: ["od_tech"],
                  status: { is_activated: true, is_resigned: false, is_frozen: false },
                },
                ...extraTechUsers,
              ]
            : [];
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { has_more: false, items } }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/open-apis/im/v1/messages") {
      if (req.headers.authorization !== "Bearer t_fs_mock_token") {
        res.writeHead(401);
        res.end();
        return;
      }
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      messages.push({ receive_id_type: url.searchParams.get("receive_id_type"), ...body });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: { message_id: "om_" + messages.length } }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/open-apis/authen/v1/authorize") {
      const code = "fs_code_" + randomKey().slice(0, 12);
      const profile = nextProfile ?? {
        user_id: nextUid,
        union_id: "on_" + nextUid,
        open_id: "ou_" + nextUid,
        name: base.people[nextUid]?.name || nextUid,
      };
      codes.set(code, {
        challenge: url.searchParams.get("code_challenge") || "",
        profile,
      });
      const target = new URL(url.searchParams.get("redirect_uri")!);
      target.searchParams.set("code", code);
      target.searchParams.set("state", url.searchParams.get("state") || "");
      res.writeHead(302, { Location: target.href });
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/open-apis/authen/v2/oauth/token") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      const entry = codes.get(body.code);
      codes.delete(body.code);
      if (
        !entry ||
        body.client_id !== "cli_wanba_test" ||
        body.client_secret !== "sec_wanba_test" ||
        pkceChallenge(body.code_verifier || "") !== entry.challenge
      ) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 20003, msg: "invalid code or verifier" }));
        return;
      }
      const access = "u_fs_" + randomKey().slice(0, 16);
      tokens.set(access, entry.profile);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, access_token: access, expires_in: 7200 }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/open-apis/authen/v1/user_info") {
      const auth = String(req.headers.authorization || "");
      const profile = tokens.get(auth.slice(7));
      if (!profile) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ code: 99991668, msg: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: 0, data: profile }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    server.listen(p, "127.0.0.1", () => resolve()),
  );
  return {
    baseUrl: "http://127.0.0.1:" + p,
    messages,
    setUid(uid: string) {
      nextUid = uid;
      nextProfile = null;
    },
    setProfile(profile: Obj | null) {
      nextProfile = profile;
    },
    setExtraTechUsers(users: Obj[]) {
      extraTechUsers = users;
    },
    setResignedOps(flag: boolean) {
      resignedOps = flag;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function dcr(
  baseUrl: string,
  clientName: string,
  redirectUri: string,
) {
  const res = await fetch(baseUrl + "/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: clientName,
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    }),
  });
  return { status: res.status, body: (await res.json()) as Obj };
}

async function formPost(baseUrl: string, path: string, params: Record<string, string>) {
  const res = await fetch(baseUrl + path, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
  });
  return { status: res.status, body: (await res.json()) as Obj, headers: res.headers };
}

async function approveViaBrowser(
  baseUrl: string,
  authUrl: string,
  uid: string,
  opts: { lockTask?: string; deny?: boolean; preset?: string } = {},
) {
  const page = await s.browser.newPage({
    viewport: { width: 1280, height: 900 },
    locale: "zh-CN",
    serviceWorkers: "block",
  });
  page.setDefaultTimeout(8000);
  let redirected = "";
  await page.route("**/*", (route) => {
    const u = route.request().url();
    if (u.startsWith(baseUrl + "/") || u === baseUrl) return route.continue();
    redirected = u;
    return route.fulfill({ status: 200, body: "captured" });
  });
  try {
    await page.goto(authUrl);
    // In demo mode, wait for either the demo login button or the consent heading.
    const demoBtn = page.getByRole("button", {
      name: new RegExp(base.people[uid].name),
    });
    const heading = page.getByRole("heading", { name: "授权 Agent 客户端接入" });
    await Promise.race([
      demoBtn.waitFor({ state: "visible" }),
      heading.waitFor({ state: "visible" }),
    ]);
    if (await demoBtn.isVisible().catch(() => false)) {
      await demoBtn.click();
    }
    await heading.waitFor();
    await page.getByText("外部客户端（拦截受限内部资料）").waitFor();
    // The initial grant is now read-only. Exercise the legacy verification bundle explicitly.
    if (!opts.deny) {
      await page.getByRole("button", {name:/自定义权限/}).click();
      await page.getByLabel("从常用组合开始").selectOption({label: opts.preset || "业务口径核验 · 精简（12 工具）"});
    }
    if(opts.lockTask) await page.getByRole("button",{name:"指定任务"}).click();
    if (opts.lockTask)
      await page.getByLabel("任务范围").selectOption(opts.lockTask);
    if (opts.deny) {
      await page.getByRole("button", { name: "拒绝", exact: true }).click();
    } else {
      await page.getByRole("button", { name: "确认授权", exact: true }).click();
    }
    await page.waitForFunction(() => document.body.innerText === "captured");
    return redirected;
  } finally {
    await page.close();
  }
}

try {
  await check("未认证 POST /mcp 返回 401 发现头而非 403，伪造 Origin 仍返回 403", async () => {
    const probe = await fetch(origin + "/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    eq(probe.status, 401);
    const www = probe.headers.get("www-authenticate") || "";
    assert.ok(www.includes("/.well-known/oauth-protected-resource/mcp"));

    const evil = await fetch(origin + "/mcp", {
      method: "POST",
      headers: {
        Origin: "https://evil.invalid",
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    eq(evil.status, 403);

    const prm = (await (
      await fetch(origin + "/.well-known/oauth-protected-resource/mcp")
    ).json()) as Obj;
    eq(prm.resource, origin + "/mcp");
    assert.deepEqual(prm.authorization_servers, [origin]);

    const prmRoot = (await (
      await fetch(origin + "/.well-known/oauth-protected-resource")
    ).json()) as Obj;
    eq(prmRoot.resource, origin + "/mcp");

    const asMeta = (await (
      await fetch(origin + "/.well-known/oauth-authorization-server")
    ).json()) as Obj;
    eq(asMeta.authorization_endpoint, origin + "/oauth/authorize");
    eq(asMeta.token_endpoint, origin + "/oauth/token");
    eq(asMeta.registration_endpoint, origin + "/oauth/register");
    assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);
  });

  await check("受控 DCR 放行四端回环与白名单回调，拦截开放重定向与非法协议", async () => {
    assert.equal(
      allowedRedirectUri("http://127.0.0.1:43210/callback", []),
      true,
    );
    assert.equal(
      allowedRedirectUri("http://localhost:8787/oauth/callback", []),
      true,
    );
    assert.equal(
      allowedRedirectUri("cursor://anysphere.cursor-mcp/oauth/callback", []),
      true,
    );
    assert.equal(
      allowedRedirectUri("https://work.doubao.com/oauth/cb", [
        "https://*.doubao.com/",
      ]),
      true,
    );
    assert.equal(
      allowedRedirectUri("https://evil-doubao.com/oauth/cb", [
        "https://*.doubao.com/",
      ]),
      false,
    );
    assert.equal(
      allowedRedirectUri("https://evil.invalid/callback", []),
      false,
    );
    assert.equal(allowedRedirectUri("javascript:alert(1)", []), false);
    assert.equal(
      allowedRedirectUri("http://127.0.0.1:8787/cb#fragment", []),
      false,
    );

    eq((await dcr(origin, "Codex", "http://127.0.0.1:49101/cb")).status, 201);
    eq(
      (
        await dcr(
          origin,
          "Cursor",
          "cursor://anysphere.cursor-mcp/oauth/callback",
        )
      ).status,
      201,
    );
    eq(
      (await dcr(origin, "WorkBuddy", "http://localhost:49102/cb")).status,
      201,
    );
    eq(
      (await dcr(origin, "Evil", "https://evil.invalid/steal")).status,
      400,
    );
    const badMethod = await fetch(origin + "/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Bad",
        redirect_uris: ["http://127.0.0.1:9999/cb"],
        token_endpoint_auth_method: "client_secret_post",
      }),
    });
    eq(badMethod.status, 400);
  });

  await check("浏览器授权确认页 + PKCE S256 + form-urlencoded 换票 + 真实 MCP 跨任务与外发隔离", async () => {
    const redirectUri = "http://127.0.0.1:51234/callback";
    const reg = await dcr(origin, "Codex", redirectUri);
    eq(reg.status, 201);
    const clientId = reg.body.client_id as string;
    const verifier = randomKey();
    const state = "st-" + randomKey().slice(0, 12);
    const authUrl =
      origin +
      "/oauth/authorize?" +
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: "S256",
        state,
        resource: origin + "/mcp",
      }).toString();

    const callbackUrl = new URL(await approveViaBrowser(origin, authUrl, "ops"));
    eq(callbackUrl.searchParams.get("state"), state);
    const code = callbackUrl.searchParams.get("code") || "";
    assert.ok(code.startsWith("wbc_"));

    // Wrong PKCE verifier fails and consumes the one-time code.
    const wrong = await formPost(origin, "/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
      code_verifier: "wrong-verifier-value",
    });
    eq(wrong.status, 400);
    eq(wrong.body.error, "invalid_grant");

    // Re-authorize cleanly for happy-path exchange.
    const callback2 = new URL(await approveViaBrowser(origin, authUrl, "ops"));
    const code2 = callback2.searchParams.get("code")!;
    const tok = await formPost(origin, "/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: code2,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource: origin + "/mcp",
    });
    eq(tok.status, 200);
    assert.ok(tok.body.access_token.startsWith("wbo_at_"));
    assert.ok(tok.body.refresh_token.startsWith("wbo_rt_"));
    assert.equal(sensitive("泄露 " + tok.body.access_token), true);
    assert.equal(sensitive("泄露 " + tok.body.refresh_token), true);

    // Code replay must fail.
    const replay = await formPost(origin, "/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: code2,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    eq(replay.status, 400);

    // Mark R8 claim restricted to verify external=true isolation on all default MCP clients.
    await change((st) => {
      st.claims[s.seedData.r8].restricted = true;
    });

    const mcpClient = new Client({ name: "codex-oauth-test", version: "1.0.0" });
    await mcpClient.connect(
      new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
        requestInit: {
          headers: { Authorization: "Bearer " + tok.body.access_token },
        },
      }),
    );
    try {
      // Verify server instructions, selected verification toolset (12 tools), prompts & read-only resources!
      assert.ok(mcpClient.getInstructions()?.includes("笔谈"));
      const toolNames = (await mcpClient.listTools()).tools.map((t) => t.name);
      eq(toolNames.length, 12);
      assert.ok(toolNames.includes("checkout_knowledge"));
      assert.ok(!toolNames.includes("review"));

      const prompts = (await mcpClient.listPrompts()).prompts.map((p) => p.name);
      assert.ok(
        prompts.includes("check_and_cite") &&
          prompts.includes("draft_experience") &&
          prompts.includes("handle_corrections"),
      );
      const pRes = await mcpClient.getPrompt({
        name: "check_and_cite",
        arguments: { task: "ops-A-R7", question: "退出统计口径" },
      });
      assert.ok(String((pRes.messages[0].content as any).text).includes("review_fit"));

      const resources = (await mcpClient.listResources()).resources.map((r) => r.uri);
      assert.ok(
        resources.includes("teahouse://inbox") &&
          resources.includes("teahouse://tasks"),
      );
      const taskRes = await mcpClient.readResource({ uri: "teahouse://tasks" });
      const taskJson = JSON.parse((taskRes.contents[0] as any).text);
      assert.ok(Array.isArray(taskJson.tasks) && taskJson.tasks.length >= 2);

      // Cross-task works under default employee task scope (ops-A-R7 & ops-A-R8).
      const r7 = await mcpClient.callTool({
        name: "checkout_knowledge",
        arguments: {
          task: "ops-A-R7",
          id: s.seedData.claim,
          request: "oauth-r7-1",
        },
      });
      assert.ok(!r7.isError);
      eq(JSON.parse((r7.content as any)[0].text).can_cite, true);

      // Restricted R8 claim is blocked because external: true is enforced by default!
      const r8 = await mcpClient.callTool({
        name: "checkout_knowledge",
        arguments: {
          task: "ops-A-R8",
          id: s.seedData.r8,
          request: "oauth-r8-1",
        },
      });
      const r8Body = JSON.parse((r8.content as any)[0].text);
      assert.ok(r8.isError || r8Body.can_cite === false);

      // Another employee's task is strictly denied.
      const otherTask = await mcpClient.callTool({
        name: "search_knowledge",
        arguments: { task: "dev-A-R7", query: "退出" },
      });
      assert.equal(otherTask.isError, true);
    } finally {
      await mcpClient.close();
    }

    // Refresh token rotation invalidates old access token & rotates refresh token.
    const rotated = await formPost(origin, "/oauth/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tok.body.refresh_token,
    });
    eq(rotated.status, 200);
    assert.notEqual(rotated.body.access_token, tok.body.access_token);
    assert.notEqual(rotated.body.refresh_token, tok.body.refresh_token);

    // Old access token no longer accepted.
    const staleRes = await fetch(origin + "/tools", {
      headers: { Authorization: "Bearer " + tok.body.access_token },
    });
    eq(staleRes.status, 401);

    // New access token works.
    const freshRes = await fetch(origin + "/tools", {
      headers: { Authorization: "Bearer " + rotated.body.access_token },
    });
    eq(freshRes.status, 200);

    // Replaying old refresh token revokes the entire token chain!
    const reused = await formPost(origin, "/oauth/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tok.body.refresh_token,
    });
    eq(reused.status, 400);
    eq(reused.body.error, "invalid_grant");

    const afterReuse = await fetch(origin + "/tools", {
      headers: { Authorization: "Bearer " + rotated.body.access_token },
    });
    eq(afterReuse.status, 401);

    // Verify OAuth approve & reuse_detected events were recorded into audit journal.
    const audits = await read((st) =>
      values(st.audit).filter((x) => String(x.op).startsWith("oauth_")),
    );
    assert.ok(audits.some((x) => x.op === "oauth_approve" && x.agent === "Codex"));
    assert.ok(audits.some((x) => x.op === "oauth_reuse_detected" && x.agent === "Codex"));
  });

  await check("拒绝授权返回 access_denied，网页接入设置可一键断开，飞书离职同步秒级失效", async () => {
    const redirectUri = "http://localhost:51235/cb";
    const reg = await dcr(origin, "WorkBuddy", redirectUri);
    const clientId = reg.body.client_id as string;
    const verifier = randomKey();
    const state = "deny-test";
    const authUrl =
      origin +
      "/oauth/authorize?" +
      new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        code_challenge: pkceChallenge(verifier),
        code_challenge_method: "S256",
        state,
      }).toString();

    const denied = new URL(
      await approveViaBrowser(origin, authUrl, "ops", { deny: true }),
    );
    eq(denied.searchParams.get("error"), "access_denied");
    eq(denied.searchParams.get("state"), state);

    // Approve two clients: one disconnected in Settings UI, one invalidated by directory offboarding.
    const cb1 = new URL(await approveViaBrowser(origin, authUrl, "ops"));
    const t1 = await formPost(origin, "/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: cb1.searchParams.get("code")!,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    eq(t1.status, 200);

    const p = await s.login("ops");
    await p.locator('nav[aria-label="主导航"]').getByRole("button", { name: "连接 AI 客户端", exact: true }).click();
    // Verify 4-client quick-connect guide tabs render cleanly.
    await p.getByRole("tab", { name: "豆包工作" }).click();
    await p.getByText(/传输选 HTTP/).waitFor();
    await p.getByRole("tab", { name: "Cursor" }).click();
    await p.getByText(/streamableHttp/).waitFor();
    await p.getByText("已连接的远程 MCP 客户端").waitFor();
    await p.getByText("WorkBuddy").first().waitFor();
    await p.getByRole("button", { name: "断开连接" }).first().click();
    await p.getByText("已断开 WorkBuddy").waitFor();
    await p.close();

    eq(
      (
        await fetch(origin + "/tools", {
          headers: { Authorization: "Bearer " + t1.body.access_token },
        })
      ).status,
      401,
    );
    eq(
      (
        await formPost(origin, "/oauth/token", {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: t1.body.refresh_token,
        })
      ).status,
      400,
    );

    // Second token invalidated when employee offboards via directory sync.
    const cb2 = new URL(await approveViaBrowser(origin, authUrl, "ops"));
    const t2 = await formPost(origin, "/oauth/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code: cb2.searchParams.get("code")!,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    });
    eq(t2.status, 200);
    await syncDirectory(db, {
      seq: 2,
      members: values(base.people).map((m) =>
        m.id === "ops" ? { ...m, active: false } : m,
      ),
      products: ["A", "B"].map((id) => ({ id, releases: ["R7", "R8"] })),
      revocations: [],
    });
    eq(
      (
        await fetch(origin + "/tools", {
          headers: { Authorization: "Bearer " + t2.body.access_token },
        })
      ).status,
      401,
    );
    eq(
      (
        await formPost(origin, "/oauth/token", {
          grant_type: "refresh_token",
          client_id: clientId,
          refresh_token: t2.body.refresh_token,
        })
      ).status,
      400,
    );
  });

  await check("飞书 OAuth 2.0 完整登录回跳 + 豆包工作白名单回调 + 多实例持久握手", async () => {
    const feishu = await startMockFeishu();
    const feishuPort = await port();
    const feishuOrigin = "http://127.0.0.1:" + feishuPort;
    flags.sourceCheck = async (_, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    await change((st) => (st.policies.system.lastSync = Date.now()));
    const provider = feishuProvider(feishuOrigin, db, {
      appId: "cli_wanba_test",
      appSecret: "sec_wanba_test",
      authBase: feishu.baseUrl,
      apiBase: feishu.baseUrl,
      idField: "user_id",
      allowLoopback: true,
    });
    // Exercise Feishu login + OAuth broker together via direct HTTP requests (with allowlist for 豆包工作).
    const testApp = await application({
      db,
      origin: "https://teahouse.wanba.internal",
      provider: feishuProvider("https://teahouse.wanba.internal", db, {
        appId: "cli_wanba_test",
        appSecret: "sec_wanba_test",
        authBase: feishu.baseUrl,
        apiBase: feishu.baseUrl,
        idField: "user_id",
        allowLoopback: true,
      }),
      oauth: {
        redirectAllowlist: ["https://*.doubao.com/", "workbuddy://"],
      },
    });
    try {
      // 1. /auth/session exposes Feishu label
      const sess0 = await testApp.inject({
        method: "GET",
        url: "/auth/session",
        headers: { host: "teahouse.wanba.internal" },
      });
      eq(sess0.statusCode, 200);
      const sessJson = sess0.json();
      eq(sessJson.authMode, "feishu");
      eq(sessJson.authLabel, "飞书账号登录");

      // 2. Register 豆包工作 client with allowed https://work.doubao.com callback
      const doubaoReg = await testApp.inject({
        method: "POST",
        url: "/oauth/register",
        headers: {
          host: "teahouse.wanba.internal",
          "content-type": "application/json",
        },
        payload: {
          client_name: "豆包工作",
          redirect_uris: ["https://work.doubao.com/mcp/oauth/callback"],
          token_endpoint_auth_method: "none",
        },
      });
      eq(doubaoReg.statusCode, 201);
      const clientId = doubaoReg.json().client_id as string;

      // 3. Unauthenticated GET /oauth/authorize redirects to /auth/login?next=/#authorize?req=...
      const verifier = randomKey();
      const authInit = await testApp.inject({
        method: "GET",
        url:
          "/oauth/authorize?" +
          new URLSearchParams({
            response_type: "code",
            client_id: clientId,
            redirect_uri: "https://work.doubao.com/mcp/oauth/callback",
            code_challenge: pkceChallenge(verifier),
            code_challenge_method: "S256",
            state: "doubao-st",
          }).toString(),
        headers: { host: "teahouse.wanba.internal" },
      });
      eq(authInit.statusCode, 302);
      const loginPath = String(authInit.headers.location);
      assert.ok(loginPath.startsWith("/auth/login?next="));

      // 4. Hit /auth/login -> redirects to mock Feishu authorize URL with PKCE S256
      const loginStart = await testApp.inject({
        method: "GET",
        url: loginPath,
        headers: { host: "teahouse.wanba.internal" },
      });
      eq(loginStart.statusCode, 302);
      const feishuUrl = String(loginStart.headers.location);
      assert.ok(feishuUrl.includes("/open-apis/authen/v1/authorize"));
      assert.ok(feishuUrl.includes("code_challenge_method=S256"));
      const stateCookie = loginStart.cookies.find((c) => c.name === "oidc_state");
      assert.ok(stateCookie?.value);
      eq(stateCookie.secure, true);

      // 5. Mock Feishu authorizes and redirects back to /auth/callback?code=...&state=...
      const fsResp = await fetch(feishuUrl, { redirect: "manual" });
      eq(fsResp.status, 302);
      const cbUrl = new URL(fsResp.headers.get("location")!);
      const finished = await testApp.inject({
        method: "GET",
        url: cbUrl.pathname + cbUrl.search,
        headers: { host: "teahouse.wanba.internal" },
        cookies: { oidc_state: stateCookie!.value },
      });
      eq(finished.statusCode, 302);
      const afterLogin = String(finished.headers.location);
      assert.ok(afterLogin.startsWith("/#authorize?req=oar_"));
      const sessionCookie = finished.cookies.find((c) => c.name === "wb_session");
      assert.ok(sessionCookie?.value);
      eq(sessionCookie.secure, true);

      // 6. Inspect consent request & approve as Feishu-logged-in employee
      const reqId = new URLSearchParams(afterLogin.split("?")[1]).get("req")!;
      const sess1 = await testApp.inject({
        method: "GET",
        url: "/auth/session",
        headers: { host: "teahouse.wanba.internal" },
        cookies: { wb_session: sessionCookie!.value },
      });
      const csrf = sess1.json().identity.csrf as string;
      const reqInfo = await testApp.inject({
        method: "GET",
        url: "/oauth/request?req=" + encodeURIComponent(reqId),
        headers: { host: "teahouse.wanba.internal" },
        cookies: { wb_session: sessionCookie!.value },
      });
      eq(reqInfo.statusCode, 200);
      eq(reqInfo.json().clientName, "豆包工作");
      eq(reqInfo.json().external, true);

      // Autonomous without locked task must be rejected (422) without burning reqId, then same reqId succeeds!
      const badAuto = await testApp.inject({
        method: "POST",
        url: "/oauth/authorize",
        headers: {
          host: "teahouse.wanba.internal",
          origin: "https://teahouse.wanba.internal",
          "x-wb-csrf": csrf,
          "content-type": "application/json",
        },
        cookies: { wb_session: sessionCookie!.value },
        payload: {
          req: reqId,
          decision: "approve",
          abilities: ["home", "search_knowledge"],
          autonomous: true,
        },
      });
      eq(badAuto.statusCode, 422);

      // Conflicting, malformed and unusable consent must leave this same request usable.
      const feedbackOps = ["submit_suggestion", "search_suggestions", "request_status"];
      for (const patch of [
        { feedbackConsent: true, abilities: ["home"] },
        { feedbackConsent: false, abilities: feedbackOps },
        { feedbackConsent: "true", abilities: feedbackOps },
        { feedbackConsent: true, abilities: ["submit_suggestion"] },
        { feedbackConsent: true, abilities: feedbackOps, task: "locked" },
      ]) {
        const invalid: typeof badAuto = await testApp.inject({
          method: "POST", url: "/oauth/authorize",
          headers: {
            host: "teahouse.wanba.internal", origin: "https://teahouse.wanba.internal",
            "x-wb-csrf": csrf, "content-type": "application/json",
          },
          cookies: { wb_session: sessionCookie!.value },
          payload: { req: reqId, decision: "approve", ...patch },
        });
        eq(invalid.statusCode, 422);
        eq(invalid.json().redirectUrl, undefined);
      }

      const approved = await testApp.inject({
        method: "POST",
        url: "/oauth/authorize",
        headers: {
          host: "teahouse.wanba.internal",
          origin: "https://teahouse.wanba.internal",
          "x-wb-csrf": csrf,
          "content-type": "application/json",
        },
        cookies: { wb_session: sessionCookie!.value },
        payload: {
          req: reqId,
          decision: "approve",
          abilities: ["home", "search_knowledge", "checkout_knowledge"],
          durationHours: 24,
        },
      });
      eq(approved.statusCode, 200);
      const finalRedirect = new URL(approved.json().redirectUrl);
      eq(finalRedirect.origin, "https://work.doubao.com");
      eq(finalRedirect.searchParams.get("state"), "doubao-st");
      const code = finalRedirect.searchParams.get("code")!;

      // 7. Exchange code via form-urlencoded and call /tools with Bearer wbo_at_...
      const tokRes = await testApp.inject({
        method: "POST",
        url: "/oauth/token",
        headers: {
          host: "teahouse.wanba.internal",
          "content-type": "application/x-www-form-urlencoded",
        },
        payload: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          code,
          redirect_uri: "https://work.doubao.com/mcp/oauth/callback",
          code_verifier: verifier,
        }).toString(),
      });
      eq(tokRes.statusCode, 200);
      const accessToken = tokRes.json().access_token as string;
      const toolsRes = await testApp.inject({
        method: "GET",
        url: "/tools",
        headers: {
          host: "teahouse.wanba.internal",
          authorization: "Bearer " + accessToken,
        },
      });
      eq(toolsRes.statusCode, 200);
      assert.deepEqual(toolsRes.json().sort(), [
        "checkout_knowledge",
        "home",
        "search_knowledge",
      ]);
      // Ensure unused helper provider variable type-checked cleanly
      assert.equal(provider.mode, "feishu");
    } finally {
      await testApp.close();
      await feishu.close();
    }
  });

  await check("企业会话未登录打开站内片段链接，主登录、会话过期重登、快捷入口与独立经验页都保留原页面与参数", async () => {
    const feishu = await startMockFeishu();
    const origin = "https://teahouse.wanba.internal";
    const host = new URL(origin).host;
    // 本机目录 ACL（等同 npm run serve 的默认非演示配置），避免 60 秒新鲜度窗口影响浏览器多步验证。
    flags.localAcl = true;
    const app = await application({
      db,
      origin,
      provider: feishuProvider(origin, db, {
        appId: "cli_wanba_test",
        appSecret: "sec_wanba_test",
        authBase: feishu.baseUrl,
        apiBase: feishu.baseUrl,
        idField: "user_id",
        allowLoopback: true,
      }),
    });
    // 浏览器只用真实 https 来源，请求转交同一应用实例，保留 Cookie 与跳转语义。
    const enterprisePage = async () => {
      const page = await s.browser.newPage({
        viewport: { width: 1280, height: 900 },
        locale: "zh-CN",
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(10000);
      await page.route("**/*", async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        if (url.origin !== origin) return route.abort();
        if (url.pathname === "/auth/login") {
          // 明文回环模拟飞书不能作为 https 页面的浏览器跳转目标，这一跳由测试进程按真实链路
          // 取回最终回跳地址与会话 Cookie，浏览器只执行回跳后的落地页面。
          const done = await completeLogin(url.pathname + url.search);
          // 落地不能用 route.fulfill 合成 302 触发：Playwright 对 3xx 之后那一跳的拦截不稳定，
          // 落地请求会停顿 1–15 秒甚至丢失（表现为落地标题随机超时）。这里返回一份立刻跳转的
          // 中转文档，浏览器先提交 /auth/login 文档，再发起一次真实的跨文档导航回到原地址。
          return route.fulfill({
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "set-cookie": done.cookies.join("\n"),
            },
            body:
              '<!doctype html><meta charset="utf-8"><script>location.replace(' +
              JSON.stringify(done.location) +
              ")</script>",
          });
        }
        const headers: Record<string, string> = { host };
        for (const [k, v] of Object.entries(req.headers()))
          if (k !== "host" && k !== "content-length") headers[k] = String(v);
        const result = await app.inject({
          method: req.method() as "GET" | "POST",
          url: url.pathname + url.search,
          headers,
          payload: req.postData() ?? undefined,
        });
        const out: Record<string, string> = { "cache-control": "no-store" };
        for (const [k, v] of Object.entries(result.headers)) {
          if (k === "set-cookie") continue;
          out[k] = Array.isArray(v) ? v.join(", ") : String(v);
        }
        const cookies = result.headers["set-cookie"];
        if (cookies)
          out["set-cookie"] = ([] as string[])
            .concat(cookies as string | string[])
            .join("\n");
        await route.fulfill({
          status: result.statusCode,
          headers: out,
          body: result.rawPayload,
        });
      });
      return page;
    };
    const completeLogin = async (loginUrl: string) => {
      const start = await app.inject({
        method: "GET",
        url: loginUrl,
        headers: { host },
      });
      eq(start.statusCode, 302);
      const state = start.cookies.find((c) => c.name === "oidc_state")?.value;
      assert.ok(state, "登录起始应写入一次性 state Cookie");
      const fsResp = await fetch(String(start.headers.location), {
        redirect: "manual",
      });
      eq(fsResp.status, 302);
      const callback = new URL(fsResp.headers.get("location")!);
      const done = await app.inject({
        method: "GET",
        url: callback.pathname + callback.search,
        headers: { host },
        cookies: { oidc_state: state },
      });
      eq(done.statusCode, 302);
      return {
        location: String(done.headers.location),
        cookies: ([] as string[]).concat(
          (done.headers["set-cookie"] || []) as string | string[],
        ),
      };
    };
    const loginLocation = async (loginUrl: string) =>
      (await completeLogin(loginUrl)).location;
    try {
      const topicId = await s.read((st) => Object.keys(st.topics)[0]);
      const topicTitle = await s.read((st) => String(st.topics[topicId].title));
      const targets = [
        { path: "/#inbox", hash: "#inbox", text: "待办与通知" },
        {
          path: "/#topics?topic=" + topicId,
          hash: "#topics?topic=" + topicId,
          text: topicTitle,
        },
        { path: "/#settings", hash: "#settings", text: "连接 Agent" },
        { path: "/#authorize?req=oar_missing", hash: "#authorize?req=oar_missing" },
      ];
      for (const target of targets) {
        const page = await enterprisePage();
        try {
          await page.goto(origin + target.path);
          const primary = page.locator("a.loginPrimaryBtn");
          await primary.waitFor();
          eq(
            await primary.getAttribute("href"),
            "/auth/login?next=" + encodeURIComponent(target.path),
            "主登录按钮应保留原页面片段与参数: " + target.path,
          );
          for (const [key, hash] of [
            ["inbox", "#inbox"],
            ["topics", "#topics"],
            ["settings", "#settings"],
            ["knowledge", "#knowledge"],
          ])
            eq(
              await page
                .locator('[data-testid="login-link-' + key + '"]')
                .getAttribute("href"),
              "/auth/login?next=" + encodeURIComponent("/" + hash),
              "快捷入口应与主登录共用同一站内回跳地址: " + key,
            );
          if (!target.text) continue;
          await primary.click({ noWaitAfter: true });
          await page
            .getByRole("heading", { name: target.text })
            .first()
            .waitFor({ timeout: 20000 });
          await page.waitForFunction(
            (expected) => location.hash === expected,
            target.hash,
            { timeout: 20000 },
          );
          eq(page.url(), origin + target.path, "登录后应回到原链接");
        } finally {
          await page.close();
        }
      }

      // 快捷入口点击后直达对应页面，不再需要手动再输入地址。
      const quick = await enterprisePage();
      try {
        await quick.goto(origin + "/");
        await quick
          .locator('[data-testid="login-link-settings"]')
          .click({ noWaitAfter: true });
        await quick
          .getByRole("heading", { name: "连接 Agent" })
          .first()
          .waitFor({ timeout: 20000 });
        await quick.waitForFunction(() => location.hash === "#settings", undefined, {
          timeout: 20000,
        });
        eq(quick.url(), origin + "/#settings", "快捷入口登录后应直达所选页面");
      } finally {
        await quick.close();
      }

      // 会话过期后「刷新登录状态」仍回到原位置，而不是退回首页。
      const expired = await enterprisePage();
      try {
        await expired.goto(origin + "/#inbox");
        await expired.locator("a.loginPrimaryBtn").click({ noWaitAfter: true });
        await expired
          .getByRole("heading", { name: "待办与通知" })
          .first()
          .waitFor({ timeout: 20000 });
        await db.pool.query("delete from sessions where tenant=$1", [db.tenant]);
        await expired
          .locator('nav[aria-label="主导航"] button', { hasText: "社区议题" })
          .first()
          .click();
        const banner = expired.locator(".sticky-err");
        await banner.waitFor({ timeout: 20000 });
        eq(expired.url(), origin + "/#topics", "掉线时应停留在当前页");
        // 标记当前文档，确认重登真的换了新文档而不是留在旧页面。
        await expired.evaluate(() => {
          (window as { __wbReloginProbe?: boolean }).__wbReloginProbe = true;
        });
        await banner
          .getByRole("button", { name: "刷新登录状态" })
          .click({ noWaitAfter: true });
        let reloaded = false;
        for (let i = 0; i < 100 && !reloaded; i++) {
          try {
            reloaded = !(await expired.evaluate(
              () => (window as { __wbReloginProbe?: boolean }).__wbReloginProbe,
            ));
          } catch {
            // 正在跳转，稍后重试。
          }
          if (!reloaded) await new Promise((r) => setTimeout(r, 200));
        }
        assert.ok(reloaded, "重新登录应通过登录入口跳转并回到新文档");
        await expired.locator("main#main-content").waitFor({ timeout: 20000 });
        await expired
          .getByText(topicTitle.slice(0, 12))
          .first()
          .waitFor({ timeout: 20000 });
        eq(expired.url(), origin + "/#topics", "会话过期重登应回到原页面");
      } finally {
        await expired.close();
      }

      // 独立经验页继续回跳到服务端渲染地址，非站内目标一律落到首页。
      const series = s.seedData.claim.split("@")[0];
      const knowledgePage = "/k/" + series;
      eq(
        await loginLocation(
          "/auth/login?next=" + encodeURIComponent(knowledgePage),
        ),
        knowledgePage,
      );
      const unauth = await app.inject({
        method: "GET",
        url: knowledgePage,
        headers: { host, accept: "text/html" },
      });
      eq(unauth.statusCode, 401);
      assert.ok(
        unauth.body.includes(
          'href="/auth/login?next=' + encodeURIComponent(knowledgePage) + '"',
        ),
        "未登录经验页应带出保留原地址的登录入口",
      );
      eq(
        await loginLocation(
          "/auth/login?next=" +
            encodeURIComponent("/#topics?topic=" + topicId),
        ),
        "/#topics?topic=" + topicId,
      );
      for (const hostile of [
        "//evil.example/login",
        "https://evil.example/login",
        "/\\evil.example",
        "/%09/evil.example",
      ])
        eq(
          await loginLocation("/auth/login?next=" + encodeURIComponent(hostile)),
          "/",
          "仍须拒绝非站内回跳目标: " + hostile,
        );
    } finally {
      await app.close();
      await feishu.close();
    }
  });

  await check("内网 HTTP 须显式开启，允许飞书网页会话并禁止明文 Agent 授权", async () => {
    checkListener();
    const feishu = await startMockFeishu();
    const origin = "http://192.168.50.9:4397";
    const host = new URL(origin).host;
    const remoteAddress = "192.168.50.21";
    const provider = feishuProvider(origin, db, {
      appId: "cli_wanba_test",
      appSecret: "sec_wanba_test",
      authBase: feishu.baseUrl,
      apiBase: feishu.baseUrl,
      idField: "user_id",
      allowLoopback: true,
    });
    const prevSourceCheck = flags.sourceCheck;
    flags.sourceCheck = async (_, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    let app: Awaited<ReturnType<typeof application>> | undefined;
    try {
      await change((st) => (st.policies.system.lastSync = Date.now()));
      await assert.rejects(application({ db, origin, provider }));
      await assert.rejects(application({
        db, origin, provider: { ...provider, mode: "oidc" }, allowLanHttp: true,
      }));
      app = await application({ db, origin, provider, allowLanHttp: true });
      const get = (url: string, cookies: Record<string, string> = {}) =>
        app!.inject({ method: "GET", url, remoteAddress, headers: { host }, cookies });
      const start = await get("/auth/login");
      eq(start.statusCode, 302);
      const state = start.cookies.find((c) => c.name === "oidc_lan_4397");
      assert.ok(state?.value);
      eq(state.secure, undefined);
      eq(state.httpOnly, true);
      eq(state.path, "/auth/callback");
      eq(state.sameSite, "Lax");
      const reply = await fetch(String(start.headers.location), { redirect: "manual" });
      eq(reply.status, 302);
      const callback = new URL(reply.headers.get("location")!);
      eq(callback.origin + callback.pathname, origin + "/auth/callback");
      const path = callback.pathname + callback.search;
      eq((await get(path, { oidc_state: state.value })).statusCode, 401);
      const done = await get(path, { oidc_lan_4397: state.value });
      eq(done.statusCode, 302);
      eq((await get(path, { oidc_lan_4397: state.value })).statusCode, 401);
      eq(done.cookies.find((c) => c.name === state.name)?.value, "");
      const session = done.cookies.find((c) => c.name === "wb_lan_4397");
      assert.ok(session?.value);
      eq(session.secure, undefined);
      eq(session.httpOnly, true);
      eq(session.sameSite, "Strict");

      const cookies = { wb_lan_4397: session.value };
      const series = s.seedData.claim.split("@")[0];
      // HTTPS uses the raw token for lookup. No HTTP session may match it.
      eq(await db.loadSession(session.value), undefined);
      const info = (await get("/auth/session", cookies)).json();
      eq(info.demo, false);
      eq(info.webOnly, true);
      eq(info.identity.uid, "ops");
      assert.ok(info.identity.csrf);
      const old = await get("/auth/session", { wb_session: session.value });
      eq(old.json().identity, undefined);
      const headers = { host, origin, "x-wb-csrf": info.identity.csrf as string };
      const home = { method: "POST", url: "/api/home", remoteAddress, headers, cookies, payload: {} };
      eq((await app.inject(home)).statusCode, 200);
      eq((await get("/oauth/connections", cookies)).statusCode, 200);
      eq((await get("/k/" + series, cookies)).statusCode, 200);
      eq((await get("/k/" + series, { wb_session: session.value })).statusCode, 401);
      eq((await app.inject({ ...home, headers: { host, origin } })).statusCode, 401);
      for (const override of [
        { host: "192.168.50.10:4397" },
        { origin: "http://192.168.50.10:4397" },
        { authorization: "Bearer test" },
      ]) {
        eq((await app.inject({ ...home, headers: { ...headers, ...override } })).statusCode, 403);
      }
      eq((await app.inject({
        ...home, remoteAddress: "203.0.113.1",
        headers: { ...headers, "x-forwarded-for": remoteAddress },
      })).statusCode, 403);
      for (const url of [
        "/.well-known/oauth-authorization-server",
        "/.well-known/oauth-protected-resource/mcp",
        "/oauth/authorize",
      ]) eq((await get(url, cookies)).statusCode, 403, url);
      for (const url of ["/oauth/register", "/oauth/token", "/mcp"])
        eq((await app.inject({ ...home, url })).statusCode, 403, url);
      const grant = await app.inject({
        ...home,
        url: "/api/delegate",
        payload: {
          task: "ops-A-R7",
          agent: "lan-test",
          abilities: ["search_knowledge"],
          expires: Date.now() + 3600000,
          request: "lan-delegate-01",
        },
      });
      eq(grant.statusCode, 403);
      const logout = await app.inject({ ...home, url: "/auth/logout" });
      eq(logout.statusCode, 200);
      eq(logout.cookies.find((c) => c.name === session.name)?.value, "");
      eq((await get("/auth/session", cookies)).json().identity, undefined);
      eq((await app.inject(home)).statusCode, 401);
      await checkLanBrowser(s.browser, app, origin, remoteAddress, series);
    } finally {
      flags.sourceCheck = prevSourceCheck;
      await app?.close();
      await feishu.close();
    }
  });

  await check("原生飞书通讯录同步 + 离职撤权 + 直连机器人卡片 + 流控停用联动断开 + 首页纠错横幅", async () => {
    const feishu = await startMockFeishu();
    try {
      const pull = feishuDirectoryPull(db, {
        appId: "cli_wanba_test",
        appSecret: "sec_wanba_test",
        apiBase: feishu.baseUrl,
        idField: "user_id",
        allowLoopback: true,
        policy: {
          products: [
            { id: "A", releases: ["R7", "R8"], name: "产品A", aliases: ["A端"] },
            { id: "B", releases: ["R7", "R8"], name: "产品B" },
          ],
          defaultRole: "成员",
          defaultProducts: ["A"],
          defaultGroups: ["验收组"],
          defaultExpert: ["产品"],
          departments: {
            产品运营: { products: ["A", "B"], expert: ["数据分析"] },
            平台技术: { products: ["A"], expert: ["研发"] },
          },
          members: {
            lead: { review: ["A"], admin: true },
          },
          revocations: [],
        },
      });
      const snap1 = await pull();
      await syncDirectory(db, snap1);
      eq((await read((st) => st.people.ops.active)), true);

      // Register & approve an OAuth client for ops
      const redirectUri = "http://127.0.0.1:51239/cb";
      const reg = await dcr(origin, "Cursor", redirectUri);
      const clientId = reg.body.client_id as string;
      const verifier = randomKey();
      const authUrl =
        origin +
        "/oauth/authorize?" +
        new URLSearchParams({
          response_type: "code",
          client_id: clientId,
          redirect_uri: redirectUri,
          code_challenge: pkceChallenge(verifier),
          code_challenge_method: "S256",
          state: "s-dis",
        }).toString();
      const cb = new URL(await approveViaBrowser(origin, authUrl, "ops"));
      const tok = await formPost(origin, "/oauth/token", {
        grant_type: "authorization_code",
        client_id: clientId,
        code: cb.searchParams.get("code")!,
        redirect_uri: redirectUri,
        code_verifier: verifier,
      });
      eq(tok.status, 200);

      // Admin suspends (disabled) ops via traffic_decide -> automatically revokes all OAuth tokens!
      const adminPage = await s.login("lead");
      const disRes = await s.web(adminPage, "traffic_decide", {
        employee: "ops",
        level: "disabled",
        reason: "演练联动断开远程客户端",
      });
      eq(disRes.status, 200);
      await adminPage.close();
      eq(
        (
          await fetch(origin + "/tools", {
            headers: { Authorization: "Bearer " + tok.body.access_token },
          })
        ).status,
        401,
      );
      const audits = await read((st) =>
        values(st.audit).filter((x) => x.op === "oauth_revoke_disabled"),
      );
      assert.ok(audits.length >= 1);

      // Direct Feishu Bot card notification + Home priority correction banner!
      const opsSess = await s.login("ops", 390);
      const co = await s.web(opsSess, "checkout_knowledge", {
        task: "ops-A-R7",
        id: s.seedData.claim,
      });
      eq(co.status, 200);
      const devSess = await s.login("dev");
      const wd = await s.web(devSess, "withdraw_source", {
        id: s.seedData.e1,
        reason: "测试直连飞书卡片与首页纠错横幅",
      });
      eq(wd.status, 200);
      await devSess.close();
      const sendCard = feishuDirectSender("https://teahouse.wanba.internal", {
        appId: "cli_wanba_test",
        appSecret: "sec_wanba_test",
        apiBase: feishu.baseUrl,
        idField: "user_id",
        allowLoopback: true,
      });
      await tick(db, sendCard);
      assert.ok(feishu.messages.length >= 1);
      const cardMsg = feishu.messages.find((m) => m.receive_id === "ops");
      assert.ok(cardMsg && cardMsg.msg_type === "interactive");
      assert.ok(
        String(cardMsg.content).includes("星环茶室") &&
          !String(cardMsg.content).includes("退出统计"),
      );

      // Verify HomePage shows priority correction banner and zero mobile overflow!
      await opsSess.reload();
      await opsSess.getByText(/已引用经验发生变更或撤回/).waitFor();
      await s.shot(opsSess, "home-priority-mobile");
      await opsSess.close();

      // Native Feishu directory sync picks up resigned employee -> active=false!
      feishu.setResignedOps(true);
      const snap2 = await pull();
      assert.ok(snap2.seq > snap1.seq);
      await syncDirectory(db, snap2);
      eq((await read((st) => st.people.ops.active)), false);
    } finally {
      await feishu.close();
    }
  });

  await check("飞书免通讯录权限 JIT 建档 + 内置管理员 ID 自动提权（支持 open_id / union_id / WB_ADMIN_IDS）", async () => {
    const feishu = await startMockFeishu();
    const prevSourceCheck = flags.sourceCheck;
    flags.sourceCheck = async (_a, refs) =>
      Object.fromEntries(refs.map((r) => [r.id, true]));
    await change((st) => {
      st.policies.system.lastSync = Date.now();
    });
    const savedAdminConfig = process.env.WB_ADMIN_CONFIG;
    process.env.WB_ADMIN_CONFIG = "tests/fixtures/synthetic-admins.json";
    const prodOrigin = "https://teahouse.wanba.internal";
    // Note: idField omitted -> falls back user_id || union_id || open_id
    const provider = feishuProvider(prodOrigin, db, {
      appId: "cli_wanba_test",
      appSecret: "sec_wanba_test",
      authBase: feishu.baseUrl,
      apiBase: feishu.baseUrl,
      allowLoopback: true,
    });
    const testApp = await application({
      db,
      origin: prodOrigin,
      provider,
      jit: true,
      adminIds: ["ou_custom_env_admin"],
    });
    async function feishuLogin(profile: Obj) {
      feishu.setProfile(profile);
      const start = await testApp.inject({
        method: "GET",
        url: "/auth/login",
        headers: { host: "teahouse.wanba.internal" },
      });
      eq(start.statusCode, 302);
      const stateCookie = start.cookies.find((c) => c.name === "oidc_state")!.value;
      const fsResp = await fetch(String(start.headers.location), {
        redirect: "manual",
      });
      eq(fsResp.status, 302);
      const cbUrl = new URL(fsResp.headers.get("location")!);
      const fin = await testApp.inject({
        method: "GET",
        url: cbUrl.pathname + cbUrl.search,
        headers: { host: "teahouse.wanba.internal" },
        cookies: { oidc_state: stateCookie },
      });
      eq(fin.statusCode, 302);
      const sessionCookie = fin.cookies.find((c) => c.name === "wb_session")!.value;
      const sess = await testApp.inject({
        method: "GET",
        url: "/auth/session",
        headers: { host: "teahouse.wanba.internal" },
        cookies: { wb_session: sessionCookie },
      });
      return {
        sessionCookie,
        identity: sess.json().identity as { uid: string; name: string; csrf: string },
      };
    }
    try {
      // 1. Built-in admin (open_id + union_id, NO user_id returned by Feishu!) -> auto-provisioned as admin!
      const owner = await feishuLogin({
        open_id: "ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
        union_id: "on_b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
        name: "社区管理员",
      });
      eq(owner.identity.uid, "on_b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2");
      const ownerPerson = await read((st) => st.people[owner.identity.uid]);
      eq(ownerPerson.admin, true);
      assert.ok(ownerPerson.review.includes("A"));
      assert.ok(ownerPerson.review.includes("B"));
      const ownerOps = await testApp.inject({
        method: "POST",
        url: "/api/operations",
        headers: {
          host: "teahouse.wanba.internal",
          origin: prodOrigin,
          "x-wb-csrf": owner.identity.csrf,
          "content-type": "application/json",
        },
        cookies: { wb_session: owner.sessionCookie },
        payload: { product: "A" },
      });
      eq(ownerOps.statusCode, 200);

      // 2. Built-in admin with ONLY open_id (neither user_id nor union_id) -> fallback to open_id & auto-admin!
      const ownerOpenOnly = await feishuLogin({
        open_id: "ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
        name: "管理员OpenID",
      });
      eq(ownerOpenOnly.identity.uid, "ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1");
      eq((await read((st) => st.people[ownerOpenOnly.identity.uid].admin)), true);

      // 3. Regular colleague with NO user_id -> auto-provisioned as non-admin & blocked from /api/operations
      const colleague = await feishuLogin({
        open_id: "ou_regular_colleague_01",
        union_id: "on_regular_colleague_01",
        name: "普通同事",
      });
      eq(colleague.identity.uid, "on_regular_colleague_01");
      const colPerson = await read((st) => st.people[colleague.identity.uid]);
      eq(colPerson.admin, false);
      assert.deepEqual(colPerson.review, []);
      const colHome = await testApp.inject({
        method: "POST",
        url: "/api/home",
        headers: {
          host: "teahouse.wanba.internal",
          origin: prodOrigin,
          "x-wb-csrf": colleague.identity.csrf,
          "content-type": "application/json",
        },
        cookies: { wb_session: colleague.sessionCookie },
        payload: {},
      });
      eq(colHome.statusCode, 200);
      eq(colHome.json().user.admin, false);
      assert.ok(colHome.json().tasks.length >= 1);
      const colOps = await testApp.inject({
        method: "POST",
        url: "/api/operations",
        headers: {
          host: "teahouse.wanba.internal",
          origin: prodOrigin,
          "x-wb-csrf": colleague.identity.csrf,
          "content-type": "application/json",
        },
        cookies: { wb_session: colleague.sessionCookie },
        payload: { product: "A" },
      });
      assert.ok([403, 404].includes(colOps.statusCode));

      // 4. Extra adminIds (WB_ADMIN_IDS) promotes matching user automatically
      const extraAdmin = await feishuLogin({
        open_id: "ou_custom_env_admin",
        name: "环境变量管理员",
      });
      eq((await read((st) => st.people[extraAdmin.identity.uid].admin)), true);

      // 5. Existing user (user_id: "ops") logging in with matching built-in open_id keeps admin even after external syncDirectory!
      const opsAdmin = await feishuLogin({
        user_id: "ops",
        open_id: "ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
        union_id: "on_b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
        name: "许言",
      });
      eq(opsAdmin.identity.uid, "ops");
      eq((await read((st) => st.people.ops.admin)), true);
      await syncDirectory(db, {
        seq: 99,
        products: [
          { id: "A", releases: ["R7", "R8"], name: "产品A" },
          { id: "B", releases: ["R7", "R8"], name: "产品B" },
        ],
        members: [
          {
            id: "ops",
            name: "许言",
            role: "运营",
            dept: "产品运营",
            groups: [],
            products: ["A"],
            expert: ["运营"],
            review: [],
            active: true,
          },
        ],
        revocations: [],
      });
      const opsAfterSync = await read((st) => st.people.ops);
      eq(opsAfterSync.admin, true);
      assert.ok(opsAfterSync.review.includes("A"));
      assert.ok(opsAfterSync.review.includes("B"));

      // 6. Native feishuDirectoryPull also grants admin to built-in open_id/union_id without policy.members entry!
      feishu.setExtraTechUsers([
        {
          user_id: "emp_owner_01",
          union_id: "on_b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2",
          open_id: "ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1",
          name: "飞书同步管理员",
          job_title: "负责人",
          department_ids: ["od_tech"],
          status: { is_activated: true, is_resigned: false, is_frozen: false },
        },
      ]);
      const pull = feishuDirectoryPull(db, {
        appId: "cli_wanba_test",
        appSecret: "sec_wanba_test",
        apiBase: feishu.baseUrl,
        idField: "user_id",
        allowLoopback: true,
        policy: {
          products: [
            { id: "A", releases: ["R7", "R8"], name: "产品A" },
            { id: "B", releases: ["R7", "R8"], name: "产品B" },
          ],
          defaultRole: "成员",
          defaultProducts: ["A"],
          defaultGroups: [],
          defaultExpert: ["通用"],
          departments: {},
          members: {},
          revocations: [],
        },
      });
      const pulled = await pull();
      const syncedOwner = pulled.members.find((m) => m.id === "emp_owner_01");
      assert.ok(syncedOwner);
      eq(syncedOwner.admin, true);
      assert.deepEqual(syncedOwner.review.sort(), ["A", "B"]);

      // 7. Direct Feishu Bot infers receive_id_type automatically when FEISHU_ID_FIELD is unset
      const sendAuto = feishuDirectSender(prodOrigin, {
        appId: "cli_wanba_test",
        appSecret: "sec_wanba_test",
        apiBase: feishu.baseUrl,
        allowLoopback: true,
      });
      await sendAuto("ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1", "evt-open-1");
      await sendAuto("on_b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2", "evt-union-1");
      eq(
        feishu.messages.find((m) => m.uuid === "evt-open-1")?.receive_id_type,
        "open_id",
      );
      eq(
        feishu.messages.find((m) => m.uuid === "evt-union-1")?.receive_id_type,
        "union_id",
      );

      // 8. Admin IDs loaded from an isolated synthetic fixture, overridable via WB_ADMIN_CONFIG, fail-fast on invalid file
      const defaultSet = adminIdSet();
      assert.ok(defaultSet.has("ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"));
      assert.ok(defaultSet.has("on_b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"));
      const customPath = join(tmpdir(), "wb-admins-" + Date.now() + ".json");
      const badPath = join(tmpdir(), "wb-admins-bad-" + Date.now() + ".json");
      const prevAdminCfg = process.env.WB_ADMIN_CONFIG;
      try {
        writeFileSync(
          customPath,
          JSON.stringify({ adminIds: ["ou_from_custom_file"] }),
        );
        process.env.WB_ADMIN_CONFIG = customPath;
        const customSet = adminIdSet(["ou_extra_arg"]);
        assert.ok(customSet.has("ou_from_custom_file"));
        assert.ok(customSet.has("ou_extra_arg"));
        assert.ok(!customSet.has("ou_a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"));

        process.env.WB_ADMIN_CONFIG = "none";
        assert.deepEqual(loadAdminIdsFromConfig(), []);

        process.env.WB_ADMIN_CONFIG = customPath + ".missing";
        assert.throws(() => loadAdminIdsFromConfig(), /不存在/);

        writeFileSync(badPath, JSON.stringify({ wrongKey: [] }));
        process.env.WB_ADMIN_CONFIG = badPath;
        assert.throws(() => loadAdminIdsFromConfig(), /格式错误/);
      } finally {
        if (prevAdminCfg === undefined) delete process.env.WB_ADMIN_CONFIG;
        else process.env.WB_ADMIN_CONFIG = prevAdminCfg;
        rmSync(customPath, { force: true });
        rmSync(badPath, { force: true });
      }
    } finally {
      if (savedAdminConfig === undefined) delete process.env.WB_ADMIN_CONFIG;
      else process.env.WB_ADMIN_CONFIG = savedAdminConfig;
      flags.sourceCheck = prevSourceCheck;
      await testApp.close();
      await feishu.close();
    }
  });

  await check(
    "P1 禁止 DCR 自报 client_name 冒充内部客户端，仅认管理员预置 client_id + P3 请求追踪 X-Request-Id 与脱敏异常摘要",
    async () => {
      const trustedId = "corp_internal_cli_01";
      const testPort = await port();
      const testOrigin = "http://127.0.0.1:" + testPort;
      const app1 = await application({
        db,
        origin: testOrigin,
        demo: true,
        oauth: { internalClients: [trustedId] },
      });
      await app1.listen({ host: "127.0.0.1", port: testPort });
      try {
        // 1) P3: X-Request-Id echoed or generated on normal and error responses
        const withId = await fetch(testOrigin + "/auth/session", {
          headers: { "x-request-id": "trace-custom-001" },
        });
        eq(withId.headers.get("x-request-id"), "trace-custom-001");
        const autoId = await fetch(testOrigin + "/api/home", {
          method: "POST",
          headers: { "content-type": "application/json", origin: testOrigin },
          body: "{}",
        });
        eq(autoId.status, 401);
        const autoReqId = autoId.headers.get("x-request-id") || "";
        assert.ok(autoReqId.startsWith("req_"));
        const errBody = (await autoId.json()) as Obj;
        eq(errBody.requestId, autoReqId);

        // 2) P1: External attacker calls public DCR with client_name === trustedId -> MUST stay external=true
        const spoof = await dcr(
          testOrigin,
          trustedId,
          "http://127.0.0.1:41999/cb",
        );
        eq(spoof.status, 201);
        const spoofVerifier = randomKey() + randomKey();
        const spoofAuth = new URL(testOrigin + "/oauth/authorize");
        spoofAuth.searchParams.set("response_type", "code");
        spoofAuth.searchParams.set("client_id", spoof.body.client_id);
        spoofAuth.searchParams.set("redirect_uri", "http://127.0.0.1:41999/cb");
        spoofAuth.searchParams.set("code_challenge", pkceChallenge(spoofVerifier));
        spoofAuth.searchParams.set("code_challenge_method", "S256");
        const initSpoof = await fetch(spoofAuth.href, { redirect: "manual" });
        const spoofReq = new URL(
          initSpoof.headers.get("location")!,
          testOrigin,
        ).hash.split("req=")[1];
        // Login via demo cookie & inspect authorize -> MUST report external: true
        const demoRes = await fetch(testOrigin + "/auth/demo", {
          method: "POST",
          headers: { "content-type": "application/json", origin: testOrigin },
          body: JSON.stringify({ uid: "ops" }),
        });
        const cookieHdr = demoRes.headers.get("set-cookie")!.split(";")[0];
        const demoBody = (await demoRes.json()) as Obj;
        const inspectSpoof = await fetch(
          testOrigin + "/oauth/request?req=" + encodeURIComponent(spoofReq),
          { headers: { cookie: cookieHdr } },
        );
        const spoofInfo = (await inspectSpoof.json()) as Obj;
        eq(spoofInfo.external, true, "公开 DCR 冒充内部 client_name 必须仍为 external=true");

        // Approve and exchange spoofed DCR token -> verify DB token is external=true
        const approveSpoof = await fetch(testOrigin + "/oauth/authorize", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: testOrigin,
            cookie: cookieHdr,
            "x-wb-csrf": demoBody.csrf,
          },
          body: JSON.stringify({
            req: spoofReq,
            decision: "approve",
            abilities: ["search_knowledge", "checkout_knowledge"],
            task: "ops-A-R7",
          }),
        });
        const spoofCode = new URL(
          ((await approveSpoof.json()) as Obj).redirectUrl,
        ).searchParams.get("code")!;
        const spoofTok = await formPost(testOrigin, "/oauth/token", {
          grant_type: "authorization_code",
          client_id: spoof.body.client_id,
          redirect_uri: "http://127.0.0.1:41999/cb",
          code: spoofCode,
          code_verifier: spoofVerifier,
        });
        eq(spoofTok.status, 200);
        // Create a restricted internal claim and verify spoofed DCR token CANNOT read/checkout it
        const rEv = await s.api("dev", "evidence", {
          task: "dev-A-R7",
          source: "INT-SEC-01",
          revision: "1",
          run: "run-sec",
          locator: "internal-doc#1",
          body: "内部受限机密正文_INTERNAL_ONLY",
          restricted: true,
        });
        const rClaim = await s.api("dev", "propose", {
          ...s.seedData.common,
          refs: [rEv.id],
          body: "内部受限结论_INTERNAL_ONLY",
          limits: "产品 A R7",
          verify: "内部核对",
          trigger: "发版复查",
        });
        await s.api("lead", "review", {
          id: rClaim.id,
          decision: "approve",
          reason: "核对受限内部资料",
          neutralTitle: "内部受限来源核对",
          scenario: "内部核验",
        });
        const spoofCheckout = await fetch(testOrigin + "/api/checkout_knowledge", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + spoofTok.body.access_token,
          },
          body: JSON.stringify({
            task: "ops-A-R7",
            id: rClaim.id,
            request: "req-spoof-" + randomKey().slice(0, 8),
          }),
        });
        assert.notEqual(spoofCheckout.status, 400, "不应因 schema 错误误判");
        const spoofText = await spoofCheckout.text();
        assert.ok(
          !spoofText.includes("INTERNAL_ONLY"),
          "冒充 client_name 的外部 DCR 客户端不得读取受限内部资料",
        );

        // 3) Admin pre-provisioned client_id in WB_INTERNAL_CLIENTS gets external=false
        await db.saveOAuthClient({
          clientId: trustedId,
          name: "玩吧内部核验端",
          redirectUris: ["http://127.0.0.1:42000/cb"],
          internal: true,
        });
        const intVerifier = randomKey() + randomKey();
        const intAuth = new URL(testOrigin + "/oauth/authorize");
        intAuth.searchParams.set("response_type", "code");
        intAuth.searchParams.set("client_id", trustedId);
        intAuth.searchParams.set("redirect_uri", "http://127.0.0.1:42000/cb");
        intAuth.searchParams.set("code_challenge", pkceChallenge(intVerifier));
        intAuth.searchParams.set("code_challenge_method", "S256");
        const initInt = await fetch(intAuth.href, { redirect: "manual" });
        const intReq = new URL(
          initInt.headers.get("location")!,
          testOrigin,
        ).hash.split("req=")[1];
        const inspectInt = await fetch(
          testOrigin + "/oauth/request?req=" + encodeURIComponent(intReq),
          { headers: { cookie: cookieHdr } },
        );
        eq(((await inspectInt.json()) as Obj).external, false);
        const approveInt = await fetch(testOrigin + "/oauth/authorize", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: testOrigin,
            cookie: cookieHdr,
            "x-wb-csrf": demoBody.csrf,
          },
          body: JSON.stringify({
            req: intReq,
            decision: "approve",
            abilities: ["search_knowledge", "checkout_knowledge"],
            task: "ops-A-R7",
          }),
        });
        const intCode = new URL(
          ((await approveInt.json()) as Obj).redirectUrl,
        ).searchParams.get("code")!;
        const intTok = await formPost(testOrigin, "/oauth/token", {
          grant_type: "authorization_code",
          client_id: trustedId,
          redirect_uri: "http://127.0.0.1:42000/cb",
          code: intCode,
          code_verifier: intVerifier,
        });
        eq(intTok.status, 200);
        const intCheckout = await fetch(testOrigin + "/api/checkout_knowledge", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + intTok.body.access_token,
          },
          body: JSON.stringify({
            task: "ops-A-R7",
            id: rClaim.id,
            request: "req-int-" + randomKey().slice(0, 8),
          }),
        });
        eq(intCheckout.status, 200);
        assert.ok(
          JSON.stringify(await intCheckout.json()).includes("INTERNAL_ONLY"),
          "管理员预置 client_id 且在白名单内的内部客户端可正常取用内部资料",
        );

        // 4) Removing client_id from WB_INTERNAL_CLIENTS immediately downgrades existing token to external=true
        const port2 = await port();
        const origin2 = "http://127.0.0.1:" + port2;
        const app2 = await application({
          db,
          origin: origin2,
          demo: true,
          oauth: { internalClients: [] },
        });
        await app2.listen({ host: "127.0.0.1", port: port2 });
        try {
          const downgraded = await fetch(origin2 + "/api/checkout_knowledge", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: "Bearer " + intTok.body.access_token,
            },
            body: JSON.stringify({
              task: "ops-A-R7",
              id: rClaim.id,
              request: "req-down-" + randomKey().slice(0, 8),
            }),
          });
          assert.notEqual(downgraded.status, 400, "不应因 schema 错误误判");
          assert.ok(
            !(await downgraded.text()).includes("INTERNAL_ONLY"),
            "从白名单移除 client_id 后存量令牌也须立即降级为外部隔离",
          );
        } finally {
          await app2.close();
        }
      } finally {
        await app1.close();
      }
    },
  );
} finally {
  writeFileSync(
    ".artifacts/oauth-broker.json",
    JSON.stringify({ tests, at: new Date().toISOString() }, null, 2),
  );
  await s.stop();
}
process.exit(0);
