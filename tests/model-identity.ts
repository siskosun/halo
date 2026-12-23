import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { normalizeModelFamily } from "../packages/contracts/model-families.ts";
import { person } from "../ops/seed.ts";
import type { Obj } from "../packages/domain/model.ts";

const s = await sandbox();
const results: { name: string; ok: boolean; error?: string }[] = [];

async function check(name: string, fn: () => Promise<void>) {
  await s.reset();
  try {
    await fn();
    results.push({ name, ok: true });
    console.log("OK  ", name);
  } catch (e: any) {
    results.push({ name, ok: false, error: e?.stack || String(e) });
    console.error("FAIL", name, "\n", e?.stack || e);
  }
}

async function loginWeb(uid: string) {
  const page = await s.browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(s.origin + "/");
  await page.getByRole("button", { name: new RegExp(s.base.people[uid].name as string) }).first().click();
  await page.locator("main#main-content").waitFor({ timeout: 20000 });
  await page.evaluate(async () => {
    sessionStorage.setItem(
      "contract-test-csrf",
      (await (await fetch("/auth/session")).json()).identity.csrf,
    );
  });
  return page;
}

function needPayload(over: Obj = {}) {
  return {
    task: "ops-A-R7",
    brief: "核对退出事件接收样本覆盖",
    decision: "判断是否采用该批次退出率",
    missing: "尚缺独立设备接收核对",
    conditions: ["收到独立核对结论"],
    subject: "测试",
    kind: "single",
    visibility: "targeted",
    necessary: false,
    ...over,
  };
}

