import assert from "node:assert/strict";
import http from "node:http";
import type { FastifyInstance } from "fastify";
import type { Browser } from "playwright-core";
import { listener, privateIPv4 } from "../apps/server/listener.ts";

export function checkListener() {
  const optIn = { WB_ALLOW_LAN_HTTP: "1" };
  const origin = "http://192.168.50.9:4397";
  assert.deepEqual(listener(origin, optIn), {
    origin,
    allowLanHttp: true,
    host: "192.168.50.9",
    port: 4397,
  });
  const https = "https://tea.example.com";
  assert.deepEqual(listener(https, { ...optIn, WB_PORT: "4412" }), {
    origin: https,
    allowLanHttp: false,
    host: "127.0.0.1",
    port: 4412,
  });
  for (const ip of ["10.0.0.1", "172.16.0.1", "172.31.255.254", "192.168.0.1"])
    assert.ok(privateIPv4(ip), ip);
  for (const host of [
    "0.0.0.0",
    "127.0.0.1",
    "172.15.0.1",
    "172.32.0.1",
    "8.8.8.8",
    "169.254.0.1",
    "example.com",
    "10.1",
    "[::1]",
    "u@10.0.0.1",
  ])
    assert.throws(() => listener("http://" + host + ":4397", optIn), host);
  for (const suffix of ["/", "/nested", "?a=1", "#fragment"])
    assert.throws(() => listener(origin + suffix, optIn));
  assert.throws(() => listener("http://10.0.0.1:0", optIn));
  assert.throws(() => listener(origin, {}));
  assert.throws(() => listener(origin, { WB_ALLOW_LAN_HTTP: "0" }));
  assert.throws(() => listener(origin, { ...optIn, WB_PORT: "4398" }));
  assert.throws(() =>
    listener(origin, { ...optIn, WB_TRUSTED_PROXIES: "10.0.0.1" }),
  );
  assert.throws(() =>
    listener(origin, { ...optIn, WB_RATE_LIMIT_MODE: "gateway" }),
  );
}

// Keep the site off the LAN. A loopback-only test proxy lets Chromium apply
// actual HTTP cookie and secure-context rules to a synthetic private origin.
export async function checkLanBrowser(
  browser: Browser,
  app: FastifyInstance,
  origin: string,
  remoteAddress: string,
  series: string,
) {
  const proxy = http.createServer(async (req, res) => {
    const target = new URL(req.url!, origin);
    if (target.origin !== origin) return res.writeHead(403).end();
    const body: Buffer[] = [];
    for await (const chunk of req) body.push(chunk);
    const result = await app.inject({
      method: req.method as "GET" | "POST",
      url: target.pathname + target.search,
      remoteAddress,
      headers: req.headers,
      payload: body.length ? Buffer.concat(body) : undefined,
    });
    res.writeHead(result.statusCode, result.headers).end(result.rawPayload);
  });
  await new Promise<void>((resolve, reject) =>
    proxy.once("error", reject).listen(0, "127.0.0.1", resolve),
  );
  const address = proxy.address();
  assert.ok(address && typeof address === "object");
  try {
    const page = await browser.newPage({
      proxy: {
        server: "http://127.0.0.1:" + address.port,
        bypass: "127.0.0.1",
      },
    });
    page.setDefaultTimeout(7000);
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    try {
      await page.goto(origin);
      assert.equal(await page.evaluate(() => window.isSecureContext), false);
      await page.getByRole("link", { name: "飞书账号登录" }).click();
      const logout = page.getByRole("button", { name: "退出登录" });
      await logout.waitFor();
      await page.goto(origin + "/#settings");
      await page.getByRole("heading", { name: "Agent 授权管理" }).waitFor();
      assert.equal(
        await page.getByText("生成接入令牌", { exact: true }).count(),
        0,
      );
      await page.getByRole("button", { name: "添加订阅" }).click();
      const saved = page.waitForResponse(origin + "/api/subscribe");
      await page.getByRole("button", { name: "确认提交" }).click();
      assert.equal((await saved).status(), 200);
      await page.goto(origin + "/#k/" + series);
      await page.getByText("更多操作", { exact: true }).click();
      await page.getByRole("button", { name: "复制地址" }).click();
      const manual = page.getByRole("textbox", { name: "手动复制内容" });
      assert.equal(await manual.inputValue(), origin + "/k/" + series);
      await page.getByRole("button", { name: "关闭记录", exact: true }).click();
      await logout.click();
      await page.getByRole("link", { name: "飞书账号登录" }).waitFor();
      assert.deepEqual(errors, []);
    } finally {
      await page.close();
    }
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
}
