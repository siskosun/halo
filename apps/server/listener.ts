import { isIPv4 } from "node:net";
import { check } from "../../packages/domain/model.ts";

export function privateIPv4(value: string | undefined) {
  if (!value || !isIPv4(value)) return false;
  const [a, b] = value.split(".").map(Number);
  return (
    a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

// Never derive the listener or cookie policy from request or proxy headers.
export function productionOrigin(raw: string, allowLanHttp: boolean) {
  const url = new URL(raw);
  if (url.protocol === "https:") return url;
  check(
    allowLanHttp &&
      url.protocol === "http:" &&
      privateIPv4(url.hostname) &&
      raw === url.origin,
    "生产默认要求 HTTPS。内网 HTTP 需显式设置 WB_ALLOW_LAN_HTTP=1 并使用私网 IPv4 根地址",
  );
  return url;
}

export function listener(raw: string, env: NodeJS.ProcessEnv) {
  const url = productionOrigin(raw, env.WB_ALLOW_LAN_HTTP === "1");
  const allowLanHttp = url.protocol === "http:";
  const port = allowLanHttp
    ? Number(url.port || 80)
    : Number(env.WB_PORT || 4397);
  if (allowLanHttp) {
    check(
      port > 0 && (!env.WB_PORT || env.WB_PORT === String(port)),
      "内网直连端口必须与 WB_PUBLIC_URL 一致且不能为 0",
    );
    check(
      !env.WB_TRUSTED_PROXIES?.trim() &&
        env.WB_RATE_LIMIT_MODE?.trim().toLowerCase() !== "gateway",
      "内网 HTTP 仅支持直连，请移除可信代理配置并启用内置限流",
    );
  }
  return {
    origin: url.origin,
    allowLanHttp,
    host: allowLanHttp ? url.hostname : "127.0.0.1",
    port,
  };
}
