import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sandbox } from "./sandbox.ts";
import { hash, id, type Obj } from "../packages/domain/model.ts";
import { descriptions } from "../packages/contracts/actions.ts";
import { skillRevision } from "../packages/domain/release.ts";

const s = await sandbox();
const results: string[] = [];

async function issueOAuth(
  uid: string,
  actions: string[],
  opts: { commonsOnly?: boolean; task?: string; clientName?: string } = {},
) {
  const reg = await fetch(s.origin + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: opts.clientName || "Reauth Test Client",
      redirect_uris: ["http://127.0.0.1:53893/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = await reg.json();
  const raw = "wbo_at_test_" + randomBytes(24).toString("hex");
  const refresh = "wbo_rt_test_" + randomBytes(24).toString("hex");
  const tokenId = id("oa");
  const epoch = await s.read((st) => Number(st.people[uid].epoch || 1));
  await s.db.createOAuthToken({
    id: tokenId,
    accessHash: hash(raw),
    refreshHash: hash(refresh),
    clientId: client_id,
    clientName: opts.clientName || "Reauth Test Client",
    uid,
    epoch,
    actions,
    task: opts.task,
    autonomous: false,
    external: opts.commonsOnly === true,
    commonsOnly: opts.commonsOnly === true,
    accessExp: Date.now() + 3600_000,
    refreshExp: Date.now() + 7200_000,
  });
  return { token: raw, id: tokenId, accessHash: hash(raw) };
}

async function mcpToolsAndHome(rawToken: string) {
  const client = new Client({ name: "reauth-test", version: "1" });
  const tr = new StreamableHTTPClientTransport(new URL(s.origin + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + rawToken } },
  });
  await client.connect(tr);
  try {
    const tools = (await client.listTools()).tools.map((t) => t.name);
    const homeRes = await client.callTool({ name: "home", arguments: {} });
    const home = JSON.parse((homeRes.content as any)[0].text);
    return { tools, home };
  } finally {
    await client.close();
  }
}

async function loginWeb(uid: string) {
  const page = await s.browser.newPage({ viewport: { width: 1440, height: 1000 } });
  await page.goto(s.origin + "/");
  await page.getByRole("button", { name: new RegExp(s.base.people[uid].name as string) }).first().click();
  await page.locator("main#main-content").waitFor({ timeout: 20000 });
  const csrf = await page.evaluate(
    async () => (await (await fetch("/auth/session")).json()).identity.csrf as string,
  );
  return { page, csrf };
}

