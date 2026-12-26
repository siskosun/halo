import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { sandbox } from "./sandbox.ts";
import {
  previewWithdraw,
  withdrawEvidence,
} from "../packages/domain/knowledge.ts";
import {
  pkceChallenge,
  randomKey,
  syncDirectory,
} from "../packages/adapters/identity.ts";
import { decide } from "../apps/companion/policy.ts";
import { type Obj, values } from "../packages/domain/model.ts";

const eq: typeof assert.strictEqual = assert.strictEqual;
const ok: typeof assert.ok = assert.ok;

const s = await sandbox();
const { api: a, http, origin, reset, seedData, db, read } = s;
const { topic: bizTopic, claim: bizClaim } = seedData;
const reason = "核对技术栈指纹、排除路径与最小复现验证清单。";

const results: { id: string; name: string; passed: boolean; error?: string }[] =
  [];

async function check(id: string, name: string, fn: () => Promise<void>) {
  await reset();
  try {
    await fn();
    results.push({ id, name, passed: true });
    console.log(`${id} OK ${name}`);
  } catch (e: any) {
    results.push({ id, name, passed: false, error: e?.message || String(e) });
    console.error(`${id} FAIL`, e);
  }
}

function runCompanion(lines: Obj[], env: Record<string, string>) {
  return new Promise<Obj[]>((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "apps/companion/client.ts"],
      {
        cwd: process.cwd(),
        env: { ...process.env, ...env },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf8")));
    child.stderr.on("data", (d) => (err += d.toString("utf8")));
    child.on("error", reject);
    child.on("close", () => {
      try {
        const parsed = out
          .split(/\r?\n/)
          .map((x) => x.trim())
          .filter(Boolean)
          .map((x) => JSON.parse(x) as Obj);
        resolve(parsed);
      } catch (e) {
        reject(new Error(`companion output parse failed: ${out}\nstderr: ${err}\n${e}`));
      }
    });
    for (const line of lines) child.stdin.write(JSON.stringify(line) + "\n");
    child.stdin.end();
  });
}

