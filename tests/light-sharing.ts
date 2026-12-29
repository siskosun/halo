import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sandbox } from "./sandbox.ts";
import { application } from "../apps/server/http.ts";
import { port } from "../ops/postgres.ts";
import { Service } from "../packages/domain/service.ts";
import {
  dictionaryVersion,
  reloadDictionary,
} from "../packages/domain/chinese.ts";
import { indexClaims } from "../packages/db/projection.ts";
import { measuresText } from "../packages/db/telemetry.ts";
import {
  envRateLimitMode,
  envShareMode,
  envUiMode,
  shareModeOf,
} from "../packages/domain/share-mode.ts";
import { id, type Obj } from "../packages/domain/model.ts";

const eq: typeof assert.strictEqual = assert.strictEqual;
const ok: typeof assert.ok = assert.ok;

// Verify runtime defaults BEFORE sandbox() sets WB_SHARE_MODE="strict" for legacy suites.
const initialShareEnv = process.env.WB_SHARE_MODE;
const initialUiEnv = process.env.WB_UI_MODE;
try {
  delete process.env.WB_SHARE_MODE;
  delete process.env.WB_UI_MODE;
  eq(envShareMode(), "light", "未配置 WB_SHARE_MODE 时默认应为 light");
  eq(envUiMode(), "pilot", "未配置 WB_UI_MODE 时 light 模式默认应为 pilot");
  process.env.WB_SHARE_MODE = "strict";
  eq(envShareMode(), "strict", "显式配置 WB_SHARE_MODE=strict 应生效");
  eq(envUiMode(), "full", "strict 模式下未配置 WB_UI_MODE 时应默认 full");
} finally {
  if (initialShareEnv === undefined) delete process.env.WB_SHARE_MODE;
  else process.env.WB_SHARE_MODE = initialShareEnv;
  if (initialUiEnv === undefined) delete process.env.WB_UI_MODE;
  else process.env.WB_UI_MODE = initialUiEnv;
}

const s = await sandbox({ shareMode: "strict" });
const { api: a, http, db, origin, reset, seedData } = s;
const service = new Service(db);
const { claim } = seedData;
async function demoCookie(uid: string) {
  const r = await fetch(origin + "/auth/demo", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify({ uid }),
  });
  eq(r.status, 200);
  return r.headers.get("set-cookie")!.split(";")[0];
}
const results: { id: string; name: string; passed: boolean; error?: string }[] =
  [];

async function check(idStr: string, name: string, fn: () => Promise<void>) {
  await reset();
  try {
    await fn();
    results.push({ id: idStr, name, passed: true });
    console.log(`${idStr} OK ${name}`);
  } catch (e: any) {
    results.push({
      id: idStr,
      name,
      passed: false,
      error: e?.message || String(e),
    });
    console.error(`${idStr} FAIL`, e);
  }
}

