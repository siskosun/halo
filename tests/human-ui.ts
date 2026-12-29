import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import { topicName, sourceName } from "../packages/contracts/display.ts";

const original = "个人锦囊 · AI工程实践 · 1234abdc";
const draft = "D-00000000-0000-4000-9000-00001234abdc";
assert.equal(topicName(original), "个人锦囊 · AI工程实践");
assert.equal(topicName("发布版本 · 1234abdc"), "发布版本 · 1234abdc");
assert.equal(
  sourceName({ source: "研究记录", revision: "5", locator: "第 3 页" }),
  "研究记录 · 版本 5 · 第 3 页",
);
const s = await sandbox();
try {
  for (const [width, height] of [
    [1440, 900],
    [390, 844],
  ]) {
    const page = await s.login("ops", width);
    await page.setViewportSize({ width, height });
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const map = page.getByTestId("community-starmap");
    await map.waitFor();
    const expand = map.getByRole("button", {
      name: width > 760 ? "展开完整星图" : "展开全部领域",
    });
    await expand.click();
    await map.getByTestId("starmap-inspector").waitFor();
    await map.getByRole("button", { name: "收起星图" }).click();
    await expand.waitFor();
    if (width > 760) {
      const dots = map.locator(".starmapLegend .dot");
      await dots.first().waitFor();
      assert.equal(await dots.count(), 6);
      assert.ok((await dots.first().boundingBox())!.width >= 15);
      const legendText = await map.locator(".starmapLegend").innerText();
      assert.ok(
        legendText.includes("开放议题") && legendText.includes("待处理求助"),
      );
      assert.doesNotMatch(
        legendText,
        /薄荷绿|星环紫|暖珀金|珊瑚红|青靛|待解缺口/,
      );
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page
        .locator("animateMotion")
        .first()
        .waitFor({ state: "detached" });
    } else {
      assert.equal(await map.getByTestId("starmap-inspector").count(), 0);
      assert.ok(await page.locator(".top strong").isVisible());
      const task = await page.locator(".top select").boundingBox();
      assert.ok(task && task.width > 300);
      assert.equal(
        await map.locator(".starListItem").count(),
        await map.getByText("查经验", { exact: true }).count(),
      );
      const menu = page.getByRole("button", { name: "展开菜单", exact: true });
      await menu.click();
      const dialog = page.getByRole("dialog", { name: "导航菜单" });
      await dialog.waitFor();
      assert.ok(
        await dialog.evaluate(
          (d) => d.matches(":modal") && d.contains(document.activeElement),
        ),
      );
      await page.keyboard.press("Escape");
      await dialog.waitFor({ state: "detached" });
      assert.ok(await menu.evaluate((b) => b === document.activeElement));
      await menu.click();
      await dialog.getByRole("button", { name: "关闭菜单" }).click();
      await dialog.waitFor({ state: "detached" });
    }
    const nodes = map.locator("[data-orbit-index]");
    await nodes.first().waitFor();
    assert.ok((await nodes.count()) > 1);
    await nodes.first().focus();
    await page.keyboard.press("ArrowRight");
    await nodes.nth(1).locator("xpath=self::*[@aria-pressed='true']").waitFor();
    assert.ok(
      await nodes
        .nth(1)
        .evaluate(
          (n) =>
            n === document.activeElement && n.getAttribute("tabindex") === "0",
        ),
    );
    assert.equal(
      await map.locator('[data-orbit-index][tabindex="0"]').count(),
      1,
    );
    await s.shot(page, "human-star-" + width);
    await page.route("**/api/read_thread", async (route) => {
      const response = await route.fetch();
      const thread = await response.json();
      assert.ok(thread.evidence.length > 0);
      thread.title = original;
      thread.product = "ENG-COMMON";
      thread.release = "通用";
      Object.assign(thread.evidence[0], {
        source: "capsule:eng-common",
        revision: "personal-" + draft,
        locator: "repro:" + draft,
        live: false,
      });
      await route.fulfill({ response, json: thread });
    });
    await page.goto(s.origin + "/#topics?topic=" + s.seedData.topic);
    await page.reload();
    await page
      .getByRole("heading", { name: "个人锦囊 · AI工程实践", exact: true })
      .waitFor();
    const text = await page.locator("body").innerText();
    assert.doesNotMatch(
      text,
      /ENG-COMMON|1234abdc|capsule:eng-common|repro:D-|personal-D-/,
    );
    assert.match(text, /通用工程实践/);
    assert.match(text, /已撤回/);
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    await s.shot(page, "human-topic-" + width);
    const source = page.locator(".ev").first();
    await source.locator("summary").click();
    assert.ok((await source.innerText()).includes(draft));
    assert.ok(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth + 1,
      ),
    );
    assert.deepEqual(errors, []);
    await page.close();
    console.log("OK", width, height);
  }
} finally {
  await s.stop();
}
