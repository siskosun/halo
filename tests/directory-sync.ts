import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync } from "node:fs";
import { sandbox } from "./sandbox.ts";
import { port } from "../ops/postgres.ts";
import {
  feishuDirectoryPull,
  type FeishuDirectoryPolicy,
} from "../packages/adapters/feishu.ts";
import {
  refreshDirectory,
  sourceConnector,
  syncLoginIdentity,
} from "../packages/adapters/identity.ts";
import { directoryMode } from "../packages/domain/directory-status.ts";

mkdirSync(".artifacts", { recursive: true });

// 管理端人员来源与目录同步：模拟目录验证正常同步、短暂失败、恢复、成员离开、角色变化，
// 同时验证 JIT 本地心跳不推进外部同步时间，以及各模式人员变更说明可查。
const results: string[] = [];
const run = async (name: string, fn: () => Promise<void>) => {
  await fn();
  results.push(name);
  console.log("OK", name);
};

const envKeys = [
  "WB_DIRECTORY_MODE",
  "WB_DIRECTORY_URL",
  "FEISHU_DIRECTORY_POLICY",
  "FEISHU_DIRECTORY_POLICY_JSON",
  "FEISHU_APP_ID",
  "FEISHU_APP_SECRET",
  "FEISHU_API_BASE",
  "WB_SOURCE_ACL_URL",
  "WB_SOURCE_ACL_MODE",
];
const savedEnv = new Map<string, string | undefined>(
  envKeys.map((k) => [k, process.env[k]]),
);
function applyEnv(values: Record<string, string> = {}) {
  for (const k of envKeys) delete process.env[k];
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
}
function restoreEnv() {
  for (const k of envKeys) {
    const v = savedEnv.get(k);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

type MockUser = {
  user_id: string;
  name: string;
  job_title: string;
  resigned?: boolean;
  frozen?: boolean;
};
async function startMockDirectory() {
  const p = await port();
  let fail = false;
  const users = new Map<string, MockUser>();
  const json = (
    res: http.ServerResponse,
    status: number,
    body: unknown,
  ) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://127.0.0.1:" + p);
      if (
        req.method === "POST" &&
        url.pathname === "/open-apis/auth/v3/tenant_access_token/internal"
      ) {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw || "{}");
        if (
          body.app_id !== "cli_dir_test" ||
          body.app_secret !== "sec_dir_test"
        )
          return json(res, 400, { code: 10003, msg: "bad app" });
        return json(res, 200, {
          code: 0,
          tenant_access_token: "t_dir_mock",
          expire: 7200,
        });
      }
      if (
        req.method === "GET" &&
        url.pathname === "/open-apis/contact/v3/departments/0/children"
      ) {
        if (req.headers.authorization !== "Bearer t_dir_mock")
          return json(res, 401, {});
        return json(res, 200, {
          code: 0,
          data: {
            has_more: false,
            items: [{ open_department_id: "od_team", name: "平台技术" }],
          },
        });
      }
      if (
        req.method === "GET" &&
        url.pathname === "/open-apis/contact/v3/users/find_by_department"
      ) {
        if (req.headers.authorization !== "Bearer t_dir_mock")
          return json(res, 401, {});
        // 模拟目录短暂不可用：直接返回上游错误，由调用方记录失败并保留上次成功时间。
        if (fail) return json(res, 500, { code: 500, msg: "temporary outage" });
        const dept = url.searchParams.get("department_id");
        const items =
          dept === "od_team"
            ? [...users.values()].map((u) => ({
                user_id: u.user_id,
                union_id: "on_" + u.user_id,
                open_id: "ou_" + u.user_id,
                name: u.name,
                job_title: u.job_title,
                department_ids: ["od_team"],
                status: {
                  is_activated: true,
                  is_resigned: !!u.resigned,
                  is_frozen: !!u.frozen,
                },
              }))
            : [];
        return json(res, 200, {
          code: 0,
          data: { has_more: false, items },
        });
      }
      return json(res, 404, { code: 404 });
    } catch {
      if (!res.headersSent) json(res, 500, { code: 500 });
    }
  });
  await new Promise<void>((resolve) =>
    server.listen(p, "127.0.0.1", () => resolve()),
  );
  return {
    baseUrl: "http://127.0.0.1:" + p,
    users,
    setFail(v: boolean) {
      fail = v;
    },
    close: () =>
      new Promise<void>((resolve) => server.close(() => void resolve())),
  };
}

