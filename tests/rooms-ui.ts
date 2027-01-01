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
  agentId: "ag-" + alias,
  uid: i === 1 ? "dev" : "ops",
  position: i + 1,
  state: "active",
  consent: true,
  online: i !== 1,
  roleText: ["主持", "记录", "场地安排"][i],
}));
let syncState: {
  policy: "full" | "digest" | "notice";
  revision: number;
  pending?: {
    id: string;
    policy: string;
    baseRevision: number;
    createdBy: string;
    createdAtMs: number;
    required: string[];
    confirmed: string[];
  };
} = { policy: "full", revision: 3 };
let summariesRevision = 1;
let summaries: any[] = [];
let nextDrafts: any[] = [];
let invitations: { roomId: string; role: string }[] = [];
let accepted = false;
const syncPosts: Record<string, unknown>[] = [];
const summaryPosts: Record<string, unknown>[] = [];
const managePosts: Record<string, unknown>[] = [];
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
// B11 (#159): 网页独立房间、绑群与解绑的 mock 状态。
const webId = "5a3f2c1e-264b-4f82-bf14-5a624fb9405b";
const webTopic = "6b4f3d2e-264b-4f82-bf14-5a624fb9405b";
const webDigest = "a".repeat(64);
let webRoom: {
  origin: "web" | "feishu";
  linkStartSeq: number | null;
  revision: number;
} | null = null;
const webState = () => webRoom;
let webDisabled = false;
let failNextLink = false;
let busyUnlink = false;
let webCollab = false;
const createPosts: string[] = [];
const originPosts: Record<string, unknown>[] = [];
const webEvents = [
  {
    seq: 1,
    text: "网页独立房间已开启",
    delivery: "delivered",
    actor: "system",
    source: "system",
    kind: "opened",
  },
  {
    seq: 2,
    text: "网页房里的公开提问",
    delivery: "delivered",
    actor: "member",
    source: "web",
    kind: "question",
  },
];
async function mock(page: Page, uid: string) {
  const csrf = await page.evaluate(() =>
    sessionStorage.getItem("contract-test-csrf"),
  );
  await page.route(/\/rooms(?:\/|$)/, async (r) => {
    const req = r.request(),
      url = new URL(req.url());
    if (url.pathname === "/rooms") {
      if (req.method() === "POST") {
        assert.equal(req.headers()["x-wb-csrf"], csrf);
        assert.deepEqual(req.postDataJSON(), {});
        createPosts.push(uid);
        if (webDisabled) return r.fulfill({ status: 404, body: "" });
        webRoom ??= { origin: "web", linkStartSeq: null, revision: 1 };
        return r.fulfill({
          json: {
            code: "created",
            roomId: webId,
            label: webId.slice(0, 8),
            state: "active",
            revision: webRoom.revision,
            expiresAtMs: Date.now() + 600000,
            origin: "web",
          },
        });
      }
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
      const listed = empty
        ? []
        : uid === "new"
          ? accepted
            ? rooms
            : []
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
              ];
      const webEntry =
        webRoom && (uid === "ops" || uid === "qa")
          ? [
              {
                roomId: webId,
                label: webId.slice(0, 8),
                revision: webRoom.revision,
                state: "active",
                expiresAtMs: Date.now() + 600000,
                members: [
                  { uid: "ops", slot: null, role: "host" },
                  { uid: "qa", slot: null, role: "member" },
                ],
                origin: webRoom.origin,
                ...(webRoom.linkStartSeq !== null
                  ? { linkStartSeq: webRoom.linkStartSeq }
                  : {}),
              },
            ]
          : [];
      return r.fulfill({
        json: {
          rooms: [...listed, ...webEntry],
          ...(invitations.length ? { invitations } : {}),
        },
      });
    }
    // B11 (#159): 网页独立房间的绑群、解绑、时间线与话题。
    if (url.pathname.includes(webId)) {
      if (req.method() === "POST") {
        assert.equal(req.headers()["x-wb-csrf"], csrf);
        const data = req.postDataJSON();
        if (!url.pathname.endsWith("/link-group"))
          return r.fulfill({ status: 404, body: "" });
        originPosts.push({ actor: uid, ...data });
        if (!webRoom) return r.fulfill({ status: 404, body: "" });
        if (data.action === "preview")
          return r.fulfill({
            json: {
              roomId: webId,
              origin: webRoom.origin,
              revision: webRoom.revision,
              linked: webRoom.origin === "feishu",
              startSeq: webRoom.linkStartSeq ?? 5,
              candidates:
                webRoom.origin === "web"
                  ? [
                      {
                        chatId: "group",
                        groupSize: 3,
                        diff: { missingInGroup: [], notInRoom: [] },
                        canLink: true,
                        digest: webDigest,
                      },
                      {
                        chatId: "group2",
                        groupSize: 2,
                        diff: { missingInGroup: ["qa"], notInRoom: [] },
                        canLink: false,
                        reason: "members_not_in_group",
                        digest: "b".repeat(64),
                      },
                    ]
                  : [],
            },
          });
        if (data.action === "link") {
          if (failNextLink) {
            failNextLink = false;
            return r.fulfill({ status: 409, json: { code: "stale_group" } });
          }
          if (
            data.expectedDigest !== webDigest ||
            data.expectedRevision !== webRoom.revision ||
            webRoom.origin !== "web"
          )
            return r.fulfill({ status: 409, json: { code: "stale_group" } });
          webRoom = {
            origin: "feishu",
            linkStartSeq: 5,
            revision: webRoom.revision + 1,
          };
          return r.fulfill({
            json: {
              code: "ok",
              roomId: webId,
              origin: "feishu",
              chatId: data.chatId,
              linkStartSeq: 5,
              revision: webRoom.revision,
            },
          });
        }
        if (data.action === "unlink") {
          if (busyUnlink)
            return r.fulfill({ status: 409, json: { code: "busy" } });
          if (
            data.expectedRevision !== webRoom.revision ||
            webRoom.origin !== "feishu"
          )
            return r.fulfill({ status: 409, json: { code: "stale_revision" } });
          webRoom = {
            origin: "web",
            linkStartSeq: null,
            revision: webRoom.revision + 1,
          };
          return r.fulfill({
            json: {
              code: "ok",
              roomId: webId,
              origin: "web",
              revision: webRoom.revision,
            },
          });
        }
        return r.fulfill({ status: 400, body: "" });
      }
      if (url.pathname.endsWith("/events")) {
        const after = Number(url.searchParams.get("after"));
        const rows = webEvents.filter((e) => e.seq > after);
        return r.fulfill({
          json: {
            items: rows,
            nextAfter: rows.at(-1)?.seq ?? after,
            hasMore: false,
          },
        });
      }
      if (url.pathname.endsWith("/topics"))
        return webCollab
          ? r.fulfill({
              json: {
                topics: [
                  {
                    topicId: webTopic,
                    title: "网页独立话题",
                    ownerUid: "ops",
                    revision: 1,
                    state: "active",
                    createdAtMs: Date.now(),
                    expiresAtMs: Date.now() + 600000,
                  },
                ],
              },
            })
          : r.fulfill({ status: 404, body: "" });
      if (url.pathname.endsWith("/invitations"))
        return webCollab
          ? r.fulfill({ json: { invitations: [], waiting: null } })
          : r.fulfill({ status: 404, body: "" });
      if (url.pathname.endsWith("/agents"))
        return r.fulfill({ json: { agents: [] } });
      return r.fulfill({ status: 404, body: "" });
    }
    if (
      url.pathname.endsWith("/sync") ||
      url.pathname.endsWith("/summaries") ||
      (url.pathname.endsWith("/members") && !url.pathname.includes(second))
    ) {
      if (revoke) return r.fulfill({ status: 404, body: "" });
      const kind = url.pathname.endsWith("/sync")
        ? "sync"
        : url.pathname.endsWith("/summaries")
          ? "summaries"
          : "members";
      if (req.method() === "POST") {
        assert.equal(req.headers()["x-wb-csrf"], csrf);
        const data = req.postDataJSON();
        if (kind === "members") {
          managePosts.push({ actor: uid, ...data });
          if (data.action === "accept") {
            accepted = true;
            invitations = [];
            members.push({ uid: "new", slot: null as any, role: "member" });
          }
          if (data.action === "shareHistory") {
            const me = members.find((m) => m.uid === uid);
            if (me) (me as { shareHistory?: boolean }).shareHistory = true;
          }
          return r.fulfill({ json: { code: "ok" } });
        }
        if (kind === "sync") {
          syncPosts.push({ actor: uid, ...data });
          if (data.action === "set")
            syncState = {
              policy: data.policy,
              revision: syncState.revision + 1,
            };
          else if (data.action === "propose")
            syncState = {
              ...syncState,
              pending: {
                id: "p-ui",
                policy: data.policy,
                baseRevision: syncState.revision,
                createdBy: uid,
                createdAtMs: Date.now(),
                required: ["dev", "ops"],
                confirmed: [],
              },
            };
          else if (data.action === "confirm" && syncState.pending) {
            const pending = {
              ...syncState.pending,
              confirmed: [...syncState.pending.confirmed, uid],
            };
            if (pending.required.every((w) => pending.confirmed.includes(w)))
              syncState = {
                policy: pending.policy as "full",
                revision: syncState.revision + 1,
              };
            else syncState = { ...syncState, pending };
          } else if (data.action === "withdraw")
            syncState = {
              policy: syncState.policy,
              revision: syncState.revision,
            };
          return r.fulfill({ json: { code: "ok", sync: syncState } });
        }
        summaryPosts.push({ actor: uid, ...data });
        if (data.action === "request") {
          summariesRevision++;
          const draft =
            nextDrafts.shift() ??
            ({
              draftId: "aaaaaaaa-1111-4111-8111-111111111111",
              agentId: data.agentId,
              floorSeq: 1,
              fromSeq: 1,
              toSeq: events.length,
              state: "draft",
              text: "共识：按方案推进 #1\n下一步：整理发布材料 #2",
              citations: [1, 2],
              createdAtMs: Date.now(),
            } as any);
          summaries = [draft, ...summaries];
          return r.fulfill({ json: { code: "ok", jobId: "job-ui", ...draft } });
        }
        if (data.action === "confirm") {
          summariesRevision++;
          const draft = summaries.find((d) => d.draftId === data.draftId);
          if (!draft || draft.state !== "draft")
            return r.fulfill({ status: 409, json: { code: "conflict" } });
          draft.state = "published";
          events.push({
            ...event(events.length + 1, "【阶段总结】\n" + draft.text),
            source: "agent",
            actor: "C",
            kind: "answer",
          });
          return r.fulfill({
            json: {
              code: "ok",
              action: "confirm",
              draftId: draft.draftId,
              seq: events.length,
              channel: syncState.policy === "notice" ? "web" : "feishu",
            },
          });
        }
        if (data.action === "discard") {
          summariesRevision++;
          summaries = summaries.filter((d) => d.draftId !== data.draftId);
          return r.fulfill({ json: { code: "ok", action: "discard" } });
        }
      }
      if (kind === "sync") return r.fulfill({ json: syncState });
      return r.fulfill({
        json: {
          revision: summariesRevision,
          summaries: summaries.filter(
            (d) => d.state === "draft" || d.state === "invalid",
          ),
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
    // C04 (#162): 汇报面板自检 GET /reports 与 /reports/public；旧部署未开启时
    // 与真实服务端一致返回 404（面板据此渲染 null，不改变本测试的既有断言）。
    if (
      url.pathname.endsWith("/reports") ||
      url.pathname.endsWith("/reports/public")
    )
      return r.fulfill({ status: 404, body: "" });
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
    await p
      .locator("#rooms-roster")
      .getByText("场地安排", { exact: false })
      .first()
      .isVisible(),
    false,
    "窄屏默认收起参与者与 Agent 详情",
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

  // ---------- W05 (#133): 邀请、成员/Agent 管理、同步策略与阶段总结 ----------
  invitations = [{ roomId: first, role: "member" }];
  const invitee = await s.login("new", 1440);
  await mock(invitee, "new");
  await nav(invitee).click();
  await invitee.getByRole("heading", { name: "待接受的邀请" }).waitFor();
  await invitee.getByRole("button", { name: "接受邀请" }).click();
  await invitee.getByText("请把到场时间", { exact: false }).waitFor();
  assert.deepEqual(managePosts.at(-1), { actor: "new", action: "accept" });
  await s.shot(invitee, "rooms-invite-1440");
  await invitee.close();

  const host = await s.login("ops", 1440);
  await mock(host, "ops");
  await nav(host).click();
  await host.getByText("请把到场时间", { exact: false }).waitFor();
  await s.shot(host, "rooms-1440-panels");
  // 房主可移除成员、调整 Agent 发言顺序、邀请旁听
  await host.getByRole("button", { name: "移除 qa" }).waitFor();
  await host.getByRole("button", { name: "移除 new" }).waitFor();
  const orderSaved = host.waitForResponse((r) => r.url().endsWith("/members"));
  await host.getByLabel("发言顺序 C").selectOption("1");
  await orderSaved;
  assert.deepEqual(managePosts.at(-1), {
    actor: "ops",
    action: "configure",
    agentId: "ag-C",
    position: 1,
    state: "active",
  });
  await host.getByLabel("邀请用户").fill("other");
  await host.getByLabel("邀请角色").selectOption("observer");
  const invited = host.waitForResponse((r) => r.url().endsWith("/members"));
  await host.getByRole("button", { name: "发出邀请" }).click();
  await invited;
  assert.deepEqual(managePosts.at(-1), {
    actor: "ops",
    action: "invite",
    uid: "other",
    role: "observer",
  });
  // 同步策略面板：当前策略与受众预览
  const policy = host.getByLabel("同步策略");
  await policy.getByRole("button", { name: "当前：完整同步" }).waitFor();
  assert.match(
    await host.locator(".rooms-audience").innerText(),
    /网页成员 \+ 飞书群（全群可见）/,
  );
  // 收紧必须经过确认提示
  await policy.getByRole("button", { name: "切换到：仅通知" }).click();
  await policy.getByText(/收紧为仅通知/).waitFor();
  const narrowed = host.waitForResponse((r) => r.url().endsWith("/sync"));
  await policy.getByRole("button", { name: "确认收紧" }).click();
  await narrowed;
  assert.equal(syncPosts.at(-1)?.action, "set");
  assert.equal(syncPosts.at(-1)?.policy, "notice");
  await policy.getByRole("button", { name: "当前：仅通知" }).waitFor();
  await host
    .locator(".rooms-audience")
    .getByText(/受众预览：仅网页房间成员可见/)
    .waitFor();
  await s.shot(host, "rooms-1440-notice");
  // 扩大须提案并由活跃成员逐一确认
  await policy.getByRole("button", { name: "切换到：完整同步" }).click();
  await policy
    .getByText(/待确认扩大：完整同步（已确认\s*0\s*\/\s*2）/)
    .waitFor();
  assert.equal(syncPosts.at(-1)?.action, "propose");
  await policy.getByRole("button", { name: "撤回提议" }).waitFor();
  const hostConfirmed = host.waitForResponse((r) => r.url().endsWith("/sync"));
  await policy.getByRole("button", { name: "确认扩大" }).click();
  await hostConfirmed;
  await policy
    .getByText(/待确认扩大：完整同步（已确认\s*1\s*\/\s*2）/)
    .waitFor();
  assert.equal(
    await policy.getByRole("button", { name: "确认扩大" }).count(),
    0,
  );
  await s.shot(host, "rooms-1440-pending");

  const member2 = await s.login("dev", 1440);
  await mock(member2, "dev");
  await nav(member2).click();
  await member2.getByText("请把到场时间", { exact: false }).waitFor();
  const memberPolicy = member2.getByLabel("同步策略");
  await memberPolicy
    .getByText(/待确认扩大：完整同步（已确认\s*1\s*\/\s*2）/)
    .waitFor();
  assert.equal(
    await memberPolicy.getByRole("button", { name: "撤回提议" }).count(),
    0,
    "普通成员不能撤回提议",
  );
  const memberConfirmed = member2.waitForResponse((r) =>
    r.url().endsWith("/sync"),
  );
  await memberPolicy.getByRole("button", { name: "确认扩大" }).click();
  await memberConfirmed;
  await policy.getByRole("button", { name: "当前：完整同步" }).waitFor();
  assert.equal(syncState.policy, "full");
  assert.equal(syncState.pending, undefined);
  await host
    .locator(".rooms-audience")
    .getByText(/受众预览：网页成员 \+ 飞书群（全群可见）/)
    .waitFor();
  // 成员可同意共享历史
  const shared = member2.waitForResponse((r) => r.url().endsWith("/members"));
  await member2.getByRole("button", { name: "同意共享历史" }).click();
  await shared;
  assert.equal(managePosts.at(-1)?.action, "shareHistory");
  await member2.getByText("已同意后续 Agent 使用较早的公开上下文").waitFor();
  await member2.close();

  // 阶段总结：草稿仅本人可见，确认前不进时间线
  const summary = host.getByLabel("阶段总结");
  const timeline = host.getByRole("list", { name: "公开时间线" });
  await summary.getByRole("button", { name: "生成总结草稿" }).waitFor();
  assert.deepEqual(
    await summary
      .getByLabel("选择总结 Agent")
      .locator("option")
      .allTextContents(),
    ["A · 主持", "C · 场地安排"],
  );
  const asked = host.waitForResponse((r) => r.url().endsWith("/summaries"));
  await summary.getByRole("button", { name: "生成总结草稿" }).click();
  await asked;
  assert.equal(summaryPosts.at(-1)?.action, "request");
  assert.equal(summaryPosts.at(-1)?.agentId, "ag-A");
  const draft = host.getByRole("article", { name: "总结草稿 aaaaaaaa" });
  await draft.getByText("仅我可见的草稿").waitFor();
  await draft.getByText("按方案推进", { exact: false }).waitFor();
  assert.equal(
    await timeline.getByText("按方案推进", { exact: false }).count(),
    0,
  );
  await s.shot(host, "rooms-1440-draft");
  const published = host.waitForResponse((r) => r.url().endsWith("/summaries"));
  await draft.getByRole("button", { name: "确认公开" }).click();
  await published;
  assert.equal(summaryPosts.at(-1)?.action, "confirm");
  await summary.getByText("阶段总结已公开并进入飞书群发送队列。").waitFor();
  await timeline.getByText("按方案推进", { exact: false }).first().waitFor();
  await draft.waitFor({ state: "detached" });
  // 越界引用草稿：标为无效、不提供确认公开
  nextDrafts = [
    {
      draftId: "bbbbbbbb-2222-4222-8222-222222222222",
      agentId: "ag-A",
      floorSeq: 1,
      fromSeq: 1,
      toSeq: 1,
      state: "invalid",
      text: "越界引用 #999",
      citations: [999],
      createdAtMs: Date.now(),
    },
  ];
  const askedInvalid = host.waitForResponse((r) =>
    r.url().endsWith("/summaries"),
  );
  await summary.getByRole("button", { name: "生成总结草稿" }).click();
  await askedInvalid;
  const invalidDraft = host.getByRole("article", { name: "总结草稿 bbbbbbbb" });
  await invalidDraft
    .getByText(/引用不在可见范围内，草稿无效且不会公开/)
    .waitFor();
  assert.equal(
    await invalidDraft.getByRole("button", { name: "确认公开" }).count(),
    0,
  );
  await s.shot(host, "rooms-1440-invalid-draft");
  const dropped = host.waitForResponse((r) => r.url().endsWith("/summaries"));
  await invalidDraft.getByRole("button", { name: "丢弃草稿" }).click();
  await dropped;
  assert.equal(summaryPosts.at(-1)?.action, "discard");
  await invalidDraft.waitFor({ state: "detached" });
  // 无在线 Agent：历史保留、提示稍后重试，不隐藏面板
  agents.forEach((a) => (a.online = false));
  await host.reload();
  await host.getByText("请把到场时间", { exact: false }).waitFor();
  await summary.getByText("暂无在线 Agent，历史已保留，请稍后重试").waitFor();
  await host.setViewportSize({ width: 360, height: 820 });
  await host.getByRole("button", { name: /参与者.*展开/ }).waitFor();
  await s.shot(host, "rooms-360-panels");
  await host.close();

  // ---------- B11 (#159): 网页独立发起、绑群与解绑 ----------
  empty = true;
  const webHost = await s.login("ops", 1440);
  await mock(webHost, "ops");
  await nav(webHost).click();
  await webHost.getByRole("heading", { name: "暂无可访问的房间" }).waitFor();
  // 功能未开放（空 404）时静默失败：不弹错误，空态原样保留。
  webDisabled = true;
  const deniedCreate = webHost.waitForResponse(
    (r) => r.url().endsWith("/rooms") && r.request().method() === "POST",
  );
  await webHost.getByRole("button", { name: "发起网页房间" }).click();
  assert.equal((await deniedCreate).status(), 404);
  await webHost.getByRole("button", { name: "发起网页房间" }).waitFor();
  assert.equal(await webHost.locator(".rooms [role=alert]").count(), 0);
  assert.equal(await webHost.getByText("暂无可访问的房间").count(), 1);
  webDisabled = false;
  const created = webHost.waitForResponse(
    (r) => r.url().endsWith("/rooms") && r.request().method() === "POST",
  );
  await webHost.getByRole("button", { name: "发起网页房间" }).click();
  assert.equal((await created).status(), 200);
  const origin = webHost.getByRole("region", { name: "网页独立房间" });
  await origin.waitFor();
  assert.deepEqual(createPosts, ["ops", "ops"]);
  // 网页房没有同步策略、阶段总结与旧发言区，只有房间内的公开讨论。
  assert.equal(await webHost.getByLabel("同步策略").count(), 0);
  assert.equal(await webHost.getByLabel("阶段总结").count(), 0);
  assert.equal(await webHost.getByLabel("公开发言").count(), 0);
  assert.match(await origin.innerText(), /不绑定任何飞书群/);
  const webList = webHost.getByRole("list", { name: "公开时间线" });
  await webList.getByText("网页房里的公开提问").waitFor();
  // 绑群预览：白名单群逐个列出成员差异；缺成员的群给出原因且不可绑定。
  const previewed = webHost.waitForResponse((r) =>
    r.url().endsWith("/link-group"),
  );
  await origin.getByRole("button", { name: "绑定飞书群" }).click();
  await previewed;
  assert.deepEqual(originPosts.at(-1), { actor: "ops", action: "preview" });
  await origin
    .getByRole("button", { name: "绑定 group", exact: true })
    .waitFor();
  assert.equal(
    await origin
      .getByRole("button", { name: "绑定 group2", exact: true })
      .count(),
    0,
  );
  await origin.getByText("不在群里的房间成员：qa").waitFor();
  await origin.getByText("房间成员不在群中").waitFor();
  await s.shot(webHost, "rooms-web-1440");
  // 群成员刚变化：409 stale_group 翻成提示，网页房保持原状。
  failNextLink = true;
  await origin.getByRole("button", { name: "绑定 group", exact: true }).click();
  await origin
    .getByText("绑定后只有新消息会同步到 group，此前的讨论不会补发。")
    .waitFor();
  const stale = webHost.waitForResponse((r) => r.url().endsWith("/link-group"));
  await origin.getByRole("button", { name: "确认绑定" }).click();
  assert.equal((await stale).status(), 409);
  await origin.getByText("群成员刚刚变化，请重新核对差异后再确认。").waitFor();
  assert.equal(originPosts.at(-1)?.action, "link");
  assert.equal(originPosts.at(-1)?.expectedDigest, webDigest);
  assert.equal(webState()?.origin, "web");
  // 重新核对后确认绑定：只同步之后的新消息。
  const again = webHost.waitForResponse((r) => r.url().endsWith("/link-group"));
  await origin.getByRole("button", { name: "重新核对群成员" }).click();
  await again;
  await origin.getByRole("button", { name: "绑定 group", exact: true }).click();
  const linked = webHost.waitForResponse((r) =>
    r.url().endsWith("/link-group"),
  );
  await origin.getByRole("button", { name: "确认绑定" }).click();
  assert.equal((await linked).status(), 200);
  assert.deepEqual(originPosts.at(-1), {
    actor: "ops",
    action: "link",
    chatId: "group",
    expectedRevision: 1,
    expectedDigest: webDigest,
  });
  const bound = webHost.getByRole("region", { name: "飞书群绑定" });
  await bound.waitFor();
  assert.match(await bound.innerText(), /只有 #5 及之后的新消息会同步到群里/);
  assert.equal(
    await webHost.getByRole("region", { name: "网页独立房间" }).count(),
    0,
  );
  await s.shot(webHost, "rooms-web-linked-1440");
  // 还有待送达飞书消息：409 busy，保持已绑定。
  busyUnlink = true;
  await bound.getByRole("button", { name: "解除绑定" }).click();
  await bound.getByText("解除后新消息只在网页送达，不再发到群里。").waitFor();
  const busyResp = webHost.waitForResponse((r) =>
    r.url().endsWith("/link-group"),
  );
  await bound.getByRole("button", { name: "确认解除" }).click();
  assert.equal((await busyResp).status(), 409);
  await bound.getByText("还有待送达的飞书消息，请稍后再解除绑定。").waitFor();
  assert.equal(webState()?.origin, "feishu");
  busyUnlink = false;
  await bound.getByRole("button", { name: "解除绑定" }).click();
  const freed = webHost.waitForResponse((r) => r.url().endsWith("/link-group"));
  await bound.getByRole("button", { name: "确认解除" }).click();
  assert.equal((await freed).status(), 200);
  assert.deepEqual(originPosts.at(-1), {
    actor: "ops",
    action: "unlink",
    expectedRevision: 2,
  });
  await webHost.getByRole("region", { name: "网页独立房间" }).waitFor();
  assert.equal(webState()?.origin, "web");
  assert.equal(webState()?.linkStartSeq, null);
  // 窄屏 360：网页独立房间与候选群不溢出。
  await webHost.setViewportSize({ width: 360, height: 820 });
  const narrowPreview = webHost.waitForResponse((r) =>
    r.url().endsWith("/link-group"),
  );
  await webHost
    .getByRole("region", { name: "网页独立房间" })
    .getByRole("button", { name: "绑定飞书群" })
    .click();
  await narrowPreview;
  await webHost
    .getByRole("button", { name: "绑定 group", exact: true })
    .waitFor();
  await s.shot(webHost, "rooms-web-360");
  // 话题能力开启后：网页房仍不出现同步策略与阶段总结，只多出话题与请求面板。
  webCollab = true;
  await webHost.setViewportSize({ width: 1440, height: 900 });
  await webHost.reload();
  await webHost.getByLabel("选择房间").selectOption(webId);
  await webHost.getByLabel("选择话题").waitFor();
  await webHost.getByRole("region", { name: "网页独立房间" }).waitFor();
  await webHost.getByText("网页房里的公开提问").waitFor();
  assert.equal(await webHost.getByLabel("同步策略").count(), 0);
  assert.equal(await webHost.getByLabel("阶段总结").count(), 0);
  assert.equal(await webHost.getByLabel("公开发言").count(), 0);
  await webHost.close();
  // 非房主只能看到网页房状态，没有绑定入口。
  const webMember = await s.login("qa", 1440);
  await mock(webMember, "qa");
  await nav(webMember).click();
  await webMember.getByLabel("选择房间").selectOption(webId);
  const memberOrigin = webMember.getByRole("region", { name: "网页独立房间" });
  await memberOrigin.waitFor();
  await memberOrigin.getByText("仅房主可绑定飞书群。").waitFor();
  assert.equal(
    await memberOrigin.getByRole("button", { name: "绑定飞书群" }).count(),
    0,
  );
  await webMember.close();
  console.log(
    "rooms-ui passed: 3 identities, 100 long messages, pagination, receipts, reconnect, permissions, cross-channel controls, switching, expiry, 1440/360; W05 invitations, member/agent management, sync policy and summary drafts; B11 web-origin create, link-group preview/confirm, unlink, 1440/360",
  );
} finally {
  await s.stop();
}
