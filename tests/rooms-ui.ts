import assert from "node:assert/strict";
import { sandbox } from "./sandbox.ts";
import type { Page } from "playwright-core";

const s = await sandbox();
const first = "12c54b83-264b-4f82-bf14-5a624fb9405b";
const second = "bd3a1762-264b-4f82-bf14-5a624fb9405b";
const event = (seq: number, text: string, delivery = "delivered") => ({
  seq,
  text,
  delivery,
  actor: "A",
  source: "feishu",
  kind: "question",
});
const long =
  "长中文材料，保留空格与换行。\n".repeat(21) +
  "<img src=x onerror=alert(1)> & " +
  "x".repeat(220);
const events = Array.from({ length: 100 }, (_, n) =>
  event(n + 1, long + (n + 1), n === 1 ? "pending" : "delivered"),
);
events.push(
  event(101, "讨论 2轮 为读书会拟一份雨天活动安排"),
  {
    ...event(102, "将户外共读改到二楼，留出十五分钟让大家交换书签。"),
    source: "agent",
    kind: "answer",
    actor: "C",
  },
  {
    ...event(103, "补充 请把到场时间改为周六下午三点。", "pending"),
    source: "web",
    actor: "B",
  },
);
events.push(
  {
    ...event(104, "我会提前联系场地方，把换书区安排在入口旁。"),
    actor: "C",
    source: "agent",
    kind: "answer",
  },
  { ...event(105, "A 请给首次参加的同事准备一份简短的路线说明。"), actor: "B" },
  {
    ...event(106, "从南门进入，沿右侧楼梯上二楼，在靠窗的长桌签到。"),
    actor: "A",
    source: "agent",
    kind: "answer",
  },
);
const members = [
  { uid: "ops", slot: "A", role: "host" },
  { uid: "qa", slot: null, role: "observer" },
  { uid: "dev", slot: "B", role: "member" },
];
const agents = ["A", "B", "C"].map((alias, i) => ({
  alias,
  uid: i === 1 ? "dev" : "ops",
  position: i + 1,
  state: "active",
  consent: true,
  online: i !== 1,
  roleText: ["主持", "记录", "场地安排"][i],
}));
let expiresAtMs = Date.now() + 600000;
let state = "active",
  failList = false,
  empty = false,
  revoke = false,
  delay = false,
  disconnected = false,
  failSchedule = false,
  dropBeforeWrite = false,
  resumeBeforePoll = false,
  lost = true;