try {
  await check(
    "LT-001",
    "轻量跨部门分享模式：本人确认直发、跨部门搜索与详情直读、禁止 Agent 无人确认直发、敏感拦截与正式引用隔离",
    async () => {
      // Enable light mode on Product A
      const ch = await a("lead", "channels", {
        product: "A",
        moderate: false,
        pauseAgents: false,
        pauseRelay: false,
        shareMode: "light",
      });
      eq(ch.shareMode, "light");

      // 1) Human (dev, 研发) publishes directly via quick_share -> immediately state=shared
      const devTask = await a("dev", "create_task", {
        title: "R7 提数避坑流程分享",
        product: "A",
        release: "R7",
      });
      const shared = await a("dev", "quick_share", {
        task: devTask.id,
        kind: "lesson",
        body: "查 R7 退出统计宽表时须排除测试服通道，避免分母虚高",
        limits: "适用于产品 A 的 R7 版本流程排查，不含付费漏斗表",
        verify: "在本地 BI 查询 dws_leave_stats 并过滤 env='prod' 对比前后行数",
        counter: "若仅查活跃总数，测试服已在源表剔除，无需重复过滤",
      });
      eq(shared.state, "shared");
      eq(shared.shareTier, "shared");

      // 2) Cross-department colleague (ops, 运营) immediately sees full body/limits/verify in search_knowledge!
      const spacesAfterShare = await a("ops", "list_spaces", {});
      const prodASpace = spacesAfterShare.find((sp: Obj) => sp.id === "A");
      ok(
        (prodASpace?.stats?.activeClaims ?? 0) >= 2,
        "轻量模式下 spaceStats 应包含已发布的个人分享卡片",
      );
      const found = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: "测试服通道",
      });
      const hit = found.find((x: Obj) => x.id === shared.id);
      ok(hit, "跨部门同事应立即搜到刚发布的个人流程分享");
      eq(hit.directRead, true);
      eq(hit.shareTier, "shared");
      eq(hit.usable, true);
      ok(hit.body.includes("排除测试服通道"));
      ok(hit.limits.includes("R7 版本"));
      ok(hit.verify.includes("dws_leave_stats"));
      ok(hit.ownerName, "应返回分享人姓名");

      // 3) inspect_knowledge & /k/<series>.md expose directContent while keeping can_cite=false
      const pv = await a("ops", "inspect_knowledge", {
        series: shared.series,
        task: "ops-A-R7",
      });
      eq(pv.state, "shared");
      eq(pv.can_cite, false);
      eq(pv.authorized, false);
      ok(pv.directContent?.body.includes("排除测试服通道"));
      ok(pv.directContent?.notice.includes("本地系统"));

      const mdResp = await fetch(
        `${origin}/k/${encodeURIComponent(shared.series)}.md`,
        {
          headers: { cookie: await demoCookie("ops") },
        },
      );
      eq(mdResp.status, 200);
      const mdText = await mdResp.text();
      ok(mdText.includes("排除测试服通道"));
      ok(mdText.includes("轻量分享直读"));

      // 4) Formal checkout_knowledge MUST NOT formally cite unreviewed shared card
      const co = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: shared.id,
      });
      eq(co.can_cite, false);

      // 5) Agent calling propose in light mode MUST stay pending (never auto-published as shared!)
      const grant = await a("dev", "delegate", {
        task: devTask.id,
        agent: "dev-bot",
        abilities: ["evidence", "ask", "propose", "capture_draft"],
        expires: Date.now() + 3600000,
      });
      const evResp = await http(grant.token, "evidence", {
        task: devTask.id,
        source: "AGENT-SRC-1",
        revision: "1",
        locator: "line-1",
        run: "agent-run-1",
        body: "接口日志显示字段改名",
      });
      eq(evResp.status, 200);
      const agentPropResp = await http(grant.token, "propose", {
        task: devTask.id,
        topic: shared.topic,
        kind: "lesson",
        body: "代理自动总结的待核对流程要点",
        limits: "仅限产品 A 的 R7 版本",
        verify: "本地跑脚本复核",
        trigger: "发版后复查",
        refs: [evResp.body.id],
      });
      eq(agentPropResp.status, 200);
      eq(
        agentPropResp.body.state,
        "pending",
        "Agent 提案绝不得绕过本人确认直接进入 shared",
      );

      // 6) Sensitive leak in quick_share is blocked!
      let leakBlocked = false;
      try {
        const leakRes = await a("dev", "quick_share", {
          task: devTask.id,
          kind: "lesson",
          body: "查表先用 api_key=sk_live_1234567890 登录",
          limits: "仅限 A R7",
          verify: "在本地执行",
        });
        leakBlocked = leakRes?.state === "draft";
      } catch {
        leakBlocked = true;
      }
      ok(leakBlocked, "含密钥的分享必须被拦截");

      // 7) Product-level strict override takes precedence over global light default
      const prevEnv = process.env.WB_SHARE_MODE;
      try {
        delete process.env.WB_SHARE_MODE;
        await a("lead", "channels", {
          product: "B",
          moderate: false,
          pauseAgents: false,
          pauseRelay: false,
          shareMode: "strict",
        });
        const homeCfg = await a("ops", "home", {});
        eq(homeCfg.config.shareMode, "light");
        eq(homeCfg.config.productShareModes.B, "strict");
        eq(
          shareModeOf(
            { policies: { B: { id: "B", shareMode: "strict" } } } as any,
            "B",
          ),
          "strict",
        );
      } finally {
        if (prevEnv === undefined) delete process.env.WB_SHARE_MODE;
        else process.env.WB_SHARE_MODE = prevEnv;
      }
    },
  );

  await check(
    "LT-002",
    "轻量分享保鲜闭环：他人一键标记过时提醒作者、复核加V升级团队已确认、本人撤回及禁止覆盖已签认版本",
    async () => {
      await a("lead", "channels", {
        product: "A",
        moderate: false,
        pauseAgents: false,
        pauseRelay: false,
        shareMode: "light",
      });

      const devTask = await a("dev", "create_task", {
        title: "R7 埋点校验流程",
        product: "A",
        release: "R7",
      });
      const card1 = await a("dev", "quick_share", {
        task: devTask.id,
        kind: "method",
        body: "核对退出埋点前先拉取灰名单设备表去重",
        limits: "适用于产品 A 的 R7",
        verify: "本地 SQL 关联 gray_devices 核查差异",
      });
      eq(card1.state, "shared");

      // 1) ops flags card1 as outdated -> warning shows immediately in search & dev receives inbox alert!
      await a("ops", "challenge", {
        id: card1.id,
        reason: "流程已变更，灰名单表已下线改用新标签字段",
      });
      const afterChallenge = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: "灰名单设备表",
      });
      const hit1 = afterChallenge.find((x: Obj) => x.id === card1.id);
      ok(hit1?.hasDispute, "标记过时后检索结果必须挂异议警示");
      eq(hit1.disputeCount, 1);
      ok(hit1.latestDispute.includes("灰名单表已下线"));

      const devInbox = await a("dev", "inbox", {});
      ok(
        devInbox.some(
          (n: Obj) =>
            n.kind === "dispute" &&
            n.product === "A" &&
            String(n.summary || "").includes("灰名单设备表"),
        ),
        "原作者应收到带可读标题的过时/反例提醒",
      );

      // 2) Second card upgraded to active ("复核加V") by another reviewer (lead)
      const card2 = await a("dev", "quick_share", {
        task: devTask.id,
        kind: "method",
        body: "统计房间留存时按自然日北京时间零点切分",
        limits: "适用于产品 A 的 R7 留存分析",
        verify: "本地校验 timezone='Asia/Shanghai' 边界订单",
      });
      eq(card2.state, "shared");

      const queue = await a("lead", "review_queue", {});
      ok(
        queue.items.some((x: Obj) => x.id === card2.id && x.state === "shared"),
        "复核台应能看到待加V的个人分享",
      );
      const upgraded = await a("lead", "review", {
        id: card2.id,
        decision: "approve",
        reason: "已交叉核验，确认为团队标准口径",
      });
      eq(upgraded.state, "active");

      // Upgraded card is now verified AND formally citable
      const co2 = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: card2.id,
      });
      eq(co2.can_cite, true);
      const direct = (
        await a("ops", "search_knowledge", { task: "ops-A-R7" })
      ).find((row: Obj) => row.id === card2.id);
      eq(direct.directRead, true);
      eq(direct.can_cite, false);

      // 3) Author CANNOT overwrite already-active verified card directly into shared
      const overwriteAttempt = await a("dev", "propose", {
        task: devTask.id,
        topic: card2.topic,
        base: card2.id,
        kind: "method",
        body: "尝试直接覆写已签认版本按 UTC 零点切分",
        limits: "适用于产品 A 的 R7 留存分析",
        verify: "本地校验 UTC 边界",
        trigger: "发版后复查",
        refs: card2.refs,
      });
      eq(
        overwriteAttempt.state,
        "pending",
        "修订已签认的团队共识卡片不得绕过交叉复核直接进入 shared",
      );

      // 4) Author withdraws own shared card (card1) -> disappears from default search
      const wd = await a("dev", "review", {
        id: card1.id,
        decision: "withdraw",
        reason: "旧表已下线，主动撤回个人分享",
      });
      eq(wd.state, "withdrawn");
      const afterWd = await a("ops", "search_knowledge", {
        task: "ops-A-R7",
        query: "灰名单设备表",
      });
      ok(
        !afterWd.some((x: Obj) => x.id === card1.id),
        "已撤回的个人分享不应出现在默认检索结果中",
      );
    },
  );

  await check(
    "LT-003",
    "外置业务术语词典（WB_DICTIONARY_EXTRA）：扩展规范词、新增团队黑话召回、索引版本刷新与冲突拦截",
    async () => {
      const baseVersion = dictionaryVersion;
      const customPath = join(
        tmpdir(),
        "wb-dict-extra-" + Date.now() + ".json",
      );
      const conflictPath = join(
        tmpdir(),
        "wb-dict-conflict-" + Date.now() + ".json",
      );
      try {
        // Extend existing canonical "退出" + add brand-new team jargon group
        writeFileSync(
          customPath,
          JSON.stringify({
            description: "测试外置词典",
            groups: [
              ["退出", "离房黑话"],
              ["宽表口径", "dws_user_leave_v2", "老宽表"],
            ],
          }),
        );
        const info = reloadDictionary(customPath);
        ok(info.extraGroups === 2);
        ok(
          info.dictionaryVersion !== baseVersion,
          "外置词典非空时 dictionaryVersion 必须变化以触发重建索引",
        );

        await a("lead", "channels", {
          product: "A",
          moderate: false,
          pauseAgents: false,
          pauseRelay: false,
          shareMode: "light",
        });
        const devTask = await a("dev", "create_task", {
          title: "宽表口径分享",
          product: "A",
          release: "R7",
        });
        const card = await a("dev", "quick_share", {
          task: devTask.id,
          kind: "method",
          body: "宽表口径取数须先过滤测试渠道字段",
          limits: "适用于产品 A 的 R7",
          verify: "本地跑宽表对照核验",
        });

        // Reindex with updated dictionaryVersion
        const client = await db.pool.connect();
        try {
          await indexClaims(client, db.tenant);
        } finally {
          client.release();
        }

        // Search using external business jargon "dws_user_leave_v2" -> hits "宽表口径"
        const foundJargon = await a("ops", "search_knowledge", {
          task: "ops-A-R7",
          query: "dws_user_leave_v2",
        });
        ok(
          foundJargon.some((x: Obj) => x.id === card.id),
          "外置词典新增黑话别名应命中目标经验卡",
        );

        // Search using extended alias "离房黑话" -> hits built-in claim about "退出"
        const foundExit = await a("ops", "search_knowledge", {
          task: "ops-A-R7",
          query: "离房黑话统计",
        });
        ok(
          foundExit.some((x: Obj) => x.id === claim),
          "扩展已有规范词的别名应命中原有经验",
        );

        // Duplicate/conflicting alias fails fast
        writeFileSync(
          conflictPath,
          JSON.stringify({ groups: [["新组", "强退"]] }),
        );
        assert.throws(() => reloadDictionary(conflictPath), /冲突|重复/);
        assert.throws(
          () => reloadDictionary(customPath + ".missing"),
          /不存在/,
        );
      } finally {
        rmSync(customPath, { force: true });
        rmSync(conflictPath, { force: true });
        const restored = reloadDictionary("none");
        eq(restored.dictionaryVersion, baseVersion);
        reloadDictionary();
      }
    },
  );

  await check(
    "LT-004",
    "可配置多实例限流（WB_RATE_LIMIT_MODE）：PostgreSQL 跨实例共享限流、gateway 模式放行与非法配置拒启",
    async () => {
      const p1 = await port();
      const p2 = await port();
      const o1 = "http://127.0.0.1:" + p1;
      const o2 = "http://127.0.0.1:" + p2;
      const app1 = await application({
        db,
        origin: o1,
        demo: true,
        rateLimitMode: "postgres",
        rateLimitMax: 3,
      });
      const app2 = await application({
        db,
        origin: o2,
        demo: true,
        rateLimitMode: "postgres",
        rateLimitMax: 3,
      });
      const gwPort = await port();
      const gwOrigin = "http://127.0.0.1:" + gwPort;
      const gwApp = await application({
        db,
        origin: gwOrigin,
        demo: true,
        rateLimitMode: "gateway",
        rateLimitMax: 2,
      });
      try {
        // Two independent Fastify instances share the exact same PostgreSQL rate_limits window!
        const r1 = await app1.inject({
          method: "GET",
          url: "/auth/session",
          headers: { host: "127.0.0.1:" + p1 },
        });
        const r2 = await app1.inject({
          method: "GET",
          url: "/auth/session",
          headers: { host: "127.0.0.1:" + p1 },
        });
        const r3 = await app2.inject({
          method: "GET",
          url: "/auth/session",
          headers: { host: "127.0.0.1:" + p2 },
        });
        const r4 = await app2.inject({
          method: "GET",
          url: "/auth/session",
          headers: { host: "127.0.0.1:" + p2 },
        });
        eq(r1.statusCode, 200);
        eq(r2.statusCode, 200);
        eq(r3.statusCode, 200);
        eq(
          r4.statusCode,
          429,
          "多实例 PostgreSQL 共享限流第 4 次请求应返回 429",
        );

        // Gateway mode delegates IP limiting to upstream WAF/reverse proxy
        for (let i = 0; i < 5; i++) {
          const gr = await gwApp.inject({
            method: "GET",
            url: "/auth/session",
            headers: { host: "127.0.0.1:" + gwPort },
          });
          eq(gr.statusCode, 200);
        }

        // Invalid env mode fails fast
        const prevMode = process.env.WB_RATE_LIMIT_MODE;
        try {
          process.env.WB_RATE_LIMIT_MODE = "redis_invalid";
          assert.throws(() => envRateLimitMode(), /WB_RATE_LIMIT_MODE/);
        } finally {
          if (prevMode === undefined) delete process.env.WB_RATE_LIMIT_MODE;
          else process.env.WB_RATE_LIMIT_MODE = prevMode;
        }
      } finally {
        await app1.close();
        await app2.close();
        await gwApp.close();
      }
    },
  );

  await check(
    "LT-005",
    "P2-1a 无冲突并发写验证：混合并发下 disjoint_commit 生效，且同请求号幂等性严格不破",
    async () => {
      const sameReq = "concurrent-idempotent-" + id("rq");
      const opsAuth = { uid: "ops", client: "browser", web: true };
      const devAuth = { uid: "dev", client: "browser", web: true };

      // Force two disjoint snapshots at the same workspace sequence before the mixed workload.
      let count = 0,
        release!: () => void;
      const both = new Promise<void>((resolve) => {
        release = resolve;
      });
      const timeout = setTimeout(release, 3000);
      s.flags.afterLock = async (op) => {
        if (op !== "create_task") return;
        if (++count === 2) release();
        await both;
      };
      try {
        await Promise.all(
          [opsAuth, devAuth].map((auth) =>
            service.execute(auth, "create_task", {
              title: "并发独立任务-" + auth.uid,
              product: "A",
              release: "R7",
              request: id("rq"),
            }),
          ),
        );
      } finally {
        delete s.flags.afterLock;
        clearTimeout(timeout);
      }
      // Fire concurrent mixed writes: 6 unique tasks + 6 same-request tasks + 4 checkouts + 4 capture_drafts
      const [uniqueTasks, dupTasks, checkouts, drafts] = await Promise.all([
        Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            service.execute(opsAuth, "create_task", {
              title: "并发独立任务-" + i,
              product: "A",
              release: "R7",
              request: id("rq"),
            }),
          ),
        ),
        Promise.all(
          Array.from({ length: 6 }, () =>
            service.execute(devAuth, "create_task", {
              title: "并发幂等任务",
              product: "A",
              release: "R7",
              request: sameReq,
            }),
          ),
        ),
        Promise.all(
          Array.from({ length: 4 }, () =>
            service.execute(opsAuth, "checkout_knowledge", {
              task: "ops-A-R7",
              id: claim,
              request: id("rq"),
            }),
          ),
        ),
        Promise.all(
          Array.from({ length: 4 }, (_, i) =>
            service.execute(opsAuth, "capture_draft", {
              task: "ops-A-R7",
              kind: "lesson",
              body: "并发草稿体验-" + i,
              limits: "适用于 A R7",
              verify: "本地验证-" + i,
              trigger: "发版复查",
              request: id("rq"),
            }),
          ),
        ),
      ]);

      eq(new Set(uniqueTasks.map((x: Obj) => x.id)).size, 6);
      eq(
        new Set(dupTasks.map((x: Obj) => x.id)).size,
        1,
        "相同 request 并发调用 create_task 必须严格幂等（仅创建 1 条）",
      );
      eq(new Set(checkouts.map((x: Obj) => x.issue_id)).size, 4);
      eq(new Set(drafts.map((x: Obj) => x.id)).size, 4);
      ok(
        measuresText().includes("wanba_community_disjoint_commit"),
        "并发无冲突写入应命中 disjoint_commit 优化路径",
      );
    },
  );

  await check(
    "LT-006",
    "浏览器端端到端验证：light 默认启动、统一单一布局导航、一键分享经验直出卡片、跨部门直读、标记过时及深浅色/移动端视觉验收",
    async () => {
      const prevShare = process.env.WB_SHARE_MODE;
      const prevUi = process.env.WB_UI_MODE;
      // Delete env vars so browser flow verifies the true out-of-the-box defaults (light + pilot).
      delete process.env.WB_SHARE_MODE;
      delete process.env.WB_UI_MODE;
      eq(envShareMode(), "light");
      eq(envUiMode(), "pilot");
      async function openPilot(uid: string) {
        const page = await s.browser.newPage({
          viewport: { width: 1400, height: 900 },
          locale: "zh-CN",
        });
        await page.goto(origin, { waitUntil: "networkidle" });
        const loginBtn = page.getByRole("button", {
          name: new RegExp(
            uid === "dev" ? "陈屿" : uid === "ops" ? "许言" : uid,
          ),
        });
        await loginBtn.waitFor({ timeout: 6000 });
        await loginBtn.click();
        await page.getByTestId("community-starmap").waitFor({ timeout: 8000 });
        const nav = page.locator('nav[aria-label="主导航"]');
        await nav.getByRole("button", { name: "经验库", exact: true }).click();
        await page.getByText("跨部门流程与口径经验").waitFor({ timeout: 8000 });
        return page;
      }
      try {
        // 1) Login as dev -> auto-lands on 经验库 with Pilot navigation
        const devPage = await openPilot("dev");
        try {
          const nav = devPage.locator('nav[aria-label="主导航"]');
          ok((await nav.getByText("经验库").count()) >= 1);
          ok((await nav.getByText("更多功能").count()) === 0);
          ok((await devPage.getByTestId("ui-mode-toggle").count()) === 0);

          // Click "分享流程经验" and publish in 1 step
          await devPage
            .getByRole("button", { name: /分享流程经验/ })
            .first()
            .click();
          const dlg = devPage.getByRole("dialog");
          await dlg.waitFor({ timeout: 5000 });
          const progress = dlg.getByRole("progressbar", {
            name: "必填项填写进度",
          });
          await progress.waitFor();
          const before = await progress.evaluate(
            (el) => (el as HTMLProgressElement).value,
          );
          await dlg
            .getByLabel(/核心经验/)
            .fill("提数计算次日留存时须过滤未激活灰度测试账号，否则留存偏高");
          await dlg
            .getByLabel(/适用边界/)
            .fill("适用于产品 A 的 R7 留存分析流程，不适用于实时在线监控");
          await dlg
            .getByLabel(/核实步骤/)
            .fill("在本地 SQL 中加 is_test_account = 0 并核对分母行数");
          await devPage.waitForFunction(
            ({ el, expected }) => el.value === expected,
            {
              el: (await progress.elementHandle()) as import("playwright-core").ElementHandle<HTMLProgressElement>,
              expected: before + 3,
            },
          );
          const [done, total] = await progress.evaluate((el) => [
            (el as HTMLProgressElement).value,
            (el as HTMLProgressElement).max,
          ]);
          eq(done, before + 3);
          eq(done, total);
          await dlg.getByRole("button", { name: /确认脱敏并立即分享/ }).click();

          // Direct-read card appears immediately
          await devPage
            .getByText("提数计算次日留存时须过滤未激活灰度测试账号")
            .waitFor({ timeout: 8000 });
        } finally {
          await devPage.close();
        }

        // 2) Cross-department colleague (ops) logs in -> select A·R7 and immediately read dev's shared card!
        const opsPage = await openPilot("ops");
        try {
          await opsPage.getByLabel("当前任务").selectOption("ops-A-R7");
          await opsPage
            .getByText("提数计算次日留存时须过滤未激活灰度测试账号")
            .waitFor({ timeout: 8000 });
          await s.shot(opsPage, "light-pilot-desktop");

          // Flag as outdated / counter-example right from the card!
          await opsPage
            .getByTestId("candidate-direct")
            .filter({ hasText: "灰度测试账号" })
            .getByRole("button", { name: /标记过时/ })
            .click();
          const cdlg = opsPage.getByRole("dialog");
          await cdlg.waitFor({ timeout: 5000 });
          await cdlg
            .getByLabel(/处理依据|哪里过时|异议说明|原因|反例|说明/)
            .first()
            .fill("今日新上线了自动剔除视图，请确认新表字段");
          await cdlg.getByRole("button", { name: /提交标记|确认提交/ }).click();
          await opsPage
            .getByText("有同事标记过时/异议")
            .waitFor({ timeout: 8000 });

          // Dark mode screenshot
          await opsPage.getByRole("button", { name: "切换深浅色主题" }).click();
          await opsPage.waitForTimeout(260);
          await s.shot(opsPage, "light-pilot-dark");
          await opsPage.getByRole("button", { name: "切换深浅色主题" }).click();
          await opsPage.waitForTimeout(200);

          // Mobile viewport screenshot
          await opsPage.setViewportSize({ width: 390, height: 844 });
          await opsPage.waitForTimeout(200);
          await s.shot(opsPage, "light-pilot-mobile");
        } finally {
          await opsPage.close();
        }
      } finally {
        if (prevShare === undefined) delete process.env.WB_SHARE_MODE;
        else process.env.WB_SHARE_MODE = prevShare;
        if (prevUi === undefined) delete process.env.WB_UI_MODE;
        else process.env.WB_UI_MODE = prevUi;
      }
    },
  );
} finally {
  mkdirSync(".artifacts", { recursive: true });
  writeFileSync(
    ".artifacts/light-sharing.json",
    JSON.stringify(results, null, 2),
  );
  await s.stop();
}

const failed = results.filter((r) => !r.passed);
if (failed.length) {
  console.error("Failed cases:", failed);
  process.exit(1);
}
console.log(
  `轻量跨部门分享与优化专项 ${results.length}/${results.length} 全部通过。`,
);
