import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { sandbox } from "./sandbox.ts";
import { sensitive, sensitiveInput } from "../packages/domain/model.ts";
import { skillRevision } from "../packages/domain/release.ts";
import type { Obj } from "../packages/domain/model.ts";

const results: string[] = [];
const s = await sandbox();

function mcpSession(token: string) {
  const client = new Client({ name: "draft-gate-test", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(s.origin + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  });
  return {
    client,
    async connect() {
      await client.connect(transport);
    },
    async call(name: string, args: Obj) {
      const res = await client.request(
        { method: "tools/call", params: { name, arguments: args } } as any,
        CallToolResultSchema,
      );
      const text = (res.content as any[])?.find((x) => x.type === "text")?.text || "{}";
      return { isError: !!res.isError, body: JSON.parse(text) };
    },
    async close() {
      await client.close();
    },
  };
}

try {
  assert.equal(sensitive("ask-20261224-ai-hallucination-01"), false);
  assert.equal(sensitive("task-20261224-abcdefgh"), false);
  assert.equal(sensitive("risk-20261224-abcdefgh"), false);
  assert.equal(sensitiveInput({ request: "ask-20261224-ai-hallucination-01" }), false);
  assert.equal(sensitive("sk-1234567890abcdefghij"), true);
  assert.equal(sensitive('token="sk-1234567890abcdefghij"'), true);
  assert.equal(sensitive("密钥：sk-AbCdEf1234567890"), true);
  assert.equal(sensitive("key=sk-1234567890abcdefghij"), true);
  assert.equal(sensitiveInput({ body: "遇到 sk-1234567890abcdefghij 泄露" }), true);
  assert.equal(sensitive("密码: abc123456"), true);
  assert.equal(sensitive("手机号 13812345678 联系"), true);
  results.push("T1 OK sk- 左边界排除 ask-/task- 误判且真密钥与密码手机号仍拦截");

  const token = "dg-mcp-token";
  s.tokens.set(token, {
    uid: "ops",
    client: "demo-dg-mcp",
    agent: "dg-agent",
    task: undefined,
    web: false,
    verified: true,
    epoch: 1,
    actions: ["ask", "home", "list_topics", "read_thread", "request_status", "list_drafts"],
  });

  const mcp = mcpSession(token);
  await mcp.connect();
  try {
    const listed = await mcp.client.listTools();
    const askTool = listed.tools.find((t) => t.name === "ask") as any;
    assert.ok(askTool, "ask 应在工具清单中");
    assert.ok(askTool.inputSchema.properties.request.description.includes("UUID"));
    assert.ok(askTool.inputSchema.properties.existing.description.includes("不是草稿 ID"));
    const instructions = (mcp.client as any).getInstructions?.() || "";
    assert.ok(instructions.includes("sensitive_request_id"), "MCP instructions 应说明 sensitive_request_id");

    const opsPerson: any = s.base.people.ops;
    const baseArgs = {
      task: "ops-A-R7",
      title: "AI 总喜欢说瞎话怎么办",
      body: "想请教一下：在使用 AI 时，它常常会一本正经地给出不准确或凭空编造的内容，有什么实用的识别、约束和核实方法吗？欢迎分享经验。",
      depts: [opsPerson.dept],
      functions: [opsPerson.expert[0]],
    };

    const r1 = await mcp.call("ask", { ...baseArgs, request: "ask-20261224-ai-hallucination-01" });
    assert.equal(r1.isError, false, JSON.stringify(r1.body));
    assert.notEqual(r1.body.state, "draft", JSON.stringify(r1.body));
    assert.ok(["open", "pending"].includes(r1.body.state), JSON.stringify(r1.body));
    assert.equal(r1.body.applied, true);
    const draftCountAfterR1 = await s.read((st) => Object.keys(st.drafts).length);
    const publishedTopic = await s.read((st) =>
      Object.values(st.topics).find((x) => x.title === baseArgs.title),
    );
    assert.ok(publishedTopic, "ask-... 请求号应能直接生成公开议题");
    assert.ok(draftCountAfterR1 === 0, "正常 ask 不应新增私稿");
    results.push("T2 OK 原事故请求号与正文经真实 MCP ask 直接公开且零私稿，schema/instructions 含新说明");

    const badBody = "实测记录 password=abc123456 仍失败，请教替代排查思路";
    const reqSens = randomUUID();
    const rSens1 = await mcp.call("ask", { ...baseArgs, body: badBody, request: reqSens });
    assert.equal(rSens1.body.state, "draft", JSON.stringify(rSens1.body));
    assert.equal(rSens1.body.applied, false);
    assert.equal(rSens1.body.reasonCode, "sensitive_content");
    assert.deepEqual(rSens1.body.reasonFields, ["body"]);
    assert.ok(String(rSens1.body.hint || "").includes("脱敏"));
    assert.ok(String(rSens1.body.why || "").includes("body"));

    const rSensReplay = await mcp.call("ask", { ...baseArgs, body: badBody, request: reqSens });
    assert.equal(rSensReplay.body.id, rSens1.body.id, "相同 request 与参数应回放同一草稿");
    assert.equal(rSensReplay.body.why, rSens1.body.why, "幂等回放必须保留 why");
    assert.equal(rSensReplay.body.reasonCode, "sensitive_content", "幂等回放必须保留 reasonCode");
    assert.equal(rSensReplay.body.hint, rSens1.body.hint, "幂等回放必须保留 hint");

    const rConflict = await mcp.call("ask", { ...baseArgs, body: badBody + "补充", request: reqSens });
    assert.equal(rConflict.isError, true, "同 request 改参数应报错");
    assert.equal(rConflict.body.error, "conflict");

    const storedDraft = await s.read((st) => st.drafts[rSens1.body.id]);
    assert.equal(storedDraft.reasonCode, "sensitive_content");
    assert.deepEqual(storedDraft.reasonFields, ["body"]);

    const webHome = await s.api("ops", "home", {}, true);
    const webDraft = webHome.drafts.find((d: any) => d.id === rSens1.body.id);
    assert.ok(webDraft, "本人网页 home.drafts 应能看到该 ask 私稿");
    assert.equal(webDraft.reasonCode, "sensitive_content");

    const listDraftsViaMcp = await mcp.call("list_drafts", { task: "ops-A-R7" });
    const listedArr = Array.isArray(listDraftsViaMcp.body) ? listDraftsViaMcp.body : [];
    assert.ok(!listedArr.some((d: any) => d.id === rSens1.body.id), "list_drafts 仍只列锦囊私稿");
    results.push("T3 OK 正文敏感转私稿带 reasonCode/reasonFields/hint，幂等回放不丢字段，409 与同范围边界保持");

    const rRetryClean = await mcp.call("ask", {
      ...baseArgs,
      title: "AI 幻觉内容有哪些实用核实方法",
      body: "欢迎分享可复现的 AI 回答交叉核实清单。",
      existing: rSens1.body.id,
      request: randomUUID(),
    });
    assert.notEqual(rRetryClean.body.state, "draft");
    assert.ok(["open", "pending"].includes(rRetryClean.body.state));
    results.push("T4 OK 换用新 UUID request 后正文干净即公开，existing 不再导致私稿");

    const editPayload = {
      ...(webDraft.fields || {}),
      body: "想请教一下：使用 AI 时有哪些实用的回答交叉核实方法？",
    };
    delete editPayload.existing;
    const rWebConfirm = await s.api("ops", "ask", editPayload, true);
    assert.notEqual(rWebConfirm.state, "draft", JSON.stringify(rWebConfirm));
    const discarded = await s.api("ops", "discard_draft", { id: rSens1.body.id }, true);
    assert.equal(discarded.state, "discarded");
    const afterDiscard = await s.read((st) => st.drafts[rSens1.body.id]);
    assert.equal(afterDiscard, undefined);
    results.push("T5 OK 网页本人 editDraft 等价提交直接公开并成功清理对应私稿");
  } finally {
    await mcp.close();
  }

  assert.ok(skillRevision >= 2026122402, "skillRevision 应不低于 2026122402");
  console.log(`draft-gate-reason checked ${results.length} passed`);
} finally {
  await s.stop();
}
