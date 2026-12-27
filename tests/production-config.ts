import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { requireProductionConfig as validate } from "../packages/adapters/production-config.ts";

const common = { DATABASE_URL: "hidden-secret", WB_TENANT: "demo" };
const web = { ...common, WB_PUBLIC_URL: "https://example.invalid" };
const feishu = { FEISHU_APP_ID: "app", FEISHU_APP_SECRET: "secret" };
const oidc = {
  WB_ISSUER: "issuer",
  WB_CLIENT_ID: "id",
  WB_CLIENT_SECRET: "secret",
  WB_ALLOWED_CLIENTS: "client",
};
validate("serve", { ...web, ...feishu });
validate("worker", { ...common, WB_DIRECTORY_MODE: "jit" });
validate("worker", {
  ...common,
  ...feishu,
  FEISHU_DIRECTORY_POLICY_JSON: "{}",
  WB_SOURCE_ACL_MODE: "local",
});
validate("serve", {
  ...web,
  ...oidc,
  WB_DIRECTORY_URL: "url",
  WB_CONNECTOR_KEY: "key",
  WB_SOURCE_ACL_URL: "acl",
});
validate("worker", {
  ...web,
  WB_DIRECTORY_MODE: "jit",
  WB_FEISHU_NOTIFY: "direct",
  WB_FEISHU_RELAY: "relay",
  WB_FEISHU_TOKEN: "token",
});

assert.throws(() => validate("serve", {}), {
  message:
    "缺少配置 DATABASE_URL、WB_TENANT、WB_PUBLIC_URL、WB_ISSUER、WB_CLIENT_ID、WB_CLIENT_SECRET、WB_ALLOWED_CLIENTS、WB_DIRECTORY_URL、WB_CONNECTOR_KEY、WB_SOURCE_ACL_URL",
});
assert.throws(
  () =>
    validate("serve", {
      ...common,
      WB_AUTH_MODE: "feishu",
      WB_DIRECTORY_MODE: "feishu",
      WB_FEISHU_RELAY: "hidden-relay",
    }),
  {
    message:
      "缺少配置 WB_PUBLIC_URL、FEISHU_APP_ID、FEISHU_APP_SECRET、FEISHU_DIRECTORY_POLICY、WB_SOURCE_ACL_URL、WB_CONNECTOR_KEY、WB_FEISHU_TOKEN",
  },
);
assert.throws(
  () => validate("serve", { ...web, ...feishu, WB_ISSUER: "issuer" }),
  /WB_CLIENT_ID、WB_CLIENT_SECRET、WB_ALLOWED_CLIENTS/,
);
assert.throws(
  () =>
    validate("worker", {
      ...common,
      WB_DIRECTORY_MODE: "jit",
      WB_FEISHU_NOTIFY: "direct",
    }),
  { message: "缺少配置 WB_PUBLIC_URL、FEISHU_APP_ID、FEISHU_APP_SECRET" },
);
assert.throws(
  () =>
    validate("worker", {
      ...common,
      WB_DIRECTORY_MODE: "jit",
      WB_SOURCE_ACL_URL: "acl",
    }),
  { message: "缺少配置 WB_CONNECTOR_KEY" },
);

const sample = readFileSync(".env.example", "utf8");
const table = readFileSync("docs/部署与恢复.md", "utf8").split(
  "## 发布预构建产物",
)[0];
for (const root of ["apps/server", "apps/worker", "packages"]) {
  for (const file of readdirSync(root, {
    recursive: true,
    encoding: "utf8",
  }).filter((f) => f.endsWith(".ts"))) {
    const code = readFileSync(root + "/" + file, "utf8");
    for (const [key] of code.matchAll(
      /\b(?:(?:WB|FEISHU)_[A-Z_0-9]+|DATABASE_URL)\b/g,
    )) {
      assert.match(
        sample,
        new RegExp("^" + key + "=$", "m"),
        file + ": " + key,
      );
      assert.match(table, new RegExp("\\b" + key + "\\b"), key);
    }
  }
}
console.log("production config OK");
