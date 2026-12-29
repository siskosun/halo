import { unzipSync } from "fflate";
import { createHash as packageHash } from "node:crypto";
import { readFileSync as skillFile } from "node:fs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { companionFixture } from "./companion-fixture.ts";
import { join, resolve } from "node:path";
import { sandbox } from "./sandbox.ts";
import { values, type Obj } from "../packages/domain/model.ts";
import { controls } from "../packages/domain/routing.ts";

const eq: typeof assert.strictEqual = assert.strictEqual;
const ok: typeof assert.ok = assert.ok;
const tsxCli = resolve("node_modules/tsx/dist/cli.mjs");

function runCompanion(
  input: Obj,
  envExtra: Record<string, string | undefined>,
): Promise<any> {
  return new Promise((done, fail) => {
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      ...envExtra,
    };
    for (const [k, v] of Object.entries(envExtra))
      if (v === undefined) delete childEnv[k];
    const child = spawn(
      process.execPath,
      [tsxCli, "apps/companion/client.ts"],
      { env: childEnv, windowsHide: true, timeout: 30000 },
    );
    child.stdin.end(JSON.stringify(input) + "\n");
    let text = "";
    let errText = "";
    child.stdout.on("data", (x) => (text += x));
    child.stderr.on("data", (x) => (errText += x));
    child.on("error", fail);
    child.on("close", (code, signal) => {
      try {
        done(JSON.parse(text));
      } catch {
        fail(
          Error(
            `companion output parse failed (code=${code}, signal=${signal}): ${text} | stderr: ${errText}`,
          ),
        );
      }
    });
  });
}

const s = await sandbox();
const { api: a, http, origin, read, reset, seedData } = s;
const { common, e1, r8 } = seedData;
const reason = "核对原件、版本范围与复现记录。";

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

async function fetchRaw(path: string, token?: string, accept?: string) {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = "Bearer " + token;
  if (accept) headers.accept = accept;
  const r = await fetch(origin + path, {
    method: "GET",
    headers,
    redirect: "manual",
  });
  return {
    status: r.status,
    contentType: r.headers.get("content-type") || "",
    location: r.headers.get("location"),
    text: await r.text(),
  };
}

