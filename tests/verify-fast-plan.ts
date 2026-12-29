import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  areasFor,
  baseSteps,
  ciSteps,
  planFor,
  suites,
  type Area,
} from "../ops/verify-fast-plan.ts";

const packageJson = JSON.parse(
  readFileSync(
    fileURLToPath(new URL("../package.json", import.meta.url)),
    "utf8",
  ),
) as { scripts: Record<string, string> };

type Row = {
  name: string;
  paths: string[];
  areas: Area[];
  includes: string[];
  excludes?: string[];
};

// 表驱动：覆盖源码、测试文件本身、多模块合并去重与纯文档变更。
const rows: Row[] = [
  {
    name: "治理领域代码保留评审专项",
    paths: ["packages/domain/governance.ts"],
    areas: ["review", "eligibility"],
    includes: ["build", "test:review"],
  },
  {
    name: "治理契约保留卡片、Web 与评审专项",
    paths: ["packages/contracts/governance.ts"],
    areas: ["cards", "web", "review"],
    includes: ["build", "test:cards", "test:human-ui", "test:review"],
  },
  {
    name: "治理回归直接执行对应脚本",
    paths: ["tests/governance.ts"],
    areas: ["governance"],
    includes: ["build", "test:governance"],
    excludes: ["test:review"],
  },
  {
    name: "治理评审保留原脚本",
    paths: ["tests/governance-review.ts"],
    areas: ["review", "eligibility"],
    includes: ["build", "test:review"],
    excludes: ["test:governance"],
  },
  ...["apps/companion/sub/file.ts", "tests/clients.ts"].map((path): Row => ({
    name: path,
    paths: [path],
    areas: ["clients"],
    includes: ["build", "test:clients"],
  })),
  ...[
    "apps/companion/client.ts",
    "apps/companion/ledger.ts",
    "apps/companion/storage.ts",
    "tests/companion-fixture.ts",
    "tests/companion-ledger.ts",
  ].map((path): Row => ({
    name: path,
    paths: [path],
    areas: ["xc", "clients"],
    includes: ["build", "test:xc", "test:clients"],
  })),
  {
    name: "策略保留协作专项",
    paths: ["apps/companion/policy.ts"],
    areas: ["clients", "collab"],
    includes: ["test:clients", "test:direct-help"],
  },
  {
    name: "混合路径只运行一次",
    paths: [
      "tests/clients.ts",
      "apps/companion/storage.ts",
      "packages/domain/access.ts",
    ],
    areas: ["xc", "clients", "cards", "eligibility"],
    includes: ["test:xc", "test:clients", "test:cards"],
  },
  {
    name: "普通领域文件",
    paths: ["packages/domain/other.ts"],
    areas: [],
    includes: [],
  },
  {
    name: "计划规则自身",
    paths: ["ops/verify-fast-plan.ts"],
    areas: ["clients", "cards"],
    includes: ["test:clients", "test:cards"],
  },
  {
    name: "写入探针与存量凭证兼容映射到会话模块回归",
    paths: ["ops/health.ts", "tests/checkout-usage-health.ts"],
    areas: ["session"],
    includes: ["test:usage-health"],
  },
  {
    name: "XC 评估和用途约束接入专项回归",
    paths: ["ops/xc-study.ts", "packages/domain/answer-scope.ts"],
    areas: ["xc", "eligibility"],
    includes: ["build", "test:xc", "test:p0:batch1", "test:eligibility"],
  },
  {
    name: "指标契约变更触发资格回归",
    paths: ["packages/domain/metrics.ts"],
    areas: ["eligibility"],
    includes: ["test:p0:batch1", "test:eligibility"],
  },
  {
    name: "单独变更用途约束保留 XC 并触发资格回归",
    paths: ["packages/domain/answer-scope.ts"],
    areas: ["xc", "eligibility"],
    includes: ["test:xc", "test:p0:batch1", "test:eligibility"],
  },
  {
    name: "数据库投影变更覆盖资格与求助生命周期",
    paths: ["packages/db/projection.ts"],
    areas: ["cards", "eligibility", "lifecycle"],
    includes: [
      "test:cards",
      "test:p0:batch1",
      "test:eligibility",
      "test:lifecycle",
    ],
  },
  {
    name: "导航配置源码选中 Web 构建与导航布局浏览器回归",
    paths: ["apps/web/navConfig.ts"],
    areas: ["web", "webState"],
    includes: ["build", "test:ia-nav", "test:ui-layout"],
    excludes: ["test:session-dedup", "test:direct-help"],
  },
  {
    name: "共享样式源码选中 Web 构建与布局浏览器回归",
    paths: ["apps/web/style.css"],
    areas: ["web"],
    includes: ["build", "test:ui-layout"],
  },
  {
    name: "Web 客户端与主入口改动同时选中会话与连接回归",
    paths: ["apps/web/main.tsx"],
    areas: ["web", "session", "webState"],
    includes: [
      "build",
      "test:ui-layout",
      "test:session-dedup",
      "test:retry-idempotency",
      "test:connection-reauth",
    ],
  },
  {
    name: "会话时长实现改动选中会话专项与目录回归",
    paths: ["packages/adapters/identity.ts"],
    areas: ["session", "directory"],
    includes: [
      "build",
      "test:session-dedup",
      "test:connection-reauth",
      "test:directory",
    ],
  },
  {
    name: "会话存储改动选中会话专项与卡片投影回归",
    paths: ["packages/db/store.ts"],
    areas: ["cards", "session", "eligibility", "lifecycle", "webState"],
    includes: ["test:cards", "test:session-dedup", "test:connection-reauth"],
  },
  {
    name: "会话配置解析改动选中会话专项",
    paths: ["packages/domain/session.ts"],
    areas: ["session"],
    includes: ["build", "test:session-dedup", "test:connection-reauth"],
  },
  {
    name: "会话身份模型与服务校验改动选中会话专项",
    paths: ["packages/domain/model.ts", "packages/domain/service.ts"],
    areas: ["cards", "session", "eligibility", "lifecycle", "webState"],
    includes: [
      "build",
      "test:cards",
      "test:session-dedup",
      "test:connection-reauth",
    ],
  },
  {
    name: "会话迁移改动同时选中卡片投影与会话回归",
    paths: ["migrations/010_session_absolute_until.sql"],
    areas: ["cards", "session"],
    includes: ["test:cards", "test:session-dedup", "test:connection-reauth"],
  },
  {
    name: "写入保护迁移同时选中协作专项、卡片投影与会话回归",
    paths: ["migrations/011_usage_gate.sql"],
    areas: ["xc", "cards", "session"],
    includes: [
      "test:xc",
      "test:cards",
      "test:session-dedup",
      "test:retry-idempotency",
    ],
  },
  {
    name: "连接重授权改动选中会话专项与 OAuth 回归",
    paths: ["packages/adapters/oauth-broker.ts"],
    areas: ["session", "oauth"],
    includes: ["build", "test:connection-reauth", "test:oauth"],
  },
  {
    name: "定向求助路由源码选中定向协作专项",
    paths: ["packages/domain/routing.ts"],
    areas: ["collab", "lifecycle"],
    includes: [
      "build",
      "test:direct-help",
      "test:assistance",
      "test:direct-collab",
    ],
    excludes: ["test:cards", "test:session-dedup"],
  },
  {
    name: "模型系列契约改动合并卡片、Web 与定向协作模块",
    paths: ["packages/contracts/model-families.ts"],
    areas: ["cards", "web", "collab"],
    includes: ["build", "test:cards", "test:ui-layout", "test:model-identity"],
  },
  {
    name: "布局用例本身选中 Web 构建与对应浏览器回归",
    paths: ["tests/ui-layout-nav.ts"],
    areas: ["web"],
    includes: ["build", "test:ui-layout"],
    excludes: ["test:cards"],
  },
  {
    name: "导航偏好用例本身选中 Web 导航回归",
    paths: ["tests/ia-pref-nav.ts"],
    areas: ["web"],
    includes: ["build", "test:ia-nav"],
  },
  {
    name: "浏览器界面用例本身选中 Web 回归",
    paths: ["tests/human-ui.ts"],
    areas: ["web"],
    includes: ["build", "test:human-ui"],
  },
  {
    name: "会话用例本身选中会话专项",
    paths: ["tests/session-and-dedup.ts"],
    areas: ["session"],
    includes: ["build", "test:session-dedup"],
  },
  {
    name: "重试幂等用例本身选中会话专项",
    paths: ["tests/retry-idempotency.ts"],
    areas: ["session", "webState"],
    includes: ["build", "test:retry-idempotency"],
  },
  {
    name: "连接重授权用例本身选中对应专项",
    paths: ["tests/connection-reauth.ts"],
    areas: ["session"],
    includes: ["build", "test:connection-reauth"],
  },
  {
    name: "定向协作用例本身选中对应专项",
    paths: ["tests/direct-guard.ts"],
    areas: ["collab"],
    includes: ["build", "test:direct-guard", "test:direct-help"],
  },
  {
    name: "直接求助用例本身选中对应专项",
    paths: ["tests/direct-help.ts"],
    areas: ["collab", "lifecycle"],
    includes: ["build", "test:direct-help"],
  },
  {
    name: "导航、共享样式与布局用例同批改动命中 Web 回归",
    paths: [
      "apps/web/CooperationPage.tsx",
      "apps/web/HelpPlazaPage.tsx",
      "apps/web/VerificationPage.tsx",
      "apps/web/cooperation.css",
      "apps/web/main.tsx",
      "apps/web/style.css",
      "tests/ui-layout-nav.ts",
    ],
    areas: ["web", "session", "webState"],
    includes: ["build", "test:ui-layout", "test:ia-nav", "test:session-dedup"],
  },
  {
    name: "多模块、多文件合并后步骤去重且构建只出现一次",
    paths: [
      "apps/web/main.tsx",
      "packages/db/store.ts",
      "packages/domain/routing.ts",
      "tests/ui-layout-nav.ts",
      "packages/contracts/model-families.ts",
    ],
    areas: [
      "cards",
      "web",
      "session",
      "collab",
      "eligibility",
      "lifecycle",
      "webState",
    ],
    includes: [
      "build",
      "test:cards",
      "test:ui-layout",
      "test:session-dedup",
      "test:connection-reauth",
      "test:direct-help",
      "test:model-identity",
    ],
  },
  {
    name: "同模块多文件合并去重",
    paths: [
      "apps/web/style.css",
      "tests/ui-layout-nav.ts",
      "apps/web/navConfig.ts",
    ],
    areas: ["web", "webState"],
    includes: ["build", "test:ui-layout", "test:ia-nav"],
  },
  {
    name: "纯文档变更仅执行基础检查",
    paths: ["README.md", "docs/排期待办.md", "docs/部署与恢复.md"],
    areas: [],
    includes: ["typecheck", "test:fast-plan", "test:p0:unit"],
    excludes: [
      "build",
      "test:cards",
      "test:ui-layout",
      "test:session-dedup",
      "test:direct-guard",
    ],
  },
  {
    name: "既有目录模块选择保持生效",
    paths: ["packages/domain/directory-status.ts"],
    areas: ["directory"],
    includes: ["build", "test:directory"],
  },
  {
    name: "既有卡片投影测试文件选择保持生效",
    paths: ["tests/card-projection.ts"],
    areas: ["cards"],
    includes: ["test:cards"],
    excludes: ["build"],
  },
];

