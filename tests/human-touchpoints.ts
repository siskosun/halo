import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import type { Obj } from "../packages/domain/model.ts";
import {
  planSimilarTopicMerges,
  mergeSimilarIndexTopics,
} from "../packages/domain/community.ts";
import { safeReturnTo } from "../packages/adapters/identity.ts";
import { reads } from "../packages/contracts/actions.ts";
import { displayLabel } from "../packages/contracts/status-labels.ts";

process.env.WB_SHARE_MODE = "light";
const s = await sandbox({ shareMode: "light" });

async function tokenFor(
  uid: string,
  task: string,
  abilities: string[],
  commonsOnly = false,
  publishSpaces?: string[],
) {
  const r = await s.api(
    uid,
    "delegate",
    {
      task,
      agent: "ht-agent-" + uid,
      expires: Date.now() + 3600000,
      abilities,
      autonomous: false,
      ...(commonsOnly ? { commonsOnly: true } : {}),
      ...(publishSpaces ? { publishSpaces } : {}),
    },
    true,
  );
  return r.token as string;
}

const httpOk = async (tk: string, op: string, b: Obj = {}) => {
  const r = await s.http(tk, op, b);
  assert.equal(
    r.status,
    200,
    `${op} failed ${r.status}: ${JSON.stringify(r.body)}`,
  );
  return r.body;
};

const SHARE_ABILITIES = [
  "home",
  "capture_draft",
  "update_draft",
  "list_drafts",
  "share_experience",
  "withdraw_experience",
  "request_status",
];

const draftPayload = (taskId: string, bodyText: string) => ({
  task: taskId,
  kind: "method",
  body: bodyText,
  limits: "仅适用于 Node.js 22 构建脚本在测试工作目录中的核对",
  verify: "在同一环境重新执行构建脚本并对比产物摘要",
  trigger: "构建工具版本升级时复查",
  checkGuide: ["分别记录两次构建输出的文件摘要"],
  capsule: {
    template: "method",
    methodLevel: "practice",
    subtopic: "构建与工具链",
    stack: "Node.js 22",
    symptom: "不同工作目录下两次构建的产物摘要存在差异",
    deadEnds: [],
    details: "先清理构建缓存并固定工作目录，再连续执行两次打包并对比输出摘要。",
    decontextualized: true,
  },
});

let nSeq = 0;
async function setupDraftAndShare(uid: string, tag: string) {
  const t = await s.api(
    uid,
    "create_task",
    {
      product: "ENG-COMMON",
      release: "通用",
      title: "人类触点测试任务 " + tag,
    },
    true,
  );
  const tk = await tokenFor(uid, t.id, SHARE_ABILITIES, true, ["ENG-COMMON"]);
  const draftBody = `固定构建目录并清理缓存可消除构建摘要差异样本${tag}${++nSeq}`;
  const draft = await httpOk(
    tk,
    "capture_draft",
    draftPayload(t.id, draftBody),
  );
  const pub = await httpOk(tk, "share_experience", {
    task: t.id,
    id: draft.id,
    revision: draft.revision ?? 1,
  });
  assert.equal(pub.state, "shared", JSON.stringify(pub));

  const onlyText = `仅留私稿不发布样本${tag}${++nSeq}`;
  const draftOnly = await httpOk(
    tk,
    "capture_draft",
    draftPayload(t.id, onlyText),
  );
  return {
    uid,
    taskId: t.id,
    token: tk,
    draftOnlyId: draftOnly.id as string,
    draftOnlyBody: onlyText,
    shareId: pub.id as string,
    series: pub.series as string,
    shareBody: draftBody,
  };
}
async function loginWeb(
  uid: string,
  viewport: { width: number; height: number } = { width: 1280, height: 900 },
  deviceScaleFactor = 1,
) {
  const page = await s.browser.newPage({ viewport, deviceScaleFactor });
  await page.goto(s.origin + "/");
  const name = s.base.people[uid].name as string;
  await page
    .getByRole("button", { name: new RegExp(name) })
    .first()
    .click();
  await page.locator("main#main-content").waitFor({ timeout: 20000 });
  await page.evaluate(async () => {
    sessionStorage.setItem(
      "contract-test-csrf",
      (await (await fetch("/auth/session")).json()).identity.csrf,
    );
  });
  return page;
}

async function pollUntil(fn: () => Promise<boolean>, ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail("pollUntil timed out");
}

const results: { id: string; name: string; ok: boolean; error?: string }[] = [];
async function check(id: string, name: string, fn: () => Promise<void>) {
  await s.reset();
  try {
    await fn();
    results.push({ id, name, ok: true });
    console.log("OK  ", id, name);
  } catch (e: any) {
    results.push({ id, name, ok: false, error: e?.stack || String(e) });
    console.error("FAIL", id, name, "\n", e?.stack || e);
  }
}

