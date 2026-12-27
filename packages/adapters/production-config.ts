import { directoryMode } from "../domain/directory-status.ts";

export function authMode(e: NodeJS.ProcessEnv) {
  const mode = e.WB_AUTH_MODE?.trim().toLowerCase();
  return mode || (e.FEISHU_APP_ID && !e.WB_ISSUER ? "feishu" : "oidc");
}

export function localAcl(e: NodeJS.ProcessEnv) {
  return (
    e.WB_SOURCE_ACL_MODE?.trim().toLowerCase() === "local" ||
    (directoryMode(e) === "jit" && !e.WB_SOURCE_ACL_URL)
  );
}

export function requireProductionConfig(
  entry: "serve" | "worker",
  e: NodeJS.ProcessEnv = process.env,
) {
  const required = new Set(["DATABASE_URL", "WB_TENANT"]);
  function requireFeishu() {
    required.add("FEISHU_APP_ID");
    required.add("FEISHU_APP_SECRET");
  }

  if (entry === "serve") {
    required.add("WB_PUBLIC_URL");
    const mode = authMode(e);
    if (mode === "feishu") requireFeishu();
    if (mode === "oidc") {
      required.add("WB_ISSUER");
      required.add("WB_CLIENT_ID");
      required.add("WB_CLIENT_SECRET");
      required.add("WB_ALLOWED_CLIENTS");
    }
  }

  const directory = directoryMode(e);
  if (directory === "feishu") {
    requireFeishu();
    if (!e.FEISHU_DIRECTORY_POLICY_JSON?.trim())
      required.add("FEISHU_DIRECTORY_POLICY");
  } else if (directory !== "jit") {
    required.add("WB_DIRECTORY_URL");
    required.add("WB_CONNECTOR_KEY");
  }
  if (!localAcl(e)) {
    required.add("WB_SOURCE_ACL_URL");
    required.add("WB_CONNECTOR_KEY");
  }

  if (e.WB_FEISHU_RELAY) {
    required.add("WB_PUBLIC_URL");
    required.add("WB_FEISHU_TOKEN");
  } else if (e.WB_FEISHU_NOTIFY?.trim().toLowerCase() === "direct") {
    required.add("WB_PUBLIC_URL");
    requireFeishu();
  }

  const missing = [...required].filter((key) => !e[key]?.trim());
  if (missing.length) throw Error("缺少配置 " + missing.join("、"));
}
