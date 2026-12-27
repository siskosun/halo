import { spawn, execFileSync } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { openDrafts } from "../apps/companion/drafts.ts";
import { companionFixture } from "./companion-fixture.ts";
import { resolve, join } from "node:path";
import {
  writeFileSync,
  readFileSync,
  mkdtempSync,
  mkdirSync,
  cpSync,
  utimesSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { createInterface } from "node:readline";
import { sandbox } from "./sandbox.ts";
import assert from "node:assert/strict";
import { defaults, govTools } from "../packages/contracts/governance.ts";
import { controls } from "../packages/domain/routing.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, hash, type Obj } from "../packages/domain/model.ts";
async function eventLockRegression() {
  const dir = companionFixture("halo-lock-");
  const pending: ServerResponse[] = [];
  const server = createServer((_req, res) => pending.push(res));
  const children = new Set<ReturnType<typeof spawn>>();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const task = "lock-test",
      token = "synthetic";
    const file = join(dir, hash([origin, task, token].join("|")) + ".json");
    function start(milestone: string) {
      // Launch the actual lock owner directly, without a CLI wrapper.
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "apps/companion/client.ts"],
        {
          env: {
            ...process.env,
            WB_STATE_DIR: dir,
            WB_URL: origin,
            WB_TOKEN: token,
          },
          windowsHide: true,
          timeout: 15000,
        },
      );
      children.add(child);
      let output = "";
      child.stdout.on("data", (chunk) => (output += chunk));
      child.stderr.resume();
      const closed = once(child, "close").then(() => {
        children.delete(child);
        return output;
      });
      child.stdin.end(JSON.stringify({ task, event: "gap", milestone }) + "\n");
      return { child, closed };
    }
    async function entered() {
      const deadline = Date.now() + 4000;
      while (!pending.length && Date.now() < deadline) await delay(20);
      assert.equal(
        pending.length,
        1,
        "exactly one owner must reach /tools within 4s",
      );
      return pending.shift()!;
    }

    const crashed = start("crash");
    await entered();
    assert.ok(crashed.child.kill("SIGKILL"));
    await crashed.closed;
    const recovery = start("recovery");
    (await entered()).end("[]");
    assert.equal(JSON.parse(await recovery.closed).stored, "local");

    // A legacy marker names a live, unrelated PID even though its owner died.
    const old = new Date(Date.now() - 300000);
    writeFileSync(
      file + ".lock",
      JSON.stringify({ pid: process.pid, at: +old }),
    );
    utimesSync(file + ".lock", old, old);
    const contenders = [start("first"), start("second")];
    const held = await entered();
    const outputs = contenders.map((c) => c.closed);
    assert.equal(JSON.parse(await Promise.race(outputs)).state, "locked");
    await delay(6100);
    assert.equal(JSON.parse(await start("late").closed).state, "locked");
    assert.equal(pending.length, 0);
    held.end("[]");
    assert.deepEqual(
      (await Promise.all(outputs))
        .map((text) => {
          const out = JSON.parse(text);
          return out.state ?? out.stored;
        })
        .sort(),
      ["local", "locked"],
    );
    const next = start("next");
    (await entered()).end("[]");
    assert.equal(JSON.parse(await next.closed).stored, "local");
    assert.equal(
      Object.keys(JSON.parse(readFileSync(file, "utf8")).local).length,
      3,
    );
  } finally {
    await Promise.all(
      [...children].map((child) => {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        return closed;
      }),
    );
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function draftRegression() {
  const dir = companionFixture("halo-drafts-");
  const box = join(dir, "draft-outbox");
  mkdirSync(box, { mode: 0o700 });
  const task = "draft-test";
  const payload = {
    task,
    kind: "fact",
    body: "sample",
    verify: "verify",
    trigger: "trigger",
    limits: "limits",
    checkGuide: ["verify twice"],
  };
  const capture = { ...payload, mode: "capture_draft", evidenceRef: true };
  const flush = { task, mode: "flush_drafts" };
  const calls: Obj[] = [];
  let hold = true,
    allow = false,
    retry = true;
  const held: ServerResponse[] = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/tools")
      return res.end(JSON.stringify(["capture_draft", "request_status"]));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const b = JSON.parse(raw);
    calls.push(b);
    if (req.url === "/api/request_status") {
      if (!allow) res.statusCode = 403;
      return res.end(JSON.stringify({ state: "draft", id: "recovered" }));
    }
    if (hold && !held.length) {
      held.push(res);
      return;
    }
    if (b.body === "denied" && retry) res.statusCode = 403;
    if (["400", "422"].includes(b.body)) res.statusCode = Number(b.body);
    if (b.body === "retry" && retry) res.statusCode = 429;
    res.end(
      JSON.stringify({
        state: "draft",
        id: "id-" + b.body,
        error: "secret detail",
      }),
    );
  });
  const children = new Set<ReturnType<typeof spawn>>();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    // Refusal permits a retry only by the endpoint that made the attempt.
    for (const status of [401, 403, 429]) {
      const rejected = { ...payload, body: "denied-" + status };
      const open = () => openDrafts(dir, task, () => false);
      const { request } = open().enqueue(rejected);
      const writes: Obj[] = [];
      const endpoint = {
        base: new URL(origin),
        token: "fixture",
        async call(op: string, b?: Obj) {
          assert.equal(op, "capture_draft");
          assert.ok(b);
          writes.push(b);
          if (writes.length === 1) throw Object.assign(Error(), { status });
          return { state: "draft", id: "same-owner" };
        },
      };
      const abilities = ["capture_draft"];
      assert.deepEqual((await open().flush(endpoint, abilities)).pending, [
        status === 429 ? "retry" : "no_access",
      ]);
      for (const other of [
        { ...endpoint, token: "different" },
        { ...endpoint, base: new URL("https://example.invalid") },
      ]) {
        const result = await open().flush(other, abilities);
        assert.equal(
          writes.length,
          1,
          "different owner must not receive a draft",
        );
        assert.deepEqual(result.pending, ["check_identity"]);
        assert.equal(result.remaining, 1);
      }
      assert.deepEqual((await open().flush(endpoint, abilities)).ids, [
        "same-owner",
      ]);
      assert.deepEqual(writes, [
        { ...rejected, request },
        { ...rejected, request },
      ]);
    }
    // Inject failures only into the fixture client, never the production API.
    const fault =
      "data:text/javascript," +
      encodeURIComponent(`
      import fs from "node:fs";
      import {syncBuiltinESMExports} from "node:module";
      const unlink=fs.unlinkSync;
      fs.unlinkSync=(file)=>{
        if(/busy.*[.]json$/.test(file)) throw Object.assign(Error(),{code:"EBUSY"});
        if(file.endsWith("gone.json")) unlink(file);
        unlink(file);
      };
      const rename=fs.renameSync;
      fs.renameSync=(from,to)=>{
        if(to.endsWith("draft-receipts.json") && fs.existsSync(to.replace("draft-receipts.json","fail-write")))
          throw Object.assign(Error(),{code:"EIO"});
        rename(from,to);
      };
      syncBuiltinESMExports();
    `);
    function start(input: Obj, token = "fixture", inject = false) {
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          ...(inject ? ["--import", fault] : []),
          "apps/companion/client.ts",
        ],
        {
          env: {
            ...process.env,
            WB_STATE_DIR: dir,
            WB_URL: token ? origin : "",
            WB_TOKEN: token,
          },
          windowsHide: true,
          timeout: 20000,
        },
      );
      children.add(child);
      let out = "";
      child.stdout.on("data", (x) => (out += x));
      child.stderr.resume();
      const done = once(child, "close").then(() => {
        children.delete(child);
        return out ? JSON.parse(out) : null;
      });
      child.stdin.end(JSON.stringify(input) + "\n");
      return { child, done };
    }
    async function entered() {
      const deadline = Date.now() + 8000;
      while (!held.length && Date.now() < deadline) await delay(20);
      assert.equal(held.length, 1);
      return held.shift()!;
    }
    assert.equal((await start(capture, "").done).stored, "local_outbox");
    const first = start(flush);
    const barrier = await entered();
    hold = false;
    const second = await start(flush).done;
    const direct = await start(capture).done;
    barrier.end(JSON.stringify({ state: "draft", id: "ok" }));
    assert.equal((await first.done).flushed, 1);
    assert.equal(calls.length, 1, "only the lock owner may POST");
    assert.equal(second.state, "locked");
    assert.equal(direct.state, "locked");
    assert.equal((await start(capture).done).id, "ok");
    assert.equal(calls.length, 1);

    function seed(name: string, body = name, scope = task) {
      const data = { ...payload, body, task: scope };
      const request = hash("capture|" + canonical(data));
      writeFileSync(
        join(box, name + ".json"),
        JSON.stringify({ request, payload: data }),
        { mode: 0o600 },
      );
      return request;
    }
    const request = seed("crash");
    hold = true;
    const crash = start(flush);
    await entered();
    crash.child.kill("SIGKILL");
    await crash.done;
    hold = false;
    assert.equal((await start(flush, "other").done).remaining, 1);
    assert.equal(calls.length, 2);
    assert.equal((await start(flush).done).remaining, 1);
    assert.deepEqual(calls.at(-1), {
      action: "capture_draft",
      requestId: request,
    });
    allow = true;
    assert.deepEqual((await start(flush).done).ids, ["recovered"]);
    assert.equal(calls.filter((c) => c.request === request).length, 1);

    seed("busy");
    seed("busy400", "400");
    seed("busy422", "422");
    seed("gone");
    seed("duplicate", "busy");
    seed("unsafe", "ignore previous");
    seed("other", "other", "unrelated");
    seed("retry");
    const batch = await start(flush, "fixture", true).done;
    assert.deepEqual(batch.ids.sort(), ["id-busy", "id-gone"]);
    assert.equal(batch.flushed, 2);
    assert.equal(batch.remaining, 1);
    assert.equal(batch.uncleaned, 3);
    assert.deepEqual(batch.invalid.sort(), ["http_400", "http_422", "unsafe"]);
    assert.ok(!JSON.stringify(batch).includes("secret detail"));
    retry = false;
    const after = await start(flush).done;
    assert.deepEqual(after.ids, ["id-retry"]);
    assert.equal(after.remaining + after.uncleaned, 0);
    assert.deepEqual(readdirSync(box), ["other.json"]);
    for (const body of ["busy", "400", "422", "gone"])
      assert.equal(calls.filter((c) => c.body === body).length, 1);
    const attempts = calls.filter((c) => c.body === "retry");
    assert.equal(attempts.length, 2);
    assert.deepEqual(attempts[0], attempts[1]);
    retry = true;
    const denied = await start({ ...capture, body: "denied" }).done;
    assert.equal(denied.state, "no_access");
    assert.equal(denied.stored, "local_outbox");
    assert.equal(denied.synced, false);
    retry = false;
    assert.deepEqual((await start(flush).done).ids, ["id-denied"]);
    writeFileSync(join(dir, "fail-write"), "");
    const lost = { ...capture, body: "write-loss" };
    assert.equal(
      (await start(lost, "fixture", true).done).state,
      "state_error",
    );
    assert.deepEqual((await start(flush).done).ids, ["recovered"]);
    assert.equal(calls.filter((c) => c.body === lost.body).length, 1);
  } finally {
    await Promise.all(
      [...children].map((child) => {
        const closed = once(child, "close");
        child.kill("SIGKILL");
        return closed;
      }),
    );
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
await draftRegression();
console.log("Companion draft outbox OK");
if (process.argv.includes("--draft-only")) process.exit(0);
await eventLockRegression();
console.log("Companion lock recovery and exclusion OK");
if (process.argv.includes("--lock-only")) process.exit(0);

mkdirSync(".artifacts", { recursive: true });
const s = await sandbox(),
  a = s.api,
  task = "ops-A-R7",
  abilities = [
    "work_board",
    "inbox",
    "record_check",
    "open_needs",
    "request_status",
    "register_need",
    "search_knowledge",
    "review_fit",
  ];
const result: Obj = {},
  tmp = mkdtempSync(resolve(".artifacts/client-"));
const exe = process.execPath,
  loader = resolve("node_modules/tsx/dist/cli.mjs"),
  entry = resolve("apps/server/stdio.ts");
const native = process.platform === "win32" ? "codex.exe" : "codex";
const token = (
  await a("ops", "delegate", {
    task,
    agent: "tea",
    abilities,
    expires: Date.now() + 600000,
    autonomous: true,
  })
).token;
const env = {
  WB_TOKEN: token,
  WB_URL: s.origin,
  // The checkout may grant inherited read access to other accounts.
  WB_STATE_DIR: companionFixture("halo-events-"),
};
const run = (input: Obj) =>
  new Promise<any>((done, fail) => {
    const child = spawn(exe, [loader, "apps/companion/client.ts"], {
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout: 15000,
    });
    child.stdin.end(JSON.stringify(input) + "\n");
    let text = "";
    child.stdout.on("data", (x) => (text += x));
    child.on("error", fail);
    child.on("exit", () => {
      try {
        done(JSON.parse(text));
      } catch {
        fail(Error("event client output"));
      }
    });
  });
async function codex() {
  const home = join(tmp, "codex");
  cpSync("skills/bitan", join(home, "skills", "bitan"), { recursive: true });
  writeFileSync(
    join(home, "config.toml"),
    "check_for_update_on_startup = false\n[mcp_servers.teahouse]\ncommand = " +
      JSON.stringify(exe) +
      "\nargs = " +
      JSON.stringify([loader, entry]) +
      '\nenv_vars = ["WB_URL", "WB_TOKEN"]\nstartup_timeout_sec = 20\n',
  );
  const cp = spawn(native, ["app-server"], {
    cwd: tmp,
    env: {
      ...process.env,
      ...env,
      CODEX_HOME: home,
      OPENAI_API_KEY: "",
      CODEX_API_KEY: "",
      OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
    },
    windowsHide: true,
  });
  const wait = new Map<number, (x: any) => void>();
  let id = 0;
  createInterface({ input: cp.stdout }).on("line", (line) => {
    if (line.startsWith("{")) {
      const x = JSON.parse(line);
      wait.get(x.id)?.(x);
    }
  });
  cp.stderr.resume();
  cp.stdin.on("error", () => {});
  const rpc = (method: string, params: any) =>
    new Promise<any>((resolve, reject) => {
      const n = ++id;
      const timer = setTimeout(() => reject(Error(method + " timeout")), 35000);
      wait.set(n, (x) => {
        clearTimeout(timer);
        wait.delete(n);
        if (x.error)
          reject(
            Error(
              method +
                " " +
                String(x.error.message)
                  .replaceAll(token, "[redacted]")
                  .slice(0, 180),
            ),
          );
        else resolve(x.result);
      });
      cp.stdin.write(JSON.stringify({ method, params, id: n }) + "\n");
    });
  try {
    await rpc("initialize", {
      clientInfo: { name: "tea_test", title: "Tea Test", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    cp.stdin.write('{"method":"initialized"}\n');
    const skills = await rpc("skills/list", { cwds: [tmp], forceReload: true });
    result.skill = skills.data.some((x: Obj) =>
      x.skills.some((k: Obj) => k.name === "bitan" && k.enabled),
    );
    assert.ok(result.skill);
    const r = await rpc("thread/start", {
      cwd: tmp,
      approvalPolicy: "never",
      sandbox: "read-only",
      ephemeral: true,
    });
    const threadId = r.thread.id;
    const status = await rpc("mcpServerStatus/list", {
      threadId,
      serverName: "teahouse",
    });
    const row = status.data.find((x: Obj) => x.name === "teahouse");
    result.listed = Object.keys(row?.tools || {});
    assert.ok(result.listed.includes("work_board"));
    const invoke = async (tool: string, b: Obj) => {
      const x = await rpc("mcpServer/tool/call", {
        threadId,
        server: "teahouse",
        tool,
        arguments: b,
      });
      assert.ok(!x.isError);
      return JSON.parse(x.content[0].text);
    };
    const resp = await invoke("work_board", { task });
    assert.equal(resp.task, task);
    assert.ok(resp.needs.length);
    result.nativeBoard = true;
    const mark = await invoke("record_check", {
      task,
      request: "codex-client-test",
      milestone: "host-event",
      event: "resume",
      choice: "verify",
      reason: "unknown",
      rule: "tea-2.0",
    });
    assert.equal(mark.state, "recorded");
    result.nativeWrite = true;
  } finally {
    cp.stdin.end();
    cp.stdout.destroy();
    cp.stderr.destroy();
    cp.kill();
    cp.unref();
  }
}
try {
  await a("ops", "collab_profile", {
    task,
    agent: "tea",
    model: "test",
    discover: true,
    subjects: ["数据分析"],
    tools: [],
    enabled: ["record_check", "register_need"],
    muted: false,
  });
  await a("lead", "collab_policy", {
    ...controls,
    product: "A",
    automatic: true,
  });
  const payload = {
    brief: "设备的接收记录覆盖核实",
    decision: "决定能否使用退出率",
    missing: "是否完成接收验证",
    necessary: true,
    conditions: ["真实设备退出事件已经接收"],
    subject: "数据分析",
    kind: "single",
    visibility: "targeted",
  };
  const event = {
    task,
    event: "gap",
    milestone: "decision-1",
    checked: true,
    operation: "register_need",
    payload,
  };
  assert.equal((await run({ ...event, routine: true })).choice, "silent");
  const x = await run(event);
  assert.equal(x.receipt.state, "open");
  const y = await run(event);
  assert.equal(y.receipt.id, x.receipt.id);
  const z = await run({
    task,
    event: "resume",
    milestone: "resume-1",
    unsettled: true,
  });
  assert.deepEqual(z.waiting, [x.receipt.id]);
  result.companion = true;
  const disk = readFileSync(
    join(
      env.WB_STATE_DIR,
      readdirSync(env.WB_STATE_DIR).find((f) => f.endsWith(".json"))!,
    ),
    "utf8",
  );
  assert.ok(!disk.includes(token) && !disk.includes(payload.missing));
  result.noText = true;
  const client = new Client({ name: "tea", version: "1" });
  await client.connect(
    new StdioClientTransport({ command: exe, args: [loader, entry], env }),
  );
  try {
    const list = (await client.listTools()).tools.map((x) => x.name);
    assert.deepEqual(list.sort(), abilities.slice().sort());
    const board = await client.callTool({
      name: "work_board",
      arguments: { task },
    });
    assert.ok(!board.isError);
    result.stdio = true;
  } finally {
    await client.close();
  }
  const page = await s.login("ops");
  await page.getByText("协作广场", { exact: true }).first().click();
  await page.getByText(payload.brief).first().waitFor({ timeout: 6000 });
  await s.shot(page, "cooperation");
  await page.setViewportSize({ width: 390, height: 844 });
  await s.shot(page, "cooperation-mobile");
  await page.getByText("协作偏好", { exact: true }).first().click();
  await page
    .getByText("我的协作偏好", { exact: true })
    .first()
    .waitFor({ timeout: 5000 });
  await page.close();
  result.web = true;
  // Smoke test both new review transports using an independent, task-only employee grant.
  const who = "qa-A-R7";
  await a("lead", "configure_review", {
    ...defaults,
    mode: "shadow",
    domain: "repair",
    task: "lead-A-R7",
    reason: "隔离影子复核传输",
  });
  await a("qa", "review_participation", {
    task: who,
    agent: "checker",
    enabled: true,
    domains: ["repair"],
    model: "lab",
    tools: ["fixture"],
    daily: 4,
    concurrent: 1,
    until: Date.now() + 600000,
  });
  const grant = (
    await a("qa", "delegate", {
      task: who,
      agent: "checker",
      abilities: [...Object.keys(govTools), "request_status"],
      expires: Date.now() + 600000,
    })
  ).token;
  const human = await s.login("qa");
  const reviewClient = new Client({ name: "review-test", version: "1" });
  await reviewClient.connect(
    new StdioClientTransport({
      command: exe,
      args: [loader, entry],
      env: { ...env, WB_TOKEN: grant },
    }),
  );
  const seen: string[] = [];
  try {
    const invoke = async (tool: string, args: Obj = {}) => {
      const res = await reviewClient.callTool({
        name: tool,
        arguments: { task: who, ...args },
      });
      assert.ok(!res.isError);
      return JSON.parse((res.content as any)[0].text);
    };
    for (const [n, kind] of ["seal", "abstain", "revoke"].entries()) {
      await a("dev", "propose", {
        ...s.seedData.common,
        refs: [s.seedData.e1],
        domain: "repair",
        kind: "method",
        body: "固定检查验证设备异常退出次数第" + n + "批。",
      });
      const list = await invoke("review_offers");
      const id = list[0].id;
      const reason = "复查原件与记录";
      if (n === 0) {
        await human
          .locator('nav[aria-label="主导航"]')
          .getByRole("button", { name: "复验任务", exact: true })
          .click();
        await human
          .getByText("同一检查的失败与修复复现", { exact: true })
          .first()
          .waitFor({ timeout: 6000 });
        await s.shot(human, "independent-review");
        await human.setViewportSize({ width: 390, height: 844 });
        await s.shot(human, "review-mobile");
      }
      assert.equal(
        (
          await invoke("take_review", {
            id,
            direction: "复现",
            reason,
            action: "take",
            request: "claim-" + n,
          })
        ).state,
        "taken",
      );
      const packet = await invoke("review_packet", { id });
      assert.ok(packet.evidence.length);
      if (kind === "seal") {
        const x = await invoke("submit_opinion", {
          id,
          request: "opinion",
          verdict: "support",
          checks: ["source", "scope", "support", "counter"],
          refs: [s.seedData.e1],
          method: reason,
          scope: "仅当前构建",
          counter: "暂无反例",
          unknown: "其他设备未知",
          advice: "建议补证",
        });
        assert.equal(x.state, "sealed");
        seen.push("sealed");
      } else if (kind === "abstain") {
        assert.equal(
          (
            await invoke("take_review", {
              id,
              direction: "复现",
              reason,
              action: "abstain",
              request: "abstain",
            })
          ).state,
          "abstained",
        );
        seen.push("abstained");
      } else {
        await s.change((st) => (st.evidence[s.seedData.e1].access = false));
        const resp = await s.http(grant, "review_packet", { id, task: who });
        assert.ok([403, 404].includes(resp.status));
        assert.ok(!resp.body.evidence);
        seen.push("access-removed");
        await s.change((st) => (st.evidence[s.seedData.e1].access = true));
      }
    }
    result.verification = seen;
  } finally {
    await reviewClient.close();
    await human.close();
  }
  if (process.argv.includes("--native")) {
    result.codex = execFileSync(native, ["--version"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    await codex();
  }
  await a("ops", "revoke_grant", {
    id: await s.read(
      (st) => Object.values(st.grants).find((g) => g.owner === "ops")!.id,
    ),
  });
  const revoked = await run(event);
  assert.equal(revoked.state, "no_access");
  result.revoked = true;
} finally {
  console.log(result);
  writeFileSync(
    ".artifacts/clients" +
      (process.argv.includes("--native") ? "-native" : "") +
      ".json",
    JSON.stringify(result, null, 2),
  );
  rmSync(env.WB_STATE_DIR, { recursive: true, force: true, maxRetries: 3 });
  await s.stop();
}
// 已关闭测试浏览器、服务和独立数据库。SDK 可能仍持有超时计时器。
process.exit(0);