for (const row of rows) {
  const plan = planFor([], () => row.paths);
  assert.equal(plan.preview, false, row.name);
  assert.deepEqual(areasFor(row.paths), row.areas, row.name + ": 模块选择");
  assert.deepEqual(plan.areas, row.areas, row.name + ": 计划模块");
  assert.equal(
    new Set(plan.steps).size,
    plan.steps.length,
    row.name + ": 步骤不得重复",
  );
  for (const step of baseSteps)
    assert.ok(plan.steps.includes(step), row.name + ": 缺少基础检查 " + step);
  for (const step of row.includes)
    assert.ok(plan.steps.includes(step), row.name + ": 缺少 " + step);
  for (const step of row.excludes ?? [])
    assert.ok(!plan.steps.includes(step), row.name + ": 不应包含 " + step);
  const buildAt = plan.steps.indexOf("build");
  if (buildAt >= 0) {
    assert.equal(buildAt, baseSteps.length, row.name + ": 构建应紧接基础检查");
    for (const step of plan.steps.slice(buildAt + 1)) {
      assert.ok(
        !baseSteps.includes(step as (typeof baseSteps)[number]),
        row.name,
      );
      assert.ok(
        buildAt < plan.steps.indexOf(step),
        row.name + ": 构建必须先于 " + step,
      );
    }
  }

  // CI 预览和执行使用同一计划，check 内已有路径测试。
  const ci = planFor(["--ci"], () => row.paths);
  assert.deepEqual(
    ci.steps,
    [
      "typecheck",
      "build",
      "check",
      "test:p0:unit",
      ...row.areas.flatMap((area): readonly string[] => suites[area].scripts),
    ],
    row.name,
  );
  assert.deepEqual(
    planFor(["--ci", "--plan"], () => row.paths),
    { ...ci, preview: true },
  );
}

