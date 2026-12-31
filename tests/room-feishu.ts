import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { EventDispatcher, WSClient } from "@larksuiteoapi/node-sdk";
import {
  roomFeishu,
  RoomFeishuError,
  type RoomInput,
  type RoomOptions,
} from "../packages/adapters/room-feishu.ts";
import { runProbe } from "../ops/room-probe.ts";

const env = {
  FEISHU_APP_ID: "cli_1111111111111111",
  FEISHU_APP_SECRET: "fake-secret",
  FEISHU_ID_FIELD: "user_id",
  WB_ROOM_TENANT_KEY: "fake-tenant",
  WB_ROOM_CHAT_IDS: "oc_test",
  WB_ROOM_BOT_OPEN_ID: "ou_bot",
};
const names = {
  user_id: "user-1",
  open_id: "ou_person",
  union_id: "on_person",
};
const eventName = "im.message.receive_v1";
const content = (text: string) => JSON.stringify({ text });
const mention = { key: "@_user_1", id: { open_id: "ou_bot" }, name: "星环" };
const fixture = {
  schema: "2.0",
  header: {
    event_type: eventName,
    app_id: env.FEISHU_APP_ID,
    tenant_key: env.WB_ROOM_TENANT_KEY,
    event_id: "ev_1",
    token: "fake-token",
  },
  event: {
    sender: {
      sender_type: "user",
      tenant_key: env.WB_ROOM_TENANT_KEY,
      sender_id: names,
    },
    message: {
      chat_type: "group",
      chat_id: "oc_test",
      message_type: "text",
      message_id: "om_1",
      // 真实事件体同时带两键，普通消息通常为空串。
      parent_id: "",
      root_id: "",
      content: content("@_user_1 自检"),
      create_time: "1700000000001",
      mentions: [mention],
    },
  },
};
const noop = async () => {};
const ok = (data: object) => Response.json({ code: 0, data });
const member = {
  member_id_type: "user_id",
  member_id: names.user_id,
  tenant_key: env.WB_ROOM_TENANT_KEY,
};
const page = () => ok({ items: [member], has_more: false });
const kind = (expected: RoomFeishuError["kind"]) => (error: unknown) =>
  error instanceof RoomFeishuError &&
  error.kind === expected &&
  error.message === "room-feishu " + expected &&
  error.cause === undefined;

function fakeWS() {
  const counts = { created: 0, registered: 0, started: 0, closed: 0 };
  let dispatcher: EventDispatcher;
  let callbacks: ConstructorParameters<typeof WSClient>[0];
  const options: RoomOptions = {
    env,
    makeDispatcher(params) {
      const d = new EventDispatcher(params);
      const register = d.register.bind(d);
      d.register = (handlers) => {
        counts.registered++;
        assert.deepEqual(Object.keys(handlers), [eventName]);
        return register(handlers);
      };
      return d;
    },
    makeWS(params) {
      callbacks = params;
      counts.created++;
      assert.equal(params.autoReconnect, true);
      params.logger!.error("fake-secret", fixture);
      return {
        async start({ eventDispatcher }) {
          counts.started++;
          dispatcher = eventDispatcher;
          callbacks.onReady?.();
        },
        close(params) {
          assert.equal(params?.force, true);
          counts.closed++;
        },
      };
    },
  };
  const dispatch = (
    message: object = {},
    sender: object = {},
    header: object = {},
  ) =>
    dispatcher.invoke(
      {
        schema: fixture.schema,
        header: { ...fixture.header, ...header },
        event: {
          message: { ...fixture.event.message, ...message },
          sender: { ...fixture.event.sender, ...sender },
        },
      },
      { needCheck: false },
    );
  return {
    options,
    counts,
    dispatch,
    get dispatcher() {
      return dispatcher;
    },
    get callbacks() {
      return callbacks;
    },
  };
}