try {
  await check(
    "UP-001",
    "独立他证与反驳双计数：排除作者自证、按独立任务去重并在三通道同源展示",
    async () => {
      const claim = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "退出事件统计必须剔除异常重启重复上报。",
        limits: "产品 A R7 线上全量",
        verify: "对比重启前后去重计数",
        trigger: "客户端改版后复查",
      });
      await a("lead", "review", {
        id: claim.id,
        decision: "approve",
        reason,
        neutralTitle: "客户端重启退出统计重复排查",
        scenario: "线上统计核验",
      });

      // Author (dev) self-checkout + success MUST NOT increment independent peerSignals
      const selfCo = await a("dev", "checkout_knowledge", {
        task: "dev-A-R7",
        id: claim.id,
      });
      await a("dev", "bind_artifact", {
        id: selfCo.issue_id,
        task: "dev-A-R7",
        artifact: "RPT-DEV-01",
        version: "v1",
      });
      await a("dev", "report_outcome", {
        id: selfCo.issue_id,
        task: "dev-A-R7",
        outcome: "success",
        reason: "作者自测通过",
        proof: "PRF-DEV-01",
      });

      const afterSelf = await http("ops", "inspect_knowledge", {
        series: claim.series,
      });
      eq(afterSelf.status, 200);
      eq(afterSelf.body.peerSignals.independentSuccess, 0);
      eq(afterSelf.body.peerSignals.reviewerVerified, 0);

      // Independent task (ops-A-R7) checks out, binds artifact, reports success, lead verifies
      const opsCo = await a("ops", "checkout_knowledge", {
        task: "ops-A-R7",
        id: claim.id,
      });
      await a("ops", "bind_artifact", {
        id: opsCo.issue_id,
        task: "ops-A-R7",
        artifact: "RPT-OPS-01",
        version: "v1",
      });
      await a("ops", "report_outcome", {
        id: opsCo.issue_id,
        task: "ops-A-R7",
        outcome: "success",
        reason: "独立核对数据与报表一致",
        proof: "PRF-OPS-01",
      });
      await a("lead", "verify_outcome", {
        id: opsCo.issue_id,
        ok: true,
        reason: "确认独立任务复验通过",
      });

      // Second independent task (qa-A-R7) checks out and reports counterexample
      const qaCo = await a("qa", "checkout_knowledge", {
        task: "qa-A-R7",
        id: claim.id,
      });
      await a("qa", "report_outcome", {
        id: qaCo.issue_id,
        task: "qa-A-R7",
        outcome: "counter",
        reason: "安卓低版本存在额外重复上报",
      });

      const apiView = await http("ops", "inspect_knowledge", {
        series: claim.series,
      });
      eq(apiView.body.peerSignals.independentSuccess, 1);
      eq(apiView.body.peerSignals.reviewerVerified, 1);
      eq(apiView.body.peerSignals.refuted, 1);
      eq(apiView.body.peerSignals.notApplicable, 0);

      const htmlView = await fetchRaw(`/k/${claim.series}`, "ops", "text/html");
      const mdView = await fetchRaw(`/k/${claim.series}.md`, "ops");
      for (const txt of [htmlView.text, mdView.text]) {
        ok(txt.includes("验证有效 1 次"));
        ok(txt.includes("人工复验确认 1 次"));
        ok(txt.includes("失败/反例 1 次"));
        ok(txt.includes("不含作者自证"));
      }
    },
  );

  await check(
    "UP-002",
    "公开只读 /skill.md 与 /.well-known/skill.md 免登录可读且零业务数据泄露",
    async () => {
      const manifest = (await (
        await fetch(origin + "/skills/bitan/manifest.json")
      ).json()) as { version: string; sha256: string; skillRevision: number };
      const url = origin + "/skills/bitan/download/" + manifest.version;
      const zip = Buffer.from(await (await fetch(url)).arrayBuffer());
      eq(packageHash("sha256").update(zip).digest("hex"), manifest.sha256);
      const files = unzipSync(zip);
      assert.deepEqual(Object.keys(files).sort(), [
        "bitan/SKILL.md",
        "bitan/agents/openai.yaml",
      ]);
      for (const [path, bytes] of Object.entries(files))
        ok(Buffer.from(bytes).equals(skillFile("skills/" + path)));
      const skillText = Buffer.from(files["bitan/SKILL.md"]).toString();
      ok(skillText.startsWith("---"));
      ok(
        Number.isInteger(manifest.skillRevision) &&
          skillText.includes('version: "' + manifest.skillRevision + '"'),
      );
      ok(
        skillText.includes("discoverableClaims") &&
          skillText.includes("bitanRevision"),
      );
      ok(
        skillText.includes("home.bitan.userNotice") &&
          skillText.includes("reportedRevision") &&
          skillText.includes("版本与权限独立") &&
          skillText.includes("不在该域试词"),
      );
      eq((await fetch(url + "old")).status, 404);
      for (const path of ["/skill.md", "/.well-known/skill.md"]) {
        const res = await fetchRaw(path);
        eq(res.status, 200);
        ok(res.contentType.includes("text/markdown"));
        ok(res.text.startsWith("---"), path + " 必须以 YAML frontmatter 开头");
        assert.equal(
          res.text,
          skillText,
          path + " 必须与技能包内 SKILL.md 字节一致",
        );
      }
      {
        const headRes = await fetch(origin + "/skill.md");
        const etag = headRes.headers.get("etag") || "";
        assert.ok(etag.length > 0, "skill.md 应返回 ETag");
        ok(
          (headRes.headers.get("cache-control") || "").includes("no-cache"),
          "skill.md 缓存必须协商校验而非陈旧 max-age",
        );
        const notModified = await fetch(origin + "/skill.md", {
          headers: { "if-none-match": etag },
        });
        eq(notModified.status, 304);
        eq(notModified.headers.get("etag") || "", etag);
      }
      for (const path of ["/skill.md", "/.well-known/skill.md"]) {
        const res = await fetchRaw(path);
        ok(res.text.includes("星环茶室"));
        ok(res.text.includes("/.well-known/oauth-authorization-server"));
        ok(res.text.includes("/mcp"));
        ok(res.text.includes("capture_draft"));
        ok(res.text.includes("/k/<series>/revisions/<rev>"));
        ok(res.text.includes("L0 只读零记账"));
        ok(res.text.includes("same_error_twice"));
        ok(res.text.includes("4 问门控"));
        ok(res.text.includes("最小爆炸半径"));
        ok(res.text.includes("四不红线"));
        ok(!res.text.includes("WB-K-"), "公开协议说明书不得含具体业务编号");
      }
    },
  );

  await check(
    "UP-003",
    "合规物理擦除 redact（仅管理员、不可逆清空且保留追溯）与系列级 deprecate（跨范围手动引导）",
    async () => {
      const SECRET_BODY = "待擦除敏感误传正文_REDACT_SECRET";
      const SECRET_COUNTER = "待擦除敏感反例_REDACT_COUNTER";
      const SECRET_TITLE = "待擦除涉密主题名";
      const targetClaim = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: SECRET_BODY,
        limits: "待擦除受限范围说明",
        verify: "待擦除核实步骤",
        trigger: "待擦除复查条件",
        counter: SECRET_COUNTER,
      });
      await a("lead", "review", {
        id: targetClaim.id,
        decision: "approve",
        reason,
        neutralTitle: SECRET_TITLE,
        scenario: "合规擦除验证",
      });
      await a("lead", "add_alias", {
        id: targetClaim.id,
        term: "待擦除旧别名词",
        kind: "similar",
        reason: "测试擦除别名",
      });

      // ops checks out before redaction so impact traceability can be verified after redaction
      const opsIssue = (
        await http("ops", "checkout_knowledge", {
          task: "ops-A-R7",
          id: targetClaim.id,
        })
      ).body.issue_id as string;

      // Non-admin reviewer cannot execute redact
      await s.change((st) => {
        st.people.qa.review = ["A"];
        st.people.qa.admin = false;
      });
      await assert.rejects(
        a("qa", "review", {
          id: targetClaim.id,
          decision: "redact",
          reason: "非管理员尝试擦除",
        }),
        /管理员/,
      );

      // Admin executes physical redact
      const redRes = await a("lead", "review", {
        id: targetClaim.id,
        decision: "redact",
        reason: "合规工单要求物理擦除误传敏感正文",
      });
      eq(redRes.state, "redacted");

      // Stored record & aliases physically wiped
      const stored = await read((st) => ({
        claim: st.claims[targetClaim.id],
        aliases: values(st.aliases).filter((al) => al.claim === targetClaim.id),
      }));
      eq(stored.claim.state, "redacted");
      eq(stored.claim.body, "[已按合规要求擦除]");
      eq(stored.claim.counter, undefined);
      eq(stored.claim.neutralTitle, undefined);
      eq(stored.aliases.length, 0);

      // All 3 channels show redacted tombstone, zero old text, even with old issue_id or ?audit=1
      const htmlRed = await fetchRaw(
        `/k/${targetClaim.series}/revisions/1?issue=${opsIssue}`,
        "ops",
        "text/html",
      );
      const mdRed = await fetchRaw(
        `/k/${targetClaim.series}/revisions/1.md?issue=${opsIssue}`,
        "ops",
      );
      const adminAudit = await a("lead", "inspect_knowledge", {
        series: targetClaim.series,
        rev: 1,
        audit: true,
      });
      eq(adminAudit.state, "redacted");
      eq(adminAudit.canAuditArchive, false);
      eq(adminAudit.auditArchive, undefined);
      for (const txt of [
        htmlRed.text,
        mdRed.text,
        JSON.stringify(adminAudit),
      ]) {
        ok(txt.includes("已合规擦除"));
        ok(!txt.includes(SECRET_BODY));
        ok(!txt.includes(SECRET_COUNTER));
        ok(!txt.includes(SECRET_TITLE));
        ok(!txt.includes("待擦除旧别名词"));
      }

      // Impact record remains traceable for ops-A-R7
      const impact = await http("ops", "impact");
      const hit = (impact.body.rows as Obj[]).find((r) => r.id === opsIssue);
      ok(hit, "合规擦除后受影响任务仍须在 impact 可追溯");
      eq(hit.status, "stopped");

      // Series-level deprecate pointing to cross-release active R8 series
      const r8Claim = await read((st) => st.claims[r8]);
      const oldClaim = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: "R7 旧系列结论，后续由 R8 新系列替代。",
        limits: "仅限产品 A R7",
        verify: "核对 R7 日志",
        trigger: "升级 R8 后废弃",
      });
      await a("lead", "review", {
        id: oldClaim.id,
        decision: "approve",
        reason,
        neutralTitle: "R7 旧版上报机制排查",
        scenario: "R7 验收",
      });
      const depRes = await a("lead", "review", {
        id: oldClaim.id,
        decision: "deprecate",
        replacementSeries: r8Claim.series,
        reason: "产品 A 已全量切换至 R8 新口径系列",
      });
      eq(depRes.state, "deprecated");

      // Deprecated page returns 200 (NO redirect), shows manual link to replacement series in HTML/MD/API
      const depHtml = await fetchRaw(
        `/k/${oldClaim.series}`,
        "ops",
        "text/html",
      );
      const depMd = await fetchRaw(`/k/${oldClaim.series}.md`, "ops");
      const depApi = await http("ops", "inspect_knowledge", {
        series: oldClaim.series,
      });
      eq(depHtml.status, 200);
      eq(depHtml.location, null);
      eq(depApi.body.state, "deprecated");
      eq(depApi.body.usable, false);
      eq(depApi.body.deprecatedTo.series, r8Claim.series);
      ok(depHtml.text.indexOf("不可取用") < depHtml.text.indexOf("<h1>"));
      ok(depHtml.text.includes(`/k/${r8Claim.series}`));
      ok(depMd.text.includes(`/k/${r8Claim.series}`));
    },
  );

  await check(
    "UP-004",
    "跨版本中性核查路径 checkGuide 与哈希锁定只读验证资产 checkAssets / integrityHash",
    async () => {
      // Reject non-neutral checkGuide containing conclusions or destructive checkAssets
      await assert.rejects(
        a("dev", "propose", {
          ...common,
          refs: [e1],
          body: "测试主张正文",
          limits: "仅限 R7",
          verify: "核对日志",
          trigger: "发版复查",
          checkGuide: ["结论已经证明可以直接复用 100%"],
        }),
        /中性/,
      );
      await assert.rejects(
        a("dev", "propose", {
          ...common,
          refs: [e1],
          body: "测试主张正文",
          limits: "仅限 R7",
          verify: "核对日志",
          trigger: "发版复查",
          checkAssets: [
            {
              name: "危险脚本",
              kind: "command",
              content: "rm -rf /tmp/logs",
            },
          ],
        }),
        /只读核验模板/,
      );

      const SECRET_BODY =
        "R7 专用核验结论：宿主启动需读取系统级 PATH_ASSET_BODY";
      const SQL_ASSET =
        "SELECT event_date, COUNT(DISTINCT uid) FROM exit_log GROUP BY 1";
      const GUIDE_STEP = "核对宿主进程环境变量与实际启动日志时间戳";
      const c = await a("dev", "propose", {
        ...common,
        refs: [e1],
        body: SECRET_BODY,
        limits: "仅限产品 A R7 Windows 桌面端",
        verify: "执行只读查询对比去重人数与原始日志",
        trigger: "宿主升级后复查",
        checkGuide: [GUIDE_STEP],
        checkAssets: [
          {
            name: "退出去重核对 SQL",
            kind: "sql",
            content: SQL_ASSET,
          },
        ],
      });
      await a("lead", "review", {
        id: c.id,
        decision: "approve",
        reason,
        neutralTitle: "桌面端宿主启动与退出去重核对",
        scenario: "桌面端核查",
      });

      // Cross-version task (A·R8) sees neutral crossScopeGuide ONLY — ZERO body, ZERO SQL asset, ZERO integrityHash
      const r8Task = await a("ops", "create_task", {
        title: "R8 跨版本排查",
        product: "A",
        release: "R8",
      });
      const crossApi = await http("ops", "inspect_knowledge", {
        series: c.series,
        task: r8Task.id,
      });
      const crossMd = await fetchRaw(
        `/k/${c.series}.md?task=${r8Task.id}`,
        "ops",
      );
      eq(crossApi.body.authorized, false);
      eq(crossApi.body.taskCheck.status, "outside");
      eq(crossApi.body.crossScopeGuide[0], GUIDE_STEP);
      ok(crossMd.text.includes(GUIDE_STEP));
      ok(!crossMd.text.includes(SECRET_BODY));
      ok(!crossMd.text.includes(SQL_ASSET));
      ok(!JSON.stringify(crossApi.body).includes("integrityHash"));

      // Matching task (A·R7) explicit checkout unlocks integrityHash + read-only SQL checkAssets across all 3 channels
      const co = (
        await http("ops", "checkout_knowledge", {
          task: "ops-A-R7",
          id: c.id,
        })
      ).body;
      eq(co.can_cite, true);
      const authApi = await http("ops", "inspect_knowledge", {
        id: c.id,
        task: "ops-A-R7",
        issue: co.issue_id,
      });
      const authHtml = await fetchRaw(
        `/k/${c.series}/revisions/1?issue=${co.issue_id}`,
        "ops",
        "text/html",
      );
      const authMd = await fetchRaw(
        `/k/${c.series}/revisions/1.md?issue=${co.issue_id}`,
        "ops",
      );
      ok(/^[a-f0-9]{64}$/.test(authApi.body.content.integrityHash));
      eq(authApi.body.content.checkAssets[0].content, SQL_ASSET);
      for (const txt of [authHtml.text, authMd.text]) {
        ok(txt.includes(`sha256:${authApi.body.content.integrityHash}`));
        ok(txt.includes(SQL_ASSET));
      }
    },
  );

  await check(
    "UP-005",
    "任务收尾零摩擦私有草稿捕获 capture_draft：仅本人可见、不进审核队列、拒收敏感原值且首页直达确认",
    async () => {
      // Sensitive payload rejected even for private drafts
      await assert.rejects(
        a("ops", "capture_draft", {
          task: "ops-A-R7",
          kind: "lesson",
          body: "联系手机号 13812345678 核对退出日志",
          limits: "产品 A R7",
          verify: "核对日志",
          trigger: "发版复查",
        }),
        /敏感|受限/,
      );

      const draftBody =
        "任务收尾自动沉淀：客户端异常退出需同时核对冷启动补报窗口。";
      const cap = await http("ops", "capture_draft", {
        task: "ops-A-R7",
        kind: "lesson",
        body: draftBody,
        limits: "仅限产品 A R7 线上排查",
        verify: "核对冷启动后 5 分钟内补报事件",
        trigger: "客户端上报框架升级后复查",
        refs: [e1],
        note: "任务收尾一键提炼草稿",
      });
      eq(cap.status, 200);
      eq(cap.body.state, "draft");
      eq(cap.body.private, true);

      // Must NOT enter review_queue or leak to other colleagues' home
      const q = await a("lead", "review_queue");
      ok(!(q.items as Obj[]).some((x) => x.body === draftBody));
      const qaHome = await a("qa", "home");
      ok(!(qaHome.drafts as Obj[]).some((d) => d.body === draftBody));

      // Owner sees draft right on HomePage and can inspect/confirm in browser
      const page = await s.login("ops");
      try {
        const box = page.getByTestId("home-drafts");
        await box.waitFor({ timeout: 6000 });
        const txt = await box.innerText();
        ok(txt.includes(draftBody));
        ok(txt.includes("核对并提交"));
        await s.shot(page, "home-drafts");
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "UP-006",
    "Companion 任务级本地熔断（circuit_broken）与连续空搜止损（plateau_pivot）且主状态文件零正文落盘",
    async () => {
      const task = "ops-A-R7";
      await a("ops", "collab_profile", {
        task,
        agent: "evo-companion",
        model: "test",
        discover: true,
        subjects: ["数据分析"],
        tools: [],
        enabled: ["record_check", "checkout_knowledge"],
        muted: false,
      });
      await a("lead", "collab_policy", {
        ...controls,
        product: "A",
        automatic: true,
      });
      const grantToken = (
        await a("ops", "delegate", {
          task,
          agent: "evo-companion",
          abilities: [
            "work_board",
            "inbox",
            "search_knowledge",
            "review_fit",
            "checkout_knowledge",
            "record_check",
            "request_status",
          ],
          expires: Date.now() + 600000,
          autonomous: true,
        })
      ).token as string;
      const tmp = companionFixture("wb-comp-");
      try {
        const cEnv = {
          WB_TOKEN: grantToken,
          WB_URL: origin,
          WB_STATE_DIR: tmp,
        };
        const missingQuery = "虚构无命中指标xyz999";
        // Two consecutive empty searches increment local gap counter
        const s1 = await runCompanion(
          {
            task,
            event: "gap",
            milestone: "seek-1",
            checked: false,
            query: missingQuery,
          },
          cEnv,
        );
        eq(s1.choice, "seek");
        eq(s1.candidates.length, 0);
        const s2 = await runCompanion(
          {
            task,
            event: "gap",
            milestone: "seek-2",
            checked: false,
            query: missingQuery,
          },
          cEnv,
        );
        eq(s2.choice, "seek");
        eq(s2.candidates.length, 0);
        // 3rd attempt immediately pivots to plateau_pivot locally
        const s3 = await runCompanion(
          {
            task,
            event: "gap",
            milestone: "seek-3",
            checked: false,
            query: missingQuery,
          },
          cEnv,
        );
        eq(s3.reason, "plateau_pivot");
        eq(s3.stored, "local");
        eq(s3.attempts, 2);

        // Circuit breaker: first checkout attempt on non-matching/unusable claim records ban, second short-circuits locally
        const co1 = await runCompanion(
          {
            task,
            event: "gap",
            milestone: "co-1",
            checked: true,
            applicable: true,
            selected: r8,
            query: "新版退出事件复测",
            operation: "checkout_knowledge",
            payload: {},
          },
          cEnv,
        );
        ok(
          co1.choice === "wait" ||
            co1.live === false ||
            co1.receipt?.state !== "issued",
        );
        // Verify local ban also works via report_outcome(failed) on a claim
        const co2 = await runCompanion(
          {
            task,
            event: "gap",
            milestone: "co-2",
            checked: true,
            applicable: true,
            selected: r8,
            query: "新版退出事件复测",
            operation: "checkout_knowledge",
            payload: {},
          },
          cEnv,
        );
        eq(co2.choice, "skip");
        eq(co2.reason, "circuit_broken");
        eq(co2.claim, r8);

        // Verify state.json contains ZERO tokens and ZERO raw query text or claim body text
        const stateFile = readdirSync(tmp).find((f) => f.endsWith(".json"))!;
        const disk = readFileSync(join(tmp, stateFile), "utf8");
        ok(!disk.includes(grantToken), "本地状态不得包含令牌");
        ok(!disk.includes(missingQuery), "本地状态不得明文落盘查询文本");
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  await check(
    "UP-007",
    "Companion 四问固化门控（solidify gate）+ 离线脱敏草稿信箱 + 上线幂等补推 flush_drafts",
    async () => {
      const task = "ops-A-R7";
      const tmp = companionFixture("wb-outbox-");
      try {
        // 1) Solidify gate rejects draft lacking repro/evidence or checkGuide
        const unmet = await runCompanion(
          {
            mode: "capture_draft",
            task,
            kind: "lesson",
            body: "未经核实的一句话猜测",
            limits: "产品 A R7",
            verify: "看看日志",
            trigger: "下次发版",
          },
          { WB_STATE_DIR: tmp, WB_TOKEN: undefined, WB_URL: undefined },
        );
        eq(unmet.stored, "skipped");
        eq(unmet.reason, "solidify_gate_unmet");
        ok(unmet.missing.includes("repro_or_evidence"));
        ok(unmet.missing.includes("checkGuide"));

        // 2) Unsafe / sensitive payload rejected immediately
        const unsafeRes = await runCompanion(
          {
            mode: "capture_draft",
            task,
            kind: "lesson",
            body: "手机号 13812345678 联系排查",
            limits: "产品 A R7",
            verify: "核对日志",
            trigger: "发版复查",
            beforeFailed: true,
            afterPassed: true,
            sameTest: true,
            checkGuide: ["核对宿主启动日志"],
          },
          { WB_STATE_DIR: tmp, WB_TOKEN: undefined, WB_URL: undefined },
        );
        eq(unsafeRes.stored, "rejected");
        eq(unsafeRes.reason, "unsafe");

        // 3) Offline valid 4-gate capture saves into separate draft-outbox/
        const draftBody =
          "离线沉淀经验：冷启动补报统计需对齐客户端本地时钟偏移。";
        const offline = await runCompanion(
          {
            mode: "capture_draft",
            task,
            kind: "lesson",
            body: draftBody,
            limits: "仅限产品 A R7 移动端冷启动",
            verify: "对比修正前后同批设备的冷启动补报计数",
            trigger: "客户端 SDK 升级后复查",
            refs: [e1],
            checkGuide: ["核对设备本地时钟偏移与补报时间窗"],
            note: "离线任务复盘提炼",
          },
          { WB_STATE_DIR: tmp, WB_TOKEN: undefined, WB_URL: undefined },
        );
        eq(offline.stored, "local_outbox");
        eq(offline.synced, false);
        eq(readdirSync(join(tmp, "draft-outbox")).length, 1);

        // 4) Online flush_drafts pushes idempotently to private capture_draft & clears outbox
        const grantToken = (
          await a("ops", "delegate", {
            task,
            agent: "evo-outbox",
            abilities: ["capture_draft"],
            expires: Date.now() + 600000,
          })
        ).token as string;
        const flushed = await runCompanion(
          { mode: "flush_drafts", task },
          { WB_STATE_DIR: tmp, WB_TOKEN: grantToken, WB_URL: origin },
        );
        eq(flushed.flushed, 1);
        eq(flushed.remaining, 0);
        eq(readdirSync(join(tmp, "draft-outbox")).length, 0);

        // Draft lands in ops's private home.drafts ONLY — never in review_queue or qa's home
        const opsHome = await a("ops", "home");
        ok((opsHome.drafts as Obj[]).some((d) => d.body === draftBody));
        const qaHome = await a("qa", "home");
        ok(!(qaHome.drafts as Obj[]).some((d) => d.body === draftBody));
        const q = await a("lead", "review_queue");
        ok(!(q.items as Obj[]).some((x) => x.body === draftBody));
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  await check(
    "UP-008",
    "前端体验与无障碍升级：20+ 状态语义配色、长表单脏检查与字段级校验聚焦、星图键盘可达与移动端列表默认、深浅色主题与动态标题",
    async () => {
      const page = await s.login("ops");
      try {
        // 1) Dynamic document.title & skip-link & dark-mode toggle & icon tooltips
        ok((await page.title()).includes("星图"));
        ok((await page.locator("a.skip-link").count()) === 1);
        ok(
          (
            await page
              .getByRole("button", { name: "刷新" })
              .getAttribute("title")
          )?.length,
        );
        await page.getByRole("button", { name: "切换深浅色主题" }).click();
        const themeAfter = await page.evaluate(
          () => document.documentElement.dataset.theme,
        );
        ok(themeAfter === "dark" || themeAfter === "light");
        if (themeAfter === "dark") {
          await page.getByRole("button", { name: "切换深浅色主题" }).click();
        }

        // 2) StarMap SVG nodes are keyboard-accessible buttons with full title tooltip
        const starNodes = page.locator(
          ".starNode[role='button'][tabindex='0']",
        );
        ok((await starNodes.count()) >= 1);
        await starNodes.first().focus();
        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("Enter");

        // 3) Long form dirty guard + field-level validation with focus
        await page.getByRole("button", { name: "发起议题" }).click();
        const dlg = page.getByRole("dialog");
        await dlg.waitFor({ timeout: 5000 });
        // Submit empty -> field-level invalid class & focused first invalid input
        await dlg.getByRole("button", { name: "发布议题" }).click();
        ok((await dlg.locator(".field-invalid").count()) >= 1);
        ok((await dlg.locator(".field-error").count()) >= 1);
        // Edit a field, press Escape -> dirty confirmation appears instead of losing data
        await dlg.getByLabel(/议题标题/).fill("测试脏表单防误丢草稿");
        await page.keyboard.press("Escape");
        await dlg.getByTestId("dirty-confirm").waitFor({ timeout: 3000 });
        await dlg.getByRole("button", { name: "继续编辑" }).click();
        eq(
          await dlg.getByLabel(/议题标题/).inputValue(),
          "测试脏表单防误丢草稿",
        );
        await page.keyboard.press("Escape");
        await dlg.getByRole("button", { name: "确认放弃" }).click();
        await dlg.waitFor({ state: "hidden", timeout: 3000 });

        // 4) Navigate to knowledge page -> title updates, multi-select filter can toggle add & remove
        await page.getByRole("button", { name: "经验库" }).click();
        await page.waitForFunction(() => document.title.includes("经验库"));
        const kindsSel = page.getByLabel("全部类型");
        await kindsSel.selectOption("fact");
        ok(
          (await page
            .getByRole("button", { name: "移除筛选 事实" })
            .count()) === 1,
        );
        await kindsSel.selectOption("fact");
        ok(
          (await page
            .getByRole("button", { name: "移除筛选 事实" })
            .count()) === 0,
        );

        // 5) Semantic status chip color separation (blocked/withdrawn red vs disputed amber vs ok mint)
        const colors = await page.evaluate(() => {
          const out: Record<string, { bg: string; color: string }> = {};
          for (const cls of ["ok", "disputed", "blocked", "superseded"]) {
            const el = document.createElement("span");
            el.className = "chip " + cls;
            document.body.appendChild(el);
            const cs = getComputedStyle(el);
            out[cls] = { bg: cs.backgroundColor, color: cs.color };
            el.remove();
          }
          const btn = document.createElement("button");
          btn.disabled = true;
          document.body.appendChild(btn);
          const cursor = getComputedStyle(btn).cursor;
          btn.remove();
          return {
            ok: out.ok,
            disputed: out.disputed,
            blocked: out.blocked,
            superseded: out.superseded,
            cursor,
          };
        });
        eq(colors.cursor, "not-allowed");
        ok(
          colors.blocked.bg !== colors.superseded.bg,
          "blocked 与 superseded 须有明显配色区分",
        );
        ok(
          colors.blocked.bg !== colors.disputed.bg,
          "blocked（红）与 disputed（琥珀）须区分",
        );
        ok(
          colors.ok.bg !== colors.disputed.bg,
          "ok（绿）与 disputed（琥珀）须区分",
        );

        // 6) Mobile viewport defaults StarMap to readable list view
        const mob = await s.login("ops");
        try {
          await mob.setViewportSize({ width: 390, height: 844 });
          await mob.reload();
          await mob.getByTestId("community-starmap").waitFor({ timeout: 6000 });
          ok(
            (await mob
              .locator(".starListCard[role='button'][tabindex='0']")
              .count()) >= 1,
          );
        } finally {
          await mob.close();
        }

        // 7) Skip link focuses and scrolls to the existing main container without
        //    changing page title/content/URL/history on a filtered list, a topic
        //    detail and a fixed revision page (keyboard Enter and mouse click).
        const revSeries = (await read((st) => st.claims[seedData.claim]))
          .series as string;
        type SkipContext = {
          label: string;
          hash: string;
          ready: () => Promise<void>;
        };
        const skipContexts: SkipContext[] = [
          {
            label: "带筛选的经验列表",
            hash: "#knowledge?kinds=fact",
            ready: async () => {
              await page.waitForFunction(
                () =>
                  document.title.includes("经验库") &&
                  location.hash.includes("kinds=fact"),
                undefined,
                { timeout: 10000 },
              );
              await page
                .getByRole("button", { name: "移除筛选 事实" })
                .waitFor({ timeout: 10000 });
              await page
                .locator('main#main-content [aria-label="经验候选列表"]')
                .waitFor({ timeout: 10000 });
            },
          },
          {
            label: "议题详情",
            hash: "#topics?topic=" + encodeURIComponent(seedData.topic),
            ready: async () => {
              await page.waitForFunction(
                () => document.title.includes("· 议题 ·"),
                undefined,
                { timeout: 10000 },
              );
              await page
                .locator("main#main-content h1")
                .waitFor({ timeout: 10000 });
            },
          },
          {
            label: "固定版本经验页",
            hash: "#k/" + encodeURIComponent(revSeries) + "/revisions/1",
            ready: async () => {
              await page.waitForFunction(
                () => document.title.includes("· 经验 ·"),
                undefined,
                { timeout: 10000 },
              );
              await page
                .getByTestId("knowledge-landing")
                .waitFor({ timeout: 10000 });
            },
          },
        ];
        const skipSnapshot = () =>
          page.evaluate(() => {
            const main = document.getElementById("main-content")!;
            const active = document.activeElement as HTMLElement | null;
            return {
              href: location.href,
              hash: location.hash,
              path: location.pathname,
              title: document.title,
              history: history.length,
              heading: main.querySelector("h1, h2")?.textContent?.trim() || "",
              text: main.innerText,
              mainTop: main.getBoundingClientRect().top,
              activeId: active?.id || "",
              activeTag: active?.tagName || "",
              activeClass: active?.className || "",
              activeInMain:
                !!active && active !== main && main.contains(active),
              activeInteractive:
                !!active &&
                (["BUTTON", "A", "INPUT", "SELECT", "TEXTAREA"].includes(
                  active.tagName,
                ) ||
                  active.getAttribute("tabindex") === "0"),
            };
          });
        const openSkipContext = async (ctx: SkipContext) => {
          await page.goto(s.origin + "/" + ctx.hash);
          await page.reload();
          await ctx.ready();
          await page.locator(".progress").waitFor({ state: "hidden" });
        };
        const expectSkipLanded = async (
          ctx: SkipContext,
          mode: string,
          before: Awaited<ReturnType<typeof skipSnapshot>>,
        ) => {
          await page.waitForFunction(
            () => document.activeElement?.id === "main-content",
            undefined,
            { timeout: 3000 },
          );
          const after = await skipSnapshot();
          eq(
            after.activeId,
            "main-content",
            `${ctx.label}（${mode}）应聚焦正文容器`,
          );
          eq(
            after.activeTag,
            "MAIN",
            `${ctx.label}（${mode}）焦点应为正文容器`,
          );
          eq(after.href, before.href, `${ctx.label}（${mode}）URL 不得改变`);
          eq(after.path, before.path, `${ctx.label}（${mode}）路径不得改变`);
          eq(
            after.hash,
            before.hash,
            `${ctx.label}（${mode}）地址片段不得改变`,
          );
          ok(
            after.hash !== "#main-content" &&
              !after.hash.includes("main-content"),
            `${ctx.label}（${mode}）不得写入 #main-content 片段`,
          );
          eq(
            after.title,
            before.title,
            `${ctx.label}（${mode}）页面标题不得改变`,
          );
          ok(after.title.length > 0, `${ctx.label}（${mode}）标题应保持有效`);
          eq(
            after.heading,
            before.heading,
            `${ctx.label}（${mode}）页面标题文本不得改变`,
          );
          eq(
            after.text,
            before.text,
            `${ctx.label}（${mode}）正文内容不得改变`,
          );
          eq(
            after.history,
            before.history,
            `${ctx.label}（${mode}）不得新增历史记录`,
          );
          ok(
            after.mainTop <= 80,
            `${ctx.label}（${mode}）正文容器应滚动到视口`,
          );
          await page.keyboard.press("Tab");
          const tabbed = await skipSnapshot();
          ok(
            tabbed.activeInMain && tabbed.activeInteractive,
            `${ctx.label}（${mode}）下一次 Tab 应进入正文内可交互元素，实际为 ${tabbed.activeTag}.${tabbed.activeClass}`,
          );
        };
        for (const ctx of skipContexts) {
          // Keyboard: first Tab reaches the skip link (visible while focused), Enter activates it.
          await openSkipContext(ctx);
          await page.evaluate(() => {
            (document.activeElement as HTMLElement | null)?.blur();
            window.scrollTo(0, document.documentElement.scrollHeight);
          });
          await page.keyboard.press("Tab");
          const focused = await page.evaluate(() => {
            const el = document.activeElement as HTMLElement | null;
            return {
              skip: !!el && el.classList.contains("skip-link"),
              top: el ? el.getBoundingClientRect().top : -1,
            };
          });
          ok(focused.skip, `${ctx.label}：Tab 应首先聚焦「跳到正文内容」`);
          const visibleTop = await page
            .waitForFunction(
              () => {
                const el = document.activeElement as HTMLElement | null;
                return (
                  !!el &&
                  el.classList.contains("skip-link") &&
                  el.getBoundingClientRect().top >= 0
                );
              },
              undefined,
              { timeout: 2000 },
            )
            .then(() =>
              page.evaluate(
                () =>
                  (
                    document.activeElement as HTMLElement
                  ).getBoundingClientRect().top,
              ),
            );
          ok(
            visibleTop >= 0,
            `${ctx.label}：键盘聚焦时跳转链接应可见（保留原焦点可见样式）`,
          );
          const keyboardBefore = await skipSnapshot();
          await page.keyboard.press("Enter");
          await expectSkipLanded(ctx, "键盘 Enter", keyboardBefore);

          // Mouse: clicking the visible skip link follows the same path.
          await openSkipContext(ctx);
          await page.keyboard.press("Tab");
          const skipLink = page.locator("a.skip-link");
          ok(
            await skipLink.evaluate(
              (el) =>
                el.classList.contains("skip-link") &&
                el.matches(":focus-visible") &&
                getComputedStyle(el).pointerEvents !== "none",
            ),
            `${ctx.label}：可见状态下跳转链接应可点击`,
          );
          const mouseBefore = await skipSnapshot();
          await skipLink.click();
          await expectSkipLanded(ctx, "鼠标点击", mouseBefore);
        }
      } finally {
        await page.close();
      }
    },
  );
} finally {
  await s.stop();
}

writeFileSync(
  ".artifacts/protocol-upgrades.json",
  JSON.stringify(results, null, 2),
);
const failed = results.filter((r) => !r.passed).map((r) => r.id);
console.log("protocol-upgrades checked", results.length, "failed", failed);
eq(failed.length, 0);