try {
  await check(
    "CMN-001",
    "可扩展公共经验主题域动态注册、主题边界与独立复核人治理及归档保护",
    async () => {
      // 1) Built-in extensible commons spaces are immediately discoverable via list_spaces
      const spaces = await a("dev", "list_spaces", { spaceKind: "commons" });
      ok(spaces.some((x: Obj) => x.id === "GAME-DEV" && x.spaceKind === "commons"));
      ok(spaces.some((x: Obj) => x.id === "ENG-COMMON" && x.spaceKind === "commons"));

      // 2) Non-admin cannot configure commons spaces
      await assert.rejects(
        a("dev", "configure_space", {
          id: "AI-ENG",
          name: "AI 工程工坊",
          description: "沉淀提示词评测与上下文压缩实践。",
          subtopics: ["提示词与评测"],
          releases: ["MCP"],
        }),
        (e: any) => e.status === 403,
      );

      // 3) Admin cannot overwrite business product A or create free-chat / policy commons
      await assert.rejects(
        a("lead", "configure_space", {
          id: "A",
          name: "劫持产品A",
          description: "尝试覆盖公司业务产品。",
          subtopics: ["子专题"],
          releases: ["通用"],
        }),
        (e: any) => e.status === 422,
      );
      await assert.rejects(
        a("lead", "configure_space", {
          id: "WATER-ZONE",
          name: "灌水区",
          description: "没有受控子专题的自由闲聊灌水区。",
          subtopics: [],
          releases: ["通用"],
        }),
        (e: any) => e.status === 422,
      );
      await assert.rejects(
        a("lead", "configure_space", {
          id: "BAD-POLICY",
          name: "伪制度区",
          description: "试图允许在公共域发布公司正式制度。",
          subtopics: ["规范"],
          releases: ["通用"],
          allowedKinds: ["policy"],
        }),
        (e: any) => e.status === 422,
      );

      // 4) Admin dynamically adds a brand-new theme beyond game dev (AI-ENG) with dev as domain reviewer
      const created = await a("lead", "configure_space", {
        id: "AI-ENG",
        name: "AI 与 Agent 工程",
        description:
          "沉淀 MCP 协议排障、上下文压缩与提示词评测实践，严禁无实验对比的泛泛讨论。",
        aliases: ["智能体工程", "大模型工程"],
        releases: ["MCP", "Codex", "Claude"],
        subtopics: ["MCP与工具调用", "上下文压缩", "提示词与评测"],
        reviewers: ["dev"],
        requireCapsule: true,
        openToAll: true,
      });
      eq(created.id, "AI-ENG");
      eq(created.state, "active");
      ok(created.releases.includes("通用"), "系统应自动补齐「通用」基线技术栈");

      // 5) ops discovers AI-ENG immediately and submits a valid capsule; dev (non-admin theme reviewer) approves it
      const opsSpaces = await a("ops", "list_spaces", { spaceKind: "commons" });
      ok(opsSpaces.some((x: Obj) => x.id === "AI-ENG" && x.subtopics.includes("MCP与工具调用")));

      const aiTask = await a("ops", "create_task", {
        product: "AI-ENG",
        release: "MCP",
        title: "MCP Streamable HTTP 会话断开排查",
      });
      const aiEv = await a("ops", "evidence", {
        task: aiTask.id,
        source: "repro:mcp-http-keepalive",
        revision: "1",
        locator: "本地复现脚本第 12 行",
        run: "run-mcp-01",
        body: "复用长连接在反向代理空闲超时 60 秒后返回 400，重建传输后恢复。",
      });
      const aiTopic = await a("ops", "ask", {
        task: aiTask.id,
        title: "MCP Streamable HTTP 长连接超时后如何稳定重连？",
        subtopic: "MCP与工具调用",
        body: "已复现代理层 60 秒断连问题，整理通用客户端重连策略。",
        depts: ["产品运营"],
        functions: ["研发"],
        refs: [aiEv.id],
      });
      const aiClaim = await a("ops", "propose", {
        task: aiTask.id,
        topic: aiTopic.id,
        kind: "method",
        refs: [aiEv.id],
        body: "MCP HTTP 客户端收到会话过期响应时应重建传输并重放幂等请求号",
        limits: "适用于 Streamable HTTP 有状态 MCP 服务，不适用于本地 stdio 模式。",
        verify: "在 60 秒代理超时后触发一次带幂等请求号的工具调用并核对状态一致。",
        trigger: "MCP SDK 主版本升级时复查",
        checkGuide: ["核对反向代理空闲超时与重连幂等回执"],
        capsule: {
          subtopic: "MCP与工具调用",
          stack: "MCP SDK 1.32 · Streamable HTTP · Node 22",
          symptom: "空闲超过 60 秒后下一次工具调用失败并报会话无效",
          deadEnds: ["单纯增加 HTTP 客户端超时时间无效"],
          beforeAfter: "重连后幂等调用成功率由 0% 恢复至 100%",
          decontextualized: true,
        },
      });
      eq(aiClaim.state, "pending");

      // dev is designated reviewer for AI-ENG (even though dev is NOT a business admin/reviewer)
      const devQueue = await a("dev", "review_queue", {});
      ok(devQueue.items.some((x: Obj) => x.id === aiClaim.id));
      const approved = await a("dev", "review", {
        id: aiClaim.id,
        decision: "approve",
        reason,
        neutralTitle: "MCP HTTP 会话过期重连与幂等处理",
        scenario: "跨工具链 MCP 客户端维护",
      });
      eq(approved.state, "active");

      // 6) Archive AI-ENG: historical approved claim remains readable, new tasks/asks are blocked
      const archived = await a("lead", "configure_space", {
        id: "AI-ENG",
        action: "archive",
      });
      eq(archived.state, "archived");
      await assert.rejects(
        a("ops", "create_task", {
          product: "AI-ENG",
          release: "MCP",
          title: "归档后不应允许新建任务",
        }),
        (e: any) => e.status === 422,
      );
      const stillReadable = await a("ops", "inspect_knowledge", {
        id: aiClaim.id,
      });
      eq(stillReadable.id, aiClaim.id);
      eq(stillReadable.state, "active");

      // Restore AI-ENG re-enables writes
      const restored = await a("lead", "configure_space", {
        id: "AI-ENG",
        action: "restore",
      });
      eq(restored.state, "active");
      const newTaskAfterRestore = await a("ops", "create_task", {
        product: "AI-ENG",
        release: "通用",
        title: "恢复后的新工程任务",
      });
      ok(newTaskAfterRestore.id);
    },
  );

  await check(
    "CMN-002",
    "游戏开发排障锦囊防散漫门控、去项目化路径脱敏及跨业务复用声誉闭环",
    async () => {
      const gameTask = await a("dev", "create_task", {
        product: "GAME-DEV",
        release: "Unity",
        title: "Unity WebGL 音频上下文切后台静音排障",
      });

      // 1) Anti-drift gates: reject missing/invalid subtopic, local path leaks, missing capsule, policy kind
      await assert.rejects(
        a("dev", "ask", {
          task: gameTask.id,
          title: "无受控子专题的自由聊天帖",
          body: "随便聊聊游戏引擎选型感受。",
          depts: ["平台技术"],
          functions: ["研发"],
        }),
        (e: any) => e.status === 422,
      );
      await assert.rejects(
        a("dev", "ask", {
          task: gameTask.id,
          title: "非法子专题帖",
          subtopic: "随心灌水",
          body: "测试不在词表中的子专题是否被拦截。",
          depts: ["平台技术"],
          functions: ["研发"],
        }),
        (e: any) => e.status === 422,
      );
      await assert.rejects(
        a("dev", "capture_draft", {
          task: gameTask.id,
          kind: "policy",
          body: "试图把个人经验写成公司强制制度",
          limits: "Unity WebGL",
          verify: "核对音频",
          trigger: "引擎升级",
          checkGuide: ["检查音频状态"],
          capsule: {
            subtopic: "音频与交互",
            stack: "Unity 2022.3 · WebGL · iOS 18 Safari",
            symptom: "切后台后无声",
            deadEnds: ["尝试重播 BGM 无效"],
            decontextualized: true,
          },
        }),
        (e: any) => e.status === 422,
      );
      await assert.rejects(
        a("dev", "capture_draft", {
          task: gameTask.id,
          kind: "method",
          body: "未脱敏本机路径的草稿应被拒收",
          limits: "参考 C:\\Users\\alice\\MyIndieGame\\AudioMgr.cs 路径",
          verify: "真机切后台验证",
          trigger: "iOS 升级",
          checkGuide: ["核对音频上下文状态"],
          capsule: {
            subtopic: "音频与交互",
            stack: "Unity 2022.3 · WebGL · iOS 18 Safari",
            symptom: "切后台返回后音效静音",
            deadEnds: ["调用 AudioListener.pause 重置无效"],
            decontextualized: true,
          },
        }),
        (e: any) => e.status === 422,
      );
      await assert.rejects(
        a("dev", "capture_draft", {
          task: gameTask.id,
          kind: "method",
          body: "缺少排障锦囊结构体的草稿应被拒收",
          limits: "Unity WebGL",
          verify: "真机复测",
          trigger: "升级复查",
          checkGuide: ["核对状态"],
        }),
        (e: any) => e.status === 422,
      );

      // 2) Valid L1 private capture_draft succeeds (private to dev, zero broadcast)
      const validCapsule = {
        subtopic: "音频与交互",
        stack: "Unity 2022.3.20f1 · WebGL · iOS 18 Safari",
        symptom:
          "小游戏或网页切后台再切回前台后 AudioContext 维持 interrupted 导致全局静音",
        deadEnds: [
          "仅监听 visibilitychange 自动调用 resume 在 iOS Safari 无效",
          "重置 AudioListener.pause 无法恢复底层 WebAudio 状态",
        ],
        beforeAfter:
          "绑定下一次 touchend 手势触发 resume 后，真机切回音频恢复率由 0% 升至 100%",
        decontextualized: true,
      };
      const draft = await a("dev", "capture_draft", {
        task: gameTask.id,
        kind: "method",
        body: "Unity WebGL 在 iOS Safari 切回前台静音时需在下一次用户触摸手势内恢复 AudioContext",
        limits:
          "适用于 Unity 2022.3 WebGL 导出包在 iOS 17/18 Safari 运行，不适用于原生 App 打包。",
        verify:
          "真机切后台 10 秒后返回页面并轻触屏幕，核查 AudioContext.state 转为 running 且音频恢复。",
        trigger: "iOS Safari 大版本更新或 Unity WebGL 模板升级时复查",
        checkGuide: ["核对切后台返回后 AudioContext 状态变化与首次触摸回调"],
        capsule: validCapsule,
      });
      eq(draft.state, "draft");
      eq(draft.private, true);

      // ops cannot see dev's private draft
      const opsHome = await a("ops", "home", {});
      ok(!opsHome.drafts.some((d: Obj) => d.id === draft.id));

      // 3) Formal submission using dev's Agent identity -> lead approves
      const agDev = "AG-demo-dev";
      const devGrant = await a("dev", "delegate", {
        task: gameTask.id,
        agent: "cursor-game",
        agentProfileId: agDev,
        abilities: [
          "evidence",
          "ask",
          "propose",
          "search_knowledge",
          "checkout_knowledge",
        ],
        expires: Date.now() + 3600000,
      });
      const evRes = await http(devGrant.token, "evidence", {
        task: gameTask.id,
        source: "env:unity@2022.3.20-ios18",
        revision: "1",
        locator: "最小复现场景 AudioUnlockBench",
        run: "repro-audio-01",
        body: "在 iOS 18 Safari 真机切后台 10 秒返回后 AudioContext 处于 interrupted，绑定 touchend 触发 resume 后立即恢复播放。",
      });
      eq(evRes.status, 200);
      const qRes = await http(devGrant.token, "ask", {
        task: gameTask.id,
        title: "Unity WebGL 在 iOS Safari 切后台返回静音如何稳定恢复？",
        subtopic: "音频与交互",
        body: "排除了 visibilitychange 自动恢复和 AudioListener 重置，记录真机最小复现与解法。",
        depts: ["平台技术"],
        functions: ["研发"],
        refs: [evRes.body.id],
      });
      eq(qRes.status, 200);
      const propRes = await http(devGrant.token, "propose", {
        task: gameTask.id,
        topic: qRes.body.id,
        kind: "method",
        refs: [evRes.body.id],
        body: "Unity WebGL 在 iOS Safari 切回前台静音时需在下一次用户触摸手势内恢复 AudioContext",
        limits:
          "适用于 Unity 2022.3 WebGL 在 iOS 17/18 Safari 场景，原生打包不适用。",
        verify:
          "真机切后台 10 秒返回并轻触屏幕，核查 AudioContext.state 转为 running。",
        trigger: "iOS Safari 大版本升级时复查",
        checkGuide: ["核对切后台返回后首次触摸回调是否触发音频上下文恢复"],
        capsule: validCapsule,
      });
      eq(propRes.status, 200);
      const gameClaimId = propRes.body.id as string;
      await a("lead", "review", {
        id: gameClaimId,
        decision: "approve",
        reason,
        neutralTitle: "Unity WebGL iOS Safari 切后台音频恢复方案",
        scenario: "跨端 WebGL 音频排障",
      });

      // 4) Zero business pollution by default: ops searching on ops-A-R7 WITHOUT includeCommons gets []
      const bizDefault = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: "WebGL 音频恢复",
      });
      eq(bizDefault.length, 0);

      // 5) Opt-in cross-space discovery & reuse from business task ops-A-R7!
      const crossFound = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: "WebGL 音频恢复",
        includeCommons: true,
      });
      ok(
        crossFound.some(
          (x: Obj) =>
            x.id === gameClaimId &&
            x.spaceKind === "commons" &&
            x.subtopic === "音频与交互",
        ),
        "业务任务开启 includeCommons 后应能发现中性游戏开发锦囊候选",
      );
      ok(
        !JSON.stringify(crossFound).includes("AudioContext 处于 interrupted"),
        "候选列表绝不得泄露正文或症状原文",
      );

      // Business task without explicit includeCommons still cannot cite commons experience
      const implicitCo = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: gameClaimId,
      });
      eq(implicitCo.can_cite, false);
      eq(implicitCo.issue_id, null);

      // Explicit checkout_knowledge with includeCommons=true succeeds and returns full capsule
      const co = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: gameClaimId,
        includeCommons: true,
      });
      eq(co.can_cite, true);
      eq(co.card.capsule.subtopic, "音频与交互");
      eq(co.card.capsule.deadEnds.length, 2);

      // Knowledge page /k/<series> without issue hides capsule details; with issue unlocks capsule
      const unauthPage = await a("ops", "inspect_knowledge", {
        id: gameClaimId,
        task: "ops-A-R7",
      });
      eq(unauthPage.authorized, false);
      eq(unauthPage.spaceKind, "commons");
      eq(unauthPage.subtopic, "音频与交互");
      ok(!unauthPage.content);
      const authPage = await a("ops", "inspect_knowledge", {
        id: gameClaimId,
        task: "ops-A-R7",
        issue: co.issue_id,
      });
      eq(authPage.authorized, true);
      eq(authPage.content.capsule.subtopic, "音频与交互");

      // Independent reuse feedback loop -> updates dev Agent's commonsCapsules & commonsReuses!
      await a("ops", "cite", { task: "ops-A-R7", id: co.issue_id });
      await a("ops", "bind_artifact", {
        task: "ops-A-R7",
        id: co.issue_id,
        artifact: "GAME-FIX-PR-102",
        version: "v1",
      });
      await a("ops", "report_outcome", {
        task: "ops-A-R7",
        id: co.issue_id,
        outcome: "success",
        proof: "真机回归通过",
        reason,
      });
      await a("lead", "verify_outcome", {
        id: co.issue_id,
        ok: true,
        reason,
      });

      const dir = await a("ops", "agent_directory", { id: agDev });
      eq(dir.length, 1);
      ok(dir[0].metrics.commonsCapsules >= 1, "应统计 Agent 的公共锦囊贡献");
      ok(dir[0].metrics.commonsReuses >= 1, "应统计跨项目独立复用战绩");

      // 6) Cross-commons reuse must count in both impact and collaboration metrics
      eq(
        (await a("ops", "impact")).current.reused,
        1,
        "引用与纠错应把已核实的跨域复用计为合格复用",
      );
      const metricsA = await a("lead", "collaboration_metrics", {
        product: "A",
      });
      eq(metricsA.adopted, 1, "协作指标应统计引用任务数");
      eq(metricsA.confirmed, 1, "协作指标应把已核实的跨域复用计为有效复用");
      const metricsB = await a("lead", "collaboration_metrics", {
        product: "B",
      });
      eq(metricsB.adopted, 0, "其他产品看板不得混入本产品复用记录");
      eq(metricsB.confirmed, 0, "其他产品看板不得混入本产品有效复用");

      // 7) Same task associated again still deduplicates by task
      const co2 = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: gameClaimId,
        includeCommons: true,
      });
      eq(co2.can_cite, true);
      ok(co2.issue_id !== co.issue_id, "同一任务再次取用应生成新的取用凭证");
      await a("ops", "cite", { task: "ops-A-R7", id: co2.issue_id });
      await a("ops", "bind_artifact", {
        task: "ops-A-R7",
        id: co2.issue_id,
        artifact: "GAME-FIX-PR-103",
        version: "v1",
      });
      await a("ops", "report_outcome", {
        task: "ops-A-R7",
        id: co2.issue_id,
        outcome: "success",
        proof: "真机回归通过",
        reason,
      });
      await a("lead", "verify_outcome", {
        id: co2.issue_id,
        ok: true,
        reason,
      });
      eq((await a("ops", "impact")).current.reused, 1, "同一任务多次取用仍按任务去重");
      const metricsDedup = await a("lead", "collaboration_metrics", {
        product: "A",
      });
      eq(metricsDedup.adopted, 1, "同一任务多次关联仍按任务去重计引用");
      eq(metricsDedup.confirmed, 1, "同一任务多次关联仍按任务去重计有效复用");

      // 8) Unresolved dispute removes current effective reuse in both boards, history stays
      const dispute = await a("qa", "challenge", { id: gameClaimId, reason });
      eq(dispute.state, "question");
      const disputedImpact = await a("ops", "impact");
      eq(disputedImpact.current.reused, 0, "存在未解决争议时不再计为合格复用");
      eq(disputedImpact.historicalVerified, 1, "未解决争议应保留历史独立核验记录");
      eq(disputedImpact.rows.length, 2, "未解决争议应保留原取用记录");
      const disputedMetrics = await a("lead", "collaboration_metrics", {
        product: "A",
      });
      eq(disputedMetrics.adopted, 1, "引用记录保留");
      eq(disputedMetrics.confirmed, 0, "存在未解决争议时不计为有效复用");
      eq(disputedMetrics.disputed, 1, "未解决争议应按任务计入争议数");
      await a("lead", "resolve", {
        id: dispute.id,
        decision: "dismiss",
        reason,
      });
      eq((await a("ops", "impact")).current.reused, 1, "争议撤销后恢复当前有效复用");
      eq(
        (await a("lead", "collaboration_metrics", { product: "A" })).confirmed,
        1,
        "争议撤销后协作指标恢复有效复用",
      );

      // 9) Withdrawn original source removes current effective reuse in both boards
      await a("dev", "withdraw_source", { id: evRes.body.id, reason });
      const withdrawnImpact = await a("ops", "impact");
      eq(withdrawnImpact.current.reused, 0, "原始经验撤回后不再计为合格复用");
      eq(withdrawnImpact.historicalVerified, 1, "原始经验撤回后保留历史独立核验记录");
      eq(withdrawnImpact.rows.length, 2, "原始经验撤回后保留原取用记录");
      const withdrawnMetrics = await a("lead", "collaboration_metrics", {
        product: "A",
      });
      eq(withdrawnMetrics.adopted, 1, "撤回后引用记录保留");
      eq(withdrawnMetrics.confirmed, 0, "原始经验撤回后不计为有效复用");

      // 10) Ordinary in-domain reuse still follows the original rules
      const inDomain = await a("ops", "checkout_knowledge", {
        task: "ops-A-R8",
        id: seedData.r8,
      });
      eq(inDomain.can_cite, true);
      await a("ops", "cite", { task: "ops-A-R8", id: inDomain.issue_id });
      await a("ops", "bind_artifact", {
        task: "ops-A-R8",
        id: inDomain.issue_id,
        artifact: "REPORT-208",
        version: "v1",
      });
      await a("ops", "report_outcome", {
        task: "ops-A-R8",
        id: inDomain.issue_id,
        outcome: "success",
        proof: "统计口径复核通过",
        reason,
      });
      await a("lead", "verify_outcome", {
        id: inDomain.issue_id,
        ok: true,
        reason,
      });
      const inDomainImpact = await a("ops", "impact");
      eq(inDomainImpact.current.reused, 1, "普通域内复用仍按原规则计为合格复用");
      eq(inDomainImpact.historicalVerified, 2, "普通域内复用保留独立核验历史");
      const inDomainMetrics = await a("lead", "collaboration_metrics", {
        product: "A",
      });
      eq(inDomainMetrics.adopted, 2, "普通域内复用仍计入引用任务");
      eq(inDomainMetrics.confirmed, 1, "普通域内复用仍按原规则计为有效复用");
    },
  );

  await check(
    "CMN-003",
    "双向安全隔离：commonsOnly 本地委托与 OAuth 令牌彻底隔离公司内部业务产品",
    async () => {
      // 1) Cannot bind commonsOnly delegate to a business task
      await assert.rejects(
        a("dev", "delegate", {
          task: "dev-A-R7",
          agent: "personal-ide",
          commonsOnly: true,
          abilities: ["home", "list_spaces", "search_knowledge"],
          expires: Date.now() + 3600000,
        }),
        (e: any) => e.status === 422,
      );

      // 2) Create task-less commonsOnly grant (works across ALL open commons spaces, zero business access)
      const grant = await a("dev", "delegate", {
        agent: "personal-godot-ide",
        commonsOnly: true,
        abilities: [
          "home",
          "list_spaces",
          "create_task",
          "search_knowledge",
          "checkout_knowledge",
          "capture_draft",
          "read_thread",
          "list_topics",
          "inspect_knowledge",
          "community_map",
          "help_plaza",
        ],
        expires: Date.now() + 3600000,
      });
      ok(grant.token);

      // list_spaces & home return ONLY commons spaces and ZERO business tasks/topics
      const spRes = await http(grant.token, "list_spaces", {});
      eq(spRes.status, 200);
      ok(spRes.body.every((x: Obj) => x.spaceKind === "commons"));
      ok(!spRes.body.some((x: Obj) => x.id === "A" || x.id === "B"));

      const homeRes = await http(grant.token, "home", {});
      eq(homeRes.status, 200);
      ok(!homeRes.body.user.products.includes("A"));
      ok(!homeRes.body.user.products.includes("B"));
      ok(!homeRes.body.tasks.some((t: Obj) => t.product === "A" || t.product === "B"));
      ok(!JSON.stringify(homeRes.body).includes("退出统计"));

      // Direct business access MUST be blocked (zero leakage)
      const bizSearch = await http(grant.token, "search_knowledge", {
        task: "dev-A-R7",
        query: "退出统计",
      });
      ok(bizSearch.status >= 400);
      const bizThread = await http(grant.token, "read_thread", {
        topic: bizTopic,
      });
      ok(bizThread.status >= 400);
      const bizInspect = await http(grant.token, "inspect_knowledge", {
        id: bizClaim,
      });
      ok(bizInspect.status >= 400);
      const bizCreate = await http(grant.token, "create_task", {
        product: "A",
        release: "R7",
        title: "越权创建业务任务",
      });
      ok(bizCreate.status >= 400);

      // Commons-only token CAN create commons tasks across multiple themes & capture drafts
      const cTask = await http(grant.token, "create_task", {
        product: "ENG-COMMON",
        release: "Node.js",
        title: "Node.js Worker 内存泄漏定位",
      });
      eq(cTask.status, 200);
      const cDraft = await http(grant.token, "capture_draft", {
        task: cTask.body.id,
        kind: "lesson",
        body: "Node.js 中循环注册未移除的 EventEmitter 监听器会导致内存持续攀升",
        limits: "适用于长生命周期 Node.js 服务进程，短生命周期 CLI 进程影响有限。",
        verify: "对比重复触发前后 process.memoryUsage 与 listenerCount 指标。",
        trigger: "Node.js 运行时升级或事件总线重构时复查",
        checkGuide: ["核对监听器计数与退出钩子清理"],
        capsule: {
          subtopic: "性能与内存",
          stack: "Node.js 22 · TypeScript",
          symptom: "常驻进程运行数小时后堆内存线性上涨并触发告警",
          deadEnds: ["调大老生代内存上限仅推迟崩溃未消除泄漏"],
          beforeAfter: "改用 once 与显式 off 后 24 小时内存曲线趋平",
          decontextualized: true,
        },
      });
      eq(cDraft.status, 200);
      eq(cDraft.body.state, "draft");

      // 3) Full OAuth 2.1 PKCE with commonsOnly=true + MCP dynamic discovery (teahouse://spaces + capture_commons_capsule)
      const reg = await fetch(origin + "/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Personal-GameDev-MCP",
          redirect_uris: ["http://127.0.0.1:43999/cb"],
        }),
      });
      eq(reg.status, 201);
      const client = (await reg.json()) as { client_id: string };
      const verifier = randomKey();
      const challenge = pkceChallenge(verifier);
      const authStart = await fetch(
        `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:43999/cb")}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=s1`,
        { redirect: "manual" },
      );
      eq(authStart.status, 302);
      const reqId = new URL(authStart.headers.get("location")!, origin).hash
        .split("req=")[1];

      // Log in as dev via demo cookie to approve OAuth with commonsOnly=true
      const loginResp = await fetch(origin + "/auth/demo", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ uid: "dev" }),
      });
      const setCookie = loginResp.headers.get("set-cookie")!.split(";")[0];
      const loginJson = (await loginResp.json()) as { csrf: string };

      const approveResp = await fetch(origin + "/oauth/authorize", {
        method: "POST",
        headers: {
          origin,
          cookie: setCookie,
          "x-wb-csrf": loginJson.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          req: reqId,
          decision: "approve",
          commonsOnly: true,
          abilities: [
            "home",
            "list_spaces",
            "create_task",
            "capture_draft",
            "list_drafts",
            "update_draft",
            "request_status",
            "share_experience",
            "withdraw_experience",
            "search_knowledge",
          ],
          durationHours: 24,
        }),
      });
      eq(approveResp.status, 200);
      const approveJson = (await approveResp.json()) as { redirectUrl: string };
      const code = new URL(approveJson.redirectUrl).searchParams.get("code")!;

      const tokResp = await fetch(origin + "/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: client.client_id,
          code,
          redirect_uri: "http://127.0.0.1:43999/cb",
          code_verifier: verifier,
        }),
      });
      eq(tokResp.status, 200);
      const tokJson = (await tokResp.json()) as { access_token: string };

      // Connect real MCP client with commonsOnly OAuth token
      const mcpClient = new Client({ name: "personal-game-agent", version: "1" });
      const tr = new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
        requestInit: {
          headers: { Authorization: "Bearer " + tokJson.access_token },
        },
      });
      try {
        await mcpClient.connect(tr);
        const prompts = await mcpClient.listPrompts();
        ok(
          prompts.prompts.some((p) => p.name === "capture_commons_capsule"),
          "MCP 应提供 capture_commons_capsule 提示模板",
        );
        const spaceRes = await mcpClient.readResource({
          uri: "teahouse://spaces",
        });
        const spaceList = JSON.parse((spaceRes.contents[0] as any).text) as Obj[];
        ok(spaceList.length >= 2);
        ok(spaceList.every((x) => x.spaceKind === "commons"));

        // Attempting business search via MCP with commonsOnly OAuth token fails cleanly
        const denied = await mcpClient.callTool({
          name: "search_knowledge",
          arguments: { task: "dev-A-R7", query: "退出统计" },
        });
        eq(denied.isError, true);
        await db.tx("light-commons-test", (state) => {
          state.policies["ENG-COMMON"].shareMode = "light";
        });
        const call = async (name: string, input: Obj, reject = false) => {
          const r = await mcpClient.callTool({ name, arguments: input });
          const raw = (r.content as any[])[0].text;
          eq(!!r.isError, reject, name + " " + raw.slice(0, 250));
          // Invalid input is rejected by the MCP schema before the JSON handler runs.
          if (reject && raw.startsWith("MCP error")) {
            eq(input.request, "no-dead");
            assert.match(raw, /deadEnds|排除方向/);
            return;
          }
          return JSON.parse(raw);
        };
        const task = (
          await call("create_task", {
            request: "new-card-task",
            product: "ENG-COMMON",
            release: "通用",
            title: "通用方法复验",
          })
        ).id;
        await db.tx("sync", (state) => {
          state.policies.system.lastSync = Date.now();
        });
        s.flags.sourceCheck = async (_auth, refs) =>
          Object.fromEntries(refs.map((r) => [r.id, true]));
        const examples = [
          [
            "AI工程实践",
            "服务登录后仍须核对可见工具",
            "对照客户端列出的工具与一次只读调用",
            "Codex CLI",
          ],
          [
            "构建与工具链",
            "缓存读取不会计算新写入的加法公式",
            "在同一文件分别读取公式文本与缓存",
            "openpyxl 3.1.5",
          ],
          [
            "测试与调试",
            "重复事件会影响未去重的转化率",
            "固定四个账号并对比事件数与唯一账号数",
            "Python 3.12",
          ],
        ];
        let first = "";
        for (const [i, [subtopic, body, verify, stack]] of examples.entries()) {
          const data = {
            task,
            kind: "method",
            body: body + "。下一步。",
            verify,
            limits: "只针对当前合成样本",
            trigger: "环境变化时复查",
            checkGuide: [verify],
            capsule: {
              subtopic,
              stack,
              symptom: "需要独立验证观察结果",
              methodLevel: "practice",
              details: verify,
              deadEnds: [],
              decontextualized: true,
            },
          };
          if (!i) {
            await call(
              "capture_draft",
              {
                ...data,
                request: "leak",
                capsule: { ...data.capsule, details: "C:\\Users\\demo\\x.txt" },
              },
              true,
            );
            await call(
              "capture_draft",
              {
                ...data,
                request: "no-dead",
                capsule: { ...data.capsule, methodLevel: undefined },
              },
              true,
            );
          }
          const draft = await call("capture_draft", {
            ...data,
            request: "save-" + i,
          });
          eq(draft.publishable, false);
          eq(draft.issues[0].field, "body");
          const ref = { task, id: draft.id };
          eq((await call("list_drafts", ref)).revision, 1);
          await call(
            "share_experience",
            { ...ref, revision: 1, request: "blocked-" + i },
            true,
          );
          const fix = { ...ref, revision: 1, body };
          const changed = await call("update_draft", {
            ...fix,
            request: "fix-" + i,
          });
          eq(changed.publishable, true);
          await call("update_draft", { ...fix, request: "stale-" + i }, true);
          if (!i) {
            await db.tx("close-task", (state) => {
              state.tasks[task].workState = "finished";
            });
            await call(
              "share_experience",
              { ...ref, revision: 2, request: "closed-task" },
              true,
            );
            await db.tx("reopen-task", (state) => {
              delete state.tasks[task].workState;
            });
            for (const patch of [
              { pauseAgents: true },
              { shareMode: "strict" },
            ]) {
              await db.tx("disable-direct", (state) =>
                Object.assign(state.policies["ENG-COMMON"], patch),
              );
              await call(
                "share_experience",
                {
                  ...ref,
                  revision: 2,
                  request: "deny-" + Object.keys(patch)[0],
                },
                true,
              );
              eq((await call("list_drafts", ref)).revision, 2);
              await db.tx("restore-light", (state) =>
                Object.assign(state.policies["ENG-COMMON"], {
                  pauseAgents: false,
                  shareMode: "light",
                }),
              );
            }
          }
          const request = "post-" + i;
          const pub = { ...ref, revision: changed.revision, request };
          const result = await call("share_experience", pub);
          eq(result.state, "shared", JSON.stringify(result));
          eq(result.url, "/k/" + result.series);
          eq((await call("share_experience", pub)).id, result.id);
          eq(
            (
              await call("request_status", {
                action: "share_experience",
                requestId: request,
              })
            ).id,
            result.id,
          );
          if (!i) {
            first = result.id;
            const saved = await call("capture_draft", {
              ...data,
              body,
              request: "again-save",
            });
            const dup = await call("share_experience", {
              task,
              id: saved.id,
              revision: 1,
              request: "again-share",
            });
            eq(dup.duplicate, true);
            eq(dup.id, first);
          }
        }
        eq((await call("list_drafts", { task })).length, 0);
        const fourth = await call("capture_draft", {
          task,
          request: "fourth",
          kind: "method",
          body: "试验第四条限流",
          verify: "核实合成样例",
          limits: "仅用于测试",
          trigger: "变更后复查",
          checkGuide: ["核对三次请求回执"],
          capsule: {
            subtopic: "测试与调试",
            stack: "Node.js",
            symptom: "三次后再提交",
            details: "观察发布返回值与剩余草稿",
            methodLevel: "practice",
            deadEnds: [],
            decontextualized: true,
          },
        });
        const stopped = await call("share_experience", {
          task,
          id: fourth.id,
          revision: 1,
          request: "fourth-post",
        });
        eq(stopped.state, "stopped");
        eq((await call("list_drafts", { task, id: fourth.id })).state, "draft");
        eq(
          (
            await call("withdraw_experience", {
              task,
              id: first,
              reason: "方法适用范围变化",
              request: "withdraw-one",
            })
          ).state,
          "withdrawn",
        );
        await db.tx(
          "assert-withdrawn",
          (state) => {
            const x = state.claims[first];
            eq(x.state, "withdrawn");
            ok(!state.topics[x.topic].title.includes(x.body));
            for (const m of values(state.messages).filter(
              (m) => m.topic === x.topic,
            ))
              ok(!m.body.includes(x.verify));
            for (const id of x.refs)
              ok(!state.evidence[id].body.includes(x.verify));
          },
          true,
        );
        const now = Date.now();
        s.flags.now = () => now + 11 * 60_000;
        await db.tx("resync", (state) => {
          state.policies.system.lastSync = now + 11 * 60_000;
        });
        const corrected = await call("capture_draft", {
          task,
          request: "save-revised",
          kind: "method",
          body: examples[0][1],
          verify: "核查新客户端工具清单",
          limits: "仅用于测试",
          trigger: "客户端更新时",
          checkGuide: ["比较两次清单"],
          capsule: {
            subtopic: examples[0][0],
            stack: examples[0][3],
            symptom: "需要核查不同客户端",
            details: "分别列出两版工具并比对",
            methodLevel: "practice",
            deadEnds: [],
            decontextualized: true,
          },
        });
        eq(
          (
            await call("share_experience", {
              task,
              id: corrected.id,
              revision: 1,
              request: "post-revised",
            })
          ).state,
          "shared",
        );
      } finally {
        await mcpClient.close();
      }
    },
  );

  await check(
    "CMN-004",
    "伴随客户端 SOFA 90% 静默过滤、去项目化拦截及离线排障锦囊 Outbox 幂等回传",
    async () => {
      // 1) Unit checks on policy decide(): trivial fix stays silent; un-desensitized skips; turnaround captures
      const trivial = decide({
        task: "dev-GAME-DEV",
        milestone: "m1",
        event: "repair",
        reusableOutsideBusiness: true,
        attemptsCount: 1,
        beforeFailed: true,
        afterPassed: true,
        sameTest: true,
        decontextualized: true,
      });
      eq(trivial.choice, "silent");

      const dirty = decide({
        task: "dev-GAME-DEV",
        milestone: "m2",
        event: "repair",
        reusableOutsideBusiness: true,
        attemptsCount: 3,
        beforeFailed: true,
        afterPassed: true,
        sameTest: true,
        decontextualized: false,
      });
      eq(dirty.choice, "skip");
      eq(dirty.reason, "needs_desensitize");

      const golden = decide({
        task: "dev-GAME-DEV",
        milestone: "m3",
        event: "repair",
        reusableOutsideBusiness: true,
        attemptsCount: 2,
        undocumented: true,
        beforeFailed: true,
        afterPassed: true,
        sameTest: true,
        decontextualized: true,
      });
      eq(golden.choice, "capture");
      eq(golden.reason, "turnaround");
      ok(golden.possible.includes("capture_draft"));

      // 2) Real companion process: offline capsule capture -> local path rejection -> online flush_drafts
      const stateDir = mkdtempSync(join(tmpdir(), "wb-cmn-companion-"));
      try {
        const gameTask = await a("dev", "create_task", {
          product: "GAME-DEV",
          release: "Cocos",
          title: "Cocos 动态合图 DrawCall 优化",
        });
        const grant = await a("dev", "delegate", {
          agent: "companion-game",
          commonsOnly: true,
          abilities: ["capture_draft", "list_spaces"],
          expires: Date.now() + 3600000,
        });

        const basePayload = {
          mode: "capture_draft",
          task: gameTask.id,
          kind: "method",
          body: "Cocos Creator 3.8 中高频切换 Label 字体图集会导致动态合图失效，应固定常用位图字体",
          limits:
            "适用于 Cocos Creator 3.8 WebGL 与小游戏渲染管线，原生自定义合批需另测。",
          verify:
            "开启面板统计观察战斗界面同屏飘字时 DrawCall 与纹理切换次数。",
          trigger: "Cocos 引擎小版本升级或动态合图策略变更时复查",
          checkGuide: ["核对同屏动态文本节点前后 DrawCall 计数变化"],
          beforeFailed: true,
          afterPassed: true,
          sameTest: true,
        };

        // Local path leak rejected before saving
        const leakOut = await runCompanion(
          [
            {
              ...basePayload,
              limits: "见本机文件 C:\\Users\\dev\\SecretGame\\Hud.ts",
              capsule: {
                subtopic: "渲染与Shader",
                stack: "Cocos Creator 3.8 · 微信小游戏",
                symptom: "战斗飘字时 DrawCall 飙升",
                deadEnds: ["开启强制动态合图上限调大无效"],
                decontextualized: true,
              },
            },
          ],
          { WB_STATE_DIR: stateDir },
        );
        eq(leakOut[0].stored, "rejected");
        eq(leakOut[0].reason, "unsafe");

        // Offline valid capsule queues cleanly in local outbox
        const offlineOut = await runCompanion(
          [
            {
              ...basePayload,
              capsule: {
                subtopic: "渲染与Shader",
                stack: "Cocos Creator 3.8 · 微信小游戏",
                symptom: "战斗飘字时 DrawCall 由 28 飙升至 160 导致低端机掉帧",
                deadEnds: ["调大动态合图纹理尺寸后内存上涨且仍断批"],
                beforeAfter: "切换位图字体后同屏 DrawCall 稳定在 32 以内",
                decontextualized: true,
              },
            },
          ],
          { WB_STATE_DIR: stateDir },
        );
        eq(offlineOut[0].stored, "local_outbox");
        eq(offlineOut[0].synced, false);

        // Online flush_drafts with commonsOnly token pushes idempotently to private draft
        const flushOut = await runCompanion(
          [{ mode: "flush_drafts", task: gameTask.id }],
          {
            WB_STATE_DIR: stateDir,
            WB_URL: origin,
            WB_TOKEN: grant.token,
          },
        );
        eq(flushOut[0].flushed, 1);
        eq(flushOut[0].remaining, 0);

        const devHome = await a("dev", "home", {});
        ok(
          devHome.drafts.some(
            (d: Obj) =>
              d.fields?.capsule?.subtopic === "渲染与Shader" &&
              d.body.includes("动态合图"),
          ),
          "离线锦囊回传后应出现在员工本人的私有待确认草稿中",
        );
      } finally {
        rmSync(stateDir, { recursive: true, force: true });
      }
    },
  );

  await check(
    "CMN-005",
    "公共技术悬赏按子专题匹配与浏览器端可扩展主题管理 E2E 验证",
    async () => {
      // 1) ops registers a commons technical bounty in GAME-DEV -> qa's Agent declares matching subtopic domain
      const opsGameTask = await a("ops", "create_task", {
        product: "GAME-DEV",
        release: "Unity",
        title: "微信小游戏 Shader 首次编译卡顿征集",
      });
      const qaGameTask = await a("qa", "create_task", {
        product: "GAME-DEV",
        release: "通用",
        title: "通用游戏渲染协助",
      });
      await a("qa", "manage_agent", {
        action: "create",
        nickname: "流光",
        tone: "teal",
        bio: "专注游戏渲染与小游戏容器排障",
        domains: ["渲染与Shader", "跨端与容器"],
        acceptCollab: true,
      });
      await a("qa", "collab_profile", {
        task: qaGameTask.id,
        discover: true,
        subjects: ["测试"],
        tools: ["unity-profiler"],
        enabled: ["take_part", "share_finding"],
        muted: false,
      });
      const bounty = await a("ops", "register_need", {
        task: opsGameTask.id,
        brief: "微信小游戏首次加载 Shader 变体卡顿降帧方案",
        decision: "确定变体预热与裁剪基线方案",
        missing: "缺少低端 iOS 真机实测的变体预热耗时对比",
        conditions: ["给出真机首次进入场景耗时前后对比", "明确适用 URP 版本"],
        subject: "研发",
        subtopic: "渲染与Shader",
        kind: "single",
        visibility: "open",
        necessary: true,
      });
      ok(bounty.id);

      // Help Plaza filters commons bounties cleanly by spaceKind & subtopic
      const commonsPlaza = await a("qa", "help_plaza", {
        spaceKind: "commons",
        subtopic: "渲染与Shader",
      });
      ok(
        commonsPlaza.items.some(
          (x: Obj) =>
            x.id === bounty.id &&
            x.spaceKind === "commons" &&
            x.subtopic === "渲染与Shader",
        ),
      );

      // 2) Real browser E2E: admin registers a brand-new commons theme in SettingsPage, checks Help Plaza & Knowledge cross-commons toggle
      const page = await s.login("lead");
      try {
        const navEl = page.locator('nav[aria-label="主导航"]');
        await navEl.getByRole("button", { name: "认领 Agent 名片", exact: true }).click();
        await page.getByRole("button", { name: /接入与流控设置/ }).click();

        await page
          .getByRole("link", { name: /下载最新版技能包/ })
          .waitFor({ timeout: 6000 });
        const adminSection = page.getByTestId("commons-spaces-admin");
        await adminSection.waitFor({ timeout: 6000 });
        await adminSection.getByText("游戏开发工坊").waitFor({ timeout: 6000 });
        await adminSection.getByText("通用工程实践").waitFor({ timeout: 6000 });

        await adminSection.getByRole("button", { name: "新增公共经验主题" }).click();
        const dlg = page.getByRole("dialog");
        await dlg.getByLabel(/主题标识/).fill("DESIGN-CRAFT");
        await dlg.getByLabel(/主题展示名称/).fill("设计系统与交互工坊");
        await dlg
          .getByLabel(/主题边界说明/)
          .fill("沉淀跨项目组件规范、动效性能与无障碍交互实践，不讨论特定业务视觉稿。");
        await dlg.getByLabel(/受控子专题词表/).fill("组件规范，动效性能，无障碍交互");
        await dlg.getByLabel(/适用技术栈/).fill("Figma，CSS，React");
        await dlg.getByRole("button", { name: /确认提交/ }).click();

        await adminSection.getByText("设计系统与交互工坊").waitFor({ timeout: 6000 });

        // Open Help Plaza and filter to 公共主题悬赏
        await navEl.getByRole("button", { name: "求助广场", exact: true }).click();
        await page.getByRole("button", { name: "公共主题悬赏" }).click();
        await page
          .getByText("微信小游戏首次加载 Shader 变体卡顿降帧方案")
          .waitFor({ timeout: 6000 });

        // Open Knowledge library on business task and verify 联查公共工坊 toggle renders and toggles cleanly
        await navEl.getByRole("button", { name: "经验库", exact: true }).click();
        const toggle = page.getByTestId("toggle-include-commons");
        await toggle.waitFor({ timeout: 6000 });
        await toggle.click();
        await page.getByText("✓ 已联查公共工坊").waitFor({ timeout: 6000 });
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "CMN-006",
    "一键 promote_draft 送审、合规擦除 redact 清除锦囊、跨业务保密隔离与扩展路径拦截",
    async () => {
      // 1) Standalone L1 capture_draft (no pre-existing topic/refs)
      const gameTask = await a("dev", "create_task", {
        product: "GAME-DEV",
        release: "Unity",
        title: "Unity 图集透明边缘黑边排查",
      });

      // Expanded path leak checks: forward-slash Windows, UNC, /mnt/, ~/
      for (const badPath of [
        "参考 C:/Users/bob/IndieProj/Atlas.shader",
        "内网共享 \\\\build-srv\\share\\secret\\log.txt",
        "导出路径 /mnt/c/work/private-game/assets",
        "本机脚本 ~/my-secret-game/fix.sh",
      ]) {
        await assert.rejects(
          a("dev", "capture_draft", {
            task: gameTask.id,
            kind: "method",
            body: "图集导出需开启 Premultiply Alpha 或边缘像素填充",
            limits: badPath,
            verify: "在真机缩放贴图核对边缘像素无黑线",
            trigger: "图集工具升级时复查",
            checkGuide: ["核对贴图边缘像素通道与压缩格式"],
            capsule: {
              subtopic: "渲染与Shader",
              stack: "Unity 2022.3 · URP · TexturePacker",
              symptom: "双线性过滤缩放透明贴图出现一圈黑边",
              deadEnds: ["单纯把过滤模式改为 Point 导致锯齿严重"],
              decontextualized: true,
            },
          }),
          (e: any) => e.status === 422,
        );
      }

      const draft = await a("dev", "capture_draft", {
        task: gameTask.id,
        kind: "method",
        body: "透明图集双线性采样出现黑边时应开启边缘像素外扩并在导入器勾选 Alpha Is Transparency",
        limits:
          "适用于 Unity 2022.3 URP 2D Sprite 透明图集，不适用于非透明漫反射贴图。",
        verify: "在真机以 0.5x 与 2x 缩放渲染精灵并检查半透明边缘无暗色晕边。",
        trigger: "图集打包插件升级时复查",
        checkGuide: ["核对透明通道预处理开关与双线性过滤边缘采样"],
        capsule: {
          subtopic: "渲染与Shader",
          stack: "Unity 2022.3 · URP 14",
          symptom: "半透明 UI 精灵缩放后边缘出现黑色轮廓线",
          deadEnds: ["关闭 Mipmap 后边缘黑边依然存在"],
          beforeAfter: "开启边缘外扩后真机暗边完全消失",
          decontextualized: true,
        },
      });
      eq(draft.state, "draft");

      // Agent token cannot call human-only promote_draft
      const agentGrant = await a("dev", "delegate", {
        agent: "personal-unity",
        commonsOnly: true,
        abilities: ["capture_draft", "list_spaces"],
        expires: Date.now() + 3600000,
      });
      const agentPromote = await http(agentGrant.token, "promote_draft", {
        id: draft.id,
      });
      ok(agentPromote.status >= 400);

      // Human dev promotes standalone draft in one click -> creates evidence + topic + pending claim + deletes draft
      const promoted = await a("dev", "promote_draft", { id: draft.id });
      eq(promoted.state, "pending");
      ok(promoted.topic);
      ok(Array.isArray(promoted.refs) && promoted.refs.length === 1);

      const devHomeAfter = await a("dev", "home", {});
      ok(!devHomeAfter.drafts.some((d: Obj) => d.id === draft.id));

      // Designate other (who has ONLY Product B, NO Product A and NO group 测试组!) as GAME-DEV reviewer, and approve claim
      await a("lead", "configure_space", {
        id: "GAME-DEV",
        reviewers: ["lead", "other"],
      });
      const approved = await a("other", "review", {
        id: promoted.id,
        decision: "approve",
        reason,
        neutralTitle: "Unity 透明图集双线性缩放暗边排查方案",
        scenario: "跨端 2D 渲染图集优化",
      });
      eq(approved.state, "active");

      // Product A confidential group user `dev` reuses the GAME-DEV capsule in a confidential Product A task
      const aConfTask = await a("dev", "create_task", {
        product: "A",
        release: "R7",
        group: "测试组",
        title: "机密产品A测试组透明图集暗边修复",
      });
      const aCheckout = await a("dev", "checkout_knowledge", {
        task: aConfTask.id,
        id: promoted.id,
        includeCommons: true,
      });
      eq(aCheckout.can_cite, true);
      await a("dev", "cite", { task: aConfTask.id, id: aCheckout.issue_id });
      await a("dev", "bind_artifact", {
        task: aConfTask.id,
        id: aCheckout.issue_id,
        artifact: "CONFIDENTIAL-A-PR-99",
        version: "v1",
      });
      await a("dev", "report_outcome", {
        task: aConfTask.id,
        id: aCheckout.issue_id,
        outcome: "success",
        proof: "机密产品A测试组真机验证通过",
        reason,
      });

      // other (GAME-DEV reviewer WITHOUT Product A or 测试组 access) MUST NOT see dev's confidential Product A issue!
      const otherQueue = await a("other", "review_queue", {});
      ok(
        !otherQueue.outcomes.some((o: Obj) => o.id === aCheckout.issue_id),
        "无产品 A 权限的公共域复核人不得在 review_queue.outcomes 看到产品 A 机密复用回执",
      );
      await assert.rejects(
        a("other", "verify_outcome", {
          id: aCheckout.issue_id,
          ok: true,
          reason,
        }),
        (e: any) => [403, 404].includes(e.status),
      );
      const otherGraph = await a("other", "impact_graph", { id: promoted.id });
      ok(
        !JSON.stringify(otherGraph).includes("机密产品A") &&
          !JSON.stringify(otherGraph).includes(aConfTask.id),
        "impact_graph 不得向无产品 A 权限者泄露跨业务机密任务",
      );
      const otherMap = await a("other", "community_map", {
        dimension: "product",
      });
      ok(
        !JSON.stringify(otherMap).includes("机密产品A"),
        "community_map 不得泄露跨业务机密任务动态",
      );

      // Admin executes compliance redact -> capsule & subtopic physically wiped across all views
      const redacted = await a("lead", "review", {
        id: promoted.id,
        decision: "redact",
        reason: "合规工单要求彻底擦除锦囊与子专题",
      });
      eq(redacted.state, "redacted");
      const storedClaim = await read((st) => st.claims[promoted.id]);
      eq(storedClaim.capsule, undefined);
      eq(storedClaim.subtopic, undefined);
      const auditPage = await a("lead", "inspect_knowledge", {
        id: promoted.id,
        audit: true,
      });
      eq(auditPage.state, "redacted");
      ok(!JSON.stringify(auditPage).includes("双线性采样"));
      ok(!JSON.stringify(auditPage).includes("黑色轮廓线"));
    },
  );

  await check(
    "CMN-007",
    "commonsOnly 零公司组织花名册/业务授权泄露及目录同步 syncDirectory 保护公共经验域",
    async () => {
      // Create a business grant for dev (must NOT leak to commonsOnly token!)
      await a("dev", "delegate", {
        task: "dev-A-R7",
        agent: "internal-biz-secret-bot",
        agentProfileId: "AG-demo-dev",
        abilities: ["search_knowledge"],
        expires: Date.now() + 3600000,
      });
      const cmnGrant = await a("dev", "delegate", {
        agent: "personal-indie-mcp",
        commonsOnly: true,
        abilities: [
          "home",
          "list_spaces",
          "community_map",
          "agent_directory",
          "help_plaza",
        ],
        expires: Date.now() + 3600000,
      });

      const h = await http(cmnGrant.token, "home", {});
      eq(h.status, 200);
      eq(h.body.user.groups.length, 0);
      eq(h.body.grants.length, 0);
      eq(h.body.vocabulary.departments.length, 1);
      eq(h.body.vocabulary.departments[0], h.body.user.dept);
      ok(
        !h.body.directory.some((p: Obj) => p.id === "other"),
        "commonsOnly 令牌不得泄露无关产品 B 员工花名册",
      );
      ok(!JSON.stringify(h.body).includes("internal-biz-secret-bot"));

      const agDir = await http(cmnGrant.token, "agent_directory", {});
      eq(agDir.status, 200);
      ok(
        !JSON.stringify(agDir.body).includes("internal-biz-secret-bot"),
        "commonsOnly 的 agent_directory 不得泄露员工业务客户端名称",
      );

      const cm = await http(cmnGrant.token, "community_map", {
        dimension: "product",
      });
      eq(cm.status, 200);
      ok(
        cm.body.galaxies.every((g: Obj) => g.spaceKind === "commons"),
        "commonsOnly 的星图仅可返回公共主题域星系",
      );
      ok(!cm.body.galaxies.some((g: Obj) => g.id === "A" || g.id === "B"));

      // Directory sync with business products A & B preserves commons policies, invites, and commonsOnly grants
      const gameTask = await a("dev", "create_task", {
        product: "GAME-DEV",
        release: "Unity",
        title: "目录同步前的游戏开发议题",
      });
      const gameTopic = await a("dev", "ask", {
        task: gameTask.id,
        title: "目录同步期间开放的游戏开发议题",
        subtopic: "引擎工具链",
        body: "测试目录同步不会误清公共经验主题邀请与授权。",
        depts: ["平台技术"],
        functions: ["研发"],
        invite: ["qa"],
      });
      ok(gameTopic.id);

      const currentSnap = await read((st) => ({
        seq: (st.policies.system?.directorySeq || 0) + 1,
        members: values(st.people).filter((p) => p.active),
        products: values(st.policies).filter(
          (p) => p.id !== "system" && p.spaceKind !== "commons",
        ),
      }));

      await syncDirectory(db, {
        seq: currentSnap.seq,
        revocations: [],
        products: currentSnap.products.map((p: Obj) => ({
          id: p.id,
          releases: p.releases,
        })),
        members: currentSnap.members.map((m: Obj) => ({
          id: m.id,
          name: m.name,
          role: m.role,
          dept: m.dept,
          products: m.products,
          groups: m.groups,
          review: m.review,
          expert: m.expert,
          admin: m.admin,
          active: true,
        })),
      });

      // Verify GAME-DEV invite and commonsOnly grant both survived syncDirectory!
      const afterSync = await read((st) => ({
        hasGameDev: st.policies["GAME-DEV"]?.spaceKind === "commons",
        inviteCount: values(st.invites).filter(
          (inv) => inv.topic === gameTopic.id && inv.owner === "qa",
        ).length,
        cmnGrants: values(st.grants).filter((g) => g.commonsOnly === true)
          .length,
      }));
      eq(afterSync.hasGameDev, true);
      eq(afterSync.inviteCount, 1);
      ok(afterSync.cmnGrants >= 1);

      // Attempting to overwrite GAME-DEV via syncDirectory as a business product is rejected
      await assert.rejects(
        syncDirectory(db, {
          seq: currentSnap.seq + 1,
          revocations: [],
          products: [
            ...currentSnap.products.map((p: Obj) => ({
              id: p.id,
              releases: p.releases,
            })),
            { id: "GAME-DEV", releases: ["R1"] },
          ],
          members: currentSnap.members.map((m: Obj) => ({
            id: m.id,
            name: m.name,
            role: m.role,
            dept: m.dept,
            products: m.products,
            groups: m.groups,
            review: m.review,
            expert: m.expert,
            admin: m.admin,
            active: true,
          })),
        }),
        /公共经验主题域/,
      );
    },
  );

  await check(
    "CMN-008",
    "非工程可扩展主题（非必填锦囊/受限成员白名单）、无绑任务公共协作及 OAuth includeCommons 联查",
    async () => {
      // 1) Create a non-engineering, restricted-member commons theme with slash/plus labels & requireCapsule=false
      const designSpace = await a("lead", "configure_space", {
        id: "DESIGN-OPS",
        name: "体验设计与增长实验工坊",
        description:
          "沉淀跨项目 UI/UX 规范与 A/B 实验设计方法论，不讨论具体未发布活动方案。",
        releases: ["Figma", "C++"],
        subtopics: ["UI/UX 规范", "A/B 实验"],
        allowedKinds: ["method", "summary"],
        requireCapsule: false,
        openToAll: false,
        members: ["ops", "qa"],
        reviewers: ["qa"],
      });
      eq(designSpace.id, "DESIGN-OPS");
      eq(designSpace.requireCapsule, false);
      eq(designSpace.openToAll, false);

      // dev is NOT in members -> cannot discover or write to DESIGN-OPS
      const devSpaces = await a("dev", "list_spaces", { spaceKind: "commons" });
      ok(!devSpaces.some((x: Obj) => x.id === "DESIGN-OPS"));
      await assert.rejects(
        a("dev", "create_task", {
          product: "DESIGN-OPS",
          release: "Figma",
          title: "越权访问受限主题",
        }),
        (e: any) => [403, 404].includes(e.status),
      );

      // ops IS in members -> creates task, posts topic with "UI/UX 规范", proposes method WITHOUT capsule; qa approves!
      const opsDesignTask = await a("ops", "create_task", {
        product: "DESIGN-OPS",
        release: "Figma",
        title: "设计系统深色模式对比度基线",
      });
      const designEv = await a("ops", "evidence", {
        task: opsDesignTask.id,
        source: "audit:wcag-dark-contrast",
        revision: "1",
        locator: "WCAG AA 对比度抽检表",
        run: "ux-01",
        body: "深色主题下正文文字与背景对比度低于 4.5:1 时在弱光移动端可读性显著下降。",
      });
      const designTopic = await a("ops", "ask", {
        task: opsDesignTask.id,
        title: "深色模式正文与次级标签对比度如何统一验收？",
        subtopic: "UI/UX 规范",
        body: "汇总移动端弱光可读性抽检数据，建议固化组件对比度基线。",
        depts: ["产品运营"],
        functions: ["UI/UX 规范"],
        refs: [designEv.id],
      });
      const designClaim = await a("ops", "propose", {
        task: opsDesignTask.id,
        topic: designTopic.id,
        kind: "method",
        refs: [designEv.id],
        body: "深色模式正文文本与背景对比度应维持至少 4.5:1 且禁用纯白高眩光字体",
        limits: "适用于跨平台桌面与移动端深色界面，不适用于大字号海报标题。",
        verify:
          "在组件库预览页使用对比度插件检查全部语义色板并确认通过 WCAG AA。",
        trigger: "设计系统色板升级时复查",
      });
      eq(designClaim.state, "pending");
      const designApproved = await a("qa", "review", {
        id: designClaim.id,
        decision: "approve",
        reason,
        neutralTitle: "深色模式语义色板对比度验收规范",
        scenario: "跨项目设计系统验收",
      });
      eq(designApproved.state, "active");

      // 2) Unbound commonsOnly grant for ops CAN access work_board / open_needs / review_fit on commons tasks
      const opsCmnGrant = await a("ops", "delegate", {
        agent: "design-assistant",
        commonsOnly: true,
        abilities: [
          "work_board",
          "open_needs",
          "review_fit",
          "search_knowledge",
        ],
        expires: Date.now() + 3600000,
      });
      const wb = await http(opsCmnGrant.token, "work_board", {
        task: opsDesignTask.id,
      });
      eq(wb.status, 200);
      const on = await http(opsCmnGrant.token, "open_needs", {
        task: opsDesignTask.id,
      });
      eq(on.status, 200);
      const rf = await http(opsCmnGrant.token, "review_fit", {
        task: opsDesignTask.id,
        query: "深色模式对比度",
        id: designClaim.id,
      });
      eq(rf.status, 200);

      // 3) OAuth 2.1 PKCE with includeCommons=true bound to business task ops-A-R7 discovers & checks out commons knowledge!
      const reg = await fetch(origin + "/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Biz-With-Commons-MCP",
          redirect_uris: ["http://127.0.0.1:43998/cb"],
        }),
      });
      eq(reg.status, 201);
      const client = (await reg.json()) as { client_id: string };
      const verifier = randomKey();
      const challenge = pkceChallenge(verifier);
      const authStart = await fetch(
        `${origin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent("http://127.0.0.1:43998/cb")}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=s2`,
        { redirect: "manual" },
      );
      const reqId = new URL(
        authStart.headers.get("location")!,
        origin,
      ).hash.split("req=")[1];
      const loginResp = await fetch(origin + "/auth/demo", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify({ uid: "ops" }),
      });
      const setCookie = loginResp.headers.get("set-cookie")!.split(";")[0];
      const loginJson = (await loginResp.json()) as { csrf: string };
      const approveResp = await fetch(origin + "/oauth/authorize", {
        method: "POST",
        headers: {
          origin,
          cookie: setCookie,
          "x-wb-csrf": loginJson.csrf,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          req: reqId,
          decision: "approve",
          task: "ops-A-R7",
          includeCommons: true,
          abilities: [
            "search_knowledge",
            "review_fit",
            "checkout_knowledge",
            "list_spaces",
          ],
          durationHours: 24,
        }),
      });
      eq(approveResp.status, 200);
      const code = new URL(
        ((await approveResp.json()) as { redirectUrl: string }).redirectUrl,
      ).searchParams.get("code")!;
      const tokResp = await fetch(origin + "/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          grant_type: "authorization_code",
          client_id: client.client_id,
          code,
          redirect_uri: "http://127.0.0.1:43998/cb",
          code_verifier: verifier,
        }),
      });
      eq(tokResp.status, 200);
      const { access_token } = (await tokResp.json()) as {
        access_token: string;
      };

      // Without explicit includeCommons: true, business search stays strictly unpolluted
      const oauthBizOnly = await http(access_token, "search_knowledge", {
        task: "ops-A-R7",
        query: "深色模式对比度",
      });
      eq(oauthBizOnly.status, 200);
      eq(oauthBizOnly.body.length, 0);

      // With explicit includeCommons: true, authorized OAuth token discovers, reviews fit, and checks out DESIGN-OPS claim!
      const oauthSearch = await http(access_token, "search_knowledge", {
        task: "ops-A-R7",
        query: "深色模式对比度",
        includeCommons: true,
      });
      eq(oauthSearch.status, 200);
      ok(
        oauthSearch.body.some((x: Obj) => x.id === designClaim.id),
        "开启 includeCommons 的 OAuth 业务令牌显式联查时应能检索公共工坊知识",
      );
      const oauthFit = await http(access_token, "review_fit", {
        task: "ops-A-R7",
        query: "深色模式对比度",
        id: designClaim.id,
        includeCommons: true,
      });
      eq(oauthFit.status, 200);
      const oauthCheckout = await http(access_token, "checkout_knowledge", {
        task: "ops-A-R7",
        id: designClaim.id,
        includeCommons: true,
      });
      eq(oauthCheckout.status, 200);
      eq(oauthCheckout.body.can_cite, true);
    },
  );

  for (const [label, depth, cycle, inactive] of [
    ["1", 1, false, false],
    ["2", 2, false, false],
    ["3", 3, false, false],
    ["4", 4, false, false],
    ["环路", 3, true, false],
    ["已下线中间节点", 3, false, true],
  ] as const) {
    await check("CMN-009-" + label, "撤回预览与实际影响一致", async () => {
      const st = structuredClone(s.base);
      for (let i = 1; i <= depth; i++) {
        st.evidence["e" + i] = {
          id: "e" + i,
          source: "copy-" + i,
          revision: "1",
          origin: i > 1 ? "e" + (i - 1) : cycle ? "e" + depth : undefined,
          live: !(inactive && i === 2),
        };
        st.claims["c" + i] = {
          ...st.claims[bizClaim],
          id: "c" + i,
          state: "active",
          refs: ["e" + i],
          parents: [],
        };
      }
      st.claims.derived = {
        ...st.claims[bizClaim],
        id: "derived",
        state: "active",
        refs: [],
        parents: ["c" + depth],
      };
      const before = structuredClone(st);
      const preview = previewWithdraw(st, "copy-1", "1");
      assert.deepEqual(st, before, "预览不得改写状态");
      withdrawEvidence(st, Date.now(), "copy-1", "1", reason);
      const removed = values(st.evidence).filter(
        (e) => before.evidence[e.id].live && !e.live,
      );
      const paused = values(st.claims).filter(
        (c) => before.claims[c.id].state !== c.state,
      );
      eq(removed.length, depth - Number(inactive));
      eq(paused.length, removed.length + 1);
      ok(paused.every((c) => c.state === "paused"));
      eq(st.claims.derived.state, "paused");
      assert.deepEqual(preview, {
        affectedEvidence: removed.length,
        affectedClaims: paused.length,
      });
      assert.deepEqual(previewWithdraw(st, "copy-1", "1"), {
        affectedEvidence: 0,
        affectedClaims: 0,
      });
    });
  }
} finally {
  await s.stop();
}

writeFileSync(".artifacts/commons.json", JSON.stringify(results, null, 2));
const failed = results.filter((r) => !r.passed).map((r) => r.id);
console.log("commons checked", results.length, "failed", failed);
eq(failed.length, 0);