async function testEvents() {
  const ws = fakeWS();
  const inputs: RoomInput[] = [];
  const states: string[] = [];
  const room = roomFeishu(
    async (event) => {
      inputs.push(event);
    },
    {
      ...ws.options,
      onReconnecting: () => states.push("reconnecting"),
      onReconnected: () => states.push("reconnected"),
    },
  );
  await Promise.all([room.start(), room.start()]);
  const extra = { key: "@_user_10", id: { open_id: "ou_other" } };
  const text = '引号"、反斜线\\和\n换行 @_user_10';
  await ws.dispatch({
    content: content("@_user_1 " + text + " @_user_2"),
    mentions: [extra, mention, { ...mention, key: "@_user_2" }],
  });
  assert.deepEqual(inputs, [
    {
      tenantKey: env.WB_ROOM_TENANT_KEY,
      chatId: "oc_test",
      messageId: "om_1",
      eventId: "ev_1",
      senderId: names.user_id,
      text,
      createdAtMs: 1700000000001,
    },
  ]);
  inputs.length = 0;
  const refused: Parameters<typeof ws.dispatch>[] = [
    [{}, {}, { app_id: "other" }],
    [{}, {}, { tenant_key: "other" }],
    [{}, {}, { tenant_key: undefined }],
    [{}, {}, { event_id: "" }],
    [{}, {}, { event_type: "unknown" }],
    [{ chat_id: "oc_other" }],
    [{ chat_type: "p2p" }],
    [{ message_type: "post" }],
    [{ message_id: "" }],
    [{ create_time: "bad" }],
    [{ content: "{" }],
    [{ content: "null" }],
    [{ content: "{}" }],
    [{ content: content("") }],
    [{ content: content("@_user_1 \n ") }],
    [{ content: content("@星环 自检") }],
    // 未真实提及机器人：普通文本、只提及其他用户或手打同名文本均静默忽略。
    [{ content: content("A 问题"), mentions: [] }],
    [{ content: content("A 问题") }],
    [{ content: content("@_user_2 A 问题"), mentions: [extra] }],
    [
      {
        content: content("@_user_1 A 问题"),
        mentions: [{ ...mention, id: { open_id: "ou_other" } }],
      },
    ],
    [{ content: content("@星环 问题"), mentions: [] }],
    [{ mentions: undefined }],
    [{ mentions: [] }],
    [{ mentions: [{ ...mention, id: { open_id: "ou_other" } }] }],
    [{ mentions: [{ ...mention, id: { user_id: "ou_bot" } }] }],
    [{ mentions: [{ ...mention, id: { open_id: "ou_other" } }, mention] }],
    [{ content: content("@_user_10 自检"), mentions: [mention, extra] }],
    [{}, { sender_type: "app" }],
    [{}, { sender_type: "bot" }],
    [{}, { sender_type: "system" }],
    [{}, { tenant_key: "other" }],
    [{}, { sender_id: { ...names, open_id: "ou_bot" } }],
    [
      {},
      {
        sender_id: { open_id: names.open_id, union_id: names.union_id },
        name: names.user_id,
      },
    ],
    [{}, { sender_id: { ...names, user_id: " " } }],
  ];
  for (const [i, args] of refused.entries()) {
    await ws.dispatch(...args);
    assert.equal(inputs.length, 0, "refused input " + i);
  }
  // 真实提及机器人且正文含其他用户提及占位：仍按现约定进入 receive，占位保留在文本中。
  await ws.dispatch({
    content: content("@_user_1 @_user_2 问题"),
    mentions: [mention, { key: "@_user_2", id: { open_id: "ou_other" } }],
  });
  assert.equal(inputs.length, 1);
  assert.equal(inputs[0].text, "@_user_2 问题");
  inputs.length = 0;
  // Reuse the SDK session after a disconnect, then explicitly stop and restart.
  ws.callbacks.onReconnecting?.();
  ws.callbacks.onReconnected?.();
  assert.deepEqual(states, ["reconnecting", "reconnected"]);
  await room.start();
  await ws.dispatch();
  assert.equal(inputs.length, 1);
  assert.deepEqual(ws.counts, {
    created: 1,
    registered: 1,
    started: 1,
    closed: 0,
  });
  const stale = ws.dispatcher,
    oldCallbacks = ws.callbacks;
  room.stop();
  room.stop();
  await ws.dispatch();
  await room.start();
  oldCallbacks.onError?.(new Error("fake-token"));
  oldCallbacks.onReconnected?.();
  assert.equal(states.length, 2);
  await stale.invoke(fixture, { needCheck: false });
  assert.equal(inputs.length, 1);
  await ws.dispatch();
  assert.equal(inputs.length, 2);
  ws.callbacks.onError?.(new Error("fake-secret"));
  assert.equal(ws.counts.closed, 2);

  for (const field of ["open_id", "union_id"] as const) {
    const other = roomFeishu(
      async (event) => {
        inputs.push(event);
      },
      {
        ...ws.options,
        env: {
          ...env,
          FEISHU_ID_FIELD: field,
          WB_ROOM_CHAT_IDS: "oc_test, oc_second",
        },
      },
    );
    await other.start();
    inputs.length = 0;
    await ws.dispatch({}, { sender_id: { ...names, [field]: undefined } });
    assert.equal(inputs.length, 0);
    await ws.dispatch({ chat_id: "oc_second" });
    assert.equal(inputs[0].senderId, names[field]);
    other.stop();
  }
  for (const key of Object.keys(env))
    assert.throws(
      () => roomFeishu(noop, { env: { ...env, [key]: "" } }),
      kind("config"),
    );
  assert.doesNotThrow(() =>
    roomFeishu(noop, { env: { ...env, FEISHU_API_BASE: "" } }),
  );
  assert.throws(
    () =>
      roomFeishu(noop, {
        env: { ...env, FEISHU_API_BASE: "http://fake.invalid" },
      }),
    kind("config"),
  );
  const failed = roomFeishu(noop, {
    env,
    makeWS: ({ onError }) => ({
      async start() {
        onError?.(new Error("fake-token"));
      },
      close() {},
    }),
  });
  await assert.rejects(failed.start(), kind("connection"));
  const pending = roomFeishu(noop, {
    env,
    makeWS: () => ({ start: noop, close() {} }),
  });
  const ready = pending.start();
  pending.stop();
  await assert.rejects(ready, kind("connection"));
}