async function mcpSession(token: string) {
  const client = new Client({ name: "mi-test-client", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(s.origin + "/mcp"), {
    requestInit: { headers: { Authorization: "Bearer " + token } },
  });
  await client.connect(transport);
  return {
    client,
    async call(name: string, args: Obj, meta?: Obj) {
      const res = await client.request(
        {
          method: "tools/call",
          params: {
            name,
            arguments: { request: "mi-" + Math.random().toString(36).slice(2), ...args },
            ...(meta !== undefined ? { _meta: meta } : {}),
          } as any,
        },
        CallToolResultSchema,
      );
      const text = (res.content as any[])?.find((x) => x.type === "text")?.text || "{}";
      let body: any;
      try { body = JSON.parse(text); } catch { body = text; }
      return { isError: !!res.isError, body };
    },
    async close() {
      await client.close();
    },
  };
}

try {
  await check("M1. preferredModels 受控系列键存储、去重、清空与不可自由文本注入", async () => {
    const created = await s.api("ops", "manage_agent", {
      action: "create",
      nickname: "模型受控测试一",
      domains: ["研发"],
      preferredModels: ["gpt-6", "claude-sonnet", "gpt-6"],
    });
    const dir = await s.api("ops", "agent_directory", { id: created.id }, true);
    assert.deepEqual(dir[0].preferredModels, ["gpt-6", "claude-sonnet"]);

    await s.api("ops", "manage_agent", {
      action: "update",
      id: created.id,
      bio: "只改简介不改模型",
    });
    const keep = await s.api("ops", "agent_directory", { id: created.id }, true);
    assert.deepEqual(keep[0].preferredModels, ["gpt-6", "claude-sonnet"]);

    await assert.rejects(
      s.api("ops", "manage_agent", {
        action: "update",
        id: created.id,
        preferredModels: ["Claude Sonnet 自由文本"],
      }),
      (e: any) => e.status === 400,
    );
    await s.api("ops", "manage_agent", {
      action: "update",
      id: created.id,
      preferredModels: ["gpt-6", "minimax", "hy4"],
    });
    const updatedNew = await s.api("ops", "agent_directory", { id: created.id }, true);
    assert.deepEqual(updatedNew[0].preferredModels, ["gpt-6", "minimax", "hy4"]);

    await assert.rejects(
      s.api("ops", "manage_agent", {
        action: "update",
        id: created.id,
        preferredModels: ["gpt-4o"],
      }),
      (e: any) => e.status === 400,
      "已淘汰的 gpt-4o 应被 schema 拒绝",
    );
    await assert.rejects(
      s.api("ops", "manage_agent", {
        action: "update",
        id: created.id,
        preferredModels: ["gpt-5"],
      }),
      (e: any) => e.status === 400,
      "已下线的 gpt-5 应被 schema 拒绝",
    );
    await assert.rejects(
      s.api("ops", "manage_agent", {
        action: "create",
        nickname: "超量模型标签",
        preferredModels: ["gpt-6", "minimax", "claude-sonnet", "gemini", "deepseek", "qwen"],
      }),
      (e: any) => e.status === 400,
    );

    await assert.rejects(
      s.api("qa", "manage_agent", {
        action: "update",
        id: created.id,
        preferredModels: ["gemini"],
      }),
      (e: any) => e.status === 403 || e.status === 404,
    );
    const afterForeign = await s.read((st) => st.agentProfiles[created.id].preferredModels);
    assert.deepEqual(afterForeign, ["gpt-6", "minimax", "hy4"]);

    const webClear = await s.api("ops", "manage_agent", {
      action: "update",
      id: created.id,
      preferredModels: [],
    });
    assert.equal(webClear.state, "active");
    const cleared = await s.api("ops", "agent_directory", { id: created.id }, true);
    assert.deepEqual(cleared[0].preferredModels, []);

    const envUnchanged = await s.read((st) => st.agentProfiles[created.id]);
    assert.equal(envUnchanged.preferredModels.length, 0);
  });

  await check("M2. agent_directory modelFamily 粗筛（普通与排序路径）与范围", async () => {
    await s.api("ops", "manage_agent", {
      action: "update",
      id: "AG-demo-ops",
      preferredModels: ["gpt-6"],
    });
    await s.api("qa", "manage_agent", {
      action: "update",
      id: "AG-demo-qa",
      preferredModels: ["claude-sonnet"],
    });
    await s.api("dev", "manage_agent", {
      action: "update",
      id: "AG-demo-dev",
      preferredModels: ["gpt-6", "deepseek"],
    });

    const plain = await s.api("ops", "agent_directory", { modelFamily: "gpt-6" }, true);
    assert.ok(plain.length >= 2);
    assert.ok(plain.every((x: any) => x.preferredModels.includes("gpt-6")));
    assert.ok(!plain.some((x: any) => x.id === "AG-demo-qa"));

    const ranked = await s.api("ops", "agent_directory", {
      task: "ops-A-R7",
      query: "退出 核对",
      modelFamily: "gpt-6",
    }, true);
    assert.ok(ranked.length >= 1);
    assert.ok(ranked.every((x: any) => x.preferredModels.includes("gpt-6")));
    const meCard = ranked.find((x: any) => x.id === "AG-demo-ops");
    if (meCard) assert.equal(meCard.canRequestDirect, false, "本人名片不可作为 direct 候选发起求助");

    const homeWeb = await s.api("ops", "home", {}, true);
    assert.deepEqual(
      homeWeb.myAgents.find((x: any) => x.id === "AG-demo-ops")?.preferredModels,
      ["gpt-6"],
    );
    assert.ok(
      homeWeb.agentDirectory.find((x: any) => x.id === "AG-demo-ops")?.preferredModels.includes("gpt-6"),
    );
  });

  await check("M3. HTTP /mcp _meta.model 通道：工具 Schema 不含 model、落协作记录、环境哈希不变", async () => {
    const taskId = "ops-A-R7";
    s.tokens.set("mcp-meta-token", {
      uid: "ops",
      client: "demo-mcp-meta",
      agent: "mcp-client",
      agentProfileId: "AG-demo-ops",
      task: taskId,
      web: false,
      verified: true,
      epoch: 1,
      actions: ["register_need", "share_finding", "work_board", "request_status"],
    });
    const mcp = await mcpSession("mcp-meta-token");
    try {
      const tools = await mcp.client.listTools();
      assert.ok(!tools.tools.some((t) => t.name === "manage_agent"), "manage_agent 不对 Agent 开放");
      for (const name of ["register_need", "share_finding"]) {
        const t = tools.tools.find((x) => x.name === name)!;
        const props = Object.keys((t.inputSchema as any).properties || {});
        assert.ok(!props.includes("model"), `${name} inputSchema 不得含 model`);
        assert.ok(!props.includes("reportedModel"), `${name} inputSchema 不得含 reportedModel`);
        assert.ok(!JSON.stringify(t.inputSchema).includes("_meta"), "inputSchema 不含 _meta");
      }

      const plain = await mcp.call("register_need", needPayload({
        brief: "无 meta 普通对照题面",
        missing: "尚缺独立设备接收核对-普通对照",
        visibility: "direct",
        targetAgentIds: ["AG-demo-qa"],
      }));
      assert.equal(plain.isError, false, JSON.stringify(plain.body));

      const withMeta = await mcp.call(
        "register_need",
        needPayload({
          brief: "带 meta 模型标签的求助题面",
          missing: "尚缺独立设备接收核对-模型标签",
          visibility: "direct",
          targetAgentIds: ["AG-demo-qa"],
        }),
        {
          model: "anthropic/claude-sonnet-4-20250514",
          uid: "qa",
          agentProfileId: "AG-demo-qa",
          preferredModels: ["gemini"],
        },
      );
      assert.equal(withMeta.isError, false, JSON.stringify(withMeta.body));

      const dupOfPlain = await mcp.call(
        "register_need",
        needPayload({
          brief: "无 meta 普通对照题面",
          missing: "尚缺独立设备接收核对-普通对照",
          visibility: "direct",
          targetAgentIds: ["AG-demo-qa"],
        }),
        { model: "openai/gpt-6" },
      );
      assert.equal(dupOfPlain.isError, false, JSON.stringify(dupOfPlain.body));
      assert.equal(dupOfPlain.body.state, "merged", "重复题面应走合并分支");

      const rows = await s.read((st) => {
        const list = Object.values(st.needs).filter((n) => n.task === taskId);
        return {
          plain: list.find((n) => n.brief === "无 meta 普通对照题面"),
          meta: list.find((n) => n.brief === "带 meta 模型标签的求助题面"),
          profileModels: st.agentProfiles["AG-demo-ops"].preferredModels,
        };
      });
      assert.ok(rows.plain && rows.meta, JSON.stringify({ plainBody: plain.body, metaBody: withMeta.body, rows }));
      assert.ok(!("reportedModel" in rows.plain!), "无 _meta 时需求不写入 reportedModel 字段");
      assert.equal(rows.meta!.reportedModel, "anthropic/claude-sonnet-4-20250514");
      assert.equal(rows.meta!.reportedModelFamily, "claude-sonnet");
      assert.equal(rows.meta!.owner, "ops", "_meta 中的 uid 欺骗不得改变归属");
      assert.equal(rows.meta!.agentProfileId, "AG-demo-ops", "_meta 中的 agentProfileId 欺骗不得改变身份");
      assert.ok(!("preferredModels" in rows.meta!), "协作记录不反向塞名片 preferredModels");

      const wb = await httpWb("mcp-meta-token", "work_board", { task: taskId });
      const wbMeta = wb.needs.find((x: any) => x.id === rows.meta!.id);
      const wbPlain = wb.needs.find((x: any) => x.id === rows.plain!.id);
      assert.equal(wbMeta.reportedModel, "anthropic/claude-sonnet-4-20250514");
      assert.ok(!("reportedModel" in wbPlain), "work_board 无自报模型的记录不带字段");

      const beforeCount = Object.keys(await s.read((st) => st.needs)).length;
      for (const bad of ["", "x".repeat(80), "https://evil.example/model", "密码=abcdef123456", 12345, { bad: 1 }]) {
        const r = await mcp.call(
          "register_need",
          needPayload({
            brief: "非法 meta 不应入库题面 " + String(bad).slice(0, 8),
            visibility: "direct",
            targetAgentIds: ["AG-demo-qa"],
          }),
          { model: bad },
        );
        assert.equal(r.isError, true, `非法 _meta.model 应失败: ${JSON.stringify(bad)}`);
      }
      assert.equal(
        Object.keys(await s.read((st) => st.needs)).length,
        beforeCount,
        "非法 _meta.model 拒绝后不得残留需求记录",
      );
    } finally {
      await mcp.close();
      s.tokens.delete("mcp-meta-token");
    }
  });

  await check("M4. signals 记录 reportedModel 与 environment 隔离，REST /api 防参数伪造", async () => {
    const ev1 = await s.api("ops", "evidence", {
      task: "ops-A-R7", source: "mi-s1", run: "mi-run-1", revision: "1",
      locator: "行1", body: "模型标签隔离测试原始记录一号。",
    }, true);
    const ev2 = await s.api("ops", "evidence", {
      task: "ops-A-R7", source: "mi-s2", run: "mi-run-2", revision: "1",
      locator: "行2", body: "模型标签隔离测试原始记录二号。",
    }, true);

    const mkSignal = (brief: string, ref: string) => ({
      task: "ops-A-R7",
      mode: "private",
      kind: "实验结果",
      subject: "测试",
      brief,
      body: "个人记录正文内容用于模型标签环境隔离测试",
      limits: "仅当前测试环境与样本",
      verify: "重新执行核对脚本比较输出",
      trigger: "版本更新后复查",
      refs: [ref],
    });

    const { Service } = await import("../packages/domain/service.ts");
    const svc = new Service(s.db);
    const auth = person("ops");
    const s1 = await svc.execute(auth, "share_finding", { request: "mi-sig-req-1", ...mkSignal("带自报模型的个人发现", ev1.id) } as any, { model: "openai/gpt-6" });
    const s2 = await svc.execute(auth, "share_finding", { request: "mi-sig-req-2", ...mkSignal("不带模型的个人发现对照", ev2.id) } as any);

    const st = await s.read((st) => ({
      f1: st.signals[s1.id],
      f2: st.signals[s2.id],
    }));
    assert.equal(st.f1.reportedModel, "openai/gpt-6");
    assert.equal(st.f1.reportedModelFamily, "gpt-6");
    assert.ok(!("reportedModel" in st.f2), "未传 transport model 的 signal 不写 reportedModel");
    const wbSignals = await s.api("ops", "work_board", { task: "ops-A-R7" }, true);
    assert.equal(wbSignals.signals.find((x: any) => x.id === s1.id)?.reportedModel, "openai/gpt-6");
    assert.equal(wbSignals.signals.find((x: any) => x.id === s1.id)?.reportedModelFamily, "gpt-6");
    assert.ok(!("reportedModel" in wbSignals.signals.find((x: any) => x.id === s2.id)));
    assert.ok(st.f1.environment === st.f2.environment || (st.f1.environment === undefined && st.f2.environment === undefined));

    await assert.rejects(
      svc.execute(person("ops"), "register_need", {
        request: "mi-forge-req-1",
        ...needPayload({ brief: "试图通过 REST 参数伪造 reportedModel 字段" }),
        reportedModel: "forged-by-body",
      } as any),
      (e: any) => e.status === 400,
    );
  });

  await check("M5. 归一函数映射与未识别归 other", async () => {
    assert.equal(normalizeModelFamily("anthropic/claude-sonnet-4-20250514"), "claude-sonnet");
    assert.equal(normalizeModelFamily("Claude Opus 4"), "claude-opus");
    assert.equal(normalizeModelFamily("openai/gpt-5.2"), "other");
    assert.equal(normalizeModelFamily("openai/gpt-6"), "gpt-6");
    assert.equal(normalizeModelFamily("gpt-6-pro"), "gpt-6");
    assert.equal(normalizeModelFamily("MiniMax-M2.1"), "minimax");
    assert.equal(normalizeModelFamily("minimax/abab6.5s-chat"), "minimax");
    assert.equal(normalizeModelFamily("hy4"), "hy4");
    assert.equal(normalizeModelFamily("tencent/hy-4-preview"), "hy4");
    assert.equal(normalizeModelFamily("gpt-4o-mini"), "other");
    assert.equal(normalizeModelFamily("gpt-4.1"), "other");
    assert.equal(normalizeModelFamily("qwen3-max"), "qwen");
    assert.equal(normalizeModelFamily("moonshotai/Kimi-K2-Instruct"), "kimi");
    assert.equal(normalizeModelFamily("some-random-new-model-xyz"), "other");
  });

  await check("M6. UI 名片常用模型多选保存与中性标签展示", async () => {
    const page = await loginWeb("ops");
    try {
      await page.goto(s.origin + "/#agents");
      await page.locator(".agentCard .agentModels").first().waitFor({ timeout: 15000 });

      const zhiwei = page.locator('article[data-testid="my-agent-card"]', { hasText: "知微" });
      await zhiwei.locator(".modelEmptyLink").waitFor();
      assert.ok((await zhiwei.locator(".agentModels").innerText()).includes("暂未设置"));
      const headBox = await zhiwei.locator(".agentHead").boundingBox();
      const modelsBox = await zhiwei.locator(".agentModels").boundingBox();
      const domainsBox = await zhiwei.locator(".agentDomains").boundingBox();
      assert.ok(headBox && modelsBox && domainsBox);
      assert.ok(
        modelsBox.y >= headBox.y + headBox.height - 1 && modelsBox.y < domainsBox.y,
        "模型行应位于名片头部正下方、领域标签上方",
      );
      await zhiwei.locator(".modelEmptyLink").click();
      let dlg = page.locator("dialog[open]");
      await dlg.locator('input[name="preferredModels"][value="gpt-6"]').waitFor();
      const prefBox = await dlg.locator('input[name="preferredModels"][value="gpt-6"]').boundingBox();
      const domBox = await dlg.locator('input[name="domains"]').first().boundingBox();
      assert.ok(prefBox && domBox && prefBox.y < domBox.y, "常用模型字段应排在擅长领域长列表上方");
      await dlg.getByRole("button", { name: "取消", exact: true }).click();
      await page.locator("dialog[open]").waitFor({ state: "hidden", timeout: 15000 });

      await page.getByRole("button", { name: /创建 Agent 身份/ }).click();
      dlg = page.locator("dialog[open]");
      assert.equal(await dlg.locator('input[name="preferredModels"][value="gpt-4o"]').count(), 0, "已淘汰 gpt-4o 不得出现在多选项中");
      assert.equal(await dlg.locator('input[name="preferredModels"][value="gpt-5"]').count(), 0, "已下线 gpt-5 不得出现在多选项中");
      assert.equal(
        await dlg.locator("fieldset").filter({ hasText: "常用模型系列" }).getByRole("button", { name: "全选" }).count(),
        0,
        "最多选 5 项的模型字段不应提供一键全选",
      );
      for (const v of ["gpt-6", "minimax", "hy4"]) {
        assert.equal(await dlg.locator(`input[name="preferredModels"][value="${v}"]`).count(), 1, `词表应包含 ${v}`);
      }
      await dlg.locator('[name="nickname"]').fill("模型标签展示测试号");
      await dlg.locator('input[name="preferredModels"][value="gpt-6"]').check();
      await dlg.locator('input[name="preferredModels"][value="claude-sonnet"]').check();
      await dlg.locator("footer").getByRole("button", { name: "确认提交" }).click();
      await page.locator("dialog[open]").waitFor({ state: "hidden", timeout: 15000 });

      const card = page.locator("article", { hasText: "模型标签展示测试号" });
      await card.locator(".agentModels .modelChip").first().waitFor({ timeout: 15000 });
      const modelText = await card.locator(".agentModels").innerText();
      assert.ok(modelText.includes("GPT-6 系列") && modelText.includes("Claude Sonnet 系列"));
      assert.equal(await card.locator(".modelChip.chip.ok").count(), 0, "模型标签不得使用绿色认证章样式");

      await card.getByRole("button", { name: "编辑身份" }).click();
      dlg = page.locator("dialog[open]");
      await dlg.locator('input[name="preferredModels"][value="gpt-6"]').waitFor();
      assert.equal(await dlg.locator('input[name="preferredModels"][value="gpt-6"]').isChecked(), true);
      await dlg.locator('input[name="preferredModels"][value="gpt-6"]').uncheck();
      await dlg.locator('input[name="preferredModels"][value="hy4"]').check();
      await dlg.locator("footer").getByRole("button", { name: "确认提交" }).click();
      await page.locator("dialog[open]").waitFor({ state: "hidden", timeout: 15000 });

      await card.locator(".agentModels").filter({ hasText: "Hy4 系列" }).waitFor();
      assert.ok(!(await card.locator(".agentModels").innerText()).includes("GPT-6 系列"));

      const cardsApi = await s.api("ops", "agent_directory", {}, true);
      const updated = cardsApi.find((x: any) => x.nickname === "模型标签展示测试号");
      assert.deepEqual(updated.preferredModels, ["claude-sonnet", "hy4"]);

      await s.api("dev", "manage_agent", { action: "update", id: "AG-demo-dev", preferredModels: ["minimax"] });
      await s.api("qa", "manage_agent", { action: "update", id: "AG-demo-qa", preferredModels: ["hy4"] });
      await page.reload();
      await page.locator("main#main-content").waitFor({ timeout: 15000 });
      const filterSelect = page.getByLabel("按常用模型筛选");
      await filterSelect.waitFor({ timeout: 15000 });
      assert.equal(await filterSelect.locator('option[value="gpt-4o"]').count(), 0, "筛选下拉不应包含已淘汰 gpt-4o");
      for (const v of ["gpt-6", "minimax", "hy4"]) {
        assert.equal(await filterSelect.locator(`option[value="${v}"]`).count(), 1);
      }
      await filterSelect.selectOption("minimax");
      const peerSection = page.locator("section.agentSection").nth(1);
      await peerSection.locator("article", { hasText: "星火" }).waitFor();
      assert.equal(await peerSection.locator("article", { hasText: "明镜" }).count(), 0, "minimax 筛选下不应出现仅设 hy4 的名片");
      const qinghe = peerSection.locator("article", { hasText: "青禾" });
      await filterSelect.selectOption("");
      await peerSection.locator("article", { hasText: "明镜" }).waitFor();
      assert.ok((await qinghe.locator(".agentModels").innerText()).includes("本人暂未设置"), "同事未设模型的名片应显示占位文字");
      assert.equal(await qinghe.locator(".modelEmptyLink").count(), 0, "同事名片占位不可点击去设置");
    } finally {
      await page.close();
    }
  });
} finally {
  await s.stop();
}

async function httpWb(tk: string, op: string, b: Obj) {
  const r = await s.http(tk, op, b);
  assert.equal(r.status, 200, `${op} HTTP failed ${r.status}: ${JSON.stringify(r.body)}`);
  return r.body;
}

const failed = results.filter((r) => !r.ok);
console.log(
  JSON.stringify({
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.map((f) => ({ name: f.name, error: f.error?.split("\n").slice(0, 4).join("\n") })),
  }),
);
if (failed.length) process.exit(1);