try {
  await check(
    "HT-87",
    "锦囊私稿保留、替换与清空在刷新、失败重试和入库时保持一致",
    async () => {
      const t = await s.api(
        "ops",
        "create_task",
        { product: "ENG-COMMON", release: "通用", title: "验证私稿结果" },
        true,
      );
      const tk = await tokenFor("ops", t.id, SHARE_ABILITIES, true, [
        "ENG-COMMON",
      ]);
      const old = "修正前摘要不同，修正后两次摘要相同";
      for (const [tag, result] of [
        ["保留", old],
        ["替换", "三个工作目录下摘要一致"],
        ["清除", ""],
        ["排障", ""],
      ]) {
        const legacy = tag === "排障";
        const input = draftPayload(
          t.id,
          "固定构建目录可以避免重复构建时输出摘要变化样本" + tag,
        );
        const capsule: Obj = {
          ...input.capsule,
          methodLevel: "tested",
          beforeAfter: old,
        };
        if (legacy) {
          delete capsule.template;
          delete capsule.methodLevel;
          capsule.deadEnds = ["只清理缓存仍有差异"];
        }
        const draft = await httpOk(tk, "capture_draft", { ...input, capsule });
        const page = await loginWeb("ops");
        page.setDefaultTimeout(6000);
        try {
          const open = page
            .getByTestId("home-drafts")
            .getByRole("button", { name: "核对并提交" });
          const level = page.locator("dialog [name=capsule_methodLevel]");
          const before = page.locator("dialog [name=capsule_beforeAfter]");
          const details = page.locator("dialog [name=capsule_details]");
          const dead = page.locator("dialog [name=capsule_deadEnds]");
          const submit = page.locator("dialog footer button.primary");
          const writes: Obj[] = [];
          page.on("request", (r) => {
            if (r.url().endsWith("/api/promote_draft"))
              writes.push(r.postDataJSON());
          });
          await open.click();
          assert.equal(await before.inputValue(), old);
          if (legacy) {
            await details.fill("");
            await dead.fill("");
            await submit.click();
            await page
              .getByText("请填写已排除方向", { exact: false })
              .waitFor();
            await dead.fill("改变打包时间仍有差异");
          } else {
            assert.equal(await dead.count(), 0);
            if (!result) {
              await before.fill("");
              await submit.click();
              await page.getByText("请填写实测结果").waitFor();
              await level.selectOption("practice");
            }
          }
          assert.equal(writes.length, 0);
          if (result !== old) await before.fill(result);
          else await details.fill(input.capsule.details + "再次复核。");
          page.once("dialog", (d) => d.accept());
          await page.reload();
          await open.click();
          await page.locator("dialog .draft-restore").waitFor();
          assert.equal(await before.inputValue(), result);
          if (legacy) assert.equal(await details.inputValue(), "");
          else
            assert.equal(
              await level.inputValue(),
              result ? "tested" : "practice",
            );
          await page.route(
            "**/api/promote_draft",
            (r) => r.fulfill({ status: 400, json: {} }),
            { times: 1 },
          );
          await submit.click();
          await page.locator("dialog .err-banner").waitFor();
          assert.equal(await before.inputValue(), result);
          const response = page.waitForResponse("**/api/promote_draft");
          await submit.click();
          const res = await response;
          const body = await res.json();
          assert.equal(res.status(), 200, JSON.stringify(body));
          await before.waitFor({ state: "detached" });
          assert.equal(writes.length, 2);
          const saved = await s.read((st) => st.claims[body.id]?.capsule);
          for (const cap of [writes[0].capsule, writes[1].capsule, saved]) {
            assert.equal(cap.beforeAfter, result || undefined);
            assert.equal(cap.template, capsule.template);
            assert.deepEqual(
              cap.deadEnds,
              legacy ? ["改变打包时间仍有差异"] : [],
            );
            if (legacy) assert.equal(cap.details, undefined);
            else assert.equal(cap.methodLevel, result ? "tested" : "practice");
          }
          assert.ok(await s.read((st) => !st.drafts[draft.id]));
        } finally {
          await page.close();
        }
      }
    },
  );

  await check(
    "HT-53A",
    "延迟重验锁住导航、抽屉和表单，按议题恢复草稿与焦点",
    async () => {
      const task = await s.api(
        "ops",
        "create_task",
        {
          product: "ENG-COMMON",
          release: "通用",
          title: "切换议题回归",
        },
        true,
      );
      const titles = [
        "编译和构建脚本的输出摘要如何核验？",
        "排查设备加载差异需要哪些样本？",
      ];
      for (const title of titles)
        await s.api(
          "ops",
          "ask",
          {
            task: task.id,
            title,
            body: title + "希望同事分享可以复现的核对步骤和操作记录。",
            depts: [s.base.people.ops.dept],
            functions: ["测试与调试"],
            subtopic: "测试与调试",
          },
          true,
        );
      const page = await loginWeb("ops");
      page.setDefaultTimeout(6000);
      const bar = page.locator(".recheck-bar");
      const nav = page.locator('.rail [aria-label="社区议题"]');
      const share = page.locator(".topShareBtn");
      const body = page.locator('dialog [name="body"]');
      const shape = page.locator('dialog [name="template"]');
      const visibility = (hidden: boolean) =>
        page.evaluate((value) => {
          Object.defineProperty(document, "hidden", {
            configurable: true,
            value,
          });
          document.dispatchEvent(new Event("visibilitychange"));
        }, hidden);
      const visit = async (title: string) => {
        await nav.click();
        await page.locator(".topic", { hasText: title }).first().click();
        await page.getByRole("heading", { name: title }).waitFor();
      };
      const reload = async () => {
        page.once("dialog", (d) => d.accept());
        await page.reload();
        await page.getByRole("heading", { name: titles[0] }).waitFor();
      };
      const writes: string[] = [];
      page.on("request", (r) => {
        if (r.url().includes("/api/") && r.postDataJSON()?.request)
          writes.push(r.url());
      });
      // 在拦截器真正接管请求后才切换下一轮，避免连续注册的一次性路由拦错请求。
      const gates: (() => Promise<void>)[] = [];
      await page.route("**/api/home", async (route) => {
        await gates.shift()?.();
        await route.continue().catch(() => {});
      });
      const pause = async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const started = new Promise<void>((resolve) => {
          gates.push(() => {
            resolve();
            return gate;
          });
        });
        await visibility(true);
        await visibility(false);
        await Promise.race([
          started,
          page.waitForTimeout(6000).then(() => assert.fail("未触发核验请求")),
        ]);
        await bar.waitFor();
        return release;
      };
      const clickAt = async (el: typeof nav) => {
        const box = await el.boundingBox();
        assert.ok(box);
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
      };
      try {
        await page
          .locator('select[aria-label="当前任务"]')
          .selectOption(task.id);
        await visit(titles[0]);
        await share.click();
        const defaultShape = await shape.inputValue();
        await shape.selectOption("troubleshooting");
        await body.fill("议题甲未提交内容");
        await page.screenshot({ path: ".artifacts/recheck-form-before.png" });
        const stale = await pause();
        const resume = await pause();
        stale();
        await page.screenshot({ path: ".artifacts/recheck-form-during.png" });
        await page.keyboard.press("Escape");
        assert.ok(await bar.isVisible(), "Esc 不能关闭重验提示");
        await page.keyboard.press("Tab");
        await page.keyboard.press("Enter");
        await clickAt(nav);
        assert.ok(await bar.isVisible());
        assert.equal(
          await page.locator(".shell").evaluate((e) => e.hasAttribute("inert")),
          true,
        );
        assert.equal(
          await page.locator('[data-testid="dirty-confirm"]').count(),
          0,
        );
        assert.deepEqual(writes, []);
        resume();
        await bar.waitFor({ state: "hidden" });
        assert.equal(await body.inputValue(), "议题甲未提交内容");
        assert.equal(await shape.inputValue(), "troubleshooting");
        assert.ok(await body.evaluate((e) => e === document.activeElement));
        await page.screenshot({ path: ".artifacts/recheck-form-after.png" });
        await reload();
        await share.focus();
        const unlock = await pause();
        await clickAt(nav);
        await clickAt(share);
        await page.keyboard.press("Enter");
        assert.equal(await body.count(), 0);
        unlock();
        await bar.waitFor({ state: "hidden" });
        assert.ok(await share.evaluate((e) => e === document.activeElement));
        const taskSelect = page.locator('select[aria-label="当前任务"]');
        const product = page.locator('dialog [name="product"]');
        await taskSelect.selectOption("new");
        const alt = await product
          .locator('option:not([value="ENG-COMMON"])')
          .first()
          .getAttribute("value");
        assert.ok(alt);
        await product.selectOption(alt);
        await reload();
        await visit(titles[1]);
        await taskSelect.selectOption("new");
        assert.equal(await product.inputValue(), "ENG-COMMON");
        await page.keyboard.press("Escape");
        await share.click();
        assert.equal(await body.inputValue(), "");
        assert.equal(await shape.inputValue(), defaultShape);
        await body.fill("议题乙未提交内容");
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "确认放弃" }).click();
        await visit(titles[0]);
        await share.click();
        assert.equal(await body.inputValue(), "议题甲未提交内容");
        assert.equal(await shape.inputValue(), "troubleshooting");
        await page.locator("dialog [name=deadEnds]").waitFor();
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "确认放弃" }).click();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByRole("button", { name: "展开菜单" }).click();
        await nav.focus();
        await page.screenshot({ path: ".artifacts/recheck-drawer-before.png" });
        const restoreDrawer = await pause();
        await page.screenshot({ path: ".artifacts/recheck-drawer-during.png" });
        await clickAt(nav);
        await page.keyboard.press("Escape");
        restoreDrawer();
        await bar.waitFor({ state: "hidden" });
        assert.ok(await nav.evaluate((e) => e === document.activeElement));
        await page.screenshot({ path: ".artifacts/recheck-drawer-after.png" });
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "补充证据" }).click();
        await body.fill("失效前的证据");
        await page.clock.install();
        const late = await pause();
        await page.clock.fastForward(21000);
        await bar.getByRole("button", { name: "重新核验" }).waitFor();
        const response = page.waitForResponse("**/api/home");
        late();
        await response;
        assert.ok(await bar.isVisible());
        assert.equal(
          await body.evaluate((e) => e.closest("dialog")?.inert),
          true,
        );
        await bar.getByRole("button", { name: "重新核验" }).click();
        await bar.waitFor({ state: "hidden" });
        assert.equal(await body.inputValue(), "失效前的证据");
        assert.ok(await body.evaluate((e) => e === document.activeElement));
        await page.route("**/api/home", (r) =>
          r.fulfill({ status: 401, json: {} }),
        );
        await visibility(true);
        await visibility(false);
        await page.locator(".login").waitFor();
        assert.equal(await body.count(), 0);
        assert.deepEqual(writes, []);
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-54",
    "短回复断网重验、草稿隔离与恢复、配额失败仍可提交",
    async () => {
      const task = await s.api(
        "ops",
        "create_task",
        {
          product: "ENG-COMMON",
          release: "通用",
          title: "短回复恢复",
        },
        true,
      );
      const titles = ["如何验证缓存清理效果？", "如何比较不同设备的构建时间？"];
      for (const title of titles)
        await s.api(
          "ops",
          "ask",
          {
            task: task.id,
            title,
            body: title + "请分享可复现的核对步骤和操作记录。",
            depts: [s.base.people.ops.dept],
            functions: ["测试与调试"],
            subtopic: "测试与调试",
          },
          true,
        );
      const page = await loginWeb("ops");
      page.setDefaultTimeout(6000);
      const reply = page.getByRole("button", { name: "回复议题" });
      const body = page.locator('dialog [name="body"]');
      const submit = page.locator("dialog footer button.primary");
      const bar = page.locator(".recheck-bar");
      const retry = bar.getByRole("button", { name: "重新核验" });
      const visit = async (title: string) => {
        await page.locator('.rail [aria-label="社区议题"]').click();
        await page.locator(".topic", { hasText: title }).first().click();
        await reply.click();
      };
      const draft = "请先记录构建耗时并在清空缓存后再次对比。";
      const writes: { request: string; body: string }[] = [];
      page.on("request", (r) => {
        if (r.url().endsWith("/api/reply")) writes.push(r.postDataJSON());
      });
      try {
        await page
          .locator('select[aria-label="当前任务"]')
          .selectOption(task.id);
        await visit(titles[0]);
        await body.fill(draft);
        for (const width of [1280, 390]) {
          await page.setViewportSize({ width, height: 844 });
          await page.route(
            "**/api/read_thread",
            (r) =>
              width === 390
                ? r.abort("internetdisconnected")
                : r.fulfill({ status: 503, json: {} }),
            { times: 1 },
          );
          await page.evaluate(() =>
            document.dispatchEvent(new Event("visibilitychange")),
          );
          await retry.waitFor();
          assert.ok(await retry.evaluate((e) => e === document.activeElement));
          assert.match(await bar.innerText(), /输入仍在/);
          assert.equal(
            await body.evaluate((e) => e.closest("dialog")?.inert),
            true,
          );
          await page.screenshot({ path: ".artifacts/retry-" + width + ".png" });
          await page.keyboard.press("Enter");
          await bar.waitFor({ state: "hidden" });
          assert.equal(await body.inputValue(), draft);
          assert.ok(await body.evaluate((e) => e === document.activeElement));
          assert.equal(writes.length, 0);
        }
        await page.setViewportSize({ width: 1280, height: 844 });
        page.once("dialog", (d) => d.accept());
        await page.reload();
        await reply.waitFor();
        await visit(titles[1]);
        assert.equal(await body.inputValue(), "");
        await page.keyboard.press("Escape");
        await visit(titles[0]);
        assert.equal(await body.inputValue(), draft);
        const reconcile = page.getByRole("button", { name: "核对是否已生效" });
        await page.route(
          "**/api/reply",
          (r) => r.abort("internetdisconnected"),
          { times: 1 },
        );
        await submit.click();
        await reconcile.waitFor();
        await body.focus();
        await page.keyboard.press("End");
        await page.keyboard.insertText("新补充段落");
        assert.equal(await body.inputValue(), draft);
        await page.keyboard.press("Control+a");
        assert.ok(
          await body.evaluate(
            (e: HTMLTextAreaElement) =>
              e.selectionStart === 0 && e.selectionEnd === e.value.length,
          ),
        );
        assert.ok(await page.locator("dialog select[name=kind]").isDisabled());
        assert.ok(
          await page.getByRole("button", { name: "清空草稿" }).isDisabled(),
        );
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "返回核对" }).click();
        assert.equal(writes.length, 1);
        assert.equal(writes[0].body, draft);
        assert.ok(writes[0].request);
        const status = page.waitForRequest("**/api/request_status");
        await reconcile.click();
        assert.equal(
          (await status).postDataJSON().requestId,
          writes[0].request,
        );
        await body.waitFor({ state: "detached" });
        assert.equal(writes.length, 2);
        assert.deepEqual(writes[1], writes[0]);
        await reply.click();
        assert.equal(await body.inputValue(), "");
        await body.fill(draft + "保留");
        page.once("dialog", (d) => d.accept());
        await page.reload();
        await reply.click();
        assert.equal(await body.inputValue(), draft + "保留");
        await page.route(
          "**/api/reply",
          (r) => r.fulfill({ status: 400, json: {} }),
          { times: 1 },
        );
        await submit.click();
        await page.locator("dialog .err-banner", { hasText: "复制" }).waitFor();
        assert.equal(writes.length, 3);
        const confirm = page.getByTestId("dirty-confirm");
        await page.keyboard.press("Escape");
        await confirm.waitFor();
        await page.keyboard.press("Escape");
        assert.ok(await confirm.isVisible());
        await page.getByRole("button", { name: "关闭", exact: true }).click();
        await page.getByRole("button", { name: "取消", exact: true }).click();
        assert.ok(await confirm.isVisible());
        await page.getByRole("button", { name: "继续编辑" }).click();
        assert.equal(await body.inputValue(), draft + "保留");
        await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "确认放弃" }).click();
        await reply.click();
        assert.equal(await body.inputValue(), "");
        await page.evaluate(() => {
          Storage.prototype.setItem = () => {
            throw new DOMException("quota", "QuotaExceededError");
          };
        });
        await body.fill(draft);
        await page.route(
          "**/api/reply",
          (r) => r.fulfill({ status: 400, json: {} }),
          { times: 1 },
        );
        await submit.click();
        await page.locator("dialog .err-banner", { hasText: "复制" }).waitFor();
        assert.equal(await body.inputValue(), draft);
        assert.equal(writes.length, 4);
        await submit.click();
        await body.waitFor({ state: "detached" });
        assert.equal(writes.length, 5);
        await reply.click();
        await body.fill("撤权前的输入");
        await page.route(
          "**/api/read_thread",
          (r) => r.fulfill({ status: 403, json: {} }),
          { times: 1 },
        );
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        await bar.getByRole("button", { name: "刷新页面" }).waitFor();
        assert.equal(await body.count(), 0);
        await page.evaluate(() =>
          document.dispatchEvent(new Event("visibilitychange")),
        );
        assert.equal(await retry.count(), 0);
        assert.ok(await bar.isVisible());
        assert.equal(writes.length, 5);
      } finally {
        await page.close();
      }
    },
  );

  await check("HT-53B", "同任务私有草稿按记录和版本隔离本地副本", async () => {
    const page = await loginWeb("ops");
    page.setDefaultTimeout(6000);
    let revision = 1;
    await page.route("**/api/home", async (route) => {
      const response = await route.fetch();
      const home = await response.json();
      home.drafts = ["甲", "乙"].map((body) => ({
        id: "draft-" + body,
        revision,
        body,
        action: "ask",
        why: "继续处理",
        fields: {
          task: home.tasks[0]?.id,
          body,
          title: "讨论",
          context: "背景",
          missing: "缺口",
          decision: "选择",
        },
      }));
      await route.fulfill({ response, json: home });
    });
    const edit = async (name: string, expected: string, value?: string) => {
      await page
        .locator("section.sheet", { hasText: "私有草稿" })
        .filter({ hasText: name })
        .getByRole("button", { name: "修改后发布" })
        .click();
      const body = page.locator('dialog [name="body"]');
      assert.equal(await body.inputValue(), expected);
      if (value) {
        await body.fill(value);
        page.once("dialog", (d) => d.accept());
        await page.reload();
      } else {
        const restored = await page
          .locator("dialog .draft-restore")
          .isVisible();
        await page.keyboard.press("Escape");
        if (restored)
          await page.getByRole("button", { name: "确认放弃" }).click();
      }
    };
    try {
      await page.goto(s.origin + "/#settings");
      await edit("甲", "甲", "甲本地");
      await edit("乙", "乙", "乙本地");
      await edit("甲", "甲本地");
      revision++;
      await page.reload();
      await edit("乙", "乙");
      revision--;
      await page.reload();
      await edit("乙", "乙本地");
    } finally {
      await page.close();
    }
  });

  await check(
    "HT-01",
    "401 HTML 带登录回跳且不泄露存在性或正文，md/json 契约不变",
    async () => {
      const { series, shareBody } = await setupDraftAndShare("ops", "A");
      const htmlRes = await fetch(s.origin + "/k/" + series, {
        headers: { accept: "text/html" },
      });
      assert.equal(htmlRes.status, 401);
      assert.ok(
        String(htmlRes.headers.get("content-type")).includes("text/html"),
      );
      const html = await htmlRes.text();
      assert.ok(html.includes("next="), html);
      assert.ok(html.includes(encodeURIComponent("/k/" + series)), html);
      assert.ok(html.includes("若你不在对应权限范围内"));
      assert.ok(!html.includes(shareBody), "401 页面不得泄露卡片正文");

      const revRes = await fetch(s.origin + "/k/" + series + "/revisions/1", {
        headers: { accept: "text/html" },
      });
      assert.equal(revRes.status, 401);
      const revHtml = await revRes.text();
      assert.ok(
        revHtml.includes(encodeURIComponent("/k/" + series + "/revisions/1")),
      );

      const missing = await fetch(s.origin + "/k/WB-K-nonexistent-probe-0001", {
        headers: { accept: "text/html" },
      });
      assert.equal(
        missing.status,
        401,
        "未登录对不存在编号同样返回 401 防枚举",
      );

      const mdRes = await fetch(s.origin + "/k/" + series + ".md");
      assert.equal(mdRes.status, 401);
      assert.ok(
        String(mdRes.headers.get("content-type")).includes("text/markdown"),
      );
      const md = await mdRes.text();
      assert.ok(md.startsWith("# 需要登录") && !md.includes("<html"));

      const jsonRes = await fetch(s.origin + "/k/" + series + "?format=json");
      assert.equal(jsonRes.status, 401);
      const json = await jsonRes.json();
      assert.equal(json.error, "unavailable");
    },
  );

  await check(
    "HT-02",
    "Playwright 401 页登录后自动回到原经验链接",
    async () => {
      const { series, shareBody } = await setupDraftAndShare("ops", "B");
      const page = await s.browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      try {
        await page.goto(s.origin + "/k/" + series);
        await page.getByRole("heading", { name: "请先登录后查看" }).waitFor();
        await page.locator("a.btn").click();
        const opsName = s.base.people.ops.name as string;
        await page
          .getByRole("button", { name: new RegExp(opsName) })
          .first()
          .click();
        await page.waitForURL(
          (u) => u.pathname === "/k/" + series && !u.search.includes("next="),
          { timeout: 20000 },
        );
        await pollUntil(async () => {
          const text = await page.locator("body").innerText();
          return text.includes(shareBody.slice(0, 12));
        }, 15000);
        assert.ok(
          !(await page.locator("body").innerText()).includes("请先登录后查看"),
        );
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-03",
    "home.myShares 仅网页本人可见，网页本人撤回与越权拦截生效",
    async () => {
      const a = await setupDraftAndShare("ops", "C1");
      const b = await setupDraftAndShare("qa", "C2");

      const agentHome = await httpOk(a.token, "home");
      assert.ok(
        !("myShares" in agentHome),
        "Agent home 不携带网页 myShares 字段",
      );

      const opsHome = await s.api("ops", "home", {}, true);
      assert.ok(
        opsHome.myShares.some((x: any) => x.id === a.shareId && x.canWithdraw),
      );
      assert.ok(!opsHome.myShares.some((x: any) => x.id === b.shareId));
      assert.ok(opsHome.drafts.some((d: any) => d.id === a.draftOnlyId));

      const qaHome = await s.api("qa", "home", {}, true);
      assert.ok(qaHome.myShares.some((x: any) => x.id === b.shareId));
      assert.ok(!qaHome.myShares.some((x: any) => x.id === a.shareId));

      await assert.rejects(
        s.api(
          "ops",
          "withdraw_experience",
          {
            task: "ops-A-R7",
            id: a.shareId,
            reason: "错误任务撤回应被拒",
          },
          true,
        ),
        (e: any) => e.status === 403,
      );
      await assert.rejects(
        s.api(
          "qa",
          "withdraw_experience",
          {
            task: a.taskId,
            id: a.shareId,
            reason: "越权撤回他人分享应被拒",
          },
          true,
        ),
        (e: any) => e.status === 403 || e.status === 404,
      );

      const page = await loginWeb("ops");
      try {
        const h = await s.web(page, "home", {});
        assert.equal(h.status, 200);
        assert.ok(h.body.myShares.some((x: any) => x.id === a.shareId));
        const w = await s.web(page, "withdraw_experience", {
          task: a.taskId,
          id: a.shareId,
          reason: "本人网页 HTTP 撤回验证",
        });
        assert.equal(w.status, 200, JSON.stringify(w.body));
        assert.equal(w.body.state, "withdrawn");
        const h2 = await s.web(page, "home", {});
        assert.ok(!h2.body.myShares.some((x: any) => x.id === a.shareId));

        const search = await s.api(
          "qa",
          "search_commons",
          { query: a.shareBody },
          true,
        );
        assert.ok(!search.some((x: any) => x.series === a.series));

        const agentW = await httpOk(b.token, "withdraw_experience", {
          task: b.taskId,
          id: b.shareId,
          reason: "原 Agent 委托撤回回归验证",
        });
        assert.equal(agentW.state, "withdrawn");
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-04",
    "UI 我的发布与草稿面板：展示、二次确认删草稿、弹窗撤回与窄屏适配",
    async () => {
      const d = await setupDraftAndShare("ops", "D");
      const page = await loginWeb("ops");
      try {
        await page.goto(s.origin + "/#agents");
        const panel = page.locator('[data-testid="my-pub-drafts"]');
        await panel.waitFor({ timeout: 15000 });
        await pollUntil(async () => {
          const text = await panel.innerText();
          return (
            text.includes(d.draftOnlyBody.slice(0, 10)) &&
            text.includes(d.shareBody.slice(0, 10))
          );
        });

        const shareRow = panel.locator("article", {
          hasText: d.shareBody.slice(0, 10),
        });
        assert.ok(
          (await shareRow.locator('a[href="/k/' + d.series + '"]').count()) >=
            1,
        );
        await shareRow.getByRole("button", { name: "撤回分享" }).click();
        const dialog = page.locator("dialog[open]");
        await dialog.getByRole("button", { name: "确认撤回" }).click();
        await dialog.waitFor({ state: "hidden", timeout: 15000 });
        await pollUntil(
          async () =>
            (await s.read((st) => st.claims[d.shareId]?.state)) === "withdrawn",
        );

        const draftRow = panel.locator("article", {
          hasText: d.draftOnlyBody.slice(0, 10),
        });
        await draftRow.getByRole("button", { name: "删除草稿" }).click();
        await draftRow.getByRole("button", { name: "确认删除" }).click();
        await pollUntil(
          async () =>
            (await s.read((st) => !!st.drafts[d.draftOnlyId])) === false,
        );

        await page.setViewportSize({ width: 390, height: 844 });
        await page.waitForTimeout(200);
        const fits = await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth + 1,
        );
        assert.ok(fits, "移动端宽度下页面不应横向溢出");
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-05",
    "授权页后果说明与接入页 /skill.md 链接可见",
    async () => {
      const page = await loginWeb("ops");
      try {
        await page.goto(s.origin + "/#settings");
        const skillLink = page.locator('.guideBox a[href="/skill.md"]');
        await skillLink.first().waitFor({ timeout: 15000 });
        const mdHead = await page.request.get(s.origin + "/skill.md");
        assert.equal(mdHead.status(), 200);

        await page
          .locator("summary", { hasText: "高级接入 · 手动生成令牌" })
          .click();
        await page.locator("button", { hasText: "生成接入令牌" }).click();
        const dialog = page.locator("dialog.manualGrant");
        await dialog.waitFor();
        await dialog.locator(".grantRevokeNote").waitFor();
        assert.ok(
          (await dialog.locator(".grantRevokeNote").innerText()).includes(
            "不会自动撤回已经发布的分享",
          ),
        );

        await dialog.getByRole("button", { name: /公共经验分享/ }).click();
        await dialog
          .getByRole("button", { name: "仅公共工坊", exact: true })
          .click();
        await dialog.locator(".grantConsequences").waitFor();
        const text = await dialog.locator(".grantConsequences").innerText();
        assert.ok(text.includes("开启直发后的后果与边界"));
        assert.ok(text.includes("我的发布与草稿"));
        await dialog.getByRole("button", { name: "取消" }).click();
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-06",
    "含 subtopic 的长表单自动保存草稿、刷新恢复且跨任务隔离",
    async () => {
      const t1 = await s.api(
        "ops",
        "create_task",
        {
          product: "ENG-COMMON",
          release: "通用",
          title: "草稿隔离任务一",
        },
        true,
      );
      const t2 = await s.api(
        "ops",
        "create_task",
        {
          product: "ENG-COMMON",
          release: "通用",
          title: "草稿隔离任务二",
        },
        true,
      );
      const page = await loginWeb("ops");
      const selTask = page.locator('select[aria-label="当前任务"]');
      const openCreate = async () => {
        await page
          .getByRole("button", { name: "登记公开求助", exact: true })
          .first()
          .click();
        const dlg = page.locator("dialog[open]");
        await dlg.locator('[name="brief"]').waitFor();
        return dlg;
      };
      try {
        await page.goto(s.origin + "/#coop");
        await selTask.waitFor({ timeout: 15000 });
        await selTask.selectOption(t1.id);
        await page.waitForTimeout(800);

        const dlg1 = await openCreate();
        await dlg1.locator('[name="brief"]').fill("草稿隔离测试题面甲");
        await page.waitForTimeout(200);

        const savedKeys = await page.evaluate(() =>
          Object.keys(sessionStorage).filter((k) =>
            k.startsWith("wb-form-draft:"),
          ),
        );
        assert.ok(
          savedKeys.some((k) => k.includes(t1.id)),
          "带 subtopic 的长表单也应写入带任务作用域的草稿键: " +
            JSON.stringify(savedKeys),
        );

        page.once("dialog", (d) => d.accept().catch(() => {}));
        await page.reload();
        await page.locator('select[aria-label="当前任务"]').selectOption(t1.id);
        await page.waitForTimeout(800);
        const dlgAfter = await openCreate();
        assert.equal(
          await dlgAfter.locator('[name="brief"]').inputValue(),
          "草稿隔离测试题面甲",
        );
        await dlgAfter.getByText("已恢复上次未提交的本地草稿").waitFor();

        await dlgAfter
          .locator("footer")
          .getByRole("button", { name: "取消" })
          .click();
        await dlgAfter.getByRole("button", { name: "确认放弃" }).click();
        await page
          .locator("dialog[open]")
          .waitFor({ state: "hidden", timeout: 10000 });

        await page.locator('select[aria-label="当前任务"]').selectOption(t2.id);
        await page.waitForTimeout(800);
        const dlg2 = await openCreate();
        assert.equal(
          await dlg2.locator('[name="brief"]').inputValue(),
          "",
          "不同任务的草稿不应互相串入",
        );
      } finally {
        await page.close();
      }
    },
  );
  await check(
    "HT-07",
    "Agent 卡片头部间距、字形与胶囊对齐及多宽度无溢出几何回归",
    async () => {
      await s.api("ops", "manage_agent", {
        action: "create",
        nickname: "星火长昵称测试身份号",
        domains: ["研发"],
      });
      const page = await loginWeb("ops", { width: 1280, height: 900 }, 2);
      try {
        await page.goto(s.origin + "/#agents");
        const section = page.locator("section.agentSection").first();
        await section
          .locator(".agentCard .agentNameRow")
          .first()
          .waitFor({ timeout: 15000 });

        for (const width of [1280, 820, 390]) {
          await page.setViewportSize({ width, height: 900 });
          await page.waitForTimeout(150);
          const m = await section.evaluate((sec) => {
            const header = sec.querySelector(":scope > header") as HTMLElement;
            const cards = Array.from(
              sec.querySelectorAll(".agentCard"),
            ) as HTMLElement[];
            const hs = getComputedStyle(header);
            return {
              headerBorder: hs.borderBottomWidth,
              headerToGrid:
                (cards[0].getBoundingClientRect().top || 0) -
                header.getBoundingClientRect().bottom,
              pageFits:
                document.documentElement.scrollWidth <= window.innerWidth + 1,
              cards: cards.map((c) => {
                const cb = c.getBoundingClientRect();
                const hb = (
                  c.querySelector(".agentHead") as HTMLElement
                ).getBoundingClientRect();
                const nb = (
                  c.querySelector(".agentNameRow") as HTMLElement
                ).getBoundingClientRect();
                const sb = (
                  c.querySelector(".agentName") as HTMLElement
                ).getBoundingClientRect();
                const chipB = (
                  c.querySelector(".agentNameRow .chip") as HTMLElement
                ).getBoundingClientRect();
                const smallB = (
                  c.querySelector(".agentMeta") as HTMLElement
                ).getBoundingClientRect();
                return {
                  headH: hb.height,
                  chipH: chipB.height,
                  centerDiff: Math.abs(
                    (sb.top + sb.bottom) / 2 - (chipB.top + chipB.bottom) / 2,
                  ),
                  nameToMeta: smallB.top - nb.bottom,
                  nameOverlapsChip: sb.right > chipB.left + 0.5,
                  chipWithinCard: chipB.right <= cb.right,
                  smallWithinCard:
                    smallB.right <= cb.right + 0.5 && smallB.left >= cb.left,
                  metricsOk: Array.from(
                    c.querySelectorAll(".agentMetrics > div"),
                  ).every((cell) => {
                    const label = cell.querySelector("small")!;
                    return (
                      label.getBoundingClientRect().height <= 18 &&
                      cell.scrollWidth <= cell.clientWidth + 1
                    );
                  }),
                };
              }),
            };
          });
          assert.equal(
            m.headerBorder,
            "0px",
            `宽度 ${width} 不应再有通栏分隔线`,
          );
          assert.ok(
            m.headerToGrid >= 10 && m.headerToGrid <= 14,
            `标题与卡片区间距应在 12px 左右，实测 ${m.headerToGrid}`,
          );
          assert.ok(m.pageFits, `宽度 ${width} 页面不应横向溢出`);
          for (const c of m.cards) {
            assert.ok(c.chipH <= 23, `胶囊高度应收紧，实测 ${c.chipH}`);
            assert.ok(
              c.centerDiff <= 1,
              `昵称与胶囊中心差应≤1px，实测 ${c.centerDiff}`,
            );
            assert.ok(
              c.nameToMeta >= 2 && c.nameToMeta <= 5,
              `昵称行与副标题间距应在 3px 左右，实测 ${c.nameToMeta}`,
            );
            assert.ok(!c.nameOverlapsChip, "昵称不应与胶囊重叠");
            assert.ok(
              c.chipWithinCard && c.smallWithinCard,
              "卡片内容不应超出卡片边界",
            );
            assert.ok(c.metricsOk, "指标标签不应单字折行或横向溢出");
            if (width >= 1280)
              assert.ok(c.headH < 48, `桌面卡片头部应紧凑，实测 ${c.headH}`);
          }

          if (width === 1280) {
            await section.screenshot({
              path: ".artifacts/agent-card-fixed-1280@2x.png",
            });
          } else if (width === 390) {
            await section.screenshot({
              path: ".artifacts/agent-card-fixed-390.png",
            });
          }
        }
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-08",
    "我的发布与草稿宽屏等宽双列、长标题分行与按钮不挤压文字几何回归",
    async () => {
      const t = await s.api(
        "ops",
        "create_task",
        {
          product: "ENG-COMMON",
          release: "通用",
          title: "发布与草稿排版测试任务",
        },
        true,
      );
      const tk = await tokenFor("ops", t.id, SHARE_ABILITIES, true, [
        "ENG-COMMON",
      ]);
      const longTitle =
        "MCP 重新授权后，旧连接可能仍显示原权限，可用同一账号的新连接对照验证。";
      const longDraft =
        "草稿区固定构建缓存与运行时版本后重复打包产物摘要一致的长标题验证样本";
      for (const body of [
        longTitle,
        "第二条已发布分享用于验证多卡片列表排版稳定不串行不重叠",
      ]) {
        const d = await httpOk(tk, "capture_draft", draftPayload(t.id, body));
        await httpOk(tk, "share_experience", {
          task: t.id,
          id: d.id,
          revision: d.revision ?? 1,
        });
      }
      await httpOk(tk, "capture_draft", draftPayload(t.id, longDraft));

      const page = await loginWeb("ops", { width: 1440, height: 960 }, 2);
      try {
        await page.goto(s.origin + "/#agents");
        const panel = page.locator('[data-testid="my-pub-drafts"]');
        await panel
          .locator(".pubDraftItem")
          .first()
          .waitFor({ timeout: 15000 });
        await pollUntil(
          async () => (await panel.locator(".pubDraftItem").count()) >= 3,
        );

        for (const width of [1600, 1280, 1024, 390]) {
          await page.setViewportSize({ width, height: 960 });
          await page.waitForTimeout(150);
          const m = await panel.evaluate((p) => {
            const cols = Array.from(
              p.querySelectorAll(".pubDraftCol"),
            ) as HTMLElement[];
            const items = Array.from(
              p.querySelectorAll(".pubDraftItem"),
            ) as HTMLElement[];
            return {
              pageFits:
                document.documentElement.scrollWidth <= window.innerWidth + 1,
              colWidths: cols.map((c) => c.getBoundingClientRect().width),
              items: items.map((it) => {
                const ir = it.getBoundingClientRect();
                const textEl = it.querySelector(".pubDraftText") as HTMLElement;
                const strong = it.querySelector(
                  ".pubDraftText strong",
                ) as HTMLElement;
                const small = it.querySelector(
                  ".pubDraftText small",
                ) as HTMLElement;
                const actions = it.querySelector(
                  ".pubDraftActions",
                ) as HTMLElement;
                const tr = textEl.getBoundingClientRect();
                const sr = strong.getBoundingClientRect();
                const smr = small.getBoundingClientRect();
                const ar = actions.getBoundingClientRect();
                const a = actions.querySelector(
                  "a",
                ) as HTMLAnchorElement | null;
                const btn = actions.querySelector(
                  "button",
                ) as HTMLButtonElement | null;
                const arLink = a ? a.getBoundingClientRect() : null;
                const brBtn = btn ? btn.getBoundingClientRect() : null;
                return {
                  itemW: ir.width,
                  textW: tr.width,
                  strongH: sr.height,
                  smallBelowStrong: smr.top >= sr.bottom - 1,
                  actionsBelowText: ar.top >= smr.bottom - 1,
                  linkNoUnderline: a
                    ? getComputedStyle(a).textDecorationLine === "none"
                    : true,
                  linkNotDefaultBlue: a
                    ? getComputedStyle(a).color !== "rgb(0, 0, 238)"
                    : true,
                  linkBtnAligned:
                    arLink && brBtn
                      ? Math.abs(arLink.height - brBtn.height) <= 1 &&
                        Math.abs(arLink.top - brBtn.top) <= 1
                      : true,
                };
              }),
            };
          });

          assert.ok(m.pageFits, `宽度 ${width} 页面不应横向溢出`);
          assert.equal(m.colWidths.length, 2);
          if (width > 1100) {
            const [w0, w1] = m.colWidths;
            assert.ok(
              Math.min(w0, w1) / Math.max(w0, w1) >= 0.92,
              `宽度 ${width} 双栏应近似等宽，实测 ${w0} vs ${w1}`,
            );
            assert.ok(
              Math.min(w0, w1) >= 320,
              `宽度 ${width} 每栏宽度应充足，实测 ${w0}, ${w1}`,
            );
          } else {
            assert.ok(
              m.colWidths[1] > m.colWidths[0] - 2 &&
                m.colWidths[0] > width * 0.7,
              `宽度 ${width} 应收为接近满宽的单列`,
            );
          }
          for (const it of m.items) {
            assert.ok(
              it.textW >= it.itemW * 0.95,
              `文字容器应占满行宽不被按钮挤压，实测 ${it.textW} / ${it.itemW}`,
            );
            assert.ok(
              it.strongH <= 75,
              `标题不应被压成竖排窄条（最多 3 行），实测高度 ${it.strongH}`,
            );
            assert.ok(it.smallBelowStrong, "标题与元信息 small 应上下分行");
            assert.ok(
              it.actionsBelowText,
              "操作按钮组应在文字下方而非同行挤压文字",
            );
            assert.ok(
              it.linkNoUnderline && it.linkNotDefaultBlue,
              "查看卡片链接应使用按钮样式而非默认蓝色下划线",
            );
            assert.ok(
              it.linkBtnAligned,
              "查看卡片链接与撤回分享按钮应等高且顶对齐",
            );
          }

          if (width === 1600) {
            await panel.screenshot({
              path: ".artifacts/pub-drafts-fixed-1600@2x.png",
            });
          } else if (width === 390) {
            await panel.screenshot({
              path: ".artifacts/pub-drafts-fixed-390.png",
            });
          }
        }
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-95",
    "许言从业务议题按当前任务定位签认结论，不发放凭证",
    async () => {
      const { topic, claim } = s.seedData;
      const task = "ops-A-R7";
      const before = await s.read((st) => st.issues);
      const page = await loginWeb("ops");
      try {
        await page.getByLabel("当前任务", { exact: true }).selectOption(task);
        await page
          .getByRole("button", { name: "社区议题", exact: true })
          .click();
        await page
          .locator(".topic", { hasText: s.base.topics[topic].title })
          .first()
          .click();
        await page.getByRole("button", { name: /查看关联经验/ }).click();
        await page
          .locator(".knowledgeList")
          .getByText("退出事件统计口径", { exact: true })
          .waitFor({ timeout: 15000 });
        assert.equal(
          await page
            .getByTestId("knowledge-task-source")
            .getAttribute("aria-pressed"),
          "true",
        );
        assert.equal(await page.locator(".knowledgeList > li").count(), 1);
        await s.shot(page, "business-topic-knowledge");
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R8");
        await page.getByText(/请选择与议题匹配的任务/).waitFor();
        assert.equal(
          await page.getByText("退出事件统计口径", { exact: true }).count(),
          0,
        );
        await page.getByRole("button", { name: "清除议题筛选" }).click();
        await page
          .locator(".knowledgeList")
          .getByText(s.base.claims[s.seedData.r8].body, { exact: true })
          .waitFor();
        assert.equal(
          await page.getByTestId("knowledge-topic-filter").count(),
          0,
        );
        assert.deepEqual(await s.read((st) => st.issues), before);
      } finally {
        await page.close();
      }
      await s.change((st) => {
        for (let i = 0; i < 55; i++) {
          const id = "unrelated-" + i;
          st.claims[id] = {
            ...structuredClone(st.claims[claim]),
            id,
            series: id,
            topic: "elsewhere",
            at: Date.now() + i,
          };
        }
      });
      const search = (extra: Obj = {}) =>
        s.api("ops", "search_knowledge", {
          task,
          topic,
          withMeta: true,
          includeBlocked: true,
          ...extra,
        });
      const all = await search({ topic: undefined });
      assert.ok(all.truncated && !all.items.some((x: Obj) => x.id === claim));
      const result = await search();
      assert.deepEqual(
        result.items.map((x: Obj) => x.id),
        [claim],
      );
      assert.equal(result.truncated, false);
      assert.equal(result.items[0].body, undefined);
      assert.equal(result.items[0].subject, "退出事件统计口径");
      const denied = (e: any) => e.status === 404 && e.message === "资料不可用";
      await assert.rejects(
        search({ task: "ops-A-R8", releases: ["R7"], includeCommons: true }),
        denied,
      );
      await assert.rejects(search({ topic: "unknown" }), denied);
      await s.change((st) => {
        st.topics[topic].important = true;
        st.invites.blind95 = {
          id: "blind95",
          topic,
          owner: "ops",
          answered: false,
        };
      });
      await assert.rejects(search(), denied);
      await s.change((st) => {
        Object.assign(st.topics[topic], {
          important: false,
          visibility: "direct",
          participantOwners: ["dev"],
        });
      });
      await assert.rejects(search(), denied);
      await s.change((st) => {
        st.policies.system.lastSync = Date.now();
        Object.assign(st.topics[topic], {
          visibility: "public",
          refs: [s.seedData.ev8],
        });
      });
      s.flags.sourceCheck = async (_, refs) =>
        Object.fromEntries(refs.map((r) => [r.id, r.id !== s.seedData.ev8]));
      await assert.rejects(search(), denied);
      assert.deepEqual(await s.read((st) => st.issues), before);
    },
  );
  await check(
    "HT-95B",
    "业务议题区分待自验个人分享与可正式取用的签认卡",
    async () => {
      const task = "ops-A-R7";
      const body = "核对退出统计时先检查测试服通道，防止误计测试数据";
      const shared = await s.api("ops", "quick_share", {
        task,
        kind: "lesson",
        body,
        limits: "仅适用于产品 A 的 R7 版本退出记录核对",
        verify: "对照生产和测试环境的退出记录，核对各自样本数量",
      });
      assert.equal(shared.state, "shared");
      const page = await loginWeb("ops");
      try {
        await page.getByLabel("当前任务", { exact: true }).selectOption(task);
        const open = async (topic: string) => {
          await page.goto(s.origin + "/#topics?topic=" + topic);
          await page.getByRole("button", { name: /查看关联经验/ }).click();
        };
        const list = page.locator(".knowledgeList");
        await open(shared.topic);
        await list
          .getByText("个人分享 · 请在本地自验", { exact: true })
          .waitFor({ timeout: 10000 });
        assert.equal(await list.getByText(/现行可用|最后核验/).count(), 0);
        assert.equal(
          await list.getByRole("button", { name: /核验取用/ }).count(),
          0,
        );
        assert.equal(
          await list.getByRole("button", { name: "查看详情" }).count(),
          1,
        );
        assert.ok(!(await list.innerText()).includes(body));
        await s.shot(page, "business-topic-personal-share");
        await open(s.seedData.topic);
        await list
          .getByText("现行可用", { exact: true })
          .waitFor({ timeout: 10000 });
        const before = await s.read((st) => Object.keys(st.issues).length);
        await list.getByRole("button", { name: /核验取用/ }).click();
        await page.getByTestId("checkout").waitFor({ timeout: 10000 });
        assert.equal(
          await s.read((st) => Object.keys(st.issues).length),
          before + 1,
        );
      } finally {
        await page.close();
      }
    },
  );
  await check(
    "HT-09",
    "操作单次浮窗与同文案去重、议题过滤占位帖与查看关联经验闭环",
    async () => {
      const d = await setupDraftAndShare("ops", "TOPLINK");
      const stubTopicId = await s.read(
        (st) => st.claims[d.shareId]?.topic as string,
      );
      assert.ok(stubTopicId, "分享卡应生成关联议题");
      const stubInfo = await s.read((st) => ({
        title: st.topics[stubTopicId]?.title as string,
      }));
      assert.ok(stubInfo.title.startsWith("个人锦囊 · "));

      const t = await s.api(
        "ops",
        "create_task",
        {
          product: "ENG-COMMON",
          release: "通用",
          title: "议题与关联经验回归任务",
        },
        true,
      );
      const askTitle =
        "跨部门核对退出口径时先对齐哪三个统计维度才能避免重复计数？";
      const askBody =
        "在核对退出口径时发现不同同事统计的退出率存在差异，希望大家一起讨论先对齐统计起点、设备口径与去重窗口中的哪三项。";
      const opDept = await s.read((st) => st.people.ops.dept as string);
      const asked = await s.api(
        "ops",
        "ask",
        {
          task: t.id,
          title: askTitle,
          body: askBody,
          depts: [opDept],
          functions: ["测试与调试"],
          subtopic: "测试与调试",
        },
        true,
      );

      const list = await s.api("ops", "list_topics", {}, true);
      assert.ok(
        !list.some((x: any) => x.id === stubTopicId),
        "list_topics 默认不应混入个人锦囊索引占位帖",
      );
      assert.ok(
        list.some((x: any) => x.id === asked.id),
        "真实讨论议题应在 list_topics 中出现",
      );

      const linked = await s.api(
        "ops",
        "search_commons",
        { topic: stubTopicId, mode: "browse", view: "card", limit: 30 },
        true,
      );
      assert.ok(
        Array.isArray(linked.items) && linked.items.length >= 1,
        "search_commons 按 topic 应返回关联卡片",
      );
      assert.ok(linked.items.some((x: any) => x.series === d.series));
      const linkedNone = await s.api(
        "ops",
        "search_commons",
        { topic: asked.id, mode: "browse", view: "card", limit: 30 },
        true,
      );
      assert.equal(linkedNone.items.length, 0);

      const page = await loginWeb("ops", { width: 1440, height: 960 });
      try {
        await page.goto(s.origin + "/#agents");
        await page
          .locator('article[data-testid="my-agent-card"]')
          .first()
          .waitFor({ timeout: 15000 });
        for (let round = 0; round < 2; round++) {
          await page
            .locator('article[data-testid="my-agent-card"]')
            .first()
            .getByRole("button", { name: "编辑身份" })
            .click();
          const dlg = page.locator("dialog[open]");
          await dlg
            .locator("footer")
            .getByRole("button", { name: "确认提交" })
            .click();
          await page
            .locator("dialog[open]")
            .waitFor({ state: "hidden", timeout: 15000 });
          await page
            .locator(".toast")
            .filter({ hasText: "Agent 身份资料已更新" })
            .waitFor({ timeout: 10000 });
          assert.equal(
            await page.locator(".toast").count(),
            1,
            `第 ${round + 1} 次保存后页面上只应有一个浮窗`,
          );
        }
        assert.equal(
          await page.locator(".toast").count(),
          1,
          "连续两次同文案提示不得堆叠出多个浮窗",
        );

        await page.goto(s.origin + "/#topics");
        await page
          .locator(".topic", { hasText: askTitle })
          .first()
          .waitFor({ timeout: 15000 });
        const topicsBody = await page.locator("main#main-content").innerText();
        assert.ok(
          !topicsBody.includes("个人锦囊 · "),
          "社区议题列表页不应展示个人锦囊占位帖标题",
        );
        await page.locator(".topic", { hasText: askTitle }).first().click();
        await page
          .getByRole("heading", { name: askTitle })
          .waitFor({ timeout: 15000 });
        assert.ok(
          (await page.locator("main#main-content").innerText()).includes(
            askBody,
          ),
          "真实讨论议题点开应显示正文内容",
        );

        await page.getByRole("button", { name: "管理议题" }).click();
        const mgDlg = page.locator("dialog[open]");
        await mgDlg.locator('[name="state"]').selectOption("resolved");
        await mgDlg
          .locator("footer")
          .getByRole("button", { name: "确认提交" })
          .click();
        await page
          .locator("dialog[open]")
          .waitFor({ state: "hidden", timeout: 15000 });
        await page
          .locator(".toast")
          .filter({ hasText: "已保存" })
          .waitFor({ timeout: 10000 });
        assert.equal(
          await page.locator(".toast").count(),
          1,
          "未自定义 toast 的表单默认提示也只弹一次",
        );

        await page.getByRole("button", { name: /查看关联经验/ }).click();
        await page
          .locator('[data-testid="knowledge-topic-filter"]')
          .waitFor({ timeout: 15000 });
        assert.equal(
          await page.getByLabel("搜索", { exact: true }).inputValue(),
          "",
          "跳转经验库后搜索框不得残留议题 UUID",
        );
        await page
          .getByText(/该议题暂未关联可见的经验卡/)
          .first()
          .waitFor({ timeout: 10000 });

        await page.goto(s.origin + "/#topics?topic=" + stubTopicId);
        await page.reload();
        await page.locator("main#main-content h1").waitFor({ timeout: 15000 });
        await page.getByRole("button", { name: /查看关联经验/ }).click();
        await page
          .locator('[data-testid="knowledge-topic-filter"]')
          .waitFor({ timeout: 15000 });
        await page
          .locator(".knowledgeList")
          .filter({ hasText: d.shareBody.slice(0, 12) })
          .waitFor({ timeout: 15000 });
        assert.ok(
          !(
            await page
              .locator('[data-testid="knowledge-topic-filter"]')
              .innerText()
          ).includes(stubTopicId.slice(2, 14)),
          "筛选条应显示可读标题而非原始 UUID",
        );

        await page.getByRole("button", { name: "清除议题筛选" }).click();
        await page
          .locator('[data-testid="knowledge-topic-filter"]')
          .waitFor({ state: "hidden", timeout: 10000 });
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-10",
    "首页常用入口、未登录链接与登录回跳、同类话题归并与旧链接跳转",
    async () => {
      assert.equal(safeReturnTo("/#knowledge"), "/#knowledge");
      assert.equal(safeReturnTo("//evil.example"), undefined);

      const taskAi = await s.api(
        "ops",
        "create_task",
        {
          product: "ENG-COMMON",
          release: "通用",
          title: "MCP 同类话题归并测试任务",
        },
        true,
      );
      const tk = await tokenFor("ops", taskAi.id, SHARE_ABILITIES, true, [
        "ENG-COMMON",
      ]);
      const bodies = [
        "甲组归并样本：MCP 重新授权后旧连接权限缓存对照方法说明。",
        "乙组归并样本：客户端按主机名匹配代理绕行白名单排障方法。",
      ];
      const pubIds: string[] = [];
      for (let i = 0; i < bodies.length; i++) {
        const base = draftPayload(taskAi.id, bodies[i]);
        const d = await httpOk(tk, "capture_draft", {
          ...base,
          capsule: { ...base.capsule, subtopic: "AI工程实践" },
        });
        const pub = await httpOk(tk, "share_experience", {
          task: taskAi.id,
          id: d.id,
          revision: d.revision ?? 1,
        });
        assert.equal(pub.state, "shared");
        pubIds.push(pub.id);
      }
      const opDept = await s.read((st) => st.people.ops.dept as string);
      const realTopic = await s.api(
        "ops",
        "ask",
        {
          task: taskAi.id,
          title: "MCP 重新授权后工具列表未刷新怎么排查？",
          body: "在实际使用中遇到重新授权后客户端工具列表没有变化的问题，想听听大家的排查步骤和缓存清理经验。",
          depts: [opDept],
          functions: ["AI工程实践"],
          subtopic: "AI工程实践",
        },
        true,
      );

      const plan = await s.read((st) => planSimilarTopicMerges(st));
      assert.equal(plan.length, 1, "同子专题两个个人锦囊索引帖应归为 1 组");
      assert.equal(plan[0].allIds.length, 2);
      assert.equal(plan[0].claimIds.length, 2);
      assert.ok(
        !plan[0].allIds.includes(realTopic.id),
        "真实讨论帖即使同子专题也不应被当占位帖合并",
      );
      const canonicalId = plan[0].canonicalId;
      const memberId = plan[0].memberIds[0];

      const res = await s.change((st) =>
        mergeSimilarIndexTopics(st, Date.now()),
      );
      assert.deepEqual(res, {
        groups: 1,
        mergedTopics: 1,
        relinkedClaims: 1,
        canonicalIds: [canonicalId],
      });
      const second: any = await s.change((st) =>
        mergeSimilarIndexTopics(st, Date.now()),
      );
      assert.equal(second.groups, 0, "重复执行归并应幂等无副作用");

      const list = await s.api("ops", "list_topics", {}, true);
      assert.ok(
        list.some(
          (x: any) =>
            x.id === canonicalId && x.title === "AI工程实践：经验汇总与讨论",
        ),
        "归并后的主议题应以可读标题出现在列表中",
      );
      assert.ok(
        !list.some((x: any) => x.id === memberId),
        "被归并掉的子议题不应再出现在议题列表",
      );
      assert.ok(
        list.some((x: any) => x.id === realTopic.id),
        "真实讨论议题仍保留在列表中",
      );

      const linked = await s.api(
        "ops",
        "search_commons",
        { topic: canonicalId, mode: "browse", view: "card", limit: 30 },
        true,
      );
      assert.equal(
        linked.items.length,
        2,
        "归并后主议题应聚合原先分散的 2 张关联经验卡",
      );

      const page = await loginWeb("ops", { width: 1440, height: 960 }, 2);
      try {
        await page.goto(s.origin + "/#topics?topic=" + memberId);
        await page.reload();
        await page
          .locator('[data-testid="topic-merged-banner"]')
          .waitFor({ timeout: 15000 });
        await page.getByRole("button", { name: /前往归并后的议题/ }).click();
        await page
          .getByRole("heading", { name: "AI工程实践：经验汇总与讨论" })
          .waitFor({ timeout: 15000 });
        assert.ok(
          !(await page.locator('[data-testid="topic-merged-banner"]').count()),
          "主议题本身不再显示已归并横幅",
        );
        await page.getByRole("button", { name: /查看关联经验/ }).click();
        await page
          .locator('[data-testid="knowledge-topic-filter"]')
          .waitFor({ timeout: 15000 });
        const klText = await page.locator(".knowledgeList").innerText();
        assert.ok(
          klText.includes("甲组归并样本") && klText.includes("乙组归并样本"),
          "归并后查看关联经验应同时看到两组卡片内容",
        );

        const navBar = page.locator('nav[aria-label="主导航"]');
        await navBar
          .locator("button.navHub")
          .first()
          .waitFor({ timeout: 15000 });
        assert.equal(
          await page.locator('[data-testid="global-quick-nav"]').count(),
          0,
          "登录后只保留左侧单一主导航，不应再出现重复的顶部导航条",
        );
        assert.equal(
          await page.getByTestId("ui-mode-toggle").count(),
          0,
          "只保留一种布局，不得再有精简/完整视图切换按钮",
        );
        assert.equal(
          await page.locator("details.navMore").count(),
          0,
          "单一布局下不得再有「更多功能」折叠区",
        );

        const coreLabels = [
          "社区首页",
          "经验库",
          "社区议题",
          "求助广场",
          "协作广场",
          "我的待办",
          "认领 Agent 名片",
          "连接 AI 客户端",
        ];
        for (const label of coreLabels) {
          assert.ok(
            await navBar
              .getByRole("button", { name: label, exact: true })
              .isVisible(),
            `核心入口「${label}」应在左侧直接平铺可见`,
          );
        }
        for (const legacyHub of ["协作", "治理中心"]) {
          assert.equal(
            await navBar
              .getByRole("button", { name: legacyHub, exact: true })
              .count(),
            0,
            `不应再有父子同页跳转的歧义父按钮「${legacyHub}」`,
          );
        }

        await page.goto(s.origin + "/#agents");
        await page
          .getByRole("heading", { name: "我的 Agent 与社区名片" })
          .waitFor({ timeout: 15000 });
        assert.equal(
          await navBar
            .getByRole("button", { name: "认领 Agent 名片", exact: true })
            .getAttribute("aria-current"),
          "page",
        );
        assert.equal(
          await navBar
            .getByRole("button", { name: "连接 AI 客户端", exact: true })
            .getAttribute("aria-current"),
          null,
        );

        await navBar
          .getByRole("button", { name: "经验库", exact: true })
          .click();
        await page
          .locator('[data-testid="knowledge-task-source"]')
          .waitFor({ timeout: 15000 });
        assert.equal(
          await navBar
            .getByRole("button", { name: "经验库", exact: true })
            .getAttribute("aria-current"),
          "page",
        );

        await page.goto(s.origin + "/#agents");
        await page
          .locator('nav[aria-label="主导航"]')
          .first()
          .waitFor({ timeout: 15000 });
        await page.screenshot({ path: ".artifacts/unified-pilot-nav.png" });

        const legacyPref = await s.browser.newContext();
        await legacyPref.addInitScript(() => {
          try {
            localStorage.setItem("wb-ui-mode", "pilot");
          } catch {}
        });
        const freshPage = await legacyPref.newPage();
        await freshPage.setViewportSize({ width: 1440, height: 960 });
        try {
          await freshPage.goto(s.origin + "/");
          await freshPage
            .getByRole("button", {
              name: new RegExp(s.base.people.ops.name as string),
            })
            .first()
            .click();
          await freshPage
            .locator("main#main-content")
            .waitFor({ timeout: 20000 });
          const freshNav = freshPage.locator('nav[aria-label="主导航"]');
          await freshNav
            .locator("button.navHub")
            .first()
            .waitFor({ timeout: 15000 });
          for (const label of coreLabels) {
            assert.ok(
              await freshNav
                .getByRole("button", { name: label, exact: true })
                .isVisible(),
              `旧 pilot 本地偏好下「${label}」仍在统一导航中立即可见`,
            );
          }
          assert.equal(
            await freshPage.getByTestId("ui-mode-toggle").count(),
            0,
          );
          assert.equal(
            await freshPage.getByTestId("community-starmap").count(),
            1,
            "默认落点统一为社区首页星图，不再按 pilot/full 分流",
          );
        } finally {
          await legacyPref.close();
        }
      } finally {
        await page.close();
      }

      const guest = await s.browser.newPage({
        viewport: { width: 1440, height: 960 },
        deviceScaleFactor: 2,
      });
      try {
        await guest.goto(s.origin + "/");
        await guest
          .locator('[data-testid="login-quick-links"]')
          .waitFor({ timeout: 15000 });
        assert.equal(await guest.locator(".loginQuickLink").count(), 6);
        for (const [key, hash] of [
          ["knowledge", "#knowledge"],
          ["topics", "#topics"],
          ["plaza", "#plaza"],
          ["settings", "#settings"],
          ["agents", "#agents"],
          ["inbox", "#inbox"],
        ])
          assert.equal(
            await guest
              .locator('[data-testid="login-link-' + key + '"]')
              .getAttribute("href"),
            "/" + hash,
            "演示模式快捷入口应保留站内页面片段: " + key,
          );
        assert.ok(await guest.locator('a[href="/skill.md"]').isVisible());
        await guest.screenshot({ path: ".artifacts/login-quick-links.png" });
      } finally {
        await guest.close();
      }
    },
  );
  await check(
    "HT-96",
    "经验列表来源、公开议题与已提交筛选入路由：刷新、详情返回与重新登录同源恢复，跨账号不静默换无关结果",
    async () => {
      const seedTopic = s.seedData.topic;
      const topicTitle = s.base.topics[seedTopic].title as string;
      const claimTitle = "退出事件统计口径";
      const hashState = (p: any) => {
        const hash = new URL(p.url()).hash;
        return { hash, params: new URLSearchParams(hash.split("?")[1] || "") };
      };
      const allowed = new Set([
        "source",
        "ktopic",
        "task",
        "q",
        "products",
        "releases",
        "depts",
        "functions",
        "kinds",
        "status",
        "subtopic",
        "includeCommons",
      ]);
      const assertSafeLink = (p: any) => {
        const { hash, params } = hashState(p);
        for (const key of params.keys())
          assert.ok(allowed.has(key), "经验列表链接出现白名单外字段: " + key);
        const decoded = decodeURIComponent(hash);
        assert.ok(
          !decoded.includes("WB-") && !decoded.includes("EXCERPT"),
          "经验列表链接不得包含凭证、私稿或正文: " + decoded,
        );
      };
      const page = await loginWeb("ops");
      try {
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page
          .getByRole("button", { name: "社区议题", exact: true })
          .click();
        await page
          .locator(".topic", { hasText: topicTitle })
          .first()
          .waitFor({ timeout: 15000 });
        await page.locator(".topic", { hasText: topicTitle }).first().click();
        await page.getByRole("button", { name: /查看关联经验/ }).click();
        const list = page.locator(".knowledgeList");
        await list
          .getByText(claimTitle, { exact: true })
          .waitFor({ timeout: 15000 });
        await page.locator(".progress").waitFor({ state: "hidden" });
        const opened = hashState(page);
        assert.equal(opened.params.get("ktopic"), seedTopic);
        assert.equal(opened.params.get("task"), "ops-A-R7");
        assert.equal(opened.params.get("source"), null);
        assertSafeLink(page);
        await page
          .getByTestId("knowledge-topic-filter")
          .filter({ hasText: topicTitle })
          .waitFor({ timeout: 10000 });

        const searchBodies: any[] = [];
        page.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            searchBodies.push(r.postDataJSON());
        });
        await page
          .getByLabel("全部状态", { exact: true })
          .selectOption("active");
        await page.waitForFunction(
          () => location.hash.includes("status=active"),
          undefined,
          { timeout: 10000 },
        );
        await page.locator(".progress").waitFor({ state: "hidden" });
        await list
          .getByText(claimTitle, { exact: true })
          .waitFor({ timeout: 10000 });
        const filtered = searchBodies[searchBodies.length - 1];
        assert.equal(filtered.task, "ops-A-R7");
        assert.equal(filtered.topic, seedTopic);
        assert.equal(filtered.status, "active");
        assert.equal(hashState(page).params.get("ktopic"), seedTopic);
        assert.equal(hashState(page).params.get("task"), "ops-A-R7");
        assert.equal(hashState(page).params.get("status"), "active");

        // 刷新恢复来源、议题定位与已提交筛选
        const reloadBodies: any[] = [];
        page.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            reloadBodies.push(r.postDataJSON());
        });
        await page.reload();
        await page
          .getByTestId("knowledge-topic-filter")
          .filter({ hasText: topicTitle })
          .waitFor({ timeout: 15000 });
        await list
          .getByText(claimTitle, { exact: true })
          .waitFor({ timeout: 15000 });
        await page.locator(".progress").waitFor({ state: "hidden" });
        const reloaded = reloadBodies[reloadBodies.length - 1];
        assert.equal(reloaded.task, "ops-A-R7");
        assert.equal(reloaded.topic, seedTopic);
        assert.equal(reloaded.status, "active");
        assert.equal(hashState(page).params.get("ktopic"), seedTopic);
        assert.equal(hashState(page).params.get("task"), "ops-A-R7");
        assert.equal(hashState(page).params.get("status"), "active");
        assert.equal(
          await page.getByLabel("全部状态", { exact: true }).inputValue(),
          "active",
        );

        // 取用后进入详情再返回：恢复筛选与议题，但不沿用旧的可引用状态
        await list
          .getByRole("button", { name: /核验取用/ })
          .first()
          .click();
        await page.getByTestId("checkout").waitFor({ timeout: 15000 });
        assertSafeLink(page);
        await list
          .locator("li", { hasText: claimTitle })
          .first()
          .getByRole("button", { name: /范围与状态|查看详情/ })
          .click();
        await page.getByTestId("knowledge-landing").waitFor({ timeout: 15000 });
        assert.ok(page.url().includes("#k/"));
        await page.getByRole("button", { name: "返回经验库" }).click();
        await page.waitForFunction(
          () => location.hash.startsWith("#knowledge"),
          undefined,
          { timeout: 10000 },
        );
        await list
          .getByText(claimTitle, { exact: true })
          .waitFor({ timeout: 15000 });
        await page.locator(".progress").waitFor({ state: "hidden" });
        assert.equal(hashState(page).params.get("ktopic"), seedTopic);
        assert.equal(hashState(page).params.get("task"), "ops-A-R7");
        assert.equal(hashState(page).params.get("status"), "active");
        assert.equal(
          await page.getByLabel("全部状态", { exact: true }).inputValue(),
          "active",
        );
        assert.equal(
          await page.getByTestId("checkout").count(),
          0,
          "返回列表不得沿用旧的可引用状态",
        );
        assert.equal(await page.getByTestId("knowledge-landing").count(), 0);
        assertSafeLink(page);

        // 复制链接（直接深链）：未登录时经登录回跳走同一恢复逻辑
        const deepLink = hashState(page).hash;
        const freshCtx = await s.browser.newContext({
          viewport: { width: 1280, height: 900 },
        });
        const fresh = await freshCtx.newPage();
        const freshBodies: any[] = [];
        fresh.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            freshBodies.push(r.postDataJSON());
        });
        try {
          await fresh.goto(s.origin + "/" + deepLink);
          await fresh
            .locator('[data-testid="login-quick-links"]')
            .waitFor({ timeout: 15000 });
          await fresh
            .getByRole("button", {
              name: new RegExp(s.base.people.ops.name as string),
            })
            .first()
            .click();
          await fresh.locator("main#main-content").waitFor({ timeout: 20000 });
          await fresh
            .getByTestId("knowledge-topic-filter")
            .filter({ hasText: topicTitle })
            .waitFor({ timeout: 15000 });
          await fresh
            .locator(".knowledgeList")
            .getByText(claimTitle, { exact: true })
            .waitFor({ timeout: 15000 });
          await fresh.locator(".progress").waitFor({ state: "hidden" });
          assert.equal(new URL(fresh.url()).hash, deepLink);
          const body = freshBodies[freshBodies.length - 1];
          assert.equal(body.task, "ops-A-R7");
          assert.equal(body.topic, seedTopic);
          assert.equal(body.status, "active");
          assert.equal(
            await fresh.getByLabel("全部状态", { exact: true }).inputValue(),
            "active",
          );
        } finally {
          await freshCtx.close();
        }

        // 跨账号打开同一链接：原任务不可用时不静默展示无关结果，给出安全退路
        const outsiderCtx = await s.browser.newContext({
          viewport: { width: 1280, height: 900 },
        });
        const outsider = await outsiderCtx.newPage();
        const outsiderBodies: any[] = [];
        outsider.on("request", (r) => {
          if (r.url().endsWith("/api/search_knowledge"))
            outsiderBodies.push(r.postDataJSON());
        });
        try {
          await outsider.goto(s.origin + "/" + deepLink);
          await outsider
            .locator('[data-testid="login-quick-links"]')
            .waitFor({ timeout: 15000 });
          await outsider
            .getByRole("button", {
              name: new RegExp(s.base.people.qa.name as string),
            })
            .first()
            .click();
          await outsider
            .locator("main#main-content")
            .waitFor({ timeout: 20000 });
          await outsider
            .getByTestId("knowledge-route-notice")
            .filter({ hasText: /原任务不可用/ })
            .waitFor({ timeout: 15000 });
          await outsider.locator(".progress").waitFor({ state: "hidden" });
          assert.equal(
            outsiderBodies.length,
            0,
            "跨账号打开无权列表时不得静默取数展示无关结果",
          );
          assert.equal(
            await outsider.locator(".knowledgeList > li").count(),
            0,
          );
          await outsider
            .getByTestId("knowledge-route-notice")
            .getByRole("button", { name: "重置为默认经验库" })
            .click();
          await outsider.waitForFunction(
            () => location.hash === "#knowledge",
            undefined,
            { timeout: 10000 },
          );
          await outsider.locator(".progress").waitFor({ state: "hidden" });
          assert.equal(
            await outsider.getByTestId("knowledge-route-notice").count(),
            0,
            "明确重置后清除安全提示",
          );
          assert.equal(
            await outsider.getByTestId("knowledge-topic-filter").count(),
            0,
            "重置后不再保留无权议题筛选",
          );
        } finally {
          await outsiderCtx.close();
        }
      } finally {
        await page.close();
      }
    },
  );
  await check(
    "HT-100A",
    "开放议题与待处理求助统计口径拆分：演示空求助、仅求助、并存、已解决与定向私有回归，各维度与目的页筛选一致",
    async () => {
      const listTopics = async (b: Obj = {}) =>
        (await s.api(
          "ops",
          "list_topics",
          { paged: true, limit: 100, ...b },
          true,
        )) as any;
      const publicPlaza = async (b: Obj = {}) =>
        (await s.api(
          "ops",
          "help_plaza",
          { sourceType: "need", publicOnly: true, limit: 100, ...b },
          true,
        )) as any;
      const galaxyFilter = (
        dimension: "product" | "dept" | "function",
        id: string,
      ) => {
        if (dimension === "product") return { products: [id] };
        if (dimension === "dept") return { depts: [id] };
        return { functions: [id] };
      };
      const assertDimensions = async (tag: string) => {
        for (const dimension of ["product", "dept", "function"] as const) {
          const map: any = await s.api(
            "ops",
            "community_map",
            { dimension },
            true,
          );
          for (const g of map.galaxies) {
            const f = galaxyFilter(dimension, g.id);
            const lt = await listTopics({ status: "open", ...f });
            assert.equal(
              g.openTopicsCount,
              lt.total,
              `${tag} ${dimension}/${g.id} 开放议题计数应与 list_topics(status=open) 一致`,
            );
            const hp = await publicPlaza(
              dimension === "product" ? { product: g.id } : f,
            );
            assert.equal(
              g.pendingNeedsCount,
              hp.counts.open,
              `${tag} ${dimension}/${g.id} 待处理求助计数应与 help_plaza(publicOnly) counts.open 一致`,
            );
          }
          const allTopics = await listTopics({ status: "open" });
          assert.equal(
            map.stats.openTopicsCount,
            allTopics.total,
            `${tag} ${dimension} stats.openTopicsCount 应按唯一议题去重`,
          );
          const allNeeds = await publicPlaza({});
          assert.equal(
            map.stats.pendingNeedsCount,
            allNeeds.counts.open,
            `${tag} ${dimension} stats.pendingNeedsCount 应按唯一求助去重`,
          );
        }
      };

      // 演示态：有开放讨论、没有公开求助
      const demoMap: any = await s.api(
        "ops",
        "community_map",
        { dimension: "product" },
        true,
      );
      const demoA = demoMap.galaxies.find((g: any) => g.id === "A");
      assert.equal(demoA.openTopicsCount, 4, "演示案例产品 A 有 4 条开放议题");
      assert.equal(demoA.pendingNeedsCount, 0, "演示案例没有公开求助");
      assert.equal(demoMap.stats.pendingNeedsCount, 0);
      assert.equal(demoMap.stats.recent7d.newPendingNeeds, 0);
      assert.equal(demoMap.openGaps.length, 0, "首页求助预览为空");
      assert.ok(demoMap.openTopics.length > 0, "首页开放议题预览非空");
      assert.ok(
        demoMap.openTopics.every(
          (t: any) =>
            t.id &&
            t.title &&
            t.product &&
            t.release &&
            Array.isArray(t.depts) &&
            Array.isArray(t.functions) &&
            typeof t.at === "number",
        ),
        "开放议题预览仅包含 id/标题/product/release/depts/functions/at",
      );
      await assertDimensions("演示基础");

      // 仅求助
      const n1 = (await s.api(
        "ops",
        "register_need",
        {
          task: "ops-A-R7",
          brief: "仅公开求助回归单",
          decision: "核对仅求助状态",
          missing: "尚缺认领",
          conditions: ["进入待处理求助"],
          subject: "数据分析",
          kind: "single",
          visibility: "open",
          necessary: true,
        },
        true,
      )) as any;
      let m: any = await s.api(
        "ops",
        "community_map",
        { dimension: "product" },
        true,
      );
      let mA = m.galaxies.find((g: any) => g.id === "A");
      assert.equal(mA.openTopicsCount, 4, "仅加入求助不改变开放议题数");
      assert.equal(mA.pendingNeedsCount, 1);
      assert.equal(m.stats.pendingNeedsCount, 1);
      assert.ok(
        m.openGaps.some((g: any) => g.id === n1.id),
        "首页求助预览包含公开求助",
      );
      assert.ok(
        m.stats.recent7d.newPendingNeeds >= 1,
        "七日新增待处理求助计数",
      );
      await assertDimensions("仅求助");

      // 旧聚合字段按「求助 id + 未被已计数求助引用的议题 id」去重
      const openTopicA = (await s.read((st: any) =>
        Object.values(st.topics).find(
          (q: any) =>
            q.product === "A" &&
            q.state === "open" &&
            q.visibility !== "direct" &&
            !q.mergedInto &&
            !String(q.title || "").startsWith("个人锦囊 · "),
        ),
      )) as any;
      assert.ok(openTopicA);
      await s.change((st: any) => {
        st.needs[n1.id].topic = openTopicA.id;
      });
      m = await s.api("ops", "community_map", { dimension: "product" }, true);
      mA = m.galaxies.find((g: any) => g.id === "A");
      assert.equal(
        mA.openNeedsCount,
        4,
        "旧聚合按 1 条求助 + 3 条未被引用开放议题去重，不再重复计数",
      );

      // 两类并存后一条求助已解决
      const n2 = (await s.api(
        "ops",
        "register_need",
        {
          task: "ops-A-R7",
          brief: "并存求助回归单",
          decision: "核对两类并存",
          missing: "尚缺验证",
          conditions: ["与开放议题并存"],
          subject: "运营",
          kind: "single",
          visibility: "open",
          necessary: true,
        },
        true,
      )) as any;
      m = await s.api("ops", "community_map", { dimension: "product" }, true);
      mA = m.galaxies.find((g: any) => g.id === "A");
      assert.equal(mA.pendingNeedsCount, 2, "两类并存时待处理求助为 2");
      await s.change((st: any) => {
        st.needs[n2.id].state = "solved";
      });
      m = await s.api("ops", "community_map", { dimension: "product" }, true);
      mA = m.galaxies.find((g: any) => g.id === "A");
      assert.equal(mA.pendingNeedsCount, 1, "已解决求助不进入待处理计数");

      // 已解决议题不进入开放议题计数
      const openTopic2 = (await s.read((st: any) =>
        Object.values(st.topics).find(
          (q: any) =>
            q.product === "A" &&
            q.state === "open" &&
            q.id !== openTopicA.id &&
            q.visibility !== "direct" &&
            !q.mergedInto &&
            !String(q.title || "").startsWith("个人锦囊 · "),
        ),
      )) as any;
      assert.ok(openTopic2);
      await s.change((st: any) => {
        st.topics[openTopic2.id].state = "resolved";
      });
      m = await s.api("ops", "community_map", { dimension: "product" }, true);
      mA = m.galaxies.find((g: any) => g.id === "A");
      assert.equal(mA.openTopicsCount, 3, "已解决议题不进入开放议题计数");
      assert.ok(
        !m.openTopics.some((t: any) => t.id === openTopic2.id),
        "已解决议题不进入首页预览",
      );
      await assertDimensions("已解决回归");

      // 定向/私有求助，以及定向/个人锦囊占位/已归并议题不进入公开计数与预览
      await s.change((st: any) => {
        const baseNeed = st.needs[n1.id];
        for (const suffix of ["private", "targeted", "direct"]) {
          const nid = "N-HT100-" + suffix;
          st.needs[nid] = {
            ...structuredClone(baseNeed),
            id: nid,
            visibility: suffix,
            topic: undefined,
            brief: "非公开求助_" + suffix,
          };
        }
        const baseTopic = st.topics[openTopicA.id];
        st.topics["Q-HT100-direct"] = {
          ...structuredClone(baseTopic),
          id: "Q-HT100-direct",
          visibility: "direct",
          title: "定向议题不应进入公开计数",
          state: "open",
          mergedInto: undefined,
        };
        st.topics["Q-HT100-personal"] = {
          ...structuredClone(baseTopic),
          id: "Q-HT100-personal",
          visibility: "open",
          title: "个人锦囊 · 隐藏占位",
          state: "open",
          mergedInto: undefined,
        };
        st.topics["Q-HT100-merged"] = {
          ...structuredClone(baseTopic),
          id: "Q-HT100-merged",
          visibility: "open",
          title: "已归并议题不应重复计数",
          state: "open",
          mergedInto: openTopicA.id,
        };
      });
      m = await s.api("ops", "community_map", { dimension: "product" }, true);
      mA = m.galaxies.find((g: any) => g.id === "A");
      assert.equal(mA.pendingNeedsCount, 1, "私有/定向求助不进入公开计数");
      assert.equal(mA.openTopicsCount, 3, "定向/占位/归并议题不进入公开计数");
      assert.ok(
        !JSON.stringify(m).includes("非公开求助_"),
        "星图响应不得泄露非公开求助",
      );
      assert.ok(
        !m.openTopics.some(
          (t: any) =>
            t.title.includes("定向议题") ||
            t.title.includes("个人锦囊") ||
            t.title.includes("已归并议题"),
        ),
        "首页预览不得泄露非公开或占位议题",
      );
      await assertDimensions("定向私有排除");
    },
  );

  await check(
    "HT-100B",
    "首页开放议题与待处理求助分开展示：演示空求助、加入公开求助后的非空预览与可达入口（390px）",
    async () => {
      const page = await loginWeb("ops", { width: 390, height: 844 });
      const goHome = async () => {
        await page.evaluate(() => {
          history.pushState(null, "", "#home");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await page.getByTestId("home-open-topics").waitFor({ timeout: 15000 });
      };
      try {
        await page.getByTestId("home-open-topics").waitFor({ timeout: 15000 });
        const main = page.locator("main#main-content");
        const homeText = await main.innerText();
        assert.ok(homeText.includes("开放议题"), "首页应展示开放议题");
        assert.ok(homeText.includes("待处理求助"), "首页应展示待处理求助");
        assert.doesNotMatch(homeText, /待解问题|待解缺口/);
        const starList = page.getByTestId("community-starmap");
        const cardA = starList
          .locator(".starListItem")
          .filter({ hasText: "产品A" })
          .first();
        await cardA.waitFor({ timeout: 10000 });
        assert.match(await cardA.innerText(), /开放议题\s*4/);
        assert.doesNotMatch(await cardA.innerText(), /待解问题/);
        assert.match(
          (await cardA.locator(".starListCard").getAttribute("aria-label")) ||
            "",
          /开放议题 4 项.*待处理求助 0 项/,
        );
        const gaps = page.getByTestId("home-open-gaps");
        assert.ok(
          (await gaps.innerText()).includes("暂无公开求助"),
          "演示态无公开求助时应写明暂无公开求助",
        );
        assert.match(
          await page
            .getByRole("button", { name: "查看待处理求助" })
            .innerText(),
          /0/,
        );
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
          "390px 首页无横向溢出",
        );
        await page.getByRole("button", { name: /看产品A开放议题/ }).click();
        await page.waitForFunction(
          () =>
            location.hash.includes("status=open") &&
            location.hash.includes("products=A"),
        );
        await page.getByRole("heading", { name: /社区议题/ }).waitFor();
        await page.waitForFunction(
          () =>
            document.querySelectorAll("main#main-content .row.topic").length ===
            4,
        );
        assert.equal(
          await page.getByLabel("全部状态", { exact: true }).inputValue(),
          "open",
        );
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
          "390px 议题落地页无横向溢出",
        );
        await goHome();
        await page
          .getByTestId("home-open-gaps")
          .getByText("暂无公开求助")
          .waitFor();
        const need = (await s.api(
          "ops",
          "register_need",
          {
            task: "ops-A-R7",
            brief: "HT100 公开求助",
            decision: "验证预览可达",
            missing: "尚缺验证",
            conditions: ["出现在首页待处理求助"],
            subject: "运营",
            kind: "single",
            visibility: "open",
            necessary: true,
          },
          true,
        )) as any;
        await goHome();
        await page
          .getByTestId("home-open-gaps")
          .getByText("HT100 公开求助")
          .waitFor({ timeout: 10000 });
        const gapsText = await page.getByTestId("home-open-gaps").innerText();
        assert.ok(gapsText.includes("待处理求助"));
        assert.ok(!gapsText.includes("暂无公开求助"));
        assert.match(
          await page
            .getByRole("button", { name: "查看待处理求助" })
            .innerText(),
          /1/,
        );
        await page.getByRole("button", { name: "查看待处理求助" }).click();
        await page
          .getByTestId("plaza-gap-card")
          .filter({ hasText: "HT100 公开求助" })
          .first()
          .waitFor({ timeout: 10000 });
        await goHome();
        const cardA2 = page
          .getByTestId("community-starmap")
          .locator(".starListItem")
          .filter({ hasText: "产品A" })
          .first();
        await cardA2.getByRole("button", { name: /看产品A待处理求助/ }).click();
        await page.waitForFunction(
          () =>
            location.hash.startsWith("#plaza") &&
            location.hash.includes("products=A"),
        );
        await page.getByTestId("plaza-scope-bar").waitFor({ timeout: 10000 });
        assert.ok(
          (await page.getByTestId("plaza-scope-bar").innerText()).includes(
            "产品A",
          ),
        );
        await page
          .getByTestId("plaza-gap-card")
          .filter({ hasText: "HT100 公开求助" })
          .first()
          .waitFor({ timeout: 10000 });
        assert.ok(
          await page.evaluate(
            () => document.documentElement.scrollWidth <= innerWidth + 1,
          ),
          "390px 求助广场落地页无横向溢出",
        );
        await s.shot(page, "ht100-plaza-390");
        await page.getByRole("button", { name: "清除范围筛选" }).click();
        await page.waitForFunction(() => location.hash === "#plaza");
        await page
          .getByTestId("plaza-scope-bar")
          .waitFor({ state: "detached", timeout: 10000 });
        assert.ok(need.id);
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-102A",
    "经验库已提交搜索零命中：保留原结果，只读查看同范围最多 3 条未结讨论/求助并返回原查询，全程零写入零通知（390px）",
    async () => {
      await s.api(
        "ops",
        "ask",
        {
          task: "ops-A-R7",
          title: "薄荷苏打配方怎么定",
          body: "想确认薄荷苏打配方的口径。",
          depts: ["产品运营"],
          functions: ["运营"],
        },
        true,
      );
      await s.api(
        "ops",
        "register_need",
        {
          task: "ops-A-R7",
          brief: "薄荷苏打缺口请协助核对",
          decision: "确认薄荷苏打配方",
          missing: "缺少薄荷苏打样本核对",
          conditions: ["给出核对结论"],
          subject: "运营",
          kind: "single",
          visibility: "open",
          necessary: true,
        },
        true,
      );
      const page = await loginWeb("ops", { width: 390, height: 844 });
      page.setDefaultTimeout(10000);
      const apiOps: string[] = [];
      let plazaCalls = 0;
      page.on("request", (r) => {
        if (!r.url().includes("/api/")) return;
        const op = new URL(r.url()).pathname.slice("/api/".length);
        if (op === "help_plaza") plazaCalls += 1;
        if (!reads.includes(op)) apiOps.push(op);
      });
      try {
        await page.evaluate(() => {
          history.pushState(null, "", "#knowledge");
          window.dispatchEvent(new PopStateEvent("popstate"));
        });
        await page.waitForFunction(
          () => location.hash.startsWith("#knowledge"),
          undefined,
          { timeout: 15000 },
        );
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page.waitForTimeout(700);
        const before = await s.read((st: any) => ({
          needs: Object.keys(st.needs).length,
          topics: Object.keys(st.topics).length,
          notices: Object.keys(st.notices).length,
        }));
        const input = page.locator("main#main-content form.search input");
        await input.fill("薄荷苏打");
        await page.waitForTimeout(300);
        assert.equal(
          await page.getByTestId("knowledge-gap-help").count(),
          0,
          "输入框只打字不提交时不得出现经验缺口帮助区块",
        );
        await input.press("Enter");
        await page
          .getByText("暂无匹配记录", { exact: false })
          .waitFor({ timeout: 10000 });
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        const panel = page.locator("main#main-content");
        assert.ok(
          (await panel.innerText()).includes("暂无匹配记录"),
          "原空态文案应保留",
        );
        assert.equal(
          await input.inputValue(),
          "薄荷苏打",
          "已提交的搜索词应保留在搜索框",
        );
        assert.equal(
          await page
            .getByRole("button", { name: "看看谁也在问", exact: true })
            .count(),
          1,
        );
        assert.equal(
          await page
            .getByRole("button", { name: "发起求助", exact: true })
            .count(),
          1,
        );
        assert.equal(
          plazaCalls,
          0,
          "未点击「看看谁也在问」前不得自动请求 help_plaza",
        );

        await page.getByTestId("gap-look-who").click();
        await page
          .getByTestId("gap-related-item")
          .first()
          .waitFor({ timeout: 10000 });
        const items = page.getByTestId("gap-related-item");
        const count = await items.count();
        assert.ok(
          count >= 1 && count <= 3,
          `相关条目应为 1～3 条，实际 ${count}`,
        );
        assert.equal(count, 2, "仅应返回当前任务范围内相关的公开议题与求助");
        const topicRow = items.filter({ hasText: "参与讨论" });
        const needRow = items.filter({ hasText: "查看求助" });
        assert.equal(await topicRow.count(), 1, "议题条目动作应为「参与讨论」");
        assert.equal(await needRow.count(), 1, "求助条目动作应为「查看求助」");
        assert.ok(
          (await topicRow.innerText()).includes("议题"),
          "议题条目应显示类型标签",
        );
        assert.ok(
          (await needRow.innerText()).includes("求助"),
          "求助条目应显示类型标签",
        );
        assert.ok((await topicRow.innerText()).includes("薄荷苏打配方怎么定"));
        assert.ok(
          (await needRow.innerText()).includes("薄荷苏打缺口请协助核对"),
        );
        assert.ok(
          (await page.getByTestId("knowledge-gap-help").innerText()).includes(
            "不会自动建单或通知他人",
          ),
          "区块应说明只读且不会自动建单或通知",
        );

        await topicRow.getByRole("button", { name: "参与讨论" }).click();
        await page.waitForFunction(
          () => location.hash.startsWith("#topics?topic="),
          undefined,
          { timeout: 10000 },
        );
        await page
          .locator("h1")
          .filter({ hasText: "薄荷苏打配方怎么定" })
          .waitFor({ timeout: 10000 });
        await page
          .getByTestId("return-to-knowledge")
          .waitFor({ timeout: 10000 });
        await page.getByTestId("return-to-knowledge").click();
        await page.waitForFunction(
          () =>
            location.hash.startsWith("#knowledge") &&
            location.hash.includes("q="),
          undefined,
          { timeout: 10000 },
        );
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        assert.equal(
          await input.inputValue(),
          "薄荷苏打",
          "返回原查询后搜索词恢复",
        );
        assert.ok(
          (await panel.innerText()).includes("暂无匹配记录"),
          "返回原查询后原结果恢复",
        );

        await page.getByTestId("gap-look-who").click();
        await page
          .getByTestId("gap-related-item")
          .first()
          .waitFor({ timeout: 10000 });
        await page.getByRole("button", { name: "查看求助" }).click();
        await page.waitForFunction(
          () => location.hash.startsWith("#plaza?need="),
          undefined,
          { timeout: 10000 },
        );
        await page.getByTestId("plaza-focus-note").waitFor({ timeout: 10000 });
        // 等定位请求与列表都落定：高亮卡片就是目标求助单，提示显示「已定位」而非仍在定位。
        await page.waitForFunction(
          () => {
            const note = document.querySelector(
              '[data-testid="plaza-focus-note"]',
            );
            const need = note?.getAttribute("data-focus-need") || "";
            const card = need
              ? document.querySelector(
                  '[data-testid="plaza-gap-card"][data-need-id="' +
                    need +
                    '"][data-highlighted="true"]',
                )
              : null;
            return (
              !!note &&
              note.getAttribute("data-focus-status") === "open" &&
              (note.textContent || "").includes("已定位到相似求助") &&
              !!card &&
              (card.textContent || "").includes("薄荷苏打缺口请协助核对")
            );
          },
          undefined,
          { timeout: 10000 },
        );
        const highlighted = page.locator(
          '[data-testid="plaza-gap-card"][data-highlighted="true"]',
        );
        assert.equal(await highlighted.count(), 1, "应高亮唯一的目标求助单");
        assert.ok(
          (await highlighted.innerText()).includes("薄荷苏打缺口请协助核对"),
          "高亮的求助单应为对应求助",
        );
        assert.match(
          await page.getByTestId("plaza-focus-note").innerText(),
          /已定位到相似求助「薄荷苏打缺口请协助核对」/,
          "查看求助应定位到对应求助单",
        );
        await page
          .getByTestId("return-to-knowledge")
          .waitFor({ timeout: 10000 });
        await page.getByTestId("return-to-knowledge").click();
        await page.waitForFunction(
          () =>
            location.hash.startsWith("#knowledge") &&
            location.hash.includes("q="),
          undefined,
          { timeout: 10000 },
        );
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        assert.equal(
          await input.inputValue(),
          "薄荷苏打",
          "从求助返回后恢复原搜索词",
        );
        assert.ok(
          (await panel.innerText()).includes("暂无匹配记录"),
          "从求助返回后恢复原结果",
        );

        assert.deepEqual(
          apiOps,
          [],
          "查看相关讨论、进入条目与返回全程不得发起写请求: " + apiOps.join(","),
        );
        const after = await s.read((st: any) => ({
          needs: Object.keys(st.needs).length,
          topics: Object.keys(st.topics).length,
          notices: Object.keys(st.notices).length,
        }));
        assert.deepEqual(after, before, "需求、议题与通知数量必须保持不变");
        await s.shot(page, "ht102-gap-help-390");
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-102B",
    "经验缺口发起求助：初始无默认可见性，公开/定向各自说明范围，题面预填已提交关键词且可编辑，已有草稿优先，取消零写入",
    async () => {
      const page = await loginWeb("ops");
      page.setDefaultTimeout(10000);
      const apiOps: string[] = [];
      let registerNeedCalls = 0;
      page.on("request", (r) => {
        if (!r.url().includes("/api/")) return;
        const op = new URL(r.url()).pathname.slice("/api/".length);
        if (op === "register_need") registerNeedCalls += 1;
        if (!reads.includes(op)) apiOps.push(op);
      });
      try {
        await page.locator('button[aria-label="经验库"]').first().click();
        await page.waitForFunction(
          () => location.hash.startsWith("#knowledge"),
          undefined,
          { timeout: 15000 },
        );
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page.waitForTimeout(700);
        const before = await s.read((st: any) => ({
          needs: Object.keys(st.needs).length,
          tasks: Object.keys(st.tasks).length,
        }));
        const input = page.locator("main#main-content form.search input");
        await input.fill("薄荷苏打");
        await input.press("Enter");
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });

        await page.getByTestId("gap-ask-help").click();
        const opts = page.getByTestId("gap-ask-options");
        await opts.waitFor({ timeout: 5000 });
        assert.equal(
          await opts
            .locator("button.primary, button[aria-pressed=true]")
            .count(),
          0,
          "初始不得预选公开或定向",
        );
        assert.equal(await opts.getByTestId("gap-ask-open").count(), 1);
        assert.equal(await opts.getByTestId("gap-ask-direct").count(), 1);
        const optsText = await opts.innerText();
        assert.ok(
          optsText.includes("求助广场"),
          "公开求助应说明展示在求助广场",
        );
        assert.ok(
          optsText.includes("不进求助广场") && optsText.includes("不转为公开"),
          "定向应说明不进广场且不转为公开",
        );

        await page.getByTestId("gap-ask-open").click();
        const dialog = page.getByRole("dialog");
        await dialog.waitFor({ timeout: 8000 });
        assert.equal(await dialog.locator("h2").innerText(), "登记公开求助");
        const brief = dialog.getByLabel(/一句话求助题面/);
        assert.equal(
          await brief.inputValue(),
          "薄荷苏打",
          "公开求助题面应预填已提交的搜索词",
        );
        await brief.fill("薄荷苏打调整后的题面");
        assert.equal(
          await brief.inputValue(),
          "薄荷苏打调整后的题面",
          "预填题面必须可编辑",
        );
        assert.equal(
          await dialog.getByLabel(/要支撑的决定或用途/).inputValue(),
          "",
        );
        assert.equal(await dialog.getByLabel(/具体缺什么/).inputValue(), "");
        const dialogText = await dialog.innerText();
        const fieldValues = await dialog
          .locator("input, textarea")
          .evaluateAll((els) =>
            els.map((el) => (el as HTMLInputElement).value),
          );
        for (const leaked of [
          "退出事件尚未通过端到端验收",
          "复测退出流程",
          "检查接收端事件",
        ]) {
          assert.ok(
            !dialogText.includes(leaked),
            "对话框不得带入候选卡正文/证据/核实文本: " + leaked,
          );
          assert.ok(
            fieldValues.every((v) => !v.includes(leaked)),
            "字段值不得带入候选卡正文/证据/核实文本: " + leaked,
          );
        }
        await dialog.getByRole("button", { name: "取消" }).click();
        const discard = page.getByRole("button", { name: "确认放弃" });
        if (await discard.count()) await discard.click();
        await dialog.waitFor({ state: "hidden", timeout: 5000 });
        assert.deepEqual(apiOps, [], "取消表单不得产生任何写请求");

        // 已有草稿优先于预填关键词，且清空草稿后回到当前预填。
        await page.getByTestId("gap-ask-open").click();
        const draftDialog = page.getByRole("dialog");
        await draftDialog.waitFor({ timeout: 8000 });
        await draftDialog.getByLabel(/一句话求助题面/).fill("已保存的草稿题面");
        await page.waitForTimeout(400);
        await page.reload();
        await page.locator("main#main-content").waitFor({ timeout: 20000 });
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 15000 });
        const input2 = page.locator("main#main-content form.search input");
        await input2.fill("薄荷拿铁");
        await input2.press("Enter");
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        await page.getByTestId("gap-ask-help").click();
        await page.getByTestId("gap-ask-open").click();
        const restored = page.getByRole("dialog");
        await restored.waitFor({ timeout: 8000 });
        await restored.locator(".draft-restore").waitFor({ timeout: 5000 });
        assert.equal(
          await restored.getByLabel(/一句话求助题面/).inputValue(),
          "已保存的草稿题面",
          "已有表单草稿应优先于新的搜索词预填",
        );
        await restored.getByRole("button", { name: "清空草稿" }).click();
        assert.equal(
          await restored.getByLabel(/一句话求助题面/).inputValue(),
          "薄荷拿铁",
          "清空草稿后才显示当前搜索词预填",
        );
        await restored.getByRole("button", { name: "取消" }).click();
        const discard2 = page.getByRole("button", { name: "确认放弃" });
        if (await discard2.count()) await discard2.click();
        await restored.waitFor({ state: "hidden", timeout: 5000 });

        await page.getByTestId("gap-ask-direct").click();
        const direct = page.getByRole("dialog");
        await direct.waitFor({ timeout: 8000 });
        assert.equal(
          await direct.locator("h2").innerText(),
          "发起定向求助（指定同事）",
        );
        assert.equal(
          await direct.getByLabel(/一句话求助题面/).inputValue(),
          "薄荷拿铁",
        );
        const directText = await direct.innerText();
        assert.ok(
          !/转为公开|公开求助单会展示/.test(directText),
          "定向求助不得出现转为公开的入口或说明",
        );
        assert.equal(
          await direct
            .locator('[name="visibility"], input[type="radio"]')
            .count(),
          0,
        );
        assert.ok(
          directText.includes("定向邀请只发给指定同事"),
          "定向表单应说明可见范围",
        );
        await direct.getByLabel(/要支撑的决定或用途/).fill("确认薄荷拿铁配方");
        await direct.getByLabel(/具体缺什么/).fill("缺少薄荷拿铁样本核对");
        await direct.getByLabel(/验收条件/).fill("给出核对结论");
        await direct.getByRole("button", { name: "提交求助" }).click();
        await direct
          .getByText("请填写求助对象（飞书姓名或名片昵称）", { exact: false })
          .first()
          .waitFor({ timeout: 5000 });
        assert.equal(
          registerNeedCalls,
          0,
          "未填指定对象时不得发出定向求助请求",
        );
        await direct.getByRole("button", { name: "取消" }).click();
        const discard3 = page.getByRole("button", { name: "确认放弃" });
        if (await discard3.count()) await discard3.click();
        await direct.waitFor({ state: "hidden", timeout: 5000 });
        assert.deepEqual(apiOps, [], "取消定向表单不得产生任何写请求");
        const after = await s.read((st: any) => ({
          needs: Object.keys(st.needs).length,
          tasks: Object.keys(st.tasks).length,
        }));
        assert.deepEqual(after, before, "浏览与取消不得创建求助或任务");
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-102C",
    "经验库请求失败只给重试、结果截断只提示缩小范围，仅受限记录保留原因并提供帮助区块，相关讨论失败有独立重试且不泄露受限条目",
    async () => {
      await s.api(
        "ops",
        "ask",
        {
          task: "ops-A-R7",
          title: "薄荷苏打配方怎么定",
          body: "想确认薄荷苏打配方的口径。",
          depts: ["产品运营"],
          functions: ["运营"],
        },
        true,
      );
      await s.api(
        "qa",
        "register_need",
        {
          task: "qa-A-R7",
          brief: "薄荷苏打私有求助不该出现",
          decision: "确认私有",
          missing: "缺少样本",
          conditions: ["给出结论"],
          subject: "测试",
          kind: "single",
          visibility: "private",
          necessary: true,
        },
        true,
      );
      await s.api(
        "qa",
        "register_need",
        {
          task: "qa-A-R7",
          brief: "薄荷苏打定向求助不该出现",
          decision: "确认定向",
          missing: "缺少样本",
          conditions: ["给出结论"],
          subject: "测试",
          kind: "single",
          visibility: "direct",
          targetNames: ["许言"],
          necessary: false,
        },
        true,
      );
      const page = await loginWeb("ops");
      page.setDefaultTimeout(10000);
      try {
        await page.locator('button[aria-label="经验库"]').first().click();
        await page.waitForFunction(
          () => location.hash.startsWith("#knowledge"),
          undefined,
          { timeout: 15000 },
        );
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page.waitForTimeout(700);
        const input = page.locator("main#main-content form.search input");

        let failSearch = true;
        await page.route("**/api/search_knowledge", async (route) => {
          if (failSearch) {
            failSearch = false;
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ message: "查询暂时不可用" }),
            });
            return;
          }
          await route.continue();
        });
        await input.fill("薄荷苏打");
        await input.press("Enter");
        await page.getByText("经验查询失败").waitFor({ timeout: 10000 });
        assert.equal(
          await page.getByTestId("knowledge-gap-help").count(),
          0,
          "请求失败时不得当作知识缺口",
        );
        assert.equal(
          await page.getByRole("button", { name: "重试", exact: true }).count(),
          1,
          "失败时应显示重试",
        );
        await page.getByRole("button", { name: "重试", exact: true }).click();
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        await page.unroute("**/api/search_knowledge");

        let truncate = true;
        await page.route("**/api/search_knowledge", async (route) => {
          if (truncate) {
            truncate = false;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                items: [],
                truncated: true,
                returned: 0,
                limit: 50,
                hint: "结果已截断，请缩小 query 关键词或补充产品、版本、子专题后再查。未返回不表示库里没有。",
              }),
            });
            return;
          }
          await route.continue();
        });
        await input.fill("薄荷拿铁");
        await input.press("Enter");
        await page
          .getByTestId("knowledge-search-truncated")
          .waitFor({ timeout: 10000 });
        const truncatedText = await page
          .locator("main#main-content")
          .innerText();
        assert.ok(
          truncatedText.includes("请先缩小关键词"),
          "截断时应提示缩小范围",
        );
        assert.ok(
          !truncatedText.includes("暂无匹配记录"),
          "截断时不得显示知识缺口文案",
        );
        assert.equal(
          await page.getByTestId("knowledge-gap-help").count(),
          0,
          "截断时不得出现帮助区块",
        );
        await page.unroute("**/api/search_knowledge");

        let blocked = true;
        await page.route("**/api/search_knowledge", async (route) => {
          if (blocked) {
            blocked = false;
            await route.fulfill({
              status: 200,
              contentType: "application/json",
              body: JSON.stringify({
                items: [
                  {
                    id: "CL-HT102@v1",
                    product: "A",
                    release: "R7",
                    kind: "fact",
                    subject: "青柚受限记录标题",
                    scenario: "",
                    depts: [],
                    functions: [],
                    reason: "受限范围核对",
                    state: "paused",
                    usable: false,
                    blockedReason: "受限原因：证据正文词青柚蜜露",
                  },
                ],
                truncated: false,
                returned: 1,
                limit: 50,
              }),
            });
            return;
          }
          await route.continue();
        });
        await input.fill("薄荷美式");
        await input.press("Enter");
        await page.getByTestId("candidate-blocked").waitFor({ timeout: 10000 });
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        assert.ok(
          (await page.getByTestId("candidate-blocked").innerText()).includes(
            "受限原因：证据正文词青柚蜜露",
          ),
          "仅存在受限记录时应保留原受限原因",
        );
        await page.getByTestId("gap-ask-help").click();
        await page.getByTestId("gap-ask-open").click();
        const dialog = page.getByRole("dialog");
        await dialog.waitFor({ timeout: 8000 });
        assert.equal(
          await dialog.getByLabel(/一句话求助题面/).inputValue(),
          "薄荷美式",
        );
        const dialogText = await dialog.innerText();
        assert.ok(
          !dialogText.includes("青柚受限记录标题"),
          "不得把受限记录标题带进求助表单",
        );
        assert.ok(
          !dialogText.includes("青柚蜜露"),
          "不得把受限记录内容带进求助表单",
        );
        await dialog.getByRole("button", { name: "取消" }).click();
        const discard = page.getByRole("button", { name: "确认放弃" });
        if (await discard.count()) await discard.click();
        await dialog.waitFor({ state: "hidden", timeout: 5000 });
        await page.unroute("**/api/search_knowledge");

        await input.fill("薄荷苏打");
        await input.press("Enter");
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        let failPlaza = true;
        await page.route("**/api/help_plaza", async (route) => {
          if (failPlaza) {
            failPlaza = false;
            await route.fulfill({
              status: 503,
              contentType: "application/json",
              body: JSON.stringify({ message: "相关讨论暂时不可用" }),
            });
            return;
          }
          await route.continue();
        });
        await page.getByTestId("gap-look-who").click();
        await page.getByTestId("gap-related-error").waitFor({ timeout: 10000 });
        const errText = await page.getByTestId("gap-related").innerText();
        assert.ok(
          !errText.includes("没有相关的未结"),
          "相关讨论请求失败时不得显示没有相关讨论",
        );
        await page
          .getByTestId("gap-related-error")
          .getByRole("button", { name: "重试" })
          .click();
        await page
          .getByTestId("gap-related-item")
          .first()
          .waitFor({ timeout: 10000 });
        const related = await page.getByTestId("gap-related").innerText();
        assert.ok(
          related.includes("薄荷苏打配方怎么定"),
          "重试后应显示当前可见的未结议题",
        );
        assert.ok(
          !related.includes("薄荷苏打私有求助不该出现"),
          "私有求助不得出现在相关讨论中",
        );
        assert.ok(
          !related.includes("薄荷苏打定向求助不该出现"),
          "定向求助不得出现在相关讨论中",
        );
        await page.unroute("**/api/help_plaza");
      } finally {
        await page.close();
      }
    },
  );

  await check(
    "HT-102D",
    "任务切换与无任务公共库：相关讨论按任务产品版本与公共空间可见范围隔离，无任务时发起求助只提示先选任务并打开新建任务表单，过期响应不覆盖新搜索",
    async () => {
      const r7 = (await s.api(
        "ops",
        "register_need",
        {
          task: "ops-A-R7",
          brief: "薄荷苏打R7缺口",
          decision: "确认R7",
          missing: "缺少R7样本",
          conditions: ["给出R7结论"],
          subject: "运营",
          kind: "single",
          visibility: "open",
          necessary: true,
        },
        true,
      )) as any;
      const r8 = (await s.api(
        "ops",
        "register_need",
        {
          task: "ops-A-R8",
          brief: "薄荷苏打R8缺口",
          decision: "确认R8",
          missing: "缺少R8样本",
          conditions: ["给出R8结论"],
          subject: "运营",
          kind: "single",
          visibility: "open",
          necessary: true,
        },
        true,
      )) as any;
      const commonTask = (await s.api(
        "ops",
        "create_task",
        { product: "GAME-DEV", release: "通用", title: "薄荷公共工坊任务" },
        true,
      )) as any;
      const commonNeed = (await s.api(
        "ops",
        "register_need",
        {
          task: commonTask.id,
          brief: "薄荷苏打公共工坊缺口",
          decision: "确认公共口径",
          missing: "缺少公共样本",
          conditions: ["给出公共结论"],
          subject: "研发",
          subtopic: "引擎工具链",
          kind: "single",
          visibility: "open",
          necessary: true,
        },
        true,
      )) as any;
      assert.ok(r7.id && r8.id && commonNeed.id);

      const page = await loginWeb("ops");
      page.setDefaultTimeout(10000);
      try {
        await page.locator('button[aria-label="经验库"]').first().click();
        await page.waitForFunction(
          () => location.hash.startsWith("#knowledge"),
          undefined,
          { timeout: 15000 },
        );
        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page.waitForTimeout(700);
        const input = page.locator("main#main-content form.search input");
        await input.fill("薄荷苏打");
        await input.press("Enter");
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        await page.getByTestId("gap-look-who").click();
        await page
          .getByTestId("gap-related-item")
          .first()
          .waitFor({ timeout: 10000 });
        const t7 = await page.getByTestId("gap-related").innerText();
        assert.ok(t7.includes("薄荷苏打R7缺口"), "任务 A·R7 应显示同版本求助");
        assert.ok(
          !t7.includes("薄荷苏打R8缺口"),
          "任务切换前不得混入其他版本求助",
        );
        assert.ok(
          !t7.includes("薄荷苏打公共工坊缺口"),
          "任务来源不得混入公共工坊求助",
        );

        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R8");
        await page.waitForTimeout(900);
        assert.equal(
          await page.getByTestId("knowledge-gap-help").count(),
          0,
          "切换任务清空查询后不显示旧查询的帮助区块",
        );
        await input.fill("薄荷苏打");
        await input.press("Enter");
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        await page.getByTestId("gap-look-who").click();
        await page
          .getByTestId("gap-related-item")
          .first()
          .waitFor({ timeout: 10000 });
        const t8 = await page.getByTestId("gap-related").innerText();
        assert.ok(t8.includes("薄荷苏打R8缺口"), "任务 A·R8 应显示同版本求助");
        assert.ok(
          !t8.includes("薄荷苏打R7缺口"),
          "切换任务后不得残留旧版本求助",
        );

        await page
          .getByLabel("当前任务", { exact: true })
          .selectOption("ops-A-R7");
        await page.waitForTimeout(900);
        await input.fill("薄荷苏打");
        await input.press("Enter");
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        let held: any = null;
        await page.route("**/api/help_plaza", async (route) => {
          if (!held) {
            held = route;
            return;
          }
          await route.continue();
        });
        await page.getByTestId("gap-look-who").click();
        await page
          .getByTestId("gap-related")
          .getByText("正在查看当前可见范围内的未结讨论与求助")
          .waitFor({ timeout: 5000 });
        await input.fill("薄荷拿铁");
        await input.press("Enter");
        await page.waitForFunction(
          () =>
            location.hash.includes("q=%E8%96%84%E8%8D%B7%E6%8B%BF%E9%93%81"),
          undefined,
          { timeout: 10000 },
        );
        await page.waitForFunction(
          () => !document.querySelector("span.progress"),
          undefined,
          { timeout: 10000 },
        );
        await page
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        assert.equal(
          await page.getByTestId("gap-related").count(),
          0,
          "新搜索后区块应重置为空闲态",
        );
        assert.ok(held, "旧请求应处于等待状态");
        await held.continue();
        await page.waitForTimeout(600);
        assert.equal(
          await page.getByTestId("gap-related-item").count(),
          0,
          "过期响应不得落到新问题下",
        );
        assert.ok(
          !(await page.getByTestId("knowledge-gap-help").innerText()).includes(
            "薄荷苏打R7缺口",
          ),
          "过期响应内容不得显示到新搜索的区块",
        );
        await page.unroute("**/api/help_plaza");
      } finally {
        await page.close();
      }

      const page2 = await s.browser.newPage({
        viewport: { width: 1280, height: 900 },
      });
      page2.setDefaultTimeout(10000);
      await page2.route("**/api/home", async (route) => {
        const res = await route.fetch();
        const body = (await res.json()) as Obj;
        body.tasks = [];
        await route.fulfill({
          response: res,
          body: JSON.stringify(body),
          contentType: "application/json",
        });
      });
      try {
        await page2.goto(s.origin + "/");
        await page2
          .getByRole("button", {
            name: new RegExp(s.base.people.qa.name as string),
          })
          .first()
          .click();
        await page2.locator("main#main-content").waitFor({ timeout: 20000 });
        await page2.locator('button[aria-label="经验库"]').first().click();
        await page2.waitForFunction(
          () => location.hash.startsWith("#knowledge"),
          undefined,
          { timeout: 15000 },
        );
        await page2.getByTestId("knowledge-commons-source").click();
        await page2.waitForFunction(
          () => location.hash.includes("source=commons"),
          undefined,
          { timeout: 15000 },
        );
        await page2.waitForTimeout(800);
        assert.equal(
          await page2.getByLabel("当前任务", { exact: true }).inputValue(),
          "",
        );
        const cinput = page2.locator("main#main-content form.search input");
        await cinput.fill("薄荷苏打");
        await cinput.press("Enter");
        await page2
          .getByTestId("knowledge-gap-help")
          .waitFor({ timeout: 10000 });
        await page2.getByTestId("gap-look-who").click();
        await page2
          .getByTestId("gap-related-item")
          .first()
          .waitFor({ timeout: 10000 });
        const tc = await page2.getByTestId("gap-related").innerText();
        assert.ok(
          tc.includes("薄荷苏打公共工坊缺口"),
          "无任务公共经验库应显示公共工坊求助",
        );
        assert.ok(
          !tc.includes("薄荷苏打R7缺口"),
          "公共经验库不得显示业务空间求助",
        );
        const before = await s.read((st: any) => ({
          needs: Object.keys(st.needs).length,
          tasks: Object.keys(st.tasks).length,
        }));
        await page2.getByTestId("gap-ask-help").click();
        await page2.getByTestId("gap-ask-open").click();
        await page2
          .getByText("请先选择或创建一个本人工作任务，再登记求助")
          .waitFor({ timeout: 5000 });
        const newTaskDialog = page2.getByRole("dialog");
        await newTaskDialog.waitFor({ timeout: 5000 });
        assert.equal(await newTaskDialog.locator("h2").innerText(), "新建任务");
        const after = await s.read((st: any) => ({
          needs: Object.keys(st.needs).length,
          tasks: Object.keys(st.tasks).length,
        }));
        assert.deepEqual(
          after,
          before,
          "无任务时点发起求助只提示并打开新建任务表单，不得自动建单或建任务",
        );
        await newTaskDialog.getByRole("button", { name: "取消" }).click();
        const discard = page2.getByRole("button", { name: "确认放弃" });
        if (await discard.count()) await discard.click();
        await newTaskDialog.waitFor({ state: "hidden", timeout: 5000 });
      } finally {
        await page2.close();
      }
    },
  );
  await check(
    "HT-103",
    "发放记录可按名称、版本、完整编号与展示文本检索且仅限本人可见",
    async () => {
      const issueWith = async (
        uid: string,
        task: string,
        artifacts: { artifact: string; version: string }[],
      ) => {
        const r = await s.api(uid, "checkout_knowledge", {
          task,
          id: s.seedData.claim,
        });
        assert.equal(r.can_cite, true);
        for (const a of artifacts) {
          await s.api(uid, "bind_artifact", {
            task,
            id: r.issue_id,
            artifact: a.artifact,
            version: a.version,
          });
        }
        return r.issue_id as string;
      };
      await issueWith("ops", "ops-A-R7", [
        { artifact: "WeeklyDigest", version: "patch7" },
      ]);
      await issueWith("ops", "ops-A-R7", [
        { artifact: "WeeklyDigest", version: "patch8" },
      ]);
      await issueWith("ops", "ops-A-R7", [
        { artifact: "ReleaseNotes", version: "v2026.12" },
      ]);
      await issueWith("dev", "dev-A-R7", [
        { artifact: "WeeklyDigest", version: "patch7" },
      ]);
      await issueWith("dev", "dev-A-R7", [
        { artifact: "SecretOnly", version: "hiddenVer9" },
      ]);
      const expected = await s.api("ops", "impact");

      const page = await loginWeb("ops");
      try {
        await page.locator('button[aria-label="引用与纠错"]').first().click();
        const input = page.getByLabel("筛选发放记录");
        await input.waitFor({ state: "visible", timeout: 15000 });
        const section = page.locator("section.sheet", { has: input });
        const cards = section.locator("article");
        const totalEm = section.locator("header h2 em");
        const emptyText = section.getByText("未找到匹配的发放记录");
        const waitResult = async (count: number) => {
          await pollUntil(async () => {
            const total = Number(await totalEm.innerText());
            const shown = await cards.count();
            return (
              total === count &&
              shown === Math.min(20, count) &&
              (count > 0 || (await emptyText.isVisible()))
            );
          });
        };

        for (const q of [
          "WeeklyDigest",
          "weeklydigest",
          "\t WeeklyDigest \n",
        ]) {
          await input.fill(q);
          await waitResult(2);
          for (let i = 0; i < (await cards.count()); i++) {
            assert.ok(
              (await cards.nth(i).innerText()).includes("WeeklyDigest"),
            );
          }
        }

        await input.fill("patch7");
        await waitResult(1);
        assert.ok((await cards.first().innerText()).includes("版本 patch7"));
        await input.fill("  PATCH8  ");
        await waitResult(1);
        assert.ok((await cards.first().innerText()).includes("版本 patch8"));
        await input.fill("v2026.12");
        await waitResult(1);

        await input.fill("WeeklyDigest@patch7");
        await waitResult(1);
        const fullText = await cards.first().innerText();
        assert.ok(fullText.includes("patch7"));
        assert.ok(!fullText.includes("版本 patch8"));
        await input.fill("  weeklydigest@patch8  ");
        await waitResult(1);
        assert.ok((await cards.first().innerText()).includes("版本 patch8"));
        await input.fill("编号 WeeklyDigest · 版本 patch7");
        await waitResult(1);
        assert.ok((await cards.first().innerText()).includes("WeeklyDigest"));
        await input.fill("编号 ReleaseNotes · 版本 v2026.12");
        await waitResult(1);
        assert.ok((await cards.first().innerText()).includes("ReleaseNotes"));

        const legacyMatch = (row: any, raw: string) =>
          [
            row.claim,
            row.product,
            row.release,
            row.status,
            displayLabel(row.status),
            row.outcome,
            displayLabel(row.outcome),
            ...row.artifacts.map((a: any) => a.artifact),
          ]
            .join(" ")
            .toLowerCase()
            .includes(raw.trim().toLowerCase());
        const releaseQuery = expected.rows[0].release as string;
        const releaseExpected = expected.rows.filter((x: any) =>
          legacyMatch(x, releaseQuery),
        ).length;
        assert.ok(releaseExpected > 0);
        await input.fill(releaseQuery);
        await waitResult(releaseExpected);

        const statusQuery = expected.rows[0].status as string;
        const statusExpected = expected.rows.filter((x: any) =>
          legacyMatch(x, statusQuery),
        ).length;
        assert.ok(statusExpected > 0);
        await input.fill(statusQuery);
        await waitResult(statusExpected);

        for (const q of ["SecretOnly", "hiddenVer9"]) {
          await input.fill(q);
          await waitResult(0);
        }

        await input.fill("");
        await waitResult(expected.rows.length);
      } finally {
        await page.close();
      }
    },
  );
  await check(
    "HT-104",
    "多交付物发放不重复行、切换条件与清空回到第一页并恢复全量",
    async () => {
      const issueWith = async (
        artifacts: { artifact: string; version: string }[],
      ) => {
        const task = "ops-A-R7";
        const r = await s.api("ops", "checkout_knowledge", {
          task,
          id: s.seedData.claim,
        });
        assert.equal(r.can_cite, true);
        for (const a of artifacts) {
          await s.api("ops", "bind_artifact", {
            task,
            id: r.issue_id,
            artifact: a.artifact,
            version: a.version,
          });
        }
        return r.issue_id as string;
      };
      await issueWith([
        { artifact: "MultiReport", version: "m-v1" },
        { artifact: "MultiReport", version: "m-v2" },
      ]);
      for (let i = 0; i < 22; i++) {
        await issueWith([{ artifact: "PageProbe", version: "pp1" }]);
      }
      await issueWith([{ artifact: "OnlyOne", version: "soloVer1" }]);
      const expected = await s.api("ops", "impact");

      const page = await loginWeb("ops");
      try {
        await page.locator('button[aria-label="引用与纠错"]').first().click();
        const input = page.getByLabel("筛选发放记录");
        await input.waitFor({ state: "visible", timeout: 15000 });
        const section = page.locator("section.sheet", { has: input });
        const cards = section.locator("article");
        const totalEm = section.locator("header h2 em");
        const pagination = section.locator("nav.pagination");
        const pageText = async () =>
          (await pagination.count())
            ? (await pagination.innerText()).replace(/\s+/g, " ")
            : "";

        await input.fill("MultiReport");
        await pollUntil(
          async () =>
            Number(await totalEm.innerText()) === 1 &&
            (await cards.count()) === 1,
        );
        const multiText = await cards.first().innerText();
        assert.ok(multiText.includes("m-v1"));
        assert.ok(multiText.includes("m-v2"));
        await input.fill("MultiReport@m-v2");
        await pollUntil(
          async () =>
            Number(await totalEm.innerText()) === 1 &&
            (await cards.count()) === 1,
        );

        await input.fill("PageProbe");
        await pollUntil(
          async () =>
            Number(await totalEm.innerText()) === 22 &&
            (await cards.count()) === 20 &&
            (await pageText()).includes("第 1 / 2 页"),
        );
        await pagination.getByRole("button", { name: "下一页" }).click();
        await pollUntil(
          async () =>
            (await pageText()).includes("第 2 / 2 页") &&
            (await cards.count()) === 2,
        );

        await input.fill("OnlyOne");
        await pollUntil(
          async () =>
            Number(await totalEm.innerText()) === 1 &&
            (await cards.count()) === 1 &&
            (await cards.first().innerText()).includes("OnlyOne"),
        );
        assert.equal(
          await section.getByText("未找到匹配的发放记录").count(),
          0,
        );
        await input.fill("PageProbe");
        await pollUntil(
          async () =>
            (await cards.count()) === 20 &&
            (await pageText()).includes("第 1 / 2 页"),
        );

        await pagination.getByRole("button", { name: "下一页" }).click();
        await pollUntil(async () => (await pageText()).includes("第 2 / 2 页"));
        const fullPages = Math.ceil(expected.rows.length / 20);
        for (const q of ["   ", ""]) {
          await input.fill(q);
          await pollUntil(
            async () =>
              Number(await totalEm.innerText()) === expected.rows.length &&
              (await cards.count()) === Math.min(20, expected.rows.length) &&
              (await pageText()).includes(`第 1 / ${fullPages} 页`),
          );
        }
      } finally {
        await page.close();
      }
    },
  );
} finally {
  await s.stop();
}

const failed = results.filter((r) => !r.ok);
console.log(
  JSON.stringify({
    total: results.length,
    passed: results.length - failed.length,
    failed: failed.map((f) => ({
      id: f.id,
      name: f.name,
      error: f.error?.split("\n").slice(0, 4).join("\n"),
    })),
  }),
);
if (failed.length) process.exit(1);