// Exercise the pinned SDK's own frame -> dispatcher -> acknowledgement path,
// replacing only the network boundary. No socket is opened.
async function testAck() {
  const ws = fakeWS();
  let unblock!: () => void;
  let fail = false;
  const room = roomFeishu(async () => {
    if (fail) throw Error("fake-token");
    await new Promise<void>((resolve) => {
      unblock = resolve;
    });
  }, ws.options);
  await room.start();
  const acks: number[] = [];
  const sdk = new WSClient(ws.callbacks);
  try {
    const frames = sdk as unknown as {
      eventDispatcher: EventDispatcher;
      sendMessage: (data: { payload: Uint8Array }) => void;
      handleEventData: (data: object) => Promise<void>;
    };
    frames.eventDispatcher = ws.dispatcher;
    frames.sendMessage = ({ payload }) =>
      acks.push(JSON.parse(new TextDecoder().decode(payload)).code);
    const deliver = () =>
      frames.handleEventData({
        headers: [
          { key: "type", value: "event" },
          { key: "message_id", value: "om_1" },
          { key: "seq", value: "0" },
          { key: "sum", value: "1" },
        ],
        payload: new TextEncoder().encode(JSON.stringify(fixture)),
      });
    const received = deliver();
    await setImmediate();
    assert.deepEqual(acks, []);
    unblock();
    await received;
    fail = true;
    await assert.rejects(ws.dispatch(), kind("receive"));
    await deliver();
    assert.deepEqual(acks, [200, 500]);
  } finally {
    sdk.close({ force: true });
    room.stop();
  }
}

