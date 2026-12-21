import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Problem } from "../../packages/domain/model.ts";
async function rejected(r: Response): Promise<never> {
  const details = (await r.json().catch(() => null)) as {
    error?: string;
    message?: string;
  } | null;
  throw new Problem(
    r.status,
    details?.message || "社区请求未完成",
    details?.error || "unavailable",
  );
}
import { tools } from "./mcp.ts";
import { env } from "../../packages/adapters/identity.ts";
const base = new URL(env("WB_URL")),
  token = env("WB_TOKEN");
if (base.protocol !== "https:" && base.hostname !== "127.0.0.1")
  throw Error("仅可连接安全入口");
async function call(op: string, body: unknown) {
  const r = await fetch(new URL("/api/" + op, base), {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(12000),
  });
  if (!r.ok) return rejected(r);
  return r.json();
}
const res = await fetch(new URL("/tools", base), {
  headers: { Authorization: "Bearer " + token },
  redirect: "error",
  signal: AbortSignal.timeout(12000),
});
if (!res.ok) await rejected(res);
await tools(call, (await res.json()) as string[]).connect(
  new StdioServerTransport(),
);