// --plan 只预览同一份步骤，不额外引入模块。
const preview = planFor(["--plan"], () => [
  "apps/web/style.css",
  "tests/direct-guard.ts",
]);
assert.equal(preview.preview, true);
assert.deepEqual(
  preview.steps,
  planFor([], () => ["apps/web/style.css", "tests/direct-guard.ts"]).steps,
);

// 显式 unit 仍保持纯基础检查，不受工作树路径影响。
const unit = planFor(["unit"], () => [
  "apps/web/style.css",
  "packages/domain/routing.ts",
]);
assert.deepEqual(unit.areas, ["unit"]);
assert.deepEqual(unit.steps, [...baseSteps]);

// 显式多个模块按固定顺序合并去重。
const explicit = planFor(["web", "unit", "cards", "web"], () => []);
assert.deepEqual(explicit.areas, ["unit", "cards", "web"]);
assert.equal(new Set(explicit.steps).size, explicit.steps.length);
assert.ok(explicit.steps.includes("build"));
assert.ok(explicit.steps.includes("test:cards"));
assert.ok(explicit.steps.includes("test:ui-layout"));

assert.throws(() => planFor(["missing-area"], () => []), /可选模块/);
assert.throws(
  () => planFor(["missing-area"], () => ["apps/web/style.css"]),
  /可选模块/,
);