const s = await sandbox();
const { db } = s;
const mock = await startMockDirectory();
const policy: FeishuDirectoryPolicy = {
  products: [
    { id: "A", releases: ["R7", "R8"], name: "产品A" },
    { id: "B", releases: ["R7", "R8"], name: "产品B" },
  ],
  defaultRole: "成员",
  defaultProducts: ["A", "B"],
  defaultGroups: [],
  defaultExpert: ["通用"],
  departments: {},
  members: {
    lead: {
      admin: true,
      products: ["A", "B"],
      groups: ["测试组"],
      review: ["A", "B"],
    },
  },
  revocations: [],
};
for (const [uid, name, title] of [
  ["dev", "陈屿", "客户端研发"],
  ["qa", "林澄", "测试"],
  ["ops", "许言", "运营"],
  ["other", "顾遥", "访客"],
  ["lead", "周宁", "领域复核"],
  ["analyst", "宋冉", "数据分析"],
  ["new", "方和", "新同事"],
] as [string, string, string][])
  mock.users.set(uid, { user_id: uid, name, job_title: title });
const pull = feishuDirectoryPull(db, {
  appId: "cli_dir_test",
  appSecret: "sec_dir_test",
  apiBase: mock.baseUrl,
  idField: "user_id",
  allowLoopback: true,
  policy,
});
const system = () =>
  s.read((st) => structuredClone(st.policies.system)) as Promise<
    Record<string, any>
  >;

