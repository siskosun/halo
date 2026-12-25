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
  normalizePersonName,
  refreshDirectory,
  sourceConnector,
  syncLoginIdentity,
} from "../packages/adapters/identity.ts";
import { application } from "../apps/server/http.ts";
import { cycles, tick } from "../apps/worker/main.ts";
import { measuresText } from "../packages/db/telemetry.ts";
import {
  directoryMode,
  directoryStatus,
} from "../packages/domain/directory-status.ts";
import { redactSensitiveText, values } from "../packages/domain/model.ts";
import { hasUnpairedSurrogate } from "../packages/contracts/actions.ts";
import { Store } from "../packages/db/store.ts";
import { isUnprovisionedAuthError } from "../apps/web/client.ts";

mkdirSync(".artifacts", { recursive: true });

// 管理端人员来源与目录同步：模拟目录验证正常同步、短暂失败、恢复、成员离开、角色变化，
// 同时验证展示姓名包含空格、间隔点和括号时各模式均可同步，以及人员变更说明可查。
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
  const json = (res: http.ServerResponse, status: number, body: unknown) => {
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const measure = (name: string, suffix: "count" | "sum" | "max" = "count") => {
  const line = measuresText()
    .split("\n")
    .find((x) => x.startsWith(`wanba_community_${name}_${suffix} `));
  return line ? Number(line.split(" ")[1]) : 0;
};

try {
  await s.reset();
  applyEnv({ WB_DIRECTORY_MODE: "feishu" });

  await run(
    "DIR-01 模式判定覆盖 JIT、飞书通讯录、外部目录与未配置",
    async () => {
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
    },
  );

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

  await run(
    "DIR-03 外部目录短暂失败保留上次成功时间并显示失败结果",
    async () => {
      const before = await system();
      mock.setFail(true);
      await assert.rejects(refreshDirectory(db, pull), /飞书接口调用失败/);
      const after = await system();
      assert.equal(after.directorySync.state, "failed");
      assert.ok(after.directorySync.at >= before.directorySync.at);
      assert.equal(
        after.externalSyncAt,
        before.externalSyncAt,
        "失败不推进成功读取时间",
      );
      assert.equal(after.lastSync, before.lastSync, "失败不刷新最近核对时间");
      const home = await s.api("lead", "home");
      assert.equal(home.directoryStatus.lastResult.state, "failed");
      assert.equal(home.directoryStatus.externalSyncAt, before.externalSyncAt);
      assert.equal(
        home.directoryStatus.fresh,
        true,
        "短暂失败仍在 60 秒核对窗口内",
      );
    },
  );

  await run("DIR-04 恢复读取并识别成员离开与角色变化", async () => {
    const before = await system();
    mock.setFail(false);
    mock.users.get("other")!.resigned = true;
    mock.users.get("dev")!.job_title = "高级客户端研发";
    await refreshDirectory(db, pull);
    const after = await system();
    assert.equal(after.directorySync.state, "ok");
    assert.ok(
      after.externalSyncAt > before.externalSyncAt,
      "恢复后推进成功读取时间",
    );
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

  await run(
    "DIR-05 管理端页面能分辨正常、失败、恢复并显示模式处理说明",
    async () => {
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
        assert.match(
          await page.getByTestId("directory-people").innerText(),
          /在职 6 人 · 已停用 1 人/,
        );
        const guidance = await page
          .getByTestId("directory-guidance")
          .innerText();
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
        const recovered = await page
          .getByTestId("directory-result")
          .innerText();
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
    },
  );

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
    assert.equal(
      after.externalSyncAt,
      1111111111111,
      "本地心跳不推进外部同步时间",
    );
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
    assert.equal(
      after.externalSyncAt,
      1111111111111,
      "JIT 登录不推进外部同步时间",
    );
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

  await run(
    "DIR-07 真实姓名含空格、间隔点或括号时各目录模式均可同步",
    async () => {
      await s.reset();
      applyEnv({ WB_DIRECTORY_MODE: "jit" });
      const jitConnector = sourceConnector(db);
      let jitName = "";
      for (const [uid, raw, expected] of [
        ["space", "  Tom   Li  ", "Tom Li"],
        ["dot", "李·小明", "李·小明"],
        ["paren", "Foo (Bar)", "Foo (Bar)"],
        ["apostrophe", "O'Connor", "O'Connor"],
        ["control", "Tom\u0007Li", "Tom Li"],
        ["emoji", "a".repeat(59) + "😀z", "a".repeat(59)],
      ] as const) {
        await syncLoginIdentity(
          db,
          { uid, name: raw, userId: uid },
          { jit: true, adminIds: new Set() },
        );
        const stored = await s.read((st) => st.people[uid]?.name);
        assert.equal(stored, expected, "JIT 建档和目录写入应共用姓名规范化");
        jitName = expected;
      }
      const emojiBoundary = normalizePersonName("a".repeat(59) + "😀z");
      assert.equal(emojiBoundary, "a".repeat(59));
      assert.equal(hasUnpairedSurrogate(emojiBoundary), false);
      assert.ok(emojiBoundary.length <= 60);
      const malformedUnicode = normalizePersonName("Tom\ud83dLi");
      assert.equal(hasUnpairedSurrogate(malformedUnicode), false);
      assert.equal(malformedUnicode, "Tom\uFFFDLi");
      assert.ok(malformedUnicode.length <= 60);
      await syncLoginIdentity(
        db,
        { uid: "reserved", name: "constructor", userId: "reserved" },
        { jit: true, adminIds: new Set() },
      );
      assert.equal(
        await s.read((st) => st.people.reserved?.name),
        "reserved",
        "JIT 建档应回退到合法员工标识，而非持久化保留字面量",
      );
      await syncLoginIdentity(
        db,
        { uid: "space", name: "prototype", userId: "space" },
        { jit: true, adminIds: new Set() },
      );
      assert.equal(
        await s.read((st) => st.people.space?.name),
        "Tom Li",
        "JIT 更新遇到保留字面量时保留已有合法姓名",
      );
      await syncLoginIdentity(
        db,
        { uid: "space", name: "Tom\u0001Li", userId: "space" },
        { jit: true, adminIds: new Set() },
      );
      assert.equal(
        await s.read((st) => st.people.space?.name),
        "Tom Li",
        "JIT 更新也必须剥离控制字符",
      );
      for (const uid of [
        "constructor",
        "prototype",
        "__proto__",
        "bad id/with space",
      ]) {
        const before = await s.read((st) => structuredClone(st));
        await assert.rejects(
          syncLoginIdentity(
            db,
            { uid, name: "Tom Li", userId: uid },
            { jit: true, adminIds: new Set() },
          ),
          /员工标识格式无效/,
        );
        assert.equal(
          await s.read((st) => Object.hasOwn(st.people, uid)),
          false,
          `非法 JIT 标识 ${uid} 不得建档`,
        );
        assert.equal(
          await s.read((st) => st.policies.system.heartbeatAt),
          before.policies.system.heartbeatAt,
          `非法 JIT 标识 ${uid} 不得写入本地心跳`,
        );
      }
      await refreshDirectory(db, jitConnector.pull);
      let after = await system();
      assert.notEqual(after.directorySync.state, "failed");
      assert.match(
        JSON.stringify(
          await s.read((st) => values(st.people).map((p) => p.name)),
        ),
        new RegExp(jitName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      );

      mock.users.get("dev")!.name = "Tom Li";
      mock.users.get("qa")!.name = "李·小明";
      mock.users.get("ops")!.name = "Foo (Bar)";
      mock.users.get("other")!.name = "O'Connor";
      mock.users.get("new")!.name = "a".repeat(59) + "😀z";
      mock.setFail(false);
      applyEnv({ WB_DIRECTORY_MODE: "feishu" });
      await refreshDirectory(db, pull);
      after = await system();
      assert.notEqual(after.directorySync.state, "failed");
      const feishuPeople = await s.read((st) => values(st.people));
      assert.equal(feishuPeople.find((p) => p.id === "dev")?.name, "Tom Li");
      assert.equal(feishuPeople.find((p) => p.id === "qa")?.name, "李·小明");
      assert.equal(feishuPeople.find((p) => p.id === "ops")?.name, "Foo (Bar)");
      assert.equal(
        feishuPeople.find((p) => p.id === "other")?.name,
        "O'Connor",
      );
      assert.equal(
        feishuPeople.find((p) => p.id === "new")?.name,
        "a".repeat(59),
      );
      assert.equal(
        hasUnpairedSurrogate(
          feishuPeople.find((p) => p.id === "new")?.name || "",
        ),
        false,
      );

      applyEnv({ WB_DIRECTORY_MODE: "external" });
      const externalSeq = Number((await system()).directorySeq || 0) + 1;
      await refreshDirectory(db, async () => ({
        seq: externalSeq,
        members: values(await s.read((st) => st.people)).map((p) => ({
          id: p.id,
          name: p.name,
          role: p.role,
          dept: p.dept,
          groups: p.groups || [],
          products: p.products || [],
          expert: p.expert || [],
          review: p.review || [],
          active: Boolean(p.active),
          ...(p.admin ? { admin: true } : {}),
        })),
        products: [
          { id: "A", releases: ["R7", "R8"], name: "产品A" },
          { id: "B", releases: ["R7", "R8"], name: "产品B" },
        ],
        revocations: [],
      }));
      after = await system();
      assert.notEqual(after.directorySync.state, "failed");
      assert.equal(after.directorySeq, externalSeq);

      const before = await system();
      await assert.rejects(
        refreshDirectory(db, async () => ({
          seq: Number(before.directorySeq || 0) + 2,
          members: [
            {
              id: "bad member Bearer secret-token",
              name: "Tom Li",
              role: "团队成员",
              dept: "玩吧",
              groups: [],
              products: ["A"],
              expert: ["通用"],
              review: [],
              active: true,
            },
          ],
          products: [{ id: "A", releases: ["R7", "R8"] }],
          revocations: [],
        })),
        /Invalid string|invalid/i,
      );
      const failed = await system();
      assert.equal(failed.directorySync.state, "failed");
      const diagnostic = String(failed.directorySync.lastError || "");
      assert.ok(diagnostic.includes("members.0.id"), diagnostic);
      assert.ok(
        diagnostic.includes('"bad member Bearer [redacted]"'),
        diagnostic,
      );
      assert.ok(!diagnostic.includes("secret-token"), diagnostic);
      assert.ok(diagnostic.length <= 200, diagnostic);
      const failedStatus = await s.read((st) =>
        directoryStatus(st, Date.now()),
      );
      assert.equal(
        failedStatus.lastResult?.lastError,
        diagnostic,
        "管理端状态应暴露已截断的失败诊断",
      );

      const beforeCredentialFailure = await system();
      await assert.rejects(
        refreshDirectory(db, async () => ({
          seq: Number(beforeCredentialFailure.directorySeq || 0) + 1,
          members: [
            {
              id: "postgresql://admin:supersecret@db.internal/prod",
              name: "Tom Li",
              role: "团队成员",
              dept: "玩吧",
              groups: [],
              products: ["A"],
              expert: ["通用"],
              review: [],
              active: true,
            },
          ],
          products: [{ id: "A", releases: ["R7", "R8"] }],
          revocations: [],
        })),
        /Invalid string|invalid/i,
      );
      const credentialDiagnostic = String(
        (await system()).directorySync.lastError || "",
      );
      assert.ok(
        credentialDiagnostic.includes("members.0.id"),
        credentialDiagnostic,
      );
      assert.ok(
        credentialDiagnostic.includes("postgresql://[redacted]"),
        credentialDiagnostic,
      );
      assert.ok(
        !credentialDiagnostic.includes("supersecret"),
        "持久化诊断不得包含数据库连接串密码",
      );
      assert.ok(credentialDiagnostic.length <= 200);
      const persistedStatus = await s.read((st) =>
        directoryStatus(st, Date.now()),
      );
      assert.equal(persistedStatus.lastResult?.lastError, credentialDiagnostic);
      assert.ok(
        !JSON.stringify(persistedStatus).includes("supersecret"),
        "管理端状态不得返回数据库连接串密码",
      );

      const beforeBasicFailure = await system();
      const basicCredential = "dXNlcjpwYXNz";
      await assert.rejects(
        refreshDirectory(db, async () => ({
          seq: Number(beforeBasicFailure.directorySeq || 0) + 1,
          members: [
            {
              id: `Authorization: Basic ${basicCredential}`,
              name: "Tom Li",
              role: "团队成员",
              dept: "玩吧",
              groups: [],
              products: ["A"],
              expert: ["通用"],
              review: [],
              active: true,
            },
          ],
          products: [{ id: "A", releases: ["R7", "R8"] }],
          revocations: [],
        })),
        /Invalid string|invalid/i,
      );
      const basicDiagnostic = String(
        (await system()).directorySync.lastError || "",
      );
      assert.ok(basicDiagnostic.includes("members.0.id"), basicDiagnostic);
      assert.ok(
        basicDiagnostic.includes("[redacted]"),
        "Authorization Basic 凭据应替换为脱敏占位符",
      );
      assert.ok(
        !basicDiagnostic.includes("Authorization: Basic"),
        "持久化诊断不得暴露 Authorization Basic 原文",
      );
      assert.ok(
        !basicDiagnostic.includes(basicCredential),
        "持久化诊断不得保留 Authorization Basic 凭据",
      );
      assert.ok(basicDiagnostic.length <= 200);
      const basicPersistedStatus = await s.read((st) =>
        directoryStatus(st, Date.now()),
      );
      assert.equal(basicPersistedStatus.lastResult?.lastError, basicDiagnostic);
      assert.ok(
        !JSON.stringify(basicPersistedStatus).includes(basicCredential),
        "管理端状态不得保留 Authorization Basic 凭据",
      );

      const jsonBasicCredential = "dXNlcjpwYXNz";
      const jsonBasic = JSON.stringify({
        Authorization: `Basic ${jsonBasicCredential}`,
      });
      assert.ok(
        !redactSensitiveText(jsonBasic).includes(jsonBasicCredential),
        "共享脱敏必须覆盖原始 JSON 形态",
      );
      const jsonPassword = JSON.stringify({ password: "supersecret-json" });
      assert.ok(
        !redactSensitiveText(jsonPassword).includes("supersecret-json"),
        "共享脱敏必须覆盖 JSON password",
      );
      assert.ok(
        !redactSensitiveText('Authorization: "Basic dXNlcjpwYXNz"').includes(
          jsonBasicCredential,
        ),
        "共享脱敏必须覆盖带引号的 Authorization",
      );

      const beforeJsonCredentialFailure = await system();
      await assert.rejects(
        refreshDirectory(db, async () => ({
          seq: Number(beforeJsonCredentialFailure.directorySeq || 0) + 1,
          members: [
            {
              id: jsonBasic,
              name: "Tom Li",
              role: "团队成员",
              dept: "玩吧",
              groups: [],
              products: ["A"],
              expert: ["通用"],
              review: [],
              active: true,
            },
          ],
          products: [{ id: "A", releases: ["R7", "R8"] }],
          revocations: [],
        })),
        /Invalid string|invalid/i,
      );
      const jsonCredentialDiagnostic = String(
        (await system()).directorySync.lastError || "",
      );
      assert.ok(
        jsonCredentialDiagnostic.includes("members.0.id"),
        jsonCredentialDiagnostic,
      );
      assert.ok(
        !jsonCredentialDiagnostic.includes(jsonBasicCredential),
        "JSON Authorization 凭据不得写入持久化诊断",
      );
      assert.ok(jsonCredentialDiagnostic.includes("[redacted]"));
      assert.ok(jsonCredentialDiagnostic.length <= 200);
      const jsonCredentialStatus = await s.read((st) =>
        directoryStatus(st, Date.now()),
      );
      assert.ok(
        !JSON.stringify(jsonCredentialStatus).includes(jsonBasicCredential),
        "管理端状态不得返回 JSON Authorization 凭据",
      );

      applyEnv({ WB_DIRECTORY_MODE: "feishu" });
      const page = await s.login("lead");
      await page.getByTestId("nav-agent-connect").click();
      await page.getByTestId("directory-status").waitFor({ timeout: 8000 });
      const credentialApi = await s.web(page, "home");
      assert.equal(credentialApi.status, 200);
      assert.equal(
        credentialApi.body.directoryStatus.lastResult?.lastError,
        jsonCredentialDiagnostic,
      );
      assert.ok(
        !JSON.stringify(credentialApi.body.directoryStatus).includes(
          "supersecret",
        ),
        "API 状态不得包含数据库连接串密码",
      );
      assert.ok(
        !JSON.stringify(credentialApi.body.directoryStatus).includes(
          "Authorization: Basic",
        ),
        "API 状态不得暴露 Authorization Basic 原文",
      );
      assert.ok(
        !JSON.stringify(credentialApi.body.directoryStatus).includes(
          basicCredential,
        ),
        "API 状态不得包含 Authorization Basic 凭据",
      );
      assert.ok(
        !JSON.stringify(credentialApi.body.directoryStatus).includes(
          jsonBasicCredential,
        ),
        "API 状态不得包含 JSON Authorization 凭据",
      );
      try {
        const pageText = await page.getByTestId("directory-result").innerText();
        assert.match(pageText, /members\.0\.id/);
        assert.ok(
          !pageText.includes("supersecret"),
          "页面文本不得包含连接串密码",
        );
        assert.ok(
          !pageText.includes("Authorization: Basic"),
          "页面文本不得暴露 Authorization Basic 原文",
        );
        assert.ok(
          !pageText.includes(basicCredential),
          "页面文本不得包含 Authorization Basic 凭据",
        );
        assert.ok(
          !pageText.includes(jsonBasicCredential),
          "页面文本不得包含 JSON Authorization 凭据",
        );
      } finally {
        await page.close();
      }

      await assert.rejects(
        refreshDirectory(db, async () => ({
          seq: Number((await system()).directorySeq || 0) + 1,
          members: [
            {
              id: "valid-id",
              name: "Tom Li",
              role: "团队成员",
              dept: "玩吧",
              groups: ["bad group"],
              products: ["A"],
              expert: ["通用"],
              review: [],
              active: true,
            },
          ],
          products: [{ id: "A", releases: ["R7", "R8"] }],
          revocations: [],
        })),
        /Invalid string|invalid/i,
      );
      assert.match(
        String((await system()).directorySync.lastError || ""),
        /members\.0\.groups\.0/,
      );
    },
  );

  await run(
    "DIR-08 目录刷新失败不阻断 worker 投递且独立记录目录故障",
    async () => {
      await s.reset();
      applyEnv({ WB_DIRECTORY_MODE: "external" });
      await s.change((st) => {
        st.policies.system.lastSync = Date.now();
      });
      await tick(db);
      const job = await s.read((st) =>
        values(st.outbox).find((x) => x.state === "pending"),
      );
      assert.ok(job, "测试前应存在待投递通知");
      const beforeDirectory = measure("directory_error");
      const sent: string[] = [];
      let refreshFailures = 0;
      const reports: string[] = [];
      const write = process.stderr.write.bind(process.stderr);
      process.stderr.write = ((chunk: any) => {
        reports.push(String(chunk));
        return true;
      }) as any;
      let stop = () => {};
      try {
        stop = await cycles(
          db,
          async () => {
            refreshFailures++;
            throw new Error("directory unavailable");
          },
          async (_recipient, event) => {
            sent.push(event);
          },
        );
        await sleep(50);
        assert.equal(refreshFailures, 1, "首轮应尝试目录刷新");
        assert.ok(sent.includes(job.id), "目录刷新失败时仍应执行 tick 并投递");
        assert.equal(
          measure("directory_error") - beforeDirectory,
          1,
          "目录失败应记录独立指标",
        );
        assert.equal((await system()).directorySync.state, "failed");
        const failure = reports
          .join("")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((row) => row.event === "cycle_failure");
        assert.equal(failure?.stage, "directory");
      } finally {
        stop();
        process.stderr.write = write;
      }
    },
  );

  await run("DIR-09 首次目录刷新失败会被记录而不阻断启动", async () => {
    await s.reset();
    applyEnv({ WB_DIRECTORY_MODE: "external" });
    const before = measure("directory_init_failed");
    const reports: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: any) => {
      reports.push(String(chunk));
      return true;
    }) as any;
    try {
      const { initializeDirectory } =
        await import("../apps/server/directory.ts");
      await initializeDirectory(db, async () => {
        throw new Error("directory unavailable");
      });
    } finally {
      process.stderr.write = write;
    }
    assert.equal(
      measure("directory_init_failed") - before,
      1,
      "首次刷新失败应记录启动失败指标",
    );
    assert.equal((await system()).directorySync.state, "failed");
    assert.match(
      reports.join(""),
      /"event":"directory_init_failed".*"reason":"Error"/,
    );
  });

  await run(
    "DIR-10 非 JIT 模式登录未建档用户被拒绝并可在目录同步后自愈",
    async () => {
      await s.reset();
      applyEnv({ WB_DIRECTORY_MODE: "feishu" });
      db.flags.localAcl = true;
      const appOrigin = "https://teahouse.wanba.internal";
      const host = new URL(appOrigin).host;
      let nextIdentityUid = "ghost";
      let loginAttempt = 0;
      const provider = {
        mode: "feishu" as const,
        label: "模拟飞书账号登录",
        async login() {
          const state = "dir-login-" + ++loginAttempt;
          return {
            url: "https://accounts.feishu.test/authorize?state=" + state,
            state,
          };
        },
        async finish(_current: URL, state: string) {
          assert.equal(state, "dir-login-" + loginAttempt);
          return {
            uid: nextIdentityUid,
            exp: Date.now() + 3600000,
          };
        },
      };
      await db.pool.query(
        "delete from oauth_pending where tenant=$1 and kind='login'",
        [db.tenant],
      );
      const app = await application({
        db,
        origin: appOrigin,
        provider,
      });
      try {
        const loginAs = async (uid: string) => {
          nextIdentityUid = uid;
          const start = await app.inject({
            method: "GET",
            url: "/auth/login",
            headers: { host },
          });
          assert.equal(start.statusCode, 302);
          const state = start.cookies.find(
            (cookie) => cookie.name === "oidc_state",
          )?.value;
          assert.ok(state, "登录起始应写入一次性 state Cookie");
          return app.inject({
            method: "GET",
            url:
              "/auth/callback?" +
              new URLSearchParams({ code: "mock-code", state }),
            headers: { host },
            cookies: { oidc_state: state },
          });
        };

        const rejected = await loginAs("ghost");
        assert.equal(rejected.statusCode, 302);
        assert.equal(
          rejected.headers.location,
          "/login?error=unprovisioned",
          "未建档用户应回登录页展示原因，而不是拿到会话",
        );
        assert.equal(
          rejected.cookies.some(
            (cookie) => cookie.name === "wb_session" && cookie.value,
          ),
          false,
          "未建档用户不得签发会话",
        );
        assert.equal(
          rejected.cookies.find((cookie) => cookie.name === "oidc_state")
            ?.value,
          "",
          "拒绝登录后应清理一次性 state Cookie",
        );
        assert.equal(
          await s.read((st) => st.people.ghost),
          undefined,
          "未建档用户不得写入占位人员记录",
        );

        const explanation = await app.inject({
          method: "GET",
          url: "/login?error=unprovisioned",
          headers: { host },
        });
        assert.equal(explanation.statusCode, 200);
        assert.match(
          explanation.body,
          /你的账号还没进入本站人员范围/,
        );
        assert.match(explanation.body, /15 秒同步一次，建议等待 1 分钟/);
        assert.match(explanation.body, /飞书通讯录/);
        assert.match(explanation.body, /最近一次成功同步/);
        assert.equal(
          isUnprovisionedAuthError(
            new Error("账号尚未进入本站人员范围，请等待目录同步或联系管理员"),
          ),
          true,
          "未建档 401 应归类为目录同步说明，而不是普通会话过期",
        );
        assert.equal(
          isUnprovisionedAuthError(new Error("会话已过期，请重新登录")),
          false,
          "会话过期仍应保留重新登录路径",
        );

        const before = await system();
        mock.users.set("ghost", {
          user_id: "ghost",
          name: "待同步成员",
          job_title: "新同事",
        });
        await refreshDirectory(db, pull);
        const after = await system();
        assert.ok(
          after.directorySeq > before.directorySeq,
          "成员进入目录后应推进目录序号",
        );
        assert.equal(
          (await s.read((st) => st.people.ghost?.active)),
          true,
          "目录同步应将新成员纳入人员表",
        );

        const repaired = await loginAs("ghost");
        assert.equal(repaired.statusCode, 302);
        assert.equal(repaired.headers.location, "/");
        const session = repaired.cookies.find(
          (cookie) => cookie.name === "wb_session",
        );
        assert.ok(session?.value, "目录同步后的重新登录应签发会话");
        const sessionInfo = await app.inject({
          method: "GET",
          url: "/auth/session",
          headers: { host },
          cookies: { wb_session: session.value },
        });
        assert.equal(sessionInfo.statusCode, 200);
        assert.equal(sessionInfo.json().identity.uid, "ghost");
      } finally {
        await app.close();
      }
    },
  );
} finally {
  restoreEnv();
  await mock.close();
  await s.stop();
}
console.log("目录同步验收通过:", results.length, "项");