async function testMembers() {
  const paths: string[] = [];
  const first = () =>
    ok({ items: [member], has_more: true, page_token: "a+b=" });
  const room = roomFeishu(noop, {
    env,
    call: async (path) => {
      paths.push(path);
      return paths.length === 1
        ? first()
        : ok({ items: [{ ...member, member_id: "user-2" }], has_more: false });
    },
  });
  await assert.rejects(room.listMembers("oc_other"), kind("denied"));
  await assert.rejects(room.sendText("oc_other", "x", "uuid"), kind("denied"));
  assert.equal(paths.length, 0);
  assert.deepEqual(await room.listMembers("oc_test"), ["user-1", "user-2"]);
  assert.equal(paths.length, 2);
  assert.match(
    paths[0],
    /^\/open-apis\/im\/v1\/chats\/oc_test\/members\?member_id_type=user_id/,
  );
  assert.match(paths[1], /page_token=a%2Bb%3D/);
  for (const [result, expected] of [
    [Response.json({ code: 99991672, msg: "fake-secret" }), "denied"],
    [new Response(null, { status: 403 }), "denied"],
    [ok({ items: [], has_more: true, page_token: "a+b=" }), "invalid_response"],
    [ok({ items: [], has_more: true }), "invalid_response"],
    [ok({ has_more: false }), "invalid_response"],
    [ok({ items: [] }), "invalid_response"],
    [
      ok({ items: [], has_more: false, trigger_security_conf_limit: true }),
      "denied",
    ],
    ...[
      { member_id_type: "open_id", member_id: "ou_other" },
      { member_id: "user-2" },
      { member_id_type: "user_id" },
      { ...member, tenant_key: "other", member_id: "user-2" },
      member,
    ].map(
      (item) =>
        [ok({ items: [item], has_more: false }), "invalid_response"] as const,
    ),
  ] as const) {
    let requests = 0;
    const broken = roomFeishu(noop, {
      env,
      call: async () => (++requests === 1 ? first() : result),
    });
    await assert.rejects(broken.listMembers("oc_test"), kind(expected));
    assert.equal(requests, 2);
  }
}

async function testSend() {
  const sent: object[] = [];
  const room = roomFeishu(noop, {
    env,
    call: async (path, body) => {
      assert.equal(path, "/open-apis/im/v1/messages?receive_id_type=chat_id");
      sent.push(body!);
      if (sent.length === 1)
        throw new DOMException("fake-token", "TimeoutError");
      return ok({ message_id: "om_reply" });
    },
  });
  const send = () =>
    room.sendText(
      "oc_test",
      '【A】<at user_id="all">所有人</at>@_user_1 &lt;b&gt;\n下一行',
      "fixed-uuid",
    );
  await assert.rejects(send(), kind("timeout"));
  assert.equal(sent.length, 1);
  assert.equal(await send(), "om_reply");
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent[0], {
    receive_id: "oc_test",
    msg_type: "text",
    uuid: "fixed-uuid",
    content: content(
      '【A】＜at user_id="all"＞所有人＜/at＞＠_user_1 ＆lt;b＆gt;\n下一行',
    ),
  });
  for (const uuid of ["", " ", "x".repeat(51)])
    await assert.rejects(room.sendText("oc_test", "x", uuid), kind("denied"));
  assert.equal(sent.length, 2);
  for (const [response, expected] of [
    [new Response(null, { status: 429 }), "rate_limit"],
    [Response.json({ code: 99991400 }), "rate_limit"],
    [Response.json({ code: 230020 }, { status: 400 }), "rate_limit"],
    [new Response(null, { status: 504 }), "timeout"],
    [new Response(null, { status: 503 }), "unavailable"],
    [new Response("fake-token"), "invalid_response"],
    [ok({ message_id: "" }), "invalid_response"],
    [Response.json({ code: 230001, msg: "fake-secret" }), "denied"],
  ] as const) {
    const failed = roomFeishu(noop, { env, call: async () => response });
    await assert.rejects(
      failed.sendText("oc_test", "x", "uuid"),
      kind(expected),
    );
  }
}