// 计划引用的每个 npm 脚本都必须真实存在。
const scripts = new Set<string>([
  ...baseSteps,
  ...ciSteps,
  ...Object.values(suites).flatMap((suite) => suite.scripts),
]);
for (const script of scripts)
  assert.ok(packageJson.scripts[script], "package.json 缺少脚本: " + script);

// package.json uses && chains. Follow npm invocations by exact name, and
// count aliases only when the complete command (including flags) is run.
const onDemand = new Set(["test:selection", "test:scale-guards"]);
function orphanTests(
  commands: Record<string, string>,
  roots: string[],
): string[] {
  const visited = new Set<string>();
  const executed = new Set<string>();
  function visit(name: string) {
    if (visited.has(name)) return;
    visited.add(name);
    assert.ok(Object.hasOwn(commands, name), "缺少 npm 脚本: " + name);
    for (const part of commands[name].split("&&")) {
      const command = part.trim();
      executed.add(command);
      if (command === "npm test") visit("test");
      const run = /^npm run ([\w:.-]+)$/.exec(command);
      if (run) visit(run[1]);
    }
  }
  roots.forEach(visit);
  return Object.keys(commands).filter(
    (name) =>
      name.startsWith("test") &&
      !onDemand.has(name) &&
      !visited.has(name) &&
      !executed.has(commands[name].trim()),
  );
}

const fixture = {
  verify: "npm test && npm run check",
  test: "tsx tests/run.ts",
  check: "npm run nested && tsx tests/version.ts",
  nested: "npm run test:long && npm run check",
  "test:long": "tsx tests/long.ts",
  "test:alias": "tsx tests/version.ts",
};
for (const [extra, expected] of [
  [{}, []],
  [
    { "test:new": "tsx tests/new.ts", "test:lo": "tsx tests/lo.ts" },
    ["test:new", "test:lo"],
  ],
  [{ "test:flags": "tsx tests/version.ts --extra" }, ["test:flags"]],
  [
    {
      "test:selection": "python x",
      "test:scale-guards": "tsx y",
      "test:selection2": "tsx z",
    },
    ["test:selection2"],
  ],
] as const) {
  assert.deepEqual(orphanTests({ ...fixture, ...extra }, ["verify"]), expected);
}

// A fresh checkout has no Web bundle. Expand the live verification chain so
// ordering remains covered if test:ui or test:xc is split into smaller scripts.
function liveCommands(script: string): string[] {
  return packageJson.scripts[script].split("&&").flatMap((part) => {
    const name = /^npm run ([\w:.-]+)$/.exec(part.trim())?.[1];
    return name ? liveCommands(name) : [part.trim()];
  });
}
const live = liveCommands("verify:live");
const webBuild = live.indexOf(packageJson.scripts.build);
assert.ok(
  webBuild >= 0 && webBuild < live.indexOf("tsx tests/xc-postgres.ts"),
  "verify:live 须在 XC 浏览器回归前构建 Web",
);
const orphans = orphanTests(packageJson.scripts, [
  "verify",
  "verify:live",
  ...scripts,
]);
assert.deepEqual(orphans, [], "未纳入验证链的测试脚本: " + orphans.join("、"));

console.log("verify-fast 路径选择表驱动用例通过:", rows.length);

for (const [path, script] of [
  ["packages/domain/knowledge.ts", "test:p0:batch1"],
  ["tests/p0-batch1.ts", "test:eligibility"],
  ["apps/worker/main.ts", "test:lifecycle"],
  ["apps/web/client.ts", "test:web-state"],
  ["tests/web-state.ts", "test:web-state"],
  ["tests/lifecycle.ts", "test:lifecycle"],
  ["tests/eligibility.ts", "test:eligibility"],
]) {
  assert.ok(planFor(["--ci"], () => [path]).steps.includes(script), path);
}