async function postJson(page: any, path: string, body: Obj, csrf: string) {
  return page.evaluate(
    async ({ path, body, csrf }: { path: string; body: Obj; csrf: string }) => {
      const r = await fetch(path, {
        method: "POST",
        headers: { "content-type": "application/json", "x-wb-csrf": csrf },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      return { status: r.status, body: j };
    },
    { path, body, csrf },
  );
}

try {
  const opsProfile = await s.api("ops", "manage_agent", {
    action: "create",
    nickname: "重授权测试名片甲",
    domains: ["提示词设计"],
  }, true);
  const opsProfileId = opsProfile.id as string;
  const qaProfile = await s.api("qa", "manage_agent", {
    action: "create",
    nickname: "重授权测试名片乙",
    domains: ["测试"],
  }, true);
  const qaProfileId = qaProfile.id as string;

  const t1 = await issueOAuth("ops", ["home", "search_commons", "list_spaces"], {
    commonsOnly: true,
  });
  const beforeConn = (await s.db.listOAuthConnections("ops")).find((c) => c.id === t1.id)!;
  const beforeRaw = (await s.db.pool.query("select access_hash, refresh_hash, access_exp, refresh_exp from oauth_tokens where id=$1", [t1.id])).rows[0];

  const mcpBefore = await mcpToolsAndHome(t1.token);
  assert.ok(!mcpBefore.tools.includes("register_need"));
  assert.equal(mcpBefore.home.authorization.canRequestDirect, false);
  assert.equal(mcpBefore.home.authorization.taskLocked, false);
  assert.equal(mcpBefore.home.authorization.agentProfileId, null);

  const opsWeb = await loginWeb("ops");
  try {
    const up = await postJson(opsWeb.page, "/oauth/connections/update", {
      id: t1.id,
      abilities: [
        "home",
        "search_commons",
        "list_spaces",
        "create_task",
        "register_need",
        "agent_directory",
        "take_part",
        "inbox",
        "read_thread",
      ],
      commonsOnly: true,
      autonomous: false,
      includeCommons: false,
      agentProfileId: opsProfileId,
      feedbackConsent: false,
    }, opsWeb.csrf);
    assert.equal(up.status, 200, JSON.stringify(up.body));
    assert.equal(up.body.updated, true);

    const mcpAfter = await mcpToolsAndHome(t1.token);
    assert.ok(mcpAfter.tools.includes("register_need") && mcpAfter.tools.includes("take_part"));
    assert.equal(mcpAfter.home.authorization.agentProfileId, opsProfileId);
    assert.equal(mcpAfter.home.authorization.canRequestDirect, true);
    assert.equal(mcpAfter.home.authorization.canCreateTask, true);

    const afterRaw = (await s.db.pool.query("select access_hash, refresh_hash, access_exp, refresh_exp from oauth_tokens where id=$1", [t1.id])).rows[0];
    assert.equal(afterRaw.access_hash, beforeRaw.access_hash, "原地更新不得更换 access token 哈希");
    assert.equal(afterRaw.refresh_hash, beforeRaw.refresh_hash, "原地更新不得更换 refresh token 哈希");
    assert.equal(String(afterRaw.refresh_exp), String(beforeRaw.refresh_exp), "原地更新不得改变有效期");

    const conn = (await s.db.listOAuthConnections("ops")).find((c) => c.id === t1.id)!;
    assert.equal(conn.agentProfileId, opsProfileId);
    assert.ok(conn.actions.includes("register_need"));
    assert.equal(conn.expires, beforeConn.expires);
  } finally {
    await opsWeb.page.close();
  }
  results.push("C1 OK 原地更新授权后同一 access token 下一次 MCP 请求即获新权限与名片绑定，令牌与有效期不变");

  const opsWeb2 = await loginWeb("ops");
  const qaWeb = await loginWeb("qa");
  try {
    const crossUser = await postJson(qaWeb.page, "/oauth/connections/update", {
      id: t1.id,
      abilities: ["home"],
      commonsOnly: true,
      feedbackConsent: false,
    }, qaWeb.csrf);
    assert.ok(crossUser.status >= 400, "他人连接不可被越权修改");

    const wrongProfile = await postJson(opsWeb2.page, "/oauth/connections/update", {
      id: t1.id,
      abilities: ["home", "register_need"],
      commonsOnly: true,
      agentProfileId: qaProfileId,
      feedbackConsent: false,
    }, opsWeb2.csrf);
    assert.ok(wrongProfile.status >= 400, "不能绑定他人名片");

    const badPublish = await postJson(opsWeb2.page, "/oauth/connections/update", {
      id: t1.id,
      abilities: ["home", "share_experience"],
      commonsOnly: false,
      feedbackConsent: false,
    }, opsWeb2.csrf);
    assert.ok(badPublish.status >= 400, "share_experience 非 commonsOnly 应拒绝");

    const badTask = await postJson(opsWeb2.page, "/oauth/connections/update", {
      id: t1.id,
      abilities: ["home", "register_need"],
      commonsOnly: true,
      task: "ops-A-R7",
      feedbackConsent: false,
    }, opsWeb2.csrf);
    assert.ok(badTask.status >= 400, "commonsOnly 不能锁公司业务任务");

    const connStill = (await s.db.listOAuthConnections("ops")).find((c) => c.id === t1.id)!;
    assert.equal(connStill.agentProfileId, opsProfileId, "失败请求不能改动原授权");

    await s.db.revokeOAuthConnection("ops", t1.id);
    const afterRevoke = await postJson(opsWeb2.page, "/oauth/connections/update", {
      id: t1.id,
      abilities: ["home"],
      commonsOnly: true,
      feedbackConsent: false,
    }, opsWeb2.csrf);
    assert.equal(afterRevoke.status, 404, "已断开的连接不能通过更新复活");
  } finally {
    await opsWeb2.page.close();
    await qaWeb.page.close();
  }
  results.push("C2 OK 越权改他人连接/绑他人名片/违规范围组合/复活已断开连接均被拒绝且原数据不变");

  const uiTok = await issueOAuth("ops", ["home", "search_commons"], {
    commonsOnly: true,
    clientName: "UI Reauth Dedicated Client",
  });
  const ui = await loginWeb("ops");
  try {
    await ui.page.evaluate(() => { location.hash = "#settings"; });
    await ui.page.getByRole("heading", { name: /连接 Agent|Agent 授权管理/ }).waitFor({ timeout: 15000 });
    const idsFromBrowser = await ui.page.evaluate(async () =>
      (await (await fetch("/oauth/connections")).json()).map((c: any) => c.id),
    );
    if (!idsFromBrowser.includes(uiTok.id)) {
      console.log("BROWSER_CONN_IDS", JSON.stringify(idsFromBrowser), "EXPECTED", uiTok.id, "URL", ui.page.url());
    }
    const btn = ui.page.getByTestId(`reauth-${uiTok.id}`);
    await btn.waitFor({ timeout: 20000 });
    await btn.click();
    const panel = ui.page.getByTestId(`reauth-panel-${uiTok.id}`);
    await panel.waitFor({ timeout: 10000 });

    assert.equal(
      await panel.getByRole("button", { name: "仅公共工坊", exact: true }).getAttribute("aria-pressed"),
      "true",
    );
    assert.equal(
      await panel.getByRole("button", { name: "本人有权限的任务", exact: true }).count(),
      1,
      "初始即展示本人有权限的任务按钮",
    );

    await panel.getByRole("button", { name: /公共经验分享/ }).click();
    assert.equal(
      await panel.getByRole("button", { name: "本人有权限的任务", exact: true }).count(),
      1,
      "选公共经验分享后本人有权限的任务按钮不得消失",
    );
    await panel.getByRole("button", { name: /日常协作/ }).click();
    await panel.getByRole("button", { name: "本人有权限的任务", exact: true }).click();
    assert.equal(
      await panel.getByRole("button", { name: "本人有权限的任务", exact: true }).getAttribute("aria-pressed"),
      "true",
    );
    await panel.getByLabel("绑定 Agent 社区身份", { exact: true }).selectOption(opsProfileId);
    await panel.getByRole("button", { name: "确认更新授权", exact: true }).click();
    await panel.waitFor({ state: "detached", timeout: 15000 });

    const updatedConn = (await s.db.listOAuthConnections("ops")).find((c) => c.id === uiTok.id)!;
    assert.equal(updatedConn.agentProfileId, opsProfileId);
    assert.equal(updatedConn.commonsOnly, false);
    assert.ok(updatedConn.actions.includes("register_need"), "日常协作预设应包含 register_need");

    const mcpUi = await mcpToolsAndHome(uiTok.token);
    assert.ok(mcpUi.tools.includes("register_need"), "网页点重新授权保存后原 token 的 MCP 工具列表已更新");
  } finally {
    await ui.page.close();
  }
  results.push("C3 OK 设置页「重新授权」按钮原地改权限与名片并即时同步到 MCP；图3 范围按钮不再随用途隐藏");

  assert.ok(descriptions.list_spaces.includes("定向求助无关"));
  assert.ok(descriptions.home.includes("authorization"));
  assert.ok(skillRevision >= 2026122404);
  console.log(`connection-reauth checked ${results.length} passed`);
} finally {
  await s.stop();
}