async function testHttp() {
  const calls: { url: string; init?: RequestInit }[] = [];
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length === 1)
      return Response.json({ code: 0, tenant_access_token: "fake-token" });
    return calls.length === 2 ? page() : ok({ message_id: "om_sent" });
  };
  try {
    const client = roomFeishu(noop, {
      env: { ...env, FEISHU_API_BASE: "https://fake.invalid" },
    });
    await client.listMembers("oc_test");
    await client.sendText("oc_test", "【A】x", "uuid");
    assert.equal(calls.length, 3);
    assert.equal(
      calls[0].url,
      "https://fake.invalid/open-apis/auth/v3/tenant_access_token/internal",
    );
    assert.equal(calls[1].init?.method, "GET");
    assert.equal(calls[2].init?.method, "POST");
    assert.equal(calls[2].init?.redirect, "error");
    assert.equal(
      new Headers(calls[2].init?.headers).get("Authorization"),
      "Bearer fake-token",
    );
    assert.equal(
      calls[2].url,
      "https://fake.invalid/open-apis/im/v1/messages?receive_id_type=chat_id",
    );
    assert.equal(JSON.parse(String(calls[2].init?.body)).uuid, "uuid");
  } finally {
    globalThis.fetch = oldFetch;
  }
}

async function testProbe() {
  const ws = fakeWS();
  const calls: { path: string; body?: object }[] = [];
  const options = {
    ...ws.options,
    call: async (path: string, body?: object) => {
      calls.push({ path, body });
      return body ? ok({ message_id: "om_sent" }) : page();
    },
  };
  assert.match(await runProbe([], options), /离线自检通过/);
  const args = ["--live-test", "--confirm-isolated", "--confirm-exclusive"];
  await assert.rejects(runProbe(args.slice(0, 2), options), kind("config"));
  await assert.rejects(
    runProbe(args, { ...options, env: { ...env, WB_ROOM_ENABLED: "true" } }),
    kind("config"),
  );
  await assert.rejects(
    runProbe(args, {
      ...options,
      env: { ...env, WB_ROOM_CHAT_IDS: "oc_test,oc_other" },
    }),
    kind("config"),
  );
  assert.equal(ws.counts.started, 0);
  const run = runProbe(args, options);
  await ws.dispatch({ content: content("@星环 自检") });
  await ws.dispatch({ content: content("@_user_1 自检一下") });
  await ws.dispatch({ chat_id: "oc_other" });
  await setImmediate();
  assert.equal(calls.length, 0);
  await Promise.all([ws.dispatch(), ws.dispatch(), ws.dispatch()]);
  assert.match(await run, /发送回执/);
  await ws.dispatch();
  assert.equal(calls.length, 2);
  assert.match((calls[1].body as { uuid: string }).uuid, /^[a-f0-9-]{36}$/);
  assert.deepEqual(calls[1].body, {
    receive_id: "oc_test",
    msg_type: "text",
    content: content("【星环自检】已收到测试指令，回群正常。"),
    uuid: (calls[1].body as { uuid: string }).uuid,
  });
  assert.equal(ws.counts.closed, 1);
  const rejected = runProbe(args, {
    ...options,
    call: async () => ok({ items: [], has_more: false }),
  });
  await ws.dispatch();
  await assert.rejects(rejected, kind("denied"));
  const abort = new AbortController();
  const waiting = runProbe(args, options, abort.signal);
  abort.abort();
  await assert.rejects(waiting, kind("timeout"));
  assert.equal(ws.counts.closed, 3);
  const disconnected = runProbe(args, {
    ...options,
    call: async () => {
      ws.callbacks.onError?.(new Error("fake-token"));
      return page();
    },
  });
  await ws.dispatch();
  await assert.rejects(disconnected, kind("connection"));
  assert.equal(ws.counts.closed, 4);
  assert.equal(calls.length, 2);
}

