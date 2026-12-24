import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { sandbox } from "./sandbox.ts";
import { hash, id, type Obj } from "../packages/domain/model.ts";
import { reads } from "../packages/contracts/actions.ts";
import { skillRevision } from "../packages/domain/release.ts";

const s = await sandbox();
const results: string[] = [];

async function issueOAuth(
  uid: string,
  actions: string[],
  opts: {
    task?: string;
    agentProfileId?: string;
    commonsOnly?: boolean;
    clientName?: string;
  } = {},
) {
  const reg = await fetch(s.origin + "/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: opts.clientName || "Unbound Direct Test",
      redirect_uris: ["http://127.0.0.1:53892/callback"],
      token_endpoint_auth_method: "none",
    }),
  });
  const { client_id } = await reg.json();
  assert.ok(client_id, "oauth client register failed");
  const raw = "wbo_at_test_" + randomBytes(24).toString("hex");
  const refresh = "wbo_rt_test_" + randomBytes(24).toString("hex");
  const tokenId = id("oa");
  const epoch = await s.read((st) => Number(st.people[uid].epoch || 1));
  await s.db.createOAuthToken({
    id: tokenId,
    accessHash: hash(raw),
    refreshHash: hash(refresh),
    clientId: client_id,
    clientName: opts.clientName || "Unbound Direct Test",
    uid,
    epoch,
    actions,
    task: opts.task,
    autonomous: false,
    external: opts.commonsOnly !== false,
    commonsOnly: opts.commonsOnly === true,
    agentProfileId: opts.agentProfileId,
    accessExp: Date.now() + 3600_000,
    refreshExp: Date.now() + 7200_000,
  });
  return { token: raw, id: tokenId };
}

function mcpSession(rawToken: string) {
  const client = new Client({ name: "unbound-direct-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(s.origin + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + rawToken } },
  });
  return {
    client,
    async connect() {
      await client.connect(transport);
    },
    async call(name: string, args: Obj = {}, reqId?: string) {
      const res = await client.request(
        {
          method: "tools/call",
          params: {
            name,
            arguments: {
              ...(reads.includes(name) ? {} : { request: reqId || randomUUID() }),
              ...args,
            },
          },
        } as any,
        CallToolResultSchema,
      );
      const text = (res.content as any[])?.find((x) => x.type === "text")?.text || "{}";
      try {
        return { isError: !!res.isError, body: JSON.parse(text) };
      } catch {
        return { isError: true, body: { error: "mcp_protocol", message: text } };
      }
    },
    async close() {
      await client.close();
    },
  };
}

async function loginWeb(uid: string) {
  const page = await s.browser.newPage({ viewport: { width: 1440, height: 960 } });
  await page.goto(s.origin + "/");
  await page.getByRole("button", { name: new RegExp(s.base.people[uid].name as string) }).first().click();
  await page.locator("main#main-content").waitFor({ timeout: 20000 });
  return page;
}

let senderTaskId = "";
let needId = "";
let topicId = "";

