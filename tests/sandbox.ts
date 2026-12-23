import { application } from "../apps/server/http.ts";
import { cluster, port } from "../ops/postgres.ts";
import { person, robot, seed } from "../ops/seed.ts";
import { Service } from "../packages/domain/service.ts";
import { Store } from "../packages/db/store.ts";
import {
  type Obj,
  type State,
  type Auth,
  type Flags,
  id,
  values,
} from "../packages/domain/model.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { chromium, type Page } from "playwright-core";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
export async function sandbox(opts: { shareMode?: "strict" | "light" } = {}) {
  // The HTTP server only serves the SPA when dist/index.html exists; fail before
  // starting the embedded database so browser tests never hang on a locator
  // timeout or leak a Postgres cluster when the bundle is missing.
  const distIndex = fileURLToPath(new URL("../dist/index.html", import.meta.url));
  if (!existsSync(distIndex))
    throw new Error("Web bundle missing: run `npm run build` before browser tests");
  // Existing acceptance/regression suites verify strict mode unless overridden.
  process.env.WB_SHARE_MODE ??= opts.shareMode ?? "strict";
  const pg = await cluster("test-acceptance");
  const flags: Flags = {};
  const dbname = "wb_run_" + Date.now();
  const url = await pg.database(dbname);
  const db = new Store(url, "acceptance", flags);
  await db.migrate();
  const seedData = await seed(db);
  const origin = "http://127.0.0.1:" + (await port());
  const tokens = new Map<string, Auth>([
    ["dev", robot("dev", "d1")],
    ["qa", robot("qa", "q1")],
    ["ops", robot("ops", "op")],
    ["external", robot("ops", "extern", { external: true })],
    ["new", robot("new", "fresh")],
    ["leadbot", robot("lead", "review-bot")],
    ["other", robot("other")],
    ["nogrant", robot("dev", "unverified", { verified: false })],
  ]);
  const newApp = () => application({ db, origin, demo: true, tokens });
  let app = await newApp();
  async function listen() {
    await app.listen({ host: "127.0.0.1", port: Number(new URL(origin).port) });
  }
  await listen();
  const service = new Service(db);
  const base = await db.tx("base", (s) => s, true);
  let trace: any[] = [];
  async function reset() {
    for (const k of Object.keys(flags)) delete (flags as Obj)[k];
    await db.tx("isolate", (s) => Object.assign(s, structuredClone(base)));
    trace = [];
  }
  const record = (method: string, op: string, value: any) => {
    trace.push({ method, op, value });
    return value;
  };
  const api = async (
    uid: string,
    op: string,
    params: Obj = {},
    web = true,
    agent?: string,
  ) => {
    const { reads } = await import("../packages/contracts/actions.ts");
    const input = reads.includes(op)
      ? params
      : { request: id("request"), ...params };
    try {
      const out = await service.execute(
        web ? person(uid) : robot(uid, agent),
        op,
        input,
      );
      record((web ? "service:" : "agent:") + uid, op, { input, out });
      return out;
    } catch (e: any) {
      record(uid, op, { error: e.message, code: e.status });
      throw e;
    }
  };
  async function http(token: string, op: string, b: Obj = {}) {
    const { reads } = await import("../packages/contracts/actions.ts");
    const body = reads.includes(op) ? b : { request: id("rq"), ...b };
    const r = await fetch(origin + "/api/" + op, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + token,
      },
      body: JSON.stringify(body),
    });
    return record("http:" + token, op, {
      status: r.status,
      body: (await r.json()) as Obj,
    });
  }
  async function mcp(token: string, op: string, b: Obj = {}) {
    const c = new Client({ name: "test-" + token, version: "1" });
    const tr = new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
      requestInit: { headers: { Authorization: "Bearer " + token } },
    });
    try {
      await c.connect(tr);
      if (op === "tools")
        return record(
          "mcp:" + token,
          op,
          (await c.listTools()).tools.map((t) => t.name),
        );
      const { reads } = await import("../packages/contracts/actions.ts");
      const resp = await c.callTool({
        name: op,
        arguments: reads.includes(op) ? b : { request: id("rq"), ...b },
      });
      const data = JSON.parse((resp.content as any)[0].text);
      return record("mcp:" + token, op, data);
    } finally {
      await c.close();
    }
  }
  const executablePath = [
    process.env.WB_BROWSER,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/chromium",
  ].find((x): x is string => !!x && existsSync(x));
  const browser = await chromium.launch({ executablePath, headless: true });
  async function login(uid: string, width = 1400): Promise<Page> {
    const page = await browser.newPage({
      viewport: { width, height: 900 },
      locale: "zh-CN",
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(6000);
    await page.route("**/*", (route) =>
      route
        .request()
        .url()
        .startsWith(origin + "/")
        ? route.continue()
        : route.abort(),
    );
    page.on("pageerror", (e) => record("ui", "error", e.message));
    await page.goto(origin);
    await page
      .getByRole("button", { name: new RegExp(base.people[uid].name) })
      .click();
    await page.locator(".compactHero h1").waitFor();
    await page.evaluate(async () => {
      sessionStorage.setItem(
        "contract-test-csrf",
        (await (await fetch("/auth/session")).json()).identity.csrf,
      );
    });
    return page;
  }
  async function web(page: Page, op: string, b: Obj = {}) {
    const { reads } = await import("../packages/contracts/actions.ts");
    const out = await page.evaluate(
      async ({ method, body }) => {
        const session = {
          identity: { csrf: sessionStorage.getItem("contract-test-csrf")! },
        };
        const r = await fetch("/api/" + method, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-wb-csrf": session.identity.csrf,
          },
          body: JSON.stringify(body),
        });
        return { status: r.status, body: await r.json() };
      },
      {
        method: op,
        body: reads.includes(op) ? b : { request: id("rq"), ...b },
      },
    );
    return record("browser", op, out);
  }
  async function shot(page: Page, file: string) {
    await page.screenshot({
      path: ".artifacts/" + file + ".png",
      fullPage: true,
    });
    const measured = await page.evaluate(() => [
      document.documentElement.clientWidth,
      document.documentElement.scrollWidth,
    ]);
    record("browser", file, measured);
    assert.ok(measured[1] <= measured[0] + 1);
  }
  const read = async <T>(f: (s: State) => T) => db.tx("test_inspect", f, true);
  const change = async (f: (s: State) => unknown) => db.tx("test_fixture", f);
  const stop = async () => {
    await browser.close();
    await app.close();
    await db.close();
    pg.stop();
  };
  async function restart() {
    await app.close();
    await db.pool.query("select 1");
    const pool = db.pool;
    await pool.end();
    pg.stop();
    pg.start();
    db.pool = new Store(url, "acceptance").pool;
    app = await newApp();
    await listen();
  }
  return {
    reset,
    record,
    trace: () => trace,
    api,
    http,
    mcp,
    login,
    web,
    shot,
    read,
    change,
    flags,
    pg,
    db,
    seedData,
    browser,
    stop,
    restart,
    origin,
    base,
    tokens,
  };
}