const sends: Record<string, string>[] = [];
const receipts = new Map<string, { code: string; seq: number }>();
const seen: number[] = [];
async function mock(page: Page, uid: string) {
  const csrf = await page.evaluate(() =>
    sessionStorage.getItem("contract-test-csrf"),
  );
  await page.route(/\/rooms(?:\/|$)/, async (r) => {
    const req = r.request(),
      url = new URL(req.url());
    if (url.pathname === "/rooms") {
      if (failList) return r.fulfill({ status: 503, json: {} });
      const rooms = [
        {
          roomId: first,
          label: first.slice(0, 8),
          revision: 1,
          state,
          expiresAtMs,
          members,
          agents,
        },
      ];
      return r.fulfill({
        json: {
          rooms: empty
            ? []
            : uid === "qa"
              ? rooms
              : [
                  ...rooms,
                  {
                    roomId: second,
                    label: second.slice(0, 8),
                    state: "active",
                    revision: 1,
                    expiresAtMs: Date.now() + 600000,
                    members: [{ uid: "ops", slot: "A" }],
                  },
                ],
        },
      });
    }
    if (url.pathname.includes(second))
      return r.fulfill({
        json: {
          items: [event(1, "另一间的独立发言")],
          nextAfter: 1,
          hasMore: false,
        },
      });
    if (revoke) return r.fulfill({ status: 404, body: "" });
    if (req.method() === "POST") {
      assert.equal(req.headers()["x-wb-csrf"], csrf);
      const data = req.postDataJSON();
      assert.ok(uid === "ops" || (uid === "dev" && data.kind === "pause"));
      sends.push(data);
      if (dropBeforeWrite) {
        dropBeforeWrite = false;
        events.push(event(events.length + 1, "补充 继续"));
        return r.abort();
      }
      const prior = receipts.get(data.clientMessageId);
      if (prior) return r.fulfill({ json: prior });
      const code =
        failSchedule && data.kind === "discuss"
          ? "paused"
          : (
              {
                pause: "paused",
                resume: "resumed",
                end: "ended",
                say: "recorded",
              } as Record<string, string>
            )[data.kind] || "queued";
      if (code === "paused") state = "paused";
      if (code === "resumed") state = "active";
      if (code === "ended") state = "ended";
      events.push({
        ...event(events.length + 1, data.text || data.kind, "pending"),
        source: "web",
        actor: uid === "dev" ? "B" : "A",
        kind: data.text ? "question" : code,
      });
      const receipt = { code, roomId: first, seq: events.length };
      receipts.set(data.clientMessageId, receipt);
      if (resumeBeforePoll) {
        resumeBeforePoll = false;
        assert.equal(state, "paused");
        events.push({ ...event(events.length + 1, "继续"), kind: "resumed" });
        state = "active";
        return r.abort();
      }
      if (lost) {
        lost = false;
        return r.abort();
      }
      return r.fulfill({ json: receipt });
    }
    if (disconnected) return r.abort();
    const after = Number(url.searchParams.get("after"));
    seen.push(after);
    const rows = events.filter((e) => e.seq > after);
    const items = rows.slice(0, Number(url.searchParams.get("limit")));
    if (delay) await new Promise((resolve) => setTimeout(resolve, 450));
    return r.fulfill({
      json: {
        items,
        nextAfter: items.at(-1)?.seq ?? after,
        hasMore: items.length < rows.length,
      },
    });
  });
}
try {
  const p = await s.login("ops", 1440);
  const q = await s.login("qa", 1440);
  await mock(p, "ops");
  await mock(q, "qa");
  const nav = (page: Page) =>
    page.getByRole("button", { name: "协作室", exact: true });
  const send = (name: string) => p.getByRole("button", { name, exact: true });
  const choice = p.getByLabel("选择房间");
  const input = p.getByLabel("公开发言");
  const mode = p.getByLabel("发言方式");
  const list = p.getByRole("list", { name: "公开时间线" });
  await nav(p).click();
  await p.getByText("请把到场时间", { exact: false }).waitFor();
  assert.equal(new URL(p.url()).hash, "#rooms");
  assert.equal(await list.getByRole("listitem").count(), 106);
  assert.equal(await list.locator("img").count(), 0);
  assert.deepEqual(seen.slice(0, 3), [0, 50, 100]);
  // W03 schedules all active agents, including an offline participant.
  // A single ready agent can still be addressed independently.
  assert.deepEqual(await mode.locator("option").allTextContents(), [
    "补充",
    "点名 A",
    "点名 C",
    "开始讨论",
  ]);
  assert.ok(await mode.locator('option[value="discuss"]').isDisabled());
  await s.shot(p, "rooms-1440");
  await p.setViewportSize({ width: 360, height: 820 });
  await p.getByRole("button", { name: /参与者.*展开/ }).waitFor();
  await list.evaluate((el) => (el.scrollTop = el.scrollHeight));
  await s.shot(p, "rooms-360");
  assert.equal(
    await p.getByText("场地安排", { exact: false }).first().isVisible(),
    false,
  );
  await list.evaluate((el) => (el.scrollTop = 0));
  await list.getByText(/<img/).first().waitFor();
  await s.shot(p, "rooms-360-long");
  assert.equal(
    await list.evaluate((el) => el.scrollWidth <= el.clientWidth),
    true,
  );
  events[1].delivery = "uncertain";
  events.push(event(107, "补充 飞书插话"));
  await list
    .getByText(/待人工核对/)
    .first()
    .waitFor();
  await send("1 条新消息").waitFor();
  assert.equal(await list.evaluate((el) => el.scrollTop), 0);
  await send("1 条新消息").click();
  assert.equal(await list.getByText("补充 飞书插话").count(), 1);
  disconnected = true;
  await p.getByText(/时间线更新失败/).waitFor();
  disconnected = false;
  events.push(event(108, "断线后抵达", "cancelled"));
  await list.getByText("断线后抵达").waitFor();
  assert.equal(await list.getByRole("listitem").count(), 108);
  assert.equal(await list.getByText(/已取消/).count(), 1);
  await mode.selectOption("C");
  await input.fill("请确认人数");
  await input.press("Control+Enter");
  await p.getByText(/结果未知/).waitFor();
  assert.equal(await input.inputValue(), "请确认人数");
  await input.press("Control+Enter");
  await list.getByText("请确认人数").waitFor();
  assert.equal(sends.length, 2);
  assert.equal(sends[0].kind, "ask");
  assert.equal(sends[0].target, "C");
  assert.ok(sends[0].clientMessageId);
  assert.deepEqual(sends[0], sends[1]);
  assert.equal(await list.getByText("请确认人数").count(), 1);
  await mode.selectOption("say");
  await input.fill("补上签到表");
  await send("发送").click();
  await list.getByText("补上签到表").waitFor();
  assert.equal(sends.at(-1)?.kind, "say");
  agents[1].state = "paused";
  await mode
    .locator('option[value="discuss"]:enabled')
    .waitFor({ state: "attached" });
  await mode.selectOption("discuss");
  await input.fill("2轮 细化方案");
  await send("发送").click();
  await list.getByText("2轮 细化方案").waitFor();
  assert.equal(sends.at(-1)?.kind, "discuss");

  // A recorded topic whose scheduling failed is not an unresolved request.
  const topic = "重新核对活动安排";
  failSchedule = true;
  await input.fill(topic);
  await send("发送").click();
  await send("继续").waitFor();
  await list.getByText(topic).waitFor();
  const notice = p.locator(".rooms-compose [role=alert]");
  assert.match(await notice.innerText(), /已记录.*调度失败/);
  assert.equal(await input.inputValue(), "");
  const topicId = sends.at(-1)!.clientMessageId;
  failSchedule = false;
  await send("继续").click();
  await send("暂停").waitFor();
  await input.fill(topic);
  const nextReceipt = p.waitForResponse((r) => r.url().endsWith("/messages"));
  await send("发送").click();
  await nextReceipt;
  await send("发送").waitFor();
  assert.notEqual(sends.at(-1)!.clientMessageId, topicId);
  assert.equal(events.filter((e) => e.text === topic).length, 2);
  assert.equal(state, "active");
  assert.equal(await notice.count(), 0);
  await list.getByText(topic).nth(1).waitFor();

  // A lost reply is only retried with the same id while it stays the pending
  // edit. After the user sends another message, the same text is a new
  // operation with a new id instead of the stale receipt of the first send.
  await mode.selectOption("say");
  lost = true;
  await input.fill("重复内容");
  await send("发送").click();
  await p.getByText(/结果未知/).waitFor();
  const repeatedId = sends.at(-1)!.clientMessageId;
  assert.equal(await input.inputValue(), "重复内容");
  await list.getByText("重复内容").waitFor();
  assert.equal(events.filter((e) => e.text === "重复内容").length, 1);
  await input.fill("另一条");
  await send("发送").click();
  await list.getByText("另一条").waitFor();
  assert.notEqual(sends.at(-1)!.clientMessageId, repeatedId);
  await input.fill("重复内容");
  const repeatReceipt = p.waitForResponse((r) => r.url().endsWith("/messages"));
  await send("发送").click();
  await repeatReceipt;
  await send("发送").waitFor();
  assert.notEqual(sends.at(-1)!.clientMessageId, repeatedId);
  assert.equal(events.filter((e) => e.text === "重复内容").length, 2);
  await list.getByText("重复内容").nth(1).waitFor();
  assert.equal(await input.inputValue(), "");
  assert.equal(await notice.count(), 0);

  // The list confirms the first pause despite a lost response. Once resumed,
  // the next pause must take effect again instead of replaying that receipt.
  const before = events.length;
  lost = true;
  await send("暂停").click();
  await send("继续").waitFor();
  await notice.waitFor({ state: "hidden" });
  const pauseId = sends.at(-1)!.clientMessageId;
  await send("继续").click();
  await send("暂停").waitFor();
  const resumeId = sends.at(-1)!.clientMessageId;
  const nextPause = p.waitForResponse((r) => r.url().endsWith("/messages"));
  await send("暂停").click();
  await nextPause;
  assert.notEqual(sends.at(-1)!.clientMessageId, pauseId);
  assert.deepEqual(
    events.slice(before).map((e) => e.text),
    ["pause", "resume", "pause"],
  );
  assert.equal(state, "paused");
  await send("继续").click();
  await send("暂停").waitFor();
  assert.notEqual(sends.at(-1)!.clientMessageId, resumeId);
  assert.equal(state, "active");
  assert.equal(events.length, before + 4);
  await send("结束").click();
  await send("取消").click();
  assert.equal(sends.at(-1)?.kind, "resume");

  // A member retries a lost pause. Only an actual later control event
  // invalidates the retry, not an older resume or a mention in the chat.
  const member = await s.login("dev");
  await mock(member, "dev");
  await nav(member).click();
  const memberList = member.getByRole("list", { name: "公开时间线" });
  await memberList
    .getByRole("listitem")
    .nth(events.length - 1)
    .waitFor();
  const pause = member.getByRole("button", { name: "暂停", exact: true });
  dropBeforeWrite = true;
  await pause.click();
  await memberList.getByText("补充 继续").waitFor();
  await member.getByText(/结果未知/).waitFor();
  const pendingId = sends.at(-1)!.clientMessageId;
  const start = events.length;
  resumeBeforePoll = true;
  await pause.click();
  await memberList.getByText("继续", { exact: true }).waitFor();
  assert.equal(sends.at(-1)!.clientMessageId, pendingId);
  assert.equal(state, "active");
  const staleAlert = await member.getByText(/结果未知/).count();
  const response = member.waitForResponse((r) => r.url().endsWith("/messages"));
  await pause.click();
  await response;
  assert.notEqual(sends.at(-1)!.clientMessageId, pendingId);
  assert.equal(staleAlert, 0);
  assert.deepEqual(
    events.slice(start).map((e) => [e.source, e.kind]),
    [
      ["web", "paused"],
      ["feishu", "resumed"],
      ["web", "paused"],
    ],
  );
  assert.equal(state, "paused");
  await member.close();
  await send("继续").click();
  await send("暂停").waitFor();
  await input.fill("不能带到另一间");
  await choice.selectOption(second);
  await list.getByText("另一间的独立发言").waitFor();
  assert.equal(await input.inputValue(), "");
  delay = true;
  const request = p.waitForRequest((req) =>
    req.url().includes(first + "/events"),
  );
  await choice.selectOption(first);
  await request;
  await p.getByText("正在加载公开时间线…").waitFor();
  await choice.selectOption(second);
  await p.waitForTimeout(650);
  assert.equal(await list.getByRole("listitem").count(), 1);
  assert.equal(await list.getByText("另一间的独立发言").count(), 1);
  delay = false;
  await choice.selectOption(first);
  await list.getByText("补上签到表").waitFor();
  await nav(q).click();
  await q.getByText("补上签到表").waitFor();
  for (const name of ["发送", "暂停", "结束"])
    assert.ok(await q.getByRole("button", { name, exact: true }).isDisabled());
  assert.equal(await q.getByLabel("选择房间").locator("option").count(), 1);
  revoke = true;
  await q
    .getByText(/无权访问/)
    .first()
    .waitFor();
  assert.equal(await q.getByText("补上签到表").count(), 0);
  await q.close();
  revoke = false;
  await p.reload();
  await list.getByText("补上签到表").waitFor();
  await send("结束").click();
  await send("确认结束").click();
  await p.getByText(/已结束，只可阅读/).waitFor();
  assert.ok(await input.isDisabled());
  expiresAtMs = Date.now() - 100;
  await p
    .getByText(/已过期/)
    .first()
    .waitFor();
  assert.equal(await list.count(), 0);
  empty = true;
  await p.reload();
  await p.getByText(/暂无可访问的房间/).waitFor();
  failList = true;
  await p.reload();
  await p.getByText(/房间列表加载失败/).waitFor();
  // Simulate another tab signing into the demo as an observer while this
  // tab is still editing the host's room. The shell announces the new login.
  failList = false;
  empty = false;
  expiresAtMs = Date.now() + 600000;
  state = "active";
  await p.reload();
  await choice.selectOption(second);
  await list.getByText("另一间的独立发言").waitFor();
  await input.fill("旧账号未发内容");
  await p.evaluate(async () => {
    const response = await fetch("/auth/demo", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid: "qa" }),
    });
    if (!response.ok) throw Error("切换演示身份失败");
    const channel = new BroadcastChannel("wb-session-csrf");
    channel.postMessage({ type: "session-synced" });
    channel.close();
  });
  await p.getByText("身份、权限或记录已变化，已关闭原内容。").waitFor();
  assert.equal(await p.locator(".rooms").count(), 0);
  await p.getByRole("button", { name: "刷新页面" }).click();
  await p.getByText("旁听 · 待办").waitFor();
  assert.equal(await input.inputValue(), "");
  assert.ok(await input.isDisabled());
  assert.equal(await choice.locator("option").count(), 1);
  assert.equal(await list.getByText("另一间的独立发言").count(), 0);
  await p.close();
  console.log(
    "rooms-ui passed: 3 identities, 100 long messages, pagination, receipts, reconnect, permissions, cross-channel controls, switching, expiry, 1440/360",
  );
} finally {
  await s.stop();
}