try {
  await s.reset();
  applyEnv({ WB_DIRECTORY_MODE: "feishu" });

  await run("DIR-01 模式判定覆盖 JIT、飞书通讯录、外部目录与未配置", async () => {
    assert.equal(directoryMode({}), "none");
    assert.equal(
      directoryMode({ FEISHU_APP_ID: "cli_demo", FEISHU_APP_SECRET: "sec" }),
      "jit",
    );
    assert.equal(directoryMode({ WB_DIRECTORY_MODE: "feishu" }), "feishu");
    assert.equal(
      directoryMode({ WB_DIRECTORY_URL: "https://directory.example.test" }),
      "external",
    );
  });

  await run("DIR-02 模拟目录正常同步记录外部读取时间与管理端来源", async () => {
    const before = await system();
    assert.equal(before.externalSyncAt, undefined);
    await refreshDirectory(db, pull);
    const after = await system();
    assert.ok(after.externalSyncAt > 0, "正常同步应记录外部目录读取时间");
    assert.equal(after.lastSync, after.externalSyncAt);
    assert.equal(after.heartbeatAt, undefined, "外部同步不写本地心跳时间");
    assert.equal(after.directorySync.state, "ok");
    assert.equal(after.directorySync.seq, after.directorySeq);
    assert.equal(after.directorySync.added, 0);
    const home = await s.api("lead", "home");
    const status = home.directoryStatus;
    assert.equal(status.source, "feishu");
    assert.equal(status.externalSync, true);
    assert.ok(status.externalSyncAt >= after.externalSyncAt);
    assert.equal(status.heartbeatAt, null);
    assert.equal(status.lastResult.state, "ok");
    assert.equal(status.people.active, 7);
    assert.equal(status.people.inactive, 0);
    assert.match(status.sourceLabel, /飞书通讯录/);
    assert.match(status.guidance, /飞书/);
    assert.match(status.manual, /部署与恢复/);
  });

  await run("DIR-03 外部目录短暂失败保留上次成功时间并显示失败结果", async () => {
    const before = await system();
    mock.setFail(true);
    await assert.rejects(refreshDirectory(db, pull), /飞书接口调用失败/);
    const after = await system();
    assert.equal(after.directorySync.state, "failed");
    assert.ok(after.directorySync.at >= before.directorySync.at);
    assert.equal(after.externalSyncAt, before.externalSyncAt, "失败不推进成功读取时间");
    assert.equal(after.lastSync, before.lastSync, "失败不刷新最近核对时间");
    const home = await s.api("lead", "home");
    assert.equal(home.directoryStatus.lastResult.state, "failed");
    assert.equal(home.directoryStatus.externalSyncAt, before.externalSyncAt);
    assert.equal(home.directoryStatus.fresh, true, "短暂失败仍在 60 秒核对窗口内");
  });

  await run("DIR-04 恢复读取并识别成员离开与角色变化", async () => {
    const before = await system();
    mock.setFail(false);
    mock.users.get("other")!.resigned = true;
    mock.users.get("dev")!.job_title = "高级客户端研发";
    await refreshDirectory(db, pull);
    const after = await system();
    assert.equal(after.directorySync.state, "ok");
    assert.ok(after.externalSyncAt > before.externalSyncAt, "恢复后推进成功读取时间");
    assert.equal(after.lastSync, after.externalSyncAt);
    assert.equal(after.directorySeq, before.directorySeq + 1);
    assert.equal(after.directorySync.departed, 1, "成员离开计入离职停用");
    assert.equal(after.directorySync.updated, 1, "角色变化计入变更人数");
    const people = await s.read((st) => structuredClone(st.people));
    assert.equal(people.other.active, false);
    assert.equal(people.dev.role, "高级客户端研发");
    const home = await s.api("lead", "home");
    const status = home.directoryStatus;
    assert.equal(status.lastResult.state, "ok");
    assert.equal(status.lastResult.departed, 1);
    assert.equal(status.lastResult.updated, 1);
    assert.equal(status.people.active, 6);
    assert.equal(status.people.inactive, 1);
    const serialized = JSON.stringify(status);
    assert.ok(!serialized.includes("cli_dir_test"));
    assert.ok(!serialized.includes("sec_dir_test"));
    assert.ok(!serialized.includes("127.0.0.1"), "状态不含上游地址与凭据");
  });

  await run("DIR-05 管理端页面能分辨正常、失败、恢复并显示模式处理说明", async () => {
    const page = await s.login("lead");
    const openSettings = async () => {
      await page.getByTestId("nav-agent-connect").click();
      await page.getByTestId("directory-status").waitFor({ timeout: 8000 });
    };
    try {
      await openSettings();
      assert.match(
        await page.getByTestId("directory-source").innerText(),
        /飞书通讯录/,
      );
      assert.match(
        await page.getByTestId("directory-heartbeat").innerText(),
        /未启用/,
      );
      const externalOk = await page
        .getByTestId("directory-external")
        .innerText();
      assert.match(externalOk, /最近一次成功读取/);
      assert.doesNotMatch(externalOk, /未配置/);
      const okText = await page.getByTestId("directory-result").innerText();
      assert.match(okText, /成功/);
      assert.match(okText, /离职停用 1/);
      assert.match(await page.getByTestId("directory-people").innerText(), /在职 6 人 · 已停用 1 人/);
      const guidance = await page.getByTestId("directory-guidance").innerText();
      assert.match(guidance, /飞书/);
      assert.match(guidance, /docs\/部署与恢复\.md/);
      assert.ok(
        !(await page.getByTestId("directory-status").innerText()).includes(
          "127.0.0.1",
        ),
        "状态区不展示上游地址",
      );

      mock.setFail(true);
      await assert.rejects(refreshDirectory(db, pull));
      await page.reload();
      await openSettings();
      assert.match(
        await page.getByTestId("directory-result").innerText(),
        /失败/,
      );
      assert.equal(
        await page.getByTestId("directory-external").innerText(),
        externalOk,
        "失败期间保留上次成功读取时间",
      );

      mock.setFail(false);
      mock.users.get("qa")!.job_title = "质量负责人";
      await refreshDirectory(db, pull);
      await page.reload();
      await openSettings();
      const recovered = await page.getByTestId("directory-result").innerText();
      assert.match(recovered, /成功/);
      assert.doesNotMatch(recovered, /失败/);
      assert.match(recovered, /变更 1/);

      // JIT 模式说明按登录建档，外部同步显示“未配置”。
      applyEnv({ WB_DIRECTORY_MODE: "jit" });
      await s.change((st) => {
        st.policies.system.heartbeatAt = Date.now();
        st.policies.system.lastSync = Date.now();
      });
      await page.reload();
      await openSettings();
      assert.match(
        await page.getByTestId("directory-source").innerText(),
        /按登录建档/,
      );
      assert.equal(
        (await page.getByTestId("directory-external").innerText()).trim(),
        "未配置",
      );
      assert.notEqual(
        (await page.getByTestId("directory-heartbeat").innerText()).trim(),
        "未启用",
      );
      assert.match(
        await page.getByTestId("directory-guidance").innerText(),
        /docs\/部署与恢复\.md/,
      );
    } finally {
      await page.close();
    }
  });

  await run("DIR-06 JIT 本地心跳与登录建档不推进外部同步时间", async () => {
    assert.equal(directoryMode(), "jit");
    await s.change((st) => {
      st.policies.system.heartbeatAt = 1000;
      st.policies.system.externalSyncAt = 1111111111111;
      st.policies.system.lastSync = 0;
      st.policies.system.directorySync = { at: 500, state: "failed" };
    });
    const connector = sourceConnector(db);
    assert.equal(connector.jit, true);
    assert.equal(connector.mode, "jit");
    await refreshDirectory(db, connector.pull);
    let after = await system();
    assert.equal(after.externalSyncAt, 1111111111111, "本地心跳不推进外部同步时间");
    assert.ok(after.heartbeatAt > 1000, "JIT 心跳更新本地心跳时间");
    assert.ok(after.lastSync > 0);
    assert.equal(after.directorySync.state, "ok");
    const heartbeat = after.heartbeatAt;
    await new Promise((resolve) => setTimeout(resolve, 5));
    await syncLoginIdentity(
      db,
      { uid: "new", name: "方和", userId: "new" },
      { jit: true, adminIds: new Set() },
    );
    after = await system();
    assert.ok(after.heartbeatAt > heartbeat, "JIT 登录建档更新本地心跳时间");
    assert.equal(after.externalSyncAt, 1111111111111, "JIT 登录不推进外部同步时间");
    const home = await s.api("lead", "home");
    const status = home.directoryStatus;
    assert.equal(status.source, "jit");
    assert.equal(status.externalSync, false);
    assert.equal(status.externalSyncAt, null, "未启用外部同步时外部目录为空");
    assert.ok(status.heartbeatAt > 0);
    assert.match(status.sourceLabel + status.sourceDetail, /按登录建档/);
    const ops = await s.api("lead", "operations", { product: "A" });
    assert.equal(ops.directory.source, "jit");
    assert.equal(ops.directory.externalSyncAt, null);
    applyEnv({ WB_DIRECTORY_URL: "https://directory.example.test/snapshot" });
    const externalHome = await s.api("lead", "home");
    assert.equal(externalHome.directoryStatus.source, "external");
    assert.equal(externalHome.directoryStatus.externalSync, true);
    assert.equal(
      externalHome.directoryStatus.externalSyncAt,
      1111111111111,
      "外部模式读取已记录的外部目录时间",
    );
  });
} finally {
  restoreEnv();
  await mock.close();
  await s.stop();
}
console.log("目录同步验收通过:", results.length, "项");