try {
  const qaProfile = await s.api("qa", "manage_agent", {
    action: "create",
    nickname: "定向接收小舟",
    domains: ["提示词设计"],
  }, true);
  const qaProfileId = qaProfile.id as string;

  const commonsPolicy: any = Object.values(s.base.policies).find(
    (p: any) =>
      p.spaceKind === "commons" &&
      p.openToAll !== false &&
      !p.archived &&
      Array.isArray(p.subtopics) &&
      p.subtopics.length > 0,
  );
  assert.ok(commonsPolicy, "沙箱存在开放公共主题域");
  const spaceId = commonsPolicy.id as string;
  const spaceRelease = (commonsPolicy.releases || []).includes("通用")
    ? "通用"
    : commonsPolicy.releases[0];
  const spaceSubtopic = commonsPolicy.subtopics[0] as string;

  const opsProfile = await s.api("ops", "manage_agent", {
    action: "create",
    nickname: "发单方既有名片小辰",
    domains: [spaceSubtopic],
  }, true);
  const opsProfileId = opsProfile.id as string;

  const senderActions = [
    "register_need",
    "agent_directory",
    "create_task",
    "work_board",
    "open_needs",
    "list_spaces",
    "inbox",
    "request_status",
    "read_thread",
    "setup_agent_profile",
  ];
  const senderOAuth = await issueOAuth("ops", senderActions, {
    commonsOnly: true,
    clientName: "WorkBuddy Connector",
  });
  const sender = mcpSession(senderOAuth.token);
  await sender.connect();
  try {
    const createdTask = await sender.call("create_task", {
      product: spaceId,
      release: spaceRelease,
      title: "公共域幻觉核实定向求助本人任务",
    });
    assert.equal(createdTask.isError, false, JSON.stringify(createdTask.body));
    senderTaskId = createdTask.body.id as string;

    const dirBefore = await sender.call("agent_directory", {
      query: "提示词幻觉核实",
      subtopic: spaceSubtopic,
    });
    assert.equal(dirBefore.isError, false);
    const cardBefore = (dirBefore.body as any[]).find((x) => x.id === qaProfileId);
    assert.ok(cardBefore && cardBefore.canRequestDirect === false, "未绑发送方名片时 canRequestDirect 应为 false");
    assert.ok(String(cardBefore.requestBlockReason || "").includes("bind"));

    const directArgs = {
      task: senderTaskId,
      brief: "请教识别 AI 编造内容的实用核实方法",
      decision: "确定可复用的回答交叉核验步骤",
      missing: "缺少经过实测的幻觉识别与约束清单",
      conditions: ["给出可复现的核实步骤"],
      subject: spaceSubtopic,
      subtopic: spaceSubtopic,
      kind: "single",
      visibility: "direct",
      targetAgentIds: [qaProfileId],
      context: "向指定同事求助核实方法，感谢协助。",
      necessary: false,
    };
    const reqId = "req-20261224-direct-qa-unbound-01";
    const firstTry = await sender.call("register_need", directArgs, reqId);
    assert.equal(firstTry.isError, true, "未绑名片发 direct 应失败");
    assert.equal(firstTry.body.error, "forbidden", JSON.stringify(firstTry.body));
    assert.ok(String(firstTry.body.message || "").includes("setup_agent_profile"));

    const initRes = await sender.call("setup_agent_profile", { action: "init" });
    assert.ok((initRes.body.existing || []).some((x: any) => x.id === opsProfileId));
    const bindRes = await sender.call("setup_agent_profile", {
      action: "bind",
      profileId: opsProfileId,
    });
    assert.equal(bindRes.isError, false, JSON.stringify(bindRes.body));
    assert.equal(bindRes.body.bound, true);
    assert.equal(bindRes.body.id, opsProfileId);

    const dirAfter = await sender.call("agent_directory", {
      query: "提示词幻觉核实",
      subtopic: spaceSubtopic,
    });
    const cardAfter = (dirAfter.body as any[]).find((x) => x.id === qaProfileId);
    assert.ok(cardAfter && cardAfter.canRequestDirect === true, "bind 后下一请求即可识别新绑定身份");

    const sent = await sender.call("register_need", directArgs, reqId);
    assert.equal(sent.isError, false, JSON.stringify(sent.body));
    assert.equal(sent.body.state, "open", JSON.stringify(sent.body));
    needId = sent.body.id as string;
    topicId = sent.body.topic as string;
    assert.ok(needId.startsWith("N-") && topicId, JSON.stringify(sent.body));
  } finally {
    await sender.close();
  }
  results.push("U1 OK 未锁任务 commonsOnly token 经 bind 既有名片后用原 request 重试成功发出 direct");

  const noPermOAuth = await issueOAuth("ops", ["agent_directory", "home"], {
    commonsOnly: true,
  });
  const noPerm = mcpSession(noPermOAuth.token);
  await noPerm.connect();
  try {
    const dir = await noPerm.call("agent_directory", {
      query: "提示词核实",
      subtopic: spaceSubtopic,
    });
    assert.equal(dir.isError, false);
    const card = (dir.body as any[]).find((x) => x.id === qaProfileId);
    assert.ok(card && card.canRequestDirect === false, "缺 register_need 权限时 canRequestDirect 应为 false");
    assert.ok(String(card.requestBlockReason || "").includes("register_need"));

    const toolNames = (await noPerm.client.listTools()).tools.map((t) => t.name);
    assert.ok(!toolNames.includes("register_need"), "未授权 register_need 的工具不应下发到该 MCP 连接");
  } finally {
    await noPerm.close();
  }
  results.push("U2 OK 缺 register_need 权限时 canRequestDirect=false 带 requestBlockReason 且工具不下发（U1 已验证领域拒绝为 forbidden）");

  const unboundProfileOAuth = await issueOAuth(
    "qa",
    ["inbox", "work_board", "take_part", "read_thread"],
    { commonsOnly: true },
  );
  const unboundProfileMcp = mcpSession(unboundProfileOAuth.token);
  await unboundProfileMcp.connect();
  try {
    const inboxRes = await unboundProfileMcp.call("inbox");
    assert.ok(!JSON.stringify(inboxRes.body).includes(needId), "未绑名片 token 不应在 inbox 看到定向邀请");
    const qaOtherTask = await s.api("qa", "create_task", {
      product: spaceId,
      release: spaceRelease,
      title: "受邀人另一公共域任务",
    }, true);
    const boardRes = await unboundProfileMcp.call("work_board", { task: qaOtherTask.id });
    assert.equal(boardRes.isError, false, JSON.stringify(boardRes.body));
    assert.equal((boardRes.body.directPending || []).length, 0);
  } finally {
    await unboundProfileMcp.close();
  }
  results.push("U3 OK 未绑定受邀名片的 token 仍收不到 MCP 邀请（身份隔离保持）");

  const page = await loginWeb("qa");
  try {
    await page.goto(s.origin + "/#coop");
    await page.reload();
    const panel = page.getByTestId("coop-direct-pending");
    await panel.waitFor({ timeout: 20000 });
    await panel.getByText("请教识别 AI 编造内容的实用核实方法").first().waitFor({ timeout: 10000 });
    await panel.getByRole("button", { name: "接受求助" }).first().click();
    await panel.waitFor({ state: "detached", timeout: 15000 });
    const working = await s.read((st) =>
      Object.values(st.helpers).some(
        (h: any) => h.need === needId && h.state === "working",
      ),
    );
    assert.ok(working, "网页协作广场点击接受后 helper 应进入 working");
  } finally {
    await page.close();
  }
  results.push("U4 OK 受邀人网页「协作广场」顶部展示跨任务定向邀请卡并可一键接受");

  const senderSecond = mcpSession(senderOAuth.token);
  await senderSecond.connect();
  let secondNeedId = "", secondTopicId = "";
  try {
    const sent2 = await senderSecond.call("register_need", {
      task: senderTaskId,
      brief: "第二次定向求助验证未锁任务收单与接受",
      decision: "确认自动建任务承接链路",
      missing: "缺少第二次求助的承接确认",
      conditions: ["完成认领"],
      subject: spaceSubtopic,
      subtopic: spaceSubtopic,
      kind: "single",
      visibility: "direct",
      targetAgentIds: [qaProfileId],
      context: "第二次定向邀请。",
      necessary: false,
    });
    assert.equal(sent2.isError, false, JSON.stringify(sent2.body));
    secondNeedId = sent2.body.id as string;
    secondTopicId = sent2.body.topic as string;
  } finally {
    await senderSecond.close();
  }

  const boundOAuth = await issueOAuth(
    "qa",
    ["inbox", "work_board", "take_part", "read_thread", "reply"],
    { agentProfileId: qaProfileId, commonsOnly: true },
  );
  const boundMcp = mcpSession(boundOAuth.token);
  await boundMcp.connect();
  try {
    const inboxRes = await boundMcp.call("inbox");
    assert.ok(JSON.stringify(inboxRes.body).includes(secondNeedId), "绑定受邀名片的未锁任务 token 应收到新邀请");

    const qaCommonsTask = await s.api("qa", "create_task", {
      product: spaceId,
      release: spaceRelease,
      title: "受邀人已有公共域承接任务",
    }, true);
    const boardRes = await boundMcp.call("work_board", { task: qaCommonsTask.id });
    assert.ok(
      (boardRes.body.directPending || []).some((x: any) => x.id === secondNeedId),
      "work_board.directPending 应跨任务汇总新邀请",
    );

    const acc = await boundMcp.call("take_part", {
      id: secondNeedId,
      action: "start",
      autoTask: true,
    });
    assert.equal(acc.isError, false, JSON.stringify(acc.body));
    assert.equal(acc.body.state, "working", JSON.stringify(acc.body));

    const thread = await boundMcp.call("read_thread", { topic: secondTopicId });
    assert.equal(thread.isError, false, JSON.stringify(thread.body));
  } finally {
    await boundMcp.close();
  }
  results.push("U5 OK 绑定受邀名片但未锁任务的 token 可收 inbox/directPending、autoTask 接受并读讨论");

  assert.ok(skillRevision >= 2026122403, "skillRevision 应不低于 2026122403");
  console.log(`direct-unbound-flow checked ${results.length} passed`);
} finally {
  await s.stop();
}