// 仅追加：可选引用定位字段（parent_id/root_id）只带定位、不带正文。
async function testSelection() {
  const ws = fakeWS();
  const inputs: RoomInput[] = [];
  const room = roomFeishu(async (event) => {
    inputs.push(event);
  }, ws.options);
  await room.start();
  await ws.dispatch({ parent_id: "om_parent" });
  assert.deepEqual(inputs.pop()?.selection, { messageId: "om_parent" });
  await ws.dispatch({ root_id: "om_root" });
  assert.deepEqual(inputs.pop()?.selection, { messageId: "om_root" });
  await ws.dispatch({ parent_id: "om_parent", root_id: "om_root" });
  assert.deepEqual(inputs.pop()?.selection, { messageId: "om_parent" });
  await ws.dispatch({ parent_id: "om_parent", root_id: "om_root" });
  const located = inputs.pop()!;
  assert.deepEqual(Object.keys(located), [
    "tenantKey",
    "chatId",
    "messageId",
    "eventId",
    "senderId",
    "text",
    "createdAtMs",
    "selection",
  ]);
  assert.deepEqual(Object.keys(located.selection!), ["messageId"]);
  // 缺省时返回对象与旧断言完全一致，不含 selection 键。
  await ws.dispatch({});
  const plain = inputs.pop()!;
  assert.equal("selection" in plain, false);
  assert.deepEqual(Object.keys(plain), [
    "tenantKey",
    "chatId",
    "messageId",
    "eventId",
    "senderId",
    "text",
    "createdAtMs",
  ]);
  // 真实普通消息两键均为空串：仍正常处理，对象与缺省时完全一致。
  await ws.dispatch({ parent_id: "", root_id: "" });
  const emptyBoth = inputs.pop()!;
  assert.equal("selection" in emptyBoth, false);
  assert.equal(emptyBoth.text, "自检");
  assert.deepEqual(emptyBoth, plain);
  // parent_id 为空时回退到有效 root_id；root_id 为空不影响有效 parent_id。
  await ws.dispatch({ parent_id: "", root_id: "om_root" });
  assert.deepEqual(inputs.pop()?.selection, { messageId: "om_root" });
  await ws.dispatch({ parent_id: "om_parent", root_id: "" });
  assert.deepEqual(inputs.pop()?.selection, { messageId: "om_parent" });
  // 空串/null/畸形值只忽略该定位字段，不丢弃整条消息。
  for (const [message, expected] of [
    [{ parent_id: null, root_id: null }, undefined],
    [{ parent_id: "om parent", root_id: "" }, undefined],
    [{ parent_id: "", root_id: "om\troot" }, undefined],
    [{ parent_id: "om parent", root_id: "om_root" }, "om_root"],
    [{ parent_id: "om_parent", root_id: "om\troot" }, "om_parent"],
  ] as const) {
    await ws.dispatch(message);
    const got = inputs.pop();
    assert.ok(got, "畸形可选定位不得丢弃消息");
    if (expected === undefined) {
      assert.equal("selection" in got, false);
      assert.equal(got.text, "自检");
    } else assert.deepEqual(got.selection, { messageId: expected });
  }
  assert.equal(inputs.length, 0);
  room.stop();
}

const originalFetch = globalThis.fetch;
const methods = ["info", "debug", "trace", "error", "warn", "log"] as const;
const original = { ...console };
const logs: unknown[] = [];
let external = 0;
try {
  globalThis.fetch = async () => {
    external++;
    throw Error("unexpected fetch");
  };
  for (const method of methods)
    console[method] = (...args: unknown[]) => {
      logs.push(args);
    };
  await testEvents();
  await testAck();
  await testMembers();
  await testSend();
  await testHttp();
  await testProbe();
  await testSelection();
  assert.equal(external, 0);
  assert.equal(logs.length, 0);
} finally {
  globalThis.fetch = originalFetch;
  for (const method of methods) console[method] = original[method];
}
console.log(
  "room-feishu OK: input filters, SDK acknowledgements, lifecycle, members, send, offline probe",
);
